import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { periodOf, usedTokens } from '../src/db.js';
import { harness, type Harness } from './helpers.js';

let h: Harness;
afterEach(() => h.stop());

const rows = (accountId: string) =>
  h.db.prepare('SELECT status, total_tokens AS total, usage_source AS source FROM usage WHERE account_id = ?').all(accountId) as {
    status: string; total: number; source: string;
  }[];

const sumOfRows = (accountId: string) =>
  (h.db.prepare("SELECT SUM(total_tokens) AS n FROM usage WHERE account_id = ? AND status = 'done'").get(accountId) as { n: number }).n;

describe('metering', () => {
  beforeEach(async () => { h = await harness(); });

  it('records the exact provider token count for one request', async () => {
    const { key, accountId } = h.newKey();
    const res = await h.chat(key);
    expect(res.status).toBe(200);
    expect((await res.json()).choices[0].message.content).toBe('hi from primary');
    expect(rows(accountId)).toEqual([{ status: 'done', total: 5 + 7, source: 'provider' }]);
    const usage = await (await fetch(`${h.url}/v1/usage`, { headers: { authorization: `Bearer ${key}` } })).json();
    expect(usage).toMatchObject({ plan: 'free', used: 12, reserved_in_flight: 0 });
  });

  it('meters 200 parallel requests to the exact total', async () => {
    const { key, accountId } = h.newKey('pro');
    h.primary.delayMs = 5;
    const N = 200;
    const res = await Promise.all(
      Array.from({ length: N }, (_, i) => h.chat(key, { messages: [{ role: 'user', content: 'x'.repeat(i + 1) }] })),
    );
    expect(res.every((r) => r.status === 200)).toBe(true);
    // prompt = i+1 characters, completion = 7, for i in 0..N-1
    const expected = (N * (N + 1)) / 2 + 7 * N;
    expect(usedTokens(h.db, accountId, periodOf(Date.now()))).toBe(expected);
    expect(sumOfRows(accountId)).toBe(expected); // running total agrees with the per-request rows
    expect(rows(accountId)).toHaveLength(N);
    expect(h.primary.calls).toBe(N);
  });

  it('meters a retried request once: concurrent duplicates get 409, later retries are replayed', async () => {
    const { key, accountId } = h.newKey('pro');
    h.primary.delayMs = 50;
    const headers = { 'idempotency-key': 'req-123' };
    const first = await Promise.all(Array.from({ length: 20 }, () => h.chat(key, {}, headers)));
    const codes = first.map((r) => r.status).sort();
    expect(codes.filter((c) => c === 200)).toHaveLength(1);
    expect(codes.filter((c) => c === 409)).toHaveLength(19);

    const replay = await h.chat(key, {}, headers);
    expect(replay.status).toBe(200);
    expect(replay.headers.get('idempotent-replayed')).toBe('true');
    expect((await replay.json()).choices[0].message.content).toBe('hi from primary');
    expect(h.primary.calls).toBe(1);
    expect(rows(accountId)).toEqual([{ status: 'done', total: 12, source: 'provider' }]);
  });

  it('rejects an idempotency key reused with a different body', async () => {
    const { key } = h.newKey();
    expect((await h.chat(key, {}, { 'idempotency-key': 'k1' })).status).toBe(200);
    const res = await h.chat(key, { messages: [{ role: 'user', content: 'other' }] }, { 'idempotency-key': 'k1' });
    expect(res.status).toBe(422);
  });

  it('bills nothing when every provider fails, and lets the same request id retry', async () => {
    const { key, accountId } = h.newKey();
    h.primary.mode = 'fail500';
    h.secondary.mode = 'fail500';
    expect((await h.chat(key, {}, { 'idempotency-key': 'r1' })).status).toBe(502);
    expect(rows(accountId)).toEqual([{ status: 'failed', total: 0, source: null }]);
    h.primary.mode = 'ok';
    expect((await h.chat(key, {}, { 'idempotency-key': 'r1' })).status).toBe(200);
    expect(usedTokens(h.db, accountId, periodOf(Date.now()))).toBe(12);
  });

  it('meters a streamed response from its final usage chunk', async () => {
    const { key, accountId } = h.newKey();
    const res = await h.chat(key, { stream: true });
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    const text = await res.text();
    expect(text).toContain('"content":"hi f"');
    expect(text).toContain('data: [DONE]');
    expect(rows(accountId)).toEqual([{ status: 'done', total: 12, source: 'provider' }]);
  });
});

describe('monthly quota', () => {
  beforeEach(async () => {
    h = await harness((c) => { c.plans.free!.monthlyTokens = 100; });
  });

  it('cuts off with 402 before the quota is exceeded and raises 80% and 100% alerts once', async () => {
    const { key, accountId } = h.newKey();
    let ok = 0;
    let res: Response;
    for (;;) {
      res = await h.chat(key);
      if (res.status !== 200) break;
      ok++;
    }
    expect(res.status).toBe(402);
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await res.json()).error.code).toBe('quota_exceeded');
    const used = usedTokens(h.db, accountId, periodOf(Date.now()));
    expect(used).toBe(ok * 12);
    expect(used).toBeLessThanOrEqual(100);
    expect((await h.chat(key)).status).toBe(402); // stays cut off
    const usage = await (await fetch(`${h.url}/v1/usage`, { headers: { authorization: `Bearer ${key}` } })).json();
    expect(usage.alerts.map((a: { threshold: number }) => a.threshold)).toEqual([80, 100]);
  });

  it('never overshoots the quota under concurrency, because in-flight requests hold a reservation', async () => {
    const { key, accountId } = h.newKey();
    h.primary.delayMs = 30;
    const res = await Promise.all(Array.from({ length: 30 }, () => h.chat(key)));
    const ok = res.filter((r) => r.status === 200).length;
    expect(res.filter((r) => r.status === 402).length).toBe(30 - ok);
    expect(ok).toBeGreaterThan(0);
    expect(usedTokens(h.db, accountId, periodOf(Date.now()))).toBe(ok * 12);
    expect(ok * 12).toBeLessThanOrEqual(100);
    expect(sumOfRows(accountId)).toBe(ok * 12);
    const usage = await (await fetch(`${h.url}/v1/usage`, { headers: { authorization: `Bearer ${key}` } })).json();
    expect(usage.reserved_in_flight).toBe(0); // every reservation was settled or released
  });
});
