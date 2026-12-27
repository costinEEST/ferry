// The real Worker and Durable Object, with stand-ins for GitHub and the push service. Nothing leaves this computer.
import { webcrypto } from 'node:crypto';
import { Response } from 'miniflare';
import { unstable_startWorker as startWorker } from 'wrangler';
import WebSocket from 'ws';
import { signSession } from '../../src/session.js';

const SECRET = 'test-session-secret';
export const OWNER = { id: 42, login: 'costinEEST' };
export const FRIEND = { id: 77, login: 'friend' };
/** Tests that need an account of their own take one of these. */
const SPARE = [500, 1000].flatMap((from) => Array.from({ length: 50 }, (_, i) => from + i));

export async function startServer() {
  const { privateKey } = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
  const jwk = await webcrypto.subtle.exportKey('jwk', privateKey);
  const vapidPublic = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(jwk.x, 'base64url'),
    Buffer.from(jwk.y, 'base64url'),
  ]).toString('base64url');

  /** Who GitHub says is signing in, and what reached the push service. Tests change and read these. */
  const outside = { github: OWNER, pushes: [], pushStatus: 201, pushHeaders: {}, strangers: [] };
  const text = (value) => ({ type: 'plain_text', value });
  const worker = await startWorker({
    config: 'wrangler.jsonc',
    envFiles: [],
    bindings: {
      GITHUB_CLIENT_ID: text('test-client'),
      GITHUB_CLIENT_SECRET: text('test-secret'),
      SESSION_SECRET: text(SECRET),
      ALLOWED_GITHUB_IDS: text([OWNER.id, FRIEND.id, ...SPARE].join(', ')),
      VAPID_PUBLIC_KEY: text(vapidPublic),
      VAPID_PRIVATE_KEY: text(jwk.d),
    },
    dev: {
      server: { port: 0 },
      persist: false,
      watch: false,
      logLevel: 'error',
      inspector: false,
      outboundService: async (request) => {
        const { hostname } = new URL(request.url);
        if (hostname === 'github.com') return Response.json({ access_token: 'token' });
        if (hostname === 'api.github.com') return Response.json(outside.github);
        if (hostname === 'fcm.googleapis.com') {
          const body = Buffer.from(await request.arrayBuffer());
          outside.pushes.push({ headers: Object.fromEntries(request.headers), body });
          return new Response(null, { status: outside.pushStatus, headers: outside.pushHeaders });
        }
        outside.strangers.push(hostname);
        return new Response('blocked', { status: 502 });
      },
    },
  });
  const base = (await worker.url).origin.replace('127.0.0.1', 'localhost');
  return { base, outside, vapidPublic, stop: () => worker.dispose() };
}

export const cookieFor = async (user, seconds = 600, secret = SECRET) =>
  `__Host-ferry-session-test${user.id}=${await signSession(secret, user, seconds)}`;

/** A bare device: a WebSocket that keeps every message, so a test can wait for one. */
export async function connect(base, user, { account = user.id, cookie } = {}) {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/api/ws?account=${account}`, {
    headers: { Cookie: cookie ?? (await cookieFor(user)), Origin: base },
  });
  const messages = [];
  const waiting = new Set();
  const check = () => {
    for (const test of waiting) test();
  };
  ws.on('message', (data) => {
    messages.push(data.toString() === 'pong' ? 'pong' : JSON.parse(data));
    check();
  });
  const closed = new Promise((resolve) => ws.on('close', resolve));
  await new Promise((resolve, reject) => {
    ws.on('open', resolve);
    ws.on('error', reject);
  });
  /** Resolves with the first message, not seen before, that passes. */
  const next = (test, ms = 5000) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiting.delete(look);
        reject(new Error(`No such message. Received: ${JSON.stringify(messages)}`));
      }, ms);
      const look = () => {
        const i = messages.findIndex(test);
        if (i < 0) return;
        clearTimeout(timer);
        waiting.delete(look);
        resolve(messages.splice(0, i + 1).at(-1));
      };
      waiting.add(look);
      look();
    });
  return { ws, closed, next, messages, send: (m) => ws.send(typeof m === 'string' ? m : JSON.stringify(m)) };
}
