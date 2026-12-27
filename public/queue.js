// The rules for what is on offer, to whom and for how long. Pure functions, so they can be tested on their own.
import {
  MAX_FILE_TYPE,
  MAX_ITEMS,
  MAX_OFFER_BYTES,
  MAX_TEXT,
  OFFER_LIFETIME,
  TEXT_KIND,
  TEXT_NAME,
} from './constants.js';
import { cleanFileName, toBytes } from './utils.js';

export const isFresh = ({ at }, now = Date.now()) => now - at < OFFER_LIFETIME;

/** Take as many things as still fit, in order. Files that were shared with a caption go together with it or wait
    together with it. If there are more than the list can ever hold, the caption goes with the first of them. */
export function takeWhatFits(things, held, max = MAX_ITEMS) {
  let room = Math.max(0, max - held);
  const taken = new Set();
  for (const group of Map.groupBy(things, (thing) => thing.batch).values()) {
    const captions = group[0].batch === undefined ? [] : group.filter((thing) => thing.caption);
    const files = group.filter((thing) => !captions.includes(thing));
    const hasCaption = captions.length > 0 && files.length > 0;
    let some = group.slice(0, room);
    if (hasCaption && group.length > room) {
      const spare = room - captions.length;
      some = group.length > max && spare > 0 ? [...files.slice(0, spare), ...captions] : [];
    }
    for (const thing of some) taken.add(thing);
    room -= some.length;
  }
  return { accepted: things.filter((t) => taken.has(t)), refused: things.filter((t) => !taken.has(t)) };
}

/** Where things that wait may go: 'all', 'ask', or a device { id, name }. Only when all of them agree and the
    device is still there. In every other case the user has to choose. `lost` is the name of a device that is gone. */
export function destinationOf(waiting, findDevice) {
  const [first, ...others] = waiting.map((share) => share.to ?? 'ask');
  if (first === undefined) return { to: 'all' };
  if (others.some((to) => (to.id ?? to) !== (first.id ?? first))) return { to: 'ask' };
  if (!first.id) return { to: first === 'all' ? 'all' : 'ask' };
  const device = findDevice(first.id);
  return device ? { to: { id: device.id, name: device.name } } : { to: 'ask', lost: first.name };
}

/** Newest first, and what was sent together stays together, in the order it was sent. */
export function inArrivalOrder(entries) {
  const groupOf = ({ id, peer, item }) => (item.batch ? `${peer}:${item.batch}` : id);
  const newest = new Map();
  for (const entry of entries) newest.set(groupOf(entry), Math.max(entry.at, newest.get(groupOf(entry)) ?? 0));
  return [...entries].sort((a, b) => {
    const [x, y] = [groupOf(a), groupOf(b)];
    return newest.get(y) - newest.get(x) || (x < y ? -1 : x > y ? 1 : (a.item.n ?? 0) - (b.item.n ?? 0));
  });
}
export const inOutboxOrder = (a, b) => b.at - a.at || (a.n ?? 0) - (b.n ?? 0);

const isFor = (item, peer) => !item.to || item.to.includes(peer);

/** What to tell a device we have for it. A file it is fetching right now stays listed until that ends. */
export const offersFor = (outbox, peer, { now = Date.now(), isMoving = () => false } = {}) =>
  outbox
    .filter((item) => isFor(item, peer) && !item.got.includes(peer) && (isFresh(item, now) || isMoving(item)))
    .map(({ id, name, size, type, at, kind, batch, n }) => ({
      id,
      name,
      size,
      type: type.slice(0, MAX_FILE_TYPE),
      at,
      ...(kind && { kind }),
      ...(batch && { batch, n }),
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
    .map((raw) => {
      // A text is fetched and shown without asking, so don't take the other side's word for what is one, or for
      // what it would be saved as.
      const isWords = raw.kind === TEXT_KIND && raw.size > 0 && raw.size <= MAX_TEXT;
      const isInBatch =
        typeof raw.batch === 'string' &&
        raw.batch &&
        raw.batch.length <= 64 &&
        Number.isSafeInteger(raw.n) &&
        raw.n >= 0;
      return {
        id: raw.id,
        name: isWords ? TEXT_NAME : cleanFileName(raw.name),
        size: raw.size,
        type: isWords ? 'text/plain' : String(raw.type || '').slice(0, MAX_FILE_TYPE),
        ...(isWords && { kind: TEXT_KIND }),
        ...(isInBatch && { batch: raw.batch, n: raw.n }),
      };
    });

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
