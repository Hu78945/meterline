// `npm run demo`: the gateway with one made-up customer and three weeks of made-up usage, to try the chat at /usage.
// Everything is in memory. No provider is called.
import { loadConfig } from '../dist/src/config.js';
import { addTotals, createAccount, createApiKey, openDb, periodOf, q } from '../dist/src/db.js';
import { createGateway } from '../dist/src/gateway.js';

const db = openDb();
const accountId = createAccount(db, 'demo@example.com', 'pro');
const key = createApiKey(db, accountId);
const add = q(db, `INSERT INTO usage (account_id, request_id, body_hash, period, status, reserved, prompt_tokens, completion_tokens, total_tokens, usage_source, provider, model, created_at)
  VALUES (?, ?, '', ?, 'done', 0, ?, ?, ?, 'provider', 'primary', ?, ?)`);
const DAY = 86_400_000;
for (let i = 0; i < 400; i++) {
  const at = Date.now() - ((i * 7919) % (21 * 24)) * (DAY / 24);
  const large = i % 4 === 0;
  const prompt = (large ? 9_000 : 2_000) + ((i * 7907) % 3_000);
  const completion = (large ? 3_000 : 500) + ((i * 6961) % 900);
  add.run(accountId, `demo-${i}`, periodOf(at), prompt, completion, prompt + completion, large ? 'large-1' : 'small-1', at);
  addTotals(db, accountId, periodOf(at), prompt + completion, 0);
}

const port = Number(process.env.PORT ?? 8080);
createGateway(db, loadConfig({})).listen(port, '127.0.0.1', () => {
  console.log(`Open http://localhost:${port}/usage and enter this demo key:\n${key}`);
});
