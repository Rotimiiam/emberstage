# Better Auth migration

Implementation is being developed on `feat/better-auth-migration`. Nothing in
this document authorizes a live deployment, database change or provider-console
edit. The hosted portal still uses its existing custom authentication.

## Database preflight and import

Use Node 24. The database tool does not load application/cloud configuration,
contact providers or print user records, password hashes or tokens.

```sh
# Read-only by default; prints counts and a preservation digest.
node scripts/migrate-auth.js --database /absolute/path/to/isolated.db

# Execute only against the isolated rehearsal database at this stage.
node scripts/migrate-auth.js --database /absolute/path/to/isolated.db \
  --execute --accept-web-reauth
```

Do not run the generic Better Auth migrator against the populated `users` table.
The application importer validates first, then uses one `BEGIN IMMEDIATE`
transaction for additive columns/tables, backfill, identity import, preservation
checks and a completed marker. A failure rolls back DDL and data together. An
existing incomplete/unknown auth schema is refused, not silently repaired.

The importer preserves every original user column and business/device/provider
row, including password hashes, membership IDs, verification flags and null
timestamps. `auth_email` is a canonical derivative used by the framework; it
does not rewrite mixed-case historical `users.email`. Legacy credential hashes
are explicitly tagged `emberstage-v1:` in `auth_accounts`; provider-only users
receive no password. Duplicate identity sources may coalesce only when the
immutable provider/subject already belongs to the same user. Email collisions,
conflicting subjects, unknown issuers and unsupported historical Auth0 identities
stop before mutation. Auth0 identities need an explicit supported migration;
they are not discarded or guessed into another provider.

`auth_accounts`, `auth_sessions` and `auth_verifications` share the application
SQLite database and refer to the original user IDs. SQL constraints forbid OAuth
tokens at rest and passwords on provider-only accounts, independently of hooks.
There is no second authoritative user store.

Old web-session rows are retained but are not imported or trusted by the new
framework. A future cutover therefore requires planned web re-login. Device
sessions, refresh credentials, workspaces, billing and Nango connections do not
change. Fresh empty databases can initialize the schema; startup must never
automatically import a populated legacy database.

## Evidence and remaining gates

The initial importer suite passes 11 synthetic tests on Node 24.22.1, including
original-row/FK preservation, canonical-email compatibility, collision refusal,
DDL/backfill rollback, SQL token constraints and no replay of a completed import.
These are local tests, not a production-data migration rehearsal.

Runtime acceptance remains in progress: atomic signup provisioning, concurrent
write safety, existing POST/CSRF confirmation and session revocation, all device
authorization boundaries, exact callback-session binding and full provider
callbacks. Keep the existing approved auth visuals; any new linking UI needs
Stitch approval. Signing secrets and callback registration must be handled in a
separate approved rollout; never reuse the broadcast encryption key, re-arm
consumed Google/Facebook staging or restore a stale database during rollback.
