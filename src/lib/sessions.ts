// Pure state machines for Mode A (no DOM, no PeerJS): SenderSession and ReceiverSession run on any Connection.
// Phase 1 upgrades:
//  - Protocol v2 capability negotiation (graceful v1 fallback): 64-128 KB chunks, up to 4 parallel SCTP lanes.
//  - Hardware-accelerated 4 MB BlockSha256 (WebCrypto) + live per-block corruption detection.
//  - Throttled 10 Hz progress notifications + live EWMA speed (B/s) & ETA telemetry.
//  - Automatic mid-transfer reconnect & block-boundary resume with one-time secret resumeToken.
import type { Item } from './types.ts';
import type { Connection, ConnectionRoute, Msg } from './transport.ts';
import type { ManifestItem, RejectReason, ResumeCursor } from './protocol.ts';
import {
  BUFFER_HIGH, CHUNK_SIZE, HASH_BLOCK_BYTES, LEGACY_CHUNK_SIZE,
  MAX_AUTO_RECONNECTS, MAX_CHUNK_SIZE, MAX_ONLINE_TOTAL_BYTES,
  PARALLEL_LANES, PROGRESS_THROTTLE_MS,
} from './config.ts';
import { MIN_PROTOCOL_VERSION, PROTOCOL_VERSION, decodeChunk, encodeChunk, encodeCtrl, parseCtrl } from './protocol.ts';
import { BlobSink, MULTI_LANE_REORDER, Reassembler, readChunks } from './chunker.ts';
import type { ChunkSink, HashMode } from './chunker.ts';
import { BlockSha256, Sha256 } from './sha256.ts';
import { randomBytes, toHex } from './bytes.ts';
import { SpeedTracker } from './format.ts';
import { newId, safeBlobType } from './items.ts';
import { parseHttpUrl } from './sanitize.ts';

export type SessionError = 'connection-lost' | 'bad-pin' | 'pin-required' | 'denied' | 'declined' | 'full' | 'version' | 'integrity' | 'peer-cancelled' | 'too-large' | 'protocol';
const CLOSE_DELAY_MS = 250; // let the last message flush before closing the channel

// ======================= SENDER =======================
export type SenderState = 'handshake' | 'pending' | 'offered' | 'sending' | 'done' | 'rejected' | 'cancelled' | 'failed';

export interface SenderHooks {
  change(s: SenderSession): void;
  isFull(): boolean;
  /** Reserve a receiver slot. Return false when the code is already fully claimed. */
  claim(s: SenderSession): boolean;
  /** Called if a reconnecting receiver presents a valid resumeToken issued by an earlier dropped session. */
  claimResume?(token: string, s: SenderSession): boolean;
  /** Called when an approved v2 session drops with connection-lost so the host can keep its resumeToken alive. */
  registerResumable?(token: string, s: SenderSession): void;
  pinFailed(s: SenderSession): void;
}

export class SenderSession {
  readonly id = newId();
  readonly resumeToken = toHex(randomBytes(16));
  state: SenderState = 'handshake';
  error?: SessionError;
  sent = 0;
  total = 0;
  approved = false;
  resumedFrom = 0;
  speedBps = 0;
  etaSec: number | null = null;
  private conn: Connection;
  private items: Item[];
  private pin: string | undefined;
  private hooks: SenderHooks;
  private completeSent = false;
  private aborted = false;
  private peerVersion = 1;
  private peerLanes = 1;
  private peerMaxChunk = LEGACY_CHUNK_SIZE;
  private speed = new SpeedTracker();
  private lastNotify = 0;

  constructor(conn: Connection, items: Item[], opts: { pin?: string }, hooks: SenderHooks) {
    this.conn = conn; this.items = items; this.pin = opts.pin; this.hooks = hooks;
    this.total = items.filter((i) => i.kind === 'image' || i.kind === 'file').reduce((n, i) => n + i.size, 0);
    conn.onMessage((d) => this.onData(d));
    conn.onMetaChange?.(() => this.hooks.change(this));
    conn.onClose(() => {
      if (!this.isTerminal) {
        if (this.approved && this.peerVersion >= 2 && this.state === 'sending') {
          this.hooks.registerResumable?.(this.resumeToken, this);
        }
        this.end('failed', 'connection-lost');
      }
    });
  }

  get remoteId(): string { return this.conn.remoteId; }
  get route(): ConnectionRoute { return this.conn.route ?? 'unknown'; }
  get lanes(): number { return this.conn.laneCount ?? 1; }
  get isTerminal(): boolean { return ['done', 'rejected', 'cancelled', 'failed'].includes(this.state); }

  private send(m: Parameters<typeof encodeCtrl>[0]): void { try { this.conn.send(encodeCtrl(m)); } catch { /* connection already gone */ } }
  private closeSoon(): void { setTimeout(() => this.conn.close(), CLOSE_DELAY_MS); }

  private notifyProgress(force = false): void {
    const now = Date.now();
    if (!force && now - this.lastNotify < PROGRESS_THROTTLE_MS) return;
    this.lastNotify = now;
    this.speedBps = this.speed.sample(this.sent, now);
    const rem = Math.max(0, this.total - this.sent);
    this.etaSec = this.speedBps >= 1024 ? rem / this.speedBps : null;
    this.hooks.change(this);
  }

  private end(state: SenderState, error?: SessionError): void {
    if (this.isTerminal) return;
    this.state = state; this.error = error;
    if (state !== 'done') this.aborted = true;
    this.etaSec = null;
    this.hooks.change(this);
    this.closeSoon();
  }
  private reject(reason: RejectReason): void {
    this.send({ t: 'reject', reason });
    this.end('rejected', reason === 'declined' ? 'declined' : reason);
  }

  private onData(data: Msg): void {
    if (typeof data !== 'string') return;
    const m = parseCtrl(data);
    if (!m) return;
    switch (m.t) {
      case 'hello': if (this.state === 'handshake') this.onHello(m); break;
      case 'accept': if (this.state === 'offered') void this.run(m); break;
      case 'reject': if (this.state === 'offered') this.end('rejected', 'declined'); break;
      case 'ack': if (!m.ok) this.end('failed', 'integrity'); break;
      case 'finished': if (this.state === 'sending' && this.completeSent) this.end('done'); break;
      case 'cancel': this.end('cancelled', 'peer-cancelled'); break;
      default: break;
    }
  }

  private onHello(m: Extract<ReturnType<typeof parseCtrl>, { t: 'hello' }>): void {
    if (m.v < MIN_PROTOCOL_VERSION || m.v > PROTOCOL_VERSION) return this.reject('version');
    this.peerVersion = m.v;
    this.peerLanes = m.v >= 2 ? Math.min(PARALLEL_LANES, m.lanes ?? 1) : 1;
    this.peerMaxChunk = m.v >= 2 ? Math.min(MAX_CHUNK_SIZE, m.maxChunkSize ?? CHUNK_SIZE) : LEGACY_CHUNK_SIZE;

    if (this.pin) {
      if (m.pin === undefined || m.pin === '') return this.reject('pin-required');
      if (m.pin !== this.pin) { this.reject('bad-pin'); this.hooks.pinFailed(this); return; }
    }

    // Fast-path: an approved v2 receiver reconnecting after a mid-transfer blip skips manual re-approval.
    if (m.resumeToken && this.hooks.claimResume?.(m.resumeToken, this)) {
      this.approved = true;
      this.sendManifest();
      this.state = 'offered';
      this.hooks.change(this);
      return;
    }

    if (this.hooks.isFull()) return this.reject('full');
    this.state = 'pending';
    this.hooks.change(this);
  }

  private sendManifest(): void {
    const manifest: ManifestItem[] = this.items.map((i) => ({ id: i.id, kind: i.kind, name: i.name, mime: i.mime, size: i.size, text: i.text }));
    if (this.peerVersion >= 2) {
      this.send({
        t: 'manifest',
        items: manifest,
        v: PROTOCOL_VERSION,
        resumeToken: this.resumeToken,
        blockSize: HASH_BLOCK_BYTES,
        hashMode: 'block-sha256',
      });
    } else {
      this.send({ t: 'manifest', items: manifest });
    }
  }

  /** Sender pressed "Allow this device". */
  approve(): void {
    if (this.state !== 'pending') return;
    if (!this.hooks.claim(this)) return this.reject('full');
    this.approved = true;
    this.sendManifest();
    this.state = 'offered';
    this.hooks.change(this);
  }
  deny(): void { if (this.state === 'pending') this.reject('denied'); }
  cancel(): void { if (!this.isTerminal) { this.send({ t: 'cancel' }); this.end('cancelled'); } }

  private async run(accept: Extract<ReturnType<typeof parseCtrl>, { t: 'accept' }>): Promise<void> {
    this.state = 'sending';
    const isV2 = this.peerVersion >= 2 && accept.hashMode === 'block-sha256';
    const hashMode: HashMode = isV2 ? 'block-sha256' : 'sha256';
    const localMax = this.conn.maxChunkSize ?? CHUNK_SIZE;
    const chunkSize = isV2
      ? Math.max(LEGACY_CHUNK_SIZE, Math.min(localMax, this.peerMaxChunk, accept.chunkSize ?? CHUNK_SIZE))
      : LEGACY_CHUNK_SIZE;
    const lanes = isV2 ? Math.min(PARALLEL_LANES, this.peerLanes, accept.lanes ?? PARALLEL_LANES) : 1;

    if (lanes > 1) this.conn.enableParallelLanes?.(lanes);

    const files = this.items.filter((i) => i.kind === 'image' || i.kind === 'file');
    const resume = isV2 ? accept.resume : undefined;
    const startFile = resume && resume.fileIndex <= files.length ? resume.fileIndex : 0;

    // Account for files/bytes already delivered prior to a mid-transfer resume
    let alreadySent = 0;
    for (let i = 0; i < startFile && i < files.length; i++) alreadySent += files[i]!.size;
    if (resume && startFile < files.length) {
      alreadySent += Math.min(resume.byteOffset, files[startFile]!.size);
    }
    this.resumedFrom = alreadySent;
    this.sent = alreadySent;
    this.speed.reset(alreadySent);
    this.lastNotify = 0;
    this.hooks.change(this);

    const sendFrame = this.conn.sendBinary
      ? (buf: Uint8Array) => this.conn.sendBinary!(buf)
      : (buf: Uint8Array) => this.conn.send(buf);

    try {
      for (let index = startFile; index < files.length; index++) {
        const item = files[index]!;
        const isResumedFile = Boolean(resume && index === startFile && resume.byteOffset > 0);
        const startOffset = isResumedFile ? Math.min(resume!.byteOffset, item.size) : 0;
        const fromBlock = isResumedFile ? resume!.blockIndex : 0;

        if (hashMode === 'block-sha256') {
          const hasher = new BlockSha256(HASH_BLOCK_BYTES);
          let seq = 0;
          let blockCursor = fromBlock;
          for await (const chunk of readChunks(item.blob!, chunkSize, startOffset)) {
            if (this.aborted) return;
            const completedBlocks = await hasher.update(chunk);
            sendFrame(encodeChunk(index, seq++, chunk));
            for (const digest of completedBlocks) {
              this.send({ t: 'block-ok', index, block: blockCursor++, sha256: toHex(digest) });
            }
            this.sent += chunk.length;
            this.notifyProgress();
            if (this.conn.bufferedAmount > BUFFER_HIGH) await this.conn.drain(); // backpressure
          }
          if (this.aborted) return;
          const digestHex = await hasher.finalizeHex(0);
          this.notifyProgress(true);
          this.send({ t: 'done', id: item.id, sha256: digestHex, fromBlock, hashMode: 'block-sha256' });
        } else {
          const hash = new Sha256();
          let seq = 0;
          for await (const chunk of readChunks(item.blob!, chunkSize, 0)) {
            if (this.aborted) return;
            hash.update(chunk);
            this.conn.send(encodeChunk(index, seq++, chunk));
            this.sent += chunk.length;
            this.notifyProgress();
            if (this.conn.bufferedAmount > BUFFER_HIGH) await this.conn.drain();
          }
          if (this.aborted) return;
          this.notifyProgress(true);
          this.send({ t: 'done', id: item.id, sha256: hash.hex(), hashMode: 'sha256' });
        }
      }
      this.completeSent = true;
      this.send({ t: 'complete' });
    } catch {
      if (!this.isTerminal) {
        if (this.approved && this.peerVersion >= 2) this.hooks.registerResumable?.(this.resumeToken, this);
        this.end('failed', 'connection-lost');
      }
    }
  }
}

// ======================= RECEIVER =======================
export type ReceiverState = 'handshake' | 'review' | 'receiving' | 'reconnecting' | 'done' | 'rejected' | 'cancelled' | 'failed';
export type SinkFactory = (item: ManifestItem) => Promise<ChunkSink>;
export const memorySinks: SinkFactory = async (m) => new BlobSink(safeBlobType(m.kind, m.mime));

export interface ReceiverOptions {
  pin?: string;
  /** Optional reconnect factory: when provided, mid-transfer drops automatically reconnect & resume from the last verified 4 MB block. */
  reconnect?: () => Promise<Connection>;
  maxAutoReconnects?: number;
}

interface PendingDone { id: string; sha256: string; fromBlock: number }
interface FileSlot { m: ManifestItem; r: Reassembler; pendingDone?: PendingDone }

export class ReceiverSession {
  state: ReceiverState = 'handshake';
  error?: SessionError;
  manifest: ManifestItem[] = [];
  received = 0;
  totalBytes = 0;
  items: Item[] = [];
  speedBps = 0;
  etaSec: number | null = null;
  resumedCount = 0;
  reconnectAttempt = 0;
  private conn: Connection;
  private pin: string | undefined;
  private reconnectFn: (() => Promise<Connection>) | undefined;
  private maxReconnects: number;
  private onChange: (s: ReceiverSession) => void;
  private files: FileSlot[] = [];
  private results = new Map<string, Item>();
  private chain: Promise<void> = Promise.resolve();
  private senderVersion = 1;
  private hashMode: HashMode = 'sha256';
  private blockSize = HASH_BLOCK_BYTES;
  private resumeToken: string | undefined;
  private pendingComplete = false;
  private speed = new SpeedTracker();
  private lastNotify = 0;
  private reconnecting = false;

  constructor(conn: Connection, opts: ReceiverOptions, onChange: (s: ReceiverSession) => void) {
    this.conn = conn;
    this.pin = opts.pin;
    this.reconnectFn = opts.reconnect;
    this.maxReconnects = opts.maxAutoReconnects ?? MAX_AUTO_RECONNECTS;
    this.onChange = onChange;
    this.bindConnection(conn);
  }

  get route(): ConnectionRoute { return this.conn.route ?? 'unknown'; }
  get lanes(): number { return this.conn.laneCount ?? 1; }
  get isTerminal(): boolean { return ['done', 'rejected', 'cancelled', 'failed'].includes(this.state); }

  private bindConnection(conn: Connection): void {
    this.conn = conn;
    conn.onMessage((d) => {
      if (this.conn !== conn) return;
      this.chain = this.chain.then(() => this.handle(d)).catch(() => this.fail('protocol'));
    });
    conn.onMetaChange?.(() => {
      if (this.conn === conn && !this.isTerminal) this.onChange(this);
    });
    conn.onClose(() => {
      if (this.conn !== conn || this.isTerminal) return;
      if (this.state === 'receiving' && this.reconnectFn && this.resumeToken && this.hashMode === 'block-sha256') {
        void this.tryAutoResume();
      } else {
        this.finish('failed', 'connection-lost');
      }
    });
  }

  private send(m: Parameters<typeof encodeCtrl>[0]): void { try { this.conn.send(encodeCtrl(m)); } catch { /* gone */ } }

  private notifyProgress(force = false): void {
    const now = Date.now();
    if (!force && now - this.lastNotify < PROGRESS_THROTTLE_MS) return;
    this.lastNotify = now;
    this.speedBps = this.speed.sample(this.received, now);
    const rem = Math.max(0, this.totalBytes - this.received);
    this.etaSec = this.speedBps >= 1024 ? rem / this.speedBps : null;
    this.onChange(this);
  }

  private finish(state: ReceiverState, error?: SessionError): void {
    if (this.isTerminal) return;
    this.state = state; this.error = error;
    this.etaSec = null;
    if (state !== 'done') for (const f of this.files) void f.r.abort();
    this.onChange(this);
    const c = this.conn;
    setTimeout(() => c.close(), CLOSE_DELAY_MS);
  }
  private fail(error: SessionError): void { this.send({ t: 'cancel' }); this.finish('failed', error); }

  private sendHello(resumeToken?: string): void {
    this.send({
      t: 'hello',
      v: PROTOCOL_VERSION,
      pin: this.pin,
      lanes: PARALLEL_LANES,
      maxChunkSize: this.conn.maxChunkSize ?? CHUNK_SIZE,
      resumeToken,
    });
  }

  start(): void { this.sendHello(); }
  decline(): void { this.send({ t: 'reject', reason: 'declined' }); this.finish('rejected', 'declined'); }
  cancel(): void { if (!this.isTerminal) { this.send({ t: 'cancel' }); this.finish('cancelled'); } }

  /** Accept the offered manifest. `sinks` decides whether files go to memory or to disk. */
  async accept(sinks: SinkFactory = memorySinks): Promise<void> {
    if (this.state !== 'review') return;
    const isV2 = this.senderVersion >= 2 && this.hashMode === 'block-sha256';
    try {
      this.files = [];
      for (const m of this.manifest) {
        if (m.kind === 'image' || m.kind === 'file') {
          this.files.push({
            m,
            r: new Reassembler(m.size, await sinks(m), {
              hashMode: isV2 ? 'block-sha256' : 'sha256',
              reorderWindow: isV2 ? MULTI_LANE_REORDER : 0,
              blockSize: this.blockSize,
            }),
          });
        }
      }
    } catch { return this.fail('protocol'); }
    this.state = 'receiving';
    this.speed.reset(0);
    this.lastNotify = 0;
    this.onChange(this);
    if (isV2) {
      this.send({
        t: 'accept',
        chunkSize: this.conn.maxChunkSize ?? CHUNK_SIZE,
        lanes: PARALLEL_LANES,
        hashMode: 'block-sha256',
      });
    } else {
      this.send({ t: 'accept' });
    }
  }

  private computeResumeCursor(): ResumeCursor {
    let completedBytes = 0;
    for (let i = 0; i < this.files.length; i++) {
      const f = this.files[i]!;
      if (this.results.has(f.m.id)) {
        completedBytes += f.m.size;
        continue;
      }
      f.pendingDone = undefined;
      const pos = f.r.prepareResume(0);
      // Reset any later untouched files as well
      for (let j = i + 1; j < this.files.length; j++) {
        this.files[j]!.pendingDone = undefined;
        this.files[j]!.r.prepareResume(0);
      }
      this.received = completedBytes + pos.byteOffset;
      return { fileIndex: i, byteOffset: pos.byteOffset, blockIndex: pos.blockIndex };
    }
    this.received = completedBytes;
    return { fileIndex: this.files.length, byteOffset: 0, blockIndex: 0 };
  }

  private async tryAutoResume(): Promise<void> {
    if (this.reconnecting || !this.reconnectFn || !this.resumeToken) return;
    this.reconnecting = true;
    this.state = 'reconnecting';
    this.pendingComplete = false;
    this.etaSec = null;
    this.onChange(this);

    for (let attempt = 1; attempt <= this.maxReconnects; attempt++) {
      if (this.isTerminal) { this.reconnecting = false; return; }
      this.reconnectAttempt = attempt;
      this.onChange(this);
      await new Promise((r) => setTimeout(r, attempt === 1 ? 600 : attempt * 1200));
      if (this.isTerminal) { this.reconnecting = false; return; }
      try {
        const nextConn = await this.reconnectFn();
        if (this.isTerminal) { nextConn.close(); this.reconnecting = false; return; }
        this.reconnecting = false;
        this.bindConnection(nextConn);
        this.sendHello(this.resumeToken);
        return;
      } catch {
        // Keep trying until maxReconnects exhausted
      }
    }
    this.reconnecting = false;
    this.finish('failed', 'connection-lost');
  }

  private async finalizeFile(f: FileSlot, done: PendingDone): Promise<boolean> {
    f.pendingDone = undefined;
    const res = await f.r.finish(done.sha256, done.fromBlock);
    this.send({ t: 'ack', id: done.id, ok: res.ok });
    if (!res.ok) {
      this.finish('failed', 'integrity');
      return false;
    }
    const { blob, savedTo } = res.result;
    this.results.set(done.id, { id: done.id, kind: f.m.kind, name: f.m.name, mime: f.m.mime, size: f.m.size, blob, savedTo });
    this.notifyProgress(true);
    if (this.pendingComplete && this.files.every((x) => this.results.has(x.m.id))) {
      this.completeTransfer();
    }
    return true;
  }

  private completeTransfer(): void {
    this.items = this.manifest.map((mi) => this.results.get(mi.id) ?? this.inline(mi));
    this.send({ t: 'finished' });
    this.finish('done');
  }

  private async handle(data: Msg): Promise<void> {
    if (this.isTerminal) return;
    if (typeof data !== 'string') {
      const c = decodeChunk(data);
      const f = c && this.state === 'receiving' ? this.files[c.index] : undefined;
      if (!c || !f) return this.fail('protocol');
      await f.r.push(c.seq, c.data);
      this.received += c.data.length;
      if (f.pendingDone && f.r.isReadyToFinish) {
        await this.finalizeFile(f, f.pendingDone);
        return;
      }
      this.notifyProgress();
      return;
    }
    const m = parseCtrl(data);
    if (!m) return;
    switch (m.t) {
      case 'manifest': {
        // Resumed handshake after auto-reconnect: accept immediately from the verified block cursor
        if (this.state === 'reconnecting') {
          this.resumeToken = m.resumeToken ?? this.resumeToken;
          const cursor = this.computeResumeCursor();
          this.resumedCount++;
          this.reconnectAttempt = 0;
          this.state = 'receiving';
          this.speed.reset(this.received);
          this.lastNotify = 0;
          this.onChange(this);
          this.send({
            t: 'accept',
            chunkSize: this.conn.maxChunkSize ?? CHUNK_SIZE,
            lanes: PARALLEL_LANES,
            hashMode: 'block-sha256',
            resume: cursor,
          });
          return;
        }
        if (this.state !== 'handshake') return;
        this.manifest = m.items;
        this.senderVersion = m.v ?? 1;
        this.hashMode = m.hashMode ?? 'sha256';
        this.blockSize = m.blockSize ?? HASH_BLOCK_BYTES;
        this.resumeToken = m.resumeToken;
        this.totalBytes = m.items.reduce((n, i) => (i.kind === 'image' || i.kind === 'file' ? n + i.size : n), 0);
        if (this.totalBytes > MAX_ONLINE_TOTAL_BYTES) { this.send({ t: 'reject', reason: 'too-large' }); return this.finish('rejected', 'too-large'); }
        this.state = 'review';
        this.onChange(this);
        return;
      }
      case 'reject':
        if (this.state === 'handshake' || this.state === 'reconnecting') this.finish('rejected', m.reason);
        return;
      case 'cancel': this.finish('cancelled', 'peer-cancelled'); return;
      case 'block-ok': {
        if (this.state !== 'receiving') return;
        const f = this.files[m.index];
        if (f && !f.r.matchesBlockDigest(m.block, m.sha256)) {
          this.send({ t: 'ack', id: f.m.id, ok: false });
          this.finish('failed', 'integrity');
        }
        return;
      }
      case 'done': {
        const f = this.files.find((x) => x.m.id === m.id);
        if (this.state !== 'receiving' || !f) return this.fail('protocol');
        const done: PendingDone = { id: m.id, sha256: m.sha256, fromBlock: m.fromBlock ?? 0 };
        if (!f.r.isReadyToFinish) {
          // Across parallel DataChannel lanes, control `done` on lane 0 can beat the final chunk on lane 1-3 by 1 RTT.
          f.pendingDone = done;
          return;
        }
        await this.finalizeFile(f, done);
        return;
      }
      case 'complete': {
        if (this.state !== 'receiving') return this.fail('protocol');
        const hasPending = this.files.some((x) => x.pendingDone !== undefined);
        if (hasPending) {
          this.pendingComplete = true;
          return;
        }
        if (this.files.some((x) => !this.results.has(x.m.id))) return this.fail('protocol');
        this.completeTransfer();
        return;
      }
      default: return;
    }
  }

  private inline(m: ManifestItem): Item {
    const text = m.text ?? '';
    if (m.kind === 'link') { const u = parseHttpUrl(text); return { id: m.id, kind: 'link', name: u?.hostname ?? 'Link', mime: 'text/uri-list', size: m.size, text: u?.href ?? text }; }
    return { id: m.id, kind: 'text', name: 'Text', mime: 'text/plain', size: m.size, text };
  }
}
