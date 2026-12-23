import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { periodOf, q } from '../src/db.js';
import { type Harness, harness } from './helpers.js';

let h: Harness;
beforeEach(async () => { h = await harness(); });
afterEach(() => h.stop());

const breakdown = async (key: string, query = '') => {
  const res = await fetch(`${h.url}/v1/usage/breakdown${query}`, { headers: { authorization: `Bearer ${key}` } });
  return { status: res.status, body: await res.json() as any };
};

describe('usage breakdown', () => {
  it('sums requests by public model name, whichever provider answered', async () => {
    const { key } = h.newKey('pro');
    await h.chat(key);
    h.primary.mode = 'fail500';
    await h.chat(key); // answered by the fallback, under another upstream model name
    h.primary.mode = 'ok';
    await h.chat(key, { model: 'chat-large' });
    const { body } = await breakdown(key);
    expect(body.by_model).toEqual([
      { model: 'chat-small', requests: 2, prompt_tokens: 10, completion_tokens: 14, total_tokens: 24 },
      { model: 'chat-large', requests: 1, prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
    ]);
    expect(body.by_day).toHaveLength(1);
    expect(body.by_day[0]).toMatchObject({ requests: 3, total_tokens: 36 });
    expect(body.projected_tokens).toBeGreaterThanOrEqual(36);
  });

  it('shows an account only its own finished requests', async () => {
    const mine = h.newKey();
    const other = h.newKey();
    await h.chat(other.key);
    h.primary.mode = h.secondary.mode = 'fail500';
    await h.chat(mine.key);
    expect((await breakdown(mine.key)).body.by_model).toEqual([]);
    expect((await breakdown('ml_wrong')).status).toBe(401);
  });

  it('reads an earlier month without a projection, and refuses a malformed one', async () => {
    const { key, accountId } = h.newKey();
    await h.chat(key);
    const created = Date.UTC(2020, 0, 31, 23, 59);
    q(h.db, 'UPDATE usage SET period = ?, created_at = ? WHERE account_id = ?').run(periodOf(created), created, accountId);
    const { body } = await breakdown(key, '?period=2020-01');
    expect(body.by_day).toMatchObject([{ day: '2020-01-31', total_tokens: 12 }]);
    expect(body).not.toHaveProperty('projected_tokens');
    expect((await breakdown(key, '?period=2020-13')).status).toBe(400);
  });
});

it('the usage page runs only the pinned chat script and its own inline script', async () => {
  const res = await fetch(`${h.url}/usage`);
  const html = await res.text();
  const csp = res.headers.get('content-security-policy')!;
  const inline = html.match(/<script>([\s\S]*)<\/script>/)![1]!;
  expect(res.headers.get('content-type')).toContain('text/html');
  expect(csp).toContain(`'sha256-${createHash('sha256').update(inline).digest('base64')}'`);
  expect(csp).toContain("frame-ancestors 'none'");
  expect(html).toMatch(/aiconnect-elements@\d+\.\d+\.\d+\/.*integrity="sha384-/);
  expect(html).toContain("'free-answers', 'false'");
});
