# Learnings

## [LRN-20261204-LDR] best_practice

**Logged**: 2026-12-04
**Priority**: medium
**Status**: resolved
**Area**: frontend

### Summary
Repeated portal initialization must not replay page-lifetime startup presentation.

### Details
Account switch/revoke, sign-in and confirmation actions can call init() again. Its session-check flags previously reopened the transparent full-page loader, whose CSS hides the portal and reveals the animated backdrop. A page-lifetime startupComplete guard now keeps subsequent checks inline. The hidden-overlay completion path also synchronizes and clears inline loading state.

### Suggested Action
When changing initialization, exercise it after first reveal as well as on first load, including pending/failed requests and reduced motion. Keep the approved startup and sign-in artwork unchanged.

### Metadata
- Source: user_feedback
- Related Files: server/public/app.js, server/tests/frontend-social-auth.test.js
- Pattern-Key: frontend.page_lifetime_startup
- Recurrence-Count: 1
- First-Seen: 2026-12-04
- Last-Seen: 2026-12-04

### Resolution
- Evidence: 29 focused checks pass; all three new regressions fail against prior source. Local Personal Chrome kept app-container visible and portal-loading hidden during a pending repeated init in both themes, then cleared the loader on failure.
- Scope: source fix only; no production deployment or new design. No skill/instruction promotion.

### Context Maintenance
- Decay-Type: reality
- Decay-Rate: medium; initialization and loader ownership may change.
- Authority: source, regression tests and local browser; Owner: portal maintainer.
- Revalidation: rerun focused loader regressions after initialization or auth-flow changes; do not infer live acceptance from local tests.
- Validation: verified; Last-Validated: 2026-12-04; Evidence: frontend-social-auth.test.js and portal-design.test.js.
- Disposition: retain; Application: applied.

## [LRN-20261203-PV1] best_practice

**Logged**: 2026-12-03
**Priority**: medium
**Status**: resolved
**Area**: infra

### Summary
Post-deploy evidence scripts need inspected contracts, not guessed names or raw cross-operation API equality.

### Details
The preview controller successfully finalized, but supplemental read-only evidence checks failed three times: EC2's create-rule response omitted `Tags` while describe returned `Tags: []`; the actual auth table is `auth_sessions`, not `auth_session`; and the imported release helper has no `DB` attribute. None was a deployment failure. Canonicalizing only the proven empty-tags variation and using source-confirmed names/path completed the checks. All existing SG rules and every database row were preserved.

### Suggested Action
Check imported symbols and schema names before assembling an evidence script. Compare security-relevant API fields exactly; normalize only demonstrated representation differences. Distinguish a failed read-only assertion from a failed transaction before considering replay or rollback.

### Metadata
- Source: error
- Related Files: server/deploy/personal-aws/release-preview.py, server/src/auth-schema.js
- Pattern-Key: verify.postdeploy_contracts
- Recurrence-Count: 1
- First-Seen: 2026-12-03
- Last-Seen: 2026-12-03

### Resolution
- Resolved: 2026-12-03
- Evidence: finalized preview transaction; public-ingress-proof.json and parent-final-proof.json retained on the host.
- No instructions or skills promoted; one task only.

### Context Maintenance
- Decay-Type: dependency
- Decay-Rate: medium; schema and API representations can change.
- Authority: inspected source and target API responses; Owner: platform engineer.
- Revalidation: inspect current schema/helper/API contracts before reuse; absent evidence means no assumed name or normalization.
- Validation: verified; Last-Validated: 2026-12-03; Evidence: 35-table row equality and unchanged prior SG rules.
- Disposition: retain; Application: applied.
