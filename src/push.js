// Web Push with WebCrypto only: RFC 8291 (encryption), RFC 8188 (aes128gcm) and RFC 8292 (VAPID).

import { fromBase64Url, joinBytes, toBase64Url, toBytes } from '../public/utils.js';
import { PUSH_HOSTS, PUSH_TTL_SECONDS, VAPID_SECONDS } from './constants.js';

export function isPushEndpoint(endpoint) {
  try {
    const url = new URL(endpoint);
    return url.protocol === 'https:' && !url.port && PUSH_HOSTS.some((h) => h.test(url.hostname));
  } catch {
    return false;
  }
}

/** Returns true when the subscription no longer exists and should be deleted. */
export async function sendPush(env, origin, subscription, payload) {
  if (!env.VAPID_PRIVATE_KEY || !env.VAPID_PUBLIC_KEY) return false;
  try {
    const response = await fetch(subscription.endpoint, {
      method: 'POST',
      // Only the checked address may be called. A redirect counts as a refusal and is not followed.
      redirect: 'manual',
      headers: {
        Authorization: await vapid(env, subscription.endpoint, env.VAPID_CONTACT || origin),
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: String(PUSH_TTL_SECONDS),
        Urgency: 'high',
      },
      body: await encrypt(subscription.keys, JSON.stringify(payload)),
    });
    if (!response.ok) console.warn('Push refused', response.status, (await response.text()).slice(0, 200));
    return response.status === 404 || response.status === 410;
  } catch (error) {
    console.warn('Push failed', error?.message);
    return false;
  }
}

const EC = { namedCurve: 'P-256' };

async function hkdf(secret, salt, info, bytes) {
  const key = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits']);
  return crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, bytes * 8);
}

async function encrypt({ p256dh, auth }, message) {
  const theirs = fromBase64Url(p256dh);
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', ...EC }, true, ['deriveBits']);
  const ours = await crypto.subtle.exportKey('raw', pair.publicKey);
  const shared = await crypto.subtle.deriveBits(
    { name: 'ECDH', public: await crypto.subtle.importKey('raw', theirs, { name: 'ECDH', ...EC }, false, []) },
    pair.privateKey,
    256,
  );
  const secret = await hkdf(shared, fromBase64Url(auth), joinBytes(toBytes('WebPush: info\0'), theirs, ours), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey(
    'raw',
    await hkdf(secret, salt, toBytes('Content-Encoding: aes128gcm\0'), 16),
    'AES-GCM',
    false,
    ['encrypt'],
  );
  const iv = await hkdf(secret, salt, toBytes('Content-Encoding: nonce\0'), 12);
  // A trailing 2 marks the last (only) record. Header: salt, record size 4096, key length 65, our key.
  const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, joinBytes(toBytes(message), [2]));
  return joinBytes(salt, [0, 0, 16, 0, 65], ours, sealed);
}

/** Proves to the push service that this server is the one the browser subscribed to. */
async function vapid(env, endpoint, contact) {
  const raw = fromBase64Url(env.VAPID_PUBLIC_KEY);
  const jwk = {
    kty: 'EC',
    crv: 'P-256',
    x: toBase64Url(raw.slice(1, 33)),
    y: toBase64Url(raw.slice(33, 65)),
    d: env.VAPID_PRIVATE_KEY,
  };
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', ...EC }, false, ['sign']);
  const part = (data) => toBase64Url(toBytes(JSON.stringify(data)));
  const unsigned = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + VAPID_SECONDS, sub: contact })}`;
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, toBytes(unsigned));
  return `vapid t=${unsigned}.${toBase64Url(signature)}, k=${env.VAPID_PUBLIC_KEY}`;
}
