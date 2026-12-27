import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_DEVICES, MAX_FILE_NAME, MAX_ITEMS } from '../../public/constants.js';
import { offersFor, splitOffers } from '../../public/queue.js';
import { MESSAGE_LIMIT } from '../../src/constants.js';
import { take } from '../../src/limits.js';

test('a device can send a burst, and then as much as time allows', () => {
  const buckets = new Map();
  const limit = { burst: 3, perSecond: 2 };
  const tries = (key, n, now) => Array.from({ length: n }, () => take(buckets, key, limit, now)).filter(Boolean).length;
  assert.equal(tries('a', 5, 0), 3);
  assert.equal(tries('b', 5, 0), 3, 'devices are counted apart');
  assert.equal(tries('a', 5, 400), 0);
  assert.equal(tries('a', 5, 1000), 2);
  assert.equal(tries('a', 5, 1e9), 3, 'never more than the burst');
  assert.equal(tries('a', 5, 0), 0, 'a clock that goes back gives nothing');
  for (let i = 0; i < 1000; i++) take(buckets, `device-${i}`, limit, 0);
  assert.ok(buckets.size <= 100);
});

test('the most that normal use sends at once stays well under the limit', () => {
  const at = Date.now();
  const outbox = Array.from({ length: MAX_ITEMS }, (_, i) => ({
    id: crypto.randomUUID(),
    name: '"'.repeat(MAX_FILE_NAME),
    size: i,
    type: '',
    at,
    got: [],
  }));
  const list = splitOffers(offersFor(outbox, 'x')).length * (MAX_DEVICES - 1);
  const transfers = 5 * 20;
  assert.ok((list + transfers) * 2 < MESSAGE_LIMIT.burst, `${list} + ${transfers} messages`);
});
