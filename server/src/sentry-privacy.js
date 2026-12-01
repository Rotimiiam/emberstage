function withoutQueryOrFragment(value) {
  if (typeof value !== 'string') return undefined;
  try {
    const url = new URL(value, 'http://emberstage.invalid');
    const isRelative = !/^[a-z][a-z\d+.-]*:\/\//i.test(value);
    return isRelative ? url.pathname : `${url.origin}${url.pathname}`;
  } catch {
    return undefined;
  }
}

export function scrubSentryEvent(event) {
  delete event.user;
  delete event.extra;
  if (event.request) {
    const safeUrl = withoutQueryOrFragment(event.request.url);
    if (safeUrl) event.request.url = safeUrl;
    else delete event.request.url;
    for (const key of ['headers', 'cookies', 'data', 'query_string', 'fragment', 'env']) {
      delete event.request[key];
    }
  }
  return event;
}

export function scrubSentryBreadcrumb(breadcrumb) {
  if (breadcrumb.category === 'console') return null;
  if (!breadcrumb.data || typeof breadcrumb.data !== 'object') return breadcrumb;
  for (const key of ['url', 'from', 'to']) {
    if (key in breadcrumb.data) {
      const safeUrl = withoutQueryOrFragment(breadcrumb.data[key]);
      if (safeUrl) breadcrumb.data[key] = safeUrl;
      else delete breadcrumb.data[key];
    }
  }
  for (const key of ['headers', 'cookies', 'request', 'response', 'body', 'data']) {
    delete breadcrumb.data[key];
  }
  return breadcrumb;
}

export function scrubSentryLog(log) {
  return {
    level: log.level,
    message: log.level === 'error' ? 'Application error log' : 'Application warning log',
    attributes: { severity: log.level }
  };
}
