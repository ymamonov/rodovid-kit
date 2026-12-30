// Шукає суперечності в data/: розірвані посилання, неможливі роки, забуті позначки.
// Запуск: node scripts/perevir-dani.mjs [тека]
// Виходить із кодом 1, якщо є помилки. Попередження переглядає людина: вони бувають і правдою.
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = process.argv[2] ?? dirname(dirname(fileURLToPath(import.meta.url)));
const errors = [];
const warnings = [];

const read = (path) => (existsSync(join(repo, path)) ? readFileSync(join(repo, path), 'utf8') : '');

// Рядки таблиці markdown: лише ті, що починаються з потрібного коду.
function rows(text, code) {
  const found = [];
  for (const [number, line] of text.split('\n').entries()) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('|')) continue;
    const cells = trimmed.replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim());
    if (new RegExp(`^${code}\\d+$`).test(cells[0])) found.push({ cells, line: number + 1 });
  }
  return found;
}

// Роки з вільного тексту на зразок «бл. 1862 – 1931». Перший і останній, якщо їх два.
function years(text) {
  const all = [...text.matchAll(/\b(1[5-9]\d\d|20\d\d)\b/g)].map((match) => Number(match[1]));
  return { birth: all[0] ?? null, death: all.length > 1 ? all.at(-1) : null };
}

function duplicates(list, what) {
  const seen = new Set();
  for (const code of list) {
    if (seen.has(code)) errors.push(`${what} ${code}: номер повторюється`);
    seen.add(code);
  }
}

// --- дерево ---

const derevo = read('data/derevo.md');
const listed = rows(derevo, 'P');
// У дереві дві таблиці: основна на сім стовпців і родичі без відомих батьків на чотири.
const people = listed.filter(({ cells }) => cells.length >= 7).map(({ cells, line }) => ({
  code: cells[0],
  name: cells[1] ?? '',
  years: years(cells[2] ?? ''),
  father: (cells[4] ?? '').replace(/[?\s]/g, ''),
  mother: (cells[5] ?? '').replace(/[?\s]/g, ''),
  spouse: (cells[6] ?? '').replace(/[?\s]/g, ''),
  line,
}));
const relatives = listed.filter(({ cells }) => cells.length < 7).map(({ cells }) => ({
  code: cells[0],
  name: cells[1] ?? '',
  about: cells[2] ?? '',
  years: { birth: null, death: null },
  father: '',
  mother: '',
  spouse: '',
}));
duplicates([...people, ...relatives].map((person) => person.code), 'Людина');

const byCode = new Map([...people, ...relatives].map((person) => [person.code, person]));
const cards = new Map();
const liudy = join(repo, 'data/liudy');
if (existsSync(liudy)) {
  for (const name of readdirSync(liudy)) {
    const match = /^(P\d+)\.md$/.exec(name);
    if (match) cards.set(match[1], readFileSync(join(liudy, name), 'utf8'));
  }
}

for (const person of relatives) {
  if (!cards.has(person.code)) errors.push(`${person.code} ${person.name}: немає картки data/liudy/${person.code}.md`);
}

for (const person of people) {
  const who = `${person.code} ${person.name}`.trim();
  for (const [role, value] of [['Батько', person.father], ['Мати', person.mother], ['Подружжя', person.spouse]]) {
    for (const link of value.split(',').filter(Boolean)) {
      if (!byCode.has(link)) errors.push(`${who}: у стовпці «${role}» стоїть ${link}, якого немає в дереві`);
    }
  }
  if (!cards.has(person.code)) errors.push(`${who}: немає картки data/liudy/${person.code}.md`);

  const { birth, death } = person.years;
  if (birth && death && (death < birth || death - birth > 105)) {
    warnings.push(`${who}: вік ${death - birth} років`);
  }
  // Людину, що народилася менш як 100 років тому, вважаємо живою, доки в картці не сказано інше.
  const card = cards.get(person.code) ?? '';
  const alive = /^- Жива людина:(.*)$/m.exec(card)?.[1]?.trim() ?? '';
  const stated = /^(так|ні|невідомо)$/i.test(alive);
  if (birth && !death && birth > new Date().getFullYear() - 100 && !stated) {
    warnings.push(`${who}: народився(лася) ${birth}, у картці не сказано, чи людина жива. Поки не сказано, вважаємо живою`);
  }
}

// Вік батьків при народженні дитини. Межі широкі навмисне: ловимо неможливе, а не рідкісне.
for (const child of people) {
  const born = child.years.birth;
  if (!born) continue;
  for (const [role, code, youngest, oldest] of [
    ['батько', child.father, 15, 70],
    ['мати', child.mother, 14, 52],
  ]) {
    const parent = byCode.get(code);
    if (!parent?.years.birth) continue;
    const age = born - parent.years.birth;
    const who = `${child.code} ${child.name}`.trim();
    if (age < youngest || age > oldest) warnings.push(`${who}: ${role} ${code} мав(ла) би ${age} років при народженні дитини`);
    // Батько міг померти до пологів, мати — ні.
    const gap = role === 'батько' ? 1 : 0;
    if (parent.years.death && born - parent.years.death > gap) {
      warnings.push(`${who}: ${role} ${code} помер(ла) ${parent.years.death}, за ${born - parent.years.death} р. до народження дитини`);
    }
  }
}

// --- брати й сестри ---

// Окремого стовпця для них немає: це люди зі спільним батьком або матір'ю.
// Виводимо їх списком, бо з самої таблиці дерева їх не видно, а саме їхні записи
// часто дають дівоче прізвище матері, село чи дату, яких бракує прямому предкові.
const groups = new Map();
for (const person of people) {
  for (const [role, parent] of [['батько', person.father], ['мати', person.mother]]) {
    if (!parent || !byCode.has(parent)) continue;
    const key = `${role} ${parent}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(person);
  }
}

const together = new Map(); // хто з ким брат або сестра за деревом
const family = [];
for (const [key, children] of [...groups].sort()) {
  if (children.length < 2) continue;
  const parent = byCode.get(key.split(' ')[1]);
  family.push(`  ${key} ${parent.name}: ` + children.map((child) => `${child.code} ${child.name}`.trim()).join(', '));
  for (const child of children) {
    if (!together.has(child.code)) together.set(child.code, new Set());
    for (const other of children) if (other !== child) together.get(child.code).add(other.code);
  }
}

// Рядок «Брати й сестри» в картці має вказувати на тих, хто існує.
for (const [code, card] of cards) {
  const line = /^- Брати й сестри:(.*)$/m.exec(card)?.[1] ?? '';
  for (const link of new Set(line.match(/P\d+/g) ?? [])) {
    if (!byCode.has(link)) {
      errors.push(`${code}: у «Брати й сестри» стоїть ${link}, якого немає в дереві`);
      continue;
    }
    // Суперечність є лише тоді, коли батьки відомі в обох і не збігаються. Якщо в когось
    // із них батьків ще не внесено, це не помилка, а незавершена робота.
    const mine = byCode.get(code);
    const theirs = byCode.get(link);
    const bothKnown = (mine?.father || mine?.mother) && (theirs.father || theirs.mother);
    if (bothKnown && !together.get(code)?.has(link)) {
      warnings.push(`${code}: ${link} названий братом чи сестрою, але батьки в дереві різні`);
    }
  }
}

// --- докази ---

const dokazy = read('data/dokazy.md');
const proofs = rows(dokazy, 'Д');
duplicates(proofs.map(({ cells }) => cells[0]), 'Доказ');

const known = new Set();
for (const { cells } of proofs) {
  const [code, , , , document, quote, where, level] = cells;
  known.add(code);
  if (cells.length !== 8) {
    errors.push(`${code}: має бути 8 стовпців, є ${cells.length}`);
    continue;
  }
  if (!/^[AB]\b/.test(level ?? '')) errors.push(`${code}: рівень має бути A або B, а не «${level}»`);
  if (!document) errors.push(`${code}: немає шифру чи назви документа`);
  if (!where) warnings.push(`${code}: немає посилання або шляху до копії`);
  if (level?.startsWith('A') && !quote) warnings.push(`${code}: рівень A без дослівної цитати`);
}

// --- посилання на докази з карток ---

const used = new Map();
for (const [code, card] of cards) {
  for (const link of new Set(card.match(/Д\d+/g) ?? [])) {
    if (!used.has(link)) used.set(link, []);
    used.get(link).push(code);
    if (!known.has(link)) errors.push(`${code}: картка посилається на ${link}, якого немає в data/dokazy.md`);
  }
}
for (const code of known) {
  if (!used.has(code)) warnings.push(`${code}: на нього не посилається жодна картка`);
}

// --- кандидати ---

duplicates(rows(read('data/kandydaty.md'), 'K').map(({ cells }) => cells[0]), 'Кандидат');
for (const { cells } of rows(read('data/kandydaty.md'), 'K')) {
  const decision = (cells.at(-1) ?? '').toLowerCase();
  if (!/^(очікує|так|ні|не знаю|спростовано)$/.test(decision)) {
    warnings.push(`${cells[0]}: рішення «${cells.at(-1)}» не з переліку: очікує / так / ні / не знаю / спростовано`);
  }
}

// --- номери, яких у репозиторії бути не повинно ---

// Десять цифр поспіль — найпевніша ознака податкового номера чи номера запису в реєстрі.
for (const file of ['data/derevo.md', 'data/kandydaty.md', 'data/dokazy.md', 'data/zapyty.md', ...[...cards.keys()].map((code) => `data/liudy/${code}.md`)]) {
  for (const [number, line] of read(file).split('\n').entries()) {
    if (/(?<![\d-])\d{10}(?![\d-])/.test(line)) {
      errors.push(`${file}:${number + 1}: десять цифр поспіль схожі на номер документа. Такі номери в репозиторії не зберігають`);
    }
  }
}

for (const text of errors) console.log('ПОМИЛКА ', text);
for (const text of warnings) console.log('увага    ', text);
if (family.length) {
  console.log('\nБрати й сестри за деревом:');
  for (const text of family) console.log(text);
}
if (relatives.length) {
  console.log('\nРодичі без відомих батьків:');
  for (const person of relatives) console.log(`  ${person.code} ${person.name} — ${person.about}`);
}
console.log(
  `\nУ дереві ${people.length}, родичів без батьків ${relatives.length}, доказів ${proofs.length}.` +
    ` Помилок: ${errors.length}, попереджень: ${warnings.length}.`,
);
process.exit(errors.length ? 1 : 0);
