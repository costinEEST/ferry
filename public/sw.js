// A module, so it shares its code with the page.
import { unseal } from './crypto.js';
import { deviceDb, openAccount } from './store.js';
import { formatSize } from './utils.js';

const CACHE = 'ferry-v2';
const SHELL = [
  '/',
  '/style.css',
  '/app.js',
  '/constants.js',
  '/crypto.js',
  '/queue.js',
  '/store.js',
  '/utils.js',
  '/hub.js',
  '/transfer.js',
  '/disk.js',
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
    const files = form.getAll('files').filter((f) => f instanceof File);
    if (!files.length) {
      const words = ['title', 'text', 'url']
        .map((k) => form.get(k))
        .filter(Boolean)
        .join('\n');
      if (words) files.push(new File([words], 'Shared text.txt', { type: 'text/plain' }));
    }
    if (!files.length) return Response.redirect('/?share=empty', 303);
    // Note who was signed in, so that another account on this browser never sees the files.
    const account = (await deviceDb.get('kv', 'account')) ?? null;
    const batch = crypto.randomUUID();
    for (const [n, file] of files.entries()) {
      await deviceDb.put('shared', { id: crypto.randomUUID(), batch, n, account, file, at: Date.now() });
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
        title = news.count > 1 ? `${news.count} files from ${news.device}` : news.name;
        body =
          news.count > 1
            ? `${formatSize(news.size)}. Open to download.`
            : `${formatSize(news.size)} from ${news.device}. Open to download.`;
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
