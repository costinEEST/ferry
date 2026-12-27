import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_FILE_NAME, MAX_FILE_TYPE, MAX_ITEMS, MAX_MESSAGE, OFFER_LIFETIME } from '../../public/constants.js';
import { keysFrom, newCode, seal } from '../../public/crypto.js';
import {
  destinationOf,
  findOffer,
  inArrivalOrder,
  inShareOrder,
  isFresh,
  joinOffers,
  offersFor,
  readOffers,
  sharesToConfirm,
  splitOffers,
  takeWhatFits,
} from '../../public/queue.js';

const now = 1_000_000_000_000;
const item = (id, more = {}) => ({
  id,
  name: id,
  size: 1,
  type: '',
  at: now,
  to: null,
  got: [],
  file: 'secret',
  ...more,
});

test('files last exactly one day', () => {
  assert.ok(isFresh({ at: now - OFFER_LIFETIME + 1 }, now));
  assert.ok(!isFresh({ at: now - OFFER_LIFETIME }, now));
});

test('a list takes what fits and says what it refused', () => {
  assert.deepEqual(takeWhatFits(['a', 'b', 'c'], MAX_ITEMS - 1), { accepted: ['a'], refused: ['b', 'c'] });
  assert.deepEqual(takeWhatFits(['a'], MAX_ITEMS), { accepted: [], refused: ['a'] });
  assert.deepEqual(takeWhatFits(['a'], MAX_ITEMS + 5), { accepted: [], refused: ['a'] });
});

test('a device hears only of fresh files that are for it and that it does not have', () => {
  const outbox = [
    item('all'),
    item('mine', { to: ['phone'] }),
    item('theirs', { to: ['tablet'] }),
    item('had', { got: ['phone'] }),
    item('old', { at: now - OFFER_LIFETIME }),
  ];
  const offers = offersFor(outbox, 'phone', { now });
  assert.deepEqual(
    offers.map((o) => o.id),
    ['all', 'mine'],
  );
  assert.deepEqual(Object.keys(offers[0]), ['id', 'name', 'size', 'type', 'at'], 'nothing else is sent');
  const moving = offersFor(outbox, 'phone', { now, isMoving: (i) => i.id === 'old' });
  assert.deepEqual(
    moving.map((o) => o.id),
    ['all', 'mine', 'old'],
    'a transfer under way is not cut off',
  );
});

test('a request is refused for an expired file and for a file meant for another device', () => {
  const outbox = [item('a', { to: ['phone'] }), item('old', { at: now - OFFER_LIFETIME })];
  assert.equal(findOffer(outbox, 'a', 'phone', now), outbox[0]);
  assert.equal(findOffer(outbox, 'a', 'tablet', now), undefined);
  assert.equal(findOffer(outbox, 'old', 'phone', now), undefined);
  assert.equal(findOffer(outbox, 'none', 'phone', now), undefined);
});

test('shares are shown to the account that made them, or to anyone when made signed out', () => {
  const shares = [
    { id: 'mine', account: 1, at: now },
    { id: 'theirs', account: 2, at: now },
    { id: 'nobody', account: null, at: now },
    { id: 'old', account: 1, at: now - OFFER_LIFETIME },
    { id: 'sending', account: 1, at: now },
  ];
  const shown = sharesToConfirm(shares, 1, { now, except: (s) => s.id === 'sending' });
  assert.deepEqual(
    shown.map((s) => s.id),
    ['mine', 'nobody'],
  );
});

test('shares keep the order in which they were picked', () => {
  const shares = [{ at: 2, n: 1 }, { at: 1 }, { at: 2, n: 0 }];
  assert.deepEqual(shares.sort(inShareOrder), [{ at: 1 }, { at: 2, n: 0 }, { at: 2, n: 1 }]);
});

test('offers from another device are checked', () => {
  const bad = [null, {}, { id: 1, size: 1 }, { id: 'a', size: -1 }, { id: 'a', size: 1.5 }, { id: 'a', size: '9' }];
  assert.deepEqual(readOffers(bad), []);
  assert.deepEqual(readOffers('nonsense'), []);
  assert.deepEqual(readOffers([{ id: 'a', name: 'x/y', size: 0, extra: 1 }]), [
    { id: 'a', name: 'x_y', size: 0, type: '' },
  ]);
});

test('a full list with the longest names fits in the messages the server accepts', async () => {
  const { seal: key } = await keysFrom(newCode());
  const id = crypto.randomUUID();
  for (const letter of ['船', '\ud800', '"', 'a']) {
    const outbox = Array.from({ length: MAX_ITEMS }, () =>
      item(id, { name: letter.repeat(MAX_FILE_NAME), type: 'x'.repeat(5000), size: Number.MAX_SAFE_INTEGER }),
    );
    const parts = splitOffers(offersFor(outbox, 'phone', { now }));
    assert.equal(parts.flat().length, MAX_ITEMS);
    assert.equal(parts[0][0].type.length, MAX_FILE_TYPE);
    for (const [part, items] of parts.entries()) {
      const data = { t: 'items', items, ask: true, list: id, part, parts: parts.length };
      const message = JSON.stringify({ type: 'signal', to: id, sealed: await seal(key, id, id, data) });
      assert.ok(message.length < MAX_MESSAGE, `${message.length} characters`);
    }
  }
  assert.deepEqual(splitOffers([]), [[]], 'an empty list is still sent, to withdraw everything');
});

test('a list in parts is used only when all of it has arrived', () => {
  const unfinished = new Map();
  const send = (from, list, part, parts, items) => joinOffers(unfinished, { from, list, part, parts, items });
  assert.equal(send('a', 'one', 0, 2, [1]), null);
  assert.equal(send('b', 'other', 1, 2, [9]), null, 'devices are kept apart');
  assert.deepEqual(send('a', 'one', 1, 2, [2]), [1, 2]);
  assert.equal(send('a', 'two', 0, 2, [3]), null);
  assert.equal(send('a', 'three', 0, 2, [4]), null);
  assert.deepEqual(send('a', 'three', 1, 2, [5]), [4, 5], 'a newer list replaces an unfinished one');
  assert.deepEqual(joinOffers(unfinished, { from: 'a', items: [6] }), [6], 'one message can be the whole list');
  for (const [part, parts] of [
    [2, 2],
    [-1, 2],
    [0, 0],
    [0, 1e9],
    ['0', 2],
  ])
    assert.equal(send('a', 'bad', part, parts, []), null);
  for (const list of [undefined, null, '', 7, {}, 'x'.repeat(65)])
    assert.equal(send('nobody-yet', list, 0, 2, []), null, 'a part without a list ID is ignored');
  assert.equal(unfinished.has('nobody-yet'), false);
});

test('what waits goes to one place only when all of it agrees and the device is there', () => {
  const tablet = { id: 't', name: 'Tablet' };
  const phone = { id: 'p', name: 'Phone' };
  const find = (id) => ({ t: { id: 't', name: 'New name', online: true } })[id];
  const where = (...tos) =>
    destinationOf(
      tos.map((to) => ({ to })),
      find,
    );
  assert.deepEqual(where(), { to: 'all' });
  assert.deepEqual(where('all', 'all'), { to: 'all' });
  assert.deepEqual(where(tablet, tablet), { to: { id: 't', name: 'New name' } });
  assert.deepEqual(where(phone), { to: 'ask', lost: 'Phone' });
  for (const mix of [['ask'], ['all', 'ask'], ['all', tablet], [tablet, phone], [undefined], ['nonsense']])
    assert.deepEqual(where(...mix), { to: 'ask' }, JSON.stringify(mix));
});

test('a caption stays with its files, in the list and in what waits', () => {
  const batch = (name, files, more = {}) => [
    ...Array.from({ length: files }, (_, n) => ({ id: `${name}${n}`, batch: name, n })),
    { id: `${name}-caption`, batch: name, n: files, kind: 'text', caption: true, ...more },
  ];
  const ids = (list) => list.map((thing) => thing.id).join();
  const fits = (things, held) => ids(takeWhatFits(things, held).accepted);
  assert.equal(fits(batch('a', 1), MAX_ITEMS - 2), 'a0,a-caption');
  assert.equal(fits(batch('a', 1), MAX_ITEMS - 1), '');
  assert.equal(fits([...batch('a', 3), ...batch('b', 1)], MAX_ITEMS - 2), 'b0,b-caption');
  const huge = takeWhatFits(batch('a', MAX_ITEMS + 20), 0);
  assert.equal(huge.accepted.length, MAX_ITEMS);
  assert.ok(
    huge.accepted.some((thing) => thing.kind),
    'one that can never fit is split, caption first',
  );
  assert.equal(huge.refused.length, 21);
  assert.equal(fits(batch('a', MAX_ITEMS + 20), MAX_ITEMS - 1), '');
  // A very long caption is an ordinary file, not a text. It still belongs to its photo.
  const long = batch('a', 1, { kind: undefined });
  assert.equal(fits(long, MAX_ITEMS - 1), '');
  assert.equal(fits(long, MAX_ITEMS - 2), 'a0,a-caption');
});

test('what was sent together is shown together, in whatever order it arrives', () => {
  const entry = (id, at, batch, n, peer = 'p') => ({ id, at, peer, item: { ...(batch && { batch, n }) } });
  const entries = [
    entry('c', 5, 'x', 2),
    entry('a', 9, 'x', 0),
    entry('alone', 7),
    entry('b', 1, 'x', 1),
    entry('q', 8, 'x', 0, 'q'),
  ];
  assert.deepEqual(
    inArrivalOrder(entries).map((e) => e.id),
    ['a', 'b', 'c', 'q', 'alone'],
  );
  const offered = offersFor([item('a', { batch: 'x', n: 3 })], 'peer', { now });
  assert.deepEqual([readOffers(offered)[0].batch, readOffers(offered)[0].n], ['x', 3]);
  for (const bad of [
    { batch: 'x'.repeat(65), n: 1 },
    { batch: 5, n: 1 },
    { batch: 'x', n: '1' },
    { batch: 'x', n: -2 },
    { batch: 'x', n: 0.5 },
    { batch: 'x' },
    { batch: '', n: 1 },
  ])
    assert.ok(!('batch' in readOffers([{ id: 'a', size: 1, ...bad }])[0]), JSON.stringify(bad));
});
