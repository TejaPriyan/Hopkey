import { HASH_ROUTES } from './env.ts';

export type Route =
  | { name: 'home' } | { name: 'send' } | { name: 'receive' } | { name: 'loopback' }
  | { name: 'join'; code: string } | { name: 'instant'; payload: string }
  | { name: 'drop'; id: string; key: string } | { name: 'notfound' };

const BASE: string = ((import.meta as unknown as { env?: { BASE_URL?: string } }).env?.BASE_URL ?? '/');

export function parseRoute(pathname: string, hash: string): Route {
  // Hash drop link: #/d/<id>/<key> or #/d/<id>#<key>
  const hd = /^#\/d\/([A-Za-z0-9]{8})(?:\/([A-Za-z0-9_-]+))?$/.exec(hash);
  if (hd) return { name: 'drop', id: hd[1]!.toUpperCase(), key: hd[2] ?? '' };

  const h = /^#\/(r|q)\/([^/?#]+)$/.exec(hash);
  if (h) return h[1] === 'r' ? { name: 'join', code: decodeURIComponent(h[2]!) } : { name: 'instant', payload: h[2]! };
  const hashNav = /^#\/(send|receive|dev\/loopback)$/.exec(hash);
  if (hashNav) {
    if (hashNav[1] === 'send') return { name: 'send' };
    if (hashNav[1] === 'receive') return { name: 'receive' };
    if (hashNav[1] === 'dev/loopback') return { name: 'loopback' };
  }
  let p = pathname;
  if (BASE !== '/' && p.toLowerCase().startsWith(BASE.toLowerCase())) {
    p = p.slice(BASE.length - 1);
  } else if (p.toLowerCase().startsWith('/hopkey')) {
    p = p.slice('/hopkey'.length) || '/';
  }
  p = p.replace(/\/+$/, '') || '/';
  if (p === '/' || p === '') return { name: 'home' };
  if (p === '/send') return { name: 'send' };
  if (p === '/receive') return { name: 'receive' };
  if (p === '/dev/loopback') return { name: 'loopback' };
  const m = /^\/r\/([^/]+)$/.exec(p);
  if (m) return { name: 'join', code: decodeURIComponent(m[1]!) };
  const d = /^\/d\/([A-Za-z0-9]{8})$/.exec(p);
  if (d) return { name: 'drop', id: d[1]!.toUpperCase(), key: hash.startsWith('#') ? hash.slice(1) : '' };
  return { name: 'notfound' };
}

export const href = (path: string): string => BASE + path.replace(/^\//, '');
export function navigate(path: string): void {
  history.pushState({}, '', href(path));
  window.dispatchEvent(new Event('hk-nav'));
  window.scrollTo(0, 0);
}

/** Absolute join link for a code (used in the sender's QR). */
export function joinUrl(code: string): string {
  return HASH_ROUTES ? `${location.origin}${BASE}#/r/${code}` : `${location.origin}${BASE}r/${code}`;
}
/** Absolute Encrypted Drop link. The 256-bit key lives in the #fragment, which browsers never send to any server. */
export function dropUrl(id: string, keyB64: string): string {
  return HASH_ROUTES ? `${location.origin}${BASE}#/d/${id}/${keyB64}` : `${location.origin}${BASE}d/${id}#${keyB64}`;
}
/** Absolute Instant QR link. The payload lives in the fragment, which browsers never send to a server. */
export const instantUrl = (b64: string): string => `${location.origin}${BASE}#/q/${b64}`;
