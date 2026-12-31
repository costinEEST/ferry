import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  cleanDeviceName,
  cleanFileName,
  countFiles,
  formatSize,
  fromBase64Url,
  hasRightType,
  joinBytes,
  listNames,
  toBase64Url,
} from '../../public/utils.js';

test('base64url survives a round trip and matches Node', () => {
  for (const length of [0, 1, 2, 3, 255]) {
    const bytes = Uint8Array.from({ length }, (_, i) => 255 - i);
    assert.equal(toBase64Url(bytes), Buffer.from(bytes).toString('base64url'));
    assert.deepEqual(fromBase64Url(toBase64Url(bytes)), bytes);
  }
});

test('joinBytes takes arrays, typed arrays and buffers', () => {
  assert.deepEqual(joinBytes([1], new Uint8Array([2, 3]), new Uint8Array([4]).buffer), new Uint8Array([1, 2, 3, 4]));
});

test('sizes are readable', () => {
  const sizes = { 0: '0 B', 999: '999 B', 1000: '1.0 kB', 999499: '999 kB', 999500: '1.0 MB', 2.4e6: '2.4 MB' };
  for (const [bytes, text] of Object.entries(sizes)) assert.equal(formatSize(Number(bytes)), text);
  assert.equal(formatSize(3e15), '3000 TB');
});

test('lists read like a sentence', () => {
  assert.equal(listNames([]), '');
  assert.equal(listNames(['a']), 'a');
  assert.equal(listNames(['a', 'b', 'c']), 'a, b and c');
  assert.equal(countFiles(1), '1 file');
  assert.equal(countFiles(2), '2 files');
});

test('file names from other devices are made safe', () => {
  assert.equal(cleanFileName('../../etc/passwd'), '.._.._etc_passwd');
  assert.equal(cleanFileName('photo\u202egpj.exe'), 'photogpj.exe');
  assert.equal(cleanFileName('a\u0000b\n.txt'), 'ab.txt');
  assert.equal(cleanFileName('\u0007'), 'file');
  assert.equal(cleanFileName('x'.repeat(500)).length, 200);
  assert.equal(cleanFileName('Notițe și poze.txt'), 'Notițe și poze.txt');
});

test('device names are trimmed and never empty', () => {
  assert.equal(cleanDeviceName('  My \n phone '), 'My phone');
  assert.equal(cleanDeviceName(undefined), 'Unnamed device');
  assert.equal(cleanDeviceName('x'.repeat(99)).length, 40);
});

test('a file is only taken with exactly the type that a browser uses it with', () => {
  const right = {
    '/': ['text/html', 'text/html; charset=utf-8', 'Text/HTML ;charset=UTF-8'],
    '/app.js': ['text/javascript', 'application/javascript', 'TEXT/JAVASCRIPT; charset=utf-8', ' text/javascript;'],
    '/vendor/zip-2.29.0.js': ['text/javascript'],
    '/style.css': ['text/css; charset=utf-8'],
    '/manifest.webmanifest': ['application/manifest+json', 'application/json'],
    '/a.woff2': ['font/woff2'],
    '/icons/badge.png': ['image/png'],
  };
  for (const [path, types] of Object.entries(right))
    for (const type of types) assert.equal(hasRightType(path, type), true, `${path} as ${type}`);
  const wrong = [
    'application/javascript+json',
    'text/javascript-x',
    'x-text/javascript',
    'text/plain',
    'text',
    ';',
    '',
  ];
  for (const type of [...wrong, 'text/plain; text/javascript', null, undefined])
    assert.equal(hasRightType('/app.js', type), false, `a script as ${type}`);
  assert.equal(hasRightType('/', 'text/javascript'), false);
  assert.equal(hasRightType('/style.css', 'text/html'), false);
  assert.equal(hasRightType('/unknown.xyz', 'text/plain'), false);
});
