// Зберігає документи, на які спираються звіти, у dokumenty/ і веде покажчик.
// Бере рядки «- <посилання> | <що це> | <кого стосується>» з розділів «## Документи»
// у raundy/**/*.md та dokumenty/dodatkovo.md. Збережене раніше не завантажує вдруге.
// Захист від ботів, вхід і капчу не обходить: такі сторінки позначає як незбережені.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchPublic } from './bezpechnyi-zapyt.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const target = join(repo, 'dokumenty');
const indexPath = join(target, 'pokazhchyk.json');
const LARGE = 10 * 1024 * 1024; // більші файли лежать у velyki/ і не потрапляють у git
const MAX = 500 * 1024 * 1024;
const PAUSE = 1500;
const IDLE = 120_000; // скільки чекати на наступний байт
const TRIES = 3;

const EXTENSIONS = {
  'application/pdf': '.pdf',
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/tiff': '.tif',
  'image/vnd.djvu': '.djvu',
  'text/plain': '.txt',
  'text/html': '.html',
  'application/xhtml+xml': '.html',
  'application/json': '.json',
};

function reports() {
  const dir = join(repo, 'raundy');
  const files = existsSync(dir)
    ? readdirSync(dir, { recursive: true }).filter((name) => name.endsWith('.md')).map((name) => join(dir, name))
    : [];
  const extra = join(target, 'dodatkovo.md');
  return existsSync(extra) ? [...files, extra] : files;
}

// Рядок переліку: посилання голе, у кутових дужках або у вигляді [напис](адреса),
// далі «| що це | кого стосується». Повертає або документ, або причину, чому не вийшло.
function parseLine(raw) {
  const text = raw.trim();
  if (!/^[-*]\s+\S/.test(text)) return null;
  const body = text.replace(/^[-*]\s+/, '');
  const fields = body.split('|').map((field) => field.trim());
  const index = fields.findIndex((field) => /https?:\/\//i.test(field));
  if (index < 0) return { problem: 'немає посилання', text: body };

  const field = fields[index];
  const found = /<(https?:\/\/[^\s>]+)>|\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>|)\]]+)/i.exec(field);
  if (!found) return { problem: 'не вдалося виділити адресу', text: body };
  const label = /\[([^\]]+)\]\(/.exec(field)?.[1]?.trim() ?? '';
  const written = (found[1] ?? found[2] ?? found[3]).replace(/[.,;:»"'*]+$/, '');

  let url;
  try {
    const parsed = new URL(written);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('не http');
    parsed.hash = ''; // позначка після # на сервер не йде, тож та сама сторінка не качається двічі
    url = parsed.href;
  } catch {
    return { problem: 'хибна адреса', text: body };
  }
  return { url, title: fields[index + 1] || label, about: fields[index + 2] ?? '' };
}

function listedDocuments() {
  const found = new Map();
  const problems = [];
  for (const path of reports().sort()) {
    const source = path.slice(repo.length + 1);
    const section = /^## Документи\s*$([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(readFileSync(path, 'utf8'))?.[1] ?? '';
    for (const [number, line] of section.split('\n').entries()) {
      const parsed = parseLine(line);
      if (!parsed) continue;
      if (parsed.problem) {
        problems.push({ source, line: number, ...parsed });
        continue;
      }
      const known = found.get(parsed.url);
      if (!known) {
        found.set(parsed.url, { ...parsed, sources: [source] });
        continue;
      }
      // Той самий документ назвали у двох звітах: зберігаємо обидві згадки, бо в них різні люди.
      if (!known.sources.includes(source)) known.sources.push(source);
      if (!known.title) known.title = parsed.title;
      if (parsed.about && !known.about.split('; ').includes(parsed.about)) {
        known.about = known.about ? `${known.about}; ${parsed.about}` : parsed.about;
      }
    }
  }
  return { documents: [...found.values()], problems };
}

function fileName(id, url, extension) {
  const { hostname, pathname } = new URL(url);
  let path = pathname;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    // Некоректне кодування: лишаємо шлях, як є.
  }
  const base = `${hostname.replace(/^www\./, '')}${path}`
    .replace(new RegExp(`\\${extension}$`, 'i'), '')
    .replace(/[^\p{L}\p{N}.-]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 70);
  return `${id}-${base}${extension}`;
}

function decode(bytes, type) {
  const head = bytes.subarray(0, 2048).toString('latin1');
  const charset = /charset=["']?([\w-]+)/i.exec(type)?.[1] ?? /charset=["']?([\w-]+)/i.exec(head)?.[1] ?? 'utf-8';
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', laquo: '«', raquo: '»', mdash: '—', ndash: '–' };

function htmlToText(html) {
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|svg)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<(br|\/p|\/div|\/tr|\/li|\/h[1-6]|\/table)\b[^>]*>/gi, '\n')
    .replace(/<\/t[dh]\s*>/gi, ' | ')
    .replace(/<[^>]+>/g, '')
    .replace(/&#(x?)([\da-f]+);/gi, (all, hex, code) => {
      const value = parseInt(code, hex ? 16 : 10);
      return value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : all;
    })
    .replace(/&(\w+);/g, (all, name) => ENTITIES[name] ?? all)
    .replace(/[ \t\r]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function isBotWall(html) {
  return (
    /<title>\s*(just a moment|attention required|доступ ограничен|один момент)/i.test(html) ||
    /cf-challenge|_cf_chl_opt|ddos-guard\/js-challenge|SmartCaptcha/i.test(html)
  );
}

// Сторінки часто містять браузерні ключі Google своїх власників. У репозиторії їм не місце.
function withoutKeys(bytes) {
  return Buffer.from(bytes.toString('latin1').replace(/AIza[\w-]{35}/g, 'KLIUCH-VYLUCHENO'), 'latin1');
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function attempt(id, item) {
  const response = await fetchPublic(item.url, {
    headers: { 'user-agent': 'Mozilla/5.0 (compatible; personal-archive/1.0)', 'accept-language': 'uk,ru;q=0.8,pl;q=0.6,en;q=0.4' },
    max: MAX,
    idle: IDLE,
  });
  const { type } = response;
  const mime = type.split(';')[0].trim().toLowerCase();
  let { bytes } = response;
  if (!bytes.length) throw new Error('порожня відповідь');

  const extension = EXTENSIONS[mime] ?? (extname(new URL(item.url).pathname).toLowerCase().match(/^\.\w{1,5}$/)?.[0] || '.bin');
  const html = extension === '.html' ? decode(bytes, type) : undefined;
  if (html && isBotWall(html)) throw new Error('захист від ботів');
  if (html) bytes = withoutKeys(bytes);

  const large = bytes.length > LARGE;
  const directory = large ? 'velyki' : 'faily';
  mkdirSync(join(target, directory), { recursive: true });
  const name = fileName(id, item.url, extension);
  writeFileSync(join(target, directory, name), bytes);

  const saved = {
    file: `dokumenty/${directory}/${name}`,
    bytes: bytes.length,
    sha256: sha256(bytes),
  };
  if (html) {
    const text = htmlToText(html);
    const textName = name.replace(/\.html$/, '.txt');
    writeFileSync(join(target, directory, textName), `\ufeff${item.url}\n\n${text}\n`); // BOM: щоб браузер упізнав UTF-8
    saved.text = `dokumenty/${directory}/${textName}`;
    // Сторінка входу й сторінка, яку малює скрипт, зовні виглядають як успішно збережені.
    if (/<input[^>]+type=["']?password/i.test(html)) saved.warning = 'схоже на сторінку входу, а не на документ';
    else if (text.length < 400) saved.warning = 'у збереженій сторінці майже немає тексту';
  }
  return saved;
}

const REASONS = {
  ECONNRESET: 'з’єднання обірвалося',
  ETIMEDOUT: 'сайт не відповів вчасно',
  ENOTFOUND: 'такого сайту не знайдено',
  ECONNREFUSED: 'сайт не прийняв з’єднання',
  EAI_AGAIN: 'немає інтернету або не працює DNS',
  CERT_HAS_EXPIRED: 'сертифікат сайту протермінований',
  ERR_TLS_CERT_ALTNAME_INVALID: 'сертифікат сайту виданий не на цю адресу',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'сертифікат сайту ніким не підтверджений',
  ABORT_ERR: 'завантаження тривало надто довго',
};

function reason(error) {
  const code = error.cause?.code ?? error.code;
  if (error.status) return `сайт відповів ${error.status}`;
  return REASONS[code] ?? error.message;
}

// Варто повторити: сайт перевантажений, тимчасова помилка або обрив. Решту повторювати марно.
function repeatable(error) {
  if ([408, 425, 429, 500, 502, 503, 504].includes(error.status)) return true;
  const code = error.cause?.code ?? error.code;
  if (['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN'].includes(code)) return true;
  return /перестав відповідати/.test(error.message);
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function download(id, item) {
  for (let number = 1; ; number++) {
    try {
      return await attempt(id, item);
    } catch (error) {
      if (number >= TRIES || !repeatable(error)) throw error;
      const wait = Math.min(error.retryAfter ?? number * 10, 120);
      console.log(`${item.id} спроба ${number}: ${reason(error)}; чекаю ${wait} с і пробую ще раз`);
      await sleep(wait * 1000);
    }
  }
}

function cell(text) {
  return String(text ?? '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
}

function state(item) {
  if (item.error) return `не збережено ${item.date}: ${item.error}`;
  if (!item.file) return 'ще не завантажено';
  // Покажчик не має обіцяти файл, якого немає: його могли не передати разом із репозиторієм.
  if (!existsSync(join(repo, item.file))) return `файла немає на цьому комп'ютері (${item.file})`;
  const size = item.bytes > 1024 * 1024 ? `${(item.bytes / 1024 / 1024).toFixed(1)} МБ` : `${Math.ceil(item.bytes / 1024)} КБ`;
  return `збережено ${item.date}, ${size}${item.warning ? `; ${item.warning}` : ''}`;
}

function writeIndex(items) {
  // Через тимчасовий файл, щоб ніхто не прочитав покажчик недописаним.
  writeFileSync(`${indexPath}.tmp`, `${JSON.stringify(items, null, 2)}\n`);
  renameSync(`${indexPath}.tmp`, indexPath);
  const rows = items.map((item) =>
    [
      item.id,
      item.title,
      item.about,
      item.url,
      item.file && existsSync(join(repo, item.file)) ? `\`${item.text ?? item.file}\`` : '',
      state(item),
      item.sources.map((source) => `\`${source}\``).join(', '),
    ].map(cell),
  );
  writeFileSync(
    join(target, 'pokazhchyk.md'),
    [
      '# Збережені документи',
      '',
      'Створює `node scripts/zberezhy-dokumenty.mjs`, вручну не правити. Контрольні суми SHA-256 лежать у `pokazhchyk.json`.',
      '',
      '| № | Документ | Кого стосується | Посилання | Файл | Стан | Звідки |',
      '|---|---|---|---|---|---|---|',
      ...rows.map((row) => `| ${row.join(' | ')} |`),
      '',
    ].join('\n'),
  );
}

mkdirSync(target, { recursive: true });
const items = existsSync(indexPath) ? JSON.parse(readFileSync(indexPath, 'utf8')) : [];
const { documents, problems } = listedDocuments();
for (const problem of problems) {
  console.log(`не розпізнано (${problem.problem}): ${problem.source}, рядок «${problem.text.slice(0, 80)}»`);
}

// Посилання, яке прибрали зі звітів і яке не вдалося зберегти, у покажчику не потрібне.
const listedUrls = new Set(documents.map((document) => document.url));
for (let i = items.length - 1; i >= 0; i--) {
  if (!items[i].file && !listedUrls.has(items[i].url)) items.splice(i, 1);
}
for (const item of items) {
  const path = item.file?.endsWith('.html') ? join(repo, item.file) : undefined;
  if (!path || !existsSync(path)) continue;
  const bytes = readFileSync(path);
  const clean = withoutKeys(bytes);
  if (clean.equals(bytes)) continue;
  writeFileSync(path, clean);
  Object.assign(item, { bytes: clean.length, sha256: sha256(clean) });
}
let nextId = Math.max(0, ...items.map((item) => Number(item.id.slice(1)))) + 1;
let saved = 0;
let failed = 0;
let warned = 0;

const byHost = new Map();
for (const listed of documents) {
  let item = items.find((known) => known.url === listed.url);
  if (!item) {
    item = { id: `D${String(nextId++).padStart(3, '0')}` };
    items.push(item);
  }
  Object.assign(item, listed);
  if (item.file && existsSync(join(repo, item.file))) continue;
  const { hostname } = new URL(item.url);
  byHost.set(hostname, [...(byHost.get(hostname) ?? []), item]);
}

async function save(item) {
  // Старі відомості прибираємо до спроби, інакше після невдачі покажчик показуватиме
  // розмір і шлях від минулого разу, яких уже немає.
  for (const field of ['file', 'text', 'bytes', 'sha256', 'warning', 'error']) delete item[field];
  item.date = new Date().toISOString().slice(0, 10);
  try {
    Object.assign(item, await download(item.id, item));
    saved++;
    console.log(`${item.id} збережено: ${item.file}`);
    if (item.warning) {
      warned++;
      console.log(`${item.id} УВАГА: ${item.warning}`);
    }
  } catch (error) {
    item.error = reason(error);
    failed++;
    console.log(`${item.id} не збережено (${item.error}): ${item.url}`);
  }
  writeIndex(items);
}

// Різні сайти паралельно (до шести), один сайт по черзі з паузою, щоб його не навантажувати.
const queues = [...byHost.values()];
async function worker() {
  for (let queue = queues.shift(); queue; queue = queues.shift()) {
    for (const [index, item] of queue.entries()) {
      if (index) await new Promise((done) => setTimeout(done, PAUSE));
      await save(item);
    }
  }
}
await Promise.all(Array.from({ length: 6 }, worker));

writeIndex(items);
console.log(`Нових: ${saved}, не вдалося: ${failed}, із попередженням: ${warned}, усього в покажчику: ${items.length}`);
if (failed || warned || problems.length) {
  console.log('Незбережене й сумнівне варто передати людині через data/zapyty.md: подробиці в dokumenty/pokazhchyk.md');
}
