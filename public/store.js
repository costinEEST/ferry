/* What Ferry keeps in this browser.
   - One database for the device itself: who is signed in, a scanned pairing code, and files from the share
     menu that nobody has sent yet.
   - One database and one folder for each GitHub account: device ID, pairing keys, files sent and received.
     An account never opens another account's database, so nothing can cross over. */
import {
  ACCOUNT_DB_PREFIX,
  DEVICE_DB,
  FOLDER_PREFIX,
  LEGACY_DB,
  LEGACY_FOLDER,
  REMOVE_PAUSE,
  REMOVE_TRIES,
} from './constants.js';
import { isFresh } from './queue.js';
import { wait } from './utils.js';

function database(name, stores) {
  let opening;
  let opened;
  const open = () => {
    opening ??= new Promise((resolve, reject) => {
      const request = indexedDB.open(name, 1);
      request.onupgradeneeded = () => {
        for (const [store, options] of Object.entries(stores)) request.result.createObjectStore(store, options);
      };
      request.onsuccess = () => {
        opened = request.result;
        resolve(opened);
      };
      request.onerror = () => {
        opening = undefined;
        reject(request.error);
      };
    });
    return opening;
  };
  const run = (store, mode, action) => transact(store, mode, (tx) => action(tx.objectStore(store)));
  /** One transaction: all of it happens or none, and nothing else gets in between. Gives the `result` of what
      `action` returns, read when everything is done. Once the database is open, it begins before this returns. */
  async function transact(names, mode, action) {
    const tx = (opened ?? (await open())).transaction(names, mode);
    const request = action(tx);
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve(request.result);
      // Every failure ends in an abort. Without a reason, someone aborted it or the page is closing.
      tx.onabort = () => reject(tx.error ?? new DOMException('Aborted', 'AbortError'));
    });
  }
  /** One change. A page that closes takes back what it has not committed, so that is done without waiting. */
  const change = (store, action) =>
    run(store, 'readwrite', (s) => {
      const request = action(s);
      s.transaction.commit?.();
      return request;
    });
  return {
    name,
    transact,
    get: (store, key) => run(store, 'readonly', (s) => s.get(key)),
    all: (store) => run(store, 'readonly', (s) => s.getAll()),
    keys: (store, range) => run(store, 'readonly', (s) => s.getAllKeys(range)),
    put: (store, value, key) => change(store, (s) => (key === undefined ? s.put(value) : s.put(value, key))),
    remove: (store, key) => change(store, (s) => s.delete(key)),
    /** Remove a value only if it is still the one we expect. */
    removeIf: (store, key, expected) =>
      run(store, 'readwrite', (s) => {
        const found = s.get(key);
        found.onsuccess = () => {
          if (found.result === expected) s.delete(key);
        };
        return found;
      }),
  };
}

/* A record with a large file takes a while to store, and what removes a record waits behind it. If the page closes
   meanwhile, the browser drops both, and what was removed would be back. So a removal is noted first, in `kv` of the
   account's database: no file is ever stored there, so nothing large can be in the way. (In the database of the device
   that isn't so: removing a share takes its `kv` and its files together.) */
const REMOVAL = 'removed:';
export const noteRemoval = (db, id) => db.put('kv', Date.now(), REMOVAL + id);
export const dropNote = (db, id) => db.remove('kv', REMOVAL + id);
/** The IDs of what was removed, as far as it isn't known to be gone. */
export const notedRemovals = async (db) =>
  (await db.keys('kv', IDBKeyRange.bound(REMOVAL, `${REMOVAL}\uffff`))).map((key) => key.slice(REMOVAL.length));

/** A delivery can reach a tab that hasn't heard about a removal yet. Never recreate the record. */
export const updateDelivery = (db, item) =>
  db.transact('outbox', 'readwrite', (tx) => {
    const files = tx.objectStore('outbox');
    const found = files.getKey(item.id);
    found.onsuccess = () => {
      if (found.result !== undefined) files.put(item);
    };
    return found;
  });

const byId = { keyPath: 'id' };
export const deviceDb = database(DEVICE_DB, { kv: undefined, shared: byId });

/* ---------- files from the share menu ----------
   A file shared while signed out belongs to nobody, until an account says to send it. That is noted next to the
   file and not in its record: writing the record again would copy the file, which fails when storage is full. */
const ownerKey = (id) => `share-owner:${id}`;
/** Always both together. A file read apart from its owner could look free after its owner removed it. */
const withShares = (mode, action) =>
  deviceDb.transact(['shared', 'kv'], mode, (tx) => action(tx.objectStore('shared'), tx.objectStore('kv')));

export const waitingShares = () =>
  withShares('readonly', (files, kv) => {
    const result = [];
    const all = files.getAll();
    all.onsuccess = () => {
      for (const file of all.result) {
        const share = { ...file, account: file.account ?? null };
        result.push(share);
        if (share.account !== null) continue;
        const owner = kv.get(ownerKey(share.id));
        owner.onsuccess = () => {
          share.account = owner.result ?? null;
        };
      }
    };
    return { result };
  });

/** Make an account the owner of these shares, for good. Returns those that are its own now, and still there.
    What didn't fit in storage (`unstored`) exists only in the page of the account that added it. */
export async function claimShares(shares, accountId) {
  const own = await withShares('readwrite', (files, kv) => {
    const result = new Set();
    for (const { id, account, unstored } of shares) {
      if (unstored) {
        if (account === accountId) result.add(id);
        continue;
      }
      const file = files.get(id);
      file.onsuccess = () => {
        if (!file.result) return;
        const owner = kv.get(ownerKey(id));
        owner.onsuccess = () => {
          const current = file.result.account ?? owner.result ?? null;
          if (current === null) kv.put(accountId, ownerKey(id));
          if (current === null || current === accountId) result.add(id);
        };
      };
    }
    return { result };
  });
  return shares.filter((share) => own.has(share.id));
}

export const removeShare = (id) =>
  withShares('readwrite', (files, kv) => {
    files.delete(id);
    const request = kv.delete(ownerKey(id));
    files.transaction.commit?.();
    return request;
  });

/** A share that was free when we last saw it may have been claimed since. Check both kinds of ownership
    in the same transaction as the deletion, so claimShares cannot come between them. */
export const removeShareIfOwnedOrFree = (id, accountId) =>
  withShares('readwrite', (files, kv) => {
    const file = files.get(id);
    const owner = kv.get(ownerKey(id));
    owner.onsuccess = () => {
      const current = file.result?.account ?? owner.result ?? null;
      if (current !== null && current !== accountId) return;
      files.delete(id);
      kv.delete(ownerKey(id));
    };
    return owner;
  });

const accounts = new Map();
/** The private storage of one GitHub account, by its numeric ID (names can be changed and reused). */
export async function openAccount(id) {
  if (!/^\d+$/.test(String(id))) throw new Error('An account needs a numeric GitHub ID');
  const legacy = (await deviceDb.get('kv', 'legacyOwner')) === id;
  const name = legacy ? LEGACY_DB : ACCOUNT_DB_PREFIX + id;
  if (!accounts.has(name)) accounts.set(name, database(name, { kv: undefined, outbox: byId, inbox: byId }));
  return { id, db: accounts.get(name), folder: legacy ? LEGACY_FOLDER : FOLDER_PREFIX + id };
}

/** Where this account wants its shares to go from this device: 'all', 'ask', or the device chosen last. */
export async function shareChoice(db) {
  const choice = (await db.get('kv', 'shareTo')) ?? 'all';
  return choice === 'last' ? ((await db.get('kv', 'lastTarget')) ?? 'ask') : choice;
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

/** Delete a private file, also if something still holds it for a moment. It never fails: what stays is deleted when
    Ferry opens again. */
export async function removeFile(folder, name) {
  for (let i = 0; i < REMOVE_TRIES; i++) {
    try {
      return await (await openFolder(folder)).removeEntry(name);
    } catch (error) {
      if (error.name !== 'NoModificationAllowedError' && error.name !== 'InvalidStateError') return;
      await wait(REMOVE_PAUSE);
    }
  }
}
