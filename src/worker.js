import { CLOSE } from '../public/constants.js';
import { SESSION_PREFIX, SESSION_SECONDS, STATE_COOKIE, STATE_SECONDS } from './constants.js';
import { Hub } from './hub.js';
import { clearSessions, cookie, currentSession, randomToken, readCookies, signSession } from './session.js';

export { Hub };

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const route = `${request.method} ${url.pathname}`;

    // Anything that changes state, and the WebSocket, must come from our own page.
    const origin = request.headers.get('Origin');
    if (origin && origin !== url.origin && url.pathname !== '/auth/callback') {
      return new Response('Cross-origin request refused', { status: 403 });
    }

    switch (route) {
      case 'GET /auth/login':
        return login(url, env);
      case 'GET /auth/callback':
        return callback(request, url, env);
      case 'POST /auth/logout': {
        // A page asks to sign out its own account. By now, someone else may have signed in.
        const user = await currentUser(request, env);
        if (user && url.searchParams.get('account') !== String(user.id)) return json({ error: 'other-account' }, 409);
        return new Response(null, { status: 204, headers: clearSessions(readCookies(request)) });
      }
      case 'GET /api/me': {
        const user = await currentUser(request, env);
        if (!user) return json({ error: 'signed-out' }, 401);
        return json({ id: user.id, login: user.login, vapidPublicKey: env.VAPID_PUBLIC_KEY || null });
      }
      case 'GET /api/ws': {
        const user = await currentUser(request, env);
        const upgrade = origin && request.headers.get('Upgrade') === 'websocket';
        if (!upgrade)
          return user
            ? new Response('Expected a WebSocket', { status: 426 })
            : new Response('Signed out', { status: 401 });
        // The page says which account it loaded. If the sign-in has changed since, it must not reach the
        // new account's devices with the old account's files.
        if (!user || url.searchParams.get('account') !== String(user.id))
          return refuseSocket(CLOSE.accountChanged, 'Signed in as someone else');
        return env.HUB.get(env.HUB.idFromName(`github:${user.id}`)).fetch(request);
      }
      case 'POST /share':
        // Normally the service worker handles this and the file never leaves the device.
        // We only get here if the service worker is missing, and we never read the body.
        return Response.redirect(`${url.origin}/?share=failed`, 303);
    }
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/auth/')) return json({ error: 'not-found' }, 404);
    return env.ASSETS.fetch(request);
  },
};

function login(url, env) {
  if (!env.GITHUB_CLIENT_ID || !env.SESSION_SECRET) return Response.redirect(`${url.origin}/?error=setup`, 302);
  const state = randomToken();
  const to = new URL('https://github.com/login/oauth/authorize');
  to.searchParams.set('client_id', env.GITHUB_CLIENT_ID);
  to.searchParams.set('redirect_uri', `${url.origin}/auth/callback`);
  to.searchParams.set('state', state);
  return new Response(null, {
    status: 302,
    headers: { Location: to.href, 'Set-Cookie': cookie(STATE_COOKIE, state, STATE_SECONDS) },
  });
}

async function callback(request, url, env) {
  const fail = (why) =>
    new Response(null, {
      status: 302,
      headers: { Location: `/?error=${why}`, 'Set-Cookie': cookie(STATE_COOKIE, '', 0) },
    });
  const cookies = readCookies(request);
  const state = cookies[STATE_COOKIE];
  const code = url.searchParams.get('code');
  if (!code || !state || state !== url.searchParams.get('state')) return fail('login');

  const tokenResponse = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
      redirect_uri: `${url.origin}/auth/callback`,
    }),
  });
  const { access_token: token } = await tokenResponse.json().catch(() => ({}));
  if (!token) return fail('login');

  // No scopes were requested, so this token can only read the public profile. It is not stored.
  const userResponse = await fetch('https://api.github.com/user', {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'ferry' },
  });
  if (!userResponse.ok) return fail('login');
  const user = await userResponse.json();
  if (!isAllowed(user.id, env)) return fail('not-allowed');

  const session = await signSession(env.SESSION_SECRET, { id: user.id, login: user.login }, SESSION_SECONDS);
  const headers = new Headers([['Location', '/'], ...clearSessions(cookies)]);
  headers.append('Set-Cookie', cookie(SESSION_PREFIX + randomToken(), session, SESSION_SECONDS));
  headers.append('Set-Cookie', cookie(STATE_COOKIE, '', 0));
  return new Response(null, { status: 302, headers });
}

async function currentUser(request, env) {
  if (!env.SESSION_SECRET) return null;
  const user = await currentSession(env.SESSION_SECRET, readCookies(request));
  return user && isAllowed(user.id, env) ? user : null;
}

/** By ID and never by name: a username can be given up and taken by someone else. */
function isAllowed(id, env) {
  const allowed = (env.ALLOWED_GITHUB_IDS || '').split(',').map((s) => s.trim());
  return Number.isSafeInteger(id) && allowed.includes(String(id));
}

/** Browsers hide the status of a refused WebSocket, so accept it and say why. */
function refuseSocket(code, reason) {
  const { 0: client, 1: server } = new WebSocketPair();
  server.accept();
  server.close(code, reason);
  return new Response(null, { status: 101, webSocket: client });
}

const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
