import type { IncomingMessage } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { CLOUDFLARE_RANGES } from '../src/config.js';
import { StrikeCounter, TokenBuckets, clientIp, trustedProxyList } from '../src/limits.js';
import { harness, type Harness } from './helpers.js';

let h: Harness | undefined;
afterEach(async () => { await h?.stop(); h = undefined; });

describe('token bucket (unit, fake clock)', () => {
  it('allows the burst, then refills at the configured rate', () => {
    let t = 0;
    const b = new TokenBuckets(() => t);
    expect([1, 2, 3].map(() => b.take('k', 2, 3))).toEqual([0, 0, 0]);
    expect(b.take('k', 2, 3)).toBe(1); // 1 token at 2/s -> 0.5 s, rounded up
    t += 500;
    expect(b.take('k', 2, 3)).toBe(0);
    expect(b.take('k', 2, 3)).toBe(1);
    t += 10_000;
    expect([1, 2, 3, 4].map(() => b.take('k', 2, 3))).toEqual([0, 0, 0, 1]); // never above burst
  });
});

describe('strike counter (unit, fake clock)', () => {
  it('blocks at the limit and unblocks after the block time', () => {
    let t = 0;
    const s = new StrikeCounter(3, 1000, 5000, () => t);
    s.strike('ip');
    s.strike('ip');
    t += 1001; // window expired: count restarts
    s.strike('ip');
    s.strike('ip');
    expect(s.blockedFor('ip')).toBe(0);
    s.strike('ip');
    expect(s.blockedFor('ip')).toBe(5);
    t += 5000;
    expect(s.blockedFor('ip')).toBe(0);
  });
});

describe('client IP behind Cloudflare', () => {
  const trusted = trustedProxyList(CLOUDFLARE_RANGES);
  const req = (peer: string, cf?: string) => ({ socket: { remoteAddress: peer }, headers: cf ? { 'cf-connecting-ip': cf } : {} }) as unknown as IncomingMessage;

  it('believes CF-Connecting-IP only from a Cloudflare address', () => {
    expect(clientIp(req('173.245.48.10', '203.0.113.7'), trusted)).toBe('203.0.113.7');
    expect(clientIp(req('::ffff:104.16.0.1', '203.0.113.7'), trusted)).toBe('203.0.113.7');
    expect(clientIp(req('2606:4700::1', '2001:db8::5'), trusted)).toBe('2001:db8::5');
    expect(clientIp(req('198.51.100.9', '203.0.113.7'), trusted)).toBe('198.51.100.9'); // spoofed header ignored
    expect(clientIp(req('173.245.48.10'), trusted)).toBe('173.245.48.10');
  });
});

describe('gateway limits over HTTP', () => {
  it('returns 401 for a missing or unknown key', async () => {
    h = await harness();
    expect((await h.chat('')).status).toBe(401);
    const res = await h.chat('ml_not-a-key');
    expect(res.status).toBe(401);
    expect((await res.json()).error.code).toBe('invalid_api_key');
  });

  it('rate limits per key with 429 and Retry-After', async () => {
    h = await harness();
    Object.assign(h.config.plans.free!, { ratePerSec: 1, burst: 3 });
    const { key } = h.newKey();
    const other = h.newKey();
    const codes = [];
    for (let i = 0; i < 4; i++) codes.push((await h.chat(key)).status);
    expect(codes).toEqual([200, 200, 200, 429]);
    const res = await h.chat(key);
    expect(res.headers.get('retry-after')).toBe('1');
    expect((await res.json()).error.code).toBe('rate_limited');
    expect((await h.chat(other.key)).status).toBe(200); // buckets are per key
  });

  it('caps requests in flight per key', async () => {
    h = await harness();
    h.config.plans.free!.concurrency = 2;
    h.primary.delayMs = 150;
    const { key } = h.newKey();
    const res = await Promise.all(Array.from({ length: 5 }, () => h!.chat(key)));
    const codes = res.map((r) => r.status).sort();
    expect(codes).toEqual([200, 200, 429, 429, 429]);
    expect((await h.chat(key)).status).toBe(200); // slots released afterwards
  });

  it('blocks an IP that keeps sending invalid keys, even when it then sends a valid one', async () => {
    h = await harness((c) => { c.abuse.invalidKeyLimit = 3; });
    const { key } = h.newKey();
    for (let i = 0; i < 3; i++) expect((await h.chat(`ml_guess${i}`)).status).toBe(401);
    const res = await h.chat(key);
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('900');
    expect((await res.json()).error.code).toBe('temporarily_blocked');
  });

  it('blocks a key that keeps hammering past its rate limit', async () => {
    h = await harness((c) => { c.abuse.rateLimitStrikes = 3; });
    Object.assign(h.config.plans.free!, { ratePerSec: 0.01, burst: 1 });
    const { key } = h.newKey();
    expect((await h.chat(key)).status).toBe(200);
    for (let i = 0; i < 3; i++) expect((await (await h.chat(key)).json()).error.code).toBe('rate_limited');
    const res = await h.chat(key);
    expect((await res.json()).error.code).toBe('temporarily_blocked');
    expect(res.headers.get('retry-after')).toBe('300');
  });
});
