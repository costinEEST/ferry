// Folders. A folder is sent as one zip archive, which zipper.js writes straight to this browser's private storage.
// Here: reading what is in a folder, the rules for names, and running that worker.
import { ARCHIVE_LOCK, MAX_FILE_NAME, MAX_FOLDER_FILES, PACKED_TYPES } from './constants.js';
import { openFolder } from './store.js';
import { cleanFileName, formatSize, toBytes, wait } from './utils.js';

/** Why a folder could not be prepared. `path` is the file it is about, if it is about one. */
export class FolderError extends Error {
  constructor(code, details = {}) {
    super(code);
    Object.assign(this, { code, ...details });
  }
}

/* ---------- rules ---------- */
export const zipNameOf = (name) => `${(name ? cleanFileName(name) : 'folder').slice(0, MAX_FILE_NAME - 4)}.zip`;

/** Photos, films and the like are packed already. Doing it again takes long and saves nothing. */
export const isPacked = (path) => PACKED_TYPES.has(/\.([^./]+)$/.exec(path)?.[1].toLowerCase());

/** One name inside the archive. The names come from the file system, so this changes something only when a name would
    mean something else where it is unpacked: "\" separates folders on Windows, and ".." leaves the folder. */
export function safePart(name) {
  const part = String(name).replace(/[/\\]/g, '_').replace(/\0/g, '');
  return /^\.{0,2}$/.test(part) ? '_' : part;
}

/** The most the archive can take: everything as it is, and for each file its name twice with some details. */
export const mostBytes = (list) =>
  list.reduce(
    (sum, { path, file }) => sum + (file ? Math.ceil(file.size * 1.001) : 0) + 2 * toBytes(path).length + 300,
    1000,
  );

/** What to tell the user. */
export const folderProblem = ({ code, path, need, free }) =>
  ({
    many: `This folder has more than ${MAX_FOLDER_FILES.toLocaleString('en')} files and folders. Send its parts one by one.`,
    unreadable: `“${path}” could not be read, so the folder was not sent. Check that you can open it, then add the folder again.`,
    changed: `“${path}” changed or disappeared meanwhile, so the folder was not sent. Add the folder again.`,
    space: `This folder needs up to ${formatSize(need ?? 0)} of space in this browser, and there is ${formatSize(free ?? 0)}. Free some up, or send its parts one by one.`,
    full: 'This device ran out of space while preparing the folder. Free some up, then add the folder again.',
  })[code] ??
  'This browser could not prepare the folder. Private windows may not allow it. Try again in a normal window.';

/* ---------- reading ----------
   Every reader gives a list of { path, file }, with folders as { path: 'Photos/2026/' }, also the empty ones. */
function collector(signal, onCount) {
  const list = [];
  return {
    list,
    add(path, file) {
      if (signal.aborted) throw new FolderError('cancelled');
      if (list.length >= MAX_FOLDER_FILES) throw new FolderError('many');
      list.push(file ? { path, file } : { path });
      onCount(list.length);
    },
  };
}
const unreadable = (path) => () => {
  throw new FolderError('unreadable', { path });
};

/** A folder that was dropped or pasted (FileSystemDirectoryEntry). */
export const fromEntry = (root) => ({
  name: root.name,
  async read(signal, onCount) {
    const { list, add } = collector(signal, onCount);
    const walk = async (dir, path) => {
      add(path);
      const reader = dir.createReader();
      for (;;) {
        // It gives at most 100 at a time, and an empty list at the end.
        const some = await new Promise((resolve, reject) => reader.readEntries(resolve, reject)).catch(
          unreadable(path),
        );
        if (!some.length) return;
        const files = await Promise.all(
          some.map((entry) => {
            const at = path + safePart(entry.name);
            return entry.isFile && new Promise((resolve, reject) => entry.file(resolve, reject)).catch(unreadable(at));
          }),
        );
        for (const [i, entry] of some.entries()) {
          const at = path + safePart(entry.name);
          if (entry.isDirectory) await walk(entry, `${at}/`);
          else add(at, files[i]);
        }
      }
    };
    await walk(root, `${safePart(root.name || 'folder')}/`);
    return list;
  },
});

/** A folder from the system's own window (FileSystemDirectoryHandle). */
export const fromHandle = (root) => ({
  name: root.name,
  async read(signal, onCount) {
    const { list, add } = collector(signal, onCount);
    const walk = async (dir, path) => {
      add(path);
      const inside = [];
      try {
        for await (const handle of dir.values()) inside.push(handle);
      } catch {
        unreadable(path)();
      }
      for (const handle of inside) {
        const at = path + safePart(handle.name);
        if (handle.kind === 'directory') await walk(handle, `${at}/`);
        else add(at, await handle.getFile().catch(unreadable(at)));
      }
    };
    await walk(root, `${safePart(root.name || 'folder')}/`);
    return list;
  },
});

/** A folder from <input webkitdirectory>, for browsers without that window. They leave out empty folders. */
export const fromFiles = (files) => ({
  name: files[0].webkitRelativePath.split('/')[0],
  async read(signal, onCount) {
    const { list, add } = collector(signal, onCount);
    const known = new Set();
    for (const file of files) {
      const parts = file.webkitRelativePath.split('/').map(safePart);
      for (let i = 1; i < parts.length; i++) {
        const path = `${parts.slice(0, i).join('/')}/`;
        if (!known.has(path)) add(path);
        known.add(path);
      }
      add(parts.join('/'), file);
    }
    return list;
  },
});

/** Split what was dropped or pasted. Has to be called while the event is handled: the browser takes it away after. */
export function filesAndFolders(transfer) {
  const files = [];
  const folders = [];
  for (const item of transfer.items) {
    if (item.kind !== 'file') continue;
    const entry = item.webkitGetAsEntry?.();
    if (entry?.isDirectory) folders.push(fromEntry(entry));
    else {
      const file = item.getAsFile();
      if (file) files.push(file);
    }
  }
  return { files, folders };
}

/* ---------- making the archive ---------- */
/** Held while an archive is being made, so that a page which opens meanwhile doesn't take it for a leftover. */
export const whileMaking = (storeAs, action) => navigator.locks.request(ARCHIVE_LOCK + storeAs, action);

export async function checkSpace(list) {
  const { quota, usage } = (await navigator.storage?.estimate?.()) ?? {};
  if (quota === undefined) return;
  const [need, free] = [mostBytes(list), Math.max(0, quota - usage)];
  if (need > free) throw new FolderError('space', { need, free });
}

/** Write the archive to `storeAs` in the private `folder`. Whoever calls this removes the file if it fails. */
export function makeArchive(list, { folder, storeAs, signal, onProgress }) {
  const worker = new Worker('/zipper.js', { type: 'module' });
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new FolderError('cancelled'));
    // Let it close its file itself. If it is stuck, for example on a disk that doesn't answer, don't wait for it.
    const stop = () => {
      worker.postMessage({ stop: true });
      setTimeout(() => reject(new FolderError('cancelled')), 3000);
    };
    signal.addEventListener('abort', stop, { once: true });
    worker.onerror = () => reject(new FolderError('disk'));
    worker.onmessage = ({ data }) => {
      if (data.error) reject(new FolderError(data.error, { path: data.path }));
      else if (data.done) resolve();
      else onProgress(data.have);
    };
    worker.postMessage({ list, folder, storeAs });
  }).finally(() => worker.terminate());
}

/** A worker that was just stopped can hold its file for a moment. */
export async function removeArchive(folder, storeAs) {
  for (let i = 0; i < 50; i++) {
    try {
      return await (await openFolder(folder)).removeEntry(storeAs);
    } catch (error) {
      if (error.name !== 'NoModificationAllowedError' && error.name !== 'InvalidStateError') return;
      await wait(100);
    }
  }
}
