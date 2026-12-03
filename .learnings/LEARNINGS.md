# Learnings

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
