// Writes the fingerprint of each file into public/sw.js, so that the service worker only keeps files that belong
// together. Run it after changing anything in public (`npm run stamp`). A unit test says when it was forgotten.
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';

const worker = new URL('../public/sw.js', import.meta.url);

const hash = (data) => createHash('sha256').update(data).digest('base64url');
const fromDisk = (path) => readFileSync(new URL(`../public${path === '/' ? '/index.html' : path}`, import.meta.url));

/** public/sw.js with the fingerprints that the files have now, and a cache name that belongs to exactly these.
    The headers count too: the kept page carries them, also the one that says which scripts may run. */
export function stamped(read = fromDisk) {
  const lines = [hash(read('/_headers'))];
  return readFileSync(worker, 'utf8')
    .replace(/^ {2}'(\/[^']*)': '[^']*',$/gm, (_, path) => {
      lines.push(`  '${path}': '${hash(read(path))}',`);
      return lines.at(-1);
    })
    .replace(/^const CACHE = '[^']*';$/m, () => `const CACHE = 'ferry-${hash(lines.join('\n')).slice(0, 16)}';`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) writeFileSync(worker, stamped());
