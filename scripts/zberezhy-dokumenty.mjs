// Зберігає документи, на які спираються звіти, у dokumenty/ і веде покажчик.
// Бере рядки «- <посилання> | <що це> | <кого стосується>» з розділів «## Документи»
// у raundy/**/*.md та dokumenty/dodatkovo.md. Збережене раніше не завантажує вдруге.
// Захист від ботів, вхід і капчу не обходить: такі сторінки позначає як незбережені.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const target = join(repo, 'dokumenty');
const indexPath = join(target, 'pokazhchyk.json');
const LARGE = 10 * 1024 * 1024; // більші файли лежать у velyki/ і не потрапляють у git
const MAX = 500 * 1024 * 1024;
const PAUSE = 1500;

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

function listedDocuments() {
  const found = new Map();
  for (const path of reports().sort()) {
    const section = /^## Документи\s*$([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(readFileSync(path, 'utf8'))?.[1] ?? '';
    for (const line of section.split('\n')) {
      const match = /^[-*]\s+<?(https?:\/\/[^\s>|]+)>?\s*(?:\|([^|]*))?(?:\|(.*))?$/.exec(line.trim());
      if (!match) continue;
      const [, url, title = '', about = ''] = match;
      const source = path.slice(repo.length + 1);
      const known = found.get(url);
      if (known) known.sources.push(source);
      else found.set(url, { url, title: title.trim(), about: about.trim(), sources: [source] });
    }
  }
  return [...found.values()];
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

async function download(id, item) {
  const response = await fetch(item.url, {
    headers: { 'user-agent': 'Mozilla/5.0 (compatible; personal-archive/1.0)', 'accept-language': 'uk,ru;q=0.8,pl;q=0.6,en;q=0.4' },
    signal: AbortSignal.timeout(180_000),
  });
  if (!response.ok) throw new Error(`відповідь ${response.status}`);
  if (Number(response.headers.get('content-length')) > MAX) throw new Error('файл більший за 500 МБ');

  const type = response.headers.get('content-type') ?? '';
  const mime = type.split(';')[0].trim().toLowerCase();
  let bytes = Buffer.from(await response.arrayBuffer());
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
    // Мало тексту означає, що сторінку малює скрипт і збережена копія майже порожня.
    if (text.length < 400) saved.warning = 'у збереженій сторінці майже немає тексту';
  }
  return saved;
}

function cell(text) {
  return String(text ?? '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
}

function writeIndex(items) {
  // Через тимчасовий файл, щоб ніхто не прочитав покажчик недописаним.
  writeFileSync(`${indexPath}.tmp`, `${JSON.stringify(items, null, 2)}\n`);
  renameSync(`${indexPath}.tmp`, indexPath);
  const size = (bytes) => (bytes > 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} МБ` : `${Math.ceil(bytes / 1024)} КБ`);
  const rows = items.map((item) =>
    [
      item.id,
      item.title,
      item.about,
      item.url,
      item.file ? `\`${item.text ?? item.file}\`` : '',
      item.file ? `збережено ${item.date}, ${size(item.bytes)}${item.warning ? `; ${item.warning}` : ''}` : `не збережено ${item.date}: ${item.error}`,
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
      "| № | Документ | Кого стосується | Посилання | Файл | Стан | Звідки |",
      '|---|---|---|---|---|---|---|',
      ...rows.map((row) => `| ${row.join(' | ')} |`),
      '',
    ].join('\n'),
  );
}

mkdirSync(target, { recursive: true });
const items = existsSync(indexPath) ? JSON.parse(readFileSync(indexPath, 'utf8')) : [];
// Посилання, яке прибрали зі звітів і яке не вдалося зберегти, у покажчику не потрібне.
const listedUrls = new Set(listedDocuments().map((document) => document.url));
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

const byHost = new Map();
for (const listed of listedDocuments()) {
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
  item.date = new Date().toISOString().slice(0, 10);
  try {
    delete item.error;
    Object.assign(item, await download(item.id, item));
    saved++;
    console.log(`${item.id} збережено: ${item.file}`);
  } catch (error) {
    item.error = error.cause?.code ?? error.message;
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
console.log(`Нових: ${saved}, не вдалося: ${failed}, усього в покажчику: ${items.length}`);
