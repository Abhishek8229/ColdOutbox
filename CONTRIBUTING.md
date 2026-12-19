# Contributing to ColdOutbox

Thank you for your interest. ColdOutbox is in early development, so the most useful contributions right now are careful reviews, bug reports and small, well-tested changes inside the current stage.

## Before you start

1. Read [PRD.md](PRD.md) for what the product must and must not do, and [ARCHITECTURE.md](ARCHITECTURE.md) for the design and build order.
2. Check [PROGRESS.md](PROGRESS.md) for the current stage. Changes for a later stage wait until that stage starts.
3. Open an issue before large changes so the scope can be agreed.

Some features are permanently out of scope: open or click tracking, tracking pixels, automatic warm-up, fake engagement, scraping, lead discovery, sender rotation to avoid restrictions, automatic replies and automatic forwarding. Pull requests adding them will be closed.

## Set up

Follow the steps in [README.md](README.md#local-development).

## Making a change

- Keep changes small and focused. Follow the existing structure and style.
- Use synthetic data only. Use reserved example domains such as `example.com`. Never commit real addresses, lead files, tokens, keys or screenshots containing personal data.
- Validate input at boundaries, use parameterized queries and keep secrets in environment variables.
- Never edit a migration that has been applied. Add a new migration with `pnpm --filter @coldoutbox/db migrations:generate`, then review the generated SQL.
- Add or update tests for every behavior change, and a regression test for every bug fix.
- Update documentation when behavior or setup changes.

Before opening a pull request, run:

```powershell
pnpm verify
```

It must pass with real test counts. Do not weaken, skip or remove tests to make a change pass.

## Pull requests

- Target `main` from a short-lived branch. CI runs on pull requests to `main` and on `main` itself, so open the pull request (a draft is fine) to get checks for your branch.
- Describe what changed, why, which requirement IDs or stage it affects and how you tested it.
- CI must pass every job: docs, quality, unit, integration, browser, build-smoke and the final gate. The gate fails if any job fails, is skipped or produces an empty test report.
- A maintainer reviews every change before merge.

## Commit messages

Use a short imperative summary, for example `fix(worker): retry interrupted jobs after shutdown timeout`, followed by a body that explains why.

## Licensing

No license has been published yet. Contributions will be accepted under the license the owner publishes. Do not submit code you cannot license on those terms.
