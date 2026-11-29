import { useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import type { Item } from '../lib/types.ts';
import { isValidDropId, DropCryptoError, peekDropHeader } from '../lib/dropCrypto.ts';
import type { DropSinkFactory } from '../lib/dropCrypto.ts';
import { decryptDownloadedDrop, downloadDropCiphertext, DropApiError, fetchDropMeta } from '../lib/dropClient.ts';
import type { DropMeta, DropProgress } from '../lib/dropClient.ts';
import { canStreamToDisk, openFsSink, pickSaveFolder } from '../lib/chunker.ts';
import { STREAM_TO_DISK_MIN } from '../lib/config.ts';
import { formatBytes, formatDuration, formatEta, formatSpeed } from '../lib/format.ts';
import { useCountdown, useOnline } from '../hooks.ts';
import { Link } from '../components/Link.tsx';
import { ItemResults } from '../components/results.tsx';
import { Notice, ProgressBar, Steps, SuccessMark } from '../components/ui.tsx';

const STEPS = [
  { id: 'check', label: 'Verify' },
  { id: 'dl', label: 'Download' },
  { id: 'dec', label: 'Decrypt' },
  { id: 'done', label: 'Done' },
];

type Phase = 'loading' | 'ready' | 'downloading' | 'decrypting' | 'need-pin' | 'done' | 'error';

export function ReceiveDrop({ id, keyB64 }: { id: string; keyB64: string }) {
  const online = useOnline();
  const [phase, setPhase] = useState<Phase>('loading');
  const [meta, setMeta] = useState<DropMeta | null>(null);
  const [keyDraft, setKeyDraft] = useState(keyB64);
  const [pinDraft, setPinDraft] = useState('');
  const [pinError, setPinError] = useState<string | null>(null);
  const [progress, setProgress] = useState<DropProgress>({ done: 0, total: 1, speedBps: 0, etaSec: null });
  const [items, setItems] = useState<Item[]>([]);
  const [burned, setBurned] = useState(false);
  const [errorTitle, setErrorTitle] = useState('Could not open drop');
  const [errorMsg, setErrorMsg] = useState('');
  // Cache downloaded ciphertext locally so a mistyped PIN on a burned drop can be retried without losing the file!
  const ciphertextRef = useRef<Uint8Array | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const validId = isValidDropId(id);
  const leftSec = useCountdown(phase === 'ready' && meta ? meta.expiresAt : null);

  useEffect(() => {
    if (!validId) {
      setErrorTitle('Invalid encrypted link');
      setErrorMsg('This link does not look like a valid Hopkey encrypted drop.');
      setPhase('error');
      return;
    }
    if (!online) return;
    const ctrl = new AbortController();
    setPhase('loading');
    fetchDropMeta(id, ctrl.signal)
      .then((m) => {
        setMeta(m);
        setPhase('ready');
      })
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        if (err instanceof DropApiError && (err.status === 404 || err.status === 410 || err.code === 'expired' || err.code === 'not-found')) {
          setErrorTitle('This link has expired or was already burned');
          setErrorMsg('Encrypted drops self-destruct after their time limit or download limit is reached. Ask the sender for a fresh link.');
        } else {
          setErrorTitle('Could not load drop');
          setErrorMsg(err instanceof Error ? err.message : 'Please check your connection and try again.');
        }
        setPhase('error');
      });
    return () => ctrl.abort();
  }, [id, validId, online]);

  const runDecrypt = async (ciphertext: Uint8Array, pin?: string, sinkFactory?: DropSinkFactory) => {
    setPhase('decrypting');
    setPinError(null);
    setProgress({ done: 0, total: ciphertext.length, speedBps: 0, etaSec: null });
    try {
      const unlocked = await decryptDownloadedDrop(ciphertext, {
        keyB64: keyDraft.trim(),
        pin,
        sinkFactory,
        onProgress: (p) => setProgress(p),
      });
      ciphertextRef.current = null;
      setItems(unlocked);
      setPhase('done');
    } catch (err) {
      if (err instanceof DropCryptoError) {
        if (err.code === 'pin-required') {
          setPhase('need-pin');
          return;
        }
        if (err.code === 'bad-pin') {
          setPinError('That PIN is not correct. Your downloaded bundle is still held safely here — try again.');
          setPhase('need-pin');
          return;
        }
        if (err.code === 'bad-key') {
          setErrorTitle('Invalid decryption key');
          setErrorMsg('The secret #key in this link is missing or damaged. Ask the sender to re-copy the full link.');
          setPhase('error');
          return;
        }
      }
      setErrorTitle('Could not decrypt drop');
      setErrorMsg('The encrypted bundle failed its AES-256-GCM integrity check. Nothing was saved.');
      setPhase('error');
    }
  };

  const startDownload = async (toDisk: boolean) => {
    if (!meta) return;
    if (!keyDraft.trim()) {
      setErrorTitle('Missing decryption key');
      setErrorMsg('Paste the secret key from after the # in the original link.');
      return;
    }

    let sinkFactory: DropSinkFactory | undefined;
    if (toDisk) {
      const dir = await pickSaveFolder(); // must execute directly inside the click handler
      if (!dir) return;
      sinkFactory = (m) => openFsSink(dir, m.name);
    }

    // If we already downloaded (e.g. retrying after wrong PIN), decrypt straight from RAM cache!
    if (ciphertextRef.current) {
      await runDecrypt(ciphertextRef.current, pinDraft || undefined, sinkFactory);
      return;
    }

    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setPhase('downloading');
    setProgress({ done: 0, total: meta.encryptedSize, speedBps: 0, etaSec: null });

    try {
      const res = await downloadDropCiphertext(id, {
        expectedSize: meta.encryptedSize,
        onProgress: (p) => setProgress(p),
        signal: ctrl.signal,
      });
      ciphertextRef.current = res.ciphertext;
      setBurned(res.burned);
      const header = peekDropHeader(res.ciphertext);
      if (header?.pinProtected && !pinDraft) {
        setPhase('need-pin');
        return;
      }
      await runDecrypt(res.ciphertext, pinDraft || undefined, sinkFactory);
    } catch (err) {
      if (ctrl.signal.aborted) {
        setPhase('ready');
        return;
      }
      if (err instanceof DropApiError && (err.status === 404 || err.status === 410)) {
        setErrorTitle('Drop no longer available');
        setErrorMsg('Someone else already claimed the final download or the drop expired.');
      } else {
        setErrorTitle('Download failed');
        setErrorMsg(err instanceof Error ? err.message : 'Could not download encrypted bundle.');
      }
      setPhase('error');
    } finally {
      abortRef.current = null;
    }
  };

  const stepIdx = phase === 'loading' || phase === 'ready' ? 0 : phase === 'downloading' ? 1 : phase === 'decrypting' || phase === 'need-pin' ? 2 : 3;
  const eta = progress.etaSec ? formatEta(progress.total - progress.done, progress.speedBps) : null;
  const big = (meta?.encryptedSize ?? 0) >= STREAM_TO_DISK_MIN;

  return (
    <div className="grid gap-5">
      <h1 className="text-4xl">Encrypted drop</h1>
      <Steps steps={STEPS} current={stepIdx} failed={phase === 'error'} />

      {!online && phase !== 'done' && (
        <Notice tone="warn" title="You are offline">
          Connect to the internet to download this encrypted bundle.
        </Notice>
      )}

      {phase === 'loading' && (
        <p className="m-0 text-lg" aria-live="polite">Checking encrypted drop…</p>
      )}

      {phase === 'ready' && meta && (
        <div className="ticket p-5 grid gap-4" style={{ '--notch': '58%' } as CSSProperties}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-full border-2 border-brand px-2.5 py-0.5 text-xs font-bold text-brand">
              🔒 Zero-Knowledge Drop
            </span>
            {meta.remainingDownloads === 1 && (
              <span className="inline-flex items-center gap-1 rounded-full border border-warn bg-surface2 px-2.5 py-0.5 text-xs font-semibold text-warn">
                🔥 Burns after this download
              </span>
            )}
          </div>

          <div>
            <h2 className="text-2xl">
              {meta.itemCount} encrypted item{meta.itemCount === 1 ? '' : 's'} · {formatBytes(meta.encryptedSize)}
            </h2>
            <p className="mb-0 mt-1 text-sm text-muted">
              {leftSec !== null ? `Expires in ${formatDuration(leftSec)}` : 'Active'} ·{' '}
              {meta.remainingDownloads} of {meta.maxDownloads} download{meta.maxDownloads === 1 ? '' : 's'} remaining.
              Filenames stay hidden until decrypted on your device.
            </p>
          </div>

          {!keyB64 && (
            <label className="grid gap-1 text-sm font-semibold">
              Decryption key (the part after # in the link)
              <input
                className="field mono text-sm"
                value={keyDraft}
                onChange={(e) => setKeyDraft(e.target.value)}
                placeholder="Paste the secret #key here"
                autoComplete="off"
              />
            </label>
          )}

          {meta.pinProtected && (
            <label className="grid gap-1 text-sm font-semibold">
              4-digit PIN (ask the sender)
              <input
                className="field mono text-center text-2xl tracking-[.45em]"
                inputMode="numeric"
                pattern="\d{4}"
                maxLength={4}
                value={pinDraft}
                onChange={(e) => setPinDraft(e.target.value.replace(/\D/g, ''))}
                placeholder="••••"
                autoComplete="off"
              />
            </label>
          )}

          <div className="stub flex flex-wrap gap-2 pt-3">
            <button
              type="button"
              className="btn btn-primary flex-1"
              disabled={!keyDraft.trim() || (meta.pinProtected && pinDraft.length !== 4)}
              onClick={() => void startDownload(false)}
            >
              Download & decrypt
            </button>
            {big && canStreamToDisk() && (
              <button
                type="button"
                className="btn btn-gold"
                disabled={!keyDraft.trim() || (meta.pinProtected && pinDraft.length !== 4)}
                onClick={() => void startDownload(true)}
              >
                Save to folder
              </button>
            )}
          </div>
        </div>
      )}

      {(phase === 'downloading' || phase === 'decrypting') && (
        <div className="panel grid gap-3">
          <p className="m-0 font-semibold" aria-live="polite">
            {phase === 'downloading' ? 'Downloading encrypted bundle…' : 'Decrypting locally with AES-256-GCM…'}
          </p>
          <ProgressBar
            label={phase === 'downloading' ? 'Downloading' : 'Decrypting'}
            value={progress.total ? progress.done / progress.total : 0}
          />
          <p className="m-0 flex flex-wrap gap-x-3 text-sm text-muted">
            <span>{formatBytes(progress.done)} of {formatBytes(progress.total)}</span>
            {progress.speedBps > 0 && <strong className="mono text-ink">{formatSpeed(progress.speedBps)}</strong>}
            {eta && <span>~{eta} left</span>}
          </p>
          {phase === 'downloading' && (
            <button
              type="button"
              className="btn btn-quiet justify-self-start"
              onClick={() => abortRef.current?.abort()}
            >
              Cancel
            </button>
          )}
        </div>
      )}

      {phase === 'need-pin' && (
        <form
          className="panel grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (ciphertextRef.current && /^\d{4}$/.test(pinDraft)) {
              void runDecrypt(ciphertextRef.current, pinDraft);
            }
          }}
        >
          <label htmlFor="drop-pin" className="text-lg font-bold">Enter the 4-digit PIN to unlock</label>
          {pinError && <Notice tone="error">{pinError}</Notice>}
          <input
            id="drop-pin"
            className="field mono text-center text-3xl tracking-[.5em]"
            inputMode="numeric"
            pattern="\d{4}"
            maxLength={4}
            autoComplete="off"
            value={pinDraft}
            onChange={(e) => setPinDraft(e.target.value.replace(/\D/g, ''))}
            autoFocus
          />
          <button className="btn btn-primary" disabled={pinDraft.length !== 4}>Unlock files</button>
        </form>
      )}

      {phase === 'done' && (
        <div className="grid gap-4">
          <SuccessMark label="Decrypted and verified" />
          {burned && (
            <Notice tone="info" title="Burned after reading">
              This drop reached its download limit and has been permanently purged from the server.
            </Notice>
          )}
          <ItemResults items={items} />
          <Link to="/" className="btn justify-self-start no-underline">Send something with HOPKEY</Link>
        </div>
      )}

      {phase === 'error' && (
        <div className="grid gap-4">
          <Notice tone="error" title={errorTitle}>{errorMsg}</Notice>
          <div className="flex flex-wrap gap-2">
            <Link to="/receive" className="btn btn-primary no-underline">Receive another</Link>
            <Link to="/" className="btn no-underline">Go home</Link>
          </div>
        </div>
      )}
    </div>
  );
}
