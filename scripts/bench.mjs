// Gateway overhead benchmark: the same load against the fake provider directly, then through the gateway.
// Provider, gateway and load generator run as three separate processes so they don't share an event loop.
// Usage: npm run build && node scripts/bench.mjs [requests=20000] [concurrency=32]
import { fork } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';

const role = process.argv[2];

if (role === 'provider') {
  const { FakeProvider } = await import('../dist/test/helpers.js');
  const p = await new FakeProvider('primary').start();
  process.send(p.url);
} else if (role === 'gateway') {
  const { loadConfig } = await import('../dist/src/config.js');
  const { openDb, createAccount, createApiKey } = await import('../dist/src/db.js');
  const { createGateway } = await import('../dist/src/gateway.js');
  const config = loadConfig({ PRIMARY_BASE_URL: process.argv[3] });
  // Lift the per-key limits so the benchmark measures the request path, not the limiter saying no.
  Object.assign(config.plans.pro, { ratePerSec: 1e9, burst: 1e9, concurrency: 1e9, monthlyTokens: 1e12 });
  const db = openDb(process.argv[4]); // a real file in WAL mode, as in production
  const accountId = createAccount(db, 'bench@example.com', 'pro');
  const key = createApiKey(db, accountId);
  const server = createGateway(db, config);
  server.listen(0, '127.0.0.1', () => process.send({ url: `http://127.0.0.1:${server.address().port}`, key }));
} else {
  const total = Number(process.argv[2] ?? 20_000);
  const concurrency = Number(process.argv[3] ?? 32);
  const dir = mkdtempSync(join(tmpdir(), 'meterline-bench-'));
  const spawn = (...args) =>
    new Promise((resolve) => {
      const child = fork(process.argv[1], args, { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
      child.once('message', (msg) => resolve({ child, msg }));
    });
  const provider = await spawn('provider');
  const gateway = await spawn('gateway', provider.msg, join(dir, 'bench.db'));

  const body = JSON.stringify({ model: 'chat-small', messages: [{ role: 'user', content: 'hello, how are you?' }], max_tokens: 16 });
  async function run(url, headers, n) {
    const lat = [];
    let next = 0;
    let errors = 0;
    const started = performance.now();
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (next < n) {
        next++;
        const t = performance.now();
        const res = await fetch(`${url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });
        await res.arrayBuffer();
        if (res.status !== 200) errors++;
        lat.push(performance.now() - t);
      }
    }));
    const secs = (performance.now() - started) / 1000;
    lat.sort((a, b) => a - b);
    const q = (p) => lat[Math.min(lat.length - 1, Math.floor(p * lat.length))];
    return { requests: n, errors, rps: Math.round(n / secs), p50: q(0.5), p95: q(0.95), p99: q(0.99) };
  }

  const direct = { authorization: 'Bearer x' };
  const viaGw = { authorization: `Bearer ${gateway.msg.key}` };
  await run(provider.msg, direct, 2000); // warm-up
  await run(gateway.msg.url, viaGw, 2000);
  const a = await run(provider.msg, direct, total);
  const b = await run(gateway.msg.url, viaGw, total);
  const ms = (x) => x.toFixed(2);
  console.log(`Node ${process.version}, ${cpus()[0].model}, ${cpus().length} cores; ${total} requests, concurrency ${concurrency}, non-streaming`);
  console.log('| Path | req/s | p50 ms | p95 ms | p99 ms | errors |');
  console.log('|---|---|---|---|---|---|');
  for (const [name, r] of [['fake provider, direct', a], ['through meterline', b]]) {
    console.log(`| ${name} | ${r.rps} | ${ms(r.p50)} | ${ms(r.p95)} | ${ms(r.p99)} | ${r.errors} |`);
  }
  console.log(`Added latency: p50 +${ms(b.p50 - a.p50)} ms, p95 +${ms(b.p95 - a.p95)} ms`);
  provider.child.kill();
  gateway.child.kill();
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(dir, 'bench.db'));
  const m = db.prepare("SELECT COUNT(*) AS n, SUM(total_tokens) AS tokens FROM usage WHERE status = 'done'").get();
  console.log(`Metered rows: ${m.n} (expected ${total + 2000}), tokens: ${m.tokens} (expected ${(total + 2000) * 26})`);
  db.close();

  // The metering transactions alone, in process: key lookup + reserve + settle on a WAL file.
  const { openDb, createAccount, createApiKey, lookupKey } = await import('../dist/src/db.js');
  const { reserve, settle } = await import('../dist/src/metering.js');
  const mdb = openDb(join(dir, 'micro.db'));
  const acct = createAccount(mdb, 'micro@example.com', 'pro');
  const k = createApiKey(mdb, acct);
  const n = 20_000;
  const t0 = performance.now();
  for (let i = 0; i < n; i++) {
    const ids = { accountId: acct, requestId: `r${i}`, period: '2026-12', quota: 1e12, now: Date.now() };
    lookupKey(mdb, k);
    reserve(mdb, { ...ids, bodyHash: 'h', reserved: 30 });
    settle(mdb, { ...ids, promptTokens: 19, completionTokens: 7, source: 'provider', provider: 'p', model: 'm', response: '{}' });
  }
  console.log(`SQLite metering per request (key lookup + reserve + settle, ${n} runs): ${((performance.now() - t0) / n * 1000).toFixed(1)} µs`);
  mdb.close();
  rmSync(dir, { recursive: true, force: true });
}
