# Contributing to ColdOutbox

ColdOutbox is in public production at <https://coldoutbox.abhishekt.dev>. We welcome bug reports and focused contributions. See the [stage workflow](AGENTS.md#stage-workflow) for owner-directed work by coding agents.

## Before you start

1. Read [PRD.md](PRD.md) for what the product must and must not do, and [ARCHITECTURE.md](ARCHITECTURE.md) for the design and build order.
2. Check [PROGRESS.md](PROGRESS.md) for the current stage. Changes for a later stage wait until that stage starts.
3. For a large external contribution, agree on scope in an issue first. An owner-assigned stage already has an agreed scope.

Some features are permanently out of scope: open or click tracking, tracking pixels, automatic warm-up, fake engagement, scraping, lead discovery, sender rotation to avoid restrictions, automatic replies and automatic forwarding. Pull requests adding them will be closed.

## Set up

Follow the steps in [README.md](README.md#local-development).

## Making a change

- Keep changes small and focused. Follow the existing structure and style.
- Use synthetic data only. Use reserved example domains such as `example.com`. Never commit real addresses, lead files, tokens, keys or screenshots containing personal data.
- Validate input at boundaries, use parameterized queries and keep secrets in environment variables.
- Never edit a migration that has been applied. Add a new migration with `pnpm --filter @coldoutbox/db migrations:generate`, and check that the generated SQL preserves existing data.
- Update the affected documentation when behavior or setup changes.

## Local checks

Finish implementing the change first. Then run the smallest useful check for the behavior you changed. Reuse existing coverage or add a focused case for a new risk. For example, a change to the way opt-outs are imported should check that reimport cannot remove an existing block. Use synthetic records.

GitHub Actions runs the full suite. Local `pnpm verify`, a full audit and a separate code review are outside the routine stage workflow. Keep existing tests and thresholds intact. Describe any checks you could not run.

## Pull requests

- For S04 onward, keep the work on one short-lived branch. You can make several local commits. Push once when the stage is implemented and the focused checks are done. Open one pull request against `main` to start CI.
- Include the scope, local results and known limits in the PR. The coding agent reports the commit and PR link and stops immediately. The owner monitors CI and requests any correction or merge separately.
- If the owner requests a fix, address just that failure and check the correction. Push once to the same PR and hand it back to the owner.
- Merge requires the owner's authorization and successful checks for the current revision. Keep all seven jobs in place — `docs`, `quality`, `unit`, `integration`, `browser`, `build-smoke` and `gate` (job IDs; branch protection requires the check named `gate`). Commit and branch conventions are in [AGENTS.md](AGENTS.md#git-conventions). The gate rejects skipped or failed jobs and empty required reports. Keep branch protection in force.

## Commit messages

Use a short imperative summary, for example `fix(worker): retry interrupted jobs after shutdown timeout`, followed by a body that explains why.

## Licensing

ColdOutbox is released under the [MIT License](LICENSE). By contributing you agree that your contribution is licensed on the same terms. Do not submit code you cannot license that way, and keep the notices of any third-party material you include.
