import { AsyncLocalStorage } from 'node:async_hooks';
import { Agent } from 'undici';
import { authorizationCodeRequest, getOAuth2Tokens } from 'better-auth/oauth2';
import { getOAuthState } from 'better-auth/api';

export const PROVIDER_TIMEOUT_MS = 15_000;
export const PROVIDER_RESPONSE_BYTES = 65_536;
const denied = () => new Error('AUTH_PROVIDER_TRANSPORT_FAILED');

// Private dispatcher: neither Node's fetch nor unrelated SDK dispatchers change.
// endpoints/deadlineMs are factory inputs for local synthetic tests, never config.
export function createProviderTransport({ fetchImpl = globalThis.fetch, deadlineMs = PROVIDER_TIMEOUT_MS, facebookVersion = 'v25.0',
  endpoints = [
    ['https://oauth2.googleapis.com/token', 'POST', []],
    ['https://www.googleapis.com/oauth2/v3/certs', 'GET', []],
    ['https://id.twitch.tv/oauth2/token', 'POST', []],
    ['https://id.twitch.tv/oauth2/validate', 'GET', []],
    ['https://api.twitch.tv/helix/users', 'GET', []],
    [`https://graph.facebook.com/${facebookVersion}/oauth/access_token`, 'POST', []],
    [`https://graph.facebook.com/${facebookVersion}/debug_token`, 'GET', ['input_token', 'access_token']],
    [`https://graph.facebook.com/${facebookVersion}/me`, 'GET', ['fields', 'access_token']],
  ] } = {}) {
  const scope = new AsyncLocalStorage();
  const agent = new Agent({ maxResponseSize: PROVIDER_RESPONSE_BYTES, maxHeaderSize: 16_384,
    headersTimeout: PROVIDER_TIMEOUT_MS, bodyTimeout: PROVIDER_TIMEOUT_MS });
  async function runOperation(callerSignal, work) {
    const controller = new AbortController();
    const abort = () => controller.abort(denied());
    const timer = setTimeout(abort, deadlineMs);
    timer.unref();
    callerSignal?.addEventListener('abort', abort, { once: true });
    if (callerSignal?.aborted) abort();
    try { return await scope.run(controller.signal, () => work(controller.signal)); }
    finally { clearTimeout(timer); callerSignal?.removeEventListener('abort', abort); }
  }
  function untilAbort(promise, signal) {
    return new Promise((resolve, reject) => {
      const abort = () => reject(denied());
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    });
  }
  async function boundedFetch(input, init = {}) {
    if (!scope.getStore()) return runOperation(init.signal ?? input?.signal, () => boundedFetch(input, init));
    let response, reader;
    const controller = new AbortController();
    const signals = [scope.getStore(), init.signal, input instanceof Request ? input.signal : null].filter(Boolean);
    const abort = () => controller.abort(denied());
    for (const signal of signals) {
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    }
    try {
      const url = new URL(input instanceof Request ? input.url : input);
      const method = (init.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
      const rule = endpoints.find(([target, verb]) => {
        const endpoint = new URL(target);
        return url.origin === endpoint.origin && url.pathname === endpoint.pathname && method === verb;
      });
      if (!rule || url.username || url.password || url.hash ||
          [...url.searchParams.keys()].some(key => !rule[2].includes(key) || url.searchParams.getAll(key).length !== 1) ||
          (init.redirect !== undefined && !['error', 'manual'].includes(init.redirect))) throw denied();
      controller.signal.throwIfAborted();
      response = await untilAbort(fetchImpl(input, { ...init, method, redirect: 'manual',
        signal: controller.signal, dispatcher: agent }), controller.signal);
      if (!response.ok || response.redirected || !/^application\/(?:[\w.-]+\+)?json(?:\s*;|$)/i.test(response.headers.get('content-type') || '')) throw denied();
      const length = response.headers.get('content-length');
      if (length && (!/^\d+$/.test(length) || Number(length) > PROVIDER_RESPONSE_BYTES)) throw denied();
      const chunks = [];
      let size = 0;
      reader = response.body?.getReader();
      if (!reader) throw denied();
      while (true) {
        const { done, value } = await untilAbort(reader.read(), controller.signal);
        if (done) break;
        size += value.byteLength;
        if (size > PROVIDER_RESPONSE_BYTES) throw denied();
        chunks.push(value);
      }
      const bytes = Buffer.concat(chunks, size);
      const json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      if (!json || typeof json !== 'object' || Array.isArray(json)) throw denied();
      const headers = new Headers(response.headers);
      headers.delete('content-encoding'); headers.delete('content-length');
      return new Response(bytes, { status: response.status, headers });
    } catch {
      controller.abort(denied());
      try { await reader?.cancel(); } catch {}
      try { if (!reader) await response?.body?.cancel(); } catch {}
      throw denied();
    } finally {
      reader?.releaseLock();
      for (const signal of signals) signal.removeEventListener('abort', abort);
    }
  }
  const getToken = ({ clientId, clientSecret, tokenUrl, pkce, providerId }) => async data => {
    if ((await getOAuthState())?.emberstageProvider !== providerId) throw denied();
    const { body, headers } = await authorizationCodeRequest({ code: data.code,
      codeVerifier: pkce ? data.codeVerifier : undefined, redirectURI: data.redirectURI,
      options: { clientId, clientSecret }, tokenEndpoint: tokenUrl });
    const response = await boundedFetch(tokenUrl, { method: 'POST', body, headers });
    return getOAuth2Tokens(await response.json());
  };
  return { fetch: boundedFetch, getToken, runOperation, close: () => agent.close() };
}
