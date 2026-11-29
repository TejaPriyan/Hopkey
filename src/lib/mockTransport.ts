// In-memory Transport for unit tests: ordered delivery, optional multi-lane jitter, simulated buffering/backpressure, loss of connection, tampering.
import type { Connection, ConnectionRoute, Listener, Msg, Transport } from './transport.ts';
import { TransportError } from './transport.ts';
import { BUFFER_LOW, CHUNK_SIZE, CONNECT_TIMEOUT_MS } from './config.ts';

interface Job { run: () => void; bytes: number }

export class MockNetwork {
  listeners = new Map<string, MockListener>();
  offline = false;
  blackhole = false; // connect() hangs until its timeout
  bytesPerTick = Infinity; // throttle to exercise backpressure
  maxBuffered = 0;
  route: ConnectionRoute = 'direct';
  maxChunkSize = CHUNK_SIZE;
  /** When true, binary frames sent via sendBinary() are interleaved out-of-order to simulate 4 parallel SCTP lanes. */
  simulateParallelJitter = false;
  tamper: ((d: Uint8Array) => Uint8Array) | null = null; // corrupt binary messages in flight
  private queue: Job[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private n = 0;

  enqueue(run: () => void, bytes: number): void {
    this.queue.push({ run, bytes });
    if (!this.timer) this.timer = setTimeout(() => this.pump(), 0);
  }
  private pump(): void {
    this.timer = null;
    let budget = this.bytesPerTick;
    while (this.queue.length) {
      const job = this.queue[0]!;
      if (job.bytes > budget && budget !== this.bytesPerTick) break;
      budget -= job.bytes;
      this.queue.shift();
      job.run();
    }
    if (this.queue.length) this.timer = setTimeout(() => this.pump(), 0);
  }
  nextId(): string { return `client-${++this.n}`; }
  transport(): Transport { return new MockTransport(this); }
}

class MockConn implements Connection {
  remoteId: string;
  isOpen = true;
  bufferedAmount = 0;
  laneCount = 1;
  peer!: MockConn;
  private net: MockNetwork;
  private msgCb: ((d: Msg) => void) | null = null;
  private closeCb: (() => void) | null = null;
  private metaCb: (() => void) | null = null;
  private pending: Msg[] = [];
  private waiters: (() => void)[] = [];
  private jitterHold: { run: () => void; bytes: number }[] = [];

  constructor(net: MockNetwork, remoteId: string) { this.net = net; this.remoteId = remoteId; }

  get route(): ConnectionRoute { return this.net.route; }
  get maxChunkSize(): number { return this.net.maxChunkSize; }

  enableParallelLanes(count: number): void {
    this.laneCount = Math.max(1, count);
    if (this.peer) {
      this.peer.laneCount = this.laneCount;
      this.peer.metaCb?.();
    }
    this.metaCb?.();
  }

  private flushJitter(): void {
    if (this.jitterHold.length === 0) return;
    // Deliver held binary frames in reversed order to genuinely exercise out-of-order lane reassembly
    const batch = this.jitterHold.reverse();
    this.jitterHold = [];
    for (const j of batch) this.net.enqueue(j.run, j.bytes);
  }

  send(data: Msg): void {
    if (!this.isOpen) throw new TransportError('closed');
    this.flushJitter();
    const bytes = data.length;
    const copy = typeof data === 'string' ? data : data.slice();
    this.bufferedAmount += bytes;
    this.net.maxBuffered = Math.max(this.net.maxBuffered, this.bufferedAmount);
    this.net.enqueue(() => {
      this.bufferedAmount -= bytes;
      if (this.bufferedAmount <= BUFFER_LOW) { const w = this.waiters; this.waiters = []; w.forEach((f) => f()); }
      if (this.peer.isOpen) this.peer.deliver(typeof copy !== 'string' && this.net.tamper ? this.net.tamper(copy) : copy);
    }, bytes);
  }

  sendBinary(data: Uint8Array): void {
    if (!this.net.simulateParallelJitter || this.laneCount <= 1) {
      this.send(data);
      return;
    }
    if (!this.isOpen) throw new TransportError('closed');
    const bytes = data.length;
    const copy = data.slice();
    this.bufferedAmount += bytes;
    this.net.maxBuffered = Math.max(this.net.maxBuffered, this.bufferedAmount);
    this.jitterHold.push({
      bytes,
      run: () => {
        this.bufferedAmount -= bytes;
        if (this.bufferedAmount <= BUFFER_LOW) { const w = this.waiters; this.waiters = []; w.forEach((f) => f()); }
        if (this.peer.isOpen) this.peer.deliver(this.net.tamper ? this.net.tamper(copy) : copy);
      },
    });
    if (this.jitterHold.length >= this.laneCount) this.flushJitter();
  }

  deliver(d: Msg): void { if (this.msgCb) this.msgCb(d); else this.pending.push(d); }
  onMessage(cb: (d: Msg) => void): void { this.msgCb = cb; const p = this.pending; this.pending = []; p.forEach(cb); }
  onClose(cb: () => void): void { this.closeCb = cb; }
  onMetaChange(cb: () => void): void { this.metaCb = cb; }
  drain(): Promise<void> {
    this.flushJitter();
    return this.bufferedAmount <= BUFFER_LOW || !this.isOpen ? Promise.resolve() : new Promise((r) => this.waiters.push(r));
  }
  close(): void {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.jitterHold = [];
    this.net.enqueue(() => {
      this.waiters.forEach((f) => f());
      this.closeCb?.();
      if (this.peer.isOpen) { this.peer.isOpen = false; this.peer.closeCb?.(); }
    }, 0);
  }
}

class MockListener implements Listener {
  private cb: ((c: Connection) => void) | null = null;
  private queue: Connection[] = [];
  conns: MockConn[] = [];
  private net: MockNetwork;
  private id: string;
  constructor(net: MockNetwork, id: string) { this.net = net; this.id = id; }
  accept(c: MockConn): void { this.conns.push(c); if (this.cb) this.cb(c); else this.queue.push(c); }
  onConnection(cb: (c: Connection) => void): void { this.cb = cb; const q = this.queue; this.queue = []; q.forEach(cb); }
  stopListening(): void { if (this.net.listeners.get(this.id) === this) this.net.listeners.delete(this.id); }
  resumeListening(): void { this.net.listeners.set(this.id, this); }
  destroy(): void { this.stopListening(); this.conns.forEach((c) => c.close()); }
}

class MockTransport implements Transport {
  private net: MockNetwork;
  constructor(net: MockNetwork) { this.net = net; }
  async listen(peerId: string): Promise<Listener> {
    if (this.net.offline) throw new TransportError('offline');
    if (this.net.listeners.has(peerId)) throw new TransportError('id-taken');
    const l = new MockListener(this.net, peerId);
    this.net.listeners.set(peerId, l);
    return l;
  }
  async connect(peerId: string, opts?: { timeoutMs?: number }): Promise<Connection> {
    if (this.net.offline) throw new TransportError('offline');
    if (this.net.blackhole) {
      await new Promise((_, rej) => setTimeout(() => rej(new TransportError('timeout')), opts?.timeoutMs ?? CONNECT_TIMEOUT_MS));
    }
    const l = this.net.listeners.get(peerId);
    if (!l) throw new TransportError('peer-not-found');
    const client = new MockConn(this.net, peerId);
    const server = new MockConn(this.net, this.net.nextId());
    client.peer = server; server.peer = client;
    this.net.enqueue(() => l.accept(server), 0);
    return client;
  }
}
