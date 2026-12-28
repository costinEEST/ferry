/* Direct device-to-device transfer over a WebRTC data channel.
   The receiver starts it, says how much it already has, and confirms what it has written to disk.
   The sender never gets more than WINDOW bytes ahead, so neither side fills its memory. */

import { CHUNK, CONNECT_TIMEOUT, LINGER, READ, STALL_TIMEOUT, STUN_SERVERS, WINDOW } from './constants.js';

export class TransferError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

/** What both sides share: a peer connection whose set-up messages travel sealed through the hub. */
class Link {
  #waiting = [];
  #ready = false;
  #timer;
  constructor(hub, peer, sid) {
    this.hub = hub;
    this.peer = peer;
    this.sid = sid;
    this.pc = new RTCPeerConnection({ iceServers: [{ urls: STUN_SERVERS }] });
    this.failed = new Promise((_, reject) => {
      this.fail = (code) => {
        reject(new TransferError(code));
        this.close();
      };
    });
    this.failed.catch(() => {});
    this.pc.onicecandidate = ({ candidate }) => {
      if (candidate) hub.signal(peer, { t: 'ice', sid, candidate: candidate.toJSON() });
    };
    this.pc.onconnectionstatechange = () => {
      if (this.pc.connectionState === 'failed') this.fail(this.opened ? 'lost' : 'blocked');
    };
    this.onIce = ({ detail: m }) => {
      if (m.from !== peer || m.sid !== sid) return;
      if (this.#ready) this.pc.addIceCandidate(m.candidate).catch(() => {});
      else this.#waiting.push(m.candidate);
    };
    hub.addEventListener('peer:ice', this.onIce);
    this.expect(CONNECT_TIMEOUT, 'blocked');
  }
  async remote(sdp) {
    await this.pc.setRemoteDescription(sdp);
    this.#ready = true;
    for (const c of this.#waiting) this.pc.addIceCandidate(c).catch(() => {});
  }
  /** Fail unless this is called again in time. */
  expect(ms, code) {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.fail(code), ms);
  }
  use(channel) {
    this.channel = channel;
    channel.binaryType = 'arraybuffer';
    channel.onclose = () => this.fail(this.opened ? 'lost' : 'blocked');
    return new Promise((resolve) => {
      const open = () => {
        this.opened = true;
        this.expect(STALL_TIMEOUT, 'lost');
        resolve(channel);
      };
      if (channel.readyState === 'open') open();
      else channel.onopen = open;
    });
  }
  close() {
    clearTimeout(this.#timer);
    this.hub.removeEventListener('peer:ice', this.onIce);
    if (this.channel) this.channel.onclose = null;
    this.pc.close();
  }
}

/** Fetch one file into private storage. Resolves when every byte is on disk. */
export async function receive({ hub, peer, item, folder, storeAs, signal, onProgress }) {
  const sid = crypto.randomUUID();
  const disk = new Worker('/disk.js', { type: 'module' });
  let link,
    onDisk = () => {};
  const diskFailed = new Promise((_, reject) => {
    disk.onmessage = ({ data }) =>
      data.error ? reject(new TransferError(data.error === 'QuotaExceededError' ? 'full' : 'disk')) : onDisk(data);
    disk.onerror = () => reject(new TransferError('disk'));
  });
  const cancelled = new Promise((_, reject) =>
    signal.addEventListener('abort', () => reject(new TransferError('cancelled'))),
  );
  const guard = (promise) => Promise.race([promise, diskFailed, cancelled, ...(link ? [link.failed] : [])]);
  for (const p of [diskFailed, cancelled]) p.catch(() => {});

  const reply = new AbortController();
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
      link = new Link(hub, peer, sid);
      const opened = link.use(link.pc.createDataChannel('file'));
      hub.addEventListener(
        'peer:answer',
        ({ detail: m }) => {
          if (m.from === peer && m.sid === sid) link.remote(m.sdp).catch(() => link.fail('blocked'));
        },
        { signal: reply.signal },
      );
      hub.addEventListener(
        'peer:no',
        ({ detail: m }) => {
          if (m.from === peer && m.sid === sid) link.fail(m.reason);
        },
        { signal: reply.signal },
      );
      await link.pc.setLocalDescription();
      await hub.signal(peer, { t: 'want', sid, item: item.id, sdp: link.pc.localDescription.toJSON() });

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
      setTimeout(() => l.close(), LINGER);
    }
  } catch (error) {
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
    reply.abort();
    link?.close();
    disk.terminate();
  }
}

/** Answer another device's request for one of our files. If reading it fails, `reopen` may give it once more, or
    nothing. Without that the file was changed, and what the other device has of it is useless. */
export async function give({ hub, request, file, reopen, signal, onProgress }) {
  const { from: peer, sid } = request;
  const link = new Link(hub, peer, sid);
  signal.addEventListener('abort', () => link.fail('cancelled'), { once: true });
  try {
    const opened = new Promise((resolve) => {
      link.pc.ondatachannel = ({ channel }) => resolve(link.use(channel));
    });
    await link.remote(request.sdp);
    await link.pc.setLocalDescription();
    await hub.signal(peer, { t: 'answer', sid, sdp: link.pc.localDescription.toJSON() });
    const channel = await Promise.race([opened, link.failed]);

    let confirmed = -1,
      wake = () => {};
    channel.onmessage = ({ data }) => {
      link.expect(STALL_TIMEOUT, 'lost');
      const { have } = JSON.parse(data);
      if (Number.isSafeInteger(have) && have >= 0 && have <= file.size) {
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
    while (sent < file.size) {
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
    if (file.size === 0) channel.send(JSON.stringify({ end: true }));
    await until(() => confirmed === file.size);
    setTimeout(() => link.close(), LINGER);
  } catch (error) {
    link.close();
    throw error instanceof TransferError ? error : new TransferError('lost');
  }
}
