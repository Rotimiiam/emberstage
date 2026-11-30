# Account provider authentication

Google and Facebook are live as of 30 November 2026; Twitch remains disabled.
No Nango connection or streaming authorization can authenticate an account.

## Live activation — 30 November 2026

Release `331b7d81702d272e03b94e458076ab67b4495992daceb06100a2a8529a905713`
overlays seven account-auth backend/UI files onto the retained live base. It
does not deploy the entire repository. Public configuration enables Google and
Facebook and disables Twitch. Owned start/cancel probes verified exact client,
callback and scope binding, Google S256 PKCE, cookie security and one-use state
consumption without creating an account or exchanging provider tokens.

The transaction is finalized with old code/env retained; no database restore.
SES and Nango configuration remain unchanged. A later Work-browser check loaded
the live sign-in controls and opened Facebook login; the owner stopped testing
before callback verification. Real-user OAuth completion remains untested.
Facebook remains app-role only while its app is unpublished/unreviewed.
See `deploy/personal-aws/README.md` for source pins and deployment evidence.

## Provider apps

The [framework assessment](AUTH_FRAMEWORK_ASSESSMENT.md) recommends Better Auth
as a conditional migration candidate. It is not installed or activated in this
server; the contract below still describes the live custom implementation.

With `APP_BASE_URL=https://account.emberstage.live`, register these exact URLs:

- Google: `https://account.emberstage.live/api/auth/google/callback`
- Facebook: `https://account.emberstage.live/api/auth/facebook/callback`
- Twitch: `https://account.emberstage.live/api/auth/twitch/callback`

Set `AUTH_GOOGLE_CLIENT_ID`, `AUTH_GOOGLE_CLIENT_SECRET`,
`AUTH_FACEBOOK_CLIENT_ID`, `AUTH_FACEBOOK_CLIENT_SECRET`,
`AUTH_FACEBOOK_API_VERSION` (default `v25.0`), `AUTH_TWITCH_CLIENT_ID`, and
`AUTH_TWITCH_CLIENT_SECRET`. Redirect URIs derive strictly from `APP_BASE_URL`;
no independent redirect override. Use separate account-login apps/credentials
from streaming integrations. `GOOGLE_*`, `NANGO_*`, broadcast `TWITCH_*`, and
broadcast `FACEBOOK_*` do not enable these endpoints.

### Google setup checkpoint — 30 November 2026

The separate **Emberstage account sign-in** web client was created in personal
project `warm-access-516307-a6`:
`743673482671-03qrb6e8s91ltg1inr793nmiqp6j5b20.apps.googleusercontent.com`.
It uses the account Google callback above, not Nango's callback.

Its pair was transferred encrypted into exclusive root-only staging on the
existing portal host and returned `STAGED`, then activated through the separate
reviewed transaction above. The existing YouTube/Nango client and credentials
were not changed. Real-user OAuth completion remains untested.

The consumed staging helper was bound to release `8674b919…`, with source
SHA256 `1535ad21c15573df38f3a203ee29e10f10ff5789af1451f6dbfcc94a270ee616`.
Google's arm/consume is completed and must not replay. Its earlier `c15f452c…`
arm stopped at the dependency-ordering guard before creating operation, key,
state, or destination. The correction preserves the dependency pin and uses
the static deployer's **Path-component ordering**, not serialized-string order.

Facebook **Emberstage Accounts**, app ID `1131786916500340`, is created but
unpublished. Its exact account callback, privacy/terms URLs and data-deletion
instructions URL (`https://emberstage.live/privacy#retention`) survived fresh
reloads. The email permission Add action completed; App Review/public access
and provider acceptance are not established.

The transparent 1024px E is `emberstage-mark-1024.png` (source `825aa23`),
rasterized from the existing vector without replacing it. Meta's crop was
expanded to retain the full mark, and category **Utility and productivity**
(`807`) was saved. A fresh reload cleared the missing-icon/category banner;
this is not App Review approval or publication.

After owner password confirmation, the reviewed helper received the encrypted
Facebook pair and returned `STAGED`. A reload then masked the browser secret.
Facebook's arm/consume is completed and must not replay. Separate runtime
activation is now complete; this is not provider acceptance, App Review
approval or publication.

Twitch app registration still awaits owner 2FA. The live overlay uses backend
`afa3f31` and approved controls `8645baa`, preserving unrelated live code. Google
and Facebook staging must not repeat. Future Twitch staging needs a fresh
reviewed binding to the new live release; the old `1535…` helper no longer fits.

Public `GET /api/auth/config` exposes `google`, `facebook`, `twitch`, each with
`enabled`, `startUrl`, and `signupUrl`. No client secret or provider token is
returned. Sign in navigates to `/api/auth/PROVIDER/start`; sign up navigates to
`/api/auth/PROVIDER/start?intent=signup`. Sign in cannot silently create a user.
Known immutable identities can sign in through either entry. Sign out first
when a session cookie is present; these endpoints do not link accounts.

Scopes: Google `openid email profile`, Facebook `public_profile,email`, Twitch
`user:read:email`. Google and Twitch use S256 PKCE; Google also uses OIDC nonce.
Twitch must be a **Confidential** app (client secret plus code verifier), per
https://dev.twitch.tv/docs/authentication/getting-tokens-oauth/ . Facebook uses
its confidential server-side web Login code flow with a client secret (not
native Limited Login). All flows use browser-bound, provider-bound single-use
state. Facebook token debugging
proves app/user binding, Twitch token validation proves app/user/scope binding.
Facebook web-flow and debug-token references:
https://developers.facebook.com/documentation/facebook-login/guides/advanced/manual-flow
and https://developers.facebook.com/docs/graph-api/reference/debug_token/ .
All API requests are server-side, fixed-endpoint, redirect-denied, no-retry,
bounded to 15 seconds for the entire exchange and 64 KiB per response. Facebook
requires `input_token` in its server-to-server debug query; never log HTTP
request URLs/headers/bodies in application instrumentation for this path.

## Identity and confirmation

Identity keys are provider + canonical issuer + immutable subject, never email.
Existing explicit legacy Google subject associations remain usable; no legacy
verification fields are rewritten. New identities whose email matches any
existing account case-insensitively fail with `AUTH_EXISTING_SIGNIN_REQUIRED`:
"An account with this email already exists. Use its existing sign-in method."
No automatic merge or link, and no new linking UI. Legacy Google link/unlink
endpoints now fail closed with `AUTH_LINKING_UNAVAILABLE` because their old
callback flow is retired; existing associations are not removed.

Google signatures/issuer/audience/authorized party/expiry/issued-at/nonce and
boolean `email_verified` are validated. Only Gmail or matching Workspace `hd`
is authoritative for email ownership; other Google addresses require SES.
Facebook/Twitch email is always unverified and uses existing SES confirmation.
New pending sessions retain the existing `/me`, logout, resend and CSRF-bound
POST confirmation allowlist; workspace/device/billing/provider actions remain
blocked. Confirmation revokes sessions; sign in again with the same provider.
Mail send failure leaves a recoverable pending account, not a verified account.
Provider-only users have `has_password=0`, no usable password hash, and cannot
use password sign-in. Existing password and historical-account semantics remain.

If a provider omits an email, signup fails with `AUTH_EMAIL_REQUIRED`; no guessed
email, fake verification or unsafe fallback. Existing Facebook/Twitch subjects
can still sign in if email access later disappears. Facebook email permission
and provider app review/production eligibility must be configured and verified
by the owner; source tests do not prove provider acceptance or email delivery.

Callbacks redirect only to `/app` or `/app?error=ALLOWLISTED_MARKER`, never a
caller-supplied destination. UI should map `AUTH_SIGNUP_REQUIRED` to sign up,
`AUTH_EXISTING_SIGNIN_REQUIRED` to the existing method, `AUTH_EMAIL_REQUIRED` to
email-permission guidance, and provider denial/failure to a retry notice. These
are backend contracts, not authorization to edit an unapproved visual design.

New tables are additive; `account_auth_states` contains ten-minute non-token
nonce/PKCE material, hashed state and browser binding. Codes/access/ID/refresh
tokens are never persisted. Provider secrets are server-only runtime config.
