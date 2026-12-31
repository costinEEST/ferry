// Small pure helpers for the page, the service worker, the Worker and the tests.
import { MAX_DEVICE_NAME, MAX_FILE_NAME } from './constants.js';

const encoder = new TextEncoder();
export const toBytes = (text) => encoder.encode(text);
export const fromBytes = (bytes) => new TextDecoder().decode(bytes);

export function toBase64Url(bytes) {
  let binary = '';
  for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export const fromBase64Url = (text) =>
  Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

export function joinBytes(...parts) {
  const arrays = parts.map((part) => new Uint8Array(part));
  const out = new Uint8Array(arrays.reduce((n, a) => n + a.length, 0));
  let at = 0;
  for (const array of arrays) {
    out.set(array, at);
    at += array.length;
  }
  return out;
}

export const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function formatSize(bytes) {
  if (bytes < 1000) return `${bytes} B`;
  const units = ['kB', 'MB', 'GB', 'TB'];
  let n = bytes;
  let i = -1;
  do {
    n /= 1000;
    i++;
  } while (n >= 999.5 && i < units.length - 1);
  return `${n < 10 ? n.toFixed(1) : Math.round(n)} ${units[i]}`;
}

/** "a", "a and b", "a, b and c" */
export const listNames = (names) =>
  names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;

export const countFiles = (n) => (n === 1 ? '1 file' : `${n} files`);

// Control characters, and the marks that can make "exe.jpg" out of "gpj.exe".
const HIDDEN = /[\p{Cc}\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;
export const cleanFileName = (name) =>
  String(name).replace(HIDDEN, '').replace(/[/\\]/g, '_').slice(0, MAX_FILE_NAME) || 'file';

export const cleanDeviceName = (name) =>
  String(name ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_DEVICE_NAME) || 'Unnamed device';

const TYPES = {
  html: ['text/html'],
  js: ['text/javascript', 'application/javascript'],
  css: ['text/css'],
  webmanifest: ['application/manifest+json', 'application/json'],
  woff2: ['font/woff2', 'application/font-woff2'],
  png: ['image/png'],
};
/** Whether a browser would use this file of Ferry with this Content-Type header. The right bytes alone are not enough:
    it runs no script that comes as plain text, for example. */
export function hasRightType(path, header) {
  const type = (header ?? '').split(';')[0].trim().toLowerCase();
  return TYPES[path === '/' ? 'html' : path.split('.').at(-1)]?.includes(type) ?? false;
}
