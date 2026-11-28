/**
 * Cloudflare Realtime TURN Credential Minting
 *
 * Calls Cloudflare's Realtime TURN API:
 *   POST https://rtc.live.cloudflare.com/v1/turn/keys/<TURN_KEY_ID>/credentials/generate-ice-servers
 *
 * Falls back cleanly to Cloudflare STUN (`stun:stun.cloudflare.com:3478`) when
 * TURN credentials are not configured.
 */

export interface IceServerEntry {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface IceConfigResult {
  iceServers: IceServerEntry[];
  turnEnabled: boolean;
  provider: 'cloudflare-turn' | 'cloudflare-stun-fallback';
  ttlSeconds?: number;
  warning?: string;
}

const DEFAULT_STUN_SERVERS: IceServerEntry[] = [
  { urls: ['stun:stun.cloudflare.com:3478'] },
];

let cachedIce: { result: IceConfigResult; expiresAtMs: number } | null = null;

export function isCloudflareTurnConfigured(): boolean {
  const keyId = process.env.CLOUDFLARE_TURN_KEY_ID || process.env.TURN_KEY_ID;
  const apiToken = process.env.CLOUDFLARE_TURN_API_TOKEN || process.env.TURN_KEY_API_TOKEN;
  return Boolean(keyId && apiToken);
}

export async function generateCloudflareIceServers(
  ttlOverride?: number
): Promise<IceConfigResult> {
  if (!ttlOverride && cachedIce && Date.now() < cachedIce.expiresAtMs) {
    return cachedIce.result;
  }

  const keyId = (process.env.CLOUDFLARE_TURN_KEY_ID || process.env.TURN_KEY_ID || '').trim();
  const apiToken = (
    process.env.CLOUDFLARE_TURN_API_TOKEN ||
    process.env.TURN_KEY_API_TOKEN ||
    ''
  ).trim();
  const ttl = ttlOverride ?? Number(process.env.CLOUDFLARE_TURN_TTL ?? 3600);

  if (!keyId || !apiToken) {
    return {
      iceServers: DEFAULT_STUN_SERVERS,
      turnEnabled: false,
      provider: 'cloudflare-stun-fallback',
    };
  }

  const endpoint = `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(
    keyId
  )}/credentials/generate-ice-servers`;

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ ttl }),
    });

    if (!res.ok) {
      const detail = await res.text();
      return {
        iceServers: DEFAULT_STUN_SERVERS,
        turnEnabled: false,
        provider: 'cloudflare-stun-fallback',
        warning: `Cloudflare TURN API returned HTTP ${res.status}: ${detail.slice(0, 200)}`,
      };
    }

    const payload = (await res.json()) as {
      iceServers?: IceServerEntry | IceServerEntry[];
    };
    const rawList = Array.isArray(payload.iceServers)
      ? payload.iceServers
      : payload.iceServers
        ? [payload.iceServers]
        : [];

    if (rawList.length === 0) {
      return {
        iceServers: DEFAULT_STUN_SERVERS,
        turnEnabled: false,
        provider: 'cloudflare-stun-fallback',
        warning: 'Cloudflare TURN API returned empty iceServers array',
      };
    }

    const normalized: IceServerEntry[] = [];
    for (const entry of rawList) {
      const urls = Array.isArray(entry.urls) ? entry.urls : [entry.urls];
      const stunUrls = urls.filter((u) => u.startsWith('stun:'));
      const turnUrls = urls.filter((u) => u.startsWith('turn:') || u.startsWith('turns:'));
      if (stunUrls.length > 0) normalized.push({ urls: stunUrls });
      if (turnUrls.length > 0) {
        normalized.push({
          urls: turnUrls,
          username: entry.username,
          credential: entry.credential,
        });
      }
    }

    const result: IceConfigResult = {
      iceServers: normalized.length > 0 ? normalized : rawList,
      turnEnabled: true,
      provider: 'cloudflare-turn',
      ttlSeconds: ttl,
    };
    if (!ttlOverride) {
      // Cache credentials until 5 minutes before expiry to avoid a blocking HTTP call on every dial
      const cacheMs = Math.max(30_000, (ttl - 300) * 1000);
      cachedIce = { result, expiresAtMs: Date.now() + cacheMs };
    }
    return result;
  } catch (err) {
    return {
      iceServers: DEFAULT_STUN_SERVERS,
      turnEnabled: false,
      provider: 'cloudflare-stun-fallback',
      warning: `Cloudflare TURN fetch error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Select minimal, fast ICE servers for werift's synchronous setLocalDescription() gatherer.
 *
 * werift awaits full ICE gathering across every entry in `iceServers` before resolving
 * `setLocalDescription(answer)`. Passing multiple TURN/STUN ports (especially UDP port 53,
 * which many routers/ISPs block) causes a ~10s stall waiting for STUN/TURN timeouts.
 *
 * - forceRelay === false: keep a single fast :3478 STUN entry (~20ms); the browser still
 *   receives all Cloudflare TURN credentials and can relay through TURN if needed.
 * - forceRelay === true: keep only the single :3478 UDP TURN server (~80ms).
 */
export function toWeriftIceServers(
  iceServers: IceServerEntry[],
  forceRelay = false
): Array<{ urls: string; username?: string; credential?: string }> {
  const stuns: Array<{ urls: string }> = [];
  const udpTurns: Array<{ urls: string; username?: string; credential?: string }> = [];

  for (const entry of iceServers) {
    const urlList = Array.isArray(entry.urls) ? entry.urls : [entry.urls];
    for (const u of urlList) {
      if (u.startsWith('stun:')) {
        stuns.push({ urls: u });
      } else if (u.startsWith('turn:') && !u.includes('transport=tcp')) {
        udpTurns.push({
          urls: u,
          username: entry.username,
          credential: entry.credential,
        });
      }
    }
  }

  const prefer3478 = <T extends { urls: string }>(list: T[]): T | undefined =>
    list.find((x) => x.urls.includes(':3478')) ?? list.find((x) => !x.urls.includes(':53')) ?? list[0];

  if (forceRelay) {
    const turn = prefer3478(udpTurns);
    if (turn) return [turn];
  }

  const stun = prefer3478(stuns);
  return stun ? [stun] : [{ urls: 'stun:stun.cloudflare.com:3478' }];
}
