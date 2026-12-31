// Separate browser profiles that act as separate devices.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';

export const PHONE = {
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
  userAgent:
    'Mozilla/5.0 (Linux; Android 16; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36',
};

export function startBrowsers(base) {
  const dir = mkdtempSync(join(tmpdir(), 'ferry-'));
  const open = new Map();
  const problems = [];

  function watch(page, name) {
    page.on('pageerror', (e) => problems.push(`${name}: ${e.message}`));
    page.on('console', (m) => {
      if (m.type() === 'error' && !/401|Failed to load resource/.test(m.text())) problems.push(`${name}: ${m.text()}`);
      if (process.env.VERBOSE) console.log(`   [${name}] ${m.text()}`);
    });
  }

  /** Opening the same name again gives the same device back, with everything it had stored. */
  async function device(name, look = {}) {
    const context = await chromium.launchPersistentContext(join(dir, name), {
      // The full browser. Playwright's default when headless is a smaller one that can't show notifications.
      ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chromium' }),
      acceptDownloads: true,
      viewport: { width: 1200, height: 820 },
      env: { ...process.env, LC_ALL: 'C.UTF-8' },
      // Chrome normally hides local addresses behind names that the system has to look up on the network. Some
      // systems block that (macOS asks for Local Network access), and then no transfer can start. Microphone access
      // makes Chrome use plain addresses, as Ferry's own "Allow local connections" does, and the switch lets both
      // browsers meet inside this computer.
      permissions: ['microphone'],
      args: ['--allow-loopback-in-peer-connection'],
      ...look,
    });
    // Stand in for GitHub's own sign-in page: go straight to our callback with the state GitHub would return.
    await context.route('**/auth/login', async (route) => {
      const response = await route.fetch({ maxRedirects: 0 });
      const github = new URL(response.headers().location);
      assert.equal(github.origin + github.pathname, 'https://github.com/login/oauth/authorize');
      const back = `${github.searchParams.get('redirect_uri')}?code=x&state=${github.searchParams.get('state')}`;
      await route.fulfill({
        status: 200,
        contentType: 'text/html',
        headers: { 'Set-Cookie': response.headers()['set-cookie'] },
        body: `<meta http-equiv="refresh" content="0;url=${back.replace(/&/g, '&amp;')}">`,
      });
    });
    // `await ferry()` in the page gives a test the signed-in account's storage and the encryption functions.
    await context.addInitScript(() => {
      globalThis.ferry = async () => {
        const store = await import('/store.js');
        const { db, folder } = await store.openAccount(await store.deviceDb.get('kv', 'account'));
        return { ...store, ...(await import('/crypto.js')), db, folder };
      };
    });
    const page = context.pages()[0];
    watch(page, name);
    const close = () => {
      open.delete(name);
      return context.close();
    };
    open.set(name, context);
    return { name, context, page, close };
  }

  async function stop(failed) {
    for (const [name, context] of open) {
      if (failed) {
        const path = join(process.env.SHOTS || dir, `failed-${name}.png`);
        await context
          .pages()[0]
          ?.screenshot({ path })
          .catch(() => {});
        console.error(`Screenshot: ${path}`);
      }
      await context.close().catch(() => {});
    }
    if (failed) console.error('Errors in the browsers:', problems);
    else rmSync(dir, { recursive: true, force: true });
  }
  return { base, dir, device, problems, stop };
}

/* ---------- things a person does ---------- */
export const ready = (page) => page.getByRole('heading', { name: 'From your other devices' }).waitFor();
export const signIn = (page) => page.getByRole('link', { name: 'Sign in with GitHub' }).click();
export async function signOut(page) {
  await page.getByRole('button', { name: 'Devices', exact: true }).click();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.getByRole('link', { name: 'Sign in with GitHub' }).waitFor();
}
export async function pairingCode(page) {
  await page.getByRole('button', { name: 'Devices', exact: true }).click();
  await page.getByRole('button', { name: 'Show pairing code' }).click();
  const code = (await page.locator('#code').textContent()).replace(/ /g, '');
  await page.getByRole('button', { name: 'Close' }).click();
  return code;
}
/** What Android does when you pick Ferry in the share menu. */
export async function share(page, files, words = {}) {
  await page.evaluate(() => navigator.serviceWorker.ready);
  await Promise.all([
    page.waitForEvent('load'),
    page.evaluate(
      ([list, words]) => {
        const form = document.createElement('form');
        Object.assign(form, { method: 'post', action: '/share', enctype: 'multipart/form-data' });
        const input = Object.assign(document.createElement('input'), { type: 'file', name: 'files', multiple: true });
        const data = new DataTransfer();
        for (const [name, text] of list) data.items.add(new File([text], name, { type: 'text/plain' }));
        input.files = data.files;
        if (list.length) form.append(input);
        for (const [name, value] of Object.entries(words)) {
          const field = Object.assign(document.createElement('textarea'), { name, value });
          form.append(field);
        }
        document.body.append(form);
        form.submit();
      },
      [files, words],
    ),
  ]);
}

/** Wait until the service worker shows a notification. No page of Ferry may be open before that: then it shows none. */
export async function notified(context, timeout = 20_000) {
  for (const end = Date.now() + timeout; Date.now() < end; ) {
    for (const worker of context.serviceWorkers())
      if (await worker.evaluate(async () => (await registration.getNotifications()).length).catch(() => 0)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail('The service worker showed no notification');
}

/** Wait for a download to pass a share of its size. Says what the page shows instead when it doesn't. */
export async function waitForProgress(page, percent, timeout = 60_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const seen = await page.evaluate(() => ({
      width: Number.parseFloat(document.querySelector('#arrivals .route i')?.style.width) || 0,
      text: document.querySelector('#arrivals .detail')?.textContent,
      failed: !!document.querySelector('#arrivals .problem'),
    }));
    if (seen.width > percent) return;
    if (seen.failed) assert.fail(`The transfer stopped: "${seen.text}"`);
    if (/in your downloads/.test(seen.text)) assert.fail('The transfer finished first. Use a larger SIZE_MB.');
    await page.waitForTimeout(20);
  }
  assert.fail(`No progress past ${percent}%. The page shows: "${await page.locator('#arrivals').textContent()}"`);
}
