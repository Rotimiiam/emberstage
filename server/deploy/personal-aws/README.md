# Dedicated personal AWS account portal

## Current incoming-preview release (2026-12-03)

Release and 66-entry manifest
`17c56c7638252a654ab55f4f225b84d683c121450437aa6744a6093af2fffec0`
is **finalized** at https://account.emberstage.live/app. It applies the exact
15-file `79f4b50` preview/dialog overlay to `dd1c352d…`, preserving all 51
unlisted files, including Phone Lens and account/organization implementations.
The two package metadata files changed; installed dependencies did not.

The owner approved the single-worker workaround after sealed Linux v30 passed
the full encoder/preview/lifecycle flow. Global nginx HTTP/TLS workers changed
from two to one; this is not a repair or a pass for the defective two-worker
RTMP auto-push configuration. Both services restarted once for the cutover.

Preview is enabled through a separate `/etc/emberstage/preview.env`. The original
`runtime.env` remains exact. Encoders use
`rtmps://live.emberstage.live:8443/live`; internal readers still use
`rtmp://127.0.0.1/live`. The proxy binds upstream to `127.0.0.2`, outside the
exact `127.0.0.1` play ACL. The extracted, ABI-matched stream module is pinned at
`/opt/emberstage/modules/ngx_stream_module-1.24.0-2ubuntu7.21.so`
(SHA256 `d6f44a0b88b0e5155527e0c2311ea4aa3cca95c64239bba5b0fbc1243ace00b4`).
No package installation or maintainer script ran.

The reviewed controller `36bc0dc` passed 19 tests on both Mac and target Linux,
including interrupted config installation and resumable atomic rollback. Host
acceptance verified one nginx worker, exact listener ownership, the expected TLS
certificate, and UID999:GID988 write access to the service's private 64-MiB tmpfs.
Public checks passed TLS1.3 on 8443 and four exact portal/player asset hashes;
1935 and 3000 remain externally closed or filtered. Only rule
`sgr-0c22a9215d8ef30b8` was added to `sg-094d6c0cadc76c6f1`, allowing TCP8443;
all prior rules remain exact. Remove only that new rule before any future rollback.

Independent read-only post-checks matched every row in all 35 tables to the
stopped-writer backup. DB inode `66305:310626` and schema remain unchanged:
1 user/workspace/membership, 20 devices, 2 device sessions and 2 auth sessions.
Dependencies, protected secrets/configuration, auth/billing contracts, backup and
Certbot timers/hooks remain preserved. App PID73443 and nginx PID73461 were
active with zero automatic restarts at final verification. No production test
account, payment, provider reconnect or broadcast was created.

Consumed controller SHA256:
`eb54328462b54bddb9883b5cb224c78c297dfa55087cabe7096d6ff99078f978`.
Receipt `16b121651f04e0b70746e49b57fd4c5e084d87788efe5d6f823d7ed8caa0758c`
is finalized under `/var/backups/emberstage/preview-79f4b50/`; tools are retained
under `/opt/emberstage/preview-cutover-36bc0dc/`. Evidence includes
`parent-preactivate.json`, `public-ingress-proof.json`, `parent-final-proof.json`
and the exact SG before/added records. Retain old code, configuration and backups.
Never replay activation or restore an older database; recovery after finalization
requires fresh code/config/network bindings. Native Safari, measured delay/egress
and production broadcast playback remain untested; working media proof is the
isolated single-worker rehearsal and local Chrome fixture in `STREAM_PREVIEW.md`.

## Retained UI cleanup release (2026-12-03)

Release and 63-entry manifest
`dd1c352da5f8aa6ee34022eb9fdd28cb95e860aef8c54d51eb864836e3f799eb`
is committed at https://account.emberstage.live/app. Only `server/public/app.js`
changed over the newer Phone Lens release `faeb6416…`; all other 62 files,
dependencies, environment, nginx/systemd settings and auth/billing API contracts
remained exact. This was not a full-branch deployment.

The display combines revoked-device filtering `c80ee5a` and removal-only UI
`8244890`: no manual Pairing card, no revoked devices in the list/encoder choices,
and no customer-facing Paystack setup diagnostics. Unavailable billing actions
stay disabled; real entitlements/expiry/limits are unchanged. Native Desk pairing
and backend billing/device routes remain intact. This does **not** resolve the
audit's automatic loopback-pairing consent issue or its CSP/cache/HSTS findings.
Owner approved Stitch `944c87d7202a4eaea9a40b446b4cf5dc` for removals only;
mock colors/badges and its enabled pending-device key button were not copied.

Controller `11cf314` / SHA256
`4a5de4eebd16a3aa7fcda05a23ec007dde3c6b59b51750949fe01229d98b0e76`
uses the unchanged, previously reviewed Lens engine
`9ed22b4ea3592caef5499085a00019175ac95d7e30d5d77a331841ac9d6107b7`.
Current checks: 63 frontend/design/connection tests, 9 wrapper tests, desktop
light/mobile dark synthetic renders, target Node24 syntax and actual private
guest startup smoke. The unchanged engine retains its earlier 22-test coverage;
the new wrapper was self-reviewed, not independently reviewed by a specialist.

Live verification passed all 63 file hashes, exactly one changed path, dependency
digest `bf4a035f3ab699b6c77729fef2f1e95e8290bad069d2905457a089dec24cf8d6`,
protected-file metadata/hashes, read-only DB integrity/FKs/schema/inode, runtime
CWD and served bytes, auth/billing contract hashes and active/enabled backup and
Certbot timers. Database inode remains `66305:310626`; 1 user, 20 retained device
rows, 2 device sessions and 0 legacy web sessions. Service is active,
`MainPID=63992`, `NRestarts=0` (automatic restarts; one manual restart occurred).
Both normal and cache-busted public asset URLs serve app.js SHA256
`1427e0ba4661cb77c2e42543184b2e3a0c9b5e946498969f975adbd47fcabfd1`.
Work Chrome was signed out, so authenticated live Devices/Workspace rendering
was not retested; isolated actual-code rendering passed with three fonts and no
page overflow. No account, invitation, provider reconnect, payment or broadcast
was created for this rollout.

Consumed artifacts: `/opt/emberstage/device-display-c80ee5a/`; journal
`/var/backups/emberstage/lens-release-dd1c352da5f8aa6ee34022eb9fdd28cb95e860aef8c54d51eb864836e3f799eb.json`
has phase `committed_protected_state_preserved`. The initial parent post-check
expected the wrong journal label; only that read-only assertion was corrected,
without replay or service mutation. Host-local backup
`20261203T150721206618Z.db` and old `faeb6416…` code remain retained.
Rollback is code-only; never restore an older database or replay this controller.
Every subsequent release, including Lens work, needs fresh current bindings.
Private evidence: session-temp `emberstage-devices-deploy-c80ee5a/` and
`emberstage-devices-no-pairing-stitch/`.

## Live Organizations and launch remediation (2026-12-03)

Owner-authorized release
`f90192aadce02f7fd6387bb7e3cee62f8f0c46e90316811cd00cc39e928995d1`
is **finalized** at https://account.emberstage.live/app. It overlays 11 exact
runtime paths from `ce4f152` on retained base `6bec704f…`; the new 63-entry
manifest is `bae34dd4e6bcb2c69d2f2c712cbcbdf76e1468b9142589b6b00b72197a862091`.
No full-branch deployment, dependency installation, secret rotation or environment
write occurred. Camera code and every unlisted file stayed byte-identical.

Better Auth Organizations uses the existing workspaces/memberships, with an
invitation table, six nullable columns, four indexes and deterministic slug/member
backfills. The stopped-writer migration ran in one `BEGIN IMMEDIATE` transaction;
every pre-existing column/row in all 34 original tables was fingerprint-preserved.
The database inode remains `66305:310626`. Counts: 1 user/workspace/membership,
20 devices, 2 device sessions, 1 auth session, 1 auth account, 0 invitations.
No production test account, invitation, payment, provider reconnect or broadcast
was created. Rollback is **code-only** to `6bec704f…`, retaining the upgraded DB;
changed data or uncertain compatibility blocks the conservative rollback path.

Launch contract: Google/Facebook account sign-in; no direct Twitch configuration;
two-factor enrollment/setup unavailable, existing TOTP/backup-code login retained.
Nango Twitch destinations remain separate. Approved UI references are Stitch
`48d552a9304344808095e4e7bc3e0eb8` and `43439a0e0b614b6dbd9e0d5a4045d01b`.
The portal includes member/invitation controls and the approved form, contrast,
focus, YouTube error-retention and header/theme corrections.

Host rehearsal used Node24.22.3, service UID/GID999:988, private mount/network/PID
namespaces and private proc, with synthetic configuration and no external network.
Schema/idempotence/old-schema compatibility passed; both old and new full startup
preserved an upgraded database clone. Five real auth/plugin/router tests passed,
including injected invitation mail, wrong-email/tenant/role/last-owner protections
and the enrolled-user TOTP cookie/CSRF round trip. Source suite: 337/337;
controller: 48 Python tests; schema runner: 26 Node tests. Served HTML/CSS/JS/Sentry
hashes, protected files/environment/dependencies, integrity/FKs, active service
with NRestarts0 and backup/Certbot timers passed. Work-browser sign-in page showed
Google/Facebook only; authenticated production Members rendering was not exercised.

Oracle GO covered controller `9e85fc65…` and final runner `9378ce0f…`.
The subsequent `21208f3` terminal-journal traversal correction was directly reviewed
and regression-tested, not independently re-reviewed. Executed controller SHA256:
`b0dfa7a1d8e8ebfa4c8dce8f000e495f31e52f42b50af2626c26c120265745bb`.
Runner: `9378ce0f8e2c3c66b7c4a444ea66b91dc637c3e5765c079fe2cc5ded392169ae`.
Payload: `5d3b260fd01f38ddd6909c39b2965bf9178710effec0b049bcce88575643153b`;
stage receipt: `2224f67b6b55fe5b60a01eb5acf9d63208de85e3b3c1214ee429d02557e35b1b`.
The transaction under `/var/backups/emberstage/organizations-ce4f152/` is consumed;
retain backups/artifacts, never replay it or restore an older database. The
activation command took 10,998ms including its checks, not measured user downtime.

## Live code-health refactor release (2026-12-02)

Owner-authorized release
`6bec704f5e4f1e7477a2957a658e4ef65dc5208ab3374d4fe9a442c93a2bbb4e`
is finalized at **https://account.emberstage.live/app**. It overlays only the
non-behavioral code refactors: test-harness restoration (`248ea27`),
`account-auth.js` decomposition (`0a3aa6c`), in-place `app.js` decomposition
(`966f00e`) and the `server.js` composition split into 20 focused modules
(`ce64db3`). Changed files are `server/public/app.js`, `server/src/account-auth.js`
and `server/src/server.js`; 21 new `server/src/*.js` modules were added.

Environment, dependencies and database are untouched: no env write path, no
`npm ci`, `node_modules` copied from the old release, `package.json` and
`package-lock.json` frozen at `87b6ebc3…`/`6782dde2…`, and the database kept the
same inode `66305:310626`. Old release `57093dc0…` is retained for code-only
rollback; never restore an older database or replay the consumed payload.

Live verification: `current` symlink on the new release with a 62-entry manifest
(SHA256 `da421b46349523023901685adb963f22006670d65a950b25d6d3b5a3331d9405`),
service active with `NRestarts=0`, `GET /app` 200 with the Sentry CSP,
`/app/app.js` 200 whose SHA256 matches the release byte-for-byte,
`/app/sentry-browser.js` 200 and `/api/auth/config` unchanged
(Google/Facebook on, Twitch off, 2FA/magic-link/email-OTP/multi-session/HIBP on,
captcha off). Database `PRAGMA integrity_check` ok with 1 user, 20 devices,
2 device sessions, 0 web sessions and 0 pending accounts.

Controller `release-refactor.py` SHA256
`dfef8d8fbd4941865209afd6dfe9e8af41219b4eb10fd3dce58dbf1a46bc9c66`, tests
`d438be40d3ba63ca609bb1638a97dcf73a96a952a2df23eb885fab05b1d68c95`
(27/27 pass). Payload SHA256
`dc40adbcaf28f8dcb4a4e148457fffb9d1bfb935e8eb4c1583d54272d72aaeab` is consumed;
its transaction directory under `/var/backups/emberstage/refactor/` is retained.


## Live combined auth/channel release (2026-12-02)

Owner-authorized release
`57093dc0acb8f3b2d0a938e2bebb3625e0ab757034646f68d715f3fb48980677`
is finalized at **https://account.emberstage.live/app**. It overlays the
channel-flow UI (`86182cf`), Better Auth plugin backend/UI (`76224a8`,
`8d0a1cc`), additive plugin schema startup (`09a7725`), and deploy-controller
fixes (`95d2c4a`, `4ab2e0b…`) onto live base `ad73d216…`. Eleven runtime files
changed and `server/src/auth-plugin-routes.js` was added; dependencies are frozen
at the live post-Sentry digests and `node_modules` was copied from the base
release. Database, SES, Nango, provider credentials and environment other than
the existing Sentry keys are unchanged. Old release `ad73d216…` is retained for
code-only rollback; never restore an older database.

Live verification: service active with `NRestarts=0`, `current` symlink on the
new release, `GET /app` 200 with the Sentry CSP, `/app/sentry-browser.js` 200,
`/api/auth/config` advertising twoFactor/magicLink/emailOtp/multiSession/HIBP
(captcha off because Turnstile keys are not configured), Google/Facebook enabled
and Twitch disabled as before. Database `PRAGMA integrity_check` ok with 1 user,
20 devices, 2 device sessions and 0 web sessions; `auth_two_factor` table added
additively on startup and `auth_migration` retained. Controller `4ab2e0b…`
passed 9/9 tests and two review rounds; the final re-review could not run due to
an upstream network failure. Never replay the consumed payload
`486c493cc3fa0c345b3db2327850a7a550a616d70dea41c83c2493578cf815d2`.

## Live Sentry observability rollout (2026-12-02)

Owner-authorized release
`ad73d2166f3964882b7676ff6ca57e1bdad807f8c8a6368e046dce2177835a09`
is finalized at **https://account.emberstage.live/app**. It overlays only the
privacy-filtered Sentry SDK changes (`23e6cc7` and `dad7c5e`) onto live base
`d0e9ac449e292ef874d6714a0b14d4018536a2028514bdd96a3156e5ee365fb6`, installs
`@sentry/node@11.22.0` and `@sentry/browser@11.22.0` via scrubbed
`npm ci --omit=dev --ignore-scripts`, and adds `SENTRY_DSN`,
`SENTRY_ENVIRONMENT=production`, and `SENTRY_RELEASE=emberstage-server@1.0.0` to
`/etc/emberstage/runtime.env`. Database, Better Auth, SES, Nango, and
`0b2835f` remain untouched/unmerged into this release. Both Sentry projects
(`emberstage-server` and `emberstage-portal`) have **Prevent Storing of IP
Addresses** enabled, and `Telegram Alerts Bot` is wired to the `Emberstage`
Telegram group. Old release `d0e9ac44…` is retained for code-only rollback;
never restore an older database.

## Live shared provider destination cards (2026-12-01)

Owner-authorized release
`d0e9ac449e292ef874d6714a0b14d4018536a2028514bdd96a3156e5ee365fb6`
is committed live. UI source `155c989` implements approved Stitch screen
`65d377cca87f429cad3690ca3eded13f`: the existing compact card is shared by all
provider targets, with provider marks, truthful status, privacy details and
unchanged selection gates. Only YouTube has Plan/Edit. No providers were enabled,
reconnected or published.

This changes only `server/public/app.js` over retained live base `6db531707…`;
CSS, HTML, backend, dependencies, database, environment, SES and Nango remain
unchanged. Rebound controller `4a621c9` changes only the live release/manifest pins
and narrows the allowlist to JavaScript. Six controller tests passed. Controller
SHA256 `ed682b66520eb8b3142d4283f1c8ea3edfc3d9197bfd874310d5c983222cc902`;
new 36-entry manifest SHA256
`91b167e8b389380197b739ddf7ea531137eafe1ff997d5e73f43da949ea35d4e`.

Host-only staging and a separate read-only archive check proved exactly one
changed file before execution. The controller returned all five success markers;
post-release checks confirmed protected files, database inode/integrity, one user,
20 devices, two device sessions, zero legacy web sessions, exact public JavaScript
bytes and an active service with zero automatic restarts. Signed-in browser reload
retained Speed Streams and Choose a broadcast, all three embedded fonts and no
horizontal overflow. Other-provider light/dark desktop/816px/320px rendering was
verified with synthetic local fixtures, not production connections. The 39 focused
UI checks passed. Old code is retained for code-only rollback; never restore an
older database or replay this consumed binding.

## Live YouTube destination card (2026-12-01)

Owner-authorized frontend-only release
`6db531707ae0d7471faffb85ee66e62a909dbe5cf75880ecfbe342316bb59186`
is live at **https://account.emberstage.live/app**. It overlays approved Stitch
screen `fab68f4bc7af4f2d92c7ed4c702e2b20` (corrected encoder-neutral copy) and
the already-pushed single-bind theme fix from `d662b36`. Source commit `75155e8`;
static controller commit `f4807b2`, SHA256
`3cf80228ad725b890a25f86a8c8de38370db4a6698119914c64f412ac001a57f`.

Only `server/public/app.js` and `server/public/app.css` changed over the
authoritative Better Auth base `27b5f1351c79dcce45fd3fdb8c1df8f1f6a390d074498b2ff0430645ea363061`.
The host-built 37-entry bundle was verified before and after cutover: 36 source
files, the expected UI hashes, and the canonical dependency inventory
`e7d00a9922926a0c9aac41a43c12dd333ea8ec02aaafb5ba75dbc73db1b8243f`. New
36-entry manifest SHA256:
`194c1880f3fe098d4bd02c908af3834955499c6b36d63ed7d1bd22ba07c7d0be`.
No backend, database, environment, secret, IAM, Nango or SES configuration changed;
no npm install ran. The old release is retained for code-only rollback; older
database state must never be restored.

The reviewed controller executed once with all five cutover markers. Independent
post-release verification confirmed the retained protected files, database inode
and integrity, one user, 20 devices, two device sessions, zero web sessions,
active service with zero restarts, unchanged Better Auth/Google/Facebook/Twitch
configuration, and exact public asset hashes. The signed-in Work browser showed
`Choose a broadcast` for the actual connected-but-setup-required YouTube target,
and one theme-control click changed the palette exactly once before the original
light preference was restored. Three embedded fonts remained loaded; desktop,
816px Review and 390/320px mobile layouts had no horizontal overflow in both
themes. Storyboard states for relay status, selected broadcasts and reconnect
were covered by focused Node24 checks, not by new production signups or publishing.

The static controller binding is consumed. Future releases require fresh reviewed
live bindings, never replay of this payload or a database restore.

## Live Better Auth rollout (2026-12-01)

Owner-authorized release
`27b5f1351c79dcce45fd3fdb8c1df8f1f6a390d074498b2ff0430645ea363061`
is finalized at **https://account.emberstage.live/app**. Better Auth 1.7.29 now
handles account authentication. The owner signed in with the existing password
and reached the original workspace. One user, 20 devices and two device sessions
remain; all nine legacy web sessions were permanently revoked. Signed sessions
retain the 24-hour lifetime. No production test account was created.

Controller `326b50ded41a574b4c363f063809388b31e02214e38f363c770ee860f691194b`
and runner `25e810baf706672a5602c5702104c37f8604e09f5828f2d4797c360de1ce7ccf`
passed independent review and 52 local safety checks. Their source commits are
`a0a60b3` and `a2a680f`. The actual isolated Node24.22.3 guest proved migration,
old/new login, confirmation/CSRF, atomic signup and rollback containment, plus
all 12 unfiltered transport tests. Accepted receipt SHA256:
`9e8e83d2de6383806acc5c4c0010a9ab424386fa6ca40856cf55c635a428bc7f`.

The first rehearsal stopped before probes because the kernel emitted an empty
route file before loopback was raised. The reviewed correction accepts only
empty or exact-header-only files, never route rows. The failed guest and raw
journal are retained; only the staged controller binding changed before the
fresh successful rehearsal. Neither staging nor that correction touched the
live database, environment or service.

Production verification confirmed the native owner session, unchanged database
inode, protected configuration and environment except the new `AUTH_SECRET`.
Google/Facebook start/cancel checks used the existing clients and new callbacks;
Google S256/nonce passed. Real provider token-exchange completion remains untested;
Facebook remains app-role-only and Twitch disabled. The exact live mailer sent
successfully to SES's success simulator as the service UID with the instance role,
without static credentials or a user account. Backup/certbot timers are active,
automatic restarts are zero, and the UI/fonts/shader remain unchanged.

Current 36-entry manifest SHA256:
`1b6a75dcf337f8e4bd6fa8308e35de6770ec4db180cec0d37131f7b870167b56`.
The activation command took 10,588ms including verification; that is not measured
per-user downtime. Retained root-only transaction and original code/environment:
`/etc/emberstage/better-auth-transactions/a7d33c9ed5815b58f61685e99f69ae70a1c14aebea52debeee77c2d3d49dd5be/`.
Phase: `finalized_after_explicit_parent_verification`. Never restore an older
database or replay this controller, rehearsal or credential staging. Future
releases require fresh reviewed live bindings.

The owner authorized Google/Facebook migration; Twitch remains disabled. The
13-file `47e56ef` auth overlay is bound to live `331b7d81…`, not all of main.
Payload SHA256: `a7d33c9ed5815b58f61685e99f69ae70a1c14aebea52debeee77c2d3d49dd5be`.
Guest-built Node24.22.3 dependencies are pinned to canonical inventory
`e7d00a9922926a0c9aac41a43c12dd333ea8ec02aaafb5ba75dbc73db1b8243f`.
Google/Facebook retain both callback paths and existing credentials.

For a fresh reviewed binding, `release-better-auth.py --execute PAYLOAD_FILE
PAYLOAD_SHA256` stages only. The completed binding above is consumed.
Activation requires an independently reviewed controller plus the exact receipt
from `rehearse-better-auth.py CONTROLLER_PATH PAYLOAD_SHA256 NEW_RELEASE_SHA256`.
Keep the hash-pinned `provider-transport.test.js` beside the runner. Its 12 real
transport tests must pass on the target Node inside private loopback; local
checks alone cannot mint the receipt. The guest also proves migration,
password/confirmation/CSRF, device preservation and rollback containment in
mount/network/PID namespaces with private proc and synthetic configuration.

Activation adds only an on-host `AUTH_SECRET`, permanently revokes legacy web
sessions, and preserves the database inode and device sessions. Rollback never
restores an older database or revives unsigned web credentials. Framework-only
accounts or uncertain containment block rollback and leave the service stopped.
Separate parent live verification and explicit finalization remain required.

## Live Google/Facebook account auth (2026-11-30)

Owner-authorized release
`331b7d81702d272e03b94e458076ab67b4495992daceb06100a2a8529a905713`
is finalized at **https://account.emberstage.live/app**. Google and Facebook
are enabled; Twitch stays disabled. Facebook remains app-role only while the
Meta app is unpublished/unreviewed. Real-user OAuth completion is not claimed.

Seven files changed over the authoritative `8674b919…` base: a new
`account-auth.js`, exact account-auth hunks in `config.js`, `db.js`, `server.js`,
and approved `app.html`, `app.css`, `app.js`. Backend source is `afa3f31`; controls
are `8645baa` / Stitch `be6fb2ca8a2944589f1edca3ab692a52`. All other manifest
files and the canonical SES dependency inventory stayed exact; no npm install.
Current 30-entry manifest SHA256:
`a575979d3afc1ade0476b1ed083a26f7f36a436dd36ca0abcc4bf14171cbfff7`.

Controller commit `fedbfa3`, SHA256
`d3a1c5c08a7842a4913cf4cdb84e8e3615becf2547eba4a6679abdf477fa09a7`,
passed 24 focused safety tests and independent GO. Exact payload SHA256:
`ef70440e60612db5ccb7e6706789cb13b91938a31c66b1a241a5ddd020461658`.
The separate staged smoke (`45cb0c5a…`) ran under `unshare -n` as the service UID
with a clean environment and synthetic in-memory databases. It exercised the
actual new and old trees: routes, Facebook pending signup, confirmation/CSRF,
empty-password denial and old-base pending-workspace denial. No live customer
database or provider request was used by that smoke.

Activation changed only four `AUTH_{GOOGLE,FACEBOOK}_CLIENT_{ID,SECRET}` env lines
from the private staged pairs. Independent byte comparison preserved every other
env line. Database identity stayed exact; only `account_identities` and
`account_auth_states` tables were added. No database restoration, credential
regeneration, Nango, IAM, DNS, nginx or systemd configuration change occurred.
SES remained required/available; backup and certbot timers remain active.

Public/loopback auth configuration and UI hashes passed. One owned start/cancel
flow per provider verified exact clients, callbacks, scopes, Google S256 PKCE,
secure browser cookies and state consumption; neither created an account or
exchanged provider tokens. Authorization front doors responded. Twitch start
returns 503; anonymous me returns 401. The service PID stayed stable with zero
automatic restarts. Earlier standalone `/api/auth/config` browser navigation
returned `ERR_BLOCKED_BY_CLIENT`. A later Work-browser `/app` check loaded the
live Google/Facebook controls with Twitch disabled, and clicking Facebook opened
Facebook login. The owner stopped the test before callback verification; full
OAuth login remains unverified. This is not a pixel-parity claim.

Root-only retained journal and code/env rollback artifacts:
`/etc/emberstage/account-auth-transactions/ef70440e60612db5ccb7e6706789cb13b91938a31c66b1a241a5ddd020461658/`.
Phase: `finalized_after_explicit_parent_verification`. Retain the email-gated
`8674b919…` base and private original environment. This transaction is consumed:
future releases or rollback require fresh reviewed bindings, never replay or an
older database restore. Google/Facebook credential staging is also consumed.
Future Twitch staging must rebind/review against this new release, not `1535…`.

## Live completed-OAuth notice fix (2026-11-30)

Owner-authorized `9c4c96c` is live in release
`8674b919daa1abf1651baf142d3133f1ba634cedd84d86a05adc8fc836e44054`.
Only `server/public/app.js` changed over the authoritative `ae878bd8` base;
all other 28 manifest files and the SES dependency tree stayed exact.
The new JavaScript SHA256 is
`281ccdc415b78e2186538aea7b825e65796753dd6f89b8d18cc90fd08b669222`.
It clears only pending OAuth instructions after an authoritative connected
response, including the blocked-popup link, without hiding connector errors.

The narrowed controller
`bf1d615e29e0c2a30291c3051220796a3c0658868e9f902faa425158e447466f`
passed independent review and six safety checks, then executed once with all
five deployment markers. Five new notice regressions passed; the five remaining
legacy fake-DOM failures reproduced against unmodified HEAD JavaScript.
Independent guest checks proved database identity/integrity, runtime secrets,
SES/nginx/systemd configuration, dependency bytes and the rollback base preserved.
The owner's existing browser session loaded the new code and showed Speed Streams
connected without the old notice: zero destinations enabled, no broadcast selected.
No reauthorization, broadcast creation, enablement or publishing was performed.

Measured restart/hash window: 1420ms; transaction: 3572ms; automatic restarts: zero.
These are not per-user downtime guarantees. Retain `ae878bd8` for code-only rollback,
never restore an older database. The root600 journal is
`/var/backups/emberstage/static-release-8674b919daa1abf1651baf142d3133f1ba634cedd84d86a05adc8fc836e44054.json`.
Current 29-entry manifest SHA256:
`2b13d52201a4625e822eff4f2615784340e885c8982a2807b6193f6713a2b643`.
The controller binding is consumed; future releases require fresh live bindings.

## Live Light/Dark portal and inline fonts (2026-11-30)

The owner authorized deployment of the approved portal UI from `becf0a1`.
Retained release: `ae878bd89cf070bd3ee8a037667c18a779a8ea88e69101f3dea74ab02f4682fb`.
Public portal: **https://account.emberstage.live/app**.
Theme-control approval: Stitch `7c8bdd89a6114f03858fe5d829f5a309`.

The guest built the bundle from live `f8620d63907cd71902cfb6ca6d4d3e27ef79be72bf37644c53e61f3af347957a`,
replacing only `server/public/app.html`, `app.css` and `app.js`. All other 26
manifest files and the pinned SES dependency tree stayed exact. No backend font
route was needed: HTML carries the three exact WOFF2 binaries and OFL notices.
The unchanged, previously reviewed controller
`d34ef36cc17debb94740697f2b3cd5de714a72b5931c067c16761356ffb32293`
passed five focused tests and executed once. All five deployment markers passed.
An earlier packaging failure created no staging directory; read-only reconciliation
proved the old live release remained active before the packaging correction.

Independent guest checks verified the 29-file inventory, database identity/integrity,
runtime secret, SES/nginx/systemd configuration, dependency tree and retained rollback
base. Backup/certbot timers remain active/enabled; automatic restarts remain zero.
Public asset hashes matched, confirmation remained required/available, billing stayed
unconfigured and anonymous `/api/auth/me` returned 401. No production signup, login,
provider/payment operation, camera change or cloud-file relay through the Mac occurred.

The Work browser checked signed-out desktop 1280px and mobile 390px in both themes.
Three registered fonts loaded with zero font requests. Mouse switching changed the
actual palette and GL fragment; manual light survived reload under OS dark. Reduced
motion retained one canvas with zero GL errors, and normal animation advanced its
time uniform. Images: `emberstage-account-redesign/production-auth-{light,dark}-{desktop,mobile}.png`
under the approved OpenCode temp root. Authenticated production-page rendering was
not exercised; the same committed UI passed its earlier isolated local checks.

Measured restart/hash-verification window: 1395ms; transaction: 3547ms. These are not
per-request downtime guarantees. The old release, staging artifacts and root-owned mode0600
`/var/backups/emberstage/static-release-ae878bd89cf070bd3ee8a037667c18a779a8ea88e69101f3dea74ab02f4682fb.json`
remain for code-only rollback; never restore an older database. This controller's
old binding is consumed. The current 29-entry manifest SHA256 is
`c0b5da2bb031a8af7b4921ceb3f193eacf789798cce0efb88424bd1ce7dd52be`;
future releases require fresh live bindings, not replay of this transaction.

## SES confirmation sender (2026-11-29)

The owner requested email confirmation for account signups. Personal account
`962379336291`, profile `personal-plundead`, region `us-east-1` now has a verified
SES identity for `emberstage.live`. Easy DKIM uses RSA2048; domain verification,
DKIM and custom MAIL FROM status all returned `SUCCESS`.

The intended sender is `noreply@emberstage.live`. Three DNS-only SES DKIM CNAMEs
and `bounce.emberstage.live` MX/SPF records were added. Custom MAIL FROM rejects
sending if its MX becomes invalid. The new `_dmarc.emberstage.live` policy is
`v=DMARC1; p=none`. Existing Zoho MX, SPF and DKIM records, website DNS and both
account/phone host records remain unchanged. This does not provision a mailbox.

AWS granted the single transactional production-access request. Fresh SES
readback returned production access and sending enabled, review `GRANTED`.
The hosted application has not changed at this preparation checkpoint. No
administrator credentials were transferred and no security-group edit occurred.

The email backend uses the pinned SES SDK in `package-lock.json`; the packer
includes the lockfile and both mail modules. A release must install dependencies
with `npm ci --omit=dev --ignore-scripts` in its new staged release, not in the
active tree. The original fresh-only installer is not a live upgrade path.
The reviewed credential path is a new `emberstage-account-ses` EC2-only role
and profile with only `ses-policy.json`: exact identity and From address,
`ses:SendEmail` only, no managed policies or static keys. Bind it only to
`i-0c84a5d8668e47d8b` after exact account/name/IP/SG and empty-profile checks;
IMDSv2 must require tokens with hop limit1. `ses.conf` is a separate systemd
drop-in allowing only IPv4 IMDS; the base unit's IPv6 deny remains. A rollback
removes the association and drop-in, reloads systemd, and restores old code/env
while preserving the live database. No security-group change is needed.
The owner approved screen `568b2ff445334d09a5e6637e7a7f18d1` using the actual
Emberstage logo. A separate rollback-protected email-only live release is still
required; never deploy concurrent camera changes as part of this cutover.

`release-email.py` is a one-host transaction bound to the verified `9b02de7f`
release. `--execute PAYLOAD_FILE PAYLOAD_SHA256` guest-builds the allowlisted
overlay and returns `PREPARED_CUTOVER_VERIFY_REQUIRED`, not final acceptance.
After headed UI and a bounded SES send check, use
`--finalize PAYLOAD_SHA256 NEW_RELEASE_SHA256`. `--rollback` accepts interrupted
armed phases but stops writers first and refuses old-code restart if any new
account is still unconfirmed or its state is unreadable. It never restores an
older database. The outer operator owns exact profile detachment on rollback or
block. The transaction's 23 synthetic safety tests passed before activation.

## Live ANIMATION_37 release (2026-11-23)

Current release: `eb562d6c51dfabc39dbc07ed1c1082fbec2e57796d45a161e4d6a68a311dc542`.
User authorized latest Stitch mark, screen `f7283884e7bb4fb7b4ea8f45c18dd926`,
ANIMATION_37 SVG/CSS3.6s. Strict-host SSH verified ec825031 current before OLD
update. Manager105.127.9.4/32 unchanged; all prior ingress retained/no SG mutation.
Guest-built23-file bundle overlaid only local app.html/css/js; app.js already
matched live, so only app.html/css actually differed. All other21 files exact.
Executed bounded transaction once; script SHA256
`44cfdc5fdb49efc5f88d999d15abc6a0d9edfe3b5912c7665d5153066205cd84`.
All backup/source/DB-secret-config/asset-hash/COMMITTED markers accepted; independent
DB inode/integrity, root secret/config and exact manifests preserved. Six public
200+hash and auth/billing-unconfigured/cross-origin403/callback403/camera503/closed
3000/1935/TLS/redirect gates passed. Service stable20seconds/zero automatic restarts;
timers active/enabled; measured restart verification626ms. No customer writes,
server/src changes, feature enablement, commit/push or cloud-to-Mac file relay.
Guest artifacts/previous releases retained; root600 journal:
`/var/backups/emberstage/static-release-eb562d6c51dfabc39dbc07ed1c1082fbec2e57796d45a161e4d6a68a311dc542.json`.
Browser visual acceptance remains parent-owned.

## Live preload correction (2026-11-23)

Historical release: `ec82503100eca6fc37926a6f421dd2e424ae0c9eb554f718aa218fb84be7dab4`.
User authorized the designer's full-screen preload/fade/reduced-motion correction.
Strict-host SSH verified previous current `30acec8d...` before updating OLD.
Manager remains105.127.9.4/32; existing ingress verified, no additional SG mutation.
Built 23-file bundle on guest from that live release, overlaying only local
app.html/css/js. Independent final manifests prove every other file unchanged;
no unfinished server/src/device/camera source shipped, no cloud-to-Mac file relay.
Bounded transaction executed once with script SHA256
`e503234233a588f9ec39a8b3f1ac3e29f11a9dbb78e24a291a8a4ba6a360d4c5`;
all backup/source/DB-secret-config/asset-hash/COMMITTED markers accepted.
Independent final DB inode/integrity, root secret and protected configuration
preservation passed. Six public assets200+exact hashes; auth200/unauthorized401,
foreign-origin403, billing-unconfigured, callback403, camera503, redirect308,
TLS SAN and closed3000/1935 gates passed. Service stable20seconds/zero automatic
restarts; backup/certbot timers active/enabled. Restart verification window669ms.
No customer DB writes or provider/payment/camera/ingest enablement; no commit/push.
Guest-only root600 journal:
`/var/backups/emberstage/static-release-ec82503100eca6fc37926a6f421dd2e424ae0c9eb554f718aa218fb84be7dab4.json`.
Prior releases and all transaction artifacts retained; visual acceptance parent-owned.

## Live animation static release (2026-11-23)

Historical release: `30acec8da706eba842c9283b3c1ca432f1680d775b1a32d0afb95ccc46b3604e`.
User explicitly authorized the reviewed login visuals and narrow SSH access repair.
Added only TCP22 `105.127.9.4/32` on `sg-094d6c0cadc76c6f1`; verified every
existing ingress rule retained, including `105.127.6.67/32` and HTTP/HTTPS.
Strict verified-host SSH then proved current was `ab2d01c4...` before updating OLD.

Uploaded only the six local static assets and bounded helpers. Built the 23-file
bundle entirely on guest from the verified previous live release; every file
outside the six-file ALLOWED set is byte-identical. No cloud file relay through
the Mac, no local unfinished server/device/camera source shipped, no commit/push.
Favicon/logo/brand CSS already matched the previous release; app.html/css/js changed.
Exact SHA256SUMS checked before and after deployment.

Executed `release-static.py` once, SHA256
`de64b1ee777c8f1cd198644e192f56d2bcc8178ef4284f9a8d5bf5e500b8dadb`.
Accepted all `EMBERSTAGE_STATIC_RELEASE_` markers: BACKUP_VERIFIED, SOURCE_EXACT,
DB_SECRET_CONFIG_PRESERVED, ASSET_HASHES_VERIFIED, COMMITTED. Independent final
readback proved live DB device/inode/integrity, root runtime secret and protected
nginx/TLS/unit/backup configuration preserved. Journal is root600 guest-only:
`/var/backups/emberstage/static-release-30acec8da706eba842c9283b3c1ca432f1680d775b1a32d0afb95ccc46b3604e.json`.
Old releases and transaction artifacts retained; no database restore or customer writes.

Independent public HTTPS200+SHA256 verification passed for all six asset routes.
`verify.py` passed auth/config200, unauthenticated401, foreign-origin403,
billing200/unconfigured, both callback403, camera503, redirect308, exact TLS SAN
and closed public3000/1935 gates. Guest service stable20seconds, zero automatic
restarts; certbot/backup timers active and enabled. Measured switch/restart/hash
verification window662ms, not a per-user downtime guarantee. No provider/payment,
camera or public-ingest enablement; browser visual acceptance remains parent-owned.

## Live Stitch static release (2026-11-22)

User/parent authorized the online portal redesign. Historical release:
`ab2d01c4bf530b24dcc134b4c3dc5dfffd4372d0cf00f77ab968ed947180a8d9`.
Prior release `2024fd7b52bd986df3b4b67d38082a3c1c2b951f6633bf3f5d965e813774b4d5`
is retained, not deleted. Exactly6 static files changed: app.html/css/js,
favicon.svg, emberstage-logo.svg and emberstage_brand.css. Both local and guest
23-file manifests proved all9 server/src files and every nonstatic file unchanged.

Standalone `release-static.py` is intentionally bound to this exact host and old
release; it is not a reusable bootstrap or broad deployment framework. Script
SHA256 at execution: `950988972a2184784c0e160c443a7c1669a5c90fbe83fcf3425a07a4d0ef91e1`.
It verifies fresh guest instance/account identity and symlink-safe paths, locks,
verifies all old/new hashes, performs a guest online SQLite backup/integrity check,
records root-only rollback/protected-state evidence, stages a fresh root-owned
code tree and atomically replaces only the managed current symlink using
`os.replace`. Graceful systemd restart and exact public asset hashes are checked
while code rollback remains armed. Failure restores old CODE only, never an old
database; all transaction artifacts are retained for reconciliation.

Accepted markers: STATIC_RELEASE_BACKUP_VERIFIED, SOURCE_EXACT,
DB_SECRET_CONFIG_PRESERVED, ASSET_HASHES_VERIFIED and COMMITTED (all prefixed
EMBERSTAGE_STATIC_RELEASE_). Independent final readback proved the current link,
live database device/inode+integrity and exact root secret metadata/hash unchanged,
plus unchanged nginx/TLS/unit/backup configuration. Protected hashes never left
the guest. Journal is root-only at
`/var/backups/emberstage/static-release-ab2d01c4bf530b24dcc134b4c3dc5dfffd4372d0cf00f77ab968ed947180a8d9.json`.

Recorded switch/restart/HTTPS verification window **670ms**; transaction776ms.
This is a measured verification window, not a per-user request downtime guarantee.
Post-release service stayed stable20seconds with zero automatic restarts.
Public HTML references the canonical logo and favicon; all6 static routes returned
200 with exact release hashes and correct MIME types. Logo SHA256
`bb41e930551dc763e63e49f718cc7dc0bf0b56e443ce08ccb8cd379e2a615df3`, favicon
`bc85aaf98b5dcca597de61e6a47ae3a10ecda0a9fe97201d892c56cc54f44137`.
Prior HTTPS/auth200, unauthorized401, cross-origin403, callback403, camera503,
unconfigured billing and closed public3000/1935 gates still passed.

No resources/DNS/config/credentials/provider/payment/Free gates changed. No live
customer account was created/deleted or database restored. Existing DB+secret
retain session authority; real customer-cookie testing was not performed.
Parent owns Work-browser desktop/mobile visual acceptance; this child did not
attach a browser or claim visual verification.

## Live provision milestone (2026-11-22)

Parent authorized reviewed provisioning and bootstrap only. Fresh preflight
re-proved exact STS principal, Canonical AMI owner, root device, subnet/default
internet route, and manager105.127.6.67/32. Provision succeeded once:

- instance `i-0c84a5d8668e47d8b`, EIP `54.166.237.147`
- EIP allocation `eipalloc-0cfb968eb32a7fee2`
- SG `sg-094d6c0cadc76c6f1`, key pair `emberstage-account`
- encrypted16GiB gp3 root `vol-03e48892aecea69e5`, retained on termination
- live no IAM profile, creditsstandard, IMDSv2 hop1, only22/32+80+443 ingress
- manifest `/private/var/folders/vy/_8rk6pcx6055dm_thx7gm8p40000gn/T/opencode/emberstage-aws-live.XjlHF0RJ/resources/resources.json`
- AWS console ED25519 fingerprint matched candidate before scp; verified
  known_hosts lives beside manifest. Only guest.sh staged, SHA256
  `1dc2fc231e6c0ac335bfceb300751e62b1c7558649fb6a7d21712e486a5a7c73`.

Parent reports exact new DNS-only A record
`ae00542693941623cac0f7fcd00446ad`, TTL120, account.emberstage.live→54.166.237.147.
Child performed no DNS mutation. Both authoritative Cloudflare nameservers later
returned exactly54.166.237.147 and noAAAA. Parent Oracle accepted auth/security and
required only the two eagerly read camera web files in the package. Parent then
authorized remaining install, isolated auth smoke and TLS stages.

### Completed deployment evidence

- Public portal **https://account.emberstage.live/app**.
- Bootstrap ran once and returned `EMBERSTAGE_BOOTSTRAP_READY`.
- Final23-file release (plus SHA256SUMS) SHA256
  `2024fd7b52bd986df3b4b67d38082a3c1c2b951f6633bf3f5d965e813774b4d5`.
- Install ran once. Local coordinator expected an extra backup stdout marker,
  but guest intentionally suppresses it; coordinator initially blocked. No guest
  replay: bounded read-only live proof recovered exact completed release, service,
  initialized API, backup and active timer state. Original marker acceptance is
  not claimed. Subsequent independent backup integrity proof passed.
- `EMBERSTAGE_ISOLATED_AUTH_SMOKE_VERIFIED`: production-mode separate in-memory
  app child with guest-generated random credentials/secret and fail-fast external
  fetch. Signup201/login200, session/me200, unauthenticated401, Secure/HttpOnly/
  SameSite cookies, missing/invalid CSRF403, logout200 and revoked session401.
  Free link-code402 preserved. No Pro grant or paid/pairing bypass.
- `EMBERSTAGE_LIVE_DB_EMPTY_UNCHANGED`: permanent DB+WAL hashes identical across
  smoke; users/workspaces/sessions/devices remained empty. Synthetic credentials
  and secret never persisted. `EMBERSTAGE_BACKUP_INTEGRITY_VERIFIED` passed.
- `EMBERSTAGE_TLS_READY` returned once. Public TLS certificate validates exact
  SAN account.emberstage.live, expires **2027-02-20 18:53:05 UTC**.
- `EMBERSTAGE_PUBLIC_READINESS_VERIFIED`: /app, portal files/brand assets,
  /api/auth/config and /api/billing/plan200; billing checkoutAvailablefalse and
  modeunconfigured. /api/auth/me and /api/workspaces401, foreignorigin403,
  /api/streams/publish and publish_done403, /camera503, HTTP→HTTPS308.
  External3000/1935 connection checks denied. No public signup write was performed.
- `EMBERSTAGE_GUEST_READINESS_VERIFIED`: dedicated emberstage UID, zero service
  restarts and unchanged running process across20seconds; Node/RTMP loopback
  listeners; release manifest hashes match; live SQLite integrity and emptiness
  proven; certbot and daily backup timers active/enabled.
- Browser account signup/login is available; **native Desk linking, providers,
  payments, managed streaming and camera are not enabled**. Free has zero paired
  devices until a separately configured and verified paid entitlement.
- Same-disk SQLite backups are not disaster recovery. Root DB+secret retained;
  snapshots/retention/alerts and renewal dry-run were not performed.

Helper `smoke.mjs` is a separately hash-bound guest-only synthetic harness, not in
the runtime package. `verify.py` performs public GET/TLS/closed-port checks and
prints only markers/statuses, never response bodies. No existing personal host,
build VM, desktop source, application route, `.env`, source database, commit or
push was changed. Final permanent host remains running.

## Original preparation boundary (historical)

Preparation initially only, 2026-11-22. User authorization for a fresh dedicated permanent
host is satisfied; execution awaits **parent internal security review**, not another
user approval. No DNS, existing host, application route, desktop code, `.env`,
database, commit or push is included. Scripts default to local packing/dry-run;
provisioning and every guest operation require `--execute`.

## Proven discovery / exact resource envelope

- CLI exclusively `aws --profile personal-plundead --region us-east-1`.
  STS proved `962379336291` / `arn:aws:iam::962379336291:user/personal-plundead`.
  Static profile, no SSO/aws_login, no credential-file reads.
- One new `emberstage-account` Ubuntu24.04 amd64 `t3.small` (2 vCPU/2GiB),
  `ami-0a951420c495183dc` (verified Canonical owner **099720109477**,
  image date20261120), credits **standard**, IMDSv2 hop1,
  encrypted16GiB gp3 retained on termination. No instance profile/IAM role.
- Reuse without modifying default VPC `vpc-0d1c1a3126d9ef07f`, subnet
  `subnet-04c51171b39585dcb` / us-east-1a, existing default internet route through
  `igw-0bb2b14aab4c74411`. t3.small offered there; capacity is not guaranteed.
- New tagged key pair, SG (22 only current publicIP/32, 80/443 IPv4 world),
  primary ENI, encrypted volume and EIP. No IPv6 public ingress. RTMP1935 and
  RTMPS remain closed; Node and RTMP bind loopback. No existing SG changes.
- Read-only instance inventory contained `agent-hold`, `hermes-agent-worker`,
  `grave-shift-beta`. Build VM `i-09bf529e4909ab129` did not appear in this account;
  **do not seek/adopt/change it**. Every guest command verifies exact new instance,
  account and region via IMDS before writes.
- Parent confirmed account.emberstage.live has no DNS record. Parent owns DNS.
  `APP_BASE_URL=https://account.emberstage.live` exactly, no trailing slash.

## Cost / limits

AWS Pricing API proved Linux shared t3.small **$0.0208/hour** (~$15.18/730h).
Public IPv4/EIP **$0.005/hour** (~$3.65/730h), charged even idle; EIP replaces
the ephemeral address, not a second steady-state IPv4. gp3 estimated
16×$0.08=$1.28/month (storage rate not API-verified in this pass).
Total **~$20.11/month before tax, outbound traffic and backups**. Retained EBS/EIP
continue billing after termination/stopping. Standard credits prohibit unlimited
CPU surcharges but throttle sustained load. This is auth/control-plane and
bounded remux capacity, not guaranteed transcoding throughput. AWS account-wide
100GB internet egress allowance may already be consumed; paid egress typically
$0.09/GB in this tier. At6Mbps one destination consumes ~2.7GB/hour; three ~8.1GB/h.
No hosted bandwidth or payment feature is enabled here.

Public prerequisites:
- https://nodejs.org/dist/index.json: **v24.22.3**, Krypton LTS security release,
  2026-11-10; satisfies repo Node24.18+ native SQLite requirement.
- https://nodejs.org/dist/v24.22.3/SHASUMS256.txt:
  linux-x64 tar.xz SHA256 `4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb`.
  Guest downloads directly from upstream HTTPS and checks pinned hash before use.
- https://packages.ubuntu.com/noble/libnginx-mod-rtmp: distro module
  1:1.2.2+dfsg-5build1, nginx ABI1.24.0-1. Install nginx and module together via
  signed Ubuntu apt; guest `nginx -t` proves actual runtime compatibility.
- https://aws.amazon.com/vpc/pricing/ and https://aws.amazon.com/ec2/pricing/on-demand/.
- HTTP/2 intentionally absent; existing memory notes a distro HTTP/2 security
  issue. Guest security package status still needs review; don't claim patch parity.

## Exact preparation and execution sequence

Use a fresh approved temp directory; never reuse a provision state directory.
Commands below are reusable instructions; completed live evidence is above.

```sh
ASSETS=/Users/timiiiiiiii/Desktop/randoms/emberstage/server/deploy/personal-aws
WORK=$(mktemp -d /private/var/folders/vy/_8rk6pcx6055dm_thx7gm8p40000gn/T/opencode/emberstage-aws.XXXXXXXX)
chmod 700 "$WORK"
python3 "$ASSETS/deploy.py" pack --out "$WORK/package"
python3 "$ASSETS/deploy.py" provision --out "$WORK/resources" # no AWS calls/mutation
# AFTER PARENT REVIEW, generate a fresh deployment-only local key (never print it):
ssh-keygen -q -t ed25519 -N '' -f "$WORK/ssh-key"
# Re-fetch current managing public IP, validate global IPv4/32. Nov22 read-only
# checkip result was105.127.6.67; it is NOT a permanent allowlist assumption.
MANAGER_IP=$(curl --fail --silent https://checkip.amazonaws.com)
python3 "$ASSETS/deploy.py" provision --execute --out "$WORK/resources" \
  --public-key "$WORK/ssh-key.pub" --ssh-cidr "$MANAGER_IP/32"
```

If a provisioning call fails/transport is ambiguous: keep resources.json, inspect
only exact new tagged resources, reconcile once with parent. **No replay, cleanup,
existing-host adoption or implicit rollback deletion.** Script preserves partial
resource identities but a response-lost create can require tag-based read-only
reconciliation. AMI/subnet/identity/SSH CIDR must be rechecked immediately before use.

Read exact new instance console output via AWS API into private temp capture; parse
only the ED25519 SHA256 fingerprint from Ubuntu's SSH HOST KEY FINGERPRINTS block.
Do not print raw console/user-data/logs. `ssh-keyscan -t ed25519 NEW_EIP` is only a
candidate: compare `ssh-keygen -lf` with **AWS console authenticated fingerprint**,
then store verified candidate in `$WORK/known_hosts`. No TOFU/no
`StrictHostKeyChecking=no`. If console fingerprint missing/ambiguous, stop for parent;
do not guess or use another host. Console capture is local metadata, not cloud-file relay.

Runnable helper (read-only AWS + local known_hosts write, no console bytes printed):
`python3 "$ASSETS/deploy.py" trust-host --out "$WORK/resources"`.
It requires exactly one console ED25519 fingerprint and an exact candidate match;
use `$WORK/resources/known_hosts` only after `EMBERSTAGE_CONSOLE_HOST_KEY_VERIFIED`.
Mismatch fails before writing known_hosts; stop and reconcile, never override it.

```sh
# Set INSTANCE and IP only from reviewed resources.json; DIGEST from release.sha256.
# All scp/ssh calls must use the same verified host binding:
SSH_OPTS=(-i "$WORK/ssh-key" -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o "UserKnownHostsFile=$WORK/resources/known_hosts")
scp "${SSH_OPTS[@]}" "$ASSETS/guest.sh" "$WORK/package/release.tar.gz" "ubuntu@$IP:./"
ssh "${SSH_OPTS[@]}" "ubuntu@$IP" "sudo bash ./guest.sh --execute bootstrap $INSTANCE"
ssh "${SSH_OPTS[@]}" "ubuntu@$IP" "sudo bash ./guest.sh --execute install $INSTANCE /home/ubuntu/release.tar.gz $DIGEST"
# STOP before tls: run parent-approved auth smoke against an ISOLATED database,
# never the new permanent database, while nginx API gate remains closed.
# Parent creates only exact account.emberstage.live A record pointing to new EIP.
# Verify DNS resolves exact EIP, no conflicting AAAA/proxy redirect, then:
ssh "${SSH_OPTS[@]}" "ubuntu@$IP" "sudo bash ./guest.sh --execute tls $INSTANCE"
```

Bootstrap is non-replayable. Install is fresh-only, not a general upgrade tool.
Guest scripts emit allowlisted markers only; app stdout/stderr and nginx logs are
discarded. Apt/certbot diagnostics must never be relayed. Certbot internally retains
its own root logs (ACME metadata, no application secret); don't retrieve them.
Certbot currently opts into no renewal email; configure an owner notification
address separately if desired. Node download residue stays guest-only; later bounded
artifact cleanup is parent-owned, no deletes in this preparation pass.

## Auth, provider and TLS gates

- Runtime secret is generated **on guest only**, root-owned mode0600
  `/etc/emberstage/runtime.env`, read by systemd then passed to dedicated UID.
  Same-user environment inspection is within this host trust boundary; no cloud
  credentials or provider/payment/Google/Auth0/Nango credentials are installed.
- Persistence `/var/lib/emberstage/emberstage.db` owned emberstage0700 parent,
  service umask0077; code/root-owned read-only release, no npm install, no Docker.
  The packaged tree never includes `.env`, source DBs, tests,
  desktop app, secrets, or arbitrary root files. Four exact outside-server brand
  files are required by fixed-path reads (not three): favicon, logo, wordmark, CSS.
  Oracle review requires camera.html and camera.js because camera-rooms.js eagerly
  reads them even when disabled. Exactly these two dependencies are now included:
  23 allowlisted files plus SHA256SUMS. Their inclusion never enables camera routes.
- Existing public app routes: **GET/app**, /app/app.js, /app/app.css, fixed brand
  assets; **GET/api/auth/config**, **POST/api/auth/register**, **POST/api/auth/login**.
  There is **no /health, /login or /signup** app static route. `/` nginx redirects
  to/app only after TLS. Readiness checks /app and /api/auth/config, not fabricated
  health endpoints. Parent must not call nginx/static liveness SQLite readiness.
- nginx forwards exact Host, overwrites X-Forwarded-Proto and forwarding source;
  no cross-origin CORS injection or cookie weakening. Public callback namespace
  `/api/streams/` blocked because nginx's loopback proxy could otherwise bypass
  app's socket-only loopback checks. Direct RTMP callbacks go to Node loopback.
- `CAMERA_ROOMS_ENABLED=false` and nginx/camera503; no camera activation.
  `FAKE_WORKERS=false`; ingest advertises plain loopback intentionally, so
  production prepare rejects until separately reviewed RTMPS transport.
- Paystack/Nango/OAuth must report unavailable; no synthetic paid entitlement,
  Pro grants, external provider calls, real payment or managed relay smoke.
- Free workspace limit is zero paired devices: link-code/pair return402. Browser
  signup/login can work, but native Desk linking remains unavailable until an
  independently configured, verified paid plan; never bypass this boundary.
- Before opening TLS API, parent security review must accept login/register
  origin/CSRF behavior, cookie Secure/HttpOnly/SameSite, authorization and
  loopback callback bypass prevention. Smoke signup/login only with isolated DB
  using random ephemeral credentials, marker-only output, no raw cookies/body.
- After TLS: public status-only /app + asset/auth config checks, cross-origin403,
  unauthenticated admin401, callback403, camera503, no Node3000/RTMP1935 external
  exposure, correct certificate/SAN/HTTPS, service stability, timers enabled,
  and direct persistent SQLite integrity/backup markers. `certbot renew --dry-run`
  is a separately approved guest check; not yet performed.

## Daily UpCloud Nango S3 backup (2026-11-29)

- Personal AWS bucket: `emberstage-nango-backup-962379336291`, region `us-east-1`.
  Block Public Access is fully enabled, ACLs are disabled, versioning is enabled,
  and the bucket enforces TLS plus SSE-S3. No lifecycle expiration or object-delete
  permission is configured; backups are retained until a separately approved
  retention window is chosen.
- The portal EC2 profile `emberstage-account-ses` receives only `s3:PutObject` on
  `daily/*` for this bucket. It cannot list, read, or delete backup objects. This
  profile is also used by the portal for SES, so the live service can technically
  write to that same backup prefix; the user explicitly accepted this shared-profile,
  write-only boundary. The base service and SES IMDS drop-in are unchanged.
- The portal host pulls a forced-command archive from the UpCloud Nango host over
  strict-host SSH and uploads it directly to S3. The archive contains a consistent
  PostgreSQL 16 logical dump, the matching Nango `.env` (including the encryption
  key), Compose file, checksums and secret-free table counts. No backup data passes
  through the Mac or is stored persistently on the portal host. Scratch is confined
  to `/run` and removed after each run.
- Backup-only SSH/AWS CLI state lives in `/etc/emberstage-nango-backup`, separate
  from the root-only portal runtime environment.
- Daily timer is `emberstage-nango-backup.timer` at 03:15 UTC with persistent
  catch-up and up to five minutes randomized delay. Manual `--verify-restore` sends
  the uploaded archive to a network-isolated, tmpfs-only PostgreSQL 16 container on
  UpCloud and compares aggregate counts; it never mounts the live database.
- Preserve the original Nango encryption key; restore the database and its matching
  environment secrets together. Never restore the S3 backup over the live database
  automatically. The independent portal SQLite daily backup remains unchanged.

## Nango prod cutover (2026-11-29)

- Live portal `runtime.env` now points at `https://nango.emberstage.live` with the
  UpCloud prod environment key. The previous file was copied to
  `/etc/emberstage/runtime.env.bak-20261129T212421Z` before the edit. Rollback is
  that copy plus `systemctl restart emberstage.service`.
- Dev state was copied into prod, not moved. Both environments have two integrations
  (`youtube`, `facebook`) and two connections for workspace
  `w_782e3de943f4dfbbadcd3049`. Twitch has no integration or connection.
- The post-migration archive is
  `s3://emberstage-nango-backup-962379336291/nango/daily/2026-11-29T211651Z/backup.tar.gz`.
  Daily backups run on UpCloud at 00:00 UTC via
  `emberstage-nango-backup-simple.timer`, not the portal-host timer described above.

Provision the new bucket with the dedicated control-plane profile only:

```sh
AWS=/Users/timiiiiiiii/.local/node/bin/aws
PROFILE=personal-plundead
BUCKET=emberstage-nango-backup-962379336291
REGION=us-east-1
"$AWS" --profile "$PROFILE" --region "$REGION" s3api create-bucket --bucket "$BUCKET"
"$AWS" --profile "$PROFILE" --region "$REGION" s3api put-public-access-block --bucket "$BUCKET" \
  --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
"$AWS" --profile "$PROFILE" --region "$REGION" s3api put-bucket-ownership-controls --bucket "$BUCKET" \
  --ownership-controls Rules='[{ObjectOwnership=BucketOwnerEnforced}]'
"$AWS" --profile "$PROFILE" --region "$REGION" s3api put-bucket-encryption --bucket "$BUCKET" \
  --server-side-encryption-configuration '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"}}]}'
"$AWS" --profile "$PROFILE" --region "$REGION" s3api put-bucket-versioning --bucket "$BUCKET" \
  --versioning-configuration Status=Enabled
"$AWS" --profile "$PROFILE" --region "$REGION" s3api put-bucket-policy --bucket "$BUCKET" \
  --policy file://server/deploy/personal-aws/nango-backup-bucket-policy.json
"$AWS" --profile "$PROFILE" --region "$REGION" iam put-role-policy \
  --role-name emberstage-account-ses --policy-name emberstage-nango-backup-write \
  --policy-document file://server/deploy/personal-aws/nango-backup-write-policy.json
```

Deploy the committed helper files to each host over strict-host SSH (code only, no
backup data), then:

1. On the AWS host, run `sudo bash nango-backup-host-install.sh --execute
   --prepare-key`. It creates the backup SSH key on AWS and emits only its public
   key. Never copy the private key off that host.
2. On UpCloud, run `sudo bash nango-backup-enable.sh --execute <public-key>`. It
   appends one forced-command key restricted to the AWS EIP and adds only that EIP
   to the host's SSH `/32` allowlist. It does not restart Nango.
3. On AWS, run `sudo bash nango-backup-host-install.sh --execute --install
   --host-fingerprint SHA256:...`. Use the ED25519 fingerprint from the already
   verified UpCloud `known_hosts`; the helper compares it to a fresh keyscan before
   writing known_hosts. It does not change the portal unit or runtime environment.
4. Run one manual `sudo /usr/local/sbin/emberstage-nango-backup --verify-restore`.
   Confirm the
   `EMBERSTAGE_NANGO_BACKUP_AND_RESTORE_VERIFIED` marker and use the control-plane
   AWS profile for a metadata-only check of AES256 encryption, expected checksum/
   size, versioning and public-access block. Only then enable the timer with
   `sudo systemctl enable --now emberstage-nango-backup.timer`.

## Backup and recovery / rollback

Guest SQLite online backup uses native sqlite3 backup and integrity_check, daily
systemd timer to root-only `/var/backups/emberstage`. It never reads customer rows
into output; copies remain guest-only. Fail closed if free disk is below2GiB plus
twice DB size. No silent pruning; monitor disk and set reviewed retention before
public operational acceptance. Same-disk backups are **not disaster recovery**.
Retain encrypted root volume; separately reviewed encrypted EBS snapshots provide
off-instance recovery for DB plus exact ENCRYPTION_SECRET. Never restore the DB
without its matching secret. No snapshot/bucket/IAM creation in this plan.

Initial deployment failure: keep public API gate closed, stop only new emberstage
service if required, retain exact release/DB/secret/EIP/volume for reconciliation.
After public writes, never restore an older DB automatically. For later releases,
stop broadcast/new writes, verified guest backup + exact secret retention, stage
new root-owned hash release, atomically replace only managed current symlink,
restart and check; code rollback only if schema compatibility proved. Otherwise
restore backup to isolated new DB first with writers stopped; parent owns final
cutover. No generic terminate/revoke/delete commands supplied.

## Validation scope in this preparation

Assigned original preparation validation: Python compilation without source-side pycache,
`bash -n guest.sh`, dry-run provision, exact local allowlist tar/hash checks,
read-only AWS discovery and public prerequisite fetches. No npm/app test execution
(would risk implicit `.env`/DB loading), cloud dry-run RunInstances, guest command,
DNS mutation, cert issuance, or infrastructure creation was performed during that
preparation pass. Subsequent parent-authorized execution is recorded above.
