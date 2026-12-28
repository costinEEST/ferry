/* The fingerprint of a file, to see whether two copies are identical.
   Browsers can only hash with SHA-256 what is in memory as a whole. So each block is hashed by itself, and then all
   the hashes together with the size. That makes it different from the plain SHA-256 of the file, as sha256sum shows it.
   Both devices have to do exactly the same: after a change here, change LABEL and the protocol number too. */
import { BLOCK } from './constants.js';
import { joinBytes, toBase64Url, toBytes } from './utils.js';

const LABEL = 'ferry-file-1';
const HASH_BYTES = 32;
const sha256 = (bytes) => crypto.subtle.digest('SHA-256', bytes);

export class Fingerprint {
  #size;
  #hashes;
  #isDone;
  constructor(size) {
    this.#size = size;
    this.blocks = Math.ceil(size / BLOCK);
    this.#hashes = new Uint8Array(this.blocks * HASH_BYTES);
    this.#isDone = new Uint8Array(this.blocks);
  }
  has(index) {
    return this.#isDone[index] === 1;
  }
  /** The blocks can come in any order. `bytes` can be used again as soon as this returns its promise. */
  async add(index, bytes) {
    if (bytes.byteLength !== blockLength(this.#size, index)) throw new RangeError('Not a whole block');
    this.#hashes.set(new Uint8Array(await sha256(bytes)), index * HASH_BYTES);
    this.#isDone[index] = 1;
  }
  async text() {
    if (this.#isDone.includes(0)) throw new Error('A block is missing');
    const size = new DataView(new ArrayBuffer(8));
    size.setBigUint64(0, BigInt(this.#size));
    return toBase64Url(await sha256(joinBytes(toBytes(LABEL), size.buffer, this.#hashes)));
  }
}
/** All are the same, except the last one. */
export const blockLength = (size, index) => Math.max(0, Math.min(BLOCK, size - index * BLOCK));
