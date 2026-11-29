// Vercel Node.js Function: mints short-lived ephemeral TURN credentials via Cloudflare Realtime TURN
// (1 TB/month free across 300+ global edge cities) so Hopkey works across strict NATs, mobile CGNAT,
// corporate firewalls, and international connections — without ever exposing long-lived secrets in client JS.

interface IceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

const DEFAULT_STUN: IceServer[] = [
  { urls: ['stun:stun.cloudflare.com:3478'] },
  { urls: ['stun:stun.l.google.com:19302', 'stun:global.stun.twilio.com:3478'] },
];

const TURN_TTL_SECONDS = 3600; // 1 hour ephemeral credentials

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store, max-age=0',
    },
  });
}

function normalizeIceServers(raw: unknown): IceServer[] {
  const list = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? [raw] : [];
  return list.filter(
    (s): s is IceServer =>
      Boolean(s) &&
      typeof s === 'object' &&
      ('urls' in s) &&
      (typeof (s as IceServer).urls === 'string' || Array.isArray((s as IceServer).urls)),
  );
}

export async function GET(): Promise<Response> {
  const cfKeyId = process.env.CF_TURN_KEY_ID?.trim();
  const cfToken = process.env.CF_TURN_API_TOKEN?.trim();

  if (cfKeyId && cfToken) {
    try {
      const res = await fetch(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(cfKeyId)}/credentials/generate-ice-servers`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${cfToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ ttl: TURN_TTL_SECONDS }),
        },
      );

      if (res.ok) {
        const data = (await res.json()) as { iceServers?: unknown };
        const cfServers = normalizeIceServers(data.iceServers);
        if (cfServers.length > 0) {
          const hasRelay = cfServers.some((s) => {
            const urls = Array.isArray(s.urls) ? s.urls : [s.urls];
            return urls.some((u) => u.startsWith('turn:') || u.startsWith('turns:'));
          });
          return jsonResponse({
            iceServers: [...cfServers, DEFAULT_STUN[1]!],
            relayAvailable: hasRelay,
            ttl: TURN_TTL_SECONDS,
            provider: 'cloudflare',
          });
        }
      } else {
        console.error('[api/turn] Cloudflare TURN upstream error:', res.status, await res.text().catch(() => ''));
      }
    } catch (err) {
      console.error('[api/turn] Cloudflare TURN request failed:', err instanceof Error ? err.message : String(err));
    }
  }

  // Optional static server-side TURN fallback (still keeps credentials off the client bundle)
  const staticUrl = process.env.TURN_URL?.trim();
  if (staticUrl) {
    const urls = staticUrl.split(',').map((s) => s.trim()).filter(Boolean);
    if (urls.length > 0) {
      return jsonResponse({
        iceServers: [
          ...DEFAULT_STUN,
          {
            urls,
            username: process.env.TURN_USER?.trim() || undefined,
            credential: process.env.TURN_PASS?.trim() || undefined,
          },
        ],
        relayAvailable: true,
        ttl: TURN_TTL_SECONDS,
        provider: 'custom',
      });
    }
  }

  return jsonResponse({
    iceServers: DEFAULT_STUN,
    relayAvailable: false,
    ttl: 300,
    provider: 'stun-only',
  });
}
