// The connection to our server: who is online, and sealed messages between devices.
import { CLOSE, PING_EVERY, PONG_TIMEOUT, RETRY_MAX, RETRY_MIN, WAKE_TIMEOUT } from './constants.js';
import { seal, unseal } from './crypto.js';

const FINAL = new Set(Object.values(CLOSE));

export class HubLink extends EventTarget {
  devices = [];
  online = false;
  #ws;
  #keys;
  #ping;
  #retry;
  #delay = RETRY_MIN;
  #stopped = false;
  #queue = Promise.resolve();
  #out = Promise.resolve();
  #lastPong = 0;

  constructor(accountId, deviceId, describe) {
    super();
    this.accountId = accountId;
    this.id = deviceId;
    this.describe = describe;
    addEventListener('online', () => this.wake());
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) this.wake();
    });
  }

  /** `onState(keyId)` is asked for our keys each time the server tells us which pairing is in use. */
  start(onState) {
    this.onState = onState;
    this.#connect();
  }

  #connect() {
    clearTimeout(this.#retry);
    if (this.#stopped) return;
    const ws = new WebSocket(
      `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/ws?account=${this.accountId}`,
    );
    this.#ws = ws;
    ws.onmessage = ({ data }) => {
      this.#lastPong = Date.now();
      if (data === 'pong' || ws !== this.#ws) return;
      const message = JSON.parse(data);
      // One at a time: decryption is asynchronous and the order of messages matters.
      this.#queue = this.#queue.then(() => this.#handle(message)).catch((e) => console.warn('Message dropped', e));
    };
    ws.onopen = () => {
      this.#lastPong = Date.now();
      clearInterval(this.#ping);
      this.#ping = setInterval(() => {
        if (Date.now() - this.#lastPong > PONG_TIMEOUT) return ws.close();
        if (ws.readyState === 1) ws.send('ping');
      }, PING_EVERY);
    };
    ws.onclose = ({ code }) => {
      if (ws !== this.#ws) return;
      clearInterval(this.#ping);
      this.online = false;
      this.devices = this.devices.map((d) => ({ ...d, online: false }));
      if (FINAL.has(code)) {
        this.#stopped = true;
        return this.#emit('stopped', code);
      }
      this.#emit('devices');
      this.#retry = setTimeout(() => this.#connect(), this.#delay);
      this.#delay = Math.min(this.#delay * 2, RETRY_MAX);
    };
  }

  /** Phones freeze background pages, so check the connection as soon as we are visible again. */
  wake() {
    if (this.#stopped || !this.#ws) return;
    const ws = this.#ws;
    if (ws.readyState > 1) {
      this.#delay = RETRY_MIN;
      return this.#connect();
    }
    if (ws.readyState !== 1) return;
    const asked = Date.now();
    ws.send('ping');
    setTimeout(() => {
      if (ws !== this.#ws || this.#lastPong >= asked) return;
      ws.onclose = ws.onmessage = null;
      ws.close();
      this.online = false;
      this.#connect();
    }, WAKE_TIMEOUT);
  }

  async #handle(m) {
    if (m.type === 'state') {
      this.#keys = await this.onState(m.keyId);
      if (this.#keys) this.send({ type: 'hello', id: this.id, keyId: this.#keys.id, ...this.describe() });
    } else if (m.type === 'devices') {
      const first = !this.online;
      this.online = true;
      this.#delay = RETRY_MIN;
      this.devices = m.devices;
      this.#emit('devices');
      if (first) this.#emit('ready');
    } else if (m.type === 'signal') {
      const data = await unseal(this.#keys.seal, m.from, this.id, m.sealed);
      this.dispatchEvent(new CustomEvent(`peer:${data.t}`, { detail: { from: m.from, ...data } }));
    }
  }

  #emit(name, detail) {
    this.dispatchEvent(new CustomEvent(name, { detail }));
  }
  send(message) {
    if (this.#ws?.readyState === 1) this.#ws.send(JSON.stringify(message));
  }
  retryState() {
    this.#stopped = false;
    this.#ws.onclose = null;
    this.#ws.close();
    this.#connect();
  }

  get others() {
    return this.devices.filter((d) => d.id !== this.id);
  }
  get me() {
    return this.devices.find((d) => d.id === this.id);
  }
  device(id) {
    return this.devices.find((d) => d.id === id);
  }

  /** One at a time: encryption is asynchronous, and the other device must get messages in the order we sent them. */
  signal(to, data) {
    const sent = this.#out.then(async () =>
      this.send({ type: 'signal', to, sealed: await seal(this.#keys.seal, this.id, to, data) }),
    );
    this.#out = sent.catch(() => {});
    return sent;
  }
  async notify(ids, news) {
    const messages = await Promise.all(
      ids.map(async (to) => ({ to, sealed: await seal(this.#keys.seal, this.id, to, news) })),
    );
    this.send({ type: 'notify', messages });
  }
}
