import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { loadConfig, type Config } from '../src/config.js';
import { createAccount, createApiKey, openDb, type DB } from '../src/db.js';
import { createGateway } from '../src/gateway.js';

export type FakeMode = 'ok' | 'fail500' | 'rate429' | 'hang' | 'hangMidStream' | 'bad400';

/**
 * Fake OpenAI-compatible provider. Usage is deterministic so tests can assert exact totals:
 * prompt_tokens = total characters of message contents, completion_tokens = min(max_tokens, 7).
 */
export class FakeProvider {
  mode: FakeMode = 'ok';
  delayMs = 0;
  calls = 0;
  lastBody: Record<string, unknown> = {};
  private server: Server;
  url = '';

  constructor(public name: string) {
    this.server = createServer(async (req, res) => {
      this.calls++;
      let raw = '';
      for await (const c of req) raw += c;
      const body = JSON.parse(raw);
      this.lastBody = body;
      if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
      if (this.mode === 'hang') return; // never answers
      if (this.mode === 'fail500') return void res.writeHead(500).end('{"error":"boom"}');
      if (this.mode === 'rate429') return void res.writeHead(429).end('{"error":"slow down"}');
      if (this.mode === 'bad400') return void res.writeHead(400, { 'content-type': 'application/json' }).end('{"error":{"message":"bad"}}');
      const prompt = body.messages.reduce((n: number, m: { content: string }) => n + m.content.length, 0);
      const completion = Math.min(body.max_tokens ?? body.max_completion_tokens ?? 7, 7);
      const text = `hi from ${this.name}`;
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const piece of [text.slice(0, 4), text.slice(4)]) {
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: piece } }] })}\n\n`);
        }
        if (this.mode === 'hangMidStream') return; // some content, then silence
        if (body.stream_options?.include_usage) {
          res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion } })}\n\n`);
        }
        return void res.end('data: [DONE]\n\n');
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'chatcmpl-fake', object: 'chat.completion', model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
        usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion },
      }));
    });
  }

  async start() {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }
  stop() {
    this.server.closeAllConnections();
    return new Promise<void>((r) => this.server.close(() => r()));
  }
}

export interface Harness {
  db: DB;
  config: Config;
  url: string;
  primary: FakeProvider;
  secondary: FakeProvider;
  newKey: (plan?: string) => { accountId: string; key: string };
  chat: (key: string, body?: Record<string, unknown>, headers?: Record<string, string>) => Promise<Response>;
  stop: () => Promise<void>;
}

export async function harness(tweak: (c: Config) => void = () => {}): Promise<Harness> {
  const primary = await new FakeProvider('primary').start();
  const secondary = await new FakeProvider('secondary').start();
  const config = loadConfig({ STRIPE_WEBHOOK_SECRET: 'whsec_test_secret', STRIPE_PRICE_PLANS: 'price_pro=pro' });
  config.providers.primary!.baseUrl = primary.url;
  config.providers.secondary!.baseUrl = secondary.url;
  config.upstreamTimeoutMs = 300;
  // Generous limits by default; individual tests tighten them.
  config.plans = structuredClone(config.plans);
  for (const p of Object.values(config.plans)) Object.assign(p, { ratePerSec: 1000, burst: 1000, concurrency: 1000 });
  tweak(config);
  const db = openDb();
  const server = createGateway(db, config);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    db, config, url, primary, secondary,
    newKey(plan = 'free') {
      const accountId = createAccount(db, `${Math.random()}@example.com`, plan);
      return { accountId, key: createApiKey(db, accountId) };
    },
    chat(key, body = {}, headers = {}) {
      return fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ model: 'chat-small', messages: [{ role: 'user', content: 'hello' }], max_tokens: 16, ...body }),
      });
    },
    async stop() {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      await primary.stop();
      await secondary.stop();
      db.close();
    },
  };
}
