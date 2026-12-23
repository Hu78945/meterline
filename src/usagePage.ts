// The page at /usage: a customer enters their API key, sees this month's usage and asks a chat about it.
// The chat is TensorPass's AI Connect (Apache-2.0). It answers on the visitor's own AI account, so meterline
// pays nothing for it. The API key stays in this page's memory: the model gets the tools' results, never the key.
import { createHash } from 'node:crypto';

// Pinned, with its hash, because a script on this page could read the API key.
const ELEMENTS = 'https://cdn.jsdelivr.net/npm/@tensorpass/aiconnect-elements@0.1.26/dist/aiconnect-elements.js';
const ELEMENTS_HASH = 'sha384-SCg1SVznBiNbK8UvT3dPYDv76TsUvvh5MzMH/qAnzrU2/Zs1T1RPc/s0sbkUI2t+';

const SCRIPT = `
const form = document.querySelector('form');
const report = document.querySelector('#report');
const message = document.querySelector('#message');
const chatScript = document.querySelector('#chat-script');
chatScript.addEventListener('error', () => { message.textContent = 'The chat could not load. Your usage is still shown here.'; });
let key = '';

// AI Connect keeps the tab's conversation in sessionStorage, and saves it again as the page closes. Clearing it
// here, before anyone enters a key, keeps one account's answers from showing under the next account's key.
for (const name of Object.keys(sessionStorage)) if (name.startsWith('aiconnect:chat:')) sessionStorage.removeItem(name);

async function get(path) {
  const res = await fetch(path, { headers: { authorization: 'Bearer ' + key } });
  const body = await res.json();
  if (!res.ok) throw new Error(body.error.message);
  return body;
}

const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const tools = {
  async listTools() {
    return [
      {
        name: 'get_usage',
        description: 'This month so far: plan, monthly token quota, tokens used, tokens held by running requests, and the 80 % and 100 % alerts.',
        annotations: readOnly,
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'get_breakdown',
        description: 'Requests and tokens of one month, by model and by day (UTC). For the current month it also gives projected_tokens, the month total if use goes on at the same rate.',
        annotations: readOnly,
        inputSchema: {
          type: 'object',
          properties: { period: { type: 'string', description: 'Month as YYYY-MM. Leave it out for the current month.' } },
        },
      },
    ];
  },
  async callTool(name, args) {
    if (name === 'get_usage') {
      const { account, ...usage } = await get('/v1/usage'); // the model has no use for the account id
      return JSON.stringify(usage);
    }
    if (name === 'get_breakdown') {
      return JSON.stringify(await get('/v1/usage/breakdown' + (args.period ? '?period=' + encodeURIComponent(args.period) : '')));
    }
    throw new Error('Unknown tool ' + name);
  },
};

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  key = form.elements.key.value.trim();
  message.textContent = '';
  let usage;
  try {
    usage = await get('/v1/usage');
  } catch (err) {
    message.textContent = err.message;
    return;
  }
  form.reset();
  form.hidden = true;
  report.hidden = false;
  document.querySelector('#summary').textContent = usage.used.toLocaleString('en') + ' of ' + usage.quota.toLocaleString('en')
    + ' tokens used in ' + usage.period + ' on the ' + usage.plan + ' plan';
  const meter = document.querySelector('meter');
  meter.max = usage.quota;
  meter.high = usage.quota * 0.8;
  meter.value = usage.used;

  const chat = document.createElement('aiconnect-chat');
  chat.setAttribute('system', 'You answer a customer about their own API usage on meterline, a metered LLM gateway. '
    + 'Read the numbers with the tools before you answer, and never guess one. Quotas are in tokens and reset on the 1st of each month, UTC. '
    + 'You can only read usage: you cannot change a plan, a key or a bill.');
  chat.setAttribute('heading', 'Ask about your usage');
  chat.setAttribute('suggestions', '["Will I run out of tokens this month?", "Which model uses the most?", "Which day was the busiest?"]');
  chat.setAttribute('tool-labels', '{"get_usage": "Reading your usage", "get_breakdown": "Adding up your requests"}');
  chat.setAttribute('free-answers', 'false'); // account data must not reach free models that may train on it
  chat.setAttribute('credit', '');
  chat.tools = tools;
  report.append(chat);
});

document.querySelector('#forget').addEventListener('click', () => location.reload());
`;

export const USAGE_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Usage · meterline</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0 auto; max-width: 720px; padding: 32px 20px 64px; font: 16px/1.5 system-ui, sans-serif; }
  input, button { font: inherit; padding: 8px 12px; }
  input { width: min(100%, 420px); box-sizing: border-box; }
  label { display: block; margin-bottom: 6px; }
  meter { width: 100%; height: 20px; }
  aiconnect-chat { display: block; margin-top: 24px; --aic-inline-height: 560px; }
</style>
</head>
<body>
<h1>Your usage</h1>
<form>
  <label for="key">API key</label>
  <input id="key" name="key" type="password" autocomplete="off" required>
  <button>Show usage</button>
  <p>The key stays in this page's memory and is gone when you close or reload it.</p>
</form>
<p id="message" role="alert"></p>
<section id="report" hidden>
  <p id="summary"></p>
  <meter min="0" aria-labelledby="summary"></meter>
  <p>The chat runs on your own AI account. Your questions and usage numbers go to that provider, and your API key does not.</p>
  <button id="forget" type="button">Forget this key</button>
</section>
<script id="chat-script" src="${ELEMENTS}" integrity="${ELEMENTS_HASH}" crossorigin="anonymous" defer></script>
<script>${SCRIPT}</script>
</body>
</html>
`;

// AI Connect reaches the TensorPass app on an Android phone over these loopback ports.
const LOCAL_APP = Array.from({ length: 10 }, (_, i) => `ws://127.0.0.1:${47760 + i}`).join(' ');

export const USAGE_PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'content-security-policy': [
    "default-src 'none'",
    `script-src ${ELEMENTS} 'sha256-${createHash('sha256').update(SCRIPT).digest('base64')}'`,
    "style-src 'unsafe-inline'",
    'img-src data: blob:',
    `connect-src 'self' https://openrouter.ai https://plan.tensorpass.app ${LOCAL_APP}`,
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; '),
};
