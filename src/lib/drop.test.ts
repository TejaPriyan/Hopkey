import { describe, expect, it } from 'vitest';
import {
  DropCryptoError,
  decryptDrop,
  encryptDrop,
  generateDropId,
  isValidDropId,
  peekDropHeader,
} from './dropCrypto.ts';
import { parseRoute } from './router.ts';
import { classifyScan } from './qr/route.ts';
import { BlobSink } from './chunker.ts';
import { blobBytes, fromUtf8 } from './bytes.ts';
import { fileItem, linkItem, textItem } from './items.ts';
import { fileOf, randomData, seededRandom } from './testUtils.ts';

describe('Phase 2 zero-knowledge encrypted drop crypto (HKD1)', () => {
  it('encrypts and decrypts text, link, and multi-chunk binary files without leaking plaintext metadata', async () => {
    const a = randomData(180_000, seededRandom(11));
    const b = randomData(95_000, seededRandom(22));
    const secretText = 'Top secret cross-timezone note 994411';
    const items = [
      textItem(secretText),
      linkItem(new URL('https://hopkey.vercel.app/guides')),
      fileItem(fileOf(a, 'confidential-blueprint.bin')),
      fileItem(fileOf(b, 'second-attachment.dat')),
    ];

    // Use 64 KB chunks in test so multiple AEAD frames + cross-file boundaries are exercised
    const enc = await encryptDrop(items, { chunkSize: 64 * 1024 });
    const cipherBytes = await blobBytes(enc.blob);

    // Zero-knowledge check: neither the secret text nor filenames appear anywhere in ciphertext
    const rawLatin = new TextDecoder('latin1').decode(cipherBytes);
    expect(rawLatin).not.toContain('confidential-blueprint');
    expect(rawLatin).not.toContain('994411');
    expect(rawLatin).not.toContain('second-attachment');

    const header = peekDropHeader(cipherBytes);
    expect(header?.version).toBe(1);
    expect(header?.pinProtected).toBe(false);

    const out = await decryptDrop(cipherBytes, { keyB64: enc.keyB64 });
    expect(out.length).toBe(4);
    expect(out[0]!.text).toBe(secretText);
    expect(out[1]!.text).toBe('https://hopkey.vercel.app/guides');
    expect(out[2]!.name).toBe('confidential-blueprint.bin');
    expect(out[3]!.name).toBe('second-attachment.dat');
    expect(Array.from(await blobBytes(out[2]!.blob!))).toEqual(Array.from(a));
    expect(Array.from(await blobBytes(out[3]!.blob!))).toEqual(Array.from(b));
  });

  it('enforces dual protection when a 4-digit PIN is combined with the #fragment key', async () => {
    const data = randomData(40_000, seededRandom(33));
    const enc = await encryptDrop([fileItem(fileOf(data, 'locked.bin'))], { pin: '7391', chunkSize: 16 * 1024 });
    const cipher = await blobBytes(enc.blob);

    expect(peekDropHeader(cipher)?.pinProtected).toBe(true);

    // Missing PIN -> pin-required
    await expect(decryptDrop(cipher, { keyB64: enc.keyB64 })).rejects.toMatchObject({
      name: 'DropCryptoError',
      code: 'pin-required',
    });

    // Wrong PIN -> bad-pin
    await expect(decryptDrop(cipher, { keyB64: enc.keyB64, pin: '0000' })).rejects.toMatchObject({
      name: 'DropCryptoError',
      code: 'bad-pin',
    });

    // Wrong key even with right PIN -> fails authentication
    const badKey = (enc.keyB64[0] === 'A' ? 'B' : 'A') + enc.keyB64.slice(1);
    await expect(decryptDrop(cipher, { keyB64: badKey, pin: '7391' })).rejects.toBeInstanceOf(DropCryptoError);

    // Right key + right PIN -> decrypts cleanly
    const unlocked = await decryptDrop(cipher, { keyB64: enc.keyB64, pin: '7391' });
    expect(Array.from(await blobBytes(unlocked[0]!.blob!))).toEqual(Array.from(data));
  });

  it('detects single-byte tampering and truncated final chunks via AEAD AAD', async () => {
    const data = randomData(90_000, seededRandom(44));
    const enc = await encryptDrop([fileItem(fileOf(data, 'check.bin'))], { chunkSize: 32 * 1024 });
    const cipher = await blobBytes(enc.blob);

    // Flip 1 bit in the ciphertext body
    const tampered = cipher.slice();
    tampered[tampered.length - 10]! ^= 0x01;
    await expect(decryptDrop(tampered, { keyB64: enc.keyB64 })).rejects.toMatchObject({ code: 'corrupt' });

    // Truncate the last chunk completely — isFinal AAD mismatch catches it!
    const truncated = cipher.subarray(0, cipher.length - 30_000);
    await expect(decryptDrop(truncated, { keyB64: enc.keyB64 })).rejects.toMatchObject({ code: 'corrupt' });
  });

  it('supports text-only drops and custom streaming sinks', async () => {
    const enc = await encryptDrop([textItem('Hello from Tokyo!')]);
    const cipher = await blobBytes(enc.blob);
    const out = await decryptDrop(cipher, { keyB64: enc.keyB64 });
    expect(out).toHaveLength(1);
    expect(out[0]!.text).toBe('Hello from Tokyo!');

    // Verify custom sinkFactory is invoked for binary items
    const payload = new TextEncoder().encode('streamed-to-disk-content');
    const encFile = await encryptDrop([fileItem(fileOf(payload, 'note.txt'))], { chunkSize: 1024 });
    let sinkCalls = 0;
    const unlocked = await decryptDrop(await blobBytes(encFile.blob), {
      keyB64: encFile.keyB64,
      sinkFactory: async (m) => {
        sinkCalls++;
        return new BlobSink(m.mime);
      },
    });
    expect(sinkCalls).toBe(1);
    expect(fromUtf8(await blobBytes(unlocked[0]!.blob!))).toBe('streamed-to-disk-content');
  });

  it('generates valid 8-char drop IDs and parses /d/ routes and QR scans cleanly', () => {
    const id = generateDropId();
    expect(isValidDropId(id)).toBe(true);
    expect(isValidDropId('00000000')).toBe(false); // 0 is excluded from alphabet

    expect(parseRoute(`/d/${id}`, '#mySecretKey_123-abc')).toEqual({
      name: 'drop',
      id,
      key: 'mySecretKey_123-abc',
    });
    expect(parseRoute('/', `#/d/${id}/mySecretKey_123-abc`)).toEqual({
      name: 'drop',
      id,
      key: 'mySecretKey_123-abc',
    });
    expect(classifyScan(`https://hopkey.vercel.app/d/${id}#mySecretKey_123-abc`)).toEqual({
      type: 'drop',
      id,
      key: 'mySecretKey_123-abc',
    });
  });
});
