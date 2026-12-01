import * as Sentry from '@sentry/browser';
import { scrubSentryBreadcrumb, scrubSentryEvent, scrubSentryLog } from './sentry-privacy.js';

if (process.env.SENTRY_BROWSER_DSN) {
  const production = location.hostname === 'account.emberstage.live';
  Sentry.init({
    dsn: process.env.SENTRY_BROWSER_DSN,
    environment: production ? 'production' : 'development',
    release: 'emberstage-portal@1.0.0',
    sendDefaultPii: false,
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: { request: false, response: false },
      httpBodies: [],
      urlQueryParams: false
    },
    tracesSampleRate: production ? 0.1 : 1.0,
    tracePropagationTargets: [location.origin],
    integrations: [
      Sentry.browserTracingIntegration(),
      Sentry.replayIntegration({
        maskAllText: true,
        maskAllInputs: true,
        blockAllMedia: true
      }),
      Sentry.consoleLoggingIntegration({ levels: ['warn', 'error'] })
    ],
    replaysSessionSampleRate: 0,
    replaysOnErrorSampleRate: 0.1,
    beforeSend: scrubSentryEvent,
    beforeSendLog: scrubSentryLog,
    beforeBreadcrumb: scrubSentryBreadcrumb
  });
}
