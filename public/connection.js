// How two devices are connected: reading what the browser measured, and saying it in plain words. No page, no network.
// Addresses are only compared here. Nothing that this file returns has one in it.
import { formatSize } from './utils.js';

/* ---------- what the browser knows ---------- */
/** One line of connection details ("candidate:…"), as { type, isHidden }. A browser can hide a local address behind a
    random name that ends in ".local". */
export function readCandidate(line) {
  const parts = String(line ?? '').split(' ');
  const type = parts[parts.indexOf('typ') + 1];
  if (!parts.includes('typ') || !type) return null;
  return { type, isHidden: type === 'host' && /\.local$/i.test(parts[4]) };
}

/** What both sides offered so far. `add` takes a candidate line, `addAll` a whole session description. */
export function sightings() {
  const seen = { here: { any: false, hidden: false }, there: { any: false, hidden: false }, stun: false };
  const add = (side, line) => {
    const found = readCandidate(line);
    if (!found) return;
    seen[side].any = true;
    if (found.isHidden) seen[side].hidden = true;
    if (side === 'here' && found.type === 'srflx') seen.stun = true; // a public address, which only STUN can tell
  };
  const addAll = (side, sdp) => {
    for (const [, line] of String(sdp ?? '').matchAll(/^a=(candidate:.*?)\r?$/gm)) add(side, line);
  };
  return { seen, add, addAll };
}

const groups = (address) => {
  const [head, tail] = address.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const all =
    tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return all.map((group) => Number.parseInt(group, 16));
};
/** The start of an address, as far as home networks usually share it. The browser doesn't give the real size of the
    network, and a VPN or a divided network can use the same numbers. So a match is a hint and no proof. */
function networkOf(address) {
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.\d+$/.exec(address ?? '');
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 127) return 'this device';
    const isPrivate =
      a === 10 || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) || (a === 169 && b === 254);
    return isPrivate ? v4.slice(1, 4).join('.') : null;
  }
  if (!/^[\da-f:]+(%.*)?$/i.test(address ?? '') || !address.includes(':')) return null;
  const parts = groups(address.replace(/%.*/, ''));
  if (parts.length !== 8 || parts.some(Number.isNaN)) return null;
  if (parts.slice(0, 7).every((n) => n === 0) && parts[7] === 1) return 'this device';
  return parts.slice(0, 4).join(':');
}

/** The connection in use, from RTCPeerConnection.getStats(). What the browser doesn't say is null.
    `way` is 'likely' (the same network), 'direct' or 'relay'; `delay` is in milliseconds, there and back. */
export function readStats(report) {
  const none = { way: null, transport: null, delay: null };
  const all = new Map();
  report?.forEach?.((stat) => {
    all.set(stat.id, stat);
  });
  const stats = [...all.values()];
  const pairs = stats.filter((stat) => stat.type === 'candidate-pair');
  const chosen = stats.find((stat) => stat.type === 'transport' && all.has(stat.selectedCandidatePairId));
  const traffic = (pair) => (pair.bytesSent ?? 0) + (pair.bytesReceived ?? 0);
  const pair =
    all.get(chosen?.selectedCandidatePairId) ??
    pairs.find((one) => one.selected === true) ?? // Firefox
    pairs.filter((one) => one.nominated && one.state === 'succeeded').sort((a, b) => traffic(b) - traffic(a))[0];
  if (!pair) return none;
  const [local, remote] = [all.get(pair.localCandidateId), all.get(pair.remoteCandidateId)];
  const types = [local?.candidateType, remote?.candidateType];
  const network = networkOf(local?.address ?? local?.ip);
  const isLikely =
    types.every((type) => type === 'host') && network !== null && network === networkOf(remote?.address ?? remote?.ip);
  const transport = String(local?.protocol ?? '').toUpperCase();
  const seconds = pair.currentRoundTripTime;
  return {
    way: types.includes('relay') ? 'relay' : isLikely ? 'likely' : types.every(Boolean) ? 'direct' : null,
    transport: /^(UDP|TCP)$/.test(transport) ? transport : null,
    delay: Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null,
  };
}

/* ---------- speed ---------- */
const WINDOW = 4000;
/** Call it with what has arrived. Gives bytes per second over the last few seconds, and the seconds that are left once
    the speed has been steady for a while. Both are null as long as they would only be a guess. */
export function speedometer() {
  let seen = [];
  let started;
  let isMoving = false;
  return (have, size, now = performance.now()) => {
    if (seen.length && have < seen.at(-1)[1])
      isMoving = false; // started again
    else if (seen.length && have > seen[0][1]) isMoving = true;
    if (!isMoving) seen = []; // connecting is not part of the speed
    if (!seen.length) started = now;
    seen.push([now, have]);
    while (seen.length > 2 && now - seen[0][0] > WINDOW) seen.shift();
    const rate = ([t, b]) => ((have - b) / (now - t)) * 1000;
    if (now - seen[0][0] <= 700) return { speed: null, left: null };
    const speed = rate(seen[0]);
    const recent = seen.find(([t]) => now - t <= WINDOW / 2);
    const isSteady =
      now - started >= WINDOW && speed > 0 && now > recent[0] && Math.abs(rate(recent) - speed) < speed * 0.3;
    return { speed, left: isSteady ? (size - have) / speed : null };
  };
}

/* ---------- words ---------- */
const UNKNOWN = 'Not known';
export const wayText = (way) =>
  ({ likely: 'Direct, likely same network', direct: 'Direct', relay: 'Through a relay' })[way] ?? UNKNOWN;
export const delayText = (ms) => (ms == null ? UNKNOWN : ms < 1 ? 'Under 1 ms' : `${Math.round(ms)} ms`);
export const speedText = (speed) => (speed == null ? UNKNOWN : `${formatSize(Math.round(speed))}/s`);
export function leftText(seconds) {
  if (seconds < 60) return 'less than a minute left';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `about ${minutes} min left`;
  const hours = Math.round(minutes / 60);
  return `about ${hours} ${hours === 1 ? 'hour' : 'hours'} left`;
}
/** The short line under a transfer. Says only what is known. */
export const transferText = ({ way = null, speed = null, left = null }) =>
  [way && wayText(way), speed !== null && speedText(speed), left !== null && leftText(left)].filter(Boolean).join(', ');

const STAY = 'keep Ferry open and the screen on, on both devices, then try again.';
const PROBLEMS = {
  server: [
    "This device lost its connection to Ferry's server, so the other one may not have got its message.",
    'Try again. If it happens again, check the internet connection here.',
  ],
  silent: ["The other device didn't answer.", 'Look at Ferry there, or reload it, then try again.'],
  closed: ['Ferry is not open there any more.', 'Open it there, then try again.'],
  lost: ['The connection ended early.', `If you didn't cancel it, ${STAY}`],
  stalled: ['The connection was made, but then nothing came through.', `Please ${STAY}`],
  reload: ['Ferry needs a reload there.', 'The page that is open there is from before this feature.'],
  busy: ['The other device has just done a test.', 'Wait a few seconds, then try again.'],
  full: ['There was not enough free space.', 'Free some up on the device that receives.'],
  disk: ["The browser couldn't save the file.", 'Private windows may not allow it. Use a normal window.'],
  changed: ['The file was changed or moved.', 'Send it again.'],
  different: [
    'What arrived was not identical to the original.',
    'It was not saved. Ferry gets it again once by itself.',
  ],
  gone: ['The file was no longer offered.', 'Send it again.'],
  unread: ["The file couldn't be read right now.", 'It continues by itself.'],
};
/** Did a browser hide a local address behind a random name? */
export const isHidden = (seen) => !!seen?.here.any && (seen.here.hidden || seen.there.hidden);
/** How to get past hidden addresses, after no direct connection could be made: { text, action }, or null when that is
    not what helps. One address that is not hidden is enough: the other device answers to it, and is found that way.
    `permission` is what the browser says about the microphone. It doesn't tell whether addresses are hidden (Firefox and
    Safari can hide them all the same), so what the last try showed counts more.
    `action` is 'allow' for asking the browser, 'again' for another try, or null when there is nothing to do here. */
export function localHelp({ seen, permission, isNewlyAllowed, isSender, name }) {
  if (!isHidden(seen)) return null;
  const again = isSender ? `choose Try again on ${name}` : 'try again';
  if (!seen.here.hidden)
    return {
      text: `The browser on ${name} hides its local address, so this device can’t reach it. Choose “Allow local connections” on ${name}, then ${again}.`,
      action: null,
    };
  if (isNewlyAllowed)
    return {
      text: `Local connections are allowed now. ${again[0].toUpperCase()}${again.slice(1)}.${seen.there.hidden ? ` If it still fails, choose “Allow local connections” on ${name} too.` : ''}`,
      action: 'again',
    };
  const why = `This browser hides this device’s local address, so ${name} may not reach it.`;
  if (permission === 'denied')
    return {
      text: `${why} Allowing the microphone can change that, but it is blocked for Ferry. Allow it in the browser’s settings for this site, then ${again}.`,
      action: null,
    };
  if (permission === 'granted')
    return {
      text: `${why} The microphone is allowed for Ferry already, and that didn’t change it. You can allow it once more, or choose “Allow local connections” on ${name}.`,
      action: 'allow',
    };
  return {
    text: `${why} Browsers show it to pages that may use the microphone. Ferry turns the microphone off at once and records nothing.`,
    action: 'allow',
  };
}
/** What went wrong and what to try, by how far it came. It says what was seen, not why: most causes look the same from
    here. `seen` is what sightings() collected. */
export function problemText(stage, seen) {
  if (stage === 'blocked') {
    const what = 'No direct connection could be made.';
    if (seen && !seen.here.any)
      return [
        what,
        'This device had no address to offer. Check its network connection, and any VPN or browser extension.',
      ];
    if (isHidden(seen)) {
      const where =
        seen.here.hidden && seen.there.hidden ? 'one of them' : seen.here.hidden ? 'this device' : 'the other device';
      return [what, `Use the same Wi-Fi or hotspot on both, and choose “Allow local connections” on ${where}.`];
    }
    return [what, 'Use the same Wi-Fi or hotspot on both. Guest Wi-Fi often keeps devices apart.'];
  }
  return PROBLEMS[stage] ?? ['It stopped for an unknown reason.', 'Try again.'];
}

/* ---------- a text for a bug report ---------- */
/** The family of browser and system, for example "Chrome 151 on Android". */
export function browserOf(ua) {
  const system = /Android/.test(ua)
    ? 'Android'
    : /iPhone|iPad/.test(ua)
      ? 'iOS'
      : /Mac OS X|Macintosh/.test(ua)
        ? 'macOS'
        : /Windows/.test(ua)
          ? 'Windows'
          : /CrOS/.test(ua)
            ? 'ChromeOS'
            : /Linux/.test(ua)
              ? 'Linux'
              : 'unknown system';
  // The most particular first: nearly all of them also call themselves Chrome or Safari.
  const [name, version] = [
    ['Edge', /Edg(?:A|iOS)?\/(\d+)/],
    ['Opera', /OPR\/(\d+)/],
    ['Samsung Internet', /SamsungBrowser\/(\d+)/],
    ['Firefox', /(?:Firefox|FxiOS)\/(\d+)/],
    ['Chrome', /(?:Chrome|CriOS)\/(\d+)/],
    ['Safari', /Version\/(\d+).*Safari/],
  ]
    .map(([family, pattern]) => [family, pattern.exec(ua)?.[1]])
    .find(([, found]) => found) ?? ['Unknown browser'];
  const browser = [name, version].filter(Boolean).join(' ');
  return `${browser} on ${system}`;
}

export const agoText = (ms) => (ms < 60_000 ? 'less than a minute ago' : `${Math.round(ms / 60_000)} min ago`);

/** Plain text about this device and the others, by number. It gets no names or addresses, so it can't pass them on. */
export function reportText({ version, browser, isOnline, devices }) {
  const yes = (value) => (value === undefined ? UNKNOWN.toLowerCase() : value ? 'yes' : 'no');
  const lines = [`Ferry ${version}, ${browser}`, `Connected to Ferry's server: ${yes(isOnline)}`];
  for (const [i, { kind, isOpen, protocol, known, isMoving }] of devices.entries()) {
    const type = kind === 'mobile' ? 'phone or tablet' : 'computer';
    lines.push('', `Device ${i + 1} (${type})`, `Ferry open there: ${yes(isOpen)}`);
    if (isOpen) lines.push(`Protocol there: ${protocol}`);
    if (isMoving) lines.push('A file is moving now');
    if (!known) {
      lines.push('No connection since this page was opened');
      continue;
    }
    lines.push(
      `Last connection: ${wayText(known.way)}`,
      `Transport: ${known.transport ?? UNKNOWN}`,
      `Delay: ${delayText(known.delay)}`,
      `Speed: ${speedText(known.speed)}`,
    );
    if (known.at)
      lines.push(
        `Last result: ${known.isCancelled ? 'cancelled' : known.stage ? 'failed' : 'worked'}, ${known.isTest ? 'test' : 'transfer'}, ${agoText(known.ago)}`,
      );
    if (known.stage) lines.push(`Problem: ${problemText(known.stage, known.seen).join(' ')}`);
    if (known.seen)
      lines.push(
        `STUN answered here: ${known.seen.stun ? 'yes' : 'not seen'}`,
        `Local address hidden here: ${known.seen.here.any ? yes(known.seen.here.hidden) : yes()}`,
        `Local address hidden there: ${known.seen.there.any ? yes(known.seen.there.hidden) : yes()}`,
      );
  }
  return lines.join('\n');
}
