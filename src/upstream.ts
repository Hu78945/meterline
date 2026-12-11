import type { Provider, Route } from './config.js';

export type UpstreamResult =
  /** Non-streaming success: full body read. */
  | { kind: 'json'; route: Route; status: number; text: string }
  /** Streaming success: headers received, body not read yet. */
  | { kind: 'stream'; route: Route; body: ReadableStream<Uint8Array> }
  /** Upstream rejected the request itself (4xx other than 429): pass it through, no fallback. */
  | { kind: 'client_error'; route: Route; status: number; text: string }
  /** Every route failed or timed out. */
  | { kind: 'exhausted'; timedOut: boolean; errors: string[] };

const RETRYABLE = (s: number) => s === 429 || s >= 500;

/**
 * Try each route in order. Falls back on a network error, a timeout, 429 or 5xx, but only before
 * any byte has reached the client: once a stream has started, a mid-stream failure ends that stream.
 */
export async function callUpstream(
  routes: Route[],
  providers: Record<string, Provider>,
  body: Record<string, unknown>,
  timeoutMs: number,
  clientGone: AbortSignal,
): Promise<UpstreamResult> {
  const errors: string[] = [];
  let timedOut = false;
  for (const route of routes) {
    const provider = providers[route.provider];
    if (!provider) {
      errors.push(`${route.provider}: not configured`);
      continue;
    }
    const ctrl = new AbortController();
    const onGone = () => ctrl.abort(new Error('client disconnected'));
    clientGone.addEventListener('abort', onGone, { once: true });
    const timer = setTimeout(() => ctrl.abort(new Error('timeout')), timeoutMs);
    try {
      const res = await fetch(`${provider.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${provider.apiKey}` },
        body: JSON.stringify({ ...body, model: route.model }),
        signal: ctrl.signal,
      });
      if (RETRYABLE(res.status)) {
        errors.push(`${route.provider}: HTTP ${res.status}`);
        await res.body?.cancel();
        continue;
      }
      if (res.status >= 400) return { kind: 'client_error', route, status: res.status, text: await res.text() };
      if (body.stream && res.body) {
        clearTimeout(timer); // the timeout covers time to first byte for streams
        return { kind: 'stream', route, body: res.body };
      }
      return { kind: 'json', route, status: res.status, text: await res.text() };
    } catch (err) {
      if (clientGone.aborted) throw err;
      const msg = ctrl.signal.reason instanceof Error ? ctrl.signal.reason.message : String(err);
      if (msg === 'timeout') timedOut = true;
      errors.push(`${route.provider}: ${msg}`);
    } finally {
      clearTimeout(timer);
      clientGone.removeEventListener('abort', onGone);
    }
  }
  return { kind: 'exhausted', timedOut, errors };
}
