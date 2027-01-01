import {
  browserOf,
  delayText,
  isHidden,
  localHelp,
  problemText,
  reportText,
  speedometer,
  speedText,
  transferText,
  wayText,
} from './connection.js';
import {
  ACCOUNT_CHANNEL,
  ANSWERS_TESTS,
  CHECKS_FILES,
  CLOSE,
  LISTS_IN_PARTS,
  LOOK_EVERY,
  MAX_FILE_NAME,
  MAX_ITEMS,
  MAX_NOTIFIED_NAME,
  MAX_TEXT,
  PROTOCOL,
  PUSH_LOCK,
  PUSH_LOCK_TIMEOUT,
  REOPEN_AFTER,
  SETTLE_TIMEOUT,
  SWEEP_EVERY,
  TEST_ANSWER_PAUSE,
  TEST_PAUSE,
  VERSION,
} from './constants.js';
import { cleanCode, keysFrom, newCode } from './crypto.js';
import {
  checkSpace,
  FolderError,
  filesAndFolders,
  folderProblem,
  fromFiles,
  fromHandle,
  makeArchive,
  whileMaking,
  zipNameOf,
} from './folders.js';
import { HubLink } from './hub.js';
import {
  destinationOf,
  findOffer,
  inArrivalOrder,
  inOutboxOrder,
  inShareOrder,
  isFresh,
  joinOffers,
  offersFor,
  readOffers,
  sharesToConfirm,
  splitOffers,
  takeWhatFits,
} from './queue.js';
import {
  claimLegacy,
  claimShares,
  deviceDb,
  dropNote,
  notedRemovals,
  noteRemoval,
  openAccount,
  openFolder,
  removeFile,
  removeShare,
  removeShareIfOwnedOrFree,
  unclaimedLegacy,
  updateDelivery,
  waitingShares,
} from './store.js';
import { countThings, isText, labelOf, linksIn, newsOf, previewOf, textFile, textToSend } from './text.js';
import { answerTest, give, receive, testConnection } from './transfer.js';
import { formatSize, fromBase64Url, listNames, wait } from './utils.js';

const $ = (id) => document.getElementById(id);

let hub, account, deviceId, defaults, keys;
let db, folder; // private storage of the signed-in account
let legacy = null; // files and pairing from version 1.0 that no account has claimed
let shares = []; // files from the share menu that wait for the user's go-ahead
let sharing = null; // the batch that is being sent right now, without asking
const EVERYONE = { id: null, name: 'all devices' };
let target = EVERYONE; // where new files go: everyone, one device { id, name }, or null when the user has to choose again
let wasKnown = false; // have we had the list of devices?
let isChosen = false; // did the user pick the target on this page? If not, it follows what waits
let lostTarget = ''; // name of the chosen device that was removed
let hideWords = false; // show "Text" instead of the first words of what was sent
let unstored = []; // files that wait for a destination and didn't fit in storage
let outbox = []; // what we offer: { id, name, size, type, at, to: null | [ids], got: [ids], checked: [ids], file, kind, label, batch, n, unsaved, share: the ID of the share it was made from, storeAs }
let preparing = []; // folders on their way to the outbox: { id, name, source, to, state, count, have, total, problem, controller }
const giving = new Map(); // `${item}:${peer}` -> bytes confirmed
const uploads = new Set(); // an AbortController for each file being sent
const inbox = new Map(); // `${peer}:${item}` -> { id, peer, from, item, state, have, storeAs, at, problem, text, isOpen, isChecked, isSecondTry }
const partLists = new Map(); // peer -> a list of offers that has not arrived in full
const running = new Map(); // inbox id -> AbortController

/* ---------- small helpers ---------- */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k in el) el[k] = v;
    else el.setAttribute(k, v);
  }
  el.append(...children.filter((c) => c != null && c !== false));
  return el;
}
const setText = (node, text) => {
  if (node.textContent !== text) node.textContent = text;
};
const isShown = (node) => node.isConnected && !node.closest('[hidden]');
/** The line in the header. The lamp only repeats what the words say: 'on', 'wait' or nothing. Only a list of several
    devices may be cut off. */
function setStatus(text, lamp = '', isList = false) {
  $('status').classList.toggle('list', isList);
  setText($('status'), text); // a screen reader says it again whenever it is written
  $('lamp').className = `lamp ${lamp}`;
}
let toastTimer;
function toast(message) {
  if (ended) return;
  $('toast').textContent = message;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    $('toast').textContent = '';
  }, 6000);
}
function show(view) {
  if (ended && view !== 'stopped') return;
  for (const el of document.querySelectorAll('main')) el.hidden = el.id !== `view-${view}`;
  $('open-devices').hidden = view !== 'app';
}
const nameOf = (id) => hub.device(id)?.name;

async function describeDevice() {
  const ua = navigator.userAgent;
  const data = await navigator.userAgentData?.getHighEntropyValues?.(['model']).catch(() => null);
  const android = /Android/.test(ua);
  const mobile = android || /iPhone|iPad/.test(ua) || (/Mac/.test(ua) && navigator.maxTouchPoints > 1);
  const name =
    data?.model ||
    (android
      ? /Mobile/.test(ua)
        ? 'Android phone'
        : 'Android tablet'
      : /iPhone/.test(ua)
        ? 'iPhone'
        : mobile
          ? 'iPad'
          : /Mac/.test(ua)
            ? 'Mac'
            : /Windows/.test(ua)
              ? 'Windows PC'
              : /CrOS/.test(ua)
                ? 'Chromebook'
                : 'Linux PC');
  return { name, kind: mobile ? 'mobile' : 'desktop' };
}

/* ---------- one account at a time ----------
   All pages in this browser share one sign-in. When it changes, a page that was opened for another account stops
   at once. `ended` never goes back to false: work that was waiting for something checks it before going on. */
let ended = false;
let heard; // the account another page announced last: an ID, or null for signed out
const pages = new BroadcastChannel(ACCOUNT_CHANNEL);
pages.onmessage = ({ data }) => {
  heard = data;
  if (account && heard !== account.id) endSession();
};

function endSession(reason = CLOSE.accountChanged) {
  if (ended) return;
  ended = true;
  hub?.end();
  for (const controller of [...running.values(), ...uploads]) controller.abort();
  stopPreparing();
  // Leave nothing of this account in the page. What it saved stays in its own storage.
  keys = legacy = null;
  outbox = [];
  shares = [];
  unstored = [];
  for (const map of [
    inbox,
    giving,
    partLists,
    offeredBy,
    progressNodes,
    known,
    moving,
    runs,
    notes,
    connectionNodes,
    answeredAt,
    blocked,
    helpNodes,
  ])
    map.clear();
  for (const id of [
    'connections',
    'own-connection',
    'preparing',
    'send-help',
    'sent',
    'arrivals',
    'target-list',
    'device-list',
    'shares-text',
    'code',
    'login',
    'toast',
    'status',
    'share-to-last',
  ])
    $(id).replaceChildren();
  $('text').value = '';
  $('qr').removeAttribute('src');
  $('code-panel').hidden = true;
  keepAwake(false);
  onStopped(reason);
}

/** Ask the server who is signed in, for changes no other page told us about. No answer changes nothing. */
let asking;
function checkAccount() {
  if (!account || ended) return;
  asking ??= fetch('/api/me')
    .then(async (response) => {
      if (response.status === 401 || (response.ok && (await response.json()).id !== account.id)) endSession();
    })
    .catch(() => {})
    .finally(() => {
      asking = null;
    });
  return asking;
}
/** After a question that may have been open for a while: is this account still signed in? */
async function stillHere() {
  await checkAccount();
  return !ended;
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) checkAccount();
});
addEventListener('focus', checkAccount);
addEventListener('pageshow', (event) => {
  if (event.persisted) checkAccount();
});

/* ---------- start ---------- */
async function start() {
  await readPairingLink();
  if ('serviceWorker' in navigator)
    navigator.serviceWorker
      .register('/sw.js', { type: 'module', updateViaCache: 'none' })
      .catch((e) => console.warn('Service worker', e));

  const params = new URLSearchParams(location.search);
  if (location.search) history.replaceState(null, '', '/');
  const error = params.get('error');
  if (error) {
    $('login-error').hidden = false;
    $('login-error').textContent =
      {
        'not-allowed':
          'That GitHub account is not on the list for this site. Add its ID to ALLOWED_GITHUB_IDS in wrangler.jsonc.',
        setup: 'This site has no GitHub keys yet. Follow the setup steps in the README.',
      }[error] || 'GitHub sign-in did not finish. Try again.';
  }

  const markedBefore = await deviceDb.get('kv', 'account');
  let response;
  try {
    response = await fetch('/api/me');
  } catch {
    setStatus('No internet. Ferry needs it to find your devices.', 'wait');
    addEventListener('online', () => location.reload(), { once: true });
    return;
  }
  if (response.status === 401) return welcome(markedBefore);
  if (!response.ok) {
    setStatus('Ferry is not answering. Reload the page to try again.', 'wait');
    return;
  }
  account = await response.json();
  if (heard !== undefined && heard !== account.id) return endSession(); // it changed while we asked
  pages.postMessage(account.id);
  $('login').textContent = account.login;

  ({ db, folder } = await openAccount(account.id));
  if (ended) return;
  await deviceDb.put('kv', account.id, 'account');
  dropForeignPush().catch((e) => console.warn('Push', e)); // first in line for the lock, so before we subscribe
  legacy = await unclaimedLegacy();
  deviceId = await db.get('kv', 'deviceId');
  if (!deviceId) {
    deviceId = crypto.randomUUID();
    await db.put('kv', deviceId, 'deviceId');
  }
  defaults = await describeDevice();
  hideWords = !!(await db.get('kv', 'hideWords'));
  watchRemovals();
  if (!(await loadSaved())) return;
  if (ended) return;

  hub = new HubLink(account.id, deviceId, () => defaults);
  hub.addEventListener('devices', render);
  hub.addEventListener('ready', onReady);
  hub.addEventListener('stopped', ({ detail }) => (detail === CLOSE.accountChanged ? endSession() : onStopped(detail)));
  hub.addEventListener('peer:items', onItems);
  hub.addEventListener('peer:want', onWant);
  hub.addEventListener('peer:got', onGot);
  hub.addEventListener('peer:test', onTest);
  const share = params.get('share');
  if (share === 'ready') sharing = params.get('batch');
  await loadShares();
  if (ended) return;
  hub.start(chooseKeys);
  setInterval(sweep, SWEEP_EVERY);

  if (sharing) await sendSharedNow();
  else if (share && share !== 'ready')
    toast(
      { full: 'There is not enough free space to take that file.', empty: 'There was nothing to send in that share.' }[
        share
      ] || 'That share did not arrive. Open Ferry once, then share the file again.',
    );
}

async function welcome(markedBefore) {
  if (heard != null) return location.reload(); // someone signed in while we asked
  pages.postMessage(null);
  await deviceDb.removeIf('kv', 'account', markedBefore);
  const waiting = (await waitingShares()).filter((s) => isFresh(s));
  $('waiting-shares').hidden = !waiting.length;
  $('waiting-shares').textContent =
    `${countThings(waiting)} shared to Ferry ${waiting.length === 1 ? 'is' : 'are'} waiting. Sign in to choose where to send ${waiting.length === 1 ? 'it' : 'them'}.`;
  show('welcome');
}

/** A pairing link looks like https://site/#pair=CODE. The part after # is never sent to the server. */
async function readPairingLink() {
  const code = cleanCode(new URLSearchParams(location.hash.slice(1)).get('pair'));
  if (!location.hash) return;
  history.replaceState(null, '', location.pathname + location.search);
  if (code) await deviceDb.put('kv', code, 'pendingCode');
}
addEventListener('hashchange', async () => {
  await readPairingLink();
  if (!$('view-pair').hidden) hub.retryState();
});

/** Work out which pairing code to use, given the fingerprint of the one already in use. */
async function chooseKeys(keyId) {
  if (await offerLegacy(keyId)) return null;
  const found = await findKeys(keyId);
  keys = ended ? null : found;
  return keys;
}
async function findKeys(keyId) {
  let keys = await db.get('kv', 'keys');
  if (keyId === null) {
    if (!keys) {
      keys = await keysFrom(newCode());
      await db.put('kv', keys, 'keys');
    }
  } else if (keys?.id !== keyId) {
    const code = await deviceDb.get('kv', 'pendingCode');
    const linked = code && (await keysFrom(code));
    if (linked?.id !== keyId) {
      keys = null;
      setStatus('');
      show('pair');
      return null;
    }
    keys = linked;
    await db.put('kv', keys, 'keys');
  }
  if (ended) return null;
  await deviceDb.remove('kv', 'pendingCode');
  return keys;
}

/** Version 1.0 didn't record whose files it kept. Hand them over only if this account's other devices use the
    same pairing, and the user says they are theirs. Reloads the page and returns true when they do. */
async function offerLegacy(keyId) {
  if (!legacy) return false;
  const old = legacy;
  legacy = null; // ask once per visit
  const oldKeys = await old.get('kv', 'keys');
  if (!keyId || oldKeys?.id !== keyId || (await db.get('kv', 'legacyDeclined'))) return false;
  if (
    !confirm(
      `This browser has files and a pairing from an earlier version of Ferry. Do they belong to ${account.login}? If you are not sure, choose Cancel.`,
    )
  ) {
    await db.put('kv', true, 'legacyDeclined');
    return false;
  }
  if (!(await stillHere())) return true;
  await claimLegacy(old, account.id);
  location.reload();
  return true;
}

async function onReady() {
  show('app');
  navigator.storage?.persist?.();
  for (const peer of hub.others) if (peer.online) sendItems(peer.id, true);
  syncPush();
  render();
}

function onStopped(code) {
  const [title, text, button] = {
    [CLOSE.otherTab]: [
      'Ferry is open in another tab',
      'Only one tab at a time can send and receive on this device.',
      'Use this tab',
    ],
    [CLOSE.pairingReset]: [
      'Pairing was started again',
      'Another device created a new pairing code. Pair this device with it to continue.',
      'Pair this device',
    ],
    [CLOSE.removed]: [
      'This device was removed',
      'It was removed from your devices. You can add it back.',
      'Add it back',
    ],
    [CLOSE.tooManyDevices]: ['Too many devices', 'Remove a device you no longer use, then try again.', 'Try again'],
    [CLOSE.accountChanged]: [
      'Your sign-in changed',
      `This page was opened for ${account.login}, who is no longer signed in here. Reload to continue.`,
      'Reload',
    ],
    signingOut: ['Signing out…', 'This takes a moment.', 'Reload'],
    removals: ['Ferry couldn’t check for removed files', 'Reload to try again before sharing any files.', 'Reload'],
  }[code];
  for (const controller of running.values()) controller.abort();
  stopPreparing();
  stopTests();
  $('stopped-title').textContent = title;
  $('stopped-text').textContent = text;
  $('resume').textContent = button;
  setStatus('');
  for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
  show('stopped');
}
$('resume').onclick = () => location.reload();

$('pair-form').onsubmit = async (event) => {
  event.preventDefault();
  const problem = (text) => {
    $('pair-error').hidden = !text;
    $('pair-error').textContent = text;
  };
  const code = cleanCode($('pair-code').value);
  if (!code) return problem('A pairing code has 26 letters and numbers. Check that you typed all of it.');
  await deviceDb.put('kv', code, 'pendingCode');
  problem('');
  hub.retryState();
  await wait(2500);
  if (!$('view-pair').hidden) problem('That code does not match your other devices. Check it and try again.');
};
async function startAgain() {
  if (!confirm('Create a new pairing code? Every other device will have to be paired again.')) return;
  if (!(await stillHere())) return;
  await db.remove('kv', 'keys');
  if (ended) return;
  await deviceDb.remove('kv', 'pendingCode');
  hub.send({ type: 'reset' });
  if (!$('view-app').hidden) setTimeout(reloadPage, 800);
}
$('reset').onclick = $('replace').onclick = startAgain;

/* ---------- saved state ---------- */
// Listen before reading storage. Another tab can remove a file and clear its note while this page
// is still opening an old copy of the outbox. Only pages of the same account share this channel.
let removalChannel;
function watchRemovals() {
  removalChannel = new BroadcastChannel(`ferry-removals:${account.id}`);
  removalChannel.onmessage = ({ data: id }) => {
    if (ended) return;
    dropped.add(id);
    const item = outbox.find((entry) => entry.id === id);
    if (item) {
      removed.add(item);
      outbox = outbox.filter((entry) => entry !== item);
      if (hub?.online) shareOutbox();
    }
    shares = shares.filter((share) => share.id !== id);
    render();
  };
}

async function loadSaved() {
  const saved = await db.all('outbox');
  let removals;
  for (const pause of [0, 200, 1000]) {
    if (pause) await wait(pause);
    if (ended) return false;
    try {
      removals = await notedRemovals(db);
      break;
    } catch (error) {
      console.info('Could not read removals:', error);
    }
  }
  if (!removals) {
    if (!ended) onStopped('removals');
    return false;
  }
  for (const id of removals) dropped.add(id);
  for (const item of saved) {
    if (dropped.has(item.id)) {
      if (item.share) dropShare(item.share, true);
      continue;
    }
    const state = item.storeAs && isFresh(item) ? await openArchive(item) : 'open';
    if (dropped.has(item.id)) continue;
    if (isFresh(item) && state !== 'gone') outbox.push(item);
    else db.remove('outbox', item.id);
    // The page closed after it was stored, but before the share it was made from was deleted.
    if (item.share) dropShare(item.share, true);
  }
  outbox.sort(inOutboxOrder); // newest first, as before the page closed
  for (const { partAs, ...entry } of await db.all('inbox')) {
    entry.storeAs ??= partAs;
    if (!isFresh(entry)) {
      forget(entry);
      continue;
    }
    // What stopped halfway continues. What was wrong twice waits until someone asks for it again.
    if (entry.state !== 'saved' && entry.state !== 'failed') entry.state = 'paused';
    inbox.set(entry.id, entry);
    if (entry.state === 'saved' && isText(entry.item)) await readText(entry);
  }
  Promise.all(removals.map(finishRemoval)) // first, as their archives can go then
    .then(clearLeftovers)
    .catch((error) => console.info('Nothing was cleared:', error)); // the records can't be read now
  if (hasUnread()) tryLater();
  return true;
}

/* An archive that can't be opened may be gone, or something is only in the way for a moment. Only when it is gone may
   Ferry forget it. Otherwise it stays, also on the lists of other devices: they would delete what they already have. */
async function openArchive(thing) {
  try {
    thing.file = await storedFile(thing);
    return 'open';
  } catch (error) {
    thing.file = null;
    if (error.name === 'NotFoundError') return 'gone';
    console.info('Not readable now:', error);
    return 'unread';
  }
}
const isUnread = (thing) => Boolean(thing.storeAs && !thing.file);
const hasUnread = () => outbox.some(isUnread) || shares.some(isUnread) || [...inbox.values()].some((e) => e.isUnread);
let reopenTries = 0;
let reopenTimer;
function tryLater() {
  if (ended || reopenTimer) return;
  const pause = REOPEN_AFTER[Math.min(reopenTries++, REOPEN_AFTER.length - 1)];
  reopenTimer = setTimeout(() => {
    reopenTimer = undefined;
    reopen();
  }, pause * 1000);
}
let reopening;
/** Open again what could not be opened before. */
const reopen = () => {
  reopening ??= reopenAll()
    .catch((error) => console.info('Not readable now:', error))
    .finally(() => {
      reopening = undefined;
    });
  return reopening;
};
async function reopenAll() {
  if (ended || !hasUnread()) return;
  if (!hub) return tryLater(); // still starting
  let isChanged = false;
  for (const item of outbox.filter(isUnread)) {
    const state = await openArchive(item);
    if (ended) return;
    if (state === 'unread' || !outbox.includes(item)) continue;
    isChanged = true;
    if (state === 'open') continue;
    outbox = outbox.filter((other) => other !== item);
    toast(`${item.name} is no longer stored here. Add the folder again.`);
    await dropCopies(item);
  }
  for (const entry of [...inbox.values()].filter((e) => e.isUnread && isText(e.item))) await readText(entry);
  if (ended) return;
  if (shares.some(isUnread)) await loadShares();
  if (isChanged) shareOutbox(); // a device that was told to wait asks again
  render();
  if (hasUnread()) tryLater();
}
async function tryNow() {
  reopenTries = 0;
  await reopen();
  if (!ended && hasUnread()) toast('It still can’t be read. Ferry keeps trying.');
}

/** Whether something still needs a file in private storage. The lists of this page come last: a share is on them
    before its record goes. */
async function isNeeded(storeAs) {
  const records = [...(await waitingShares()), ...(await db.all('outbox')), ...(await db.all('inbox'))];
  const kept = [...records, ...inbox.values(), ...outbox, ...unstored];
  return kept.some((thing) => thing.storeAs === storeAs || thing.partAs === storeAs);
}
/** Delete the files that nothing refers to any more. A page that is just closing can still hold an archive it was
    making, so wait for its lock first, and only then look whether the archive was finished after all. */
async function clearLeftovers() {
  const own = folder;
  const names = [];
  try {
    for await (const name of (await openFolder(own)).keys()) names.push(name);
  } catch {
    return; // no private storage yet
  }
  for (const name of names)
    if (!(await isNeeded(name)))
      whileMaking(name, async () => {
        if (!(await isNeeded(name)) && !ended) await removeFile(own, name);
      }).catch(() => {});
}
/** Delete a record that has to go. The first try begins before this returns: if the page closes right after a click,
    what was removed doesn't come back. Gives whether it worked. */
async function surely(remove) {
  for (const pause of [200, 1000, 0]) {
    try {
      await remove();
      return true;
    } catch (error) {
      console.info('Not removed:', error);
      await wait(pause);
    }
  }
  return false;
}
/** The same for what can have to wait behind a large file that is being stored. The note begins first, and goes when
    the record is gone. Without the note it is as safe as it can be. */
async function surelyNoted(id, remove) {
  const own = db;
  const noting = noteRemoval(own, id).catch((error) => console.info('Not noted:', error));
  removalChannel.postMessage(id);
  const isRemoved = await surely(remove);
  await noting;
  if (isRemoved) await dropNote(own, id).catch((error) => console.info('Note not removed:', error));
  return isRemoved;
}
/** What was removed just before the page closed, and may still be there. */
async function finishRemoval(id) {
  const own = db;
  const isGone = await surely(async () => {
    await own.remove('outbox', id);
    await removeShareIfOwnedOrFree(id, account.id);
  });
  if (isGone) await dropNote(own, id).catch((error) => console.info('Note not removed:', error));
}
const sayNotRemoved = (name) =>
  toast(`This browser couldn't delete ${name} from its storage. If it is back after a reload, remove it again.`);

async function forget(entry) {
  entry.isForgotten = true;
  inbox.delete(entry.id);
  const isRemoved = await surely(() => db.remove('inbox', entry.id));
  if (entry.storeAs) removeFile(folder, entry.storeAs); // nobody waits for it: it can take a while
  return isRemoved;
}
/** Someone doesn't want it here any more. */
async function clearEntry(entry) {
  const isRemoved = await forget(entry);
  render();
  if (!isRemoved) sayNotRemoved(labelOf(entry.item, hideWords));
}

/** Drop what is older than a day while the page stays open. Transfers under way may finish first. */
async function sweep() {
  if (ended) return;
  const old = outbox.filter((item) => !isFresh(item) && !hub.others.some((d) => isGiving(item, d.id)));
  const oldEntries = [...inbox.values()].filter((entry) => !isFresh(entry) && !running.has(entry.id));
  if (old.length) {
    outbox = outbox.filter((item) => !old.includes(item));
    shareOutbox();
  }
  for (const entry of oldEntries) await forget(entry);
  for (const item of old) await dropCopies(item);
  await loadShares();
  if (old.length || oldEntries.length) render();
  reopen();
}

/* ---------- sending ---------- */
const targetsOf = (item) => item.to ?? hub.others.map((d) => d.id);
const isGiving = (item, peer) => giving.has(`${item.id}:${peer}`);

/** Until the user picks a target on this page, it follows what waits: that may go to one device only, or nowhere
    without asking. A change that the user didn't make only ever takes devices away. It never adds any, also not when
    what waited is gone: someone may be about to press a button that said "Send to Tablet". */
function settleTarget() {
  if (target?.id) {
    const chosen = hub.device(target.id);
    if (!chosen) lostTarget = target.name;
    target = chosen ? { id: chosen.id, name: chosen.name } : null;
  }
  const isKnown = hub.devices.length > 0; // before the first connection we don't know who is there
  if (!isChosen && shares.length) {
    const { to, lost = '' } = destinationOf(shares, (id) => hub.device(id));
    if (to === 'ask') {
      if (target) lostTarget = '';
      if (isKnown && lost) lostTarget = lost;
      target = null;
    } else if (to !== 'all') {
      const isNarrower = target ? !target.id || target.id === to.id : !wasKnown;
      target = isNarrower ? to : null;
    }
  }
  wasKnown ||= isKnown;
}
const canReach = (to) => !!to && (to.id === null || !!hub.device(to.id));
const askWhere = (to, things) =>
  toast(`${to ? `${to.name} was removed, so nothing was sent. ` : ''}Choose where to send ${countThings(things)}.`);

function sendFiles(files, to) {
  const batch = crypto.randomUUID();
  return sendThings(
    [...files].map((file, n) => ({ file, batch, n })),
    to,
  );
}
/** What the user picked, dropped or pasted, as { file, kind, label }. It goes `to` what the page showed when the user
    began, or nowhere. Returns what was not taken because the list is full. If the device is gone the things wait, or
    with `giveBack` they are returned as well. */
async function sendThings(things, to, { giveBack = false } = {}) {
  if (!things.length) return [];
  await sweep();
  if (ended) return []; // signed out meanwhile, so this page stores and sends nothing any more
  if (!canReach(to)) {
    if (giveBack) return things;
    await hold(things, to);
    askWhere(to, things);
    return [];
  }
  const { refused } = await offer(things, to);
  return refused;
}
/** What was pasted exists nowhere else on the page, so it waits when the list is full. */
async function sendPasted(text) {
  const to = target;
  const refused = await sendThings([text], to);
  if (!refused.length) return;
  await hold(refused, to);
  toast('The list is full, so your text waits under “Not sent yet”. Remove something, then send it.');
}

/** Keep things with the shares that wait, together with where they may go. */
async function hold(things, to) {
  const where = !to ? 'ask' : to.id ? to : 'all';
  const batch = crypto.randomUUID();
  for (const [n, thing] of things.entries()) {
    if (ended) return;
    const share = { id: crypto.randomUUID(), batch, n, account: account.id, to: where, ...thing, at: Date.now() };
    await deviceDb.put('shared', withoutCopy(share)).catch(() => ended || unstored.push({ ...share, unstored: true }));
  }
  await loadShares();
  render();
}

/** Put things on offer. Check the destination right before: nothing here waits until the files are on the list.
    Returns the new `items`, in the order of what was accepted, and what was `refused` because the list is full. */
async function offer(things, to) {
  const { accepted, refused } = takeWhatFits(things, slotsTaken());
  if (refused.length) {
    const limit = `Ferry can hold ${MAX_ITEMS} files at a time. Remove some, or send them as a folder.`;
    toast(accepted.length ? `Only ${countThings(accepted)} of ${things.length} added. ${limit}` : limit);
  }
  if (!accepted.length) return { items: [], refused };
  const at = Date.now();
  const items = accepted.map(({ file, name = file.name, type = file.type, storeAs, kind, label, batch, n, share }) => ({
    id: crypto.randomUUID(),
    name: name.slice(0, MAX_FILE_NAME),
    size: file.size,
    type,
    at,
    to: to.id && [to.id],
    got: [],
    file,
    ...(storeAs && { storeAs }),
    ...(kind && { kind, label }),
    ...(batch && { batch, n }),
    ...(share && { share }), // from now on, removing it removes that record too
  }));
  outbox.unshift(...items);
  render();
  shareOutbox();

  const recipients = targetsOf(items[0]);
  if (recipients.length) {
    hub.notify(recipients, newsOf(items, hub.me?.name || defaults.name, MAX_NOTIFIED_NAME));
  } else if (!refused.length) toast('Add another device to receive this. Open Devices to get a pairing code.');

  // Keep a copy so the offer survives closing the page. If there's no room, it lasts while the page is open.
  const drops = [];
  for (const item of items) {
    // Removed while the ones before it were being stored. Later than this, removing it comes after storing it.
    if (removed.has(item)) continue;
    try {
      await saveItem(item);
    } catch {
      item.unsaved = true; // no room for a second copy, so the share it was made from has to stay
      continue;
    }
    if (item.share) drops.push(dropShare(item.share).then((isDropped) => isDropped || item));
  }
  const left = (await Promise.all(drops)).filter((item) => item !== true && !removed.has(item));
  if (left.length)
    toast(
      `This browser couldn't delete its first copy of ${listNames(left.map((item) => labelOf(item, hideWords)))}. Ferry tries again when it opens.`,
    );
  render();
  return { items, refused };
}

/** The archive of a folder is a file in private storage. The database only notes its name: a file in a record would be
    a second copy of it. */
const withoutCopy = (thing) => (thing.storeAs ? { ...thing, file: null } : thing);
const saveItem = (item) => db.put('outbox', withoutCopy(item));

/* Files from the share menu wait on this device until they are in the outbox. */
async function allWaiting() {
  // Shared while signed out, or by an older version: nobody has said where it may go. A setting that was made for
  // something else, or later, doesn't say so either.
  const all = [...(await waitingShares()), ...unstored];
  for (const share of all) {
    // Only this account's own archives: the others are in a folder that this page doesn't open.
    if (share.storeAs && !share.file && share.account === account.id)
      share.isGone = (await openArchive(share)) === 'gone';
  }
  return all.map((share) => ({ ...share, to: share.to ?? 'ask' })).sort(inShareOrder);
}
async function loadShares() {
  const all = await allWaiting();
  for (const share of all) if (!isFresh(share) || share.isGone) await discardShare(share);
  const taken = (share) => (sharing && share.batch === sharing) || outbox.some((item) => item.share === share.id);
  if (ended) return;
  const state = () => [target?.id, lostTarget, ...shares.map((share) => share.id)].join();
  const before = state();
  const known = new Set(shares.map((share) => share.id));
  shares = sharesToConfirm(all, account.id, {
    except: (share) => taken(share) || share.isGone || dropped.has(share.id),
  });
  const isMeant = ({ to }) => (to.id ?? to) === (target?.id ?? 'all');
  // The choice on this page was made before these arrived, so it doesn't count for them.
  if (isChosen && target && shares.some((share) => !known.has(share.id) && !isMeant(share))) target = null;
  settleTarget();
  // This runs every minute. Drawing everything again would take away the focus and any selected text.
  if (state() === before) renderShares();
  else render();
  if (hasUnread()) tryLater();
}

/** What is being deleted, or is, also from before the page was opened. A list that was read just before that doesn't
    show it again. */
const dropped = new Set();
async function dropShare(id, checkOwner = false) {
  dropped.add(id);
  unstored = unstored.filter((share) => share.id !== id);
  const isRemoved = await surelyNoted(id, () =>
    checkOwner ? removeShareIfOwnedOrFree(id, account.id) : removeShare(id),
  );
  if (!isRemoved) dropped.delete(id);
  return isRemoved;
}

/** The user or time decided against it, so its archive goes too, unless it is on offer already. */
async function discardShare(share) {
  const isRemoved = await dropShare(share.id, share.account == null);
  if (ended || !share.storeAs || share.account !== account.id) return isRemoved;
  if (!outbox.some((item) => item.storeAs === share.storeAs)) await removeFile(folder, share.storeAs);
  return isRemoved;
}

async function sendShares(list, to) {
  const unread = [];
  for (const share of list) if (isUnread(share) && (await openArchive(share)) !== 'open') unread.push(share);
  if (ended) return;
  if (unread.length) {
    toast(`${listNames(unread.map(({ name }) => name))} can’t be read right now, so it still waits here.`);
    list = list.filter((share) => !unread.includes(share));
  }
  // First of all they become this account's. Whatever goes wrong after this, no other account will see them.
  try {
    list = await claimShares(list, account.id);
  } catch {
    return toast('There is not enough free space to send this. Free some up, then try again.');
  }
  await sweep();
  if (ended || !list.length) return;
  if (!canReach(to)) {
    render();
    return askWhere(to, list);
  }
  // Some may have passed a day while they waited. Sending them now would give them another one.
  const ready = list.filter((share) => isFresh(share));
  const expired = list.filter((share) => !ready.includes(share));
  if (ready.length)
    await offer(
      ready.map((share) => ({ ...share, share: share.id })),
      to,
    );
  for (const share of expired) await discardShare(share);
  if (expired.length) toast(`${countThings(expired)} waited for more than a day and will not be sent.`);
}

/** Shared while signed in: the user has just picked Ferry, so send it where they want their shares to go. */
async function sendSharedNow() {
  if (!hub.online) await new Promise((resolve) => hub.addEventListener('ready', resolve, { once: true }));
  const batch = (await allWaiting()).filter(
    (s) => s.batch === sharing && s.account === account.id && !dropped.has(s.id),
  );
  if (ended) return;
  const { to, lost } = destinationOf(batch, (id) => hub.device(id));
  if (batch.length && to !== 'ask') await sendShares(batch, to === 'all' ? EVERYONE : to);
  sharing = null;
  await loadShares(); // whatever didn't fit, or needs a choice first, now waits in plain sight
  if (to === 'ask' && !lost && !ended && batch.length) askWhere(null, batch);
}

function renderShares() {
  $('shares').hidden = !shares.length;
  if (!shares.length) return;
  const names = shares.slice(0, 3).map((share) => labelOf(share, hideWords));
  if (shares.length > 3) names.push(`${shares.length - 3} more`);
  const unread = shares.filter(isUnread).map(({ name }) => name);
  $('shares-text').textContent =
    `Not sent yet: ${listNames(names)}${unread.length ? `. ${listNames(unread)} can’t be read right now. Ferry keeps trying.` : ''}`;
  $('send-shares').textContent = target ? `Send to ${target.name}` : 'Choose where to send';
  $('send-shares').disabled = sendingShares || !target;
  $('drop-shares').disabled = sendingShares; // some are on offer already: there each can be removed
}
let sendingShares = false;
$('send-shares').onclick = async () => {
  const [list, to] = [shares, target];
  isChosen = true; // what is added after this goes to the same place, as the page shows
  sendingShares = true;
  renderShares();
  try {
    await sendShares(list, to);
  } finally {
    sendingShares = false;
    await loadShares();
  }
};
$('drop-shares').onclick = async () => {
  const removed = await Promise.all(shares.map(discardShare)); // all begin now, in case the page closes
  if (ended) return;
  await loadShares();
  if (removed.includes(false)) toast("This browser couldn't delete everything. What is left still waits here.");
};

/** A page that was opened before an update, and doesn't understand a list in parts. */
const isOutdated = (peer) => (hub.device(peer)?.protocol ?? 1) < LISTS_IN_PARTS;
function sendItems(peer, ask = false) {
  const items = offersFor(outbox, peer, { isMoving: (item) => isGiving(item, peer) });
  const lists = splitOffers(items);
  if (lists.length > 1 && isOutdated(peer)) {
    // It would take each part for the whole list. We still want its files, and it offers them when it connects.
    if (ask) hub.send({ type: 'nudge', id: peer });
    return;
  }
  const list = crypto.randomUUID();
  for (const [part, some] of lists.entries())
    hub.signal(peer, { t: 'items', items: some, ask, list, part, parts: lists.length });
}
const shareOutbox = () => {
  for (const peer of hub.others) if (peer.online) sendItems(peer.id);
};

async function onWant({ detail: request }) {
  const item = findOffer(outbox, request.item, request.from);
  const refuse = (reason) => hub.signal(request.from, { t: 'no', sid: request.sid, reason });
  if (!item) return refuse('gone');
  if (isUnread(item)) {
    await reopen();
    if (ended) return;
    if (!findOffer(outbox, request.item, request.from)) return refuse('gone');
    if (isUnread(item)) return refuse('unread');
  }
  const key = `${item.id}:${request.from}`;
  const run = startRun(key, request.from);
  giving.set(key, { have: 0 });
  const controller = new AbortController();
  uploads.add(controller);
  render();
  try {
    await give({
      hub,
      request,
      file: item.file,
      // Nothing changes an archive, so an error can only be for a moment.
      reopen:
        item.storeAs &&
        (async (tries) => {
          await wait(200 * tries);
          if (tries < 4 && (await openArchive(item)) === 'open') return item.file;
          item.file = null;
          tryLater();
        }),
      signal: controller.signal,
      onProgress: (have) => {
        if (!run.isReplaced && giving.has(key)) {
          giving.get(key).have = have;
          progress(key, have, item.size);
        }
      },
      onLook: (facts, seen) => looked(run, facts, seen),
      onCheck: () => startChecking(run, item.size),
    }).finally(() => stopped(run));
    if (!run.isReplaced) recordSpeed(request.from, key);
  } catch (error) {
    console.info('Sending stopped:', error.code);
    if (!run.isReplaced) recordProblem(run, error); // or it would hide how the newer one is going
  }
  uploads.delete(controller);
  if (!run.isReplaced) giving.delete(key);
  await sweep();
  render();
}

function onGot({ detail: { from, item: id, same } }) {
  const item = outbox.find((i) => i.id === id);
  if (!item || item.got.includes(from)) return;
  item.got.push(from);
  if (same === true) item.checked = [...(item.checked ?? []), from];
  if (!item.unsaved) updateDelivery(db, withoutCopy(item)).catch(() => {});
  toast(`${nameOf(from) || 'Your device'} has ${isText(item) ? 'your text' : item.name}`);
  render();
}

async function removeSent(item) {
  outbox = outbox.filter((i) => i !== item); // from here on a request for it is refused
  const removing = dropCopies(item); // before the page is drawn and the others are told, which can take a while
  render();
  shareOutbox();
  if (!(await removing)) sayNotRemoved(labelOf(item, hideWords));
}
const removed = new WeakSet(); // items that must not be stored any more, also not after signing out
async function dropCopies(item) {
  removed.add(item);
  const results = await Promise.all([
    surelyNoted(item.id, () => db.remove('outbox', item.id)),
    item.share ? dropShare(item.share) : true,
  ]);
  if (item.storeAs) await removeFile(folder, item.storeAs);
  return !results.includes(false);
}

/* ---------- folders ----------
   A folder takes its place in the list at once, and is offered when its archive is complete. */
const isPreparing = (job) => job.state !== 'failed';
const slotsTaken = () => outbox.length + preparing.filter(isPreparing).length;
let zipLine = Promise.resolve(); // one at a time: two would only slow each other down

/** `to` is what the page showed when the user began, as for files. */
function sendFolders(sources, to) {
  const room = Math.max(0, MAX_ITEMS - slotsTaken());
  if (sources.length > room)
    toast(`Ferry can hold ${MAX_ITEMS} files at a time. Remove some, then add the folder again.`);
  for (const source of sources.slice(0, room)) {
    const job = {
      id: crypto.randomUUID(),
      name: zipNameOf(source.name),
      source,
      to,
      state: 'queued',
      count: 0,
      have: 0,
      total: 0,
      controller: new AbortController(),
    };
    preparing.push(job);
    zipLine = zipLine.then(() => prepare(job));
  }
  render();
}

async function prepare(job) {
  const { signal } = job.controller;
  if (signal.aborted) return;
  const storeAs = crypto.randomUUID();
  let isKept = false;
  try {
    await whileMaking(storeAs, async () => {
      job.state = 'reading';
      render();
      const list = await job.source.read(signal, (count) => {
        job.count = count;
        if (count % 100 === 0) showPreparing(job);
      });
      job.source = null;
      showPreparing(job);
      await checkSpace(list);
      signal.throwIfAborted();
      job.total = list.reduce((sum, { file }) => sum + (file?.size ?? 0), 0);
      job.state = 'packing';
      render();
      await makeArchive(list, {
        folder,
        storeAs,
        signal,
        onProgress: (have) => {
          job.have = have;
          showPreparing(job);
        },
      });
      const made = { storeAs };
      for (let i = 0; (await openArchive(made)) !== 'open'; i++) {
        if (i === 5) throw new FolderError('disk');
        await wait(200 * (i + 1));
      }
      const { file } = made;
      signal.throwIfAborted(); // from here to the offer nothing waits, so Cancel can't come in between
      isKept = true;
      preparing = preparing.filter((other) => other !== job);
      const archive = { file, storeAs, name: job.name, type: 'application/zip' };
      if (canReach(job.to)) {
        if (hub.others.length) toast(`${job.name} is ready`);
        const { refused } = await offer([archive], job.to);
        if (refused.length) await hold(refused, job.to);
      } else {
        await hold([archive], job.to);
        askWhere(job.to, [archive]);
      }
    });
  } catch (error) {
    if (!signal.aborted) {
      console.warn('Folder', error);
      job.state = 'failed';
      job.problem = folderProblem(error);
    }
  }
  job.source = null;
  if (!isKept) await removeFile(folder, storeAs);
  render();
}
function cancelPreparing(job) {
  job.controller.abort();
  preparing = preparing.filter((other) => other !== job);
  render();
}
/** Signed out, or stopped for another reason. Each one removes its own unfinished file. */
function stopPreparing() {
  for (const job of preparing) job.controller.abort();
  preparing = [];
}

const preparingNodes = new Map();
function showPreparing(job) {
  const node = preparingNodes.get(job.id);
  if (!node) return;
  const goal = job.to ? ` for ${job.to.name}` : '';
  node.text.textContent = {
    queued: 'Waits for the folder before it',
    reading: `Looking through the folder: ${job.count.toLocaleString('en')} files and folders`,
    packing: `Preparing${goal}: ${formatSize(job.have)} of ${formatSize(job.total)}`,
    failed: job.problem,
  }[job.state];
  // Without a value it shows that something is going on, but not how far it is.
  if (node.bar && job.state === 'packing') node.bar.value = job.total ? job.have / job.total : 0;
}
function renderPreparing() {
  preparingNodes.clear();
  $('preparing').replaceChildren(
    ...preparing.map((job) => {
      const text = h('p', { class: `detail${job.state === 'failed' ? ' problem' : ''}` });
      const bar =
        isPreparing(job) && job.state !== 'queued' && h('progress', { 'aria-label': `Preparing ${job.name}` });
      preparingNodes.set(job.id, { text, bar });
      showPreparing(job);
      const label = isPreparing(job) ? 'Cancel' : 'Remove';
      return h(
        'li',
        {},
        h('p', { class: 'name' }, job.name),
        text,
        h(
          'div',
          { class: 'buttons' },
          h(
            'button',
            { class: 'plain', onclick: () => cancelPreparing(job), 'aria-label': `${label} ${job.name}` },
            label,
          ),
        ),
        bar,
      );
    }),
  );
}

/* ---------- receiving ---------- */
const offeredBy = new Map(); // device -> the IDs of the entries for all that it offers now
function onItems({ detail }) {
  const { from, ask } = detail;
  const items = joinOffers(partLists, detail);
  if (!items) return;
  const now = new Set();
  const added = [];
  const at = Date.now();
  offeredBy.set(from, now);
  for (const item of readOffers(items)) {
    const id = `${from}:${item.id}`;
    now.add(id);
    const entry = inbox.get(id);
    if (!entry) {
      const news = { id, peer: from, from: nameOf(from), item, state: 'offered', have: 0, at };
      inbox.set(id, news);
      added.push(item);
      if (isText(item)) download(news); // small, and there is nothing to decide
    } else if (entry.state === 'saved')
      confirmArrival(entry); // they missed it
    else if (entry.state === 'paused') download(entry);
  }
  // Withdrawn by the sender.
  for (const entry of [...inbox.values()])
    if (entry.peer === from && !now.has(entry.id) && entry.state !== 'saved') {
      running.get(entry.id)?.abort();
      forget(entry);
    }
  if (added.length === 1) toast(`New ${isText(added[0]) ? 'text' : 'file'} from ${nameOf(from)}`);
  else if (added.some(isText)) toast(`New from ${nameOf(from)}: ${countThings(added)}`);
  else if (added.length) toast(`${added.length} new files from ${nameOf(from)}`);
  if (ask) sendItems(from);
  render();
}

/** Tell the sender that it has arrived, and whether it is the same as the original. */
const confirmArrival = ({ peer, item, isChecked }) =>
  hub.signal(peer, { t: 'got', item: item.id, ...(isChecked && { same: true }) });

// One download at a time gives each the full speed of the connection. Texts don't wait behind a large file.
const lines = { file: Promise.resolve(), text: Promise.resolve() };
function download(entry, { isAsked = false } = {}) {
  if (running.has(entry.id) || entry.isForgotten) return;
  const controller = new AbortController();
  running.set(entry.id, controller);
  entry.state = 'queued';
  entry.problem = null;
  entry.storeAs ??= crypto.randomUUID();
  const isReady = isAsked ? startAfresh(entry) : true; // at once, also when others are before it in the line
  render();
  const lane = isText(entry.item) ? 'text' : 'file';
  lines[lane] = lines[lane]
    .then(async () => (await isReady) && fetchEntry(entry, controller.signal))
    .catch((e) => console.warn(e))
    .finally(() => {
      running.delete(entry.id);
      render();
    });
}

const PROBLEMS = {
  lost: 'The connection kept dropping. What has arrived is kept.',
  full: 'Not enough free space on this device.',
  disk: "This browser couldn't save the file. Private windows don't allow it.",
  changed: 'The file was changed or moved on the other device. Send it again.',
  gone: 'The other device no longer offers this file.',
  different: 'What arrived was not identical to the original, twice. Nothing was saved. You can try again.',
  differentOnce:
    "What arrived was not identical to the original, and this browser couldn't store that. Nothing was saved. You can try again.",
  unreadable:
    "What is already here can't be read right now. Try again in a moment, or cancel and download the file again.",
  unstored: "This browser couldn't store what Ferry has to remember about this download, so it did not start.",
};
/** Store what is known about it, with these `changes`. Gives whether that worked: storage can be full or broken.
    A copy that still has to be compared is called `partAs` there. Version 1.5 doesn't compare, and would
    take it for a good one. This way it begins again, and removes that copy. */
async function keepEntry(entry, changes) {
  const { file, text, isOpen, isUnread: _, isWrong, isForgotten, ...rest } = entry;
  const own = db;
  const record = { ...rest, ...changes };
  if (record.mustCheck && record.state !== 'saved') {
    record.partAs = record.storeAs;
    delete record.storeAs;
  }
  for (let tries = 0; tries < 2 && !entry.isForgotten; tries++) {
    try {
      await own.put('inbox', record);
      return true;
    } catch (error) {
      console.info('Not stored:', error);
    }
  }
  return false;
}
const settling = new Set(); // what must not stop halfway
function settle(step) {
  settling.add(step);
  return step.finally(() => settling.delete(step));
}
/* A copy that is not identical goes only after the record says so. If that can't be stored, the copy stays: the record
   still names it, so after a reload it is only compared again, and not one byte of it moves again. */
async function dropWrongCopy(entry, state, changes) {
  const own = folder;
  const wrong = entry.storeAs;
  const drop = async () => {
    const next = { have: 0, storeAs: crypto.randomUUID(), isKept: false, ...changes };
    const problem = state === 'failed' ? PROBLEMS.different : null;
    entry.isWrong = !(await keepEntry(entry, { ...next, state, problem }));
    if (entry.isWrong) return false;
    Object.assign(entry, next);
    await removeFile(own, wrong);
    return true;
  };
  return settle(drop());
}
async function reloadPage() {
  await Promise.race([Promise.allSettled(settling), wait(SETTLE_TIMEOUT)]);
  location.reload();
}

/** How much of it is stored here. Gives nothing if that can't be told now: then it is not known either whether what is
    here would count as one of the tries. */
async function keptSize(entry) {
  for (let tries = 1; tries <= 3 && !ended && !entry.isForgotten; tries++) {
    try {
      return (await storedFile(entry)).size;
    } catch (error) {
      if (error.name === 'NotFoundError') return 0;
      console.info('Not readable now:', error);
      await wait(200 * tries);
    }
  }
}
const tryAgain = (entry) => download(entry, { isAsked: true });
/** Someone asks for it once more, so it may also be wrong once more. It is stored as paused: if the other device isn't
    there now, it still counts after a reload. */
async function startAfresh(entry) {
  let isStored;
  if (entry.isWrong) isStored = await dropWrongCopy(entry, 'paused', { isSecondTry: false, mustCheck: false });
  else {
    const size = await keptSize(entry);
    if (size === undefined) {
      Object.assign(entry, { state: 'failed', problem: PROBLEMS.unreadable });
      return false;
    }
    const changes = {
      isSecondTry: false,
      isKept: size > 0 && size === entry.item.size, // it may be wrong already, and that is not one of the new tries
      mustCheck: size > 0 && entry.mustCheck,
    };
    isStored = await keepEntry(entry, { ...changes, state: 'paused' });
    if (isStored) Object.assign(entry, changes);
  }
  if (!isStored) Object.assign(entry, { state: 'failed', problem: PROBLEMS.unstored });
  return isStored;
}

async function fetchEntry(entry, signal) {
  let tries = 0;
  while (!signal.aborted) {
    if (!hub.device(entry.peer)?.online) {
      entry.state = 'paused';
      return;
    } // onItems resumes it
    // What was begun with a check is never finished without one: the copy that is here can be a wrong one.
    const canCheck = (hub.device(entry.peer).protocol ?? 1) >= CHECKS_FILES;
    if (entry.mustCheck && !canCheck) {
      entry.state = 'paused'; // it lists its files again after a reload, and onItems continues
      entry.problem = `${nameOf(entry.peer)} has an older Ferry now, which can’t check this file. Reload Ferry there, and it continues. Or cancel, and download it without a check.`;
      return;
    }
    entry.mustCheck = canCheck;
    unreached.delete(entry);
    entry.state = 'moving';
    render();
    if (!(await keepEntry(entry))) {
      Object.assign(entry, { state: 'failed', problem: PROBLEMS.unstored });
      return;
    }
    const before = entry.have;
    const run = startRun(entry.id, entry.peer);
    let isMoved = entry.item.size === 0; // it has nothing to move, but the other device says so
    try {
      const isChecked = canCheck;
      await receive({
        hub,
        peer: entry.peer,
        item: entry.item,
        folder,
        storeAs: entry.storeAs,
        isChecked,
        signal,
        onProgress: (have) => {
          isMoved ||= have > before; // or it was here already, and nobody was asked
          entry.have = have;
          progress(entry.id, have, entry.item.size);
        },
        onLook: (facts, seen) => looked(run, facts, seen),
        onCheck: () => startChecking(run, entry.item.size),
      }).finally(() => stopped(run)); // at once, not after a pause before the next try
      if (isMoved || isChecked) recordSpeed(entry.peer, entry.id);
      let stored;
      const finish = async () => {
        // Read before it is called saved, so that nothing can come between that and handing it over.
        if (!isText(entry.item)) stored = await storedFile(entry).catch(() => null);
        if (signal.aborted) return false;
        const isStored = await keepEntry(entry, { state: 'saved', isChecked });
        // Cancelled or signed out meanwhile: it goes nowhere. After signing in again it is only compared once more.
        if (signal.aborted) await keepEntry(entry, { state: 'paused' });
        return isStored;
      };
      const isStored = await settle(finish());
      if (signal.aborted || entry.isForgotten) return;
      if (!isStored) {
        Object.assign(entry, { state: 'failed', problem: PROBLEMS.disk }); // all of it is here, for the next try
        return;
      }
      Object.assign(entry, { state: 'saved', isChecked });
      confirmArrival(entry);
      if (isText(entry.item)) return readText(entry);
      render();
      return stored ? handOver(named(stored, entry.item)) : save(entry); // that tells what is wrong with it
    } catch (error) {
      recordProblem(run, error);
      if (error.code === 'cancelled') return;
      if (error.code === 'unread') {
        entry.state = 'paused'; // it lists the file again when it can read it, and onItems continues
        entry.problem = `${nameOf(entry.peer) || 'The other device'} can’t read this file right now. What has arrived is kept, and it continues by itself.`;
        return;
      }
      if (error.code === 'different') {
        if (entry.isForgotten) return;
        // Once more from the start, by itself. That is stored first, so that a lost connection or a reload at any
        // moment doesn't make it go on for ever. It also has to be finished when the user signs out meanwhile.
        const isLast = entry.isSecondTry;
        const isStored = await dropWrongCopy(entry, isLast ? 'failed' : 'moving', { isSecondTry: !entry.isKept });
        if (isLast || !isStored) {
          Object.assign(entry, { state: 'failed', problem: isLast ? PROBLEMS.different : PROBLEMS.differentOnce });
          return;
        }
        if (ended || signal.aborted) return;
        toast(`${isText(entry.item) ? 'A text' : entry.item.name} did not arrive as it was. Ferry gets it once more.`);
        continue;
      }
      if (error.code !== 'lost' && error.code !== 'blocked') {
        entry.state = 'failed';
        entry.problem = PROBLEMS[error.code] || PROBLEMS.lost;
        if (error.code === 'changed') await discardPart(entry);
        return;
      }
      tries = entry.have > before ? 0 : tries + 1;
      if (tries >= (error.code === 'blocked' ? 2 : 3)) {
        entry.state = 'failed';
        const [what, next] = problemText(error.stage, error.seen);
        const hasHelp = error.stage === 'blocked' && isHidden(error.seen); // it stands below, and says the rest
        entry.problem =
          PROBLEMS[error.code] ??
          `Couldn't reach the other device. ${what} ${hasHelp ? 'Use the same Wi-Fi or hotspot on both.' : next}`;
        if (hasHelp) unreached.add(entry);
        else if (error.code === 'blocked') $('trouble').open = true;
        return;
      }
      entry.state = 'retrying';
      render();
      await wait(1000 * 2 ** tries);
    }
  }
}
async function discardPart(entry) {
  await removeFile(folder, entry.storeAs);
  entry.have = 0;
  entry.storeAs = crypto.randomUUID();
}

const storedFile = async (entry) => (await (await openFolder(folder)).getFileHandle(entry.storeAs)).getFile();

/** For good. After any other error the file may still be there, and is often the only copy. */
class TooLongError extends Error {}
const isLost = (error) => error.name === 'NotFoundError' || error instanceof TooLongError;

/** Take a text that has arrived into the page, to show it. */
async function readText(entry) {
  try {
    const stored = await storedFile(entry);
    if (stored.size > MAX_TEXT) throw new TooLongError('Too long for a text');
    const text = await stored.text();
    if (ended) return;
    entry.text = text;
    entry.isUnread = false;
  } catch (error) {
    if (ended || !inbox.has(entry.id)) return;
    if (!isLost(error)) {
      console.info('Not readable now:', error);
      entry.isUnread = true;
      return tryLater();
    }
    toast('A text is no longer stored here. Send it again.');
    await forget(entry);
  }
}
async function copyText(entry) {
  try {
    await navigator.clipboard.writeText(entry.text);
    toast('Copied');
  } catch {
    toast("This browser didn't allow copying. Select the text and copy it yourself.");
  }
}

function handOver(file) {
  const url = URL.createObjectURL(file);
  const link = h('a', { href: url, download: file.name });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10 * 60_000);
}
const named = (stored, { name, type }) => new File([stored], name, { type: type || 'application/octet-stream' });
/** Hand the finished file to the browser's normal downloads. */
async function save(entry) {
  try {
    const stored = await storedFile(entry);
    if (ended || entry.isForgotten) return;
    handOver(named(stored, entry.item));
    if (entry.isUnread) {
      entry.isUnread = false;
      render();
    }
  } catch (error) {
    if (ended) return;
    if (!isLost(error)) {
      console.info('Not readable now:', error);
      entry.isUnread = true;
      return render();
    }
    toast(`${entry.item.name} is no longer stored here. Ask for it again.`);
    forget(entry);
    render();
  }
}

function cancel(entry) {
  const wasOffered = hub.device(entry.peer)?.online && entry.state !== 'saved';
  // At once, so that it also counts if the page closes now. The file goes when the disk worker has let go of it.
  entry.isForgotten = true;
  running.get(entry.id)?.abort();
  const { id, peer, from, item } = entry;
  db.remove('inbox', id).catch((error) => console.info('Not removed:', error));
  setTimeout(
    () =>
      inbox.get(id) === entry && // or the other device has withdrawn it meanwhile
      forget(entry).then((isRemoved) => {
        if (!isRemoved) sayNotRemoved(labelOf(item, hideWords));
        // Removing it can take a while. Meanwhile it can be withdrawn, or be here again from a new list.
        if (wasOffered && !ended && offeredBy.get(peer)?.has(id) && !inbox.has(id))
          inbox.set(id, { id, peer, from, item, state: 'offered', have: 0, at: Date.now() });
        render();
      }),
    300,
  );
}

/* ---------- how the devices are connected ----------
   Only in the memory of this page. It is never sent anywhere, and gone when the page closes or the user signs out. */
const known = new Map(); // device -> { way, transport, delay, speed, seen, at, stage, isTest, isCancelled }
const moving = new Set(); // { key, peer, way } of each transfer that is connected right now
/* A transfer can still be ending when the next one of the same file to the same device begins. From then on only the
   new one counts for what the page shows. */
const runs = new Map(); // key -> the newest { key, peer, since, way, isChecking, isReplaced }
function startRun(key, peer) {
  const run = { key, peer, since: Date.now() };
  const old = runs.get(key);
  if (old) {
    old.isReplaced = true;
    if (moving.delete(old)) renderConnections();
  }
  runs.set(key, run);
  return run;
}
const isMovingWith = (peer) => [...moving].some((run) => run.peer === peer);
const notes = new Map(); // device -> why it could not be tested: 'reload' or 'busy'. That is no result.
const blocked = new Map(); // device -> { seen, since } of the last try, if no direct connection could be made
/** Keep what is new about a device. Without a `stage` it worked. `since` is when this try began. */
function record(peer, facts, stage, since) {
  if (ended || !hub.device(peer)) return;
  notes.delete(peer);
  if (stage === 'blocked') blocked.set(peer, { seen: facts?.seen, since });
  else if (!stage && !facts?.isCancelled) blocked.delete(peer);
  known.set(peer, { ...known.get(peer), isTest: false, isCancelled: false, ...facts, stage, at: Date.now() });
  renderConnections();
}
function recordProblem({ peer, since }, { code, stage, seen }) {
  if (code === 'cancelled') record(peer, { isCancelled: true });
  else record(peer, seen && { seen }, stage ?? 'unknown', since); // or it would count as having worked
}
/** While something moves: what the browser says about the connection. Each `run` has to end with stopped(run). */
function looked(run, facts, seen) {
  const { key, peer } = run;
  if (ended || run.isReplaced || !hub.device(peer)) return;
  run.way = facts.way;
  moving.add(run);
  blocked.delete(peer);
  known.set(peer, { ...known.get(peer), ...facts, seen });
  const node = progressNodes.get(key);
  if (node?.last) progress(key, ...node.last); // the speed has to fall when nothing comes any more
  renderConnections();
}
/** Everything has arrived, and is only being compared now. */
function startChecking(run, size) {
  run.isChecking = true;
  if (!run.isReplaced) progress(run.key, size, size);
}
/** However it ended. Another transfer with the same device may still run. */
function stopped(run) {
  if (!run.isReplaced) runs.delete(run.key);
  if (moving.delete(run)) renderConnections();
}
/** It went well. A small file is gone too fast to have a speed, so the one before stays. */
function recordSpeed(peer, key) {
  const speed = progressNodes.get(key)?.meter.speed;
  record(peer, speed ? { speed } : {});
}

const tests = { peer: null, controller: null, endedAt: 0 };
const answering = { controller: null };
const answeredAt = new Map(); // device -> when it last had an answer
async function runTest(peer) {
  if (tests.peer) return;
  if (Date.now() - tests.endedAt < TEST_PAUSE) return toast('Wait a few seconds between two tests.');
  const name = nameOf(peer);
  if ((hub.device(peer)?.protocol ?? 1) < ANSWERS_TESTS) {
    notes.set(peer, 'reload');
    renderConnections();
    return toast(`Ferry needs a reload on ${name}`);
  }
  notes.delete(peer);
  tests.peer = peer;
  tests.controller = new AbortController();
  const since = Date.now();
  renderConnections();
  try {
    record(peer, { ...(await testConnection({ hub, peer, signal: tests.controller.signal })), isTest: true });
    if (!ended) toast(`The connection with ${name} works`);
  } catch (error) {
    if (error.stage === 'busy') {
      notes.set(peer, 'busy');
      toast(`${name} has just done a test. Wait a few seconds, then try again.`);
    } else if (error.code !== 'cancelled') {
      record(peer, { ...(error.seen && { seen: error.seen }), isTest: true }, error.stage ?? 'unknown', since);
      if (!ended) toast(`The test with ${name} failed. ${problemText(error.stage, error.seen)[1]}`);
    }
  }
  tests.peer = tests.controller = null;
  tests.endedAt = Date.now();
  if (!ended) renderConnections();
}
/** Another device wants to test. Only a known one, one at a time, and not again and again. */
async function onTest({ detail: request }) {
  const { from: peer, sid } = request;
  if (ended || !hub.device(peer) || typeof sid !== 'string') return;
  if (answering.controller || Date.now() - (answeredAt.get(peer) ?? 0) < TEST_ANSWER_PAUSE)
    return hub.signal(peer, { t: 'no', sid, reason: 'busy' });
  const controller = new AbortController();
  answering.controller = controller;
  const since = Date.now();
  try {
    record(peer, { ...(await answerTest({ hub, request, signal: controller.signal })), isTest: true });
  } catch (error) {
    if (error.code !== 'cancelled') record(peer, { seen: error.seen, isTest: true }, error.stage ?? 'unknown', since);
  }
  answering.controller = null;
  if (!ended) answeredAt.set(peer, Date.now());
}
function stopTests() {
  tests.controller?.abort();
  answering.controller?.abort();
}

const connectionNodes = new Map();
/** Changes only the words that are different, so the focus and the place on the page stay. */
function renderConnections() {
  if (ended || !hub) return;
  setText(
    $('own-connection'),
    hub.online ? "This device is connected to Ferry's server." : "This device is not connected to Ferry's server.",
  );
  const others = hub.others;
  for (const [id, { row }] of connectionNodes)
    if (!others.some((d) => d.id === id)) {
      row.remove();
      connectionNodes.delete(id);
      known.delete(id);
      notes.delete(id);
      blocked.delete(id);
      for (const side of ['send', 'receive']) helpNodes.delete(`${side}:${id}`);
    }
  for (const device of others) {
    if (!connectionNodes.has(device.id)) connectionNodes.set(device.id, connectionRow(device.id));
    const node = connectionNodes.get(device.id);
    if (!node.row.isConnected) $('connections').append(node.row);
    const facts = known.get(device.id);
    const isTesting = tests.peer === device.id;
    setText(node.name, device.name);
    setText(
      node.state,
      `Ferry is ${device.online ? 'open' : 'not open'} there${facts ? '' : '. Direct connection: not tried yet.'}`,
    );
    node.button.hidden = !device.online;
    setText(node.button, isTesting ? 'Testing…' : 'Test connection');
    node.button.setAttribute(
      'aria-label',
      isTesting ? `Testing the connection with ${device.name}` : `Test connection with ${device.name}`,
    );
    // Not `disabled`: that would take the focus away.
    node.button.setAttribute('aria-disabled', !!tests.peer);
    node.list.hidden = !facts;
    if ((device.protocol ?? 1) >= ANSWERS_TESTS && notes.get(device.id) === 'reload') notes.delete(device.id);
    const isMoving = isMovingWith(device.id);
    const stage = notes.get(device.id) ?? (isMoving ? undefined : facts?.stage);
    node.problem.hidden = !stage;
    node.problem.classList.toggle('problem', !notes.has(device.id));
    setText(node.problem, stage ? problemText(stage, facts?.seen).join(' ') : '');
    if (!facts) continue;
    const time = facts.at && new Date(facts.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const what = facts.isTest ? 'test' : 'transfer';
    setText(node.way, wayText(facts.way));
    setText(node.transport, facts.transport ?? 'Not known');
    setText(node.delay, delayText(facts.delay));
    setText(node.speed, speedText(facts.speed));
    // Only 'blocked' says that there was no direct connection. After the others there may have been one.
    const result = facts.isCancelled
      ? `The ${what} at ${time} was cancelled`
      : facts.stage && facts.stage !== 'blocked'
        ? `The ${what} at ${time} failed`
        : `Direct connection ${facts.stage ? 'failed' : 'worked'} at ${time}`;
    setText(node.result, isMoving ? 'Moving now' : time ? result : 'None yet');
  }
  renderHelp();
}

/* ---------- help when no direct connection could be made ----------
   Browsers only show local addresses to pages that may use the microphone. We never read any sound, and never ask unless
   someone presses the button. */
let microphone = 'unknown'; // or 'granted', 'denied', 'prompt'
let allowedAt = 0; // when it was allowed while this page was open
const unreached = new WeakSet(); // arrivals that failed because of hidden addresses
let permission = null; // the one answer we listen to
/** Asks anew each time, as not every browser may keep an older answer up to date. The new one takes its place. */
async function readMicrophone() {
  let state = 'unknown';
  try {
    const answer = await navigator.permissions.query({ name: 'microphone' });
    if (permission) permission.onchange = null;
    permission = answer;
    permission.onchange = readMicrophone;
    state = permission.state;
  } catch {
    // this browser doesn't tell
  }
  if (state === microphone) return;
  // It was allowed in the browser's settings, or it is over: "only this time" ends after a while.
  if (state === 'granted' && microphone !== 'unknown') allowedAt = Date.now();
  else if (microphone === 'granted') allowedAt = 0;
  microphone = state;
  if (hub && !ended) renderConnections();
}
async function allowLocal() {
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (error) {
    await readMicrophone();
    return toast(
      error.name === 'NotFoundError'
        ? 'The browser found no microphone on this device, so it can’t be allowed here.'
        : 'Not allowed. You can change this in the browser settings for this site.',
    );
  }
  for (const track of stream.getTracks()) track.stop();
  await readMicrophone();
  allowedAt = Date.now();
  if (ended) return;
  toast('Local connections allowed. The microphone is off again.');
  renderConnections();
}

const helpNodes = new Map(); // `send:${device}` or `receive:${device}` -> { box, text, button, action }
/** The same node every time, so that the focus stays in it. */
function helpNode(side, peer) {
  const key = `${side}:${peer}`;
  if (!helpNodes.has(key)) {
    const node = { text: h('p', { tabIndex: -1 }), action: null };
    node.button = h('button', {
      type: 'button',
      class: 'button',
      onclick: () => {
        if (node.action === 'allow') return allowLocal();
        if (side === 'send') return runTest(peer);
        for (const entry of inbox.values())
          if (entry.peer === peer && entry.state === 'failed' && unreached.has(entry)) tryAgain(entry);
      },
    });
    node.box = h('div', { class: 'help' }, node.text, node.button);
    helpNodes.set(key, node);
  }
  return helpNodes.get(key);
}
function renderHelp() {
  const focused = document.activeElement;
  const box = focused?.closest('.help');
  const failed = new Set();
  for (const entry of inbox.values()) if (entry.state === 'failed' && unreached.has(entry)) failed.add(entry.peer);
  const waits = (peer) => outbox.some((item) => targetsOf(item).includes(peer) && !item.got.includes(peer));
  const senders = hub.others.filter(({ id, online }) => online && blocked.has(id) && !failed.has(id) && waits(id));
  for (const [side, peers] of [
    ['receive', failed],
    ['send', senders.map(({ id }) => id)],
  ])
    for (const peer of peers) {
      const node = helpNode(side, peer);
      const { seen, since } = blocked.get(peer) ?? {};
      const name = nameOf(peer);
      const isSender = side === 'send';
      const help =
        name && localHelp({ seen, permission: microphone, isNewlyAllowed: allowedAt > since, isSender, name });
      node.box.hidden = !help;
      if (!help) continue;
      node.action = help.action;
      setText(node.text, isSender ? `No direct connection to ${name} could be made. ${help.text}` : help.text);
      node.button.hidden = !help.action;
      const isTest = help.action === 'again' && isSender;
      setText(
        node.button,
        isTest ? 'Test connection' : help.action === 'again' ? 'Try again' : 'Allow local connections',
      );
      if (help.action === 'again')
        node.button.setAttribute('aria-label', `${isTest ? 'Test connection' : 'Try again'} with ${name}`);
      else node.button.removeAttribute('aria-label');
    }
  const boxes = senders.map(({ id }) => helpNode('send', id).box);
  if (boxes.length !== $('send-help').children.length || boxes.some((box) => box.parentNode !== $('send-help')))
    $('send-help').replaceChildren(...boxes);
  // What had the focus can be gone now. Then the explanation gets it, or else what the help belonged to.
  if (box && (!isShown(focused) || document.activeElement !== focused))
    [focused, box.firstChild, box.closest('li'), $('send-title')]
      .find((node) => node && isShown(node))
      ?.focus({ preventScroll: true });

  const isStillHidden = [...known.values()].some(({ seen, at }) => seen?.here.hidden && at > allowedAt);
  const isAllowed = microphone === 'granted' && !isStillHidden;
  const isDenied = microphone === 'denied';
  const button = $('local-access');
  $('local-why').hidden = isAllowed;
  $('local-state').hidden = !isAllowed && !isDenied;
  setText(
    $('local-state'),
    isAllowed
      ? 'Local connections are allowed in this browser.'
      : isDenied
        ? 'The microphone is blocked for Ferry. You can allow it in the browser’s settings for this site.'
        : '',
  );
  button.hidden = isAllowed || isDenied;
  if (focused === button && button.hidden) $('local-state').focus();
  if (focused === $('local-state') && focused.hidden) button.focus();
}
function connectionRow(id) {
  const [name, state, problem] = [
    h('p', { class: 'name' }),
    h('p', { class: 'detail' }),
    h('p', { class: 'detail note' }),
  ];
  const button = h('button', { type: 'button', class: 'plain', onclick: () => runTest(id) });
  const [way, transport, delay, speed, result] = Array.from({ length: 5 }, () => h('dd'));
  const list = h(
    'dl',
    {},
    ...[
      ['Last connection', way],
      ['Transport', transport],
      ['Delay', delay],
      ['Speed', speed],
      ['Last result', result],
    ].flatMap(([label, value]) => [h('dt', {}, label), value]),
  );
  const row = h('li', {}, h('div', {}, name, state), button, list, problem);
  return { row, name, state, problem, button, list, way, transport, delay, speed, result };
}
$('copy-details').onclick = async () => {
  if (!hub || ended) return;
  const devices = hub.others.map(({ id, kind, online, protocol }) => {
    const facts = known.get(id);
    return {
      kind,
      isOpen: online,
      protocol,
      isMoving: isMovingWith(id),
      known: facts && { ...facts, ago: Date.now() - facts.at },
    };
  });
  const browser = browserOf(navigator.userAgent);
  try {
    await navigator.clipboard.writeText(reportText({ version: VERSION, browser, isOnline: hub.online, devices }));
    toast('Copied');
  } catch {
    toast("This browser didn't allow copying.");
  }
};

/* ---------- drawing ---------- */
const progressNodes = new Map();
function progress(key, have, size) {
  const node = progressNodes.get(key);
  if (!node) return;
  node.last = [have, size];
  const part = size ? have / size : 0;
  node.line.style.width = `${part * 100}%`;
  node.boat.style.left = `calc((100% - 30px) * ${part})`;
  node.route.setAttribute('aria-valuenow', Math.round(part * 100));
  if (runs.get(key)?.isChecking) {
    // An empty file has a full bar here too.
    node.line.style.width = '100%';
    node.boat.style.left = 'calc(100% - 30px)';
    node.route.setAttribute('aria-valuenow', 100);
    node.route.setAttribute('aria-valuetext', 'Checking');
    setText(node.text, 'Checking…');
    return setText(node.pace, '');
  }
  node.text.textContent = `${formatSize(have)} of ${formatSize(size)}`;
  const { speed, left } = node.meter.read(have, size);
  const { meter } = node;
  if (speed !== null) meter.speed = speed;
  // This runs for every piece that arrives. Nobody can read a number that changes so often.
  if (!(performance.now() - meter.shownAt < LOOK_EVERY * 0.9)) {
    meter.text = transferText({ way: runs.get(key)?.way, speed, left });
    meter.shownAt = performance.now();
  }
  setText(node.pace, meter.text);
}
function crossing(key, from, to, have, size, text) {
  const line = h('i'),
    boat = h('b');
  const route = h(
    'div',
    {
      class: 'route',
      role: 'progressbar',
      'aria-label': `From ${from} to ${to}`,
      'aria-valuemin': 0,
      'aria-valuemax': 100,
    },
    line,
    boat,
  );
  // Not a live region: it changes all the time. The bar has the progress for screen readers.
  const pace = h('span', { class: 'way' });
  const meter = progressNodes.get(key)?.meter ?? { read: speedometer(), speed: null };
  fresh.set(key, { line, boat, route, text, pace, meter });
  queueMicrotask(() => progress(key, have, size));
  return h('div', { class: 'crossing' }, h('span', {}, from), route, h('span', {}, to), pace);
}
let fresh = new Map();
/** Drawing a list again makes new rows. If the focus was in it, it goes to the same button, or else to the same row, or
    else to the heading. Not to another button: a key that is held down would press that one too. */
function rememberFocus(list, heading) {
  const focused = document.activeElement;
  if (!list.contains(focused)) return () => {};
  const id = focused.closest('li')?.dataset.entry;
  const nameIn = (node) => node.getAttribute('aria-label') ?? node.textContent;
  return () => {
    const row = [...list.children].find((li) => li.dataset.entry === id);
    const same = [...(row?.querySelectorAll('button, a') ?? [])].find((node) => nameIn(node) === nameIn(focused));
    [focused, same, row, heading].find((node) => node && isShown(node))?.focus({ preventScroll: true });
  };
}

function render() {
  if (!hub || $('view-app').hidden) return;
  fresh = new Map();
  const others = hub.others;
  const here = hub.me?.name || defaults.name;
  const online = others.filter((d) => d.online);
  // "Online" only means that Ferry is open there. A direct connection is made for each transfer.
  if (!hub.online) setStatus('Reconnecting…', 'wait');
  else if (online.length) setStatus(`${listNames(online.map((d) => d.name))} online`, 'on', online.length > 1);
  else setStatus(others.length ? 'No other device is open' : 'No other devices yet');

  /* targets */
  settleTarget();
  if ($('text-dialog').open) showTextTarget();
  $('target-lost').hidden = !!target;
  const lostText = target ? '' : `${lostTarget ? `${lostTarget} was removed. ` : ''}Choose where to send.`;
  if ($('target-lost').textContent !== lostText) $('target-lost').textContent = lostText;
  const focused = document.activeElement?.name === 'target' ? document.activeElement.value : null;
  $('targets').hidden = !others.length && !!target;
  $('target-list').replaceChildren(
    ...[{ ...EVERYONE, name: 'All devices' }, ...others].map((d) =>
      h(
        'label',
        { class: 'target' },
        h('input', {
          type: 'radio',
          name: 'target',
          value: d.id ?? 'all',
          checked: d.id === target?.id,
          onchange: () => {
            target = d.id ? { id: d.id, name: d.name } : EVERYONE;
            isChosen = true;
            if (d.id) db.put('kv', target, 'lastTarget').catch(() => {});
            render();
          },
        }),
        d.id && h('span', { class: `lamp${d.online ? ' on' : ''}`, title: d.online ? 'Open now' : 'Not open' }),
        d.name,
      ),
    ),
  );
  if (focused) document.querySelector(`#target-list input[value="${CSS.escape(focused)}"]`)?.focus();

  /* sent */
  renderPreparing();
  const isBusy = preparing.some(isPreparing);
  $('sent').replaceChildren(
    ...outbox.map((item, i) => {
      const moving = others.filter((d) => giving.has(`${item.id}:${d.id}`));
      const got = item.got.map(calledNow);
      const waiting = targetsOf(item).filter((id) => !item.got.includes(id) && !moving.some((m) => m.id === id));
      const text = h('span', {});
      const parts = [isText(item) ? 'Text' : formatSize(item.size)];
      if (got.length) parts.push(`delivered to ${listNames(got)}`);
      if (waiting.length) parts.push(`waiting for ${listNames(waiting.map(calledNow))}`);
      return h(
        'li',
        { class: `${isUnread(item) ? 'two' : ''}${isTogether(item, outbox[i - 1]) ? ' together' : ''}` },
        h('p', { class: 'name' }, labelOf(item, hideWords)),
        isUnread(item)
          ? h('p', { class: 'detail problem' }, `${parts[0]}. It can’t be read right now. Ferry keeps trying.`)
          : h('p', { class: 'detail' }, moving.length ? text : parts.join(', ')),
        ...sentChecks(item),
        h(
          'div',
          { class: 'buttons' },
          isUnread(item) &&
            h('button', { class: 'button', onclick: tryNow, 'aria-label': `Try again ${item.name}` }, 'Try again'),
          h(
            'button',
            { class: 'plain', onclick: () => removeSent(item), 'aria-label': `Remove ${labelOf(item, hideWords)}` },
            'Remove',
          ),
        ),
        ...moving.map((d) =>
          crossing(`${item.id}:${d.id}`, here, d.name, giving.get(`${item.id}:${d.id}`).have, item.size, text),
        ),
      );
    }),
  );
  const pending = outbox.filter((i) => targetsOf(i).some((id) => !i.got.includes(id)));
  $('keep-open').hidden = !pending.length && !isBusy;
  $('keep-open').textContent = isBusy
    ? 'Keep this page open while the folder is prepared. If you close it, you have to add the folder again.'
    : pending.some((i) => i.unsaved)
      ? 'Keep this page open until your other device has everything. There was no room to keep a copy.'
      : 'Keep Ferry open here until your other device has everything.';

  const behind = online.filter((d) => isOutdated(d.id) && splitOffers(offersFor(outbox, d.id)).length > 1);
  const newer = online.some((d) => d.protocol > PROTOCOL);
  $('outdated').hidden = !behind.length && !newer;
  $('outdated').textContent = newer
    ? 'Ferry was updated on another device. Reload this page to get the new version.'
    : `This list is too long for the older version of Ferry that is open on ${listNames(behind.map((d) => d.name))}. Reload Ferry there to get these files.`;

  /* arrivals */
  const entries = inArrivalOrder([...inbox.values()]);
  $('view-app').classList.toggle('has-arrivals', entries.length > 0);
  $('no-arrivals').hidden = entries.length > 0;
  $('no-arrivals').textContent = others.length
    ? 'Files and texts you send from your other devices appear here.'
    : 'Add your phone or tablet first: open Devices, then Show pairing code.';
  const offered = entries.filter((e) => e.state === 'offered' && hub.device(e.peer)?.online);
  $('download-all').hidden = offered.length < 2;
  $('download-all').onclick = () => {
    for (const entry of offered) download(entry);
  };
  const putFocusBack = rememberFocus($('arrivals'), $('receive-title'));
  const helped = new Set();
  $('arrivals').replaceChildren(
    ...entries.map((entry, i) => {
      const { item, state } = entry;
      const isNext = isTogether(item, entries[i - 1]?.item);
      if (entry.text !== undefined) return textArrival(entry, entries, isNext);
      const from = nameOf(entry.peer) || entry.from || 'removed device';
      const away = !hub.device(entry.peer)?.online;
      const text = h('p', { class: 'detail' });
      const main = (label, action) =>
        h('button', { class: 'button', onclick: action, 'aria-label': `${label} ${item.name}` }, label);
      const plain = (label, action) =>
        h('button', { class: 'plain', onclick: action, 'aria-label': `${label} ${item.name}` }, label);
      let buttons = [],
        route = null,
        check = null,
        help = null;
      const facts = `${formatSize(item.size)} from ${from}`;
      if (state === 'offered') {
        text.textContent = away ? `${facts}. Open Ferry there to download.` : facts;
        if (!away) buttons = [main('Download', () => download(entry))];
      }
      if (state === 'queued') {
        text.textContent = `${facts}, next in line`;
        buttons = [plain('Cancel', () => cancel(entry))];
      }
      if (state === 'moving') {
        route = crossing(entry.id, from, here, entry.have, item.size, text);
        buttons = [plain('Cancel', () => cancel(entry))];
      }
      if (state === 'retrying') {
        text.textContent = `Reconnecting to ${from}…`;
        buttons = [plain('Cancel', () => cancel(entry))];
      }
      if (state === 'paused') {
        text.textContent =
          entry.problem ??
          `Paused at ${formatSize(entry.have)} of ${formatSize(item.size)}. Continues when ${from} is open.`;
        buttons = [plain('Cancel', () => cancel(entry))];
      }
      if (state === 'failed') {
        text.textContent = entry.problem;
        text.classList.add('problem');
        buttons = [main('Try again', () => tryAgain(entry)), plain('Cancel', () => cancel(entry))];
        // Once for each device, at the first file.
        if (unreached.has(entry) && !helped.has(entry.peer)) {
          help = helpNode('receive', entry.peer).box;
          helped.add(entry.peer);
        }
      }
      if (state === 'saved') {
        const clear = plain('Clear', () => clearEntry(entry));
        if (entry.isUnread) {
          text.textContent = `${facts}. It has arrived, but can’t be read right now.`;
          text.classList.add('problem');
          buttons = [main('Try again', () => (isText(item) ? tryNow() : save(entry))), clear];
        } else {
          text.textContent = `${facts}, in your downloads`;
          if (entry.isChecked === true) check = verified(' — identical to the original');
          else if (entry.isChecked === false) check = notVerified('. The other device has an older Ferry.');
          // or it is from before version 1.6, and nobody knows
          buttons = [plain('Save again', () => save(entry)), clear];
        }
      }
      return h(
        'li',
        {
          class: `${buttons.length > 1 ? 'two' : ''}${isNext ? ' together' : ''}`,
          'data-entry': entry.id,
          tabIndex: -1,
        },
        h('p', { class: 'name' }, item.name),
        text,
        check,
        h('div', { class: 'buttons' }, ...buttons),
        route,
        help,
      );
    }),
  );
  putFocusBack();

  progressNodes.clear();
  for (const [k, v] of fresh) progressNodes.set(k, v);
  renderShares();
  renderDevices();
  renderConnections();
  renderTips();
  keepAwake(pending.length > 0 || running.size > 0 || isBusy);
}

const calledNow = (id) => nameOf(id) || 'a removed device';
/** The only words that say so. They need a comparison that went well. */
const verified = (words) =>
  h('p', { class: 'proof verified' }, h('span', { 'aria-hidden': 'true' }, '✓ '), `Verified${words}`);
const notVerified = (words) => h('p', { class: 'proof' }, `Not verified${words}`);
/** Which devices compared their copy of something we sent, and which couldn't. */
function sentChecks(item) {
  if (isText(item)) return [];
  const isOne = new Set([...targetsOf(item), ...item.got]).size === 1;
  const on = (ids) => (isOne ? '' : ` on ${listNames(ids.map(calledNow))}`);
  const good = item.got.filter((id) => item.checked?.includes(id));
  const others = item.got.filter((id) => !good.includes(id));
  // A device can have been updated since then.
  const old = others.filter((id) => hub.device(id) && (hub.device(id).protocol ?? 1) < CHECKS_FILES);
  const rest = others.filter((id) => !old.includes(id));
  const reason = isOne
    ? '. The other device has an older Ferry.'
    : `, which ${old.length > 1 ? 'have' : 'has'} an older Ferry`;
  return [
    good.length > 0 && verified(on(good)),
    old.length > 0 && notVerified(on(old) + reason),
    rest.length > 0 && notVerified(on(rest)),
  ];
}

const isTogether = (item, other) => !!item.batch && item.batch === other?.batch;

/** A text that has arrived. Everything in it is put on the page as text, never as HTML. */
function textArrival(entry, entries, isNext) {
  const from = nameOf(entry.peer) || entry.from || 'removed device';
  const files = entries.filter((e) => e.peer === entry.peer && isTogether(e.item, entry.item) && !isText(e.item));
  const company =
    files.length > 1 ? `, with these ${files.length} files` : files.length ? `, with ${files[0].item.name}` : '';
  const { pieces, isCut } = previewOf(entry.text, entry.isOpen);
  const elsewhere = { target: '_blank', rel: 'noopener noreferrer' };
  const plain = (label, action) =>
    h('button', { class: 'plain', onclick: action, 'aria-label': `${label} text from ${from}` }, label);
  const links = linksIn(entry.text);
  const isOnlyLink = links.length === 1 && !/\s/.test(entry.text.trim());
  const more = (isCut || entry.isOpen) && {
    class: 'link more',
    'aria-expanded': !!entry.isOpen,
    onclick: () => {
      entry.isOpen = !entry.isOpen;
      render();
      document.querySelector(`[data-entry="${CSS.escape(entry.id)}"] .more`)?.focus();
    },
  };
  return h(
    'li',
    { class: `text${isNext ? ' together' : ''}`, 'data-entry': entry.id, tabIndex: -1 },
    h('p', { class: 'detail' }, `Text from ${from}${company}`),
    h(
      'p',
      { class: 'words', dir: 'auto' },
      ...pieces.map(({ text, href }) => (href ? h('a', { href, ...elsewhere }, text) : text)),
    ),
    more && h('button', more, entry.isOpen ? 'Show less' : 'Show all'),
    h(
      'div',
      { class: 'buttons' },
      // With several links the user picks one in the text.
      links.length === 1 &&
        h(
          'a',
          { class: 'button', href: links[0], ...elsewhere, 'aria-label': `Open ${new URL(links[0]).host}` },
          'Open',
        ),
      plain('Copy', () => copyText(entry)),
      !isOnlyLink && plain('Save as .txt', () => handOver(textFile(entry.text))),
      plain('Clear', () => clearEntry(entry)),
    ),
  );
}

/* A phone that goes to sleep drops the connection, so hold the screen on while something is under way. */
let lock,
  awake = false;
async function keepAwake(on) {
  awake = on;
  if (!on) {
    if (lock === 'asking') return; // let go as soon as we have it
    lock?.release().catch(() => {});
    lock = null;
    return;
  }
  if (lock || document.hidden || !navigator.wakeLock) return;
  lock = 'asking';
  try {
    lock = await navigator.wakeLock.request('screen');
    lock.addEventListener('release', () => {
      lock = null;
    });
    if (!awake) keepAwake(false);
  } catch {
    lock = null;
  }
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden || !hub) return;
  reopenTries = 0;
  readMicrophone();
  sweep().then(render);
});
addEventListener('beforeunload', (event) => {
  if (
    giving.size ||
    unstored.length ||
    preparing.some(isPreparing) ||
    [...inbox.values()].some((e) => e.state === 'moving')
  )
    event.preventDefault();
});

/* ---------- devices dialog ---------- */
function renderDevices() {
  $('device-list').replaceChildren(
    ...[...hub.devices]
      .sort((a, b) => (b.id === deviceId) - (a.id === deviceId))
      .map((d) =>
        h(
          'li',
          {},
          h('span', { class: `lamp${d.online ? ' on' : ''}` }),
          h(
            'div',
            {},
            h('strong', {}, d.name),
            h(
              'small',
              {},
              d.id === deviceId
                ? 'This device'
                : d.online
                  ? 'Open now'
                  : d.push
                    ? 'Closed, gets notifications'
                    : 'Closed, no notifications',
            ),
          ),
          d.id !== deviceId &&
            h(
              'button',
              {
                class: 'plain',
                'aria-label': `Remove ${d.name}`,
                onclick: async () => {
                  if (confirm(`Remove ${d.name}?`) && (await stillHere())) hub.send({ type: 'forget', id: d.id });
                },
              },
              'Remove',
            ),
        ),
      ),
  );
  const denied = globalThis.Notification?.permission === 'denied';
  $('push-toggle').hidden = !pushPossible() || denied;
  $('push-toggle').textContent = hub.me?.push ? 'Turn off notifications' : 'Turn on notifications';
}
/** Where shares from other apps go. Kept for this account on this device. */
async function showShareChoice() {
  const [choice, last] = [(await db.get('kv', 'shareTo')) ?? 'all', await db.get('kv', 'lastTarget')];
  if (ended) return;
  const name = last && (nameOf(last.id) ?? last.name);
  $('share-to-last').textContent = `Send to the device I chose last${name ? ` (${name})` : ''}`;
  for (const option of document.querySelectorAll('[name="share-to"]')) option.checked = option.value === choice;
}
$('hide-words').onchange = async () => {
  hideWords = $('hide-words').checked;
  render();
  await db.put('kv', hideWords, 'hideWords').catch(() => toast("This browser couldn't save that choice."));
};
$('share-to').onchange = ({ target: option }) =>
  db.put('kv', option.value, 'shareTo').catch(() => toast("This browser couldn't save that choice."));
$('open-devices').onclick = () => {
  $('hide-words').checked = hideWords;
  showShareChoice();
  $('code-panel').hidden = true;
  $('show-code').hidden = false;
  $('devices').showModal();
};
$('close-devices').onclick = () => $('devices').close();
$('rename').onclick = async () => {
  const name = prompt('Name for this device', hub.me?.name || defaults.name);
  if (name?.trim() && (await stillHere())) hub.send({ type: 'rename', name });
};
$('show-code').onclick = () => {
  const qr = globalThis.qrcode(0, 'M');
  qr.addData(`${location.origin}/#pair=${keys.code}`);
  qr.make();
  $('qr').src = qr.createDataURL(6, 24);
  $('site').textContent = location.host;
  $('code').textContent = keys.code.match(/.{1,4}/g).join(' ');
  $('show-code').hidden = true;
  $('code-panel').hidden = false;
};
$('logout').onclick = async () => {
  await releasePush().catch((e) => console.warn('Push', e));
  if (ended) return;
  const response = await fetch(`/auth/logout?account=${account.id}`, { method: 'POST' }).catch(() => null);
  if (ended) return;
  if (response?.status === 409) return endSession(); // another account is signed in, and stays so
  if (!response?.ok) return toast('Could not sign out. Check your internet connection and try again.');
  endSession('signingOut'); // at once: from here on this page may not send or receive anything for the account
  pages.postMessage(null);
  settle(deviceDb.removeIf('kv', 'account', account.id)).catch(console.warn); // together with the rest, or it takes twice as long
  reloadPage();
};

/* ---------- notifications and install ---------- */
const pushPossible = () => !!account?.vapidPublicKey && 'PushManager' in window && 'Notification' in window;
let installPrompt,
  dismissed = new Set();
addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault();
  installPrompt = event;
  render();
});
addEventListener('appinstalled', () => {
  installPrompt = null;
  render();
});

function renderTips() {
  const tips = [];
  const tip = (id, text, label, action) => {
    if (!dismissed.has(id))
      tips.push(
        h(
          'div',
          { class: 'tip' },
          h('p', {}, text),
          h('button', { class: 'plain', onclick: action }, label),
          h(
            'button',
            {
              class: 'link',
              onclick: () => {
                dismissed.add(id);
                render();
              },
            },
            'Not now',
          ),
        ),
      );
  };
  if (installPrompt)
    tip(
      'install',
      defaults.kind === 'mobile'
        ? "Install Ferry to see it in your phone's share menu."
        : 'Install Ferry to open it like any other app.',
      'Install',
      async () => {
        installPrompt.prompt();
        await installPrompt.userChoice;
        installPrompt = null;
        render();
      },
    );
  if (pushPossible() && Notification.permission === 'default')
    tip('push', 'Get a notification when a file is ready and Ferry is closed.', 'Turn on notifications', turnPushOn);
  // One at a time, so they never push the files off the screen.
  $('tips').replaceChildren(...tips.slice(0, 1));
  $('tips').hidden = !tips.length;
}

/* A browser has one push subscription, whichever account is signed in. `pushOwner` says whose it is. Pages take
   turns to change it, and look again who owns it right before they do. */
const withPush = (work, options = {}) =>
  navigator.locks.request(PUSH_LOCK, options, async () => {
    if (!ended) await work();
  });

async function subscribe() {
  const { pushManager } = await navigator.serviceWorker.ready;
  const options = { userVisibleOnly: true, applicationServerKey: fromBase64Url(account.vapidPublicKey) };
  await withPush(async () => {
    let sub;
    try {
      sub = await pushManager.subscribe(options);
    } catch (error) {
      if (error.name !== 'InvalidStateError') throw error; // made with an older server key: replace it
      const old = await pushManager.getSubscription();
      if (ended) return;
      await old?.unsubscribe();
      if (ended) return;
      sub = await pushManager.subscribe(options);
    }
    if (ended) return;
    await deviceDb.put('kv', account.id, 'pushOwner');
    hub.send({ type: 'push', subscription: sub.toJSON() });
  });
}
async function turnPushOn() {
  if ((await Notification.requestPermission()) !== 'granted') {
    toast('Notifications are blocked. You can allow them in the browser settings for this site.');
    return render();
  }
  if (ended) return;
  await db.remove('kv', 'pushOff');
  try {
    await subscribe();
    toast('Notifications are on');
  } catch (e) {
    console.warn(e);
    toast("This browser couldn't turn on notifications.");
  }
  render();
}
async function turnPushOff() {
  await db.put('kv', true, 'pushOff');
  await releasePush().catch((e) => console.warn('Push', e));
}
/** Stop push for this account here, without changing what the user chose. */
async function releasePush() {
  hub.send({ type: 'push', subscription: null });
  // Don't let a page that is stuck keep the user from signing out. The server has already forgotten the address.
  const signal = AbortSignal.timeout(PUSH_LOCK_TIMEOUT);
  await withPush(() => unsubscribe((owner) => owner === undefined || owner === account.id), { signal });
}
/** If another account used the subscription last, drop it so its news stops coming here. */
async function dropForeignPush() {
  await withPush(async () => {
    const isForeign = (owner) => owner !== undefined && owner !== account.id;
    if (isForeign(await deviceDb.get('kv', 'pushOwner')) && (await stillHere())) await unsubscribe(isForeign);
  });
}
/** Only inside withPush. */
async function unsubscribe(mayDrop) {
  const registration = await navigator.serviceWorker?.getRegistration();
  const sub = await registration?.pushManager?.getSubscription();
  const owner = await deviceDb.get('kv', 'pushOwner');
  if (ended || !mayDrop(owner)) return;
  await sub?.unsubscribe();
  await deviceDb.removeIf('kv', 'pushOwner', owner);
}
async function syncPush() {
  if (pushPossible() && Notification.permission === 'granted' && !(await db.get('kv', 'pushOff')))
    subscribe().catch((e) => console.warn('Push', e));
}
$('push-toggle').onclick = () =>
  hub.me?.push ? turnPushOff().then(() => toast('Notifications are off')) : turnPushOn();

$('local-access').onclick = allowLocal;
readMicrophone();

/* ---------- choosing, dropping and pasting files ---------- */
const canSend = () => hub && !$('view-app').hidden;
// The page can change while the system's window is open, so keep what it showed before that.
let pickedFor;
$('picker').onclick = () => {
  pickedFor = target;
};
$('picker').oncancel = () => {
  pickedFor = undefined;
};
$('picker').onchange = async () => {
  const to = pickedFor === undefined ? target : pickedFor;
  pickedFor = undefined;
  const files = [...$('picker').files];
  $('picker').value = '';
  await sendFiles(files, to);
};
// The system's window for a folder also finds empty folders. Browsers without it have an older way, which doesn't.
$('open-folder').hidden = !window.showDirectoryPicker && !('webkitdirectory' in $('folder-picker'));
$('open-folder').onclick = async () => {
  const to = target;
  if (window.showDirectoryPicker) {
    try {
      const handle = await showDirectoryPicker({ id: 'ferry' });
      if (canSend()) sendFolders([fromHandle(handle)], to);
    } catch (error) {
      if (error.name !== 'AbortError') toast('The browser did not open that folder. Try dropping it on the page.');
    }
    return;
  }
  $('folder-picker').onchange = () => {
    const files = [...$('folder-picker').files];
    $('folder-picker').value = '';
    if (!files.length) return toast('That folder is empty.');
    // A browser that can't choose folders lets the user choose files instead.
    if (files[0].webkitRelativePath) sendFolders([fromFiles(files)], to);
    else sendFiles(files, to);
  };
  $('folder-picker').click();
};
let depth = 0;
let dropTo = null; // the same for a drag: what the page showed when it came in
const hasFiles = (event) => canSend() && event.dataTransfer?.types.includes('Files');
addEventListener('dragenter', (event) => {
  if (hasFiles(event)) {
    event.preventDefault();
    if (!depth) dropTo = target;
    depth++;
    $('veil').hidden = false;
  }
});
addEventListener('dragleave', () => {
  if (depth && !--depth) $('veil').hidden = true;
});
addEventListener('dragover', (event) => {
  if (event.dataTransfer?.types.includes('Files')) {
    event.preventDefault();
    event.dataTransfer.dropEffect = canSend() ? 'copy' : 'none';
  }
});
addEventListener('drop', (event) => {
  if (!event.dataTransfer?.types.includes('Files')) return;
  event.preventDefault();
  const to = depth ? dropTo : target;
  depth = 0;
  $('veil').hidden = true;
  if (!canSend()) return;
  add(filesAndFolders(event.dataTransfer), to);
});
/** Files are offered at once. Folders follow when they are ready. */
function add({ files, folders }, to) {
  if (folders.length) sendFolders(folders, to);
  if (files.length) sendFiles(files, to);
}
addEventListener('paste', (event) => {
  // In a field or a dialog, pasting does what it always does.
  const isTyping = event.target.closest?.('textarea, input:not([type="radio"], [type="file"]), [contenteditable]');
  if (!canSend() || isTyping || document.querySelector('dialog[open]')) return;
  // Copying a file also puts its name on the clipboard as text, so files come first.
  const found = filesAndFolders(event.clipboardData);
  if (found.files.length || found.folders.length) return add(found, target);
  const text = textToSend(event.clipboardData.getData('text/plain'));
  if (text) sendPasted(text);
});

/* ---------- typing a text ---------- */
let textTo = null; // where the text goes: what the page showed when the window was opened, whatever happens behind it
let textWindow = 0; // counts how often the window was opened, so that a text on its way knows if it's still the same
let sendingText = false;
let onItsWay = null; // the words being sent, while they are still in the text field
/** The button names where the text really goes. When that device is gone, the user has to choose again. */
function showTextTarget() {
  const canSendIt = canReach(textTo);
  if (canSendIt && textTo.id) textTo = { id: textTo.id, name: hub.device(textTo.id).name };
  const label = canSendIt ? `Send to ${textTo.name}` : 'Choose where to send first';
  if ($('send-text').textContent !== label) $('send-text').textContent = label;
  $('send-text').disabled = sendingText || !canSendIt;
  if (canSendIt) return;
  const problem = `${textTo ? `${textTo.name} was removed. ` : ''}Close this window and choose where to send. Your text stays here.`;
  if ($('text-error').textContent !== problem) $('text-error').textContent = problem;
}
$('open-text').onclick = () => {
  $('text-error').textContent = '';
  textTo = target;
  textWindow++;
  // Don't offer what is on its way for sending again. Only once: after that, what is there is a new draft.
  if (onItsWay !== null && $('text').value === onItsWay) $('text').value = '';
  onItsWay = null;
  showTextTarget();
  $('text-dialog').showModal();
};
$('close-text').onclick = () => $('text-dialog').close(); // what was typed stays for next time
$('text').oninput = () => {
  if (canReach(textTo)) $('text-error').textContent = '';
};
$('text').onkeydown = (event) => {
  if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey) || event.isComposing) return;
  event.preventDefault();
  $('text-form').requestSubmit();
};
$('text-form').onsubmit = async (event) => {
  event.preventDefault();
  if (sendingText || !canReach(textTo)) return; // the keyboard gets here also when the button is off
  const text = textToSend($('text').value);
  if (!text) {
    $('text-error').textContent = 'There is nothing to send yet. Type or paste something first.';
    return $('text').focus();
  }
  // Fixed before the first wait. Meanwhile the window can be closed, and opened again for another device.
  const [to, typed, opened] = [textTo, $('text').value, textWindow];
  const isSameWindow = () => opened === textWindow;
  const clear = () => {
    if (isSameWindow() && $('text').value === typed) $('text').value = '';
  };
  /** It stays in its window. If that was closed meanwhile it waits on the page, where the user can see it. */
  const keepText = async (problem) => {
    if (ended) return;
    if (isSameWindow() && $('text-dialog').open) {
      if (canReach(to)) $('text-error').textContent = `${problem} Your text stays here.`;
      return; // when the device is gone, the window itself says so
    }
    await hold([text], to);
    clear();
    toast(`${canReach(to) ? problem : `${to.name} was removed.`} Your text waits under “Not sent yet”.`);
  };
  sendingText = true;
  onItsWay = typed;
  showTextTarget();
  try {
    const refused = await sendThings([text], to, { giveBack: true });
    if (refused.length) return await keepText('The list is full. Remove something from it first.');
    // Only now is it on the list. A window that was opened after this one is not ours to clear or close.
    clear();
    if (isSameWindow()) $('text-dialog').close();
  } catch (error) {
    console.warn('Text', error);
    await keepText('That could not be sent. Try again.');
  } finally {
    sendingText = false;
    onItsWay = null;
    showTextTarget();
  }
};

globalThis.ferryStart?.done(); // for repair.js: every script is here, and they fit together
start().catch((error) => {
  console.error('Start', error);
  if (ended) return;
  if ($('view-loading').hidden) toast('Something went wrong while Ferry was opening. Reload the page.');
  else globalThis.ferryStart?.fail();
});
