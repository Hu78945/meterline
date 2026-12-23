import { type DB, addTotals, committedTokens, tx, usedTokens, q } from './db.js';

export type Reservation =
  | { kind: 'reserved' }
  | { kind: 'replay'; response: string | null }
  | { kind: 'in_progress' }
  | { kind: 'conflict' } // same idempotency key, different body
  | { kind: 'over_quota'; used: number; quota: number };

export const ALERT_THRESHOLDS = [80, 100];

/**
 * Atomically: dedupe on (account, request id), check the quota counting in-flight reservations,
 * and hold `reserved` tokens. A retry of a finished request is replayed, never metered twice.
 */
export function reserve(
  db: DB,
  a: { accountId: string; requestId: string; bodyHash: string; period: string; reserved: number; quota: number; now: number },
): Reservation {
  return tx(db, () => {
    const prev = q(db, 'SELECT status, body_hash AS bodyHash, response FROM usage WHERE account_id = ? AND request_id = ?')
      .get(a.accountId, a.requestId) as { status: string; bodyHash: string; response: string | null } | undefined;
    if (prev) {
      if (prev.bodyHash !== a.bodyHash) return { kind: 'conflict' };
      if (prev.status === 'done') return { kind: 'replay', response: prev.response };
      if (prev.status === 'pending') return { kind: 'in_progress' };
      // 'failed': nothing was metered, so the retry may go ahead; drop the old row first.
      q(db, 'DELETE FROM usage WHERE account_id = ? AND request_id = ?').run(a.accountId, a.requestId);
    }
    const committed = committedTokens(db, a.accountId, a.period);
    if (committed + a.reserved > a.quota) {
      recordAlert(db, a.accountId, a.period, 100, usedTokens(db, a.accountId, a.period), a.quota, a.now);
      return { kind: 'over_quota', used: committed, quota: a.quota };
    }
    q(db, 
      `INSERT INTO usage (account_id, request_id, body_hash, period, status, reserved, created_at)
       VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
    ).run(a.accountId, a.requestId, a.bodyHash, a.period, a.reserved, a.now);
    addTotals(db, a.accountId, a.period, 0, a.reserved);
    return { kind: 'reserved' };
  });
}

export function settle(
  db: DB,
  a: {
    accountId: string; requestId: string; period: string; quota: number; now: number;
    promptTokens: number; completionTokens: number; source: 'provider' | 'estimate';
    provider: string; model: string; response: string | null;
  },
): void {
  const total = a.promptTokens + a.completionTokens;
  tx(db, () => {
    const row = q(db, 
      `UPDATE usage SET status = 'done', prompt_tokens = ?, completion_tokens = ?, total_tokens = ?,
              usage_source = ?, provider = ?, model = ?, response = ?
        WHERE account_id = ? AND request_id = ? AND status = 'pending' RETURNING reserved`,
    ).get(
      a.promptTokens, a.completionTokens, total, a.source,
      a.provider, a.model, a.response, a.accountId, a.requestId,
    ) as { reserved: number } | undefined;
    if (!row) return; // already settled or failed: never count twice
    addTotals(db, a.accountId, a.period, total, -row.reserved);
    const used = usedTokens(db, a.accountId, a.period);
    for (const t of ALERT_THRESHOLDS) {
      if (used * 100 >= a.quota * t) recordAlert(db, a.accountId, a.period, t, used, a.quota, a.now);
    }
  });
}

/** Upstream failed: release the reservation. Nothing is billed. */
export function fail(db: DB, accountId: string, requestId: string): void {
  tx(db, () => {
    const row = q(db, `UPDATE usage SET status = 'failed' WHERE account_id = ? AND request_id = ? AND status = 'pending' RETURNING period, reserved`)
      .get(accountId, requestId) as { period: string; reserved: number } | undefined;
    if (row) addTotals(db, accountId, row.period, 0, -row.reserved);
  });
}

/**
 * Release the holds of requests that can't be running any more: the process died between reserve and
 * settle. Nothing is billed, and the same request id may be retried. Returns how many were released.
 */
export function releaseStale(db: DB, now: number, staleAfter: number): number {
  return tx(db, () => {
    const rows = q(db, `UPDATE usage SET status = 'failed' WHERE reported_at IS NULL AND status = 'pending' AND created_at < ? RETURNING account_id AS accountId, period, reserved`)
      .all(now - staleAfter) as { accountId: string; period: string; reserved: number }[];
    for (const r of rows) addTotals(db, r.accountId, r.period, 0, -r.reserved);
    return rows.length;
  });
}

/** One alert per account, period and threshold; the primary key makes a repeat a no-op. */
function recordAlert(db: DB, accountId: string, period: string, threshold: number, used: number, quota: number, now: number) {
  const r = q(db, 'INSERT OR IGNORE INTO usage_alerts (account_id, period, threshold, used, quota, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(accountId, period, threshold, used, quota, now);
  if (r.changes) console.log(JSON.stringify({ event: 'usage_alert', accountId, period, threshold, used, quota }));
}

export function alerts(db: DB, accountId: string, period: string) {
  return q(db, 'SELECT threshold, used, quota, created_at AS createdAt FROM usage_alerts WHERE account_id = ? AND period = ? ORDER BY threshold')
    .all(accountId, period);
}

export interface UsageRow { requests: number; prompt_tokens: number; completion_tokens: number; total_tokens: number }

/**
 * One month's finished requests, by upstream route and by UTC day.
 * ponytail: sums the account's rows for the month on each call; add a daily totals table if months reach millions of rows.
 */
export function breakdown(db: DB, accountId: string, period: string) {
  const sums = `COUNT(*) AS requests, SUM(prompt_tokens) AS prompt_tokens, SUM(completion_tokens) AS completion_tokens, SUM(total_tokens) AS total_tokens
    FROM usage WHERE account_id = ? AND period = ? AND status = 'done'`;
  return {
    routes: q(db, `SELECT provider, model, ${sums} GROUP BY provider, model`).all(accountId, period) as unknown as (UsageRow & { provider: string; model: string })[],
    days: q(db, `SELECT date(created_at / 1000, 'unixepoch') AS day, ${sums} GROUP BY day ORDER BY day`).all(accountId, period) as unknown as (UsageRow & { day: string })[],
  };
}
