# Auth framework assessment

30 November 2026. **Recommend Better Auth as the migration candidate, not as a
production-ready replacement.** The live portal still uses the existing custom
auth implementation. This assessment changed no production code, credentials,
provider settings, database or service, and added no server dependency.

This records the assessment checkpoint. The subsequent isolated implementation
is documented in [ACCOUNT_AUTH.md](ACCOUNT_AUTH.md#isolated-better-auth-implementation--not-deployed).
It adds the pinned dependency on `feat/better-auth-migration`, not to production.

## Decision

Better Auth fits the existing Node 24 HTTP service and SQLite database without a
new auth service. It covers password and social authentication, database-backed
sessions and explicit multi-provider linking. That reduces the security-critical
OAuth/session code we own. Workspace permissions, device credentials, billing,
Nango connections and legacy email-confirmation policy remain application concerns.

It is the best fit among these candidates, not a claim that it is universally the
most secure framework. Its migration still needs the gates below. Do not replace
the live implementation merely because a dependency installs successfully.

| Candidate | Evidence checked | Fit for Emberstage |
| --- | --- | --- |
| **Better Auth 1.7.29, MIT** | Published 28 November; Node adapter, `DatabaseSync`, password hooks, schema mapping and explicit linking | Preferred. Can stay in the current process/database; local checks confirm useful compatibility and expose defaults we must change. |
| **Auth.js `@auth/core` 0.41.3, ISC** | Native web-request core, OAuth and session support; Credentials provider leaves password persistence and lifecycle to the app | Useful for an OAuth-only reduction, but not the preferred replacement for our whole login lifecycle. Signup, password management and confirmation would still need substantial custom code. No direct `DatabaseSync` integration was established here. |
| **Ory Kratos v26.2.0, Apache-2.0** | Separate identity service and API, its own identity/storage model | Not selected. Adds another stateful service, backup/recovery boundary and ID mapping. No current requirement justifies that operational change. This assessment did not prototype Kratos. |

Auth.js joining the Better Auth project is a maintenance-context signal, not proof
that Auth.js is abandoned or will stop receiving security fixes. We did not rank
frameworks by stars, feature counts or a pre-1.0 version number.

## Existing contracts to preserve

One user owns a workspace through a membership row. Social signup creates that
user/workspace; subsequent login resolves the same immutable provider subject.
Different providers may belong to one user only through explicit authenticated
linking, never an automatic matching-email merge. Preserve `u_…` IDs and every
membership/device/billing/provider/audit reference.

Legacy passwords use `hex-salt:hex-key`, scrypt `N=16384, r=8, p=1`, 64-byte output,
with the hex salt passed as a string. Provider-only users have no usable password.
New password hashes must use the framework's maintained implementation; imported
hashes need an explicitly tagged legacy verifier, not an ambiguous two-algorithm
fallback or a forced password reset.

Legacy `email_verification_required=0` permits access even when the verification
timestamp is null. Do not invent verified status or timestamps to satisfy a
framework-wide flag. New pending users must remain unable to use workspaces,
devices or billing. Non-authoritative Google email, Facebook and Twitch require
our confirmation policy. Confirmation is an authenticated CSRF POST, user-bound,
one-use, and revokes web sessions; merely opening a link must not consume it.

Web sessions currently use `session_id` plus `_csrf`, database revocation and a
24-hour expiry. Device sessions are a separate authority path. Account-login
credentials and provider identities remain separate from Nango/broadcast tokens.

## Local evidence

Pinned `better-auth@1.7.29` in a temporary directory only. Installed 21 packages
with lifecycle scripts disabled, a clean environment and private npm config.
Executed Node 24.22.1 with a filesystem-content fence around the real home/other
session artifacts and denied socket access. Synthetic users and in-memory SQLite
only; no real provider, mailbox or customer-data request.

Ten behavior checks passed in the final combined run, plus an
isolation/native-SQLite sanity check. Some checks deliberately detect incompatible
defaults; their passing is **not** migration acceptance.

| Check | Result and consequence |
| --- | --- |
| Native Node adapter, `DatabaseSync`, signup | Works in the prototype. Actual Emberstage router integration still needs testing. |
| Imported legacy password, stable user ID and business FK | Tagged verifier accepts the original password and retains the user ID/FK. Wrong password fails; the default verifier does not accept our old hashes. This is not a full production-schema importer. |
| Populated existing `users` schema | Automatic migration refuses missing required auth columns; fixture rows/schema stay intact. Prepare reviewed additive SQL/backfill rather than running the generic migrator against production. |
| Existing `session_id` cookie | Framework rejects it. Prefer a planned web re-authentication cutover rather than an unsigned-cookie fallback. Device sessions must not change. |
| Same-email OAuth and explicit linking | `disableImplicitLinking: true` prevents implicit merge. An authenticated `link-social` initiation works; unauthenticated initiation fails. A library linking-helper fixture retains the original ID. Full callback/session binding and unlink/last-method tests remain gates. |
| OAuth token storage | Account create/update hooks can omit access, refresh and ID tokens. Encryption alone is not equivalent to our no-token-at-rest contract. Full sign-in update paths need coverage. |
| Default email confirmation | GET changes verified state without our authenticated CSRF POST. This default cannot ship unchanged. |
| Workspace provisioning in `user.create.after` | A synthetic hook failure leaves a committed user. An after-hook is not an atomic user/workspace/membership transaction. |
| Native Twitch provider | Omits the S256 challenge and token `code_verifier`; do not use it under our current contract. |
| Generic OAuth Twitch PKCE | Library-generated SHA-256 challenge matches the verifier, and the confidential token request includes `code_verifier`, client ID/secret and authorization-code grant. No hand-written exchange was needed. This mock proves PKCE mechanics, not real Twitch identity/JWKS/nonce verification or provider acceptance. |

The synthetic failing hook also emitted a framework server-error stack despite
`logger.disabled`. Error/reporting configuration needs a marker-only production
test; do not assume that option suppresses every trace.

Evidence lives in the private session-temp directory
`emberstage-auth-assessment._44pz1ff`: `evidence.json`, `proof.test.mjs`,
`proof.sb`, `sanity.mjs`, lockfile and captured check results. Pinned lockfile SHA256:
`6c07da39343a9a13eee5d5ff4c4ca0d9d271a748683744a3fe19d4cac8616bdf`;
Final proof source SHA256:
`d22743a11869036b26ce095c2a0f4b25a4a2404194df2885292713bc0fe133be`.
These are assessment artifacts, not server tests or
deployable code.

## Migration gates

1. **Identity, schema and provisioning.** Prove a schema-faithful synthetic import
   preserves all IDs, hashes, legacy flags and business references, rejects
   case-folded email/subject collisions, and creates exactly one owned workspace
   per successful signup. Demonstrate an atomic boundary including provisioning
   failure. An after-hook cannot supply it; this assessment does not prove it is
   impossible by every integration method. Do not silently substitute eventual
   consistency, orphan sweeps or a second authoritative user store.
2. **Confirmation and authority.** Preserve one-use, user-bound authenticated
   CSRF-POST confirmation, SES quota reservation/failure recovery, session
   revocation and legacy access without fabricated verification. Test every
   pending-account workspace/device/billing denial. The global
   `requireEmailVerification` flag is not a replacement for per-user policy.
3. **Provider/linking hardening.** Use the generic Twitch path only after complete
   identity-validation tests. Keep `enabled: true`,
   `disableImplicitLinking: true`, `allowUnlinkingAll: false`; prove recent
   re-authentication, callback-session binding and ownership conflict rejection.
   Omit OAuth tokens on every write, disable unused token-exposure routes and
   telemetry, and allowlist diagnostics. Configure Google email-authority policy
   rather than trusting every `email_verified` claim.
4. **Client/session and release cutover.** Prove the existing portal API/CSRF
   contract and native device paths. Explicitly accept the web re-login impact,
   keep 24-hour database-backed revocable sessions, and avoid secondary-storage
   or cookie-cache revocation ambiguity. New callback paths usually become
   `/api/auth/callback/<provider>`: review provider-console URL additions without
   touching Nango or regenerating the consumed Google/Facebook credentials.
   Use a separate auth signing secret, never rotate/reuse the broadcast encryption
   key. Rehearse a host-bound release with data-preserving rollback; deployment
   needs separate authorization and must never restore a stale database.

Any visible linking/settings UI still needs owner-approved Stitch design. The
assessment does not enable linking, register Twitch or publish the Meta app.

## Security and confidence

The sandbox dependency audit returned zero known advisories at the time checked.
That is not a security guarantee. We separately verified upstream OAuth/state and
account-linking advisories patched in 1.7.7, 1.6.11 and 1.6.2; 1.7.29 is outside
those affected ranges. Other advisories, later disclosures and application
configuration still matter. Pin releases and review the advisory feed before
updates; this assessment created no monitoring job.

Confidence is high that Better Auth fits the runtime and can reduce custom auth
code. Migration readiness remains conditional, especially confirmation,
provisioning atomicity and full provider/linking acceptance. The next step is an
isolated migration rehearsal, not a production switch.

## Primary references

- [Better Auth npm release](https://registry.npmjs.org/better-auth/latest),
  [pinned Node adapter](https://github.com/better-auth/better-auth/blob/v1.7.29/packages/better-auth/src/integrations/node.ts),
  [SQLite](https://www.better-auth.com/docs/adapters/sqlite).
- [Schema and hooks](https://www.better-auth.com/docs/concepts/database),
  [password hooks](https://www.better-auth.com/docs/authentication/email-password),
  [linking](https://www.better-auth.com/docs/concepts/users-accounts),
  [options](https://www.better-auth.com/docs/reference/options),
  [generic OAuth](https://www.better-auth.com/docs/plugins/generic-oauth).
- [Pinned Twitch source](https://github.com/better-auth/better-auth/blob/v1.7.29/packages/core/src/social-providers/twitch.ts),
  [generic OAuth source](https://github.com/better-auth/better-auth/blob/v1.7.29/packages/better-auth/src/plugins/generic-oauth/index.ts),
  [database hooks source](https://github.com/better-auth/better-auth/blob/v1.7.29/packages/better-auth/src/db/with-hooks.ts).
- [Auth.js Credentials contract](https://authjs.dev/getting-started/authentication/credentials),
  [Auth.js core registry](https://registry.npmjs.org/@auth/core).
- [Ory Kratos](https://github.com/ory/kratos),
  [v26.2.0 release](https://github.com/ory/kratos/releases/tag/v26.2.0),
  [license](https://github.com/ory/kratos/blob/master/LICENSE).
- [OAuth state/magic-link advisory](https://github.com/better-auth/better-auth/security/advisories/GHSA-965c-763c-88jm),
  [pre-registration linking advisory](https://github.com/better-auth/better-auth/security/advisories/GHSA-g38m-r43w-p2q7),
  [cookie-state advisory](https://github.com/better-auth/better-auth/security/advisories/GHSA-wxw3-q3m9-c3jr).
