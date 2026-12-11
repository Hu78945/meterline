import { BlockList, isIPv6 } from 'node:net';
import type { IncomingMessage } from 'node:http';

// ponytail: all limiter state is in process memory, so it is per instance. Running several
// instances needs a shared store (Redis, or a Cloudflare Durable Object per key).

export type Clock = () => number;

/** Token bucket per key. Returns 0 if allowed, else the seconds until a token is available. */
export class TokenBuckets {
  private buckets = new Map<string, { tokens: number; at: number }>();
  constructor(private now: Clock = Date.now) {}

  take(key: string, ratePerSec: number, burst: number): number {
    const now = this.now();
    const b = this.buckets.get(key) ?? { tokens: burst, at: now };
    b.tokens = Math.min(burst, b.tokens + ((now - b.at) / 1000) * ratePerSec);
    b.at = now;
    this.buckets.set(key, b);
    if (b.tokens >= 1) {
      b.tokens -= 1;
      return 0;
    }
    return Math.ceil((1 - b.tokens) / ratePerSec);
  }
}

/** Requests in flight per key. */
export class Concurrency {
  private inFlight = new Map<string, number>();
  acquire(key: string, cap: number): boolean {
    const n = this.inFlight.get(key) ?? 0;
    if (n >= cap) return false;
    this.inFlight.set(key, n + 1);
    return true;
  }
  release(key: string): void {
    const n = (this.inFlight.get(key) ?? 1) - 1;
    if (n <= 0) this.inFlight.delete(key);
    else this.inFlight.set(key, n);
  }
}

/**
 * Counts strikes in a fixed window; at `limit` strikes the subject is blocked for `blockMs`.
 * Used for invalid keys per client IP and for repeated rate-limit hits per key.
 */
export class StrikeCounter {
  private windows = new Map<string, { start: number; count: number }>();
  private blocked = new Map<string, number>();
  constructor(
    private limit: number,
    private windowMs: number,
    private blockMs: number,
    private now: Clock = Date.now,
  ) {}

  /** Seconds left on a block, or 0. */
  blockedFor(subject: string): number {
    const until = this.blocked.get(subject);
    if (!until) return 0;
    const left = until - this.now();
    if (left <= 0) {
      this.blocked.delete(subject);
      return 0;
    }
    return Math.ceil(left / 1000);
  }

  strike(subject: string): void {
    const now = this.now();
    if (this.windows.size > 100_000) this.prune(now); // bound memory under a spray of distinct IPs
    let w = this.windows.get(subject);
    if (!w || now - w.start >= this.windowMs) w = { start: now, count: 0 };
    w.count += 1;
    this.windows.set(subject, w);
    if (w.count >= this.limit) {
      this.blocked.set(subject, now + this.blockMs);
      this.windows.delete(subject);
      console.log(JSON.stringify({ event: 'abuse_block', subject, seconds: this.blockMs / 1000 }));
    }
  }

  private prune(now: number) {
    for (const [k, w] of this.windows) if (now - w.start >= this.windowMs) this.windows.delete(k);
  }
}

export function trustedProxyList(cidrs: string[]): BlockList {
  const list = new BlockList();
  for (const c of cidrs) {
    const [addr, bits] = c.split('/');
    list.addSubnet(addr!, Number(bits), isIPv6(addr!) ? 'ipv6' : 'ipv4');
  }
  return list;
}

/**
 * The client's IP. CF-Connecting-IP is believed only when the TCP peer is a trusted proxy
 * (Cloudflare's ranges); anyone else could set that header to dodge per-IP limits.
 */
export function clientIp(req: IncomingMessage, trusted: BlockList): string {
  let peer = req.socket.remoteAddress ?? '';
  if (peer.startsWith('::ffff:')) peer = peer.slice(7);
  const header = req.headers['cf-connecting-ip'];
  if (typeof header === 'string' && peer && trusted.check(peer, isIPv6(peer) ? 'ipv6' : 'ipv4')) return header.trim();
  return peer;
}
