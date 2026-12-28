// Worker: packs a folder into one zip archive in this browser's private storage. Files are read and written in small
// pieces, so neither a large file nor the archive is ever in memory.
import { isPacked, isSafePath } from './folders.js';
import { openFolder } from './store.js';
import { configure, ERR_DUPLICATED_NAME, ZipWriter } from './vendor/zip-2.29.0.js';

// Ferry's security policy allows no workers from other addresses, and this is a worker already. Compressing is done
// by the browser itself (CompressionStream).
configure({ useWebWorkers: false });

const UNSAFE = 'Unsafe path';
const REASONS = { [UNSAFE]: 'name', [ERR_DUPLICATED_NAME]: 'clash' };
const stopping = new AbortController();
self.onmessage = ({ data }) => (data.stop ? stopping.abort() : pack(data));

async function pack({ list, folder, storeAs }) {
  let handle;
  let path; // what is being read, to name it if that fails
  let diskProblem; // set when it was the writing that failed
  try {
    const stored = await (await openFolder(folder)).getFileHandle(storeAs, { create: true });
    handle = await stored.createSyncAccessHandle();
    let at = 0;
    const zip = new ZipWriter(
      new WritableStream({
        write(bytes) {
          try {
            if (handle.write(bytes, { at }) !== bytes.length) throw new DOMException('Disk full', 'QuotaExceededError');
          } catch (error) {
            diskProblem = error.name === 'QuotaExceededError' ? 'full' : 'disk';
            throw error;
          }
          at += bytes.length;
        },
      }),
    );

    let have = 0;
    let told = 0;
    for (const { path: name, file } of list) {
      stopping.signal.throwIfAborted();
      path = name;
      if (!isSafePath(name)) throw new Error(UNSAFE);
      if (!file) {
        await zip.add(name, null, { directory: true });
        continue;
      }
      let size = 0;
      const counter = new TransformStream({
        async transform(bytes, controller) {
          // Let messages in, or a request to stop would wait for the whole file.
          if (Date.now() - told > 100) await new Promise((resolve) => setTimeout(resolve));
          stopping.signal.throwIfAborted();
          size += bytes.length;
          have += bytes.length;
          if (Date.now() - told > 100) {
            told = Date.now();
            postMessage({ have });
          }
          controller.enqueue(bytes);
        },
      });
      await zip.add(
        name,
        { readable: file.stream().pipeThrough(counter), size: file.size },
        { lastModDate: new Date(file.lastModified), level: isPacked(name) ? 0 : 6 },
      );
      if (size !== file.size) throw new DOMException('Not the size it had', 'NotReadableError');
    }
    stopping.signal.throwIfAborted();
    path = undefined;
    await zip.close();
    handle.flush();
    handle.close();
    postMessage({ done: at });
  } catch (error) {
    if (!stopping.signal.aborted) console.warn('Folder', error);
    try {
      handle?.close();
    } catch {
      /* closed already */
    }
    if (stopping.signal.aborted) return postMessage({ error: 'cancelled' });
    if (error.name === 'QuotaExceededError') diskProblem ??= 'full';
    postMessage(
      diskProblem || !path ? { error: diskProblem ?? 'disk' } : { error: REASONS[error.message] ?? 'changed', path },
    );
  }
}
