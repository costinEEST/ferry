import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MAX_FILE_NAME, MAX_FOLDER_FILES } from '../../public/constants.js';
import {
  folderProblem,
  fromEntry,
  fromFiles,
  fromHandle,
  isPacked,
  mostBytes,
  safePart,
  zipNameOf,
} from '../../public/folders.js';
import { configure, ZipWriter } from '../../public/vendor/zip-2.29.0.js';

const read = (source, signal = new AbortController().signal, onCount = () => {}) => source.read(signal, onCount);
const paths = (list) => list.map(({ path }) => path);

/** What a browser gives for a dropped folder: at most 100 at a time, then an empty list. */
function entry(name, content) {
  if (!Array.isArray(content))
    return {
      name,
      isFile: true,
      file: (resolve, reject) => (content instanceof Error ? reject(content) : resolve(new File([content], name))),
    };
  return {
    name,
    isDirectory: true,
    createReader() {
      const left = content.map((args) => entry(...args));
      return { readEntries: (resolve) => resolve(left.splice(0, 100)) };
    },
  };
}
const handle = (name, content) =>
  Array.isArray(content)
    ? {
        name,
        kind: 'directory',
        async *values() {
          for (const args of content) yield handle(...args);
        },
      }
    : { name, kind: 'file', getFile: async () => new File([content], name) };
const TREE = [
  ['b.txt', 'b'],
  ['empty', []],
  [
    'Fișiere',
    [
      ['日本.txt', 'x'],
      ['deep', [['z', '']]],
    ],
  ],
];
const PATHS = [
  'Top/',
  'Top/b.txt',
  'Top/empty/',
  'Top/Fișiere/',
  'Top/Fișiere/日本.txt',
  'Top/Fișiere/deep/',
  'Top/Fișiere/deep/z',
];

test('a folder is read whole: nested and empty folders, and more than one list of files', async () => {
  assert.deepEqual(paths(await read(fromEntry(entry('Top', TREE)))), PATHS);
  assert.deepEqual(paths(await read(fromHandle(handle('Top', TREE)))), PATHS);
  const many = Array.from({ length: 250 }, (_, i) => [`${i}.txt`, 'x']);
  assert.equal((await read(fromEntry(entry('Top', many)))).length, 251);
  assert.deepEqual(paths(await read(fromEntry(entry('Top', [])))), ['Top/']);
});

test('the older way of choosing a folder keeps the paths', async () => {
  const file = (path) => Object.assign(new File(['x'], path.split('/').at(-1)), {});
  const files = ['Top/a.txt', 'Top/in/b.txt', 'Top/in/c.txt'].map((path) => {
    const one = file(path);
    Object.defineProperty(one, 'webkitRelativePath', { value: path });
    return one;
  });
  const source = fromFiles(files);
  assert.equal(source.name, 'Top');
  assert.deepEqual(paths(await read(source)), ['Top/', 'Top/a.txt', 'Top/in/', 'Top/in/b.txt', 'Top/in/c.txt']);
});

test('no name in an archive points outside its folder', async () => {
  for (const [name, expected] of [
    ['a.txt', 'a.txt'],
    ['..', '_'],
    ['.', '_'],
    ['', '_'],
    ['...', '...'],
    ['.hidden', '.hidden'],
    ['..\\..\\evil.exe', '.._.._evil.exe'],
    ['/etc/passwd', '_etc_passwd'],
    ['C:\\x', 'C:_x'],
  ])
    assert.equal(safePart(name), expected);
  const list = await read(fromEntry(entry('..', [['..', [['../x', '1']]]])));
  assert.deepEqual(paths(list), ['_/', '_/_/', '_/_/.._x']);
});

test('the archive has the name of the folder, and fits the limit for names', () => {
  assert.equal(zipNameOf('Vacanță 2026'), 'Vacanță 2026.zip');
  assert.equal(zipNameOf(''), 'folder.zip');
  assert.equal(zipNameOf('a/b\\c'), 'a_b_c.zip');
  assert.equal(zipNameOf('x'.repeat(500)).length, MAX_FILE_NAME);
  assert.ok(zipNameOf('x'.repeat(500)).endsWith('.zip'));
});

test('only what is packed already is stored as it is', () => {
  for (const path of ['a/B.JPG', 'film.mp4', 'x.tar.gz', 'a.docx']) assert.ok(isPacked(path), path);
  for (const path of ['a.txt', 'jpg', 'a.jpg/readme', 'a.bmp', 'noending.', '.zip/x', 'a.constructor'])
    assert.ok(!isPacked(path), path);
});

test('a folder with too much in it, one that cannot be read, and a cancelled one stop with a reason', async () => {
  const code = (expected, path) => (error) => error.code === expected && error.path === path;
  const half = Array.from({ length: MAX_FOLDER_FILES / 2 }, (_, i) => [`${i}`, '']);
  await assert.rejects(
    read(
      fromHandle(
        handle('Top', [
          ['a', half],
          ['b', half],
        ]),
      ),
    ),
    code('many'),
  );
  await assert.rejects(
    read(fromEntry(entry('Top', [['in', [['secret.txt', new Error('no')]]]]))),
    code('unreadable', 'Top/in/secret.txt'),
  );
  const controller = new AbortController();
  const reading = read(fromEntry(entry('Top', TREE)), controller.signal, (n) => n === 2 && controller.abort());
  await assert.rejects(reading, code('cancelled'));
  assert.match(folderProblem({ code: 'changed', path: 'Top/a.txt' }), /“Top\/a.txt” changed/);
  assert.match(folderProblem({ code: 'space', need: 5e9, free: 2e9 }), /5\.0 GB.*2\.0 GB/);
  assert.match(folderProblem(new Error('anything else')), /could not prepare/);
});

test('the space that is asked for is enough for what cannot be compressed', () => {
  const list = [{ path: 'Top/' }, { path: 'Top/a', file: { size: 1e9 } }];
  assert.ok(mostBytes(list) > 1e9 && mostBytes(list) < 1.01e9);
  assert.ok(mostBytes([{ path: 'ș'.repeat(1000) }]) > 4000, 'names count in bytes');
});

test('the zip library is the file it says it is', () => {
  const file = readFileSync(new URL('../../public/vendor/zip-2.29.0.js', import.meta.url));
  const about = readFileSync(new URL('../../public/vendor/README.md', import.meta.url), 'utf8');
  assert.ok(about.includes(createHash('sha256').update(file).digest('hex')));
});

test('the zip library writes archives that need ZIP64, and other tools read them', async (t) => {
  configure({ useWebWorkers: false });
  const dir = mkdtempSync(join(tmpdir(), 'ferry-zip64-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const parts = [];
  const zip = new ZipWriter(new WritableStream({ write: (bytes) => void parts.push(bytes.slice()) }));
  // Without ZIP64 an archive can hold 65,535 things. Folders are the quickest to add.
  const COUNT = 65_600;
  for (let i = 0; i < COUNT; i++) await zip.add(`Top/${i}/`, null, { directory: true });
  await zip.close();
  const path = join(dir, 'many.zip');
  writeFileSync(path, Buffer.concat(parts));
  const names = execFileSync('unzip', ['-Z1', path], { encoding: 'utf8', maxBuffer: 1e8 }).trim().split('\n');
  assert.equal(names.length, COUNT);
  assert.equal(names.at(-1), `Top/${COUNT - 1}/`);
});
