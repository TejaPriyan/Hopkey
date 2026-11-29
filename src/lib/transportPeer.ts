// PeerJS + native multi-lane WebRTC adapter for the Transport interface.
// Upgrades over basic PeerJS:
//  1. Dynamically fetches short-lived global Cloudflare TURN credentials via /api/turn so transfers work worldwide.
//  2. Sends directly on native RTCDataChannel.send() (bypassing PeerJS's 50ms polling _bufferedSend queue).
//  3. Supports up to PARALLEL_LANES striped native RTCDataChannels on the same RTCPeerConnection (no extra ICE/TURN).
//  4. Auto-negotiates safe chunk ceiling from pc.sctp.maxMessageSize & reports live route telemetry (LAN / Direct P2P / Relay).
import { Peer } from 'peerjs';
import type { DataConnection } from 'peerjs';
import type { Connection, ConnectionRoute, Listener, Msg, Transport } from './transport.ts';
import { TransportError } from './transport.ts';
import type { TransportErrorKind } from './transport.ts';
import { BUFFER_LOW, CHUNK_SIZE, CONNECT_TIMEOUT_MS, MAX_CHUNK_SIZE, PARALLEL_LANES } from './config.ts';
import { peerOptions } from './env.ts';
import { resolveIceServers } from './ice.ts';

const LANE_PREFIX = 'hk-lane-';

function mapError(err: unknown): TransportError {
  const type = (err as { type?: string } | null)?.type;
  const kind: TransportErrorKind =
    type === 'unavailable-id' ? 'id-taken'
    : type === 'peer-unavailable' ? 'peer-not-found'
    : type === 'browser-incompatible' ? 'unsupported'
    : type === 'network' || type === 'server-error' || type === 'socket-error' || type === 'socket-closed' || type === 'ssl-unavailable' || type === 'disconnected' ? 'signaling'
    : 'unknown';
  return new TransportError(kind, (err as { message?: string } | null)?.message);
}

// PeerJS option typings are stricter than plain objects (numeric debug level etc.), hence `any` for the options bag.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const newPeer = (iceServers: RTCIceServer[], id?: string): Peer => (id ? new Peer(id, peerOptions(iceServers) as any) : new Peer(peerOptions(iceServers) as any));

function detectSafeChunkSize(pc: RTCPeerConnection | undefined): number {
  const maxMsg = pc?.sctp?.maxMessageSize;
  if (typeof maxMsg === 'number' && Number.isFinite(maxMsg) && maxMsg >= 256 * 1024) {
    return MAX_CHUNK_SIZE; // 128 KB when both peers negotiate >= 256 KB SCTP messages
  }
  return CHUNK_SIZE; // 64 KB safe universal default across Chrome, Safari, Firefox, Edge
}

async function detectRoute(pc: RTCPeerConnection | undefined): Promise<ConnectionRoute> {
  if (!pc || typeof pc.getStats !== 'function') return 'unknown';
  try {
    const stats = await pc.getStats();
    let selectedPairId: string | null = null;
    let activePair: { localCandidateId?: string; remoteCandidateId?: string } | null = null;
    const candidates = new Map<string, string>();

    stats.forEach((report) => {
      const r = report as {
        id: string;
        type: string;
        selectedCandidatePairId?: string;
        state?: string;
        nominated?: boolean;
        selected?: boolean;
        localCandidateId?: string;
        remoteCandidateId?: string;
        candidateType?: string;
      };
      if (r.type === 'transport' && r.selectedCandidatePairId) {
        selectedPairId = r.selectedCandidatePairId;
      } else if (r.type === 'local-candidate' || r.type === 'remote-candidate') {
        if (r.candidateType) candidates.set(r.id, r.candidateType);
      } else if (r.type === 'candidate-pair' && r.state === 'succeeded' && (r.nominated || r.selected)) {
        activePair = r;
      }
    });

    if (selectedPairId) {
      const sel = stats.get(selectedPairId) as { localCandidateId?: string; remoteCandidateId?: string } | undefined;
      if (sel) activePair = sel;
    }
    if (!activePair) return 'unknown';
    const localType = activePair.localCandidateId ? candidates.get(activePair.localCandidateId) : undefined;
    const remoteType = activePair.remoteCandidateId ? candidates.get(activePair.remoteCandidateId) : undefined;
    if (localType === 'relay' || remoteType === 'relay') return 'relay';
    if (localType === 'host' && remoteType === 'host') return 'lan';
    if (localType || remoteType) return 'direct';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

class PeerConn implements Connection {
  remoteId: string;
  isOpen = true;
  route: ConnectionRoute = 'unknown';
  private dc: DataConnection;
  private primary: RTCDataChannel | undefined;
  private pc: RTCPeerConnection | undefined;
  private lanes: RTCDataChannel[] = [];
  private auxOpened = false;
  private owner: Peer | null;
  private msgCb: ((d: Msg) => void) | null = null;
  private closeCb: (() => void) | null = null;
  private metaCb: (() => void) | null = null;
  private pending: Msg[] = [];
  private waiters: (() => void)[] = [];
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private drainPoll: ReturnType<typeof setInterval> | null = null;

  /** `owner` is the receiver-side Peer, destroyed with the connection so the signalling socket is released. */
  constructor(dc: DataConnection, owner: Peer | null) {
    this.dc = dc;
    this.owner = owner;
    this.remoteId = dc.peer;
    this.primary = dc.dataChannel as RTCDataChannel | undefined;
    this.pc = (dc as unknown as { peerConnection?: RTCPeerConnection }).peerConnection;

    dc.on('data', (d: unknown) => this.onData(d));
    dc.on('close', () => this.closed());
    dc.on('error', () => this.closed());

    if (this.primary) {
      this.primary.binaryType = 'arraybuffer';
      this.primary.bufferedAmountLowThreshold = BUFFER_LOW;
      this.primary.addEventListener('bufferedamountlow', () => this.wake());
    }

    // Intercept auxiliary high-speed lanes ('hk-lane-*') before PeerJS sees them on pc.ondatachannel.
    if (this.pc) {
      const prevHandler = this.pc.ondatachannel;
      this.pc.ondatachannel = (ev: RTCDataChannelEvent) => {
        if (ev.channel.label.startsWith(LANE_PREFIX)) {
          this.attachLane(ev.channel);
          return;
        }
        prevHandler?.call(this.pc!, ev);
      };
      void this.refreshRoute();
      this.statsTimer = setInterval(() => void this.refreshRoute(), 2500);
    }
  }

  get laneCount(): number {
    return 1 + this.openAuxLanes().length;
  }

  get maxChunkSize(): number {
    return detectSafeChunkSize(this.pc);
  }

  private openAuxLanes(): RTCDataChannel[] {
    return this.lanes.filter((ch) => ch.readyState === 'open');
  }

  private allOpenChannels(): RTCDataChannel[] {
    const out: RTCDataChannel[] = [];
    if (this.primary && this.primary.readyState === 'open') out.push(this.primary);
    for (const ch of this.lanes) if (ch.readyState === 'open') out.push(ch);
    return out;
  }

  private rebalanceThresholds(): void {
    const channels = this.allOpenChannels();
    const perLane = Math.max(128 * 1024, Math.floor(BUFFER_LOW / Math.max(1, channels.length)));
    for (const ch of channels) {
      try { ch.bufferedAmountLowThreshold = perLane; } catch { /* ignore */ }
    }
  }

  private attachLane(ch: RTCDataChannel): void {
    if (!this.isOpen || this.lanes.includes(ch)) return;
    ch.binaryType = 'arraybuffer';
    this.lanes.push(ch);
    ch.addEventListener('open', () => {
      this.rebalanceThresholds();
      this.metaCb?.();
    });
    ch.addEventListener('bufferedamountlow', () => this.wake());
    ch.addEventListener('message', (ev: MessageEvent) => this.onData(ev.data));
    ch.addEventListener('close', () => {
      this.lanes = this.lanes.filter((l) => l !== ch);
      this.rebalanceThresholds();
      this.wake();
      this.metaCb?.();
    });
    ch.addEventListener('error', () => {
      this.lanes = this.lanes.filter((l) => l !== ch);
      this.wake();
    });
    if (ch.readyState === 'open') {
      this.rebalanceThresholds();
      this.metaCb?.();
    }
  }

  /** Called only after both sides negotiate Protocol v2 with multi-lane support. */
  enableParallelLanes(count = PARALLEL_LANES): void {
    if (this.auxOpened || !this.isOpen || !this.pc) return;
    const extra = Math.max(0, Math.min(PARALLEL_LANES, count) - 1);
    if (extra <= 0) return;
    this.auxOpened = true;
    for (let i = 1; i <= extra; i++) {
      try {
        const ch = this.pc.createDataChannel(`${LANE_PREFIX}${i}`, { ordered: true });
        this.attachLane(ch);
      } catch {
        break;
      }
    }
  }

  private async refreshRoute(): Promise<void> {
    if (!this.isOpen) return;
    const next = await detectRoute(this.pc);
    if (next !== 'unknown' && next !== this.route) {
      this.route = next;
      this.metaCb?.();
    }
  }

  get bufferedAmount(): number {
    let total = this.primary?.bufferedAmount ?? 0;
    for (const ch of this.lanes) total += ch.bufferedAmount;
    return total;
  }

  private onData(d: unknown): void {
    if (d instanceof Blob) {
      void d.arrayBuffer().then((ab) => this.onData(ab));
      return;
    }
    let m: Msg | null = null;
    if (typeof d === 'string') m = d;
    else if (d instanceof ArrayBuffer) m = new Uint8Array(d);
    else if (ArrayBuffer.isView(d)) m = new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
    if (m === null) return; // anything else (objects, blobs) is not part of our protocol
    if (this.msgCb) this.msgCb(m); else this.pending.push(m);
  }

  private wake(): void {
    if (this.bufferedAmount > BUFFER_LOW && this.isOpen) return;
    if (this.drainPoll) { clearInterval(this.drainPoll); this.drainPoll = null; }
    const w = this.waiters;
    this.waiters = [];
    w.forEach((f) => f());
  }

  private closed(): void {
    if (!this.isOpen) return;
    this.isOpen = false;
    if (this.statsTimer) { clearInterval(this.statsTimer); this.statsTimer = null; }
    if (this.drainPoll) { clearInterval(this.drainPoll); this.drainPoll = null; }
    for (const ch of this.lanes) { try { ch.close(); } catch { /* ignore */ } }
    this.lanes = [];
    const w = this.waiters;
    this.waiters = [];
    w.forEach((f) => f());
    this.closeCb?.();
    this.owner?.destroy();
  }

  /** Control messages (strings) always travel on the primary channel; falls back cleanly if primary isn't ready. */
  send(data: Msg): void {
    if (!this.isOpen) throw new TransportError('closed');
    try {
      if (this.primary && this.primary.readyState === 'open') {
        if (typeof data === 'string') this.primary.send(data);
        else this.primary.send(data as Uint8Array<ArrayBuffer>);
      } else {
        this.dc.send(data);
      }
    } catch {
      throw new TransportError('closed');
    }
  }

  /** Binary chunk frames are load-balanced onto whichever open DataChannel lane has the lowest bufferedAmount. */
  sendBinary(data: Uint8Array): void {
    if (!this.isOpen) throw new TransportError('closed');
    const channels = this.allOpenChannels();
    if (channels.length === 0) {
      this.send(data);
      return;
    }
    let best = channels[0]!;
    for (let i = 1; i < channels.length; i++) {
      if (channels[i]!.bufferedAmount < best.bufferedAmount) best = channels[i]!;
    }
    try {
      best.send(data as Uint8Array<ArrayBuffer>);
    } catch {
      throw new TransportError('closed');
    }
  }

  onMessage(cb: (d: Msg) => void): void { this.msgCb = cb; const p = this.pending; this.pending = []; p.forEach(cb); }
  onClose(cb: () => void): void { this.closeCb = cb; }
  onMetaChange(cb: () => void): void { this.metaCb = cb; }

  drain(): Promise<void> {
    if (this.bufferedAmount <= BUFFER_LOW || !this.isOpen) return Promise.resolve();
    return new Promise((r) => {
      this.waiters.push(r);
      // Safety fallback poll in case a browser skips bufferedamountlow across multi-lane sum boundaries
      if (!this.drainPoll) {
        this.drainPoll = setInterval(() => {
          if (!this.isOpen || this.bufferedAmount <= BUFFER_LOW) this.wake();
        }, 25);
      }
    });
  }

  close(): void {
    for (const ch of this.lanes) { try { ch.close(); } catch { /* ignore */ } }
    try { this.dc.close(); } catch { /* already closed */ }
    this.closed();
  }
}

class PeerListener implements Listener {
  private peer: Peer;
  private cb: ((c: Connection) => void) | null = null;
  private errCb: ((e: TransportError) => void) | null = null;
  private queue: Connection[] = [];
  private listening = true;
  private dead = false;

  constructor(peer: Peer) {
    this.peer = peer;
    peer.on('connection', (dc: DataConnection) => {
      if (!this.listening) { dc.close(); return; }
      // The DataConnection exists before its channel is open; hand it over only once it is usable.
      const ready = () => { const c = new PeerConn(dc, null); if (this.cb) this.cb(c); else this.queue.push(c); };
      if (dc.open) ready(); else dc.on('open', ready);
    });
    // Mobile browsers drop the signalling socket in the background: re-register the same id while we still want it.
    peer.on('disconnected', () => { if (this.listening && !this.dead && !peer.destroyed) { try { peer.reconnect(); } catch { /* ignore */ } } });
    peer.on('error', (e: unknown) => { const te = mapError(e); if (te.kind !== 'peer-not-found') this.errCb?.(te); });
  }
  onConnection(cb: (c: Connection) => void): void { this.cb = cb; const q = this.queue; this.queue = []; q.forEach(cb); }
  onError(cb: (e: TransportError) => void): void { this.errCb = cb; }
  stopListening(): void { this.listening = false; try { this.peer.disconnect(); } catch { /* ignore */ } }
  resumeListening(): void {
    if (this.dead || this.peer.destroyed) return;
    this.listening = true;
    if (this.peer.disconnected) { try { this.peer.reconnect(); } catch { /* ignore */ } }
  }
  destroy(): void { this.listening = false; this.dead = true; try { this.peer.destroy(); } catch { /* ignore */ } }
}

export class PeerTransport implements Transport {
  async listen(peerId: string): Promise<Listener> {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) throw new TransportError('offline');
    const { iceServers } = await resolveIceServers();
    return new Promise((resolve, reject) => {
      const peer = newPeer(iceServers, peerId);
      const listener = new PeerListener(peer);
      let settled = false;
      const timer = setTimeout(() => settle(new TransportError('timeout', 'Signalling server did not answer')), CONNECT_TIMEOUT_MS);
      const settle = (err?: TransportError) => {
        if (settled) return;
        settled = true; clearTimeout(timer);
        if (err) { try { peer.destroy(); } catch { /* ignore */ } reject(err); } else resolve(listener);
      };
      peer.on('open', () => settle());
      peer.on('error', (e: unknown) => settle(mapError(e))); // after open, PeerListener forwards errors
    });
  }

  async connect(peerId: string, opts?: { timeoutMs?: number }): Promise<Connection> {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) throw new TransportError('offline');
    const { iceServers } = await resolveIceServers();
    return new Promise((resolve, reject) => {
      const peer = newPeer(iceServers);
      let settled = false;
      const fail = (err: TransportError) => {
        if (settled) return;
        settled = true; clearTimeout(timer);
        try { peer.destroy(); } catch { /* ignore */ }
        reject(err);
      };
      const timer = setTimeout(() => fail(new TransportError('timeout')), opts?.timeoutMs ?? CONNECT_TIMEOUT_MS);
      peer.on('error', (e: unknown) => fail(mapError(e)));
      peer.on('open', () => {
        const dc = peer.connect(peerId, { reliable: true, serialization: 'raw' });
        dc.on('error', (e: unknown) => fail(mapError(e)));
        dc.on('open', () => {
          if (settled) return;
          settled = true; clearTimeout(timer);
          resolve(new PeerConn(dc, peer));
        });
      });
    });
  }
}
