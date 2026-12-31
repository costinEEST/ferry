// A module, so it shares its code with the page.
import { unseal } from './crypto.js';
import { deviceDb, openAccount, shareChoice } from './store.js';
import { describeNews, joinShared, textToSend } from './text.js';
import { toBase64Url } from './utils.js';

/* `npm run stamp` writes the name and the fingerprints. The name comes from all fingerprints and the headers
   in _headers together, so each set of files has a cache of its own. */
const CACHE = 'ferry-YfaZYhuL2pHjLu0a';
/** What the page needs offline, with the fingerprint of each file. */
const SHELL = {
  '/': 'NL84mNO58dCMtqfTR7hLOibTacHVjhOEaD2UJs-kZJ8',
  '/style.css': 'UStj6aUkmIG39Su9c7pQ70150ND_P4vRkmJ-hUynYMc',
  '/repair.js': 'Qf1r3xvjGdrTL_LETlp42t7SOn6R50B4alEqO0SweDw',
  '/app.js': 'l2L5u2otqcSm5qXbMiRNWeGMje8epKW0gUAtI_8OBWc',
  '/constants.js': 'ZQjBQVfuB9N78r96OnSZWJPW_8HSjaM7rXATSxXCe7A',
  '/crypto.js': 'dVrEevJQ0aFg_m-JR2sf-GQ5ajXdirpxC7BIUlR6K0g',
  '/queue.js': 'D0UnD8s4vps0N7nWWFaK9TvcA7EycsJZ-hYuIkr2q-8',
  '/store.js': 'MuVIpxFrmvZVQFcojRmWFVo4ALw_OUuZpqV-xjyi4Ng',
  '/text.js': 'xsla94hJ0aoybnOH8MwepwCPR0MXdrX26sTHj4ggLHE',
  '/utils.js': 'XZ2lf25Js5AKOuI8_YahMDqxsysSfVoxrmMl7ifpJC4',
  '/hub.js': 'TBoZTIs7b2_fXh-BQf7DWQ4OpTVXvJ4B0Zbh2rt7vRg',
  '/transfer.js': 'U4KDVlV4GH0itf6NY-Xy1FLzOn9OTcDsa9yE7lXOyUM',
  '/connection.js': 'OZEDruVv7AVtmHxC7L9NtCou5y-ydCQMgAyBD2KHiF4',
  '/disk.js': 'tmfQjra2wkxQFrX31uoXIQiB4O4gOUcBtzWPM2Ng1Ok',
  '/fingerprint.js': 'TIpDDukB_CLhFnV_7iT5g7_Pbrs6OwZL2yammzSwwo4',
  '/folders.js': 'qkpgnfqCAfRtBBflVLxJOz9yZew9dJnFS4JLulnBDW0',
  '/zipper.js': 'qBUZpahvhmyS_bNE-IXHhIKCBQiVs0dd0m6cDTXxJsc',
  '/vendor/zip-2.29.0.js': 'xr41tAepkKU0-jmxh7vgwmNWrbZId3zZDC3wTeZ8FRk',
  '/vendor/qrcode.js': 'eeyG-ChWAFsciHkFz8z8--w4Icphx_1alS-qX3ePeRw',
  '/vendor/overpass-latin-wght-normal.woff2': 'bbo-7zzMPMVDIKKVBO3ybWzCogpMALdI3Hox3fhv3p8',
  '/vendor/overpass-latin-ext-wght-normal.woff2': 'LkjOCquedMk-2pIYqCKa3e8dIZBkMosSlbkxYWmypE0',
  '/manifest.webmanifest': '_XSrTILwYKC68cHAD4E_j-ACtBfVwaxFNJsazpkniZI',
  '/icons/icon-192.png': '_zvsQYJqXx_aYslcJWllM1yS9t_mS583vOsVvdofYzM',
  '/icons/badge.png': '7Cy83AuTfbIac_UoxRWvd3N-y3DJBFU2KxQqXw4KLIc',
};

/** A browser runs no script that comes as plain text, so the right bytes alone are not enough. */
const TYPES = {
  js: /^(text|application)\/(x-)?javascript\b/,
  css: /^text\/css\b/,
  webmanifest: /^application\/(manifest\+)?json\b/,
  woff2: /^(font|application)\//,
  png: /^image\/png\b/,
};
async function isRight(path, response) {
  if (!response?.ok || response.redirected) return false;
  const type = path === '/' ? /^text\/html\b/ : TYPES[path.split('.').at(-1)];
  if (!type.test(response.headers.get('Content-Type') ?? '')) return false;
  return toBase64Url(await crypto.subtle.digest('SHA-256', await response.clone().arrayBuffer())) === SHELL[path];
}
/** Just after an update the network can still give out an old file. Then this fails before anything is kept, the
    service worker before this one stays, and the browser tries again later. So the kept files always fit together. */
async function rightFile(path) {
  const response = await fetch(path, { cache: 'reload' });
  if (!(await isRight(path, response))) throw new Error(`Not the right ${path} yet`);
  return [path, response];
}
/** If only this script is new, the service worker before it uses the same cache. What is right in there is never
    written again. What is missing or wrong can only become right. */
async function keepAll() {
  const wasThere = await caches.has(CACHE);
  const missing = [];
  for (const path of Object.keys(SHELL))
    if (!wasThere || !(await isRight(path, await caches.match(path, { cacheName: CACHE })))) missing.push(path);
  const files = await Promise.all(missing.map(rightFile));
  if (!files.length) return;
  const cache = await caches.open(CACHE);
  const results = await Promise.allSettled(files.map(([path, response]) => cache.put(path, response)));
  const failed = results.find((result) => result.status === 'rejected');
  if (!failed) return;
  if (!wasThere) await caches.delete(CACHE);
  throw failed.reason;
}
self.addEventListener('install', (event) => {
  event.waitUntil(keepAll().then(() => self.skipWaiting()));
});
self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      // A newer one that is just being installed cleans up itself, and its files must stay.
      const { installing, waiting } = self.registration;
      if (!installing && !waiting)
        for (const name of await caches.keys()) if (name !== CACHE) await caches.delete(name);
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (url.origin !== location.origin) return;
  if (url.pathname === '/share' && request.method === 'POST') return event.respondWith(receiveShare(request));
  if (request.method !== 'GET' || url.pathname.startsWith('/api/') || url.pathname.startsWith('/auth/')) return;

  // Newest version when online, saved copy when not. The copies stay as they were installed, so they always fit together.
  event.respondWith(
    (async () => {
      const key = request.mode === 'navigate' ? '/' : url.pathname;
      try {
        return await fetch(request);
      } catch (error) {
        const saved = await caches.match(key, { cacheName: CACHE });
        if (saved) return saved;
        throw error;
      }
    })(),
  );
});

/** Android's share menu posts here. The files are kept on this device for the page to pick up. */
async function receiveShare(request) {
  try {
    const form = await request.formData();
    const things = form
      .getAll('files')
      .filter((f) => f instanceof File && (f.name || f.size))
      .map((file) => ({ file }));
    // A caption or link that came with the files goes along as a text of its own, after them.
    const names = things.map(({ file }) => file.name);
    const [title, text, url] = ['title', 'text', 'url'].map((name) => form.get(name));
    const words = textToSend(joinShared({ title, text, url, names }));
    // Marked here, because a very long one is an ordinary file from now on. The other device doesn't need to know.
    if (words) things.push(things.length ? { ...words, caption: true } : words);
    if (!things.length) return Response.redirect('/?share=empty', 303);
    // Note who was signed in, so that another account on this browser never sees the files.
    const account = (await deviceDb.get('kv', 'account')) ?? null;
    // Kept with the files, so that a reload or a changed setting can't send them somewhere else.
    // When nobody is signed in, or it can't be read, the user is asked.
    const to =
      account === null
        ? 'ask'
        : await openAccount(account)
            .then(({ db }) => shareChoice(db))
            .catch(() => 'ask');
    const batch = crypto.randomUUID();
    for (const [n, thing] of things.entries()) {
      await deviceDb.put('shared', { id: crypto.randomUUID(), batch, n, account, to, ...thing, at: Date.now() });
    }
    return Response.redirect(`/?share=ready&batch=${batch}`, 303);
  } catch (error) {
    return Response.redirect(`/?share=${error?.name === 'QuotaExceededError' ? 'full' : 'failed'}`, 303);
  }
}

self.addEventListener('push', (event) => {
  event.waitUntil(
    (async () => {
      // If the app is on screen it already shows the file.
      const pages = await self.clients.matchAll({ type: 'window' });
      if (pages.some((p) => p.visibilityState === 'visible')) return;

      let title = 'A file is ready',
        body = 'Open Ferry to download it.',
        tag = 'file';
      try {
        const { from, sealed } = event.data.json();
        const account = await deviceDb.get('kv', 'account');
        const { db } = await openAccount(account);
        const [keys, me] = await Promise.all([db.get('kv', 'keys'), db.get('kv', 'deviceId')]);
        const news = await unseal(keys.seal, from, me, sealed);
        if ((await deviceDb.get('kv', 'account')) !== account) throw new Error('Someone else signed in');
        ({ title, body } = describeNews(news));
        tag = from;
      } catch {
        /* still show something: the browser requires it */
      }
      await self.registration.showNotification(title, {
        body,
        tag,
        renotify: true,
        icon: '/icons/icon-192.png',
        badge: '/icons/badge.png',
      });
    })(),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    (async () => {
      const [page] = await self.clients.matchAll({ type: 'window' });
      if (page) return page.focus();
      return self.clients.openWindow('/');
    })(),
  );
});
