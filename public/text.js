// Texts and links. A text travels as a small file with `kind: 'text'`, so it gets the same encryption, expiry and
// destination as any other file. Pure functions: no page and no storage.
import { MAX_LINK, MAX_TEXT, PREVIEW_LENGTH, PREVIEW_LINES, TEXT_KIND, TEXT_NAME } from './constants.js';
import { cleanFileName, countFiles, formatSize } from './utils.js';

export const isText = (thing) => thing?.kind === TEXT_KIND;

/** The first words, to recognise a text by on the device that sends it. They never leave that device. */
function labelFor(text) {
  const letters = [...cleanLabel(text.trim().split('\n', 1)[0])];
  return letters.length > 60 ? `${letters.slice(0, 59).join('')}…` : letters.join('');
}
const cleanLabel = (line) => line.replace(/[\p{Cc}\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, ' ');

/** Make something to send out of a text: { file, kind, label }. Null when there is nothing in it.
    One that is too long to show in a list becomes an ordinary text file. */
export function textToSend(raw) {
  const text = String(raw ?? '').replace(/\r\n?/g, '\n');
  if (!text.trim()) return null;
  // The name is seen in lists and notifications, so it says nothing about what is inside.
  const file = new File([text], TEXT_NAME, { type: 'text/plain' });
  return file.size > MAX_TEXT ? { file } : { file, kind: TEXT_KIND, label: labelFor(text) };
}

/** What to call something on the device that sends it. */
export const labelOf = ({ kind, label, name, file }, hideWords = false) =>
  kind === TEXT_KIND && hideWords ? 'Text' : label || cleanFileName(name ?? file.name);

/** The file for "Save as .txt": made from the words on the page, never from what the other device called it. */
export const textFile = (text) => new File([text], TEXT_NAME, { type: 'text/plain;charset=utf-8' });

/** Only http and https, and no user name in front of the site: "https://bank.example@evil.example" misleads. */
export function safeLink(address) {
  try {
    const url = new URL(address);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

const count = (text, letter) => text.split(letter).length - 1;
/** A full stop or bracket after an address usually belongs to the sentence around it. */
function withoutEnding(address) {
  let end = address;
  for (;;) {
    const last = end.at(-1);
    const open = { ')': '(', ']': '[', '}': '{' }[last];
    if (open ? count(end, last) > count(end, open) : /[.,;:!?'’”»*]/.test(last ?? '')) end = end.slice(0, -1);
    else return end;
  }
}

/** Cut a text into pieces: { text } and { text, href }. Together the pieces are exactly the text. */
export function splitLinks(text) {
  const pieces = [];
  let done = 0;
  for (const match of text.matchAll(/(?<![\p{L}\p{N}])https?:\/\/[^\s<>"“”]+/giu)) {
    if (match[0].length > MAX_LINK) continue; // no real address, and slow to look through
    // An address on a line of its own is meant exactly as it stands. In a sentence it may have a full stop after it.
    const end = match.index + match[0].length;
    const before = text.slice(text.lastIndexOf('\n', match.index) + 1, match.index);
    const after = text.slice(end, text.indexOf('\n', end) < 0 ? undefined : text.indexOf('\n', end));
    const address = before.trim() || after.trim() ? withoutEnding(match[0]) : match[0];
    const href = safeLink(address);
    if (!href) continue;
    if (match.index > done) pieces.push({ text: text.slice(done, match.index) });
    pieces.push({ text: address, href });
    done = match.index + address.length;
  }
  if (done < text.length) pieces.push({ text: text.slice(done) });
  return pieces;
}

export const linksIn = (text) => [...new Set(splitLinks(text).flatMap(({ href }) => href ?? []))];

/** The start of a long text, so that one message doesn't fill the page. Gives { pieces, isCut }. */
export function previewOf(text, isWhole = false) {
  const pieces = splitLinks(text);
  if (isWhole) return { pieces, isCut: false };
  const lines = text.split('\n', PREVIEW_LINES + 1);
  let room = Math.min(PREVIEW_LENGTH, lines.length > PREVIEW_LINES ? lines.slice(0, -1).join('\n').length : Infinity);
  if (text.length <= room) return { pieces, isCut: false };
  if (/[\ud800-\udbff]/.test(text[room - 1])) room--; // not through the middle of an emoji
  const start = [];
  for (const piece of pieces) {
    if (room <= 0) break;
    start.push({ ...piece, text: piece.text.slice(0, room) });
    room -= piece.text.length;
  }
  return { pieces: [...start, { text: '…' }], isCut: true };
}

/** Is this address already in the text? */
const mentions = (text, address) =>
  text.split(/\s+/).includes(address) || (!!safeLink(address) && linksIn(text).includes(safeLink(address)));

/** Put together what came with a share. Apps often repeat the title or the link inside the text. */
export function joinShared({ title, text, url, names = [] }) {
  const [heading, body, link] = [title, text, url].map((part) =>
    typeof part === 'string' ? part.replace(/\r\n?/g, '\n') : '',
  );
  const lines = body.split('\n').map((line) => line.trim());
  const address = link.trim();
  const parts = [];
  const name = heading.trim();
  const isRepeated =
    lines.includes(name) ||
    name === address ||
    names.some((file) => file === name || file.replace(/\.[^.]+$/, '') === name) || // galleries do this
    (!!safeLink(name) && (safeLink(name) === safeLink(address) || mentions(body, name))) ||
    (body.trim().startsWith(name) && !/^[\p{L}\p{N}]/u.test(body.trim().slice(name.length)));
  if (name && !isRepeated) parts.push(name);
  if (body.trim()) parts.push(body);
  if (address && !mentions(body, address)) parts.push(address);
  return parts.join('\n');
}

/** "2 files", "1 text", "1 file and 2 texts" */
export function countThings(things) {
  const texts = things.filter(isText).length;
  const files = things.length - texts;
  const words = texts === 1 ? '1 text' : `${texts} texts`;
  if (!texts) return countFiles(files);
  return files ? `${countFiles(files)} and ${words}` : words;
}

/** What a notification needs to know. Never what a text says. `name` also has to make sense to older versions. */
export function newsOf(items, device, maxName) {
  const first = items.find((item) => !isText(item)) ?? items[0];
  const texts = items.filter(isText).length;
  return {
    name: first.name.slice(0, maxName),
    count: items.length,
    size: items.reduce((n, item) => n + item.size, 0),
    device,
    ...(texts && { texts }),
  };
}

/** The words of a notification. */
export function describeNews({ name, count, size, device, texts = 0 }) {
  const files = count - texts;
  if (!files)
    return texts === 1
      ? { title: `Text from ${device}`, body: 'Open Ferry to read it.' }
      : { title: `${texts} texts from ${device}`, body: 'Open Ferry to read them.' };
  if (files === 1)
    return {
      title: name,
      body: `${formatSize(size)} from ${device}${texts ? ', with a text' : ''}. Open to download.`,
    };
  const things = `${countFiles(files)}${texts ? ` and ${texts === 1 ? '1 text' : `${texts} texts`}` : ''}`;
  return { title: `${things} from ${device}`, body: `${formatSize(size)}. Open to download.` };
}
