import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync, type StatementSync } from 'node:sqlite';

export type DB = DatabaseSync;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  plan TEXT NOT NULL DEFAULT 'free',
  stripe_customer_id TEXT UNIQUE,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS api_keys (
  hash TEXT PRIMARY KEY,               -- sha256 of the key; the key itself is never stored
  prefix TEXT NOT NULL,                -- first chars, to recognise a key in a dashboard
  account_id TEXT NOT NULL REFERENCES accounts(id),
  revoked_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS usage (
  account_id TEXT NOT NULL,
  request_id TEXT NOT NULL,            -- Idempotency-Key, or a generated id
  body_hash TEXT NOT NULL,
  period TEXT NOT NULL,                -- YYYY-MM, UTC
  status TEXT NOT NULL CHECK (status IN ('pending', 'done', 'failed')),
  reserved INTEGER NOT NULL,           -- upper bound held against the quota while pending
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  usage_source TEXT,                   -- 'provider' (exact) or 'estimate'
  provider TEXT,
  model TEXT,
  response TEXT,                       -- non-streaming body, replayed on a retry
  created_at INTEGER NOT NULL,
  reported_at INTEGER,                 -- sent to Stripe as a meter event
  PRIMARY KEY (account_id, request_id)
);
CREATE INDEX IF NOT EXISTS usage_unreported ON usage (reported_at, status);
-- Running totals per account and month, updated in the same transaction as each usage row,
-- so the quota check is one primary-key lookup instead of a SUM over the month's requests.
CREATE TABLE IF NOT EXISTS usage_totals (
  account_id TEXT NOT NULL,
  period TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,      -- tokens of finished requests
  reserved INTEGER NOT NULL DEFAULT 0,  -- tokens held by in-flight requests
  PRIMARY KEY (account_id, period)
);
CREATE TABLE IF NOT EXISTS usage_alerts (
  account_id TEXT NOT NULL,
  period TEXT NOT NULL,
  threshold INTEGER NOT NULL,          -- 80 or 100 (percent)
  used INTEGER NOT NULL,
  quota INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, period, threshold)
);
CREATE TABLE IF NOT EXISTS subscriptions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  status TEXT NOT NULL,
  plan TEXT NOT NULL,
  last_event_created INTEGER NOT NULL,
  canceled INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS stripe_events (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  outcome TEXT NOT NULL,
  received_at INTEGER NOT NULL
);
`;

export function openDb(path = ':memory:'): DB {
  const db = new DatabaseSync(path);
  // WAL + synchronous=NORMAL: a commit survives a process crash; a power loss can drop the last few commits.
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  return db;
}

const statements = new WeakMap<DB, Map<string, StatementSync>>();
/** Prepared statement, compiled once per connection. */
export function q(db: DB, sql: string): StatementSync {
  let cache = statements.get(db);
  if (!cache) statements.set(db, (cache = new Map()));
  let stmt = cache.get(sql);
  if (!stmt) cache.set(sql, (stmt = db.prepare(sql)));
  return stmt;
}

/** BEGIN IMMEDIATE takes the write lock up front, so a read-then-write inside cannot race another process. */
export function tx<T>(db: DB, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export const sha256 = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
export const periodOf = (ms: number) => new Date(ms).toISOString().slice(0, 7);

export function createAccount(db: DB, email: string, plan = 'free', stripeCustomerId?: string): string {
  const id = `acct_${randomUUID()}`;
  q(db, 'INSERT INTO accounts (id, email, plan, stripe_customer_id, created_at) VALUES (?, ?, ?, ?, ?)').run(
    id, email, plan, stripeCustomerId ?? null, Date.now(),
  );
  return id;
}

/** Returns the plaintext key once. Only its sha256 is stored: keys are 256-bit random, so a slow KDF adds nothing. */
export function createApiKey(db: DB, accountId: string): string {
  const key = `ml_${randomBytes(32).toString('base64url')}`;
  q(db, 'INSERT INTO api_keys (hash, prefix, account_id, created_at) VALUES (?, ?, ?, ?)').run(
    sha256(key), key.slice(0, 10), accountId, Date.now(),
  );
  return key;
}

export interface KeyAccount {
  keyHash: string;
  accountId: string;
  plan: string;
  stripeCustomerId: string | null;
}

export function lookupKey(db: DB, key: string): KeyAccount | undefined {
  const row = q(db, 
      `SELECT k.hash AS keyHash, a.id AS accountId, a.plan AS plan, a.stripe_customer_id AS stripeCustomerId
         FROM api_keys k JOIN accounts a ON a.id = k.account_id
        WHERE k.hash = ? AND k.revoked_at IS NULL`,
    )
    .get(sha256(key));
  return row as KeyAccount | undefined;
}

function totals(db: DB, accountId: string, period: string): { used: number; reserved: number } {
  const row = q(db, 'SELECT used, reserved FROM usage_totals WHERE account_id = ? AND period = ?').get(accountId, period);
  return (row as { used: number; reserved: number } | undefined) ?? { used: 0, reserved: 0 };
}

/** Tokens counted against the quota: finished requests plus what in-flight requests have reserved. */
export function committedTokens(db: DB, accountId: string, period: string): number {
  const t = totals(db, accountId, period);
  return t.used + t.reserved;
}

export function usedTokens(db: DB, accountId: string, period: string): number {
  return totals(db, accountId, period).used;
}

export function addTotals(db: DB, accountId: string, period: string, used: number, reserved: number): void {
  q(db, 
    `INSERT INTO usage_totals (account_id, period, used, reserved) VALUES (?, ?, ?, ?)
     ON CONFLICT (account_id, period) DO UPDATE SET used = used + excluded.used, reserved = reserved + excluded.reserved`,
  ).run(accountId, period, used, reserved);
}
