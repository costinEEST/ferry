// The rules for what is on offer, to whom and for how long. Pure functions, so they can be tested on their own.
import { MAX_ITEMS, OFFER_LIFETIME } from './constants.js';
import { cleanFileName } from './utils.js';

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
    .map(({ id, name, size, type, at }) => ({ id, name, size, type, at }));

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
    .map((raw) => ({ id: raw.id, name: cleanFileName(raw.name), size: raw.size, type: String(raw.type || '') }));
