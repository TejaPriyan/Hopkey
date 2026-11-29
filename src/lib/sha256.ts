// Incremental SHA-256 (FIPS 180-4, kept for Protocol v1 compatibility and tests)
// plus hardware-accelerated BlockSha256 (Merkle-list SHA-256 using native WebCrypto crypto.subtle.digest
// over 4 MB blocks — 10-20x faster than JS SHA-256 on large files and enables instant block-boundary resume).
import { asSource, concat, toHex } from './bytes.ts';
import { HASH_BLOCK_BYTES } from './config.ts';

const K = Uint32Array.of(0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2);
const H0 = Uint32Array.of(0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19);

export class Sha256 {
  private h = Uint32Array.from(H0);
  private buf = new Uint8Array(64);
  private bufLen = 0;
  private total = 0;
  private w = new Uint32Array(64);

  update(data: Uint8Array): this {
    this.total += data.length;
    let i = 0;
    if (this.bufLen) {
      const take = Math.min(64 - this.bufLen, data.length);
      this.buf.set(data.subarray(0, take), this.bufLen);
      this.bufLen += take; i = take;
      if (this.bufLen === 64) { this.block(this.buf, 0); this.bufLen = 0; }
    }
    for (; i + 64 <= data.length; i += 64) this.block(data, i);
    if (i < data.length) { this.buf.set(data.subarray(i), 0); this.bufLen = data.length - i; }
    return this;
  }

  /** Finalises the hash. Call once. */
  digest(): Uint8Array {
    const bits = this.total;
    const pad = new Uint8Array(((this.bufLen < 56 ? 56 : 120) - this.bufLen) + 8);
    pad[0] = 0x80;
    const hi = Math.floor(bits / 0x20000000), lo = (bits << 3) >>> 0;
    const o = pad.length - 8;
    pad[o] = hi >>> 24; pad[o + 1] = (hi >>> 16) & 255; pad[o + 2] = (hi >>> 8) & 255; pad[o + 3] = hi & 255;
    pad[o + 4] = lo >>> 24; pad[o + 5] = (lo >>> 16) & 255; pad[o + 6] = (lo >>> 8) & 255; pad[o + 7] = lo & 255;
    this.update(pad);
    const out = new Uint8Array(32);
    for (let i = 0; i < 8; i++) { const v = this.h[i]!; out[i * 4] = v >>> 24; out[i * 4 + 1] = (v >>> 16) & 255; out[i * 4 + 2] = (v >>> 8) & 255; out[i * 4 + 3] = v & 255; }
    return out;
  }
  hex(): string { return toHex(this.digest()); }

  private block(d: Uint8Array, o: number): void {
    const w = this.w, h = this.h;
    for (let t = 0; t < 16; t++, o += 4) w[t] = (d[o]! << 24) | (d[o + 1]! << 16) | (d[o + 2]! << 8) | d[o + 3]!;
    for (let t = 16; t < 64; t++) {
      const a = w[t - 15]!, b = w[t - 2]!;
      const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
      const s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10);
      w[t] = (w[t - 16]! + s0 + w[t - 7]! + s1) | 0;
    }
    let a = h[0]!, b = h[1]!, c = h[2]!, d2 = h[3]!, e = h[4]!, f = h[5]!, g = h[6]!, hh = h[7]!;
    for (let t = 0; t < 64; t++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const t1 = (hh + S1 + ((e & f) ^ (~e & g)) + K[t]! + w[t]!) | 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const t2 = (S0 + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      hh = g; g = f; f = e; e = (d2 + t1) | 0; d2 = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    h[0] = h[0]! + a; h[1] = h[1]! + b; h[2] = h[2]! + c; h[3] = h[3]! + d2;
    h[4] = h[4]! + e; h[5] = h[5]! + f; h[6] = h[6]! + g; h[7] = h[7]! + hh;
  }
}

export const sha256Hex = (data: Uint8Array): string => new Sha256().update(data).hex();

/** Hardware-accelerated SHA-256 via WebCrypto (falls back to pure JS if crypto.subtle is unavailable). */
export async function fastSha256(data: Uint8Array): Promise<Uint8Array> {
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const ab = await crypto.subtle.digest('SHA-256', asSource(data));
    return new Uint8Array(ab);
  }
  return new Sha256().update(data).digest();
}

export async function fastSha256Hex(data: Uint8Array): Promise<string> {
  return toHex(await fastSha256(data));
}

/**
 * Hardware-accelerated incremental block hasher (Merkle-list SHA-256).
 * Hashes each `blockSize` (default 4 MB) block via native WebCrypto and computes the root digest as
 * SHA-256(blockHash[fromBlock] || ... || blockHash[last]).
 */
export class BlockSha256 {
  readonly blockSize: number;
  private blockDigests: Uint8Array[] = [];
  private buf: Uint8Array;
  private filled = 0;

  constructor(blockSize = HASH_BLOCK_BYTES) {
    this.blockSize = blockSize;
    this.buf = new Uint8Array(blockSize);
  }

  get completedBlocks(): number {
    return this.blockDigests.length;
  }

  /** Feed bytes; returns completed block hashes (if any) in order. */
  async update(data: Uint8Array): Promise<Uint8Array[]> {
    const completed: Uint8Array[] = [];
    let off = 0;
    while (off < data.length) {
      const take = Math.min(this.blockSize - this.filled, data.length - off);
      this.buf.set(data.subarray(off, off + take), this.filled);
      this.filled += take;
      off += take;
      if (this.filled === this.blockSize) {
        const digest = await fastSha256(this.buf);
        this.blockDigests.push(digest);
        completed.push(digest);
        this.filled = 0;
      }
    }
    return completed;
  }

  /** Discard any uncommitted partial block (< blockSize) when preparing to resume from a block boundary. */
  discardPartial(): void {
    this.filled = 0;
  }

  /** Finalizes any remaining tail bytes and returns the root hex digest over blocks `[fromBlock..]`. */
  async finalizeHex(fromBlock = 0): Promise<string> {
    if (this.filled > 0) {
      const digest = await fastSha256(this.buf.subarray(0, this.filled));
      this.blockDigests.push(digest);
      this.filled = 0;
    }
    const slice = fromBlock > 0 ? this.blockDigests.slice(fromBlock) : this.blockDigests;
    const root = await fastSha256(concat(slice));
    return toHex(root);
  }
}
