// A module, so it shares its code with the page.
import { unseal } from './crypto.js';
import { deviceDb, openAccount, shareChoice } from './store.js';
import { describeNews, joinShared, textToSend } from './text.js';

const CACHE = 'ferry-v6';
const SHELL = [
  '/',
  '/style.css',
  '/app.js',
  '/constants.js',
  '/crypto.js',
  '/queue.js',
  '/store.js',
  '/text.js',
  '/utils.js',
  '/hub.js',
  '/transfer.js',
  '/connection.js',
  '/disk.js',
  '/fingerprint.js',
  '/folders.js',
  '/zipper.js',
  '/vendor/zip-2.29.0.js',
  '/vendor/qrcode.js',
  '/vendor/overpass-latin-wght-normal.woff2',
  '/vendor/overpass-latin-ext-wght-normal.woff2',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/badge.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((c) => c.addAll(SHELL))
      .then(() => self.skipWaiting()),
  );
});
self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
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

  // Newest version when online, saved copy when not.
  event.respondWith(
    (async () => {
      const key = request.mode === 'navigate' ? '/' : url.pathname;
      try {
        const response = await fetch(request);
        if (response.ok && SHELL.includes(url.pathname)) {
          const copy = response.clone();
          event.waitUntil(caches.open(CACHE).then((c) => c.put(key, copy)));
        }
        return response;
      } catch (error) {
        const saved = await caches.match(key);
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
