# Sentry

Sentry is configured as two projects: `emberstage-server` (Node.js) and
`emberstage-portal` (browser JavaScript). DSNs belong in environment variables;
the browser DSN is public and is embedded only in the self-hosted browser bundle.

## Local development

Set `SENTRY_DSN` and `SENTRY_BROWSER_DSN` in the ignored `server/.env` or the
process environment. Set `SENTRY_ENVIRONMENT=development` if needed. Build the
same-origin browser SDK bundle with:

```sh
cd server
npm run build:sentry-browser
npm start
```

The Node instrumentation initializes before the app modules. Errors and HTTP
traces are enabled; local traces are sampled at 100%. The browser also samples
local traces at 100%. Production defaults to 10% traces. Set `SENTRY_RELEASE`
for a deployment-specific release name.

Request bodies, headers, cookies, query strings, user fields and console text
are removed by the SDK before events/logs leave the process. Also enable the
Sentry project-level **Prevent Storing of IP Addresses** setting: Sentry may
otherwise infer a browser IP at ingestion even when the SDK omits user data.
The local browser verification surfaced this server-side inference. Keep the
production cutover blocked until the setting is enabled and the retained
synthetic browser issues are handled with the owner's approval.
Browser Replay records no
ordinary sessions; 10% of error sessions are eligible, with all text and input
masked and all media blocked. Its worker uses the `blob:` CSP allowance in the
portal response.

Production Sentry runtime configuration and deployment are separate from local
instrumentation and require explicit release authorization. Do not restore an
older database or use the retired custom-auth release for a Sentry deployment.
