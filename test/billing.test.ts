import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import Stripe from 'stripe';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { reportUsage } from '../src/billing.js';
import { harness, type Harness } from './helpers.js';

const SECRET = 'whsec_test_secret'; // test-only signing secret, matches the harness config

let h: Harness;
beforeEach(async () => { h = await harness(); });
afterEach(() => h.stop());

let seq = 0;
function subEvent(type: string, created: number, sub: { status: string; customer?: string; price?: string; metadata?: Record<string, string> }, id = `evt_${++seq}`) {
  return {
    id, object: 'event', type, created, api_version: '2026-11-18', livemode: false,
    data: {
      object: {
        id: 'sub_1', object: 'subscription', customer: sub.customer ?? 'cus_1', status: sub.status,
        metadata: sub.metadata ?? {}, items: { object: 'list', data: [{ price: { id: sub.price ?? 'price_pro' } }] },
      },
    },
  };
}

async function deliver(event: object, opts: { secret?: string; tamper?: boolean } = {}) {
  const payload = JSON.stringify(event);
  const header = Stripe.webhooks.generateTestHeaderString({ payload, secret: opts.secret ?? SECRET });
  const res = await fetch(`${h.url}/stripe/webhook`, {
    method: 'POST',
    headers: { 'stripe-signature': header, 'content-type': 'application/json' },
    body: opts.tamper ? payload.replace('active', 'trialing') : payload,
  });
  return { status: res.status, body: await res.json() };
}

const planOf = (id: string) => (h.db.prepare('SELECT plan FROM accounts WHERE id = ?').get(id) as { plan: string }).plan;

function linkedAccount() {
  const acct = h.newKey('free');
  h.db.prepare('UPDATE accounts SET stripe_customer_id = ? WHERE id = ?').run('cus_1', acct.accountId);
  return acct;
}

describe('Stripe webhooks', () => {
  it('verifies the signature and upgrades the plan, which unlocks pro models', async () => {
    const { accountId, key } = linkedAccount();
    expect((await h.chat(key, { model: 'chat-large' })).status).toBe(404);
    const r = await deliver(subEvent('customer.subscription.created', 100, { status: 'active' }));
    expect(r).toEqual({ status: 200, body: { received: true, outcome: 'applied' } });
    expect(planOf(accountId)).toBe('pro');
    expect((await h.chat(key, { model: 'chat-large' })).status).toBe(200);
  });

  it('rejects a wrong secret, a tampered body and a missing signature with 400', async () => {
    const { accountId } = linkedAccount();
    const ev = subEvent('customer.subscription.created', 100, { status: 'active' });
    expect((await deliver(ev, { secret: 'whsec_other' })).status).toBe(400);
    expect((await deliver(ev, { tamper: true })).status).toBe(400);
    const res = await fetch(`${h.url}/stripe/webhook`, { method: 'POST', body: JSON.stringify(ev) });
    expect(res.status).toBe(400);
    expect(planOf(accountId)).toBe('free');
  });

  it('rejects a replayed signature older than the tolerance', async () => {
    linkedAccount();
    const payload = JSON.stringify(subEvent('customer.subscription.created', 100, { status: 'active' }));
    const old = Math.floor(Date.now() / 1000) - 3600;
    const header = Stripe.webhooks.generateTestHeaderString({ payload, secret: SECRET, timestamp: old });
    const res = await fetch(`${h.url}/stripe/webhook`, { method: 'POST', headers: { 'stripe-signature': header }, body: payload });
    expect(res.status).toBe(400);
  });

  it('handles a redelivered event once', async () => {
    const { accountId } = linkedAccount();
    const ev = subEvent('customer.subscription.created', 100, { status: 'active' });
    expect((await deliver(ev)).body.outcome).toBe('applied');
    h.db.prepare("UPDATE accounts SET plan = 'free' WHERE id = ?").run(accountId); // would be re-upgraded if reprocessed
    expect((await deliver(ev)).body.outcome).toBe('duplicate');
    expect(planOf(accountId)).toBe('free');
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM stripe_events').get()).toEqual({ n: 1 });
  });

  it('ignores an older event that arrives after a newer one', async () => {
    const { accountId } = linkedAccount();
    expect((await deliver(subEvent('customer.subscription.updated', 200, { status: 'unpaid' }))).body.outcome).toBe('applied');
    expect(planOf(accountId)).toBe('free');
    expect((await deliver(subEvent('customer.subscription.created', 100, { status: 'active' }))).body.outcome).toBe('stale');
    expect(planOf(accountId)).toBe('free');
  });

  it('keeps a canceled subscription canceled against a same-second update', async () => {
    const { accountId } = linkedAccount();
    await deliver(subEvent('customer.subscription.created', 100, { status: 'active' }));
    expect(planOf(accountId)).toBe('pro');
    expect((await deliver(subEvent('customer.subscription.deleted', 300, { status: 'canceled' }))).body.outcome).toBe('applied');
    expect(planOf(accountId)).toBe('free');
    expect((await deliver(subEvent('customer.subscription.updated', 300, { status: 'active' }))).body.outcome).toBe('stale');
    expect(planOf(accountId)).toBe('free');
  });

  it('keeps the paid plan while past_due (Stripe retry window)', async () => {
    const { accountId } = linkedAccount();
    await deliver(subEvent('customer.subscription.created', 100, { status: 'active' }));
    await deliver(subEvent('customer.subscription.updated', 200, { status: 'past_due' }));
    expect(planOf(accountId)).toBe('pro');
  });

  it('links a new customer through metadata.account_id, and reports unknown customers', async () => {
    const { accountId } = h.newKey('free');
    const r = await deliver(subEvent('customer.subscription.created', 100, { status: 'active', customer: 'cus_new', metadata: { account_id: accountId } }));
    expect(r.body.outcome).toBe('applied');
    expect(h.db.prepare('SELECT stripe_customer_id AS c FROM accounts WHERE id = ?').get(accountId)).toEqual({ c: 'cus_new' });
    const unknown = { ...subEvent('customer.subscription.created', 100, { status: 'active', customer: 'cus_nobody' }) };
    unknown.data.object.id = 'sub_2';
    expect((await deliver(unknown)).body.outcome).toBe('unknown_account');
  });

  it('ignores event types it does not handle', async () => {
    const r = await deliver({ id: 'evt_x', object: 'event', type: 'invoice.paid', created: 1, data: { object: {} } });
    expect(r.body.outcome).toBe('ignored');
  });
});

describe('usage reporting to Stripe meters', () => {
  it('sends one meter event per metered request, keyed by request id, and never resends', async () => {
    // A local server stands in for api.stripe.com, so the real stripe client serialises the requests.
    const received: { path: string; body: URLSearchParams; auth: string }[] = [];
    const fakeStripe = createServer(async (req, res) => {
      let raw = '';
      for await (const c of req) raw += c;
      received.push({ path: req.url!, body: new URLSearchParams(raw), auth: req.headers.authorization! });
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"object":"billing.meter_event"}');
    });
    await new Promise<void>((r) => fakeStripe.listen(0, '127.0.0.1', r));
    const stripe = new Stripe('sk_test_placeholder', {
      host: '127.0.0.1', port: (fakeStripe.address() as AddressInfo).port, protocol: 'http', maxNetworkRetries: 0,
    });

    const { key, accountId } = linkedAccount();
    const unlinked = h.newKey('free');
    await h.chat(key, {}, { 'idempotency-key': 'a' });
    await h.chat(key, { messages: [{ role: 'user', content: 'hello there' }] }, { 'idempotency-key': 'b' });
    await h.chat(unlinked.key); // no Stripe customer: nothing to report

    expect(await reportUsage(h.db, stripe, 'llm_tokens')).toBe(2);
    expect(await reportUsage(h.db, stripe, 'llm_tokens')).toBe(0);
    fakeStripe.close();

    expect(received.map((r) => r.path)).toEqual(['/v1/billing/meter_events', '/v1/billing/meter_events']);
    expect(received.map((r) => [r.body.get('identifier'), r.body.get('payload[value]'), r.body.get('payload[stripe_customer_id]')])).toEqual([
      [`${accountId}:a`, '12', 'cus_1'],
      [`${accountId}:b`, '18', 'cus_1'],
    ]);
    expect(received[0]!.body.get('event_name')).toBe('llm_tokens');
    expect(received[0]!.auth).toBe('Bearer sk_test_placeholder');
  });
});
