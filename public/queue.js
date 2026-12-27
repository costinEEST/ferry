// The rules for what is on offer, to whom and for how long. Pure functions, so they can be tested on their own.
import { MAX_FILE_TYPE, MAX_ITEMS, MAX_OFFER_BYTES, MAX_TEXT, OFFER_LIFETIME, TEXT_KIND } from './constants.js';
import { cleanFileName, toBytes } from './utils.js';

export const isFresh = ({ at }, now = Date.now()) => now - at < OFFER_LIFETIME;

/** Take as many files as still fit, in order. */
export function takeWhatFits(files, held, max = MAX_ITEMS) {
  const room = Math.max(0, max - held);
  return { accepted: files.slice(0, room), refused: files.slice(room) };
}

const isFor = (item, peer) => !item.to || item.to.includes(peer);

/** What to tell a device we have for it. A file it is fetching right now stays listed until that ends. */
export const offersFor = (outbox, peer, { now = Date.now(), isMoving = () => false } = {}) =>
  outbox
    .filter((item) => isFor(item, peer) && !item.got.includes(peer) && (isFresh(item, now) || isMoving(item)))
    .map(({ id, name, size, type, at, kind }) => ({
      id,
      name,
      size,
      type: type.slice(0, MAX_FILE_TYPE),
      at,
      ...(kind && { kind }),
    }));

/** The file a device asked for, if we still offer it to that device. */
export const findOffer = (outbox, id, peer, now = Date.now()) =>
  outbox.find((item) => item.id === id && isFor(item, peer) && isFresh(item, now));

/** Files from the share menu that wait for a yes: this account's own, and those shared while signed out. */
export const sharesToConfirm = (shares, account, { now = Date.now(), except = () => false } = {}) =>
  shares.filter((s) => (s.account == null || s.account === account) && isFresh(s, now) && !except(s));

/** The database returns shares in random order. Oldest first, and in the order they were picked. */
export const inShareOrder = (a, b) => a.at - b.at || (a.n ?? 0) - (b.n ?? 0);

/** Check a list of offers from another device. */
export const readOffers = (items) =>
  (Array.isArray(items) ? items : [])
    .filter((raw) => typeof raw?.id === 'string' && Number.isSafeInteger(raw.size) && raw.size >= 0)
    .map((raw) => ({
      id: raw.id,
      name: cleanFileName(raw.name),
      size: raw.size,
      type: String(raw.type || '').slice(0, MAX_FILE_TYPE),
      // A text is fetched and shown without asking, so don't take the other side's word for what is one.
      ...(raw.kind === TEXT_KIND && raw.size > 0 && raw.size <= MAX_TEXT && { kind: TEXT_KIND }),
    }));

/** Cut a list of offers into parts that each fit in one message. An empty list is one empty part. */
export function splitOffers(items, max = MAX_OFFER_BYTES) {
  const parts = [[]];
  let size = 0;
  for (const item of items) {
    const bytes = toBytes(JSON.stringify(item)).length + 1;
    if (size + bytes > max && parts.at(-1).length) {
      parts.push([]);
      size = 0;
    }
    parts.at(-1).push(item);
    size += bytes;
  }
  return parts;
}

/** Put the parts back together. Returns the whole list, or null while some of it is missing: a file that is not
    on the list counts as withdrawn, so half a list must never be used. `unfinished` is a Map kept by the caller. */
export function joinOffers(unfinished, { from, items, list, part, parts = 1 }) {
  if (parts === 1) {
    unfinished.delete(from);
    return items;
  }
  if (typeof list !== 'string' || !list || list.length > 64) return null;
  if (!Number.isInteger(parts) || parts < 1 || parts > MAX_ITEMS) return null;
  if (!Number.isInteger(part) || part < 0 || part >= parts || !Array.isArray(items)) return null;
  let waiting = unfinished.get(from);
  if (!waiting || waiting.list !== list || waiting.parts !== parts) {
    waiting = { list, parts, got: new Map() }; // a newer list replaces one that never arrived in full
    unfinished.set(from, waiting);
  }
  waiting.got.set(part, items);
  if (waiting.got.size < parts) return null;
  unfinished.delete(from);
  return Array.from({ length: parts }, (_, i) => waiting.got.get(i)).flat();
}
