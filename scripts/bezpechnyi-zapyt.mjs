// Завантажує файл лише з відкритої мережі. Посилання беруться зі звітів, тобто з чужих сторінок,
// тому адреси цього комп'ютера й домашньої мережі заборонено, зокрема після переадресації.
import { lookup as dnsLookup } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';

const REDIRECTS = 5;

const blocked = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked.addSubnet(network, prefix, 'ipv4');

// Публічні адреси IPv6 лежать у 2000::/3; усередині нього відкидаємо службові й тунельні.
const publicV6 = new BlockList();
publicV6.addSubnet('2000::', 3, 'ipv6');
const blockedV6 = new BlockList();
for (const [network, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
  blockedV6.addSubnet(network, prefix, 'ipv6');
}

export function isPublicAddress(address) {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, 'ipv4');
  if (family === 6) return publicV6.check(address, 'ipv6') && !blockedV6.check(address, 'ipv6');
  return false;
}

// З'єднання йде саме на перевірену адресу: другого запиту до DNS між перевіркою і з'єднанням немає.
function publicLookup(hostname, options, callback) {
  dnsLookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error);
    if (!addresses.length || !addresses.every(({ address }) => isPublicAddress(address))) {
      return callback(new Error('адреса не у відкритій мережі'));
    }
    if (options.all) return callback(null, addresses);
    return callback(null, addresses[0].address, addresses[0].family);
  });
}

function request(url, headers, { idle, signal }) {
  const { protocol, hostname } = url;
  if (protocol !== 'http:' && protocol !== 'https:') throw new Error('дозволено лише http і https');
  const host = hostname.replace(/^\[|\]$/g, '');
  // Для адреси, записаної цифрами, Node не викликає lookup, тож перевіряємо її тут.
  if (isIP(host) && !isPublicAddress(host)) throw new Error('адреса не у відкритій мережі');
  return new Promise((done, fail) => {
    const sent = (protocol === 'https:' ? https : http)
      .get(url, { headers, signal, lookup: publicLookup, agent: false }, done)
      .on('error', fail);
    // Час відлічується від останнього отриманого байта, а не від початку: велика книга
    // качається скільки треба, а мовчазний сайт не тримає нас годинами.
    sent.setTimeout(idle, () => sent.destroy(new Error('сайт перестав відповідати')));
  });
}

const megabytes = (bytes) => {
  const value = bytes / 1024 / 1024;
  return value >= 10 ? Math.round(value) : Math.round(value * 10) / 10;
};

function tooLarge(size, max) {
  const error = new Error(
    size ? `завеликий файл, ${megabytes(size)} МБ (межа ${megabytes(max)} МБ)` : `файл більший за ${megabytes(max)} МБ`,
  );
  error.tooLarge = true;
  if (size) error.size = size;
  return error;
}

function limiter(max) {
  let total = 0;
  return new Transform({
    transform(chunk, encoding, callback) {
      total += chunk.length;
      if (total > max) callback(tooLarge(0, max));
      else callback(null, chunk);
    },
  });
}

const DECODERS = { gzip: createGunzip, 'x-gzip': createGunzip, deflate: createInflate, br: createBrotliDecompress };

// Повертає { type, bytes }. Розмір рахує після розпакування, а не за заголовком сервера.
// Помилка відповіді несе `status` і `retryAfter`, щоб той, хто викликав, міг повторити запит.
export async function fetchPublic(address, { headers, max, idle = 120_000, overall = 600_000 }) {
  const signal = AbortSignal.timeout(overall);
  const stopped = (error) => {
    if (!signal.aborted) throw error;
    const reached = new Error(`завантаження тривало довше за ${Math.round(overall / 60_000)} хв`);
    reached.fatal = true;
    throw reached;
  };
  let url = new URL(address);
  for (let hop = 0; hop <= REDIRECTS; hop++) {
    // Зрив за загальним часом приходить як звичайний обрив з'єднання. Якщо не позначити
    // його окремо, той, хто викликав, повторить запит і чекатиме ще стільки ж.
    const response = await request(url, { ...headers, 'accept-encoding': 'gzip, br' }, { idle, signal }).catch(stopped);
    const { statusCode, headers: received } = response;
    if ([301, 302, 303, 307, 308].includes(statusCode) && received.location) {
      response.destroy();
      url = new URL(received.location, url);
      continue;
    }
    if (statusCode < 200 || statusCode > 299) {
      response.destroy();
      const error = new Error(`відповідь ${statusCode}`);
      error.status = statusCode;
      const after = Number(received['retry-after']);
      if (Number.isFinite(after)) error.retryAfter = after;
      throw error;
    }
    // Розмір, обіцяний сервером, перевіряємо до тіла відповіді: інакше метрична книга на
    // 400 МБ викачається цілком лише для того, щоб її відкинули. Стиснене тіло не буває
    // меншим за межу, коли розпаковане її перевищує, тож перевірка безпечна за будь-якого стиснення.
    const declared = Number(received['content-length']);
    if (Number.isFinite(declared) && declared > max) {
      response.destroy();
      throw tooLarge(declared, max);
    }
    const encoding = (received['content-encoding'] ?? 'identity').trim().toLowerCase();
    if (encoding !== 'identity' && !DECODERS[encoding]) {
      response.destroy();
      throw new Error('невідоме стиснення відповіді');
    }
    const chunks = [];
    const sink = new Writable({
      write(chunk, _, callback) {
        chunks.push(chunk);
        callback();
      },
    });
    const decoder = DECODERS[encoding] ? [DECODERS[encoding]()] : [];
    await pipeline([response, ...decoder, limiter(max), sink]).catch(stopped);
    return { type: received['content-type'] ?? '', bytes: Buffer.concat(chunks) };
  }
  throw new Error('забагато переадресацій');
}
