import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_ITEMS, OFFER_LIFETIME } from '../../public/constants.js';
import {
  findOffer,
  inShareOrder,
  isFresh,
  offersFor,
  readOffers,
  sharesToConfirm,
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
