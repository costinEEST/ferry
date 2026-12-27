import { DurableObject } from 'cloudflare:workers';
import { CLOSE, MAX_DEVICES, MAX_MESSAGE } from '../public/constants.js';
import { cleanDeviceName } from '../public/utils.js';
import {
  MAX_SEALED_PUSH,
  MESSAGE_LIMIT,
  NOTIFY_LIMIT,
  NUDGE_EVERY,
  RECONNECT,
  STALE_AFTER,
  TOO_FAST,
} from './constants.js';
import { take } from './limits.js';
import { isPushEndpoint, sendPush } from './push.js';

/**
 * One Hub per GitHub account. It introduces devices to each other and relays sealed messages.
 * It never sees file contents, file names or network addresses: those are encrypted with a
 * key that only the paired devices hold. It does see device names and who is online.
 */
export class Hub extends DurableObject {
  // In memory only: they start afresh after the object has slept, and it sleeps only when nothing happens.
  messages = new Map();
  notifications = new Map();
  nudged = new Map(); // device -> when we last made it reconnect

  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, seen INTEGER NOT NULL, push TEXT);
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    `);
    // Answers keep-alives without waking the object, which keeps usage well inside the free plan.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  async fetch(request) {
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ origin: new URL(request.url).origin, at: Date.now() });
    send(server, { type: 'state', keyId: this.keyId() });
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== 'string' || raw.length > MAX_MESSAGE) return ws.close(1009, 'Message too large');
    let m;
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    const me = ws.deserializeAttachment();
    if (me.closed) return;
    // By device and not by connection, so that connecting again doesn't start a new count.
    const sender = me.id ?? (m?.type === 'hello' && typeof m.id === 'string' ? m.id.slice(0, 64) : 'not paired');
    if (!take(this.messages, sender, MESSAGE_LIMIT)) {
      ws.serializeAttachment({ ...me, id: null, closed: true });
      ws.close(TOO_FAST, 'Too many messages');
      if (me.id) this.roster();
      return;
    }

    if (m?.type === 'hello') return this.hello(ws, me, m);
    if (m?.type === 'reset') return this.reset(ws);
    if (!me.id) return; // everything below needs a paired device

    switch (m?.type) {
      case 'signal':
        if (typeof m.sealed !== 'string') return;
        for (const peer of this.sockets(m.to)) send(peer, { type: 'signal', from: me.id, sealed: m.sealed });
        return;
      case 'notify':
        if (!Array.isArray(m.messages) || !take(this.notifications, me.id, NOTIFY_LIMIT)) return;
        await Promise.all(m.messages.slice(0, MAX_DEVICES).map(({ to, sealed } = {}) => this.push(me, to, sealed)));
        return;
      case 'push': {
        const sub = m.subscription;
        const ok =
          isPushEndpoint(sub?.endpoint) && typeof sub.keys?.p256dh === 'string' && typeof sub.keys?.auth === 'string';
        const value = ok
          ? JSON.stringify({ endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } })
          : null;
        this.sql.exec('UPDATE devices SET push = ? WHERE id = ?', value, me.id);
        return this.roster();
      }
      case 'nudge':
        return this.nudge(me, m.id);
      case 'rename':
        this.sql.exec('UPDATE devices SET name = ? WHERE id = ?', cleanDeviceName(m.name), me.id);
        return this.roster();
      case 'forget':
        if (m.id === me.id) return;
        this.sql.exec('DELETE FROM devices WHERE id = ?', String(m.id));
        for (const peer of this.sockets(m.id)) peer.close(CLOSE.removed, 'Removed');
        return this.roster();
    }
  }

  /** A page from before an update can't be asked for its files when our list is too long for it. But it offers
      them by itself each time it connects, so make it connect again. Transfers don't pass through here, and go on. */
  nudge(me, id) {
    if (typeof id !== 'string' || Date.now() - (this.nudged.get(id) ?? 0) < NUDGE_EVERY) return;
    for (const ws of this.sockets(id)) {
      const it = ws.deserializeAttachment();
      if (it.protocol >= me.protocol) continue;
      this.nudged.set(id, Date.now());
      ws.serializeAttachment({ ...it, id: null });
      ws.close(RECONNECT, 'Connect again');
      this.roster();
    }
  }

  webSocketClose(ws, code) {
    this.left(ws, code);
  }
  webSocketError(ws) {
    this.left(ws, 1011);
  }

  left(ws, code) {
    const me = ws.deserializeAttachment();
    ws.serializeAttachment({ ...me, id: null });
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code);
    } catch {
      /* already closed */
    }
    if (me?.id) this.roster();
  }

  hello(ws, me, m) {
    if (!/^[\w-]{8,64}$/.test(m.id) || !/^[0-9a-f]{16}$/.test(m.keyId)) return;
    const keyId = this.keyId();
    if (!keyId) this.sql.exec("INSERT INTO meta VALUES ('keyId', ?)", m.keyId);
    else if (keyId !== m.keyId) return send(ws, { type: 'state', keyId });

    const known = this.sql.exec('SELECT 1 FROM devices WHERE id = ?', m.id).toArray().length > 0;
    if (!known && this.sql.exec('SELECT COUNT(*) AS n FROM devices').one().n >= MAX_DEVICES)
      return ws.close(CLOSE.tooManyDevices, 'Too many devices');

    // One live page per device, otherwise two tabs would both answer the same request.
    for (const old of this.sockets(m.id))
      if (old !== ws) {
        old.serializeAttachment({ ...old.deserializeAttachment(), id: null });
        old.close(CLOSE.otherTab, 'Opened in another tab');
      }
    // The name is only taken from the device the first time, so a rename survives.
    this.sql.exec(
      'INSERT INTO devices (id, name, kind, seen) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET seen = excluded.seen',
      m.id,
      cleanDeviceName(m.name),
      m.kind === 'mobile' ? 'mobile' : 'desktop',
      Date.now(),
    );
    // Pages from before this was sent are version 1.
    ws.serializeAttachment({ ...me, id: m.id, protocol: Number.isInteger(m.protocol) ? m.protocol : 1 });
    this.roster();
  }

  reset(ws) {
    this.sql.exec('DELETE FROM devices; DELETE FROM meta;');
    for (const peer of this.ctx.getWebSockets()) {
      peer.serializeAttachment({ ...peer.deserializeAttachment(), id: null });
      if (peer !== ws) peer.close(CLOSE.pairingReset, 'Pairing was reset');
    }
    send(ws, { type: 'state', keyId: null });
  }

  async push(me, to, sealed) {
    if (typeof sealed !== 'string' || sealed.length > MAX_SEALED_PUSH) return;
    const row = this.sql.exec('SELECT push FROM devices WHERE id = ?', String(to)).toArray()[0];
    if (!row?.push) return;
    const gone = await sendPush(this.env, me.origin, JSON.parse(row.push), { from: me.id, sealed });
    if (gone) {
      this.sql.exec('UPDATE devices SET push = NULL WHERE id = ? AND push = ?', String(to), row.push);
      this.roster();
    }
  }

  keyId() {
    return this.sql.exec("SELECT v FROM meta WHERE k = 'keyId'").toArray()[0]?.v ?? null;
  }

  /** Live sockets for a device. A phone that lost signal stops answering, so old sockets don't count. */
  sockets(id) {
    return this.ctx.getWebSockets().filter((ws) => {
      const a = ws.deserializeAttachment();
      if (!a?.id || a.id !== id) return false;
      const last = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? a.at;
      return Date.now() - last < STALE_AFTER;
    });
  }

  roster() {
    const devices = this.sql
      .exec('SELECT id, name, kind, push IS NOT NULL AS push FROM devices ORDER BY name')
      .toArray()
      .map((d) => {
        const [live] = this.sockets(d.id);
        return { ...d, push: !!d.push, online: !!live, protocol: live?.deserializeAttachment().protocol ?? 1 };
      });
    for (const ws of this.ctx.getWebSockets())
      if (ws.deserializeAttachment()?.id) send(ws, { type: 'devices', devices });
  }
}

function send(ws, message) {
  try {
    ws.send(JSON.stringify(message));
  } catch {
    /* socket is closing */
  }
}
