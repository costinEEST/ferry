// Writes the fingerprint of each file into public/sw.js, so that the service worker only keeps files that belong
// together. Run it after changing anything in public (`npm run stamp`). A unit test says when it was forgotten.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const worker = new URL('../public/sw.js', import.meta.url);

/** public/sw.js with the fingerprints that the files have now. */
export function stamped() {
  return readFileSync(worker, 'utf8').replace(/^ {2}'(\/[^']*)': '[^']*',$/gm, (_, path) => {
    const file = new URL(`../public${path === '/' ? '/index.html' : path}`, import.meta.url);
    return `  '${path}': '${createHash('sha256').update(readFileSync(file)).digest('base64url')}',`;
  });
}

if (process.argv[1] === import.meta.filename) writeFileSync(worker, stamped());
