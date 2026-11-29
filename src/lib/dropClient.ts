// Client orchestrator for Mode C (Zero-Knowledge Encrypted Async Drops).
// Handles: local AES-256-GCM encryption -> direct browser-to-private-Blob upload -> expiry/burn registration,
// plus peek metadata, streamed download with live MB/s + ETA, local decryption, and instant burn/delete.
import { upload } from '@vercel/blob/client';
import type { Item } from './types.ts';
import { encryptDrop, decryptDrop, generateDropId } from './dropCrypto.ts';
import type { DropSinkFactory } from './dropCrypto.ts';
import { SpeedTracker } from './format.ts';

export type DropUploadStage = 'encrypting' | 'uploading' | 'finalizing';
export type DropDownloadStage = 'downloading' | 'decrypting';

export interface DropProgress {
  done: number;
  total: number;
  speedBps: number;
  etaSec: number | null;
}

export interface CreatedDrop {
  id: string;
  keyB64: string;
  expiresAt: number;
  maxDownloads: number;
  deleteToken: string;
  encryptedSize: number;
  pinProtected: boolean;
}

export interface DropMeta {
  id: string;
  createdAt: number;
  expiresAt: number;
  maxDownloads: number;
  downloads: number;
  remainingDownloads: number;
  encryptedSize: number;
  itemCount: number;
  pinProtected: boolean;
}

export class DropApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message?: string) {
    super(message ?? code);
    this.name = 'DropApiError';
    this.status = status;
    this.code = code;
  }
}

const API_BASE = ((import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_DROP_API_BASE ?? '').replace(/\/$/, '');

export async function createEncryptedDrop(
  items: Item[],
  opts: {
    expiresInHours: number;
    maxDownloads: number;
    pin?: string;
    onStage?: (stage: DropUploadStage) => void;
    onProgress?: (p: DropProgress) => void;
    signal?: AbortSignal;
  },
): Promise<CreatedDrop> {
  opts.onStage?.('encrypting');
  const speed = new SpeedTracker();
  speed.reset(0);

  const enc = await encryptDrop(items, {
    pin: opts.pin,
    onProgress: (done, total) => {
      const bps = speed.sample(done);
      opts.onProgress?.({ done, total, speedBps: bps, etaSec: bps >= 1024 ? Math.max(0, total - done) / bps : null });
    },
  });

  if (opts.signal?.aborted) throw new DropApiError(0, 'aborted', 'Upload cancelled');

  const id = generateDropId();
  opts.onStage?.('uploading');
  speed.reset(0);
  opts.onProgress?.({ done: 0, total: enc.encryptedSize, speedBps: 0, etaSec: null });

  const pathname = `drops/${id}/payload.hkd`;
  try {
    await upload(pathname, enc.blob, {
      access: 'private',
      contentType: 'application/octet-stream',
      handleUploadUrl: `${API_BASE}/api/drop-upload`,
      multipart: enc.encryptedSize > 4 * 1024 * 1024,
      abortSignal: opts.signal,
      onUploadProgress: ({ loaded, total }) => {
        const bps = speed.sample(loaded);
        opts.onProgress?.({
          done: loaded,
          total: total || enc.encryptedSize,
          speedBps: bps,
          etaSec: bps >= 1024 ? Math.max(0, (total || enc.encryptedSize) - loaded) / bps : null,
        });
      },
    });
  } catch (err) {
    if (opts.signal?.aborted) throw new DropApiError(0, 'aborted', 'Upload cancelled');
    throw new DropApiError(503, 'upload-failed', err instanceof Error ? err.message : 'Could not upload encrypted bundle');
  }

  opts.onStage?.('finalizing');
  const res = await fetch(`${API_BASE}/api/drop`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: opts.signal,
    body: JSON.stringify({
      id,
      expiresInHours: opts.expiresInHours,
      maxDownloads: opts.maxDownloads,
      itemCount: items.length,
      encryptedSize: enc.encryptedSize,
      pinProtected: enc.pinProtected,
    }),
  });
  const body = (await res.json().catch(() => ({}))) as { error?: string; expiresAt?: number; maxDownloads?: number; deleteToken?: string };
  if (!res.ok || !body.expiresAt || !body.deleteToken) {
    throw new DropApiError(res.status, body.error ?? 'finalize-failed', 'Could not register encrypted link');
  }

  return {
    id,
    keyB64: enc.keyB64,
    expiresAt: body.expiresAt,
    maxDownloads: body.maxDownloads ?? opts.maxDownloads,
    deleteToken: body.deleteToken,
    encryptedSize: enc.encryptedSize,
    pinProtected: enc.pinProtected,
  };
}

export async function fetchDropMeta(id: string, signal?: AbortSignal): Promise<DropMeta> {
  const res = await fetch(`${API_BASE}/api/drop?id=${encodeURIComponent(id)}`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    cache: 'no-store',
    signal,
  });
  const body = (await res.json().catch(() => ({}))) as DropMeta & { error?: string };
  if (!res.ok) {
    throw new DropApiError(res.status, body.error ?? (res.status === 410 ? 'expired' : res.status === 404 ? 'not-found' : 'unavailable'));
  }
  return body;
}

export async function downloadDropCiphertext(
  id: string,
  opts: {
    expectedSize?: number;
    onProgress?: (p: DropProgress) => void;
    signal?: AbortSignal;
  } = {},
): Promise<{ ciphertext: Uint8Array; burned: boolean; remainingDownloads: number }> {
  const res = await fetch(`${API_BASE}/api/drop?id=${encodeURIComponent(id)}&download=1`, {
    method: 'GET',
    cache: 'no-store',
    signal: opts.signal,
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new DropApiError(res.status, body.error ?? (res.status === 410 ? 'expired' : res.status === 404 ? 'not-found' : 'download-failed'));
  }

  const burned = res.headers.get('X-Hopkey-Burned') === '1';
  const remainingDownloads = Number(res.headers.get('X-Hopkey-Remaining') ?? '0');
  const contentLength = Number(res.headers.get('Content-Length') ?? '0') || (opts.expectedSize ?? 0);

  if (!res.body) {
    const ab = await res.arrayBuffer();
    return { ciphertext: new Uint8Array(ab), burned, remainingDownloads };
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  const speed = new SpeedTracker();
  speed.reset(0);
  let lastReport = 0;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.length;
    const now = Date.now();
    if (now - lastReport >= 100) {
      lastReport = now;
      const bps = speed.sample(loaded, now);
      const total = contentLength || loaded;
      opts.onProgress?.({ done: loaded, total, speedBps: bps, etaSec: bps >= 1024 ? Math.max(0, total - loaded) / bps : null });
    }
  }

  const ciphertext = new Uint8Array(loaded);
  let off = 0;
  for (const c of chunks) {
    ciphertext.set(c, off);
    off += c.length;
  }
  opts.onProgress?.({ done: loaded, total: loaded, speedBps: speed.bytesPerSec, etaSec: 0 });
  return { ciphertext, burned, remainingDownloads };
}

export async function decryptDownloadedDrop(
  ciphertext: Uint8Array,
  opts: {
    keyB64: string;
    pin?: string;
    sinkFactory?: DropSinkFactory;
    onProgress?: (p: DropProgress) => void;
  },
): Promise<Item[]> {
  const speed = new SpeedTracker();
  speed.reset(0);
  return decryptDrop(ciphertext, {
    keyB64: opts.keyB64,
    pin: opts.pin,
    sinkFactory: opts.sinkFactory,
    onProgress: (done, total) => {
      const bps = speed.sample(done);
      opts.onProgress?.({ done, total, speedBps: bps, etaSec: bps >= 1024 ? Math.max(0, total - done) / bps : null });
    },
  });
}

export async function deleteEncryptedDrop(id: string, deleteToken: string): Promise<boolean> {
  const res = await fetch(`${API_BASE}/api/drop?id=${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: { 'X-Delete-Token': deleteToken },
  });
  return res.ok;
}
