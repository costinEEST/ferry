// Runs before everything else, and on its own: when Ferry's other files don't fit together, no other script runs.
// That happens for a moment after an update, when the network still gives out some old files next to new ones.
// It gets all files again and reloads. If that doesn't help, it says so. It never touches what Ferry stored.
(() => {
  const KEY = 'ferry-repair'; // in sessionStorage: how often this page was repaired already
  const UNSURE_PAUSE = 10_000; // no script failed, so an older version may only be slow
  const PAUSES = [1000, 20_000]; // before the first and the second repair. The network can be behind for up to a minute
  const FORGET_AFTER = 10 * 60_000;
  const SLOW_AFTER = 15_000;
  const FILE_LIMIT = 30_000; // for getting one file
  const ALL_LIMIT = 75_000; // and for all of them
  const view = document.getElementById('view-loading');
  const status = document.getElementById('status');
  let hasStarted = false;
  let hasGivenUp = false; // the button is there, or Ferry itself said that it couldn't start
  let hasFailed = false; // a script could not be loaded, or doesn't fit
  let isRepairing = false;

  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  function say(words, withButton) {
    const text = document.createElement('p');
    text.setAttribute('role', withButton ? 'alert' : 'status');
    text.textContent = words;
    view.className = 'gate';
    view.replaceChildren(text);
    if (!withButton) return;
    hasGivenUp = true; // from here on only a page that shows something else counts as working
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'button';
    button.textContent = 'Try again';
    button.onclick = () => repair(0);
    view.append(button);
  }

  /** Also true for the app.js of a version that doesn't know this script: it works, and shows something else by now, or
      says in the header why it waits. Such a page is never reloaded, as someone can be writing in it. */
  const isWorking = () => view.hidden || (!hasGivenUp && (hasStarted || status.textContent !== ''));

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
  function within(ms, work) {
    let timer;
    const late = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('No answer in time')), ms);
    });
    return Promise.race([work, late]).finally(() => clearTimeout(timer));
  }
  /** Past the browser's own copies, which this also replaces. */
  const get = async (path, signal) => (await fetch(path, { cache: 'reload', signal })).arrayBuffer();
  async function getAll(signal) {
    for (const path of await files()) {
      if (isWorking() || signal.aborted) return;
      await within(FILE_LIMIT, get(path, signal));
    }
    const registration = await navigator.serviceWorker?.getRegistration();
    registration?.update().catch(() => {});
  }
  async function repair(ms) {
    if (isRepairing || isWorking()) return;
    isRepairing = true;
    const words = 'Getting the newest Ferry…';
    if (hasFailed) say(words);
    await pause(ms);
    const stop = new AbortController();
    let problem;
    try {
      if (!isWorking()) {
        say(words);
        await within(ALL_LIMIT, getAll(stop.signal));
      }
    } catch (error) {
      console.warn('Repair', error);
      problem = 'Ferry couldn’t load. Check the internet connection, then try again.';
      stop.abort();
    }
    // It can have started meanwhile, only slowly.
    if (!isWorking() && !problem) return location.reload();
    isRepairing = false;
    if (!isWorking()) return say(problem, true);
    view.replaceChildren();
    remember(0);
  }

  function fail() {
    if (view.hidden) return;
    hasGivenUp = true;
    if (isRepairing) return; // it goes on, and reloads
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
  addEventListener(
    'error',
    () => {
      hasFailed = true;
    },
    true, // also for a script that can't be loaded
  );
  // This comes when every script has run or failed, however long loading them takes.
  addEventListener('load', () => {
    if (hasStarted || isWorking()) return; // if the start itself failed, the files are right, and the message is there
    const before = repairsBefore();
    if (!navigator.onLine || before >= PAUSES.length || !remember(before + 1)) return fail();
    repair(hasFailed ? PAUSES[before] : Math.max(PAUSES[before], UNSURE_PAUSE));
  });
  setTimeout(() => {
    if (!view.hidden && !view.firstChild && !status.textContent) say('Ferry is still loading…');
  }, SLOW_AFTER);
})();
