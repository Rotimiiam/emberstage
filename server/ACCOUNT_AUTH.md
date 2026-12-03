# Account provider authentication

The live portal uses Better Auth 1.7.29. Google/Facebook are enabled; direct Twitch
account sign-in is not configured. Twitch broadcast connections are separate.
No Nango connection or streaming authorization can authenticate an account.

## Live Organizations and launch contract (2026-12-03)

Finalized release `f90192aadce02f7fd6387bb7e3cee62f8f0c46e90316811cd00cc39e928995d1`
adds Organizations and the approved portal remediation to the retained refactor
base. Workspace IDs, memberships, credentials and existing device/web sessions
are preserved; schema/backfills are additive and transactional. Two-factor setup
and enrollment are unavailable for launch, but already-enrolled accounts retain
TOTP and backup-code login verification. Cookie/CSRF rotation and real
invitation/member flows passed isolated target-runtime tests. No production
invitation or test account was created. Deployment evidence and code-only rollback
limitations are in `deploy/personal-aws/README.md`.

## Live Better Auth activation (2026-12-01)

Finalized release `27b5f1351c79dcce45fd3fdb8c1df8f1f6a390d074498b2ff0430645ea363061`
is a 13-file auth overlay over `331b7d81…`, not a full repository deployment.
The owner signed in with the original password and reached the original
workspace. Existing user/password/verification data, 20 devices and both device
sessions remain. Nine legacy web sessions were permanently deleted; signed
framework sessions retain the 24-hour lifetime. Only a distinct on-host
`AUTH_SECRET` was added to the environment. SES/Nango/provider credentials,
UI/fonts/shader and service configuration were preserved.

The actual isolated guest migration, login, POST confirmation, atomic signup,
rollback containment and all 12 Node24.22.3 transport tests passed before
activation. The live mailer then sent to SES's success simulator without a new
account. Google/Facebook start/cancel checks passed with existing clients and
new callbacks, but real provider token-exchange completion remains untested.
Facebook remains app-role-only. Deployment pins and retained rollback evidence
are in `deploy/personal-aws/README.md`; never restore an older database or replay
the consumed controller or credential staging.

## Previous custom-auth activation (2026-11-30)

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

## Workspaces as organizations (2026-12-02)

The pinned Better Auth `organization` plugin is mapped onto the tables that
already exist, so workspace and membership identity is unchanged:

| Plugin model | Table | Field mapping |
| --- | --- | --- |
| `organization` | `workspaces` | `createdAt` -> `created_at` |
| `member` | `memberships` | `organizationId` -> `workspace_id`, `userId` -> `user_id`, `createdAt` -> `created_at` |
| `invitation` | `auth_invitation` | `organizationId` -> `workspace_id`, `inviterId` -> `inviter_id`, `expiresAt` -> `expires_at`, `createdAt` -> `created_at` |
| session | `auth_sessions` | `activeOrganizationId` -> `active_organization_id` |

Additive columns: `workspaces.slug` (backfilled from `id`), `workspaces.logo`,
`workspaces.metadata`, `memberships.id` (backfilled `mem_<workspace>_<user>`) and
`memberships.created_at`. Existing rows keep every previous value.

Two invariants are deliberate:

- `allowUserToCreateOrganization` is `false`. Workspaces are still created only
  by the atomic signup transaction, never by a second organization transaction.
- Roles are `owner`, `operator` and `finance` through `createAccessControl`.
  The plugin's defaults (`admin`, `member`) would violate
  `memberships.role CHECK(role IN ('owner','operator','finance'))`.

Routes (session + CSRF + origin + rate limit + role gated):
`GET/POST /api/workspaces/:id/invitations`,
`POST /api/workspaces/:id/invitations/:invitationId/cancel`,
`POST /api/auth/invitations/:invitationId/accept`,
`POST /api/workspaces/:id/members/:memberId/role`,
`POST /api/workspaces/:id/members/:memberId/remove`.
Invitation mail is sent through the existing SES mailer and links to
`/app#invite=<id>`. The portal renders an explicit invitation acceptance flow;
visiting the link alone does not accept it.

## Better Auth runtime contract

Branch `feat/better-auth-migration` supplies the pinned Better Auth 1.7.29 runtime
now deployed through the exact overlay above.
Importer/schema commit: `b289f3a`. Runtime integration: `96b5073`. Both are pushed
on that branch; bounded transport/state hardening is `47e56ef`.

The framework owns password hashing, OAuth state/PKCE, identity association and
signed, database-revocable 24-hour sessions. Application code retains workspace
permissions, device authority, SES confirmation and provisioning. Only mapped
routes are exposed; default token, reset and GET-confirmation routes are closed.

- `users` remains the sole user store, with original IDs, email bytes, password
  bytes, verification flags and business references preserved. `auth_email` is a
  canonical lookup derivative. New passwords use the maintained hash; imported
  passwords use the explicit `emberstage-v1:` verifier tag.
- `scripts/migrate-auth.js` is read-only by default. A populated database requires
  a stopped-service, separately authorized `--execute --accept-web-reauth` import.
  Schema and backfill share one transaction; collisions and unsupported Auth0
  identities stop the import. Startup never silently imports populated data.
- File-backed auth uses a second native SQLite handle on the same file. The
  public Kysely transaction adapter provisions user, workspace, owner membership,
  confirmation reservation and credential atomically. Password prehashing occurs
  before that transaction; application write helpers fail fast while it is open.
  Delivery happens after commit; an uncertain send retains the pending account.
- Existing unsigned `session_id` credentials are not adopted. The new signed
  `session_id` / production `__Secure-session_id` requires web reauthentication;
  device sessions are unchanged. Confirmation remains an authenticated, CSRF-bound
  one-use POST and revokes all framework sessions, without automatic sign-in.
- Implicit matching-email linking is disabled. Explicit linking requires the
  exact recent callback session, existing ownership and confirmation policy.
  Different provider emails do not change the original account/workspace/email.
  Last-method unlink is blocked; imported legacy-provider unlink is deliberately
  blocked to prevent old-code rollback reviving that identity. No linking UI was
  added.
- Google uses maintained generic OIDC signature/issuer/audience/nonce validation
  plus strict claim checks, not the native decoded-token callback. Facebook uses
  bounded opaque-token requests with app/subject validation and rejects ID-token
  login. Twitch uses the maintained generic S256 flow and validated
  client/subject/scope. OAuth tokens are omitted on account creation and update
  and prohibited by SQL constraints.
- Provider transport uses documented generic OAuth token hooks, maintained token
  builders/parsers and `jose.customFetch`. A private Undici 7.30.2 dispatcher bounds
  the whole operation to 15 seconds, headers to 16 KiB, and wire/decoded responses
  to 64 KiB. Redirects and unconfigured endpoints are refused. Google uses a cached
  fixed-endpoint JWKS configured on the original generic provider object through
  the public plugin initialization hook; startup discovery is not used. No global
  fetch or dispatcher is changed, including SES, Nango and metadata traffic.
- Starts retain a server-owned provider binding in framework state. Token hooks
  require that binding before network access. A bounded synchronous in-flight
  state claim closes the SDK's concurrent callback race before the first await;
  the database still rejects later replay. This gate requires the deployed
  single-process Node service, not multiple auth workers. Node 24 is required for
  the verified transport behavior.

The added transport/state regressions passed 43 targeted checks on Node 24.22.1.
Google and Facebook's new callbacks were saved and verified by fresh console
readbacks, preserving their old callbacks and existing credentials. The authorized
production rollout and isolated guest proof are now complete.

Local Node 24.22.1 checks passed: 73 auth/import/router/business checks, 49
existing camera checks and the new pending-owner camera denial. The final
three affected logout/pending/camera cases passed after cookie-alias cleanup.
These are scoped synthetic checks, not a full-suite or real-provider result.

Requirements for any future auth cutover:

1. Rehearse the exact guest-built release and data migration with code-only,
   data-preserving rollback. Do not restore an older database. Explicit web
   reauthentication must also invalidate retained legacy `web_sessions` at
   cutover, so old-code rollback cannot revive unsigned credentials. The offline
   importer retains those rows; it is not the activation transaction. Preflight
   device workspaces for a valid owner before switching authorization policies.
2. Generate an independent `AUTH_SECRET` on-host (at least 32 characters, distinct
   from `ENCRYPTION_SECRET`), without rotating SES/Nango/broadcast credentials.
3. Add the framework callbacks to the existing dedicated account apps, retaining
   old callbacks for rollback: `/api/auth/callback/google`,
   `/api/auth/callback/facebook`, `/api/auth/callback/twitch`. Do not repeat consumed
   credential staging. Twitch registration/activation remains a separate task.
4. Verify real provider completion and SES acceptance. Synthetic provider tests
   do not prove those outcomes. Facebook remains app-role-only.
5. Independently review the supported bounded transport and exact deployment
   payload; repeat the guest proof on the pinned Node 24.22.3 production runtime.
   Local transport checks do not replace the isolated guest rehearsal.
6. Retain the separate cutover authorization and web re-login boundary. The owner
   authorized the completed rollout on 30 November 2026. Future activation still
   requires fresh safety gates; local implementation alone does not authorize it.

## Provider apps

The [framework assessment](AUTH_FRAMEWORK_ASSESSMENT.md) explains the choice and
incompatible defaults. The live implementation uses supported integration hooks
to enforce the application contract rather than adopting those defaults.

Direct account sign-in supports Google and Facebook only. With
`APP_BASE_URL=https://account.emberstage.live`, register these exact URLs:

- Google: `https://account.emberstage.live/api/auth/callback/google`
- Facebook: `https://account.emberstage.live/api/auth/callback/facebook`
Google/Facebook retain their older `/api/auth/PROVIDER/callback` entries for the
retained custom-code rollback base; existing credentials were not replaced.

Set `AUTH_GOOGLE_CLIENT_ID`, `AUTH_GOOGLE_CLIENT_SECRET`,
`AUTH_FACEBOOK_CLIENT_ID`, `AUTH_FACEBOOK_CLIENT_SECRET`,
`AUTH_FACEBOOK_API_VERSION` (default `v25.0`). Redirect URIs derive strictly from
`APP_BASE_URL`; no independent redirect override. Use separate account-login
apps/credentials from streaming integrations. Twitch remains a separate Nango
streaming destination; its credentials do not enable account sign-in.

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

Twitch app registration still awaits owner 2FA. The old custom overlay used backend
`afa3f31` and approved controls `8645baa`; the framework overlay preserves those
controls. Google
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

The additive framework tables are `auth_accounts`, `auth_sessions`,
`auth_verifications` and `auth_migration`. The framework owns one-use OAuth
state/nonce/PKCE material; application gates add provider and exact-session
binding. Legacy `account_identities` and `account_auth_states` remain retained,
but do not own new framework sessions or callbacks. Codes/access/ID/refresh
tokens are never persisted. Provider secrets are server-only runtime config.
