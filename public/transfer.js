/* Direct device-to-device transfer over a WebRTC data channel.
   The receiver starts it, says how much it already has, and confirms what it has written to disk.
   The sender never gets more than WINDOW bytes ahead, so neither side fills its memory. */

import { readStats, sightings } from './connection.js';
import {
  CHUNK,
  CONNECT_TIMEOUT,
  LINGER,
  LOOK_EVERY,
  READ,
  STALL_TIMEOUT,
  STUN_SERVERS,
  TEST_PINGS,
  TEST_TIMEOUT,
  WINDOW,
} from './constants.js';

/** `code` decides what happens next. `stage` says how far it came, and `seen` what the devices offered each other. */
export class TransferError extends Error {
  constructor(code, { stage = code, seen } = {}) {
    super(code);
    Object.assign(this, { code, stage, seen });
  }
}

/** What both sides share: a peer connection whose set-up messages travel sealed through the hub. */
class Link {
  #waiting = [];
  #ready = false;
  #timer;
  #look;
  #sightings = sightings();
  #wasOffline = false;
  #done = new AbortController();
  /** `onLook` gets what the browser says about the connection, about once a second. */
  constructor(hub, peer, sid, onLook) {
    this.onLook = onLook;
    this.hub = hub;
    // It can be back before anyone notices, but what was sent in between is gone.
    const notice = () => {
      if (!this.isAnswered) this.#wasOffline = true;
    };
    if (!hub.online) notice();
    hub.addEventListener('devices', () => hub.online || notice(), { signal: this.#done.signal });
    hub.addEventListener('ready', notice, { signal: this.#done.signal }); // it only comes after being offline
    this.peer = peer;
    this.sid = sid;
    this.pc = new RTCPeerConnection({ iceServers: [{ urls: STUN_SERVERS }] });
    this.failed = new Promise((_, reject) => {
      this.fail = (code, stage = this.#stageOf(code)) => {
        reject(new TransferError(code, { stage, seen: this.seen }));
        this.close();
      };
    });
    this.failed.catch(() => {});
    this.pc.onicecandidate = ({ candidate }) => {
      if (!candidate) return;
      this.#sightings.add('here', candidate.candidate);
      this.send({ t: 'ice', candidate: candidate.toJSON() });
    };
    this.pc.onconnectionstatechange = () => {
      if (this.pc.connectionState === 'failed') this.fail(this.opened ? 'lost' : 'blocked');
    };
    this.onIce = ({ detail: m }) => {
      if (m.from !== peer || m.sid !== sid) return;
      this.#sightings.add('there', m.candidate?.candidate);
      if (this.#ready) this.pc.addIceCandidate(m.candidate).catch(() => {});
      else this.#waiting.push(m.candidate);
    };
    hub.addEventListener('peer:ice', this.onIce);
    this.expect(CONNECT_TIMEOUT, 'blocked');
  }
  get seen() {
    return this.#sightings.seen;
  }
  /** 'blocked' only means that no channel opened. Say what was missing. */
  #stageOf(code) {
    if (code !== 'blocked' || this.isAnswered) return code;
    if (this.#wasOffline) return 'server';
    return this.isAsked ? 'blocked' : 'silent';
  }
  /** Tell the other device something about this connection, unless it closes before the message has left. */
  send(message) {
    return this.hub.signal(this.peer, { ...message, sid: this.sid }, this.#done.signal);
  }
  /** The answer to our question. From here on the server is not needed any more. */
  async remote(sdp) {
    this.isAnswered = true;
    await this.#take(sdp);
  }
  /** Answer a question. We can't know whether the answer arrived, only whether we were offline meanwhile. */
  answer(sdp) {
    this.isAsked = true;
    const steps = async () => {
      await this.#take(sdp);
      await this.pc.setLocalDescription();
      await this.send({ t: 'answer', sdp: this.pc.localDescription.toJSON() });
    };
    return Promise.race([steps(), this.failed]);
  }
  async #take(sdp) {
    this.#sightings.addAll('there', sdp?.sdp);
    await this.pc.setRemoteDescription(sdp);
    this.#ready = true;
    for (const c of this.#waiting) this.pc.addIceCandidate(c).catch(() => {});
  }
  /** Fail unless this is called again in time. */
  expect(ms, code) {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.fail(code, this.opened ? 'stalled' : undefined), ms);
  }
  use(channel) {
    this.channel = channel;
    channel.binaryType = 'arraybuffer';
    channel.onclose = () => this.fail(this.opened ? 'lost' : 'blocked');
    return new Promise((resolve) => {
      const open = () => {
        this.opened = true;
        this.expect(STALL_TIMEOUT, 'lost');
        if (this.onLook) {
          this.look();
          this.#look = setInterval(() => this.look(), LOOK_EVERY);
        }
        resolve(channel);
      };
      if (channel.readyState === 'open') open();
      else channel.onopen = open;
    });
  }
  async look() {
    const facts = readStats(await this.pc.getStats().catch(() => null));
    if (this.onLook) this.onLook(facts, this.seen);
    return facts;
  }
  /** It is done, although the connection stays for the last message. */
  stopLooking() {
    clearInterval(this.#look);
    this.onLook = null;
  }
  close() {
    this.stopLooking();
    this.#done.abort();
    clearTimeout(this.#timer);
    this.hub.removeEventListener('peer:ice', this.onIce);
    if (this.channel) this.channel.onclose = null;
    this.pc.close();
  }
}

/** Fetch one file into private storage. Resolves when every byte is on disk. */
export async function receive({ hub, peer, item, folder, storeAs, signal, onProgress, onLook }) {
  const sid = crypto.randomUUID();
  const disk = new Worker('/disk.js', { type: 'module' });
  let link,
    onDisk = () => {};
  const diskFailed = new Promise((_, reject) => {
    disk.onmessage = ({ data }) =>
      data.error ? reject(new TransferError(data.error === 'QuotaExceededError' ? 'full' : 'disk')) : onDisk(data);
    disk.onerror = () => reject(new TransferError('disk'));
  });
  const done = new AbortController();
  const cancelled = new Promise((_, reject) => {
    const cancel = () => {
      link?.fail('cancelled'); // at once, or a request that is still waiting to leave could go out
      reject(new TransferError('cancelled'));
    };
    signal.addEventListener('abort', cancel, { signal: done.signal });
  });
  const guard = (promise) => Promise.race([promise, diskFailed, cancelled, ...(link ? [link.failed] : [])]);
  for (const p of [diskFailed, cancelled]) p.catch(() => {});

  try {
    if (signal.aborted) throw new TransferError('cancelled');
    const have = await guard(
      new Promise((resolve) => {
        onDisk = (d) => resolve(d.opened);
        disk.postMessage({ open: storeAs, folder, size: item.size });
      }),
    );
    onProgress(have);

    if (have < item.size || item.size === 0) {
      link = new Link(hub, peer, sid, onLook);
      const opened = link.use(link.pc.createDataChannel('file'));
      hub.addEventListener(
        'peer:answer',
        ({ detail: m }) => {
          if (m.from === peer && m.sid === sid) link.remote(m.sdp).catch(() => link.fail('blocked'));
        },
        { signal: done.signal },
      );
      hub.addEventListener(
        'peer:no',
        ({ detail: m }) => {
          if (m.from === peer && m.sid === sid) link.fail(m.reason);
        },
        { signal: done.signal },
      );
      const ask = async () => {
        await link.pc.setLocalDescription();
        await link.send({ t: 'want', item: item.id, sdp: link.pc.localDescription.toJSON() });
      };
      await guard(ask());
      const channel = await guard(opened);
      let received = have,
        confirmed = have;
      await guard(
        new Promise((resolve) => {
          onDisk = ({ written }) => {
            if (written === undefined) return;
            onProgress(written);
            if (written - confirmed >= WINDOW / 16 || written === item.size) {
              confirmed = written;
              channel.send(JSON.stringify({ have: written }));
            }
            if (written === item.size) resolve();
          };
          channel.onmessage = ({ data }) => {
            link.expect(STALL_TIMEOUT, 'lost');
            if (typeof data === 'string') {
              const m = JSON.parse(data);
              if (m.error) link.fail(m.error);
              if (m.end && item.size === 0) resolve();
              return;
            }
            received += data.byteLength;
            if (received > item.size) return link.fail('changed');
            disk.postMessage({ chunk: data }, [data]);
          };
          channel.send(JSON.stringify({ have }));
        }),
      );
    }
    await guard(
      new Promise((resolve) => {
        onDisk = (d) => {
          if ('closed' in d) resolve();
        };
        disk.postMessage({ close: true });
      }),
    );
    // Give the last confirmation time to reach the sender before the connection closes.
    if (link) {
      const l = link;
      link = null;
      l.stopLooking();
      setTimeout(() => l.close(), LINGER);
    }
  } catch (error) {
    link?.close(); // before waiting for the disk
    // Keep what we have, so the next attempt continues from there.
    await Promise.race([
      new Promise((resolve) => {
        onDisk = (d) => {
          if ('closed' in d) resolve();
        };
        disk.postMessage({ close: true });
      }),
      new Promise((r) => setTimeout(r, 1000)),
      diskFailed.catch(() => {}),
    ]);
    throw error instanceof TransferError ? error : new TransferError('lost');
  } finally {
    done.abort();
    disk.terminate();
  }
}

/** Answer another device's request for one of our files. If reading it fails, `reopen` may give it once more, or
    nothing. Without that the file was changed, and what the other device has of it is useless. */
export async function give({ hub, request, file, reopen, signal, onProgress, onLook }) {
  const { from: peer, sid } = request;
  const { size } = file; // `file` can become nothing while confirmations still arrive
  const link = new Link(hub, peer, sid, onLook);
  signal.addEventListener('abort', () => link.fail('cancelled'), { once: true });
  try {
    if (signal.aborted) throw new TransferError('cancelled');
    const opened = new Promise((resolve) => {
      link.pc.ondatachannel = ({ channel }) => resolve(link.use(channel));
    });
    await link.answer(request.sdp);
    const channel = await Promise.race([opened, link.failed]);

    let confirmed = -1,
      wake = () => {};
    channel.onmessage = ({ data }) => {
      link.expect(STALL_TIMEOUT, 'lost');
      const { have } = JSON.parse(data);
      if (Number.isSafeInteger(have) && have >= 0 && have <= size) {
        confirmed = have;
        onProgress(have);
        wake();
      }
    };
    const until = async (test) => {
      while (!test())
        await Promise.race([
          new Promise((r) => {
            wake = r;
          }),
          link.failed,
        ]);
    };

    await until(() => confirmed >= 0);
    let sent = confirmed;
    while (sent < size) {
      let block;
      for (let tries = 1; !block; tries++) {
        try {
          block = await file.slice(sent, sent + READ).arrayBuffer();
        } catch {
          file = await reopen?.(tries);
          if (file) continue;
          const error = reopen ? 'unread' : 'changed';
          channel.send(JSON.stringify({ error }));
          await new Promise((r) => setTimeout(r, 300));
          throw new TransferError(error);
        }
      }
      for (let i = 0; i < block.byteLength; i += CHUNK) {
        await until(() => sent - confirmed < WINDOW);
        if (channel.readyState !== 'open') throw new TransferError('lost');
        const part = new Uint8Array(block, i, Math.min(CHUNK, block.byteLength - i));
        channel.send(part);
        sent += part.length;
      }
    }
    if (size === 0) channel.send(JSON.stringify({ end: true }));
    await until(() => confirmed === size);
    link.stopLooking();
    setTimeout(() => link.close(), LINGER);
  } catch (error) {
    link.close();
    throw error instanceof TransferError ? error : new TransferError('lost');
  }
}

/* ---------- testing a connection ----------
   The same way to connect as for a file, but with a few small messages and nothing else: no file, no list, no storage. */

/** Ask another device for a test. Gives { way, transport, delay, seen }, or fails like a transfer does. */
export async function testConnection({ hub, peer, signal }) {
  const sid = crypto.randomUUID();
  const link = new Link(hub, peer, sid);
  const done = new AbortController();
  const limit = setTimeout(() => link.fail('lost', 'stalled'), TEST_TIMEOUT);
  const listen = (target, name, action) => target.addEventListener(name, action, { signal: done.signal });
  listen(signal, 'abort', () => link.fail('cancelled'));
  listen(hub, 'peer:answer', ({ detail: m }) => {
    if (m.from === peer && m.sid === sid) link.remote(m.sdp).catch(() => link.fail('blocked'));
  });
  listen(hub, 'peer:no', ({ detail: m }) => {
    if (m.from === peer && m.sid === sid) link.fail('busy');
  });
  // Not worth waiting for a device that has just gone.
  listen(hub, 'devices', () => {
    if (hub.online && !link.opened && !hub.device(peer)?.online) link.fail('lost', 'closed');
  });
  const guard = (promise) => Promise.race([promise, link.failed]);
  const run = async () => {
    const opened = link.use(link.pc.createDataChannel('test'));
    await link.pc.setLocalDescription();
    await link.send({ t: 'test', sdp: link.pc.localDescription.toJSON() });
    const channel = await opened;
    const delays = [];
    for (let n = 0; n < TEST_PINGS; n++) {
      const sentAt = performance.now();
      const answer = new Promise((resolve) => {
        channel.onmessage = ({ data }) => data === `pong ${n}` && resolve();
      });
      channel.send(`ping ${n}`);
      await answer;
      delays.push(performance.now() - sentAt);
    }
    const facts = await link.look();
    return { ...facts, delay: delays.sort((a, b) => a - b)[Math.floor(TEST_PINGS / 2)], seen: link.seen };
  };
  try {
    if (signal.aborted) throw new TransferError('cancelled');
    return await guard(run());
  } catch (error) {
    throw error instanceof TransferError ? error : new TransferError('lost', { seen: link.seen });
  } finally {
    clearTimeout(limit);
    done.abort();
    link.close();
  }
}

/** Answer a test: send back what comes, a few times, and close. */
export async function answerTest({ hub, request, signal }) {
  const { from: peer, sid } = request;
  const link = new Link(hub, peer, sid);
  const limit = setTimeout(() => link.fail('lost', 'stalled'), TEST_TIMEOUT);
  const stop = () => link.fail('cancelled');
  signal.addEventListener('abort', stop, { once: true });
  try {
    if (signal.aborted) throw new TransferError('cancelled');
    const answered = new Promise((resolve) => {
      link.pc.ondatachannel = async ({ channel }) => {
        link.pc.ondatachannel = null; // one is enough
        let left = TEST_PINGS;
        channel.onmessage = async ({ data }) => {
          const n = /^ping (\d)$/.exec(data)?.[1];
          if (n === undefined || !left) return;
          left--;
          const facts = left ? null : await link.look();
          if (channel.readyState !== 'open') return;
          channel.send(`pong ${n}`);
          if (!left) resolve({ ...facts, seen: link.seen });
        };
        link.use(channel);
      };
    });
    await link.answer(request.sdp);
    const facts = await Promise.race([answered, link.failed]);
    setTimeout(() => link.close(), LINGER); // the last answer is still on its way
    return facts;
  } catch (error) {
    link.close();
    throw error instanceof TransferError ? error : new TransferError('lost', { seen: link.seen });
  } finally {
    clearTimeout(limit);
    signal.removeEventListener('abort', stop);
  }
}
