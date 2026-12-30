import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { waitUntilLive } from '../../scripts/live.mjs';
import { stamped } from '../../scripts/stamp.mjs';

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

test('every script the page needs is saved for offline use', () => {
  const worker = read('public/sw.js');
  const scripts = readdirSync(new URL('../../public', import.meta.url)).filter(
    (f) => f.endsWith('.js') && f !== 'sw.js',
  );
  for (const file of scripts) assert.ok(worker.includes(`'/${file}'`), `${file} is missing from SHELL in sw.js`);
});

test('the site is set up for costinEEST, and Android can share any file to it', () => {
  assert.match(read('wrangler.jsonc'), /"ALLOWED_GITHUB_IDS": "3479248"/);
  const { share_target: target } = JSON.parse(read('public/manifest.webmanifest'));
  assert.deepEqual([target.action, target.method, target.enctype], ['/share', 'POST', 'multipart/form-data']);
  assert.deepEqual(target.params.files, [{ name: 'files', accept: ['*/*'] }]);
});

test('the service worker knows the fingerprint of every file as it is now', () => {
  assert.ok(read('public/sw.js') === stamped(), 'run `npm run stamp` after changing a file in public');
});

test('a deploy is only called live when every file was right several times in a row', async () => {
  let asked = 0;
  const wrong = new Set([1, 3]); // right in between, as it happens
  const site = createServer((_, response) => response.end(wrong.has(++asked) ? 'old' : read('public/utils.js')));
  await new Promise((resolve) => site.listen(0, resolve));
  const look = (limit) =>
    waitUntilLive(`http://localhost:${site.address().port}`, { rounds: 3, pause: 5, limit, names: ['utils.js'] });
  assert.deepEqual(await look(5000), []);
  assert.equal(asked, 6);
  for (let i = 0; i < 1000; i++) wrong.add(asked + i);
  assert.deepEqual(await look(50), ['utils.js']);
  site.close();
});
