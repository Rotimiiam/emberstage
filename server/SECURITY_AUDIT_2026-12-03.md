# Portal security audit, 3 December 2026

This non-destructive audit found no confirmed high/critical vulnerability in the
tested scope. It found two medium-priority hardening issues and two lower-priority
issues. This is a point-in-time assessment, not a certification or proof that the
application has no vulnerabilities.

## Scope and evidence

Target: `https://account.emberstage.live`, finalized release
`f90192aadce02f7fd6387bb7e3cee62f8f0c46e90316811cd00cc39e928995d1`.
Source snapshot: `59aea6f0e3e8e4c2a042a4cdbe8004640afe1bac`, exported with
`git archive` to exclude ignored credentials, local configuration and `.review/`.
Production hashes match 47 source/public files. `server/src/camera-rooms.js`
differs, so source findings in that file do **not** describe the deployed camera
implementation. Camera/Lens/native Desk, Nango's server implementation, host OS,
AWS IAM, historical Git secrets and authenticated production browser flows were
not comprehensively audited.

The deployed dependency lock matches the scanned lock exactly:
`6782dde2a0a7900cff28a00c1422b888708d976d5168f653bccfc05aac270543`.
Better Auth is pinned to 1.7.29. The later revoked-device display fix `c80ee5a`
is separate and is not part of this deployed snapshot.

| Check | Result |
| --- | --- |
| Trivy 0.76.2, local vulnerability/secret scan | 120 lockfile packages, including development dependencies; zero reported vulnerabilities or secret findings |
| npm audit | Zero reported vulnerabilities across the same 120-package dependency tree |
| njsscan 1.0.2 / Semgrep CE 1.172.0 | Five rule groups, 18 raw locations; one additional regex location on retry; adjudication below |
| Live HTTP probes | 31 sequential unauthenticated requests, including empty/cross-origin negative POSTs; expected denials and no secret-file disclosure |
| TLS checks | Valid hostname/certificate; TLS1.0/1.1 rejected, TLS1.2/1.3 accepted; certificate expires 20 February 2027 |
| Selected external TCP ports | 80/443 reachable; 3000/1935 closed or filtered from the audit client, not proof of their internal bind state |
| Isolated security regressions | 79/79 passed; auth/JWT/state, organization/tenant/role, confirmation/CSRF, device/publish admission and bounded provider transport |
| Isolated handoff/limiter probes | Automatic loopback code handoff reproduced with a synthetic response; per-key rate enforcement and retained expired entries confirmed |
| Read-only host checks | Nginx overwrites forwarded IP; service binds loopback; encryption/session secrets are configured and distinct; environment mode0600; service remained active with NRestarts0 |

Scanner telemetry was disabled. Trivy scanned locally with offline dependency
identification; npm audit sends dependency identifiers/versions to its advisory
service, not source or credentials. No production account, invitation, pairing
code, provider authorization, broadcast or payment was created. No password
guessing, load test, destructive request, secret rotation, configuration change
or service restart was performed. EC2 Instance Connect was used only to establish
the read-only SSH session.

## Findings

### A1. Medium: script CSP permits inline code and evaluation

**Confirmed live.** `/app` returns:

```text
default-src 'self' 'unsafe-inline' 'unsafe-eval';
connect-src 'self' https://o4512528699752448.ingest.de.sentry.io;
worker-src 'self' blob:;
```

`server/src/request-pipeline.js:42` defines this policy. With no explicit
`script-src`, scripts inherit the permissive default. An HTML/script injection
defect would therefore receive little CSP protection against inline execution
or evaluation. The reviewed rendering paths escape input, and this audit did
**not** demonstrate an XSS injection primitive. This finding concerns reduced
defense in depth, not an established remote code-execution exploit.

**Smallest fix:** separate script/style/font policy. Restrict scripts to
same-origin resources and hashes/nonces for the existing inline bootstrap; remove
`unsafe-eval` and inline-script permission without breaking embedded fonts/styles,
theme startup or Sentry. Validate both themes, auth and monitoring before a
separately authorized release. This is a preventive control.

### A2. Medium, conditional local attacker: desktop handoff lacks explicit consent/binding

`server/public/app.js:1549-1572` accepts `desk=1` and an arbitrary valid loopback
port from the portal URL. After an authorized workspace load, it creates a pairing
code and navigates to `http://127.0.0.1:<port>/callback?code=...` without an explicit
confirmation or desktop-issued nonce. The isolated probe ran these exact functions
with a synthetic authenticated workspace and mocked link-code response, and
confirmed the automatic navigation.

**Prerequisites:** a signed-in owner/operator with pairing capacity follows the
crafted portal link; an attacker-controlled/compromised process is listening at
the chosen port on that user's machine. A remote website alone cannot receive the
loopback response. A real listener could receive the code and exchange it at the
public pairing endpoint for workspace-scoped device authority. This is not proof
of account takeover and was not exploited against production.

Current controls include authorized link-code minting, entitlement limits,
cryptographic randomness, a ten-minute lifetime, one-use consumption and device
revocation (`server/src/device-routes.js:14-59,176-278`).

**Smallest fix:** require explicit pairing confirmation and bind the return to a
short-lived, desktop-initiated transaction/nonce. A port allowlist alone is not
adequate because another process can occupy that port. Preserve native Desk's
existing pairing contract and obtain design approval for any new confirmation UI.
This is a preventive authorization/consent control.

### A3. Low: application rate-limit entries have no eviction or size bound

`server/src/http-kit.js:69-84` retains every distinct key in a process-wide Map.
Expired entries reset only when reused; otherwise they remain indefinitely.
An isolated clock probe left 101 entries after their windows had expired.

Pairing and refresh key by client address. Sufficient address churn or a
distributed source can grow the map over time, potentially contributing to memory
pressure. No load test, resource exhaustion or production DoS was demonstrated.

**Smallest fix:** evict expired entries and cap the map; retain an independent
aggregate limit for public credential/pairing endpoints. Test expiry, cardinality
and enforcement outside the `DATABASE_URL=:memory:` test bypass. This is a
preventive abuse-control measure.

The suspected forwarded-header throttle bypass is **not reachable through the
observed ingress**: production nginx uses
`proxy_set_header X-Forwarded-For $remote_addr;` for both auth and general proxy
locations, and the service binds `127.0.0.1`. Do not replace this with an
attacker-controlled forwarded chain. Direct untrusted service exposure would
change the conclusion.

### A4. Low: HSTS lasts only one day

**Confirmed live:** `Strict-Transport-Security: max-age=86400`.
TLS1.0/1.1 are rejected and framing/MIME/referrer protections are present. The
short HSTS period leaves a shorter remembered HTTPS-only window between visits.

**Smallest fix:** raise the duration after checking all affected domain paths.
Do not add `includeSubDomains` or preload without reviewing every subdomain.
This is a preventive transport-hardening measure, not a TLS break demonstrated
by this audit.

## Scanner adjudication and coverage limits

- **Open redirects:** the reported account-auth redirects come from fixed provider
  descriptors/maintained OAuth construction or fixed `/app` paths. No
  caller-selected external account callback was established. The distinct local
  desktop handoff issue is A2, not a demonstrated arbitrary remote redirect.
- **Hardcoded password:** `LEGACY_PASSWORD_PREFIX='emberstage-v1:'` identifies a
  hash format; it is not a credential.
- **Hardcoded secret:** the default encryption string is a configuration sentinel.
  Host booleans confirmed a nondefault production key and a distinct AUTH_SECRET
  of at least 32 characters. A CSRF Buffer variable also triggered a rule but is
  populated from the session, not a hardcoded secret. No key values were printed.
- **Weak RNG:** the four matches identify internal record IDs and a fake-worker
  PID, not authentication, refresh, pairing or ingest secrets. Sensitive tokens
  use `crypto.randomBytes`; the matches did not establish a capability compromise.
- **Regex warnings:** the matched first-party expressions are simple bounded or
  linear character/token patterns, not demonstrated catastrophic backtracking.
  The app.js retry identified fixed Facebook privacy text matching, not a
  demonstrated ReDoS. Camera source matches are outside deployed parity.
- **Timeouts:** the initial scan reported four rule/file timeouts. The app.js
  regex rule passed a 60-second retry with zero errors. Three rule timeouts remain
  in the generated Sentry bundle (`dom_xss`, `node_ssrf`, `regex_dos`). The package
  and first-party Sentry integration source were scanned, but these bundle-level
  analyses are incomplete. The audit does not report an error-free whole-bundle
  SAST run or any Semgrep interfile/pro-engine coverage.

The negative live probes confirmed 401 for unauthenticated workspace/member/device
reads, 403 for foreign-origin auth/config/preflight requests, 401 for unauthenticated
mutation attempts, 403 for public publish callbacks, 404 for retired/unmounted auth
routes and secret/source/database paths, 400/404 for traversal attempts, and 405 for
TRACE. These checks do not replace authenticated tenant testing; the latter used
synthetic users and the real plugin/router in the 79-passing isolated test set.
Social-provider completion, browser XSS payload execution and credential stuffing
were intentionally not attempted against production.

## Reproduction and retained artifacts

Local evidence and the two probe scripts are retained privately at:

```text
/private/var/folders/vy/_8rk6pcx6055dm_thx7gm8p40000gn/T/opencode/emberstage-security-audit-20261203/
```

Commands used included:

```sh
trivy fs --disable-telemetry --offline-scan --scanners vuln,secret \
  --include-dev-deps --no-progress --format json --output trivy.json CLEAN_SOURCE
npm audit --json # clean user/global npm configuration, exported lockfile
SEMGREP_SEND_METRICS=off SEMGREP_ENABLE_VERSION_CHECK=0 \
  uv tool run --python 3.12 --from njsscan==1.0.2 njsscan --json \
  -o njsscan.json CLEAN_SOURCE/server/src CLEAN_SOURCE/server/public CLEAN_SOURCE/site
semgrep scan --metrics=off --disable-version-check --timeout 60 \
  --timeout-threshold 0 --config NJSSCAN_REGEX_RULE --json CLEAN_SOURCE/server/public/app.js
python3 probe-live.py
node probe-isolated.mjs
```

The security tests ran with a scrubbed environment, metadata disabled and Node
24.22.1; test files are account-auth-runtime, account-auth, organization-integration,
organization-routes, email-verification, publish-admission, device-summary and
provider-transport. Their mocks/loopback servers and throwaway databases never
used production credentials.

| Evidence file | SHA256 |
| --- | --- |
| trivy.json | fe3b9b97ec399aed06da91d63399192263a1faf0722d17d26b5164aa237ea3b0 |
| npm-audit.json | 0fc7c3364f10a7ad9f44cf1278d6540a47062daea8d9306cb153cc76fafaa86a |
| njsscan.json | f0c0d32b62b8862f92163149bc7af0285964e784437e73dbc6c4aa98f3a3ff54 |
| semgrep-app-regex-retry.json | 8312452f95ba37ee57399f918fc1ddce0494c8753336d3751d177bf87ad02642 |
| live-probes.json | ba9426e229113509db376441a93501a406e5601d97343db90a968cd9e3ff755e |
| host-readonly.json | 24b7656ee82836ad9e728fd3fc8f881d4dc88b32fa0c4b16ccf0d775276e46f9 |
| source-live-parity.json | 97c65c9deb9b9da2c154aa3a4e7c5886590231b83f27849384b6d963f68cc834 |
| isolated-probes.json | 5bf8c3571e06012c6ec2759c090815790ebca07bdb83c0022bb928595d32d60a |
| security-regressions.tap | 1804d92db6242647af054d03972c624c0b3d3f335e88a09b88b7f9f5012a0ee6 |

No security remediation or production rollout is included in this report. Address
A1/A2 first, then bounded rate-limit retention and HSTS. A separately pushed,
49-check-verified UI fix `c80ee5a` hides revoked devices without deleting records;
its deployment remains separate.
