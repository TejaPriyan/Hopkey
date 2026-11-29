// Zero-knowledge streaming chunked AES-256-GCM container ("HKD1") for Encrypted Async Drops.
// - Random 256-bit key lives ONLY in the URL #fragment (browsers never send #fragment to servers).
// - Optional 4-digit PIN mixes into the key via PBKDF2-SHA256 (150k iters) + HKDF-SHA256.
// - Manifest (all filenames, MIME types, text notes, links) AND file bytes are encrypted in 4 MB AEAD chunks
//   with per-frame derived nonces and AAD binding header + frameIndex + isFinal (prevents reordering/truncation).
import type { Item, ItemKind } from './types.ts';
import type { ChunkSink } from './chunker.ts';
import { BlobSink } from './chunker.ts';
import {
  CODE_ALPHABET, DROP_CHUNK_BYTES, DROP_ID_LENGTH, DROP_MAX_BYTES,
  MAX_ITEMS, MAX_TEXT_BYTES, PBKDF2_ITERATIONS,
} from './config.ts';
import { asSource, blobOf, concat, fromUtf8, getU32, putU32, randomBytes, utf8 } from './bytes.ts';
import { newId, safeBlobType, totalBytes } from './items.ts';
import { parseHttpUrl, sanitizeFilename } from './sanitize.ts';

const MAGIC = new Uint8Array([0x48, 0x4b, 0x44, 0x31]); // "HKD1"
const VERSION = 1;
const FLAG_PIN = 1;
const SALT_LEN = 16;
const NONCE_LEN = 12;
const PREAMBLE_LEN = 4 + 1 + 1 + SALT_LEN + NONCE_LEN + 4 + 4; // 42 bytes
const KINDS: ReadonlySet<string> = new Set(['text', 'link', 'image', 'file']);

export type DropCryptoErrorCode = 'bad-key' | 'pin-required' | 'bad-pin' | 'corrupt' | 'too-large' | 'unsupported';

export class DropCryptoError extends Error {
  code: DropCryptoErrorCode;
  constructor(code: DropCryptoErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'DropCryptoError';
    this.code = code;
  }
}

export function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(str: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(str)) return null;
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (str.length % 4)) % 4);
  try {
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

export function generateDropKey(): string {
  return toBase64Url(randomBytes(32));
}

export function generateDropId(rand: (n: number) => Uint8Array = randomBytes): string {
  const n = CODE_ALPHABET.length;
  const limit = 256 - (256 % n);
  let out = '';
  while (out.length < DROP_ID_LENGTH) {
    for (const b of rand(DROP_ID_LENGTH * 2)) {
      if (b < limit && out.length < DROP_ID_LENGTH) out += CODE_ALPHABET[b % n];
    }
  }
  return out;
}

export function normalizeDropId(input: string): string {
  let out = '';
  for (const ch of input.toUpperCase()) if (CODE_ALPHABET.includes(ch)) out += ch;
  return out.slice(0, DROP_ID_LENGTH);
}

export function isValidDropId(id: string): boolean {
  return id.length === DROP_ID_LENGTH && [...id].every((ch) => CODE_ALPHABET.includes(ch));
}

function deriveNonce(baseNonce: Uint8Array, frameIndex: number): Uint8Array {
  const iv = baseNonce.slice();
  const hi = Math.floor(frameIndex / 0x100000000);
  const lo = frameIndex >>> 0;
  iv[4] = iv[4]! ^ ((hi >>> 24) & 255);
  iv[5] = iv[5]! ^ ((hi >>> 16) & 255);
  iv[6] = iv[6]! ^ ((hi >>> 8) & 255);
  iv[7] = iv[7]! ^ (hi & 255);
  iv[8] = iv[8]! ^ ((lo >>> 24) & 255);
  iv[9] = iv[9]! ^ ((lo >>> 16) & 255);
  iv[10] = iv[10]! ^ ((lo >>> 8) & 255);
  iv[11] = iv[11]! ^ (lo & 255);
  return iv;
}

function chunkAad(preamble: Uint8Array, frameIndex: number, isFinal: boolean): Uint8Array {
  const out = new Uint8Array(preamble.length + 5);
  out.set(preamble, 0);
  putU32(out, preamble.length, frameIndex);
  out[preamble.length + 4] = isFinal ? 1 : 0;
  return out;
}

async function deriveAesKey(masterKeyBytes: Uint8Array, salt: Uint8Array, pin?: string): Promise<CryptoKey> {
  let ikm = masterKeyBytes;
  let info = 'hopkey-drop-v1';
  if (pin !== undefined) {
    const pinMat = await crypto.subtle.importKey('raw', asSource(utf8(pin.normalize('NFKC'))), 'PBKDF2', false, ['deriveBits']);
    const pinBits = new Uint8Array(
      await crypto.subtle.deriveBits(
        { name: 'PBKDF2', salt: asSource(salt), iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
        pinMat,
        256,
      ),
    );
    ikm = concat([masterKeyBytes, pinBits]);
    info = 'hopkey-drop-v1-pin';
  }
  const hkdfMat = await crypto.subtle.importKey('raw', asSource(ikm), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: asSource(salt), info: asSource(utf8(info)) },
    hkdfMat,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

interface DropManifestEntry {
  k: ItemKind;
  n: string;
  m: string;
  s: number;
  t?: string;
}

export interface DropHeader {
  version: number;
  pinProtected: boolean;
  salt: Uint8Array;
  baseNonce: Uint8Array;
  chunkSize: number;
  encManifestLen: number;
}

export function peekDropHeader(bytes: Uint8Array): DropHeader | null {
  if (bytes.length < PREAMBLE_LEN) return null;
  for (let i = 0; i < 4; i++) if (bytes[i] !== MAGIC[i]) return null;
  const version = bytes[4]!;
  if (version !== VERSION) return null;
  const flags = bytes[5]!;
  const salt = bytes.subarray(6, 6 + SALT_LEN);
  const baseNonce = bytes.subarray(6 + SALT_LEN, 6 + SALT_LEN + NONCE_LEN);
  const chunkSize = getU32(bytes, 6 + SALT_LEN + NONCE_LEN);
  const encManifestLen = getU32(bytes, 6 + SALT_LEN + NONCE_LEN + 4);
  if (chunkSize < 1024 || chunkSize > 16 * 1024 * 1024) return null;
  if (encManifestLen < 17 || PREAMBLE_LEN + encManifestLen > bytes.length) return null;
  return { version, pinProtected: Boolean(flags & FLAG_PIN), salt, baseNonce, chunkSize, encManifestLen };
}

export interface EncryptedDropResult {
  blob: Blob;
  keyB64: string;
  encryptedSize: number;
  rawSize: number;
  pinProtected: boolean;
}

/**
 * Encrypts items locally into an HKD1 chunked AES-256-GCM Blob.
 * Reads binary files in bounded 4 MB chunks to keep RAM footprint low.
 */
export async function encryptDrop(
  items: Item[],
  opts: { pin?: string; chunkSize?: number; onProgress?: (done: number, total: number) => void } = {},
): Promise<EncryptedDropResult> {
  if (items.length === 0 || items.length > MAX_ITEMS) throw new DropCryptoError('corrupt', 'Invalid item count');
  const rawSize = totalBytes(items);
  if (rawSize > DROP_MAX_BYTES) throw new DropCryptoError('too-large', 'Drop exceeds maximum allowed size');

  const chunkSize = opts.chunkSize ?? DROP_CHUNK_BYTES;
  const masterKey = randomBytes(32);
  const keyB64 = toBase64Url(masterKey);
  const salt = randomBytes(SALT_LEN);
  const baseNonce = randomBytes(NONCE_LEN);
  const pinProtected = Boolean(opts.pin && opts.pin.length > 0);
  const aesKey = await deriveAesKey(masterKey, salt, pinProtected ? opts.pin : undefined);

  const manifestEntries: DropManifestEntry[] = items.map((it) => {
    if (it.kind === 'text' || it.kind === 'link') {
      const text = it.text ?? '';
      return { k: it.kind, n: it.name, m: it.mime, s: utf8(text).length, t: text };
    }
    return { k: it.kind, n: it.name, m: it.mime, s: it.blob?.size ?? it.size };
  });
  const manifestPlain = utf8(JSON.stringify({ v: 1, items: manifestEntries }));

  // Build preamble (encManifestLen is manifestPlain.length + 16-byte GCM tag)
  const encManifestLen = manifestPlain.length + 16;
  const preamble = new Uint8Array(PREAMBLE_LEN);
  preamble.set(MAGIC, 0);
  preamble[4] = VERSION;
  preamble[5] = pinProtected ? FLAG_PIN : 0;
  preamble.set(salt, 6);
  preamble.set(baseNonce, 6 + SALT_LEN);
  putU32(preamble, 6 + SALT_LEN + NONCE_LEN, chunkSize);
  putU32(preamble, 6 + SALT_LEN + NONCE_LEN + 4, encManifestLen);

  // Frame 0: encrypted manifest (all filenames, text & links stay 100% private)
  const encManifest = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: asSource(deriveNonce(baseNonce, 0)), additionalData: asSource(preamble) },
      aesKey,
      asSource(manifestPlain),
    ),
  );

  const parts: Uint8Array[] = [preamble, encManifest];
  let encryptedSize = preamble.length + encManifest.length;

  // Binary item body bytes streamed in bounded `chunkSize` (4 MB) frames
  const binaryItems = items.filter((it) => it.kind === 'image' || it.kind === 'file');
  const totalBinary = binaryItems.reduce((n, it) => n + (it.blob?.size ?? 0), 0);
  opts.onProgress?.(0, Math.max(1, totalBinary));

  if (totalBinary > 0) {
    let frameIndex = 1;
    let encryptedPlainBytes = 0;
    let fileIdx = 0;
    let fileOff = 0;

    while (encryptedPlainBytes < totalBinary) {
      const targetLen = Math.min(chunkSize, totalBinary - encryptedPlainBytes);
      const buf = new Uint8Array(targetLen);
      let filled = 0;

      while (filled < targetLen && fileIdx < binaryItems.length) {
        const blob = binaryItems[fileIdx]!.blob!;
        const avail = blob.size - fileOff;
        if (avail <= 0) {
          fileIdx++;
          fileOff = 0;
          continue;
        }
        const take = Math.min(targetLen - filled, avail);
        const sliceBytes = new Uint8Array(await blob.slice(fileOff, fileOff + take).arrayBuffer());
        buf.set(sliceBytes, filled);
        filled += take;
        fileOff += take;
        if (fileOff >= blob.size) {
          fileIdx++;
          fileOff = 0;
        }
      }

      encryptedPlainBytes += filled;
      const isFinal = encryptedPlainBytes >= totalBinary;
      const aad = chunkAad(preamble, frameIndex, isFinal);
      const cipher = new Uint8Array(
        await crypto.subtle.encrypt(
          { name: 'AES-GCM', iv: asSource(deriveNonce(baseNonce, frameIndex)), additionalData: asSource(aad) },
          aesKey,
          asSource(buf),
        ),
      );
      const lenPrefix = new Uint8Array(4);
      putU32(lenPrefix, 0, cipher.length);
      parts.push(lenPrefix, cipher);
      encryptedSize += 4 + cipher.length;
      frameIndex++;
      opts.onProgress?.(encryptedPlainBytes, totalBinary);
    }
  } else {
    opts.onProgress?.(1, 1);
  }

  return {
    blob: blobOf(parts, 'application/octet-stream'),
    keyB64,
    encryptedSize,
    rawSize,
    pinProtected,
  };
}

export type DropSinkFactory = (meta: { kind: 'image' | 'file'; name: string; mime: string; size: number }) => Promise<ChunkSink>;

export async function decryptDrop(
  encrypted: Uint8Array,
  opts: {
    keyB64: string;
    pin?: string;
    sinkFactory?: DropSinkFactory;
    onProgress?: (done: number, total: number) => void;
  },
): Promise<Item[]> {
  const header = peekDropHeader(encrypted);
  if (!header) throw new DropCryptoError('corrupt', 'Unrecognized or damaged drop format');
  const masterKey = fromBase64Url(opts.keyB64.trim());
  if (!masterKey || masterKey.length !== 32) throw new DropCryptoError('bad-key', 'Missing or invalid decryption key');
  if (header.pinProtected && (!opts.pin || opts.pin.length === 0)) {
    throw new DropCryptoError('pin-required', 'A 4-digit PIN is required to unlock this drop');
  }

  const preamble = encrypted.subarray(0, PREAMBLE_LEN);
  const aesKey = await deriveAesKey(masterKey, header.salt, header.pinProtected ? opts.pin : undefined);

  // Decrypt Frame 0: manifest
  const encManifest = encrypted.subarray(PREAMBLE_LEN, PREAMBLE_LEN + header.encManifestLen);
  let manifestPlain: Uint8Array;
  try {
    manifestPlain = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: asSource(deriveNonce(header.baseNonce, 0)), additionalData: asSource(preamble) },
        aesKey,
        asSource(encManifest),
      ),
    );
  } catch {
    throw new DropCryptoError(header.pinProtected ? 'bad-pin' : 'bad-key');
  }

  let parsed: { v?: unknown; items?: unknown };
  try { parsed = JSON.parse(fromUtf8(manifestPlain)); } catch { throw new DropCryptoError('corrupt'); }
  if (parsed.v !== 1 || !Array.isArray(parsed.items) || parsed.items.length === 0 || parsed.items.length > MAX_ITEMS) {
    throw new DropCryptoError('corrupt');
  }

  const entries: DropManifestEntry[] = [];
  let totalBinary = 0;
  for (const raw of parsed.items as Record<string, unknown>[]) {
    if (!raw || typeof raw !== 'object' || typeof raw.k !== 'string' || !KINDS.has(raw.k)) throw new DropCryptoError('corrupt');
    const kind = raw.k as ItemKind;
    const size = raw.s;
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) throw new DropCryptoError('corrupt');
    if (kind === 'text' || kind === 'link') {
      if (typeof raw.t !== 'string' || utf8(raw.t).length > MAX_TEXT_BYTES) throw new DropCryptoError('corrupt');
      if (kind === 'link' && !parseHttpUrl(raw.t)) throw new DropCryptoError('corrupt');
      entries.push({ k: kind, n: kind === 'link' ? 'Link' : 'Text', m: kind === 'link' ? 'text/uri-list' : 'text/plain', s: size, t: raw.t });
    } else {
      totalBinary += size;
      if (totalBinary > DROP_MAX_BYTES) throw new DropCryptoError('too-large');
      entries.push({
        k: kind,
        n: sanitizeFilename(raw.n, kind),
        m: typeof raw.m === 'string' ? raw.m.slice(0, 100) : 'application/octet-stream',
        s: size,
      });
    }
  }

  // Open sinks for binary items
  interface OpenSlot { entry: DropManifestEntry; sink: ChunkSink; written: number }
  const binarySlots: OpenSlot[] = [];
  const binaryEntryIndices: number[] = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    if (e.k === 'image' || e.k === 'file') {
      const sink = opts.sinkFactory
        ? await opts.sinkFactory({ kind: e.k, name: e.n, mime: e.m, size: e.s })
        : new BlobSink(safeBlobType(e.k, e.m));
      binarySlots.push({ entry: e, sink, written: 0 });
      binaryEntryIndices.push(i);
    }
  }

  let off = PREAMBLE_LEN + header.encManifestLen;
  let decryptedBytes = 0;
  let slotIdx = 0;
  let frameIndex = 1;
  opts.onProgress?.(0, Math.max(1, totalBinary));

  try {
    if (totalBinary === 0) {
      if (off !== encrypted.length) throw new DropCryptoError('corrupt');
    } else {
      while (off < encrypted.length) {
        if (off + 4 > encrypted.length) throw new DropCryptoError('corrupt');
        const cipherLen = getU32(encrypted, off);
        off += 4;
        if (cipherLen < 17 || off + cipherLen > encrypted.length) throw new DropCryptoError('corrupt');
        const cipher = encrypted.subarray(off, off + cipherLen);
        off += cipherLen;
        const isFinal = off === encrypted.length;

        const aad = chunkAad(preamble, frameIndex, isFinal);
        let plain: Uint8Array;
        try {
          plain = new Uint8Array(
            await crypto.subtle.decrypt(
              { name: 'AES-GCM', iv: asSource(deriveNonce(header.baseNonce, frameIndex)), additionalData: asSource(aad) },
              aesKey,
              asSource(cipher),
            ),
          );
        } catch {
          throw new DropCryptoError('corrupt', 'Encrypted chunk failed integrity check');
        }

        let pOff = 0;
        while (pOff < plain.length) {
          while (slotIdx < binarySlots.length && binarySlots[slotIdx]!.written >= binarySlots[slotIdx]!.entry.s) {
            slotIdx++;
          }
          if (slotIdx >= binarySlots.length) throw new DropCryptoError('corrupt');
          const slot = binarySlots[slotIdx]!;
          const take = Math.min(plain.length - pOff, slot.entry.s - slot.written);
          await slot.sink.write(plain.subarray(pOff, pOff + take));
          slot.written += take;
          pOff += take;
        }

        decryptedBytes += plain.length;
        frameIndex++;
        opts.onProgress?.(decryptedBytes, totalBinary);
      }

      if (decryptedBytes !== totalBinary) throw new DropCryptoError('corrupt');
    }

    const closedResults = await Promise.all(binarySlots.map((s) => s.sink.close()));
    const resultByEntry = new Map<number, { blob?: Blob; savedTo?: string }>();
    binaryEntryIndices.forEach((entryIdx, bi) => resultByEntry.set(entryIdx, closedResults[bi]!));

    return entries.map((e, idx): Item => {
      if (e.k === 'text') return { id: newId(), kind: 'text', name: 'Text', mime: 'text/plain', size: e.s, text: e.t ?? '' };
      if (e.k === 'link') {
        const u = parseHttpUrl(e.t ?? '');
        return { id: newId(), kind: 'link', name: u?.hostname ?? 'Link', mime: 'text/uri-list', size: e.s, text: u?.href ?? e.t ?? '' };
      }
      const res = resultByEntry.get(idx)!;
      return { id: newId(), kind: e.k, name: e.n, mime: e.m, size: e.s, blob: res.blob, savedTo: res.savedTo };
    });
  } catch (err) {
    await Promise.all(binarySlots.map((s) => s.sink.abort().catch(() => undefined)));
    throw err;
  }
}
