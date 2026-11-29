import { useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import type { Item } from '../lib/types.ts';
import { DROP_DOWNLOAD_OPTIONS, DROP_EXPIRY_OPTIONS, DROP_MAX_BYTES } from '../lib/config.ts';
import { generatePin } from '../lib/code.ts';
import { dropUrl } from '../lib/router.ts';
import { makeQr } from '../lib/qr/render.ts';
import { formatBytes, formatDuration, formatEta, formatSpeed } from '../lib/format.ts';
import { totalBytes } from '../lib/items.ts';
import { createEncryptedDrop, deleteEncryptedDrop, DropApiError } from '../lib/dropClient.ts';
import type { CreatedDrop, DropProgress, DropUploadStage } from '../lib/dropClient.ts';
import { useCountdown, useOnline } from '../hooks.ts';
import { QrCanvas } from '../components/QrCanvas.tsx';
import { CopyButton, Notice, ProgressBar, Steps } from '../components/ui.tsx';

const STEPS = [
  { id: 'cfg', label: 'Options' },
  { id: 'enc', label: 'Encrypt' },
  { id: 'up', label: 'Upload' },
  { id: 'ready', label: 'Link ready' },
];

export function SendDrop({
  items,
  onBack,
  onSwitchOnline,
}: {
  items: Item[];
  onBack: () => void;
  onSwitchOnline: () => void;
}) {
  const online = useOnline();
  const [hours, setHours] = useState<number>(24);
  const [maxDownloads, setMaxDownloads] = useState<number>(1);
  const [usePin, setUsePin] = useState(false);
  const [pin, setPin] = useState(() => generatePin());
  const [stage, setStage] = useState<'idle' | DropUploadStage | 'ready' | 'burned' | 'error'>('idle');
  const [progress, setProgress] = useState<DropProgress>({ done: 0, total: 1, speedBps: 0, etaSec: null });
  const [created, setCreated] = useState<CreatedDrop | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [burning, setBurning] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  const rawTotal = totalBytes(items);
  const tooBig = rawTotal > DROP_MAX_BYTES;
  const shareLink = useMemo(() => (created ? dropUrl(created.id, created.keyB64) : null), [created]);
  const qr = useMemo(() => (shareLink ? makeQr(shareLink, 'L') : null), [shareLink]);
  const leftSec = useCountdown(stage === 'ready' && created ? created.expiresAt : null);
  const canWebShare = typeof navigator !== 'undefined' && typeof navigator.share === 'function';

  const startUpload = async () => {
    if (tooBig || !online) return;
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setError(null);
    setStage('encrypting');
    setProgress({ done: 0, total: Math.max(1, rawTotal), speedBps: 0, etaSec: null });

    try {
      const res = await createEncryptedDrop(items, {
        expiresInHours: hours,
        maxDownloads,
        pin: usePin ? pin : undefined,
        onStage: (s) => setStage(s),
        onProgress: (p) => setProgress(p),
        signal: ctrl.signal,
      });
      setCreated(res);
      setStage('ready');
    } catch (err) {
      if (ctrl.signal.aborted) {
        setStage('idle');
        return;
      }
      if (err instanceof DropApiError && err.code === 'storage-unconfigured') {
        setError('Encrypted cloud drops are not enabled on this host. Use Online code instead.');
      } else {
        setError(err instanceof Error ? err.message : 'Could not create encrypted link. Please try again.');
      }
      setStage('error');
    } finally {
      abortRef.current = null;
    }
  };

  const cancelUpload = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setStage('idle');
  };

  const burnNow = async () => {
    if (!created || burning) return;
    setBurning(true);
    try {
      const ok = await deleteEncryptedDrop(created.id, created.deleteToken);
      if (ok) setStage('burned');
      else setError('Could not delete the drop right now. It will still auto-expire automatically.');
    } finally {
      setBurning(false);
    }
  };

  const shareNative = async () => {
    if (!shareLink || !canWebShare) return;
    try {
      await navigator.share({
        title: 'Encrypted Hopkey drop',
        text: `Open this end-to-end encrypted link to receive ${items.length} item${items.length === 1 ? '' : 's'} (${formatBytes(rawTotal)}).${created?.pinProtected ? ' Ask me for the 4-digit PIN.' : ''}`,
        url: shareLink,
      });
    } catch {
      /* user cancelled */
    }
  };

  const stepIdx = stage === 'idle' || stage === 'error' ? 0 : stage === 'encrypting' ? 1 : stage === 'uploading' || stage === 'finalizing' ? 2 : 3;

  if (stage === 'idle' || stage === 'error') {
    return (
      <div className="grid gap-5">
        <h1 className="text-4xl">Encrypted link</h1>
        <p className="m-0 text-muted">
          {items.length} item{items.length === 1 ? '' : 's'} · {formatBytes(rawTotal)} · Close your tab after upload — works across any timezone
        </p>

        {!online && (
          <Notice tone="warn" title="Needs internet">
            Encrypted links upload ciphertext so your recipient can download later. Reconnect to create a link.
          </Notice>
        )}

        {tooBig && (
          <Notice
            tone="warn"
            title={`Over the ${formatBytes(DROP_MAX_BYTES)} encrypted link limit`}
            action={
              <button type="button" className="btn btn-sm btn-primary" onClick={onSwitchOnline}>
                Switch to Online code (up to 2 GB)
              </button>
            }
          >
            Online code streams directly peer-to-peer up to 2 GB with no storage cap.
          </Notice>
        )}

        {error && <Notice tone="error" title="Upload failed">{error}</Notice>}

        <fieldset className="panel grid gap-3">
          <legend className="px-1 font-semibold">Auto-destruct & security</legend>
          <label className="flex flex-wrap items-center gap-2">
            Expire after
            <select className="field w-auto py-1" value={hours} onChange={(e) => setHours(Number(e.target.value))}>
              {DROP_EXPIRY_OPTIONS.map((h) => (
                <option key={h} value={h}>{h === 1 ? '1 hour' : `${h} hours`}</option>
              ))}
            </select>
          </label>
          <label className="flex flex-wrap items-center gap-2">
            Auto-delete after
            <select className="field w-auto py-1" value={maxDownloads} onChange={(e) => setMaxDownloads(Number(e.target.value))}>
              {DROP_DOWNLOAD_OPTIONS.map((d) => (
                <option key={d} value={d}>{d === 1 ? '1 download (burn after reading)' : `${d} downloads`}</option>
              ))}
            </select>
          </label>
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              className="h-5 w-5"
              checked={usePin}
              onChange={(e) => {
                setUsePin(e.target.checked);
                if (e.target.checked) setPin(generatePin());
              }}
            />
            Require a 4-digit PIN as well as the link
          </label>
          {usePin && (
            <p className="m-0 text-sm">
              PIN: <strong className="mono text-xl tracking-widest">{pin}</strong>{' '}
              <span className="text-muted">Share the PIN separately from the link.</span>
            </p>
          )}
        </fieldset>

        <Notice tone="info" title="Zero-knowledge end-to-end encryption">
          Encrypted in your browser with AES-256-GCM before upload — including every filename and message. The decryption key stays inside the{' '}
          <code className="mono">#</code> link fragment and is never sent to any server.
        </Notice>

        <div className="flex gap-2">
          <button type="button" className="btn btn-quiet" onClick={onBack}>Back</button>
          <button
            type="button"
            className="btn btn-primary flex-1"
            disabled={!online || tooBig}
            onClick={() => void startUpload()}
          >
            Encrypt & create link
          </button>
        </div>
      </div>
    );
  }

  if (stage === 'encrypting' || stage === 'uploading' || stage === 'finalizing') {
    const label = stage === 'encrypting'
      ? 'Encrypting locally with AES-256-GCM…'
      : stage === 'uploading'
        ? 'Uploading encrypted bundle…'
        : 'Sealing auto-destruct link…';
    const eta = progress.etaSec ? formatEta(progress.total - progress.done, progress.speedBps) : null;

    return (
      <div className="grid gap-5">
        <h1 className="text-4xl">Creating link</h1>
        <Steps steps={STEPS} current={stepIdx} />
        <div className="panel grid gap-3">
          <p className="m-0 font-semibold" aria-live="polite">{label}</p>
          <ProgressBar label={label} value={stage === 'finalizing' ? 1 : progress.total ? progress.done / progress.total : 0} />
          {stage !== 'finalizing' && (
            <p className="m-0 flex flex-wrap gap-x-3 text-sm text-muted">
              <span>{formatBytes(progress.done)} of {formatBytes(progress.total)}</span>
              {progress.speedBps > 0 && <strong className="mono text-ink">{formatSpeed(progress.speedBps)}</strong>}
              {eta && <span>~{eta} left</span>}
            </p>
          )}
        </div>
        <button type="button" className="btn btn-quiet justify-self-start" onClick={cancelUpload}>Cancel</button>
      </div>
    );
  }

  if (stage === 'burned') {
    return (
      <div className="grid gap-5">
        <h1 className="text-4xl">Link burned</h1>
        <Notice tone="ok" title="Permanently deleted">
          The encrypted bundle and its metadata were purged from storage. The link can no longer be opened.
        </Notice>
        <button type="button" className="btn justify-self-start" onClick={onBack}>Send something else</button>
      </div>
    );
  }

  return (
    <div className="grid gap-5">
      <h1 className="text-4xl">Encrypted link ready</h1>
      <Steps steps={STEPS} current={3} />

      {created && shareLink && (
        <div className="ticket ticket-gold p-5" style={{ '--notch': '62%' } as CSSProperties}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-full border-2 border-current px-2.5 py-0.5 text-xs font-bold">
              🔒 AES-256-GCM · Zero-Knowledge
            </span>
            <span className="mono text-sm font-bold">{formatBytes(created.encryptedSize)}</span>
          </div>

          <p className="mono mb-0 mt-3 break-all rounded-xl border-2 border-current/25 bg-black/5 p-3 text-sm font-semibold">
            {shareLink}
          </p>

          {created.pinProtected && (
            <p className="mb-0 mt-2 text-sm font-semibold">
              4-digit PIN: <strong className="mono text-lg tracking-widest">{pin}</strong> (send separately)
            </p>
          )}

          <div className="stub mt-4 flex flex-wrap items-center justify-between gap-2 pt-3">
            <span className="text-sm font-semibold">
              {leftSec !== null ? `Expires in ${formatDuration(leftSec)}` : 'Active'} ·{' '}
              {created.maxDownloads === 1 ? 'Burns after 1 download' : `Max ${created.maxDownloads} downloads`}
            </span>
            <div className="flex flex-wrap gap-2">
              <CopyButton text={shareLink} label="Copy link" />
              {canWebShare && (
                <button type="button" className="btn btn-sm btn-primary" onClick={() => void shareNative()}>
                  Share link ↗
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      <Notice tone="ok" title="You can close this tab now">
        Your recipient in any country or timezone can open this link whenever they are ready. The decryption key lives only in the link above — if you lose it, nobody can recover the files.
      </Notice>

      {qr && shareLink && (
        <details className="panel">
          <summary className="cursor-pointer font-semibold">Show QR code for this encrypted link</summary>
          <div className="mt-3 grid gap-2">
            <QrCanvas qr={qr} label="QR code for this encrypted Hopkey link" maxPx={300} />
            <p className="m-0 text-sm text-muted">Scanning opens the link directly with the decryption key included in the URL fragment.</p>
          </div>
        </details>
      )}

      {error && <Notice tone="warn">{error}</Notice>}

      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn" onClick={onBack}>Send something else</button>
        <button type="button" className="btn btn-quiet text-err" disabled={burning} onClick={() => void burnNow()}>
          {burning ? 'Deleting…' : '🔥 Burn & delete now'}
        </button>
      </div>
    </div>
  );
}
