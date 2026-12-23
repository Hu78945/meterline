# meterline

A metered, OpenAI-compatible LLM gateway in TypeScript on Node.js. It sits between your users and the model providers and does the parts a paid AI plan needs:

- **Authentication** with API keys stored only as SHA-256 hashes.
- **Per-plan model routing** with fallback to a second provider on a 5xx, a 429, a network error or a timeout, including for streamed responses (before the first byte).
- **Exact token metering** from the provider's own `usage` numbers, recorded in SQLite in the same transaction as the quota check, idempotent on retries through `Idempotency-Key`.
- **Monthly quotas per plan** with a hard cutoff (`402`), and usage alerts at 80 % and 100 %.
- **Rate limits**: a token bucket and a concurrency cap per key (`429` with `Retry-After`).
- **Abuse blocking**: an IP that sprays invalid keys, or a key that keeps hammering past its rate limit, is blocked for a while.
- **Stripe billing in test mode**: plan changes come from signature-verified webhooks (idempotent, safe against out-of-order delivery), and usage goes to Stripe as billing meter events.

There is no web framework: `node:http`, `node:sqlite`, `fetch`, and the official `stripe` package are the whole runtime.

## Measured results

| What | Result |
|---|---|
| Metering under concurrency (`test/metering.test.ts`) | 200 parallel requests with different prompt sizes: metered total equals the exact expected sum (20,100 prompt + 1,400 completion tokens), 200 rows, and the running total equals the per-request rows |
| Retries | 20 concurrent requests with one `Idempotency-Key`: 1 reaches the provider, 19 get `409`; a later retry is replayed from the database (`Idempotent-Replayed: true`), and the request is metered once |
| Quota under concurrency | 30 parallel requests against a 100-token quota: usage stays at or under 100 every run, because in-flight requests hold a reservation |
| Load run (`npm run bench`), 22,000 requests through the gateway | **22,000 metered rows, 572,000 tokens, both exactly as expected**, 0 errors |
| Gateway overhead, 32 concurrent clients | **5,687 req/s**; p50 **4.61 ms** vs 1.38 ms direct (**+3.23 ms**), p95 9.40 ms vs 2.94 ms (**+6.46 ms**) |
| Gateway overhead, 1 client | p50 4.50 ms vs 1.92 ms direct (**+2.58 ms**), p95 +3.39 ms |
| SQLite cost inside that (key lookup + reserve + settle, two write transactions, WAL file) | **~49 µs per request** |
| Tests | **48 passed** (Vitest, about 1 s, no Docker, no network), on Node 22 and 24 in CI |

Benchmark conditions: Apple M3 Pro (11 cores, 18 GB), macOS 26.6, Node 24.18.1. The fake provider, the gateway and the load generator run as three separate processes on loopback; requests are non-streaming with a 19-character prompt and `max_tokens: 16`, after a 2,000-request warm-up. The fake provider answers instantly, so these numbers are the gateway's own cost; real providers take hundreds of milliseconds, which dwarfs it. Most of the added latency is the second HTTP hop (the gateway's `fetch` to the provider) and JSON handling, not SQLite.

The table is from the first release. A rerun on 2026-12-23, after the request-field and crash fixes below, gave 5,412 req/s and +3.32 ms p50 at 32 clients, with the same exact totals.

The first version computed the quota with `SUM(total_tokens)` over the month's rows. The same benchmark measured **269 req/s and +115 ms p50**, getting slower as rows piled up. Replacing it with a running-totals table updated in the same transaction, and caching prepared statements, brought it to the numbers above.

I also checked that the tests can fail: I disabled each defense in turn and confirmed the suite goes red. Ignoring in-flight reservations fails 1 test (quota overshoot under concurrency), removing the idempotency dedupe 3, the Stripe event-id dedupe 1, the event-ordering check 1, the "canceled stays canceled" rule 1, the trusted-proxy check on `CF-Connecting-IP` 1, and fallback on 5xx/429 5. These were manual runs, not a mutation-testing tool.

## Quickstart

```bash
npm install
npm run build

# create an account and an API key (printed once; only its hash is stored)
node dist/src/cli.js create-account you@example.com free

# point it at any OpenAI-compatible providers
PRIMARY_BASE_URL=https://api.provider-a.example PRIMARY_API_KEY=... \
SECONDARY_BASE_URL=https://api.provider-b.example SECONDARY_API_KEY=... \
node dist/src/main.js

curl localhost:8080/v1/chat/completions \
  -H "Authorization: Bearer ml_..." -H "Idempotency-Key: 7f1c..." \
  -d '{"model":"chat-small","messages":[{"role":"user","content":"hi"}],"max_tokens":64}'
```

See `.env.example` for every setting. Any OpenAI SDK works by setting its base URL to the gateway.

## API

| Route | What it does |
|---|---|
| `POST /v1/chat/completions` | OpenAI-compatible. `model` is a public name (`chat-small`, `chat-large`) that the plan maps to upstream models. `stream: true` is passed through as server-sent events. Optional `Idempotency-Key` header |
| `GET /v1/usage` | This month's quota, tokens used, tokens reserved by in-flight requests, and the alerts raised |
| `GET /v1/usage/breakdown?period=YYYY-MM` | One month's requests and tokens by model and by day, with a projected month total for the current month |
| `GET /usage` | A page where a customer sees their usage and asks a chat about it |
| `POST /stripe/webhook` | Stripe events, verified against `STRIPE_WEBHOOK_SECRET` |
| `GET /healthz` | Liveness, including a database read |

| Status | When |
|---|---|
| `400` | Invalid JSON or settings, or a field the gateway doesn't forward (the message names it) |
| `401` | Missing, unknown or revoked key |
| `402` | The request would take the account over its monthly quota. `Retry-After` is the seconds until the next month (UTC) |
| `404` | The model is not in this account's plan |
| `409` | A request with the same `Idempotency-Key` is still running (or was a stream, which can't be replayed) |
| `422` | `Idempotency-Key` reused with a different body |
| `429` | Rate limit, concurrency cap, or a temporary abuse block; always with `Retry-After` |
| `502` / `504` | Every provider failed / timed out. Nothing is billed |

## Ask about your usage

`npm run demo` starts the gateway with made-up usage and prints a demo key for http://localhost:8080/usage. The page shows the month's usage beside a chat that answers questions such as "Will I run out of tokens this month?".

The chat is [AI Connect](https://github.com/tensorpass/aiconnect), TensorPass's open source SDK. It answers on the visitor's own AI account, so meterline pays for no inference. The model gets two read-only tools, `get_usage` and `get_breakdown`, which call the endpoints above with the customer's key.

- **The API key stays in the page's memory.** The model reads the tools' results and never the key, and the key is not written to browser storage.
- **The chat script is pinned** to one version and its SHA-384 hash, and the page's Content-Security-Policy runs no other script, because a script on that page could read the key.
- **The gateway does the arithmetic.** Totals and the projection come from SQL and the server, so the model only has to quote them.
- **Free answers are off.** AI Connect can answer visitors without an account through free models that may train on what they receive, which is wrong for account data.
- **Each page load starts a new conversation**, so one account's answers never show under the next account's key.

## Request path

```mermaid
flowchart TD
    A[Client] --> B{"IP blocked for<br/>invalid-key spraying?"}
    B -- yes --> X429[429 + Retry-After]
    B -- no --> C{"API key hash<br/>found?"}
    C -- no --> S[strike the IP] --> X401[401]
    C -- yes --> D{"key blocked, token bucket<br/>empty, or concurrency cap?"}
    D -- yes --> X429
    D -- no --> E{"model in plan?"}
    E -- no --> X404[404]
    E -- yes --> F["BEGIN IMMEDIATE<br/>dedupe on (account, Idempotency-Key)<br/>used + reserved + this request ≤ quota?<br/>insert pending row, reserve tokens<br/>COMMIT"]
    F -- over quota --> X402[402 + 100% alert]
    F -- retry of finished request --> R[replay stored response]
    F --> G["primary provider"]
    G -- "5xx / 429 / timeout / network" --> H["secondary provider"]
    G -- 200 --> I
    H -- 200 --> I["stream or return response<br/>read provider usage"]
    H -- fails --> REL["release reservation<br/>502 / 504"]
    I --> J["BEGIN IMMEDIATE<br/>row → done with exact tokens<br/>totals: used += actual, reserved -= hold<br/>80% / 100% alerts (once each)<br/>COMMIT"]
    J -. every minute .-> K["Stripe billing meter event<br/>identifier = account:request id"]
```

## Design notes

**Reserve, then settle.** A plain "check usage, call the model, add usage" lets ten parallel requests all pass the check and overshoot the quota together. Here every request first reserves an upper bound (`ceil(characters of messages, tools and response format / 3) + max_tokens`, with `max_tokens` or `max_completion_tokens` clamped to the plan's cap), in a `BEGIN IMMEDIATE` transaction that also checks `used + reserved + this ≤ quota`. When the provider answers, the row is settled to the provider's exact `usage` and the hold is released. Failed requests release their hold and bill nothing.

**Only known fields are forwarded.** The reservation is only an upper bound if nothing else in the request can add tokens. The first version passed unknown fields straight through, so `n: 5` or a large `max_completion_tokens` got past the cap: one request on the 50,000-token free plan was metered at 60,005. The gateway now keeps a list of fields it forwards and answers any other with a `400` that names it, including fields providers add later. A field set to `null` or `[]` asks for nothing and is dropped.

**A crash doesn't keep tokens.** If the process dies between reserve and settle, the hold would otherwise stay all month and every retry of that request would get `409`. Streams end after `STREAM_MAX_MS` (10 minutes by default), so every request has a maximum lifetime. At startup and once a minute, pending requests older than that lifetime are marked failed and their hold is released. Nothing is billed for them, although the provider may have charged for the work.

**Exact counts.** Tokens come from the provider's `usage` object. For streams the gateway asks for `stream_options.include_usage` and reads the final usage chunk while passing every byte through unchanged. If a provider sends no usage, or the stream breaks, the row is marked `usage_source = 'estimate'` instead of pretending.

**Idempotency.** `(account_id, request_id)` is the primary key of the usage table, so a retry can't create a second charge even across processes. A retry of a finished request gets the stored response back without calling the provider again.

**Stripe webhooks.** The signature is checked with `stripe.webhooks.constructEvent`, which also rejects timestamps older than 5 minutes (replays). The event id is inserted into `stripe_events` in the same transaction as the state change, so a redelivery is a no-op, and a crash in the middle rolls back both, letting Stripe's retry apply it. Stripe doesn't guarantee delivery order, so each subscription stores the `created` time of the last event applied and ignores older ones; a canceled subscription stays canceled even against an update from the same second. `past_due` keeps the paid plan during Stripe's retry window; `unpaid` and `canceled` drop to free.

**Usage reporting.** Finished, unreported usage is sent once a minute as [billing meter events](https://docs.stripe.com/billing/subscriptions/usage-based), with `identifier = account:request id`. Stripe dedupes on that identifier, so a crash between the API call and marking the row can't double-bill.

**Rate limits and abuse.** Token bucket and in-flight counter per key, from the plan. Strikes are counted in a fixed window: 10 invalid keys from one IP in a minute blocks the IP for 15 minutes; 50 rate-limit rejections for one key in a minute blocks the key for 5 minutes.

**Client IP behind a CDN.** `CF-Connecting-IP` is believed only when the TCP peer is inside `TRUSTED_PROXIES` (`cloudflare` loads Cloudflare's published ranges, checked with `node:net`'s `BlockList`). From anyone else the header is ignored, so a client can't rotate fake IPs to dodge the invalid-key block.

## Deploying on a Linux VM behind Cloudflare

```bash
docker build -t meterline .
docker run -d --name meterline --restart unless-stopped \
  -p 127.0.0.1:8080:8080 -v meterline-data:/data --env-file .env meterline
```

The image is a two-stage build on `node:24-alpine` (274 MB as `docker image ls` reports it in CI; the one runtime dependency, `stripe`, is 22 MB of that, SQLite is built into Node). It runs as the unprivileged `node` user and has a `HEALTHCHECK` on `/healthz`. The database lives on the `/data` volume.

In front of it, either:

1. **Cloudflare Tunnel** (`cloudflared` on the VM, no inbound ports open). The TCP peer is then `cloudflared` on localhost, so set `TRUSTED_PROXIES=127.0.0.1/32`.
2. **Proxied DNS record** (orange cloud) to a reverse proxy such as Caddy with a Cloudflare Origin CA certificate, SSL mode *Full (strict)*. Firewall ports 80/443 to Cloudflare's ranges only (for example `ufw allow from <range> to any port 443` for each range at cloudflare.com/ips), otherwise anyone can reach the origin directly and set the header themselves. The reverse proxy passes `CF-Connecting-IP` through, and the gateway trusts the proxy's address.

Streams pass through Cloudflare's proxy, which closes a connection that sends nothing for about 100 seconds; streams that keep sending tokens are unaffected. Ship logs (one JSON line per alert, abuse block and upstream failure) with `docker logs` or a log driver, and back up the SQLite file with `sqlite3 meterline.db ".backup ..."` or Litestream.

## Limitations

- **Not deployed.** I did not run it on a VM or behind Cloudflare; the section above is how I would do it, and the trusted-proxy logic is covered by unit tests only. CI builds the Docker image, checks it runs as `node`, and smoke-tests `/healthz` and a `401`.
- **No real Stripe account was used.** Webhooks are tested with events signed by the `stripe` package's `generateTestHeaderString` and a test signing secret; meter-event reporting is tested by pointing the real `stripe` client at a local server that records the requests. Neither has run against Stripe's test mode itself, and there is no Checkout or customer portal flow: accounts are linked through the customer id or `metadata.account_id` on the subscription.
- **The usage chat was tested with a scripted model**, in Chromium, and not yet with a real AI account. The projection assumes the same rate all month, so it is rough in the first days.
- **No real model provider was used.** Every test and benchmark runs against a local fake OpenAI-compatible server. Tokens are only as exact as the provider's `usage` field.
- **Limiter state is per process.** Token buckets, concurrency counts and abuse strikes live in memory, so they reset on restart and don't add up across instances. Several instances would need Redis or a Durable Object per key. Metering and quotas are in SQLite and are safe across processes on one host (`BEGIN IMMEDIATE`), but not across hosts; that needs Postgres.
- **The quota reservation is an estimate for the prompt.** A prompt that tokenizes worse than 3 characters per token can push usage past the quota by the difference. What is billed is always the provider's count.
- **Images are not estimated.** An image sent as a URL costs tokens the reservation can't see, so it can push usage past the quota the same way.
- **A stream cut off at `STREAM_MAX_MS` just ends**, without the final `[DONE]`; it is billed by estimate.
- **Quota periods are calendar months (UTC)**, not the Stripe billing period, and one subscription per account decides the plan.
- **Not built:** App Store / Google Play purchase verification, email or webhook delivery of usage alerts (they are stored and logged as JSON), key rotation and revocation endpoints (the column exists), an admin API, and a per-model price table (all tokens weigh the same).
- `synchronous = NORMAL` in WAL mode survives a process crash but a power loss can lose the last few commits, so a handful of requests could go unmetered.

## Development

```bash
npm test            # 48 Vitest tests: fake providers on loopback, in-memory SQLite
npm run typecheck
npm run bench       # build, then the overhead benchmark (args: requests concurrency)
```

| Test file | Covers |
|---|---|
| `test/metering.test.ts` | Exact totals for 1 and 200 parallel requests, idempotent retries and replay, key reuse with a different body, no billing on failure, streamed usage, quota cutoff with alerts, quota under concurrency, releasing the hold of a crashed request, the stream time limit |
| `test/usage.test.ts` | Breakdown by model and day across fallbacks, one account never seeing another's, past months, and the usage page's script policy |
| `test/routing.test.ts` | Fallback on 500, 429 and timeout, 502 vs 504, 400 passed through without fallback, streamed fallback, per-plan models, `max_tokens` and `max_completion_tokens` clamping, refused fields, tools counted in the reservation |
| `test/limits.test.ts` | Token bucket and strike counter with a fake clock, `CF-Connecting-IP` trust, 401, 429 rate limit and concurrency cap, invalid-key IP block, burst key block |
| `test/billing.test.ts` | Signature checks (wrong secret, tampered body, missing header, stale timestamp), plan upgrade unlocking models, duplicate events, out-of-order events, cancel vs same-second update, `past_due`, account linking via metadata, meter events sent once each |

Requires Node 22.13 or newer (`node:sqlite`). CI runs on Node 22 and 24 and builds the Docker image.

## License

MIT
