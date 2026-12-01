# Emberstage portal and relay

## Stitch-first UI
Any new or restyled page, dialog, dropdown, form, or visual change must be designed in Google Stitch first (project 8643902531629831640), shown to the owner, and approved before implementation. Use the emberstage-stitch skill. Record the approved screen id in the commit.

- Commit and push each completed step in this repo, with the narrowest check for the change run first. Commit per logical unit, not one dump at the end. Verify the personal GitHub identity before pushing.
- Live deployment is a separate explicit step from the commit. Never deploy or restart the hosted service as part of a commit.
- `origin` is `Rotimiiam/emberstage`. `obs-bible-plugin` is the upstream OBS plugin and is not the deployment target.
- `server/deploy/personal-aws/` is the reviewed deployment path for the permanent personal-AWS host. Read its `README.md` before any deploy. `server/.env` stays gitignored.
- Do not enable Nango, Paystack, camera rooms or public ingest as a side effect of an unrelated change. Prefer a guest-built bundle and preserve database, secret and service configuration.

## CodeScene
- Use CodeScene throughout portal/relay code work when the relevant capability is available: consult the CodeScene MCP for project Code Health, new-code risks, refactoring priorities, knowledge risk, architecture, contributor knowledge, and configured safeguards. Treat its findings as evidence to investigate, not as a substitute for tests or owner/product decisions.
- Use the CodeScene CLI for local change analysis before committing or opening a PR. Sign in interactively with `cs auth login` and confirm with `cs auth status`; for the intended staged changes run `cs delta --interactive --staged`. Use `cs review`, `cs check`, branch delta analysis, and rule checks when they fit the change. Do not stage or analyze unrelated working-tree changes.
- For PRs, inspect and address the existing CodeScene review/check results when the project integration is configured. Use existing PR refactoring and coverage-review capabilities when applicable; do not assume an integration or gate exists, or add/alter CI workflows, secrets, project settings, or quality gates without explicit scope.
- Use the Public API only when a task calls for automation or analysis-data access. Keep credentials out of source, PRs, command arguments, logs, and documentation. Local CLI login is preferred; headless CLI/API access must use a secret store or CI secret exposed only to the needed process as `CS_ACCESS_TOKEN`. Revoke any token exposed in chat/issues/PRs before replacing it; never reuse or reproduce it.
- Report which CodeScene checks actually ran and their findings. A clean CodeScene result does not prove functional correctness, auth/data safety, native platform parity, or deployment readiness.
- References: [CLI](https://codescene.io/docs/cli/index.html), [MCP](https://codescene.io/docs/developer-tools/mcp/codescene-mcp-server.html), [PR integration](https://codescene.io/docs/guides/pr-integration/integrate-into-ci-cd.html), [PR refactoring agent](https://codescene.io/docs/developer-tools/pr-refactoring-agent.html), [coverage checks](https://codescene.io/docs/guides/code-coverage-gates/check-code-coverage-in-pull-and-merge-requests.html), [Public API](https://codescene.io/docs/integrations/rest-api.html).
