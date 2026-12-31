// Worker: writes one incoming file straight to this browser's private storage, so a 1 GB file never sits in memory.
// When all of it is there, it reads the file back and works out its fingerprint.
import { BLOCK, BUSY_EVERY } from './constants.js';
import { blockLength, Fingerprint } from './fingerprint.js';
import { openFolder } from './store.js';

let handle,
  position = 0;

self.onmessage = async ({ data: m }) => {
  try {
    if (m.open) {
      const file = await (await openFolder(m.folder)).getFileHandle(m.open, { create: true });
      // A page that has just closed can hold the file for a moment.
      for (let i = 0; !handle; i++) {
        try {
          handle = await file.createSyncAccessHandle();
        } catch (e) {
          if (i > 20) throw e;
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      position = handle.getSize();
      if (position > m.size) {
        handle.truncate(0);
        position = 0;
      }
      postMessage({ opened: position });
    } else if (m.chunk) {
      const bytes = new Uint8Array(m.chunk);
      if (handle.write(bytes, { at: position }) !== bytes.length)
        throw new DOMException('Disk full', 'QuotaExceededError');
      position += bytes.length;
      postMessage({ written: position });
    } else if (m.check) {
      handle.flush();
      const print = await fingerprint(handle, position);
      if (print) postMessage({ print });
    } else if (m.close) {
      handle?.flush();
      handle?.close();
      handle = undefined;
      postMessage({ closed: position });
    }
  } catch (error) {
    try {
      handle?.close();
    } catch {
      /* nothing more to do */
    }
    handle = undefined;
    postMessage({ error: error?.name || 'Error' });
  }
};

/** Of what is stored, not of what arrived. Gives nothing if the file is closed meanwhile. */
async function fingerprint(file, size) {
  const print = new Fingerprint(size);
  const buffer = new Uint8Array(BLOCK);
  let saidAt = performance.now();
  for (let i = 0; i < print.blocks; i++) {
    const block = buffer.subarray(0, blockLength(size, i));
    if (file.read(block, { at: i * BLOCK }) !== block.length) throw new DOMException('Too short', 'NotReadableError');
    await print.add(i, block);
    if (handle !== file) return null;
    if (performance.now() - saidAt < BUSY_EVERY) continue;
    saidAt = performance.now();
    postMessage({ checking: true });
  }
  const text = await print.text();
  return handle === file ? text : null;
}
