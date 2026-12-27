import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_TEXT, PREVIEW_LENGTH, PREVIEW_LINES, TEXT_KIND, TEXT_NAME } from '../../public/constants.js';
import { offersFor, readOffers } from '../../public/queue.js';
import {
  countThings,
  describeNews,
  joinShared,
  linksIn,
  newsOf,
  previewOf,
  safeLink,
  splitLinks,
  textFile,
  textToSend,
} from '../../public/text.js';

const shown = (text) =>
  previewOf(text)
    .pieces.map((p) => p.text)
    .join('');

test('a text keeps every line and space, and its name says nothing about it', async () => {
  const text = '  Buy:\n\t- milk\n\n- bread  \n';
  const { file, kind, label } = textToSend(text);
  assert.equal(await file.text(), text);
  assert.deepEqual([file.name, file.type, kind, label], [TEXT_NAME, 'text/plain', TEXT_KIND, 'Buy:']);
  assert.equal(await textToSend('a\r\nb\rc').file.text(), 'a\nb\nc', 'line endings from Windows');
  for (const nothing of ['', '  \n\t ', null, undefined]) assert.equal(textToSend(nothing), null);
  assert.equal([...textToSend('👍'.repeat(500)).label].length, 60);
});

test('a text that is too long to show becomes an ordinary file', () => {
  assert.equal(textToSend('x'.repeat(MAX_TEXT)).kind, TEXT_KIND);
  assert.deepEqual(Object.keys(textToSend('x'.repeat(MAX_TEXT + 1))), ['file']);
  assert.deepEqual(Object.keys(textToSend('船'.repeat(MAX_TEXT / 2))), ['file'], 'counted in bytes');
});

test('a device decides for itself what is a text, and never sends the words with the offer', () => {
  const offered = { id: 'a', name: TEXT_NAME, size: 5, type: 'text/plain', at: Date.now() };
  const item = { ...offered, to: null, got: [], ...textToSend('hello') };
  assert.deepEqual(offersFor([item], 'peer'), [{ ...offered, kind: TEXT_KIND }]);
  const kinds = [
    [{ kind: 'text', size: 5 }, 'text'],
    [{ kind: 'text', size: MAX_TEXT + 1 }, undefined],
    [{ kind: 'text', size: 0 }, undefined],
    [{ kind: 'other', size: 5 }, undefined],
    [{ size: 5 }, undefined],
  ];
  for (const [more, kind] of kinds) assert.equal(readOffers([{ ...offered, ...more }])[0].kind, kind);
});

test('only plain web addresses become links', () => {
  for (const bad of [
    'javascript:alert(1)',
    'data:text/html,<b>x</b>',
    'file:///etc/passwd',
    'ftp://a.example',
    'intent://a#Intent;end',
    'https://',
    'https://bank.example@evil.example/',
    'https://user:pass@evil.example/',
  ]) {
    assert.equal(safeLink(bad), null, bad);
    assert.deepEqual(linksIn(`see ${bad} now`), [], bad);
  }
  assert.equal(safeLink('HTTPS://Example.com'), 'https://example.com/');
});

test('links are found in a sentence, without the punctuation around them', () => {
  const cases = {
    'Look: https://a.example/x?q=1&r=2#top.': ['https://a.example/x?q=1&r=2#top'],
    '(see https://a.example/x)': ['https://a.example/x'],
    'https://en.wikipedia.example/wiki/Ferry_(boat), and': ['https://en.wikipedia.example/wiki/Ferry_(boat)'],
    'https://a.example\nhttp://b.example': ['https://a.example/', 'http://b.example/'],
    'twice https://a.example https://a.example/': ['https://a.example/'],
    '"https://a.example/x"': ['https://a.example/x'],
    'no link here': [],
  };
  for (const [text, links] of Object.entries(cases)) {
    assert.deepEqual(linksIn(text), links, text);
    assert.equal(
      splitLinks(text)
        .map((p) => p.text)
        .join(''),
      text,
      'nothing is lost',
    );
  }
  const started = performance.now();
  linksIn(`https://a.example/${')'.repeat(MAX_TEXT)}`);
  assert.ok(performance.now() - started < 500, 'a strange text cannot freeze the page');
});

test('a long text is shown in part, and links in it stay whole', () => {
  assert.deepEqual(previewOf('short'), { pieces: [{ text: 'short' }], isCut: false });
  const long = 'x'.repeat(PREVIEW_LENGTH * 3);
  assert.equal(shown(long).length, PREVIEW_LENGTH + 1);
  assert.equal(previewOf(long, true).pieces[0].text, long);
  const lines = Array.from({ length: 50 }, (_, i) => `line ${i}`).join('\n');
  assert.equal(shown(lines).split('\n').length, PREVIEW_LINES);
  const link = `https://a.example/${'y'.repeat(PREVIEW_LENGTH * 2)}`;
  assert.equal(previewOf(link).pieces[0].href, link);
  assert.ok(!/[\ud800-\udbff]…/.test(shown(`x${'👍'.repeat(PREVIEW_LENGTH)}`)));
  assert.ok(!previewOf('a\n'.repeat(PREVIEW_LINES - 1)).isCut);
});

test('what comes with a share is put together without repeating lines', () => {
  const url = 'https://news.example/story';
  const cases = [
    [{ title: 'Story', text: url }, `Story\n${url}`],
    [{ title: 'Story', text: `Story ${url}` }, `Story ${url}`],
    [{ title: 'New', text: 'Newspaper' }, 'New\nNewspaper'],
    [{ title: 'Story', text: 'Read this', url }, `Story\nRead this\n${url}`],
    [{ text: `Read ${url}`, url }, `Read ${url}`],
    [{ text: `Read ${url}/2`, url }, `Read ${url}/2\n${url}`],
    [{ title: url, url }, url],
    [{ title: 'Story', text: 'Story', url }, `Story\n${url}`],
    [{ text: 'one\r\n  two' }, 'one\n  two'],
    [{ title: url, text: `Read ${url} today` }, `Read ${url} today`],
    [{ title: `${url}/`, text: 'Read', url: `${url}/` }, `Read\n${url}/`],
    [{ title: 'https://a.example', url: 'https://a.example/' }, 'https://a.example/'],
    [{ title: 'IMG_1.jpg', names: ['IMG_1.jpg'] }, ''],
    [{ title: 'IMG_1', text: 'Beach', names: ['IMG_1.jpg', 'IMG_2.jpg'] }, 'Beach'],
    [{ title: ' ', text: '', url: null }, ''],
    [{}, ''],
  ];
  for (const [shared, expected] of cases) assert.equal(joinShared(shared), expected, JSON.stringify(shared));
});

test('notifications never say what a text contains, also on a device with an older version', () => {
  const items = (files, ...texts) => [
    ...texts.map((t) => ({ ...textToSend(t), name: TEXT_NAME, size: t.length })),
    ...files.map((name) => ({ name, size: 1000 })),
  ];
  const words = (...args) => Object.values(describeNews(newsOf(items(...args), 'Laptop', 120)));
  assert.deepEqual(words([], 'secret'), ['Text from Laptop', 'Open Ferry to read it.']);
  assert.deepEqual(words([], 'secret', 'secret'), ['2 texts from Laptop', 'Open Ferry to read them.']);
  assert.deepEqual(words(['a.jpg']), ['a.jpg', '1.0 kB from Laptop. Open to download.']);
  assert.deepEqual(words(['a.jpg'], 'secret'), ['a.jpg', '1.0 kB from Laptop, with a text. Open to download.']);
  assert.deepEqual(words(['a.jpg', 'b.jpg']), ['2 files from Laptop', '2.0 kB. Open to download.']);
  assert.equal(words(['a.jpg', 'b.jpg'], 'secret')[0], '2 files and 1 text from Laptop');
  assert.ok(!JSON.stringify(newsOf(items([], 'secret'), 'Laptop', 120)).includes('secret'));
  assert.equal(newsOf(items([], 'secret'), 'Laptop', 120).name, TEXT_NAME, 'what older versions show');
});

test('files and texts are counted apart', () => {
  const [f, t] = [{}, { kind: TEXT_KIND }];
  assert.deepEqual([[f], [t], [t, t], [f, t], [f, f, t, t]].map(countThings), [
    '1 file',
    '1 text',
    '2 texts',
    '1 file and 1 text',
    '2 files and 2 texts',
  ]);
});

test('an address that stands alone is opened exactly as it is', () => {
  for (const url of [
    'https://a.example/path!',
    'https://a.example/x.',
    'https://a.example/(a',
    "https://a.example/it's?",
  ]) {
    assert.deepEqual(linksIn(url), [safeLink(url)]);
    assert.deepEqual(linksIn(`  ${url} \n`), [safeLink(url)]);
    assert.deepEqual(linksIn(`Title\n${url}\nmore`), [safeLink(url)]);
  }
  assert.deepEqual(linksIn('see https://a.example/path!'), ['https://a.example/path']);
  assert.deepEqual(linksIn('https://a.example/path! is it'), ['https://a.example/path']);
  assert.deepEqual(linksIn('https://bank.example@evil.example/!'), []);
});

test('the other device has no say in what a text is saved as', async () => {
  const lie = { id: 'a', kind: 'text', name: 'note.html', type: 'text/html', size: 5 };
  assert.deepEqual(readOffers([lie]), [{ id: 'a', name: TEXT_NAME, size: 5, type: 'text/plain', kind: TEXT_KIND }]);
  const file = textFile('<b>hi</b>');
  assert.deepEqual([file.name, file.type, await file.text()], [TEXT_NAME, 'text/plain;charset=utf-8', '<b>hi</b>']);
});
