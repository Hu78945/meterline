import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { harness, type Harness } from './helpers.js';

let h: Harness;
beforeEach(async () => { h = await harness(); });
afterEach(() => h.stop());

const provider = (accountId: string) =>
  (h.db.prepare('SELECT provider, model, status FROM usage WHERE account_id = ?').get(accountId) as Record<string, string>);

describe('model routing and fallback', () => {
  it.each(['fail500', 'rate429', 'hang'] as const)('falls back to the second provider when the first answers %s', async (mode) => {
    const { key, accountId } = h.newKey();
    h.primary.mode = mode;
    const res = await h.chat(key);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-upstream-provider')).toBe('secondary');
    expect((await res.json()).choices[0].message.content).toBe('hi from secondary');
    expect(provider(accountId)).toEqual({ provider: 'secondary', model: 'small-b', status: 'done' });
  });

  it('returns 502 when every provider errors and 504 when they time out', async () => {
    const { key } = h.newKey();
    h.primary.mode = h.secondary.mode = 'fail500';
    expect((await h.chat(key)).status).toBe(502);
    h.primary.mode = h.secondary.mode = 'hang';
    expect((await h.chat(key)).status).toBe(504);
  });

  it('passes a provider 400 through without trying the fallback or billing', async () => {
    const { key, accountId } = h.newKey();
    h.primary.mode = 'bad400';
    const res = await h.chat(key);
    expect(res.status).toBe(400);
    expect(h.secondary.calls).toBe(0);
    expect(provider(accountId).status).toBe('failed');
  });

  it('falls back before the first streamed byte', async () => {
    const { key } = h.newKey();
    h.primary.mode = 'fail500';
    const res = await h.chat(key, { stream: true });
    expect(res.headers.get('x-upstream-provider')).toBe('secondary');
    expect(await res.text()).toContain('"content":"rom secondary"');
  });

  it('routes by plan: chat-large is pro only, and maps to the provider model', async () => {
    const free = h.newKey('free');
    const denied = await h.chat(free.key, { model: 'chat-large' });
    expect(denied.status).toBe(404);
    expect((await denied.json()).error.code).toBe('model_not_available');
    const pro = h.newKey('pro');
    const ok = await h.chat(pro.key, { model: 'chat-large' });
    expect((await ok.json()).model).toBe('large-1');
  });

  it('clamps max_tokens to the plan cap before calling upstream', async () => {
    const { key } = h.newKey('free');
    expect((await h.chat(key, { max_tokens: 100_000 })).status).toBe(200);
    expect((await h.chat(key, { max_tokens: 0 })).status).toBe(400);
  });

  it('clamps max_completion_tokens too, under the name the client used', async () => {
    const { key } = h.newKey('free');
    expect((await h.chat(key, { max_tokens: undefined, max_completion_tokens: 100_000 })).status).toBe(200);
    expect(h.primary.lastBody).toMatchObject({ max_completion_tokens: 512 });
    expect(h.primary.lastBody).not.toHaveProperty('max_tokens');
    expect((await h.chat(key, { max_tokens: 16, max_completion_tokens: 100_000 })).status).toBe(400);
    expect(h.primary.calls).toBe(1);
  });

  it.each([
    { n: 5 },
    { web_search_options: {} },
    { service_tier: 'priority' },
    { some_future_field: true },
  ])('refuses %j before calling a provider, and holds no tokens', async (extra) => {
    const { key, accountId } = h.newKey('free');
    const res = await h.chat(key, extra);
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toContain(Object.keys(extra)[0]);
    expect(h.primary.calls).toBe(0);
    expect(provider(accountId)).toBeUndefined();
  });

  it('accepts n: 1, unset fields sent as null or [], and the usual OpenAI settings', async () => {
    const { key } = h.newKey('free');
    const res = await h.chat(key, { n: 1, functions: [], web_search_options: null, temperature: 0.2, tools: [], user: 'u1' });
    expect(res.status).toBe(200);
    expect(h.primary.lastBody).toMatchObject({ temperature: 0.2, user: 'u1' });
  });

  it('counts tool definitions in the tokens it holds', async () => {
    h.config.plans.free!.monthlyTokens = 200;
    const { key } = h.newKey('free');
    const tools = [{ type: 'function', function: { name: 'f', description: 'x'.repeat(900) } }];
    expect((await h.chat(key)).status).toBe(200);
    expect((await h.chat(key, { tools })).status).toBe(402);
  });
});
