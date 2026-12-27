/* What Ferry keeps in this browser.
   - One database for the device itself: who is signed in, a scanned pairing code, and files from the share
     menu that nobody has sent yet.
   - One database and one folder for each GitHub account: device ID, pairing keys, files sent and received.
     An account never opens another account's database, so nothing can cross over. */
import { ACCOUNT_DB_PREFIX, DEVICE_DB, FOLDER_PREFIX, LEGACY_DB, LEGACY_FOLDER } from './constants.js';
import { isFresh } from './queue.js';

function database(name, stores) {
  let opening;
  const open = () => {
    opening ??= new Promise((resolve, reject) => {
      const request = indexedDB.open(name, 1);
      request.onupgradeneeded = () => {
        for (const [store, options] of Object.entries(stores)) request.result.createObjectStore(store, options);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => {
        opening = undefined;
        reject(request.error);
      };
    });
    return opening;
  };
  async function run(store, mode, action) {
    const tx = (await open()).transaction(store, mode);
    const request = action(tx.objectStore(store));
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve(request.result);
      tx.onerror = tx.onabort = () => reject(tx.error || request.error);
    });
  }
  return {
    name,
    get: (store, key) => run(store, 'readonly', (s) => s.get(key)),
    all: (store) => run(store, 'readonly', (s) => s.getAll()),
    put: (store, value, key) => run(store, 'readwrite', (s) => (key === undefined ? s.put(value) : s.put(value, key))),
    remove: (store, key) => run(store, 'readwrite', (s) => s.delete(key)),
    /** Remove a value only if it is still the one we expect. */
    removeIf: (store, key, expected) =>
      run(store, 'readwrite', (s) => {
        const found = s.get(key);
        found.onsuccess = () => {
          if (found.result === expected) s.delete(key);
        };
        return found;
      }),
    /** Write `value` under every key that is still free. Returns the keys that hold it now. */
    async claim(store, keys, value) {
      const held = [];
      await run(store, 'readwrite', (s) => {
        for (const key of keys) {
          const found = s.get(key);
          found.onsuccess = () => {
            if (found.result === undefined) s.put(value, key);
            if (found.result === undefined || found.result === value) held.push(key);
          };
        }
        return {};
      });
      return held;
    },
  };
}

const byId = { keyPath: 'id' };
export const deviceDb = database(DEVICE_DB, { kv: undefined, shared: byId });

/* ---------- files from the share menu ----------
   A file shared while signed out belongs to nobody, until an account says to send it. That is noted next to the
   file and not in its record: writing the record again would copy the file, which fails when storage is full. */
const ownerKey = (id) => `share-owner:${id}`;

export async function waitingShares() {
  const shares = await deviceDb.all('shared');
  return Promise.all(
    shares.map(async (share) => ({
      ...share,
      account: share.account ?? (await deviceDb.get('kv', ownerKey(share.id))) ?? null,
    })),
  );
}
/** Make an account the owner of these shares, for good. Returns those that are its own now. */
export async function claimShares(shares, accountId) {
  const free = shares.filter((share) => share.account == null);
  const held = await deviceDb.claim(
    'kv',
    free.map((share) => ownerKey(share.id)),
    accountId,
  );
  return shares.filter((share) => share.account === accountId || held.includes(ownerKey(share.id)));
}
export async function removeShare(id) {
  await deviceDb.remove('shared', id);
  await deviceDb.remove('kv', ownerKey(id));
}

const accounts = new Map();
/** The private storage of one GitHub account, by its numeric ID (names can be changed and reused). */
export async function openAccount(id) {
  if (!/^\d+$/.test(String(id))) throw new Error('An account needs a numeric GitHub ID');
  const legacy = (await deviceDb.get('kv', 'legacyOwner')) === id;
  const name = legacy ? LEGACY_DB : ACCOUNT_DB_PREFIX + id;
  if (!accounts.has(name)) accounts.set(name, database(name, { kv: undefined, outbox: byId, inbox: byId }));
  return { id, db: accounts.get(name), folder: legacy ? LEGACY_FOLDER : FOLDER_PREFIX + id };
}

export const openFolder = async (name) =>
  (await navigator.storage.getDirectory()).getDirectoryHandle(name, { create: true });

/* ---------- data from version 1.0, which didn't record whose it was ---------- */

/** Look without creating: opening a database that doesn't exist would make an empty one. */
const exists = (name) =>
  new Promise((resolve) => {
    const request = indexedDB.open(name);
    request.onupgradeneeded = () => request.transaction.abort();
    request.onsuccess = () => {
      request.result.close();
      resolve(true);
    };
    request.onerror = () => resolve(false);
  });

/** The old database, or null when there is none or an account has already claimed it. */
export async function unclaimedLegacy() {
  if ((await deviceDb.get('kv', 'legacyOwner')) !== undefined || !(await exists(LEGACY_DB))) return null;
  const db = database(LEGACY_DB, {});
  // Nobody may ever claim it, so its files still have to go after a day.
  for (const item of await db.all('outbox')) if (!isFresh(item)) await db.remove('outbox', item.id);
  for (const share of await db.all('shared')) if (!isFresh(share)) await db.remove('shared', share.id);
  for (const entry of await db.all('inbox')) {
    if (isFresh(entry)) continue;
    await db.remove('inbox', entry.id);
    if (entry.storeAs) await removeFile(LEGACY_FOLDER, entry.storeAs);
  }
  return db;
}

/** Give the old data to one account, for good. */
export async function claimLegacy(db, accountId) {
  for (const share of await db.all('shared')) {
    await deviceDb.put('shared', { ...share, account: accountId });
    await db.remove('shared', share.id);
  }
  await deviceDb.put('kv', accountId, 'legacyOwner');
}

export const removeFile = (folder, name) =>
  openFolder(folder)
    .then((dir) => dir.removeEntry(name))
    .catch(() => {});
