import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cookie, randomToken, readCookies, signSession, verifySession } from '../../src/session.js';

test('a session opens with its own secret until it expires', async () => {
  const token = await signSession('secret', { id: 1, login: 'me' }, 60);
  const { id, login } = await verifySession('secret', token);
  assert.deepEqual({ id, login }, { id: 1, login: 'me' });
  assert.equal(await verifySession('other', token), null);
  assert.equal(await verifySession('secret', await signSession('secret', { id: 1 }, -1)), null);
});

test('a changed or broken session is refused', async () => {
  const [, signature] = (await signSession('secret', { id: 1 }, 60)).split('.');
  const body = Buffer.from(JSON.stringify({ id: 2, exp: 9e9 })).toString('base64url');
  for (const bad of [`${body}.${signature}`, body, '', undefined])
    assert.equal(await verifySession('secret', bad), null);
});

test('cookies are private to the site and read back', () => {
  assert.match(cookie('a', 'b', 5), /^a=b; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=5$/);
  const request = new Request('https://x.example', { headers: { Cookie: 'a=1; b=x=y' } });
  assert.deepEqual(readCookies(request), { a: '1', b: 'x=y' });
  assert.deepEqual(readCookies(new Request('https://x.example')), {});
  assert.notEqual(randomToken(), randomToken());
});
