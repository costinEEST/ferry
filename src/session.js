// Stateless sessions: a signed cookie. Changing SESSION_SECRET signs every device out.
import { fromBase64Url, fromBytes, toBase64Url, toBytes } from '../public/utils.js';

const key = (secret) =>
  crypto.subtle.importKey('raw', toBytes(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);

export const randomToken = () => toBase64Url(crypto.getRandomValues(new Uint8Array(24)));

export async function signSession(secret, user, seconds) {
  const body = toBase64Url(toBytes(JSON.stringify({ ...user, exp: Math.floor(Date.now() / 1000) + seconds })));
  return `${body}.${toBase64Url(await crypto.subtle.sign('HMAC', await key(secret), toBytes(body)))}`;
}

export async function verifySession(secret, token) {
  try {
    const [body, signature] = token.split('.');
    if (!(await crypto.subtle.verify('HMAC', await key(secret), fromBase64Url(signature), toBytes(body)))) return null;
    const user = JSON.parse(fromBytes(fromBase64Url(body)));
    return user.exp > Date.now() / 1000 ? user : null;
  } catch {
    return null;
  }
}

export function readCookies(request) {
  return Object.fromEntries(
    (request.headers.get('Cookie') || '')
      .split(/;\s*/)
      .filter(Boolean)
      .map((part) => {
        const i = part.indexOf('=');
        return [part.slice(0, i), part.slice(i + 1)];
      }),
  );
}

// Lax, because the browser must send the state cookie when GitHub redirects back to us.
export const cookie = (name, value, maxAge) =>
  `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
