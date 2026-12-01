// Imported before application modules in index.js. config.js loads the ignored
// local .env first; production values are supplied by the service environment.
await import('./config.js');

const dsn = process.env.SENTRY_DSN;
if (dsn) {
  const Sentry = await import('@sentry/node');
  const { scrubSentryBreadcrumb, scrubSentryEvent, scrubSentryLog } = await import('./sentry-privacy.js');
  const production = process.env.NODE_ENV === 'production';

  Sentry.init({
    dsn,
    environment: process.env.SENTRY_ENVIRONMENT || process.env.NODE_ENV || 'development',
    release: process.env.SENTRY_RELEASE || 'emberstage-server@1.0.0',
    sendDefaultPii: false,
    tracesSampleRate: production ? 0.1 : 1.0,
    enableLogs: true,
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: { request: false, response: false },
      httpBodies: [],
      urlQueryParams: false
    },
    integrations: (defaults) => [
      ...defaults.filter((integration) => integration.name !== 'Console'),
      Sentry.consoleLoggingIntegration({ levels: ['warn', 'error'] })
    ],
    beforeSend: scrubSentryEvent,
    beforeSendLog: scrubSentryLog,
    beforeBreadcrumb: scrubSentryBreadcrumb
  });
}
