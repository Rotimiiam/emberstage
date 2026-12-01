import test from 'node:test';
import assert from 'node:assert/strict';
import { scrubSentryBreadcrumb, scrubSentryEvent, scrubSentryLog } from '../src/sentry-privacy.js';

test('Sentry events exclude request identifiers and sensitive request data', () => {
  const event = {
    user: { email: 'private@example.invalid' },
    extra: { accessToken: 'must-not-leave-process' },
    request: {
      url: 'https://account.emberstage.live/api/auth/verify?token=secret#fragment',
      headers: { cookie: 'session=secret', authorization: 'Bearer secret' },
      cookies: { session: 'secret' },
      data: { password: 'secret' },
      query_string: 'token=secret',
      fragment: 'secret'
    }
  };

  assert.equal(scrubSentryEvent(event), event);
  assert.equal(event.user, undefined);
  assert.equal(event.extra, undefined);
  assert.equal(event.request.url, 'https://account.emberstage.live/api/auth/verify');
  for (const field of ['headers', 'cookies', 'data', 'query_string', 'fragment']) {
    assert.equal(event.request[field], undefined);
  }
});

test('Sentry breadcrumbs discard console text and strip URL query and fragment data', () => {
  assert.equal(scrubSentryBreadcrumb({ category: 'console', message: 'secret' }), null);
  const breadcrumb = {
    category: 'fetch',
    data: {
      url: '/api/auth/verify?token=secret#fragment',
      request: { body: 'secret' },
      response: { body: 'secret' },
      headers: { cookie: 'secret' }
    }
  };
  assert.equal(scrubSentryBreadcrumb(breadcrumb), breadcrumb);
  assert.equal(breadcrumb.data.url, '/api/auth/verify');
  assert.equal(breadcrumb.data.request, undefined);
  assert.equal(breadcrumb.data.response, undefined);
  assert.equal(breadcrumb.data.headers, undefined);
});

test('Sentry console logs keep severity but never ship original message or attributes', () => {
  assert.deepEqual(scrubSentryLog({
    level: 'error',
    message: 'session cookie=secret',
    attributes: { authorization: 'secret' }
  }), {
    level: 'error',
    message: 'Application error log',
    attributes: { severity: 'error' }
  });
});
