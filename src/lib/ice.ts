// Dynamic ICE/TURN resolver: fetches short-lived ephemeral global TURN credentials from /api/turn
// with a tight timeout and in-memory TTL cache, falling back gracefully to STUN (e.g. on GitHub Pages or offline).
import { TURN_API_URL, hasStaticTurn, iceServers } from './env.ts';

export interface ResolvedIce {
  iceServers: RTCIceServer[];
  relayAvailable: boolean;
}

interface CacheEntry {
  value: ResolvedIce;
  expiresAt: number;
}

const FETCH_TIMEOUT_MS = 3500;
let cached: CacheEntry | null = null;
let inflight: Promise<ResolvedIce> | null = null;

function isValidServer(s: unknown): s is RTCIceServer {
  if (!s || typeof s !== 'object') return false;
  const urls = (s as { urls?: unknown }).urls;
  return typeof urls === 'string' || (Array.isArray(urls) && urls.every((u) => typeof u === 'string'));
}

function containsRelay(servers: RTCIceServer[]): boolean {
  return servers.some((s) => {
    const urls = Array.isArray(s.urls) ? s.urls : [s.urls];
    return urls.some((u) => u.startsWith('turn:') || u.startsWith('turns:'));
  });
}

export function clearIceCache(): void {
  cached = null;
  inflight = null;
}

export async function resolveIceServers(): Promise<ResolvedIce> {
  const now = Date.now();
  if (cached && cached.expiresAt > now) return cached.value;

  const fallbackServers = iceServers();
  if (hasStaticTurn() || typeof fetch !== 'function' || typeof window === 'undefined') {
    return { iceServers: fallbackServers, relayAvailable: containsRelay(fallbackServers) };
  }

  if (inflight) return inflight;

  inflight = (async (): Promise<ResolvedIce> => {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS) : null;
    try {
      const res = await fetch(TURN_API_URL, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        cache: 'no-store',
        signal: controller?.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as { iceServers?: unknown; ttl?: unknown };
      const fetched = Array.isArray(body.iceServers) ? body.iceServers.filter(isValidServer) : [];
      if (fetched.length === 0) throw new Error('empty iceServers');

      const relayAvailable = containsRelay(fetched);
      const ttlSec = typeof body.ttl === 'number' && body.ttl > 60 ? body.ttl : 3600;
      // Refresh credentials 10 minutes before expiry (or after 4 minutes if STUN-only)
      const cacheMs = relayAvailable ? Math.max(60_000, (ttlSec - 600) * 1000) : 4 * 60 * 1000;
      const value: ResolvedIce = { iceServers: fetched, relayAvailable };
      cached = { value, expiresAt: Date.now() + cacheMs };
      return value;
    } catch {
      const value: ResolvedIce = { iceServers: fallbackServers, relayAvailable: containsRelay(fallbackServers) };
      // Short negative cache (30 s) so we retry soon if the API was momentarily unreachable
      cached = { value, expiresAt: Date.now() + 30_000 };
      return value;
    } finally {
      if (timer) clearTimeout(timer);
      inflight = null;
    }
  })();

  return inflight;
}
