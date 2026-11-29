import { CHUNK_SIZE, DISK_FLUSH_BYTES, HASH_BLOCK_BYTES, READ_BLOCK_SIZE, REORDER_WINDOW } from './config.ts';
import { blobOf, concat, toHex } from './bytes.ts';
import { BlockSha256, Sha256 } from './sha256.ts';
import { sanitizeFilename } from './sanitize.ts';

/**
 * Coalesced chunk reader: pulls 2 MB super-buffers from disk/Blob and slices zero-copy `size`-byte chunks.
 * Supports seeking directly to `startOffset` for instant transfer resume.
 */
export async function* readChunks(blob: Blob, size = CHUNK_SIZE, startOffset = 0): AsyncGenerator<Uint8Array> {
  const blockStep = Math.max(size, Math.floor(READ_BLOCK_SIZE / size) * size);
  for (let o = startOffset; o < blob.size; o += blockStep) {
    const end = Math.min(blob.size, o + blockStep);
    const big = new Uint8Array(await blob.slice(o, end).arrayBuffer());
    for (let inner = 0; inner < big.length; inner += size) {
      yield big.subarray(inner, Math.min(big.length, inner + size));
    }
  }
}

// ---- sinks: where received bytes go ----
export interface SinkResult { blob?: Blob; savedTo?: string }
export interface ChunkSink { write(c: Uint8Array): Promise<void>; close(): Promise<SinkResult>; abort(): Promise<void> }

export class BlobSink implements ChunkSink {
  private parts: Uint8Array[] = [];
  private type: string;
  constructor(type: string) { this.type = type; }
  async write(c: Uint8Array): Promise<void> { this.parts.push(c.slice()); }
  async close(): Promise<SinkResult> { const blob = blobOf(this.parts, this.type); this.parts = []; return { blob }; }
  async abort(): Promise<void> { this.parts = []; }
}

// Minimal structural types for the File System Access API (not in every TS lib.dom version).
export interface WritableLike { write(d: Uint8Array): Promise<void>; close(): Promise<void>; abort(): Promise<void> }
export interface DirHandleLike {
  getFileHandle(name: string, o?: { create?: boolean }): Promise<{ createWritable(): Promise<WritableLike> }>;
}

/** Disk sink with 2 MB write coalescing to eliminate per-chunk FileSystemWritableFileStream IPC overhead. */
export class FsSink implements ChunkSink {
  private w: WritableLike;
  private name: string;
  private pending: Uint8Array[] = [];
  private pendingBytes = 0;
  private flushBytes: number;

  constructor(w: WritableLike, name: string, flushBytes = DISK_FLUSH_BYTES) {
    this.w = w;
    this.name = name;
    this.flushBytes = flushBytes;
  }

  private async flush(): Promise<void> {
    if (this.pendingBytes === 0) return;
    const batch = this.pending.length === 1 ? this.pending[0]! : concat(this.pending);
    this.pending = [];
    this.pendingBytes = 0;
    await this.w.write(batch);
  }

  async write(c: Uint8Array): Promise<void> {
    if (c.length >= this.flushBytes && this.pendingBytes === 0) {
      await this.w.write(c);
      return;
    }
    this.pending.push(c.slice());
    this.pendingBytes += c.length;
    if (this.pendingBytes >= this.flushBytes) await this.flush();
  }

  async close(): Promise<SinkResult> {
    await this.flush();
    await this.w.close();
    return { savedTo: this.name };
  }

  async abort(): Promise<void> {
    this.pending = [];
    this.pendingBytes = 0;
    await this.w.abort().catch(() => undefined);
  }
}

export const canStreamToDisk = (): boolean => typeof window !== 'undefined' && 'showDirectoryPicker' in window;

/** Must be called from a user gesture (a click). Returns null if the user cancels. */
export async function pickSaveFolder(): Promise<DirHandleLike | null> {
  try { return await (window as unknown as { showDirectoryPicker(o?: object): Promise<DirHandleLike> }).showDirectoryPicker({ mode: 'readwrite' }); }
  catch { return null; }
}

/** Never overwrite an existing file in the chosen folder. */
export async function openFsSink(dir: DirHandleLike, wanted: string): Promise<FsSink> {
  const safe = sanitizeFilename(wanted);
  const dot = safe.lastIndexOf('.');
  const base = dot > 0 ? safe.slice(0, dot) : safe, ext = dot > 0 ? safe.slice(dot) : '';
  for (let i = 0; i < 100; i++) {
    const name = i === 0 ? safe : `${base} (${i})${ext}`;
    try { await dir.getFileHandle(name); continue; } catch { /* not found: free to use */ }
    const handle = await dir.getFileHandle(name, { create: true });
    return new FsSink(await handle.createWritable(), name);
  }
  throw new Error('Could not find a free file name');
}

export type HashMode = 'sha256' | 'block-sha256';

export interface ReassemblerOptions {
  hashMode?: HashMode;
  /** Max out-of-order chunks buffered when receiving across parallel DataChannel lanes (0 = strict sequential). */
  reorderWindow?: number;
  blockSize?: number;
}

/**
 * Chunk intake for one file:
 *  - Supports strict sequential (default) OR bounded sliding-window reordering for multi-lane parallel streams.
 *  - In 'block-sha256' mode, stages each 4 MB block in RAM, hashes it with native hardware WebCrypto SHA-256,
 *    and commits whole verified blocks to the sink — enabling fast disk I/O and clean resume checkpoints.
 */
export class Reassembler {
  received = 0;
  committedBytes = 0;
  committedBlocks = 0;
  readonly hashMode: HashMode;
  readonly blockSize: number;
  private seq = 0;
  private reorderWindow: number;
  private ooo = new Map<number, Uint8Array>();
  private sha1: Sha256 | null;
  private blockHasher: BlockSha256 | null;
  private stageBuf: Uint8Array | null;
  private stageLen = 0;
  private blockHexes: string[] = [];
  private size: number;
  private sink: ChunkSink;

  constructor(size: number, sink: ChunkSink, opts: ReassemblerOptions = {}) {
    this.size = size;
    this.sink = sink;
    this.hashMode = opts.hashMode ?? 'sha256';
    this.reorderWindow = opts.reorderWindow ?? 0;
    this.blockSize = opts.blockSize ?? HASH_BLOCK_BYTES;
    if (this.hashMode === 'block-sha256') {
      this.sha1 = null;
      this.blockHasher = new BlockSha256(this.blockSize);
      this.stageBuf = new Uint8Array(Math.min(this.blockSize, Math.max(1, size)));
    } else {
      this.sha1 = new Sha256();
      this.blockHasher = null;
      this.stageBuf = null;
    }
  }

  /** True once all expected bytes have arrived with zero out-of-order gaps remaining. */
  get isReadyToFinish(): boolean {
    return this.ooo.size === 0 && this.received === this.size;
  }

  /** Verify a live per-block digest sent by the sender for fail-fast corruption detection. */
  matchesBlockDigest(blockIndex: number, expectedHex: string): boolean {
    const actual = this.blockHexes[blockIndex];
    return actual === undefined || actual === expectedHex;
  }

  /**
   * Prepare for resume after a mid-transfer drop:
   * discards any uncommitted partial block (< 4 MB) and out-of-order fragments,
   * rewinding `received` to `committedBytes` and setting next expected sequence to `nextSeq`.
   */
  prepareResume(nextSeq = 0): { byteOffset: number; blockIndex: number } {
    this.ooo.clear();
    this.stageLen = 0;
    this.blockHasher?.discardPartial();
    this.received = this.committedBytes;
    this.seq = nextSeq;
    return { byteOffset: this.committedBytes, blockIndex: this.committedBlocks };
  }

  async push(seq: number, data: Uint8Array): Promise<void> {
    if (seq < this.seq || this.ooo.has(seq)) throw new Error('chunk out of order');
    if (seq > this.seq) {
      if (this.reorderWindow <= 0 || seq - this.seq > this.reorderWindow) throw new Error('chunk out of order');
      this.ooo.set(seq, data.slice());
      return;
    }

    await this.consumeInOrder(data);
    this.seq++;

    while (this.ooo.has(this.seq)) {
      const next = this.ooo.get(this.seq)!;
      this.ooo.delete(this.seq);
      await this.consumeInOrder(next);
      this.seq++;
    }
  }

  private async consumeInOrder(data: Uint8Array): Promise<void> {
    if (this.received + data.length > this.size) throw new Error('more data than announced');
    this.received += data.length;

    if (this.hashMode === 'sha256') {
      this.sha1!.update(data);
      await this.sink.write(data);
      this.committedBytes = this.received;
      return;
    }

    // block-sha256 mode: stage into contiguous `blockSize` blocks, write once per full block, hash with WebCrypto.
    const stage = this.stageBuf!;
    const hasher = this.blockHasher!;
    let off = 0;
    while (off < data.length) {
      const take = Math.min(stage.length - this.stageLen, data.length - off);
      stage.set(data.subarray(off, off + take), this.stageLen);
      this.stageLen += take;
      off += take;

      if (this.stageLen === this.blockSize) {
        const blockCopy = stage.slice();
        const [digest] = await hasher.update(blockCopy);
        await this.sink.write(blockCopy);
        if (digest) this.blockHexes.push(toHex(digest));
        this.committedBlocks++;
        this.committedBytes += this.blockSize;
        this.stageLen = 0;
      }
    }
  }

  async finish(expectedHex: string, fromBlock = 0): Promise<{ ok: true; result: SinkResult } | { ok: false; reason: 'size' | 'hash' }> {
    if (this.ooo.size > 0 || this.received !== this.size) {
      await this.sink.abort();
      return { ok: false, reason: 'size' };
    }

    if (this.hashMode === 'sha256') {
      if (this.sha1!.hex() !== expectedHex) { await this.sink.abort(); return { ok: false, reason: 'hash' }; }
      return { ok: true, result: await this.sink.close() };
    }

    // Flush final partial tail block (< blockSize)
    if (this.stageLen > 0 && this.stageBuf) {
      const tail = this.stageBuf.subarray(0, this.stageLen).slice();
      await this.blockHasher!.update(tail);
      await this.sink.write(tail);
      this.committedBytes += tail.length;
      this.stageLen = 0;
    }

    const actualHex = await this.blockHasher!.finalizeHex(fromBlock);
    if (actualHex !== expectedHex) {
      await this.sink.abort();
      return { ok: false, reason: 'hash' };
    }
    return { ok: true, result: await this.sink.close() };
  }

  abort(): Promise<void> {
    this.ooo.clear();
    return this.sink.abort();
  }
}

export const MULTI_LANE_REORDER = REORDER_WINDOW;
