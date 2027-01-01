import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  browserOf,
  delayText,
  leftText,
  localHelp,
  problemText,
  readCandidate,
  readStats,
  reportText,
  sightings,
  speedometer,
  speedText,
  transferText,
  wayText,
} from '../../public/connection.js';
import { VERSION } from '../../public/constants.js';

const report = (...stats) => new Map(stats.map((stat) => [stat.id, stat]));
const local = (more) => ({ id: 'L', type: 'local-candidate', candidateType: 'host', protocol: 'udp', ...more });
const remote = (more) => ({ id: 'R', type: 'remote-candidate', candidateType: 'host', protocol: 'udp', ...more });
const pair = (more) => ({ id: 'P', type: 'candidate-pair', localCandidateId: 'L', remoteCandidateId: 'R', ...more });
/** Chrome says in the transport which pair is used. */
const chrome = (here, there, more) =>
  report(
    { id: 'T', type: 'transport', selectedCandidatePairId: 'P' },
    {
      id: 'P0',
      type: 'candidate-pair',
      state: 'failed',
      nominated: false,
      localCandidateId: 'X',
      remoteCandidateId: 'R',
    },
    pair({ state: 'succeeded', nominated: true, currentRoundTripTime: 0.0042, ...more }),
    local(here),
    remote(there),
  );
/** Firefox marks the pair itself, and has no transport that names it. */
const firefox = (here, there, more) =>
  report(pair({ state: 'succeeded', nominated: true, selected: true, ...more }), local(here), remote(there));

test('the pair in use is found the way each browser shows it', () => {
  const home = [{ address: '192.168.1.5' }, { address: '192.168.1.9' }];
  assert.deepEqual(readStats(chrome(...home)), { way: 'likely', transport: 'UDP', delay: 4.2 });
  assert.deepEqual(readStats(firefox(...home)), { way: 'likely', transport: 'UDP', delay: null });
  // Neither: the pair that was agreed on and carries the data.
  const several = report(
    pair({ id: 'A', state: 'succeeded', nominated: true, bytesSent: 10, localCandidateId: 'other' }),
    pair({ state: 'succeeded', nominated: true, bytesSent: 5000 }),
    pair({ id: 'B', state: 'in-progress', nominated: true, bytesSent: 9000, localCandidateId: 'other' }),
    local(home[0]),
    remote(home[1]),
  );
  assert.equal(readStats(several).way, 'likely');
});

test('the same network is only called likely, and only when the addresses match', () => {
  const way = (here, there) => readStats(chrome(here, there)).way;
  const at = (address) => ({ address });
  assert.equal(way(at('10.0.0.1'), at('10.0.0.7')), 'likely');
  assert.equal(way(at('172.20.10.2'), at('172.20.10.1')), 'likely');
  assert.equal(way(at('2001:db8:1:2::5'), at('2001:db8:1:2:aaaa::9')), 'likely');
  assert.equal(way(at('fe80::1'), at('fe80::2')), 'likely');
  assert.equal(way(at('192.168.1.5'), at('192.168.2.5')), 'direct');
  assert.equal(way(at('172.32.1.1'), at('172.32.1.2')), 'direct', 'not a private range');
  assert.equal(way(at('8.8.8.8'), at('8.8.8.9')), 'direct');
  assert.equal(way(at('2001:db8:1:2::5'), at('2001:db8:1:3::5')), 'direct');
  assert.equal(way(at('192.168.1.5'), at('0b0e-11.local')), 'direct', 'a hidden address');
  assert.equal(way(at('192.168.1.5'), { address: undefined }), 'direct');
  assert.equal(way(at('192.168.1.5'), { candidateType: 'prflx', address: '192.168.1.9' }), 'direct');
  assert.equal(way({ candidateType: 'srflx', address: '8.8.8.8' }, at('192.168.1.9')), 'direct');
  assert.equal(way({ candidateType: 'relay', address: '192.168.1.5' }, at('192.168.1.9')), 'relay');
  assert.equal(way(at('192.168.1.5'), { candidateType: 'relay' }), 'relay');
});

test('what the browser does not say is not known, and never guessed', () => {
  const none = { way: null, transport: null, delay: null };
  for (const nothing of [
    undefined,
    null,
    report(),
    report({ id: 'T', type: 'transport', selectedCandidatePairId: 'gone' }),
  ])
    assert.deepEqual(readStats(nothing), none);
  assert.deepEqual(readStats(report(pair({ state: 'succeeded', nominated: true }))), none, 'a pair without candidates');
  assert.deepEqual(readStats(report(pair({ state: 'in-progress' }), local(), remote())), none, 'no pair was chosen');
  assert.equal(readStats(chrome({ protocol: undefined }, {})).transport, null);
  assert.equal(readStats(chrome({ protocol: 'tcp' }, {})).transport, 'TCP');
  assert.equal(readStats(chrome({}, {}, { currentRoundTripTime: 0 })).delay, null);
  assert.equal(readStats(chrome({}, {}, { currentRoundTripTime: 'x' })).delay, null);
  for (const text of [wayText(null), delayText(null), speedText(null), wayText(undefined), delayText(undefined)])
    assert.equal(text, 'Not known');
});

test('candidates show whether addresses are hidden and whether STUN answered', () => {
  const hidden = 'candidate:1 1 udp 2113937151 0b0e1a2c-aa.local 51000 typ host generation 0';
  const open = 'candidate:2 1 udp 2113937151 192.168.1.5 51000 typ host generation 0';
  const outside = 'candidate:3 1 udp 1677729535 8.8.8.8 51000 typ srflx raddr 0.0.0.0 rport 0';
  assert.deepEqual(readCandidate(hidden), { type: 'host', isHidden: true });
  assert.deepEqual(readCandidate(open), { type: 'host', isHidden: false });
  for (const bad of [undefined, null, '', 'nonsense', 'candidate:1 typ']) assert.equal(readCandidate(bad), null);
  const { seen, add, addAll } = sightings();
  add('here', open);
  assert.deepEqual(seen, { here: { any: true, hidden: false }, there: { any: false, hidden: false }, stun: false });
  add('here', outside);
  addAll('there', `v=0\r\na=${hidden}\r\na=${outside}\r\na=end-of-candidates\r\n`);
  assert.deepEqual(seen, { here: { any: true, hidden: false }, there: { any: true, hidden: true }, stun: true });
  assert.ok(!/\d+\.\d+|\.local/.test(JSON.stringify(seen)), 'no address is kept');
});

test('the speed is smoothed, and the time left waits until it is steady', () => {
  const read = speedometer();
  const size = 1e9;
  assert.deepEqual(read(0, size, 0), { speed: null, left: null });
  assert.deepEqual(read(5e6, size, 500), { speed: null, left: null });
  assert.deepEqual(read(10e6, size, 1000), { speed: 10e6, left: null });
  let last;
  for (let t = 1500; t <= 6000; t += 500) last = read(t * 1e4, size, t);
  assert.deepEqual(last, { speed: 10e6, left: 94 });
  // Now it slows down a lot: a time would be a guess again.
  for (let t = 6500; t <= 8000; t += 500) last = read(60e6 + (t - 6000) * 100, size, t);
  assert.ok(last.speed < 10e6 && last.left === null);
  assert.deepEqual(read(0, size, 8500), { speed: null, left: null }, 'it started again');
  const slow = speedometer();
  for (let t = 0; t <= 9000; t += 500) last = slow(5, 1e9, t);
  assert.deepEqual(last, { speed: null, left: null }, 'nothing moved yet');
  for (let t = 9500; t <= 10500; t += 500) last = slow(5 + (t - 9000) * 1e4, 1e9, t);
  assert.equal(last.speed, 10e6, 'the time before the first byte does not count');
  for (let t = 11000; t <= 16000; t += 500) last = slow(15e6 + 5, 1e9, t);
  assert.deepEqual(last, { speed: 0, left: null }, 'it stopped');
});

test('the line under a transfer says only what is known', () => {
  assert.equal(transferText({}), '');
  assert.equal(transferText({ way: 'direct' }), 'Direct');
  assert.equal(transferText({ speed: 38e6 }), '38 MB/s');
  assert.equal(
    transferText({ way: 'likely', speed: 38e6, left: 130 }),
    'Direct, likely same network, 38 MB/s, about 2 min left',
  );
  assert.equal(leftText(5), 'less than a minute left');
  assert.equal(leftText(3600), 'about 1 hour left');
  assert.equal(delayText(0.4), 'Under 1 ms');
  assert.equal(delayText(12.4), '12 ms');
});

test('each problem has one next step that fits what was seen', () => {
  const seen = (here, there, stun = false) => ({ here, there, stun });
  const [plain, hidden, none] = [
    { any: true, hidden: false },
    { any: true, hidden: true },
    { any: false, hidden: false },
  ];
  assert.match(problemText('blocked', seen(plain, plain))[1], /Guest Wi-Fi/);
  assert.match(problemText('blocked', seen(hidden, plain))[1], /“Allow local connections” on this device\.$/);
  assert.match(problemText('blocked', seen(plain, hidden))[1], /“Allow local connections” on the other device\.$/);
  assert.match(problemText('blocked', seen(hidden, hidden))[1], /“Allow local connections” on one of them\.$/);
  assert.match(problemText('blocked', seen(none, plain))[1], /no address to offer/);
  assert.match(problemText('blocked')[1], /same Wi-Fi/);
  for (const stage of 'server silent closed lost stalled reload busy full disk changed gone unread'.split(' '))
    assert.ok(problemText(stage).every((text) => text.endsWith('.')) && !/unknown/.test(problemText(stage)[0]), stage);
  assert.match(problemText('different')[0], /not identical to the original/);
  assert.match(problemText('something new')[0], /unknown reason/);
  const known = { stage: 'My laptop 10.0.0.1', at: 1, ago: 1 };
  const text = reportText({
    version: '1',
    browser: '',
    isOnline: true,
    devices: [{ isOpen: true, protocol: 3, known }],
  });
  assert.doesNotMatch(text, /laptop|10\.0/, 'a reason from another device is never copied as it came');
});

test('help for hidden addresses names the device that has to act, and promises no more than is known', () => {
  const [plain, hidden, none] = [
    { any: true, hidden: false },
    { any: true, hidden: true },
    { any: false, hidden: false },
  ];
  const help = (here, there, more) =>
    localHelp({ seen: { here, there }, permission: 'prompt', name: 'Phone', ...more });
  assert.equal(help(plain, plain), null);
  assert.equal(help(none, hidden), null, 'this device has a different problem');
  assert.equal(localHelp({ name: 'Phone' }), null);
  for (const permission of ['prompt', 'unknown']) {
    const { text, action } = help(hidden, hidden, { permission });
    assert.equal(action, 'allow');
    assert.match(text, /hides this device’s local address.*turns the microphone off at once and records nothing/);
  }
  const there = help(plain, hidden);
  assert.equal(there.action, null, 'nothing to press here');
  assert.match(there.text, /Choose “Allow local connections” on Phone, then try again\./);
  assert.match(help(plain, hidden, { isSender: true }).text, /then choose Try again on Phone\./);

  const denied = help(hidden, plain, { permission: 'denied' });
  assert.equal(denied.action, null, 'the browser would not ask');
  assert.match(denied.text, /blocked for Ferry.*browser’s settings for this site/);
  const granted = help(hidden, plain, { permission: 'granted' });
  assert.equal(granted.action, 'allow');
  assert.match(granted.text, /allowed for Ferry already, and that didn’t change it/);

  const allowed = { permission: 'granted', isNewlyAllowed: true };
  assert.equal(help(hidden, plain, allowed).action, 'again');
  assert.equal(help(hidden, plain, allowed).text, 'Local connections are allowed now. Try again.');
  assert.match(help(hidden, hidden, allowed).text, /If it still fails, choose .+ on Phone too\.$/);
});

test('browser and system are named by family', () => {
  const chromeUa = 'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0';
  for (const [ua, expected] of [
    [`Mozilla/5.0 (Linux; Android 16; K) ${chromeUa} Mobile Safari/537.36`, 'Chrome 159 on Android'],
    [`Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ${chromeUa} Safari/537.36`, 'Chrome 159 on macOS'],
    [`Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${chromeUa} Safari/537.36 Edg/158.0.0.0`, 'Edge 158 on Windows'],
    [`Mozilla/5.0 (Linux; Android 16; K) ${chromeUa} Mobile Safari/537.36 EdgA/158.0`, 'Edge 158 on Android'],
    ['Mozilla/5.0 (X11; Linux x86_64; rv:150.0) Gecko/20100101 Firefox/150.0', 'Firefox 150 on Linux'],
    [
      'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Mobile/15E148 Safari/604.1',
      'Safari 19 on iOS',
    ],
    ['', 'Unknown browser on unknown system'],
  ])
    assert.equal(browserOf(ua), expected);
});

test('the copied text has the facts, and only those', () => {
  const seen = { here: { any: true, hidden: true }, there: { any: false, hidden: false }, stun: false };
  const text = reportText({
    version: '1.2.3',
    browser: 'Chrome 159 on Android',
    isOnline: true,
    devices: [
      {
        id: 'secret-id',
        name: 'My laptop',
        kind: 'desktop',
        isOpen: true,
        protocol: 3,
        known: {
          way: 'direct',
          transport: 'UDP',
          delay: 5,
          speed: null,
          stage: 'blocked',
          isTest: true,
          at: 1,
          ago: 125_000,
          seen,
        },
      },
      { name: 'My tablet', kind: 'mobile', isOpen: false, protocol: 1 },
    ],
  });
  assert.equal(
    text,
    `Ferry 1.2.3, Chrome 159 on Android
Connected to Ferry's server: yes

Device 1 (computer)
Ferry open there: yes
Protocol there: 3
Last connection: Direct
Transport: UDP
Delay: 5 ms
Speed: Not known
Last result: failed, test, 2 min ago
Problem: No direct connection could be made. Use the same Wi-Fi or hotspot on both, and choose “Allow local connections” on this device.
STUN answered here: not seen
Local address hidden here: yes
Local address hidden there: not known

Device 2 (phone or tablet)
Ferry open there: no
No connection since this page was opened`,
  );
});

test('a cancelled or running transfer is neither a success nor a failure in the copied text', () => {
  const text = (more, isMoving) =>
    reportText({
      version: '1',
      browser: '',
      isOnline: true,
      devices: [{ isOpen: true, protocol: 3, isMoving, ...more }],
    });
  assert.match(text({ known: { isCancelled: true, at: 1, ago: 1 } }), /Last result: cancelled, transfer/);
  assert.doesNotMatch(text({ known: { isCancelled: true, at: 1, ago: 1 } }), /moving now|Problem/);
  const now = text({ known: { way: 'likely' } }, true);
  assert.match(now, /A file is moving now\nLast connection: Direct, likely same network/);
  assert.doesNotMatch(now, /Last result/);
});

test('the version on the page is the one of the package', () => {
  assert.equal(JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version, VERSION);
});
