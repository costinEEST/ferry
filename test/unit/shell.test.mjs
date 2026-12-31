import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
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

test('a deploy is only called live when every file was right several times in a row', async (t) => {
  let asked = 0;
  const wrong = new Set([1, 3]); // right in between, as it happens
  const site = createServer((_, response) => response.end(wrong.has(++asked) ? 'old' : read('public/utils.js')));
  t.after(() => site.close());
  await new Promise((resolve) => site.listen(0, resolve));
  const look = (limit) =>
    waitUntilLive(`http://localhost:${site.address().port}`, { rounds: 3, pause: 5, limit, names: ['utils.js'] });
  assert.deepEqual(await look(5000), []);
  assert.equal(asked, 6);
  for (let i = 0; i < 1000; i++) wrong.add(asked + i);
  assert.deepEqual(await look(50), ['utils.js']);
});

test('a set of files with any change in it gets another cache', () => {
  const nameOf = (worker) => worker.match(/^const CACHE = '(.*)';$/m)[1];
  const file = (path) => readFileSync(new URL(`../../public${path === '/' ? '/index.html' : path}`, import.meta.url));
  const now = nameOf(read('public/sw.js'));
  assert.equal(nameOf(stamped(file)), now);
  for (const changed of ['/', '/style.css', '/icons/badge.png', '/_headers'])
    assert.notEqual(nameOf(stamped((path) => (path === changed ? 'other' : file(path)))), now);
});

test('the comparison after a deploy works in a folder with spaces and accents in its name', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ferry-'));
  const checkout = join(dir, 'Ferry Review é #1');
  mkdirSync(join(checkout, 'public', 'sub folder'), { recursive: true });
  cpSync(new URL('../../scripts', import.meta.url), join(checkout, 'scripts'), { recursive: true });
  const files = { '/': 'page', '/a.js': 'a', '/sub folder/b c.js': 'b' };
  for (const [path, text] of Object.entries(files))
    writeFileSync(join(checkout, 'public', path === '/' ? 'index.html' : path), text);
  const site = createServer((q, r) => r.end(files[decodeURIComponent(q.url)] ?? 'missing'));
  t.after(() => {
    site.close();
    rmSync(dir, { recursive: true });
  });
  await new Promise((resolve) => site.listen(0, resolve));
  const { waitUntilLive: look } = await import(pathToFileURL(join(checkout, 'scripts', 'live.mjs')));
  const once = { rounds: 1, limit: 0 };
  const url = `http://localhost:${site.address().port}`;
  assert.deepEqual(await look(url, once), []);
  files['/sub folder/b c.js'] = 'old';
  assert.deepEqual(await look(url, once), [join('sub folder', 'b c.js')]);
});

test('the words about a comparison are easy to read in both colour modes', () => {
  const css = read('public/style.css');
  const colour = (name) => {
    const [, light, dark] = new RegExp(`--${name}: light-dark\\((#\\w{6}), (#\\w{6})\\)`).exec(css);
    return [light, dark];
  };
  const brightness = (hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => {
      const part = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
      return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  for (const name of ['good', 'quiet'])
    for (const [mode, hex] of colour(name).entries()) {
      const [darker, lighter] = [brightness(hex), brightness(colour('water')[mode])].sort((a, b) => a - b);
      const contrast = (lighter + 0.05) / (darker + 0.05);
      assert.ok(contrast >= 4.5, `${name}, ${mode ? 'dark' : 'light'}: ${contrast.toFixed(2)}`);
    }
});
