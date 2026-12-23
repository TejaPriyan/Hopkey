import { describe, expect, it } from 'vitest';
import { MockNetwork } from './mockTransport.ts';
import { SenderHost } from './senderHost.ts';
import type { HostSnapshot } from './senderHost.ts';
import { ReceiverSession } from './sessions.ts';
import { FsSink } from './chunker.ts';
import type { WritableLike } from './chunker.ts';
import { BlockSha256 } from './sha256.ts';
import { HASH_BLOCK_BYTES, PARALLEL_LANES } from './config.ts';
import { SpeedTracker, formatEta, formatSpeed, routeBadge } from './format.ts';
import { fileItem } from './items.ts';
import { blobBytes } from './bytes.ts';
import { peerIdFor } from './code.ts';
import { fileOf, randomData, seededRandom, waitFor } from './testUtils.ts';

describe('Phase 1 high-speed + global reliability upgrades', () => {
  it('reassembles a multi-block (>4 MB) file over 4 parallel lanes with out-of-order jitter', async () => {
    const net = new MockNetwork();
    net.simulateParallelJitter = true;
    net.route = 'relay';
    const data = randomData(HASH_BLOCK_BYTES + 700_000, seededRandom(42)); // ~4.9 MB (spans 2 blocks)
    let snap: HostSnapshot | null = null;
    const host = new SenderHost(net.transport(), [fileItem(fileOf(data, 'video.mp4'))], {}, (s) => (snap = s));
    await host.start();

    const conn = await net.transport().connect(peerIdFor(snap!.code!));
    const rx = new ReceiverSession(conn, {}, () => undefined);
    rx.start();

    await waitFor(() => snap!.status === 'connected', 3000);
    host.approve(snap!.sessions[0]!.id);
    await waitFor(() => rx.state === 'review', 3000);
    await rx.accept();
    await waitFor(() => rx.state === 'done', 10_000, 'parallel jitter done');
    await waitFor(() => snap!.status === 'done', 5000);

    expect(rx.lanes).toBe(PARALLEL_LANES);
    expect(rx.route).toBe('relay');
    const out = await blobBytes(rx.items[0]!.blob!);
    expect(out.length).toBe(data.length);
    expect(out.every((v, i) => v === data[i])).toBe(true);
    expect(snap!.allOk).toBe(true);
  });

  it('automatically reconnects and resumes a dropped multi-block transfer without re-sending verified blocks', async () => {
    const net = new MockNetwork();
    net.bytesPerTick = 128 * 1024;
    const data = randomData(HASH_BLOCK_BYTES + 1_500_000, seededRandom(99)); // ~5.7 MB
    let snap: HostSnapshot | null = null;
    const host = new SenderHost(net.transport(), [fileItem(fileOf(data, 'archive.zip'))], {}, (s) => (snap = s));
    await host.start();
    const code = snap!.code!;

    const firstConn = await net.transport().connect(peerIdFor(code));
    const rx = new ReceiverSession(
      firstConn,
      { reconnect: () => net.transport().connect(peerIdFor(code)) },
      () => undefined,
    );
    rx.start();

    await waitFor(() => snap!.status === 'connected', 3000);
    host.approve(snap!.sessions[0]!.id);
    await waitFor(() => rx.state === 'review', 3000);
    await rx.accept();

    // Wait until Block 0 (4 MB) is committed + partial Block 1 is in flight, then drop the link abruptly!
    await waitFor(() => rx.received >= HASH_BLOCK_BYTES + 256 * 1024, 15_000, 'past first 4 MB block');
    firstConn.close();

    // While resuming, an unauthorized stranger without the resumeToken must still be rejected as 'full'
    await waitFor(() => rx.state === 'reconnecting' || rx.resumedCount > 0, 5000);
    if (net.listeners.has(peerIdFor(code))) {
      const strangerConn = await net.transport().connect(peerIdFor(code));
      const stranger = new ReceiverSession(strangerConn, {}, () => undefined);
      stranger.start();
      await waitFor(() => stranger.state === 'rejected', 3000, 'stranger rejected');
      expect(stranger.error).toBe('full');
    }

    // Legitimate receiver auto-reconnects and completes from the 4 MB checkpoint!
    await waitFor(() => rx.state === 'done', 20_000, 'auto-resumed transfer done');
    await waitFor(() => snap!.status === 'done', 5000);

    expect(rx.resumedCount).toBeGreaterThanOrEqual(1);
    const activeSenderSession = snap!.sessions.find((s) => s.state === 'done');
    expect(activeSenderSession?.resumedFrom).toBe(HASH_BLOCK_BYTES);

    const out = await blobBytes(rx.items[0]!.blob!);
    expect(out.length).toBe(data.length);
    expect(out.every((v, i) => v === data[i])).toBe(true);
  }, 20_000);

  it('coalesces small writes into large sequential batches in FsSink', async () => {
    const writes: number[] = [];
    let closed = false;
    const fakeWritable: WritableLike = {
      async write(d: Uint8Array) { writes.push(d.length); },
      async close() { closed = true; },
      async abort() { /* noop */ },
    };
    const sink = new FsSink(fakeWritable, 'big.bin', 1024 * 1024); // 1 MB flush threshold
    const chunk = new Uint8Array(64 * 1024); // 64 KB chunks
    for (let i = 0; i < 40; i++) await sink.write(chunk); // 2.5 MB across 40 writes
    const res = await sink.close();

    expect(closed).toBe(true);
    expect(res.savedTo).toBe('big.bin');
    // 40 x 64 KB = 2.5 MB coalesced into just 3 disk writes (1 MB + 1 MB + 0.5 MB)
    expect(writes.length).toBe(3);
    expect(writes.reduce((a, b) => a + b, 0)).toBe(40 * 64 * 1024);
  });

  it('BlockSha256 produces deterministic root digests and supports tail hashing on resume', async () => {
    const data = randomData(150_000, seededRandom(7));
    const a = new BlockSha256(64 * 1024);
    await a.update(data.subarray(0, 64 * 1024));
    await a.update(data.subarray(64 * 1024));
    const fullHex = await a.finalizeHex(0);

    const b = new BlockSha256(64 * 1024);
    for (let o = 0; o < data.length; o += 10_000) await b.update(data.subarray(o, Math.min(data.length, o + 10_000)));
    expect(await b.finalizeHex(0)).toBe(fullHex);

    // Tail digest starting from block 1 matches fresh hasher fed from byte 65536 onward
    const c = new BlockSha256(64 * 1024);
    await c.update(data);
    const tailFromFull = await c.finalizeHex(1);

    const d = new BlockSha256(64 * 1024);
    await d.update(data.subarray(64 * 1024));
    expect(await d.finalizeHex(0)).toBe(tailFromFull);
  });

  it('tracks smoothed speed, ETA, and connection route badges', () => {
    const tracker = new SpeedTracker();
    tracker.reset(0, 1000);
    expect(tracker.sample(1024 * 1024, 1500)).toBeCloseTo(2 * 1024 * 1024, -2);
    expect(formatSpeed(15.5 * 1024 * 1024)).toBe('15.5 MB/s');
    expect(formatEta(100 * 1024 * 1024, 10 * 1024 * 1024)).toBe('10 s');
    expect(routeBadge('lan', 4)?.label).toBe('Direct LAN · 4× streams');
    expect(routeBadge('relay', 4)?.label).toBe('Encrypted Global Relay · 4× streams');
    expect(routeBadge('direct', 1)?.label).toBe('Direct P2P');
  });
});
