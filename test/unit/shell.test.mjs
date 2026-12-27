import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

test('every script the page needs is saved for offline use', () => {
  const worker = read('public/sw.js');
  const scripts = readdirSync(new URL('../../public', import.meta.url)).filter(
    (f) => f.endsWith('.js') && f !== 'sw.js',
  );
  for (const file of scripts) assert.ok(worker.includes(`'/${file}'`), `${file} is missing from SHELL in sw.js`);
});

test('the site is set up for costinEEST, and Android can share any file to it', () => {
  assert.match(read('wrangler.jsonc'), /"ALLOWED_GITHUB_LOGINS": "costinEEST"/);
  const { share_target: target } = JSON.parse(read('public/manifest.webmanifest'));
  assert.deepEqual([target.action, target.method, target.enctype], ['/share', 'POST', 'multipart/form-data']);
  assert.deepEqual(target.params.files, [{ name: 'files', accept: ['*/*'] }]);
});
