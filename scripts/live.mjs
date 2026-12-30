// After a deploy, parts of Cloudflare can give out old files for a moment. Wait until the site has every file of
// public/, several times in a row. It only knows what the network gives to this computer.
import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../public/', import.meta.url)); // a path, as the folder's name can have spaces
const list = () =>
  readdirSync(ROOT, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.name.startsWith('.') && entry.name !== '_headers')
    .map((entry) => relative(ROOT, join(entry.parentPath, entry.name)));

async function isLive(site, name) {
  try {
    const url = new URL(name === 'index.html' ? '/' : `/${name.split(sep).map(encodeURIComponent).join('/')}`, site);
    const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(10_000) });
    return response.ok && readFileSync(join(ROOT, name)).equals(Buffer.from(await response.arrayBuffer()));
  } catch {
    return false;
  }
}

/** Gives the names of the files that are not live in the end. */
export async function waitUntilLive(site, { rounds = 4, pause = 5000, limit = 120_000, names = list() } = {}) {
  const end = Date.now() + limit;
  for (let good = 0; ; ) {
    const live = await Promise.all(names.map((name) => isLive(site, name)));
    const missing = names.filter((_, i) => !live[i]);
    good = missing.length ? 0 : good + 1;
    if (good === rounds) return [];
    if (Date.now() > end) return missing.length ? missing : ['(not often enough in a row)'];
    if (missing.length) console.log(`Not live yet: ${missing.join(', ')}`);
    await new Promise((resolve) => setTimeout(resolve, pause));
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  const site = process.argv[2] ?? process.env.FERRY_URL ?? 'https://ferry.costineest.workers.dev';
  console.log(`Comparing ${site} with public/…`);
  const missing = await waitUntilLive(site);
  if (missing.length) {
    console.error(`NOT live: ${missing.join(', ')}. The deploy itself went through. Run \`npm run live\` again soon.`);
    process.exit(1);
  }
  console.log('All files are live.');
}
