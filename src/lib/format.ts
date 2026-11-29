import type { ConnectionRoute } from './transport.ts';

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)} ${units[i]}`;
}

export function formatDuration(seconds: number): string {
  const s = Math.max(1, Math.round(seconds));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ${s % 60 ? `${s % 60} s` : ''}`.trim();
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

export function formatSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '0 B/s';
  return `${formatBytes(bytesPerSec)}/s`;
}

export function formatEta(remainingBytes: number, bytesPerSec: number): string | null {
  if (remainingBytes <= 0 || !Number.isFinite(bytesPerSec) || bytesPerSec < 1024) return null;
  return formatDuration(remainingBytes / bytesPerSec);
}

export function routeBadge(route: ConnectionRoute | undefined, lanes = 1): { icon: string; label: string } | null {
  if (!route || route === 'unknown') return lanes > 1 ? { icon: '⚡', label: `${lanes}× parallel streams` } : null;
  const suffix = lanes > 1 ? ` · ${lanes}× streams` : '';
  switch (route) {
    case 'lan': return { icon: '⚡', label: `Direct LAN${suffix}` };
    case 'direct': return { icon: '🌐', label: `Direct P2P${suffix}` };
    case 'relay': return { icon: '🛡', label: `Encrypted Global Relay${suffix}` };
    default: return null;
  }
}

/** Smooth EWMA transfer-rate tracker so live MB/s and ETA stay calm and readable. */
export class SpeedTracker {
  private lastBytes = 0;
  private lastTime = 0;
  private ema = 0;

  reset(initialBytes = 0, now = Date.now()): void {
    this.lastBytes = initialBytes;
    this.lastTime = now;
    this.ema = 0;
  }

  sample(totalBytes: number, now = Date.now()): number {
    if (this.lastTime === 0) {
      this.lastTime = now;
      this.lastBytes = totalBytes;
      return 0;
    }
    const dt = (now - this.lastTime) / 1000;
    if (dt < 0.15) return this.ema;
    const delta = Math.max(0, totalBytes - this.lastBytes);
    const instant = delta / dt;
    this.ema = this.ema === 0 ? instant : this.ema * 0.65 + instant * 0.35;
    this.lastBytes = totalBytes;
    this.lastTime = now;
    return this.ema;
  }

  get bytesPerSec(): number {
    return this.ema;
  }
}
