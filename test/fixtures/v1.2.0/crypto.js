/* Pairing code and encryption.
   The pairing code is 128 random bits. The server only ever sees `id`, a one-way fingerprint of it.
   Each sealed message names its sender and receiver, so the server can't redirect one either. */
import { fromBase64Url, fromBytes, joinBytes, toBase64Url, toBytes } from './utils.js';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // no I, L, O or U, so codes are easy to read aloud
const IV_BYTES = 12;

export function newCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let bits = 0;
  let n = 0;
  let out = '';
  for (const byte of bytes) {
    bits = (bits << 8) | byte;
    n += 8;
    while (n >= 5) {
      n -= 5;
      out += ALPHABET[(bits >> n) & 31];
    }
    bits &= (1 << n) - 1;
  }
  return out + ALPHABET[(bits << (5 - n)) & 31]; // 26 characters
}

/** Forgives spaces, lower case and look-alike letters. Returns null when it can't be a pairing code. */
export function cleanCode(input) {
  const code = String(input ?? '')
    .toUpperCase()
    .replace(/[IL]/g, '1')
    .replace(/O/g, '0')
    .replace(/[^0-9A-Z]/g, '');
  return /^[0-9A-HJKMNP-TV-Z]{26}$/.test(code) ? code : null;
}

export async function keysFrom(code) {
  const base = await crypto.subtle.importKey('raw', toBytes(code), 'HKDF', false, ['deriveKey', 'deriveBits']);
  const derive = (info) => ({ name: 'HKDF', hash: 'SHA-256', salt: toBytes('ferry-v1'), info: toBytes(info) });
  const sealKey = await crypto.subtle.deriveKey(derive('seal'), base, { name: 'AES-GCM', length: 256 }, false, [
    'encrypt',
    'decrypt',
  ]);
  const id = new Uint8Array(await crypto.subtle.deriveBits(derive('id'), base, 64));
  return { code, seal: sealKey, id: [...id].map((b) => b.toString(16).padStart(2, '0')).join('') };
}

const parties = (from, to) => toBytes(`${from}>${to}`);

export async function seal(key, from, to, data) {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const algorithm = { name: 'AES-GCM', iv, additionalData: parties(from, to) };
  return toBase64Url(joinBytes(iv, await crypto.subtle.encrypt(algorithm, key, toBytes(JSON.stringify(data)))));
}

export async function unseal(key, from, to, sealed) {
  const bytes = fromBase64Url(sealed);
  const algorithm = { name: 'AES-GCM', iv: bytes.slice(0, IV_BYTES), additionalData: parties(from, to) };
  return JSON.parse(fromBytes(await crypto.subtle.decrypt(algorithm, key, bytes.slice(IV_BYTES))));
}
