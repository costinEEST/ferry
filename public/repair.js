// Runs before everything else, and on its own: when Ferry's other files don't fit together, no other script runs.
// That happens for a moment after an update, when the network still gives out some old files next to new ones.
// It gets all files again and reloads. If that doesn't help, it says so. It never touches what Ferry stored.
(() => {
  const KEY = 'ferry-repair'; // in sessionStorage: how often this page was repaired already
  const PAUSES = [1000, 20_000]; // before the first and the second repair. The network can be behind for up to a minute
  const FORGET_AFTER = 10 * 60_000;
  const SLOW_AFTER = 15_000;
  const view = document.getElementById('view-loading');
  let hasStarted = false;
  let isRepairing = false;

  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  function say(words, withButton) {
    const text = document.createElement('p');
    text.setAttribute('role', withButton ? 'alert' : 'status');
    text.textContent = words;
    view.className = 'gate';
    view.replaceChildren(text);
    if (!withButton) return;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'button';
    button.textContent = 'Try again';
    button.onclick = () => repair(0);
    view.append(button);
  }

  /** Without this memory nothing is repaired unasked, or it could go on for ever. */
  function repairsBefore() {
    try {
      const { count, at } = JSON.parse(sessionStorage.getItem(KEY)) || { count: 0, at: 0 };
      return Date.now() - at < FORGET_AFTER ? count : 0;
    } catch {
      return PAUSES.length;
    }
  }
  function remember(count) {
    try {
      if (count) sessionStorage.setItem(KEY, JSON.stringify({ count, at: Date.now() }));
      else sessionStorage.removeItem(KEY);
      return true;
    } catch {
      return false;
    }
  }

  /** The files this page asked for, and those kept for offline use, which also has the ones for background work. */
  async function files() {
    const urls = performance.getEntriesByType('resource').map((entry) => entry.name);
    try {
      for (const name of await caches.keys())
        for (const request of await (await caches.open(name)).keys()) urls.push(request.url);
    } catch {
      // then only those of this page
    }
    const paths = urls.map((url) => new URL(url)).filter((url) => url.origin === location.origin);
    const own = paths.map((url) => url.pathname).filter((path) => !/^\/(api|auth|vendor|icons)\//.test(path));
    return [...new Set(['/', '/sw.js', ...own])];
  }
  async function repair(ms) {
    if (isRepairing) return;
    isRepairing = true;
    say('Getting the newest Ferry…');
    await pause(ms);
    try {
      // Past the browser's own copies, which this also replaces.
      for (const path of await files()) await (await fetch(path, { cache: 'reload' })).arrayBuffer();
    } catch {
      isRepairing = false;
      return say('Ferry couldn’t load. Check the internet connection, then try again.', true);
    }
    const registration = await Promise.resolve(navigator.serviceWorker?.getRegistration()).catch(() => {});
    registration?.update().catch(() => {});
    location.reload();
  }

  function fail() {
    if (isRepairing || view.hidden) return;
    say('Ferry couldn’t start. This can happen just after an update. Try again in a minute.', true);
  }
  globalThis.ferryStart = {
    /** All scripts are here, and they fit together. */
    done() {
      hasStarted = true;
      remember(0);
    },
    fail,
  };
  // This comes when every script has run or failed, however long loading them takes.
  addEventListener('load', () => {
    if (hasStarted) return;
    const before = repairsBefore();
    if (!navigator.onLine || before >= PAUSES.length || !remember(before + 1)) return fail();
    repair(PAUSES[before]);
  });
  setTimeout(() => {
    if (!view.hidden && !view.firstChild && !document.getElementById('status').textContent)
      say('Ferry is still loading…');
  }, SLOW_AFTER);
})();
