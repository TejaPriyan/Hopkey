// Vercel Node.js Function: zero-knowledge metadata, expiry enforcement, burn-after-read streaming downloads,
// and sender-authorized instant deletion for Hopkey Encrypted Async Drops.
// The server NEVER receives filenames, content, or the #fragment decryption key.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { del, get, head, list, put } from '@vercel/blob';

const DROP_ID_RE = /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{8}$/;
const MAX_ENCRYPTED_BYTES = 105 * 1024 * 1024;

interface DropMetaRecord {
  id: string;
  createdAt: number;
  expiresAt: number;
  maxDownloads: number;
  downloads: number;
  encryptedSize: number;
  itemCount: number;
  pinProtected: boolean;
  deleteTokenHash: string;
}

function metaPath(id: string): string {
  return `drops/${id}/meta.json`;
}

function payloadPath(id: string): string {
  return `drops/${id}/payload.hkd`;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function safeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch {
    return false;
  }
}

function noStoreJson(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store, max-age=0',
    },
  });
}

async function readMeta(id: string): Promise<DropMetaRecord | null> {
  try {
    const res = await get(metaPath(id), { access: 'private', useCache: false });
    if (!res || res.statusCode !== 200) return null;
    const text = await new Response(res.stream).text();
    const parsed = JSON.parse(text) as DropMetaRecord;
    if (!parsed || parsed.id !== id || typeof parsed.expiresAt !== 'number') return null;
    return parsed;
  } catch {
    return null;
  }
}

async function purgeDrop(id: string): Promise<void> {
  await del([metaPath(id), payloadPath(id)]).catch((err) => {
    console.error('[api/drop] Purge failed for', id, err instanceof Error ? err.message : String(err));
  });
}

/** Opportunistic bounded cleanup of expired drop blobs so hobby storage stays spotless. */
async function sweepExpiredDrops(): Promise<void> {
  try {
    const { blobs } = await list({ prefix: 'drops/', limit: 40 });
    const now = Date.now();
    const expiredIds: string[] = [];
    for (const b of blobs) {
      if (!b.pathname.endsWith('/meta.json')) continue;
      // Only inspect metas older than 1 hour to minimize extra origin reads
      if (now - b.uploadedAt.getTime() < 60 * 60 * 1000) continue;
      const m = /^drops\/([23456789ABCDEFGHJKMNPQRSTUVWXYZ]{8})\/meta\.json$/.exec(b.pathname);
      if (!m) continue;
      const meta = await readMeta(m[1]!);
      if (meta && (now > meta.expiresAt || meta.downloads >= meta.maxDownloads)) {
        expiredIds.push(m[1]!);
      }
      if (expiredIds.length >= 10) break;
    }
    if (expiredIds.length > 0) {
      const paths = expiredIds.flatMap((id) => [metaPath(id), payloadPath(id)]);
      await del(paths);
    }
  } catch (err) {
    console.error('[api/drop] Opportunistic sweep error:', err instanceof Error ? err.message : String(err));
  }
}

export async function POST(request: Request): Promise<Response> {
  if (!process.env.BLOB_READ_WRITE_TOKEN) {
    return noStoreJson({ error: 'storage-unconfigured' }, 503);
  }

  let raw: Record<string, unknown>;
  try {
    raw = (await request.json()) as Record<string, unknown>;
  } catch {
    return noStoreJson({ error: 'bad-request' }, 400);
  }

  const id = typeof raw.id === 'string' ? raw.id.toUpperCase() : '';
  if (!DROP_ID_RE.test(id)) return noStoreJson({ error: 'invalid-id' }, 400);

  const expiresInHours = typeof raw.expiresInHours === 'number' && Number.isFinite(raw.expiresInHours)
    ? Math.max(1, Math.min(24, Math.round(raw.expiresInHours)))
    : 24;
  const maxDownloads = typeof raw.maxDownloads === 'number' && Number.isInteger(raw.maxDownloads)
    ? Math.max(1, Math.min(10, raw.maxDownloads))
    : 1;
  const itemCount = typeof raw.itemCount === 'number' && Number.isInteger(raw.itemCount)
    ? Math.max(1, Math.min(20, raw.itemCount))
    : 1;
  const pinProtected = Boolean(raw.pinProtected);

  try {
    const blobInfo = await head(payloadPath(id));
    if (!blobInfo || blobInfo.size <= 0 || blobInfo.size > MAX_ENCRYPTED_BYTES) {
      return noStoreJson({ error: 'payload-missing' }, 400);
    }

    const now = Date.now();
    const expiresAt = now + expiresInHours * 60 * 60 * 1000;
    const deleteToken = randomBytes(16).toString('hex');
    const record: DropMetaRecord = {
      id,
      createdAt: now,
      expiresAt,
      maxDownloads,
      downloads: 0,
      encryptedSize: blobInfo.size,
      itemCount,
      pinProtected,
      deleteTokenHash: sha256Hex(deleteToken),
    };

    await put(metaPath(id), JSON.stringify(record), {
      access: 'private',
      contentType: 'application/json',
      addRandomSuffix: false,
      allowOverwrite: false,
      ttlDays: 1,
    });

    // Trigger lightweight expiry sweep without delaying the sender's response
    void sweepExpiredDrops();

    return noStoreJson({ ok: true, id, expiresAt, maxDownloads, deleteToken }, 201);
  } catch (err) {
    console.error('[api/drop] POST failed:', err instanceof Error ? err.message : String(err));
    return noStoreJson({ error: 'register-failed' }, 500);
  }
}

export async function GET(request: Request): Promise<Response> {
  if (!process.env.BLOB_READ_WRITE_TOKEN) {
    return noStoreJson({ error: 'storage-unconfigured' }, 503);
  }

  const url = new URL(request.url);
  const id = (url.searchParams.get('id') ?? '').toUpperCase();
  const isDownload = url.searchParams.get('download') === '1';

  if (!DROP_ID_RE.test(id)) return noStoreJson({ error: 'invalid-id' }, 400);

  const meta = await readMeta(id);
  if (!meta) return noStoreJson({ error: 'not-found' }, 404);

  const now = Date.now();
  if (now > meta.expiresAt || meta.downloads >= meta.maxDownloads) {
    await purgeDrop(id);
    return noStoreJson({ error: 'expired' }, 410);
  }

  // Metadata peek only (does not consume a download slot)
  if (!isDownload) {
    return noStoreJson({
      id: meta.id,
      createdAt: meta.createdAt,
      expiresAt: meta.expiresAt,
      maxDownloads: meta.maxDownloads,
      downloads: meta.downloads,
      remainingDownloads: Math.max(0, meta.maxDownloads - meta.downloads),
      encryptedSize: meta.encryptedSize,
      itemCount: meta.itemCount,
      pinProtected: meta.pinProtected,
    });
  }

  // Claim & stream encrypted payload
  try {
    const payload = await get(payloadPath(id), { access: 'private', useCache: false });
    if (!payload || payload.statusCode !== 200) {
      await purgeDrop(id);
      return noStoreJson({ error: 'not-found' }, 404);
    }

    const nextDownloads = meta.downloads + 1;
    const isFinalDownload = nextDownloads >= meta.maxDownloads;
    const remaining = Math.max(0, meta.maxDownloads - nextDownloads);

    if (isFinalDownload) {
      // Delete meta.json BEFORE streaming so no second caller can ever claim this burned drop
      await del(metaPath(id)).catch((err) => {
        console.error('[api/drop] Failed deleting meta on burn:', err instanceof Error ? err.message : String(err));
      });
    } else {
      const updated: DropMetaRecord = { ...meta, downloads: nextDownloads };
      await put(metaPath(id), JSON.stringify(updated), {
        access: 'private',
        contentType: 'application/json',
        addRandomSuffix: false,
        allowOverwrite: true,
        ttlDays: 1,
      });
    }

    const reader = payload.stream.getReader();
    const bodyStream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            if (isFinalDownload) {
              await del(payloadPath(id)).catch((err) => {
                console.error('[api/drop] Failed burning payload after stream:', err instanceof Error ? err.message : String(err));
              });
            }
            controller.close();
            return;
          }
          if (value && value.byteLength > 0) controller.enqueue(value);
        } catch (err) {
          console.error('[api/drop] Payload stream read error:', err instanceof Error ? err.message : String(err));
          controller.error(err);
        }
      },
      cancel() {
        void reader.cancel().catch(() => undefined);
      },
    });

    const sizeHeader = payload.blob.size || meta.encryptedSize;
    return new Response(bodyStream, {
      status: 200,
      headers: {
        'Content-Type': 'application/octet-stream',
        ...(sizeHeader > 0 ? { 'Content-Length': String(sizeHeader) } : {}),
        'Cache-Control': 'no-store, max-age=0',
        'X-Hopkey-Burned': isFinalDownload ? '1' : '0',
        'X-Hopkey-Remaining': String(remaining),
      },
    });
  } catch (err) {
    console.error('[api/drop] Download failed:', err instanceof Error ? err.message : String(err));
    return noStoreJson({ error: 'download-failed' }, 500);
  }
}

export async function DELETE(request: Request): Promise<Response> {
  if (!process.env.BLOB_READ_WRITE_TOKEN) {
    return noStoreJson({ error: 'storage-unconfigured' }, 503);
  }

  const url = new URL(request.url);
  const id = (url.searchParams.get('id') ?? '').toUpperCase();
  const token = (request.headers.get('X-Delete-Token') ?? '').trim();

  if (!DROP_ID_RE.test(id) || !/^[0-9a-f]{32}$/.test(token)) {
    return noStoreJson({ error: 'invalid-request' }, 400);
  }

  const meta = await readMeta(id);
  if (!meta) return noStoreJson({ ok: true, deleted: true }, 200);

  if (!safeEqualHex(sha256Hex(token), meta.deleteTokenHash)) {
    return noStoreJson({ error: 'unauthorized' }, 403);
  }

  await purgeDrop(id);
  return noStoreJson({ ok: true, deleted: true }, 200);
}
