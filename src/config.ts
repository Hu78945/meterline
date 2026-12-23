export interface Route {
  provider: string;
  model: string;
}

export interface Plan {
  /** Tokens (prompt + completion) per calendar month, UTC. */
  monthlyTokens: number;
  /** Token bucket: sustained requests per second, and burst size. */
  ratePerSec: number;
  burst: number;
  /** Requests in flight at once, per key. */
  concurrency: number;
  /** Upper bound on max_tokens a request may ask for. */
  maxTokensCap: number;
  /** Public model name -> ordered upstream routes (first is primary, the rest are fallbacks). */
  models: Record<string, Route[]>;
}

export interface Provider {
  baseUrl: string;
  apiKey: string;
}

export interface Config {
  plans: Record<string, Plan>;
  providers: Record<string, Provider>;
  upstreamTimeoutMs: number;
  /** Longest a stream may run after its first byte. */
  streamMaxMs: number;
  /** CIDRs whose CF-Connecting-IP header is believed (the CDN's egress ranges). */
  trustedProxies: string[];
  abuse: {
    invalidKeyLimit: number;
    invalidKeyWindowMs: number;
    ipBlockMs: number;
    rateLimitStrikes: number;
    strikeWindowMs: number;
    keyBlockMs: number;
  };
  stripe: {
    secretKey: string;
    webhookSecret: string;
    priceToPlan: Record<string, string>;
    meterEventName: string;
  };
}

export const PLANS: Record<string, Plan> = {
  free: {
    monthlyTokens: 50_000,
    ratePerSec: 1,
    burst: 5,
    concurrency: 2,
    maxTokensCap: 512,
    models: {
      'chat-small': [
        { provider: 'primary', model: 'small-1' },
        { provider: 'secondary', model: 'small-b' },
      ],
    },
  },
  pro: {
    monthlyTokens: 5_000_000,
    ratePerSec: 10,
    burst: 20,
    concurrency: 8,
    maxTokensCap: 4096,
    models: {
      'chat-small': [
        { provider: 'primary', model: 'small-1' },
        { provider: 'secondary', model: 'small-b' },
      ],
      'chat-large': [
        { provider: 'primary', model: 'large-1' },
        { provider: 'secondary', model: 'large-b' },
      ],
    },
  },
};

// Cloudflare's published egress ranges (https://www.cloudflare.com/ips/). Refresh when they change.
export const CLOUDFLARE_RANGES = [
  '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18',
  '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17',
  '162.158.0.0/15', '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
  '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32',
  '2a06:98c0::/29', '2c0f:f248::/32',
];

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const list = (v?: string) => (v ? v.split(',').map((s) => s.trim()).filter(Boolean) : []);
  const priceToPlan: Record<string, string> = {};
  for (const pair of list(env.STRIPE_PRICE_PLANS)) {
    const [price, plan] = pair.split('=');
    if (price && plan) priceToPlan[price] = plan;
  }
  return {
    plans: PLANS,
    providers: {
      primary: { baseUrl: env.PRIMARY_BASE_URL ?? 'http://127.0.0.1:9101', apiKey: env.PRIMARY_API_KEY ?? '' },
      secondary: { baseUrl: env.SECONDARY_BASE_URL ?? 'http://127.0.0.1:9102', apiKey: env.SECONDARY_API_KEY ?? '' },
    },
    upstreamTimeoutMs: Number(env.UPSTREAM_TIMEOUT_MS ?? 30_000),
    streamMaxMs: Number(env.STREAM_MAX_MS ?? 600_000),
    trustedProxies: env.TRUSTED_PROXIES === 'cloudflare' ? CLOUDFLARE_RANGES : list(env.TRUSTED_PROXIES),
    abuse: {
      invalidKeyLimit: 10,
      invalidKeyWindowMs: 60_000,
      ipBlockMs: 15 * 60_000,
      rateLimitStrikes: 50,
      strikeWindowMs: 60_000,
      keyBlockMs: 5 * 60_000,
    },
    stripe: {
      secretKey: env.STRIPE_SECRET_KEY ?? '',
      webhookSecret: env.STRIPE_WEBHOOK_SECRET ?? '',
      priceToPlan,
      meterEventName: env.STRIPE_METER_EVENT ?? 'llm_tokens',
    },
  };
}

/**
 * Age at which a pending request can no longer be running: every route timed out in turn, then a
 * stream of the maximum length, plus a minute of margin.
 */
export function staleAfterMs(c: Config): number {
  const routes = Math.max(...Object.values(c.plans).flatMap((p) => Object.values(p.models).map((r) => r.length)));
  return routes * c.upstreamTimeoutMs + c.streamMaxMs + 60_000;
}
