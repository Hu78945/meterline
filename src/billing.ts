import type Stripe from 'stripe';
import { type DB, tx, q } from './db.js';

/** Statuses that keep the paid plan. past_due is Stripe's retry window, so access stays until it turns unpaid or canceled. */
const PAID = new Set(['active', 'trialing', 'past_due']);

export type WebhookOutcome = 'applied' | 'duplicate' | 'stale' | 'ignored' | 'unknown_account';

/**
 * Apply one verified Stripe event. The event id is recorded in the same transaction as the state
 * change, so a redelivery is a no-op and a crash halfway leaves neither (Stripe then retries).
 * Events can arrive out of order: a subscription only moves forward in event.created order, and a
 * canceled subscription never comes back from an older or same-second update.
 */
export function applyStripeEvent(db: DB, event: Stripe.Event, priceToPlan: Record<string, string>): WebhookOutcome {
  return tx(db, () => {
    const seen = q(db, 'INSERT OR IGNORE INTO stripe_events (id, type, outcome, received_at) VALUES (?, ?, ?, ?)')
      .run(event.id, event.type, 'pending', Date.now());
    if (!seen.changes) return 'duplicate';
    const outcome = handle(db, event, priceToPlan);
    q(db, 'UPDATE stripe_events SET outcome = ? WHERE id = ?').run(outcome, event.id);
    return outcome;
  });
}

function handle(db: DB, event: Stripe.Event, priceToPlan: Record<string, string>): WebhookOutcome {
  if (!event.type.startsWith('customer.subscription.')) return 'ignored';
  const sub = event.data.object as Stripe.Subscription;
  const customerId = typeof sub.customer === 'string' ? sub.customer : sub.customer.id;

  // Find the account: by Stripe customer, or by the account id put in the subscription's metadata at checkout.
  let account = q(db, 'SELECT id FROM accounts WHERE stripe_customer_id = ?').get(customerId) as { id: string } | undefined;
  if (!account && sub.metadata?.account_id) {
    account = q(db, 'SELECT id FROM accounts WHERE id = ?').get(sub.metadata.account_id) as { id: string } | undefined;
    if (account) q(db, 'UPDATE accounts SET stripe_customer_id = ? WHERE id = ?').run(customerId, account.id);
  }
  if (!account) return 'unknown_account';

  const prev = q(db, 'SELECT last_event_created AS at, canceled FROM subscriptions WHERE id = ?').get(sub.id) as
    | { at: number; canceled: number }
    | undefined;
  const isDelete = event.type === 'customer.subscription.deleted';
  if (prev && (event.created < prev.at || (prev.canceled && !isDelete))) return 'stale';

  const status = isDelete ? 'canceled' : sub.status;
  const price = sub.items?.data?.[0]?.price?.id;
  const plan = (price && priceToPlan[price]) || 'free';
  q(db, 
    `INSERT INTO subscriptions (id, account_id, status, plan, last_event_created, canceled) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET status = excluded.status, plan = excluded.plan,
       last_event_created = excluded.last_event_created, canceled = excluded.canceled`,
  ).run(sub.id, account.id, status, plan, event.created, status === 'canceled' ? 1 : 0);

  // ponytail: one subscription per account decides the plan. Several concurrent subscriptions would need a max() over them.
  q(db, 'UPDATE accounts SET plan = ? WHERE id = ?').run(PAID.has(status) ? plan : 'free', account.id);
  return 'applied';
}

/**
 * Send finished, unreported usage to Stripe as meter events. The identifier is the request id, so
 * Stripe dedupes a resend if the process dies between the API call and marking the row.
 */
export async function reportUsage(db: DB, stripe: Stripe, eventName: string, limit = 100): Promise<number> {
  const rows = q(db, 
      `SELECT u.account_id AS accountId, u.request_id AS requestId, u.total_tokens AS tokens, u.created_at AS createdAt,
              a.stripe_customer_id AS customer
         FROM usage u JOIN accounts a ON a.id = u.account_id
        WHERE u.status = 'done' AND u.reported_at IS NULL AND u.total_tokens > 0 AND a.stripe_customer_id IS NOT NULL
        LIMIT ?`,
    )
    .all(limit) as { accountId: string; requestId: string; tokens: number; createdAt: number; customer: string }[];
  const mark = q(db, 'UPDATE usage SET reported_at = ? WHERE account_id = ? AND request_id = ?');
  for (const r of rows) {
    await stripe.billing.meterEvents.create({
      event_name: eventName,
      identifier: `${r.accountId}:${r.requestId}`,
      timestamp: Math.floor(r.createdAt / 1000),
      payload: { stripe_customer_id: r.customer, value: String(r.tokens) },
    });
    mark.run(Date.now(), r.accountId, r.requestId);
  }
  return rows.length;
}
