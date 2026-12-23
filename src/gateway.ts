import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import Stripe from 'stripe';
import { applyStripeEvent } from './billing.js';
import type { Config, Plan } from './config.js';
import { type DB, type KeyAccount, committedTokens, lookupKey, periodOf, sha256, usedTokens, q } from './db.js';
import { Concurrency, StrikeCounter, TokenBuckets, clientIp, trustedProxyList, type Clock } from './limits.js';
import { type UsageRow, alerts, breakdown, fail, reserve, settle } from './metering.js';
import { callUpstream } from './upstream.js';
import { USAGE_PAGE, USAGE_PAGE_HEADERS } from './usagePage.js';

const MAX_BODY = 1024 * 1024;

class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public headers: Record<string, string> = {},
  ) {
    super(message);
  }
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(text);
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, 'body_too_large', 'Request body over 1 MiB');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Rough upper bound for a prompt's tokens before the provider counts them exactly. */
const estimateTokens = (text: string) => Math.ceil(text.length / 3);

// Fields forwarded to the provider. Any other is refused, because it could cost tokens the reservation
// doesn't cover (`n`, a provider-run search, a paid service tier), including fields providers add later.
const FORWARDED = new Set([
  'model', 'messages', 'max_tokens', 'max_completion_tokens', 'stream', 'stream_options', 'n',
  'temperature', 'top_p', 'stop', 'seed', 'presence_penalty', 'frequency_penalty', 'logit_bias', 'logprobs', 'top_logprobs',
  'tools', 'tool_choice', 'parallel_tool_calls', 'response_format', 'reasoning_effort', 'user',
]);

/** Null and an empty list ask for nothing, so they are dropped rather than refused. */
const isUnset = (v: unknown) => v === undefined || v === null || (Array.isArray(v) && v.length === 0);

function forwardedFields(body: Record<string, unknown>): Record<string, unknown> {
  const out = Object.fromEntries(Object.entries(body).filter(([, v]) => !isUnset(v)));
  const unknown = Object.keys(out).find((k) => !FORWARDED.has(k));
  if (unknown) throw new HttpError(400, 'unsupported_field', `The field "${unknown}" is not supported`);
  if (out.n !== undefined && out.n !== 1) throw new HttpError(400, 'unsupported_field', '`n` must be 1');
  if (out.max_tokens !== undefined && out.max_completion_tokens !== undefined) {
    throw new HttpError(400, 'invalid_request', 'Send `max_tokens` or `max_completion_tokens`, not both');
  }
  return out;
}

export function createGateway(db: DB, config: Config, now: Clock = Date.now): Server {
  const trusted = trustedProxyList(config.trustedProxies);
  const buckets = new TokenBuckets(now);
  const concurrency = new Concurrency();
  const a = config.abuse;
  const badKeyIps = new StrikeCounter(a.invalidKeyLimit, a.invalidKeyWindowMs, a.ipBlockMs, now);
  const burstyKeys = new StrikeCounter(a.rateLimitStrikes, a.strikeWindowMs, a.keyBlockMs, now);

  function authenticate(req: IncomingMessage): KeyAccount {
    const ip = clientIp(req, trusted);
    const ipBlock = badKeyIps.blockedFor(ip);
    if (ipBlock) throw new HttpError(429, 'temporarily_blocked', 'Too many invalid API keys from this address', { 'retry-after': String(ipBlock) });
    const auth = req.headers.authorization;
    const key = auth?.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    const account = key ? lookupKey(db, key) : undefined;
    if (!account) {
      badKeyIps.strike(ip);
      throw new HttpError(401, 'invalid_api_key', 'Missing or invalid API key', { 'www-authenticate': 'Bearer' });
    }
    const keyBlock = burstyKeys.blockedFor(account.keyHash);
    if (keyBlock) throw new HttpError(429, 'temporarily_blocked', 'Key blocked after sustained rate-limit violations', { 'retry-after': String(keyBlock) });
    return account;
  }

  const planOf = (account: KeyAccount): Plan => config.plans[account.plan] ?? config.plans.free!;

  async function chat(req: IncomingMessage, res: ServerResponse) {
    const account = authenticate(req);
    const plan = planOf(account);
    const wait = buckets.take(account.keyHash, plan.ratePerSec, plan.burst);
    if (wait) {
      burstyKeys.strike(account.keyHash);
      throw new HttpError(429, 'rate_limited', 'Rate limit exceeded', { 'retry-after': String(wait) });
    }
    if (!concurrency.acquire(account.keyHash, plan.concurrency)) {
      throw new HttpError(429, 'concurrency_limited', `At most ${plan.concurrency} requests in flight per key`, { 'retry-after': '1' });
    }
    try {
      await meteredChat(req, res, account, plan);
    } finally {
      concurrency.release(account.keyHash);
    }
  }

  async function meteredChat(req: IncomingMessage, res: ServerResponse, account: KeyAccount, plan: Plan) {
    const raw = await readBody(req);
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(raw.toString('utf8'));
    } catch {
      throw new HttpError(400, 'invalid_json', 'Body is not valid JSON');
    }
    if (!body || typeof body !== 'object' || !Array.isArray(body.messages) || body.messages.length === 0) {
      throw new HttpError(400, 'invalid_request', '`messages` must be a non-empty array');
    }
    const model = String(body.model ?? '');
    const routes = plan.models[model];
    if (!routes) throw new HttpError(404, 'model_not_available', `Model "${model}" is not available on the ${account.plan} plan`);
    const fields = forwardedFields(body);
    const limitField = fields.max_completion_tokens !== undefined ? 'max_completion_tokens' : 'max_tokens';
    const requested = Number(fields[limitField] ?? plan.maxTokensCap);
    if (!Number.isInteger(requested) || requested < 1) throw new HttpError(400, 'invalid_request', `\`${limitField}\` must be a positive integer`);
    const maxTokens = Math.min(requested, plan.maxTokensCap);

    const idem = req.headers['idempotency-key'];
    if (typeof idem === 'string' && (idem.length === 0 || idem.length > 200)) throw new HttpError(400, 'invalid_request', 'Idempotency-Key must be 1-200 chars');
    const requestId = typeof idem === 'string' ? idem : randomUUID();
    const t = now();
    const period = periodOf(t);
    const promptEstimate = estimateTokens(
      [fields.messages, fields.tools, fields.response_format].map((v) => (v ? JSON.stringify(v) : '')).join(''),
    );
    const ids = { accountId: account.accountId, requestId };

    const r = reserve(db, { ...ids, bodyHash: sha256(raw), period, reserved: promptEstimate + maxTokens, quota: plan.monthlyTokens, now: t });
    if (r.kind === 'over_quota') throw new HttpError(402, 'quota_exceeded', `Monthly quota of ${r.quota} tokens reached for ${period}`, { 'retry-after': String(secondsToNextPeriod(t)) });
    if (r.kind === 'conflict') throw new HttpError(422, 'idempotency_key_reused', 'Idempotency-Key was used with a different body');
    if (r.kind === 'in_progress') throw new HttpError(409, 'request_in_progress', 'A request with this Idempotency-Key is still running', { 'retry-after': '1' });
    if (r.kind === 'replay') {
      if (r.response === null) throw new HttpError(409, 'already_completed', 'This streamed request already completed and cannot be replayed');
      return send(res, 200, r.response, { 'idempotent-replayed': 'true', 'x-request-id': requestId });
    }

    const stream = body.stream === true;
    const upstreamBody = { ...fields, [limitField]: maxTokens, ...(stream ? { stream_options: { include_usage: true } } : {}) };
    const clientGone = new AbortController();
    res.on('close', () => { if (!res.writableFinished) clientGone.abort(); });

    let result;
    try {
      result = await callUpstream(routes, config.providers, upstreamBody, config.upstreamTimeoutMs, clientGone.signal);
    } catch (err) {
      fail(db, account.accountId, requestId); // client left before any upstream answered
      throw err;
    }
    const settleWith = (route: { provider: string; model: string }, promptTokens: number, completionTokens: number, source: 'provider' | 'estimate', response: string | null) =>
      settle(db, { ...ids, period, quota: plan.monthlyTokens, now: now(), promptTokens, completionTokens, source, provider: route.provider, model: route.model, response });

    if (result.kind === 'exhausted') {
      fail(db, account.accountId, requestId);
      console.log(JSON.stringify({ event: 'upstream_exhausted', requestId, errors: result.errors }));
      throw new HttpError(result.timedOut ? 504 : 502, 'upstream_unavailable', 'All upstream providers failed');
    }
    if (result.kind === 'client_error') {
      fail(db, account.accountId, requestId);
      return send(res, result.status, result.text);
    }
    const headers = { 'x-request-id': requestId, 'x-upstream-provider': result.route.provider };
    if (result.kind === 'json') {
      let usage: { prompt_tokens?: number; completion_tokens?: number } | undefined;
      try {
        usage = JSON.parse(result.text).usage;
      } catch { /* metered by estimate below */ }
      if (usage && Number.isInteger(usage.prompt_tokens) && Number.isInteger(usage.completion_tokens)) {
        settleWith(result.route, usage.prompt_tokens!, usage.completion_tokens!, 'provider', result.text);
      } else {
        settleWith(result.route, promptEstimate, maxTokens, 'estimate', result.text);
      }
      return send(res, result.status, result.text, headers);
    }

    // Streaming passthrough: forward bytes as they arrive, read the final usage chunk on the side.
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', ...headers });
    const reader = result.body.getReader();
    clientGone.signal.addEventListener('abort', () => void reader.cancel().catch(() => {}), { once: true });
    const limit = setTimeout(() => void reader.cancel().catch(() => {}), config.streamMaxMs);
    const decoder = new TextDecoder();
    let pending = '';
    let usage: { prompt_tokens: number; completion_tokens: number } | undefined;
    let contentChars = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(value);
        pending += decoder.decode(value, { stream: true });
        const lines = pending.split('\n');
        pending = lines.pop()!;
        for (const line of lines) {
          if (!line.startsWith('data: ') || line === 'data: [DONE]') continue;
          try {
            const chunk = JSON.parse(line.slice(6));
            if (chunk.usage) usage = chunk.usage;
            contentChars += chunk.choices?.[0]?.delta?.content?.length ?? 0;
          } catch { /* not JSON: forwarded untouched */ }
        }
      }
    } catch { /* upstream or client dropped mid-stream: bill what was produced */ } finally { clearTimeout(limit); }
    if (usage) settleWith(result.route, usage.prompt_tokens, usage.completion_tokens, 'provider', null);
    else settleWith(result.route, promptEstimate, Math.min(maxTokens, Math.ceil(contentChars / 3)), 'estimate', null);
    res.end();
  }

  function usageReport(req: IncomingMessage, res: ServerResponse) {
    const account = authenticate(req);
    const plan = planOf(account);
    const period = periodOf(now());
    send(res, 200, {
      account: account.accountId,
      plan: account.plan,
      period,
      quota: plan.monthlyTokens,
      used: usedTokens(db, account.accountId, period),
      reserved_in_flight: committedTokens(db, account.accountId, period) - usedTokens(db, account.accountId, period),
      alerts: alerts(db, account.accountId, period),
    });
  }

  /** The name customers ask for (`chat-small`), from the upstream route that answered. */
  function publicModel(route: { provider: string; model: string }): string {
    for (const plan of Object.values(config.plans)) {
      for (const [name, routes] of Object.entries(plan.models)) {
        if (routes.some((r) => r.provider === route.provider && r.model === route.model)) return name;
      }
    }
    return route.model; // a route since removed from the config
  }

  function usageBreakdown(req: IncomingMessage, res: ServerResponse) {
    const account = authenticate(req);
    const t = now();
    const current = periodOf(t);
    const period = new URL(req.url!, 'http://localhost').searchParams.get('period') ?? current;
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw new HttpError(400, 'invalid_request', '`period` must be a month as YYYY-MM');
    const { routes, days } = breakdown(db, account.accountId, period);
    const models = new Map<string, UsageRow>();
    for (const { provider, model, ...row } of routes) {
      const name = publicModel({ provider, model });
      const sum = models.get(name);
      if (!sum) models.set(name, row);
      else for (const k of Object.keys(sum) as (keyof UsageRow)[]) sum[k] += row[k];
    }
    const start = Date.parse(`${period}-01T00:00:00Z`);
    const length = t - start + secondsToNextPeriod(t) * 1000;
    send(res, 200, {
      period,
      ...(period === current ? { projected_tokens: Math.round((usedTokens(db, account.accountId, period) * length) / Math.max(t - start, 1)) } : {}),
      by_model: [...models].map(([model, row]) => ({ model, ...row })).sort((x, y) => y.total_tokens - x.total_tokens),
      by_day: days,
    });
  }

  async function stripeWebhook(req: IncomingMessage, res: ServerResponse) {
    if (!config.stripe.webhookSecret) throw new HttpError(503, 'not_configured', 'STRIPE_WEBHOOK_SECRET is not set');
    const raw = await readBody(req);
    let event: Stripe.Event;
    try {
      event = Stripe.webhooks.constructEvent(raw, String(req.headers['stripe-signature'] ?? ''), config.stripe.webhookSecret);
    } catch {
      throw new HttpError(400, 'invalid_signature', 'Stripe signature verification failed');
    }
    const outcome = applyStripeEvent(db, event, config.stripe.priceToPlan);
    send(res, 200, { received: true, outcome });
  }

  return createServer(async (req, res) => {
    try {
      const path = (req.url ?? '/').split('?')[0];
      if (req.method === 'POST' && path === '/v1/chat/completions') return await chat(req, res);
      if (req.method === 'GET' && path === '/v1/usage') return usageReport(req, res);
      if (req.method === 'GET' && path === '/v1/usage/breakdown') return usageBreakdown(req, res);
      if (req.method === 'GET' && path === '/usage') return send(res, 200, USAGE_PAGE, USAGE_PAGE_HEADERS);
      if (req.method === 'POST' && path === '/stripe/webhook') return await stripeWebhook(req, res);
      if (req.method === 'GET' && path === '/healthz') {
        q(db, 'SELECT 1').get();
        return send(res, 200, { ok: true });
      }
      throw new HttpError(404, 'not_found', 'No such route');
    } catch (err) {
      if (res.headersSent) return void res.end();
      if (err instanceof HttpError) {
        return send(res, err.status, { error: { message: err.message, type: 'gateway_error', code: err.code } }, err.headers);
      }
      console.error(err);
      send(res, 500, { error: { message: 'Internal error', type: 'gateway_error', code: 'internal' } });
    }
  });
}

function secondsToNextPeriod(t: number): number {
  const d = new Date(t);
  return Math.ceil((Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) - t) / 1000);
}
