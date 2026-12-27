import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isPushEndpoint } from '../../src/push.js';

test('only real push services are called', () => {
  for (const good of [
    'https://fcm.googleapis.com/fcm/send/abc',
    'https://updates.push.services.mozilla.com/wpush/v2/x',
    'https://web.push.apple.com/x',
    'https://wns2-by3p.notify.windows.com/w/?token=x',
  ]) {
    assert.ok(isPushEndpoint(good), good);
  }
  for (const bad of [
    undefined,
    'nonsense',
    'http://fcm.googleapis.com/x',
    'https://fcm.googleapis.com:8443/x',
    'https://fcm.googleapis.com.evil.example/x',
    'https://evilpush.apple.com/x',
    'https://127.0.0.1/x',
  ]) {
    assert.ok(!isPushEndpoint(bad), String(bad));
  }
});
