# ColdOutbox

**Cold email made simple. Built for inboxes. No cost to start. Low cost to run.**

ColdOutbox is a planned open-source, self-hostable cold email management platform. A person brings their own contacts, connects their own mailboxes, prepares a campaign, approves exactly what will be sent and handles replies in one place. The whole job works without AI.

## Status

**Documentation only.** No application code exists yet. Stage S00 (engineering foundation) is in progress. Nothing described here is available to use.

- [PRD.md](PRD.md) is the product contract.
- [ARCHITECTURE.md](ARCHITECTURE.md) is the engineering proposal and build sequence.
- [AGENTS.md](AGENTS.md) holds the rules for coding agents.
- [PROGRESS.md](PROGRESS.md) records what has been built and verified.

## Checks

The repository currently runs one real check: Markdown structure, relative links and anchors, and the PRD scope register (72 confirmed, 6 postponed and 32 rejected feature IDs).

```powershell
pnpm install --frozen-lockfile
pnpm docs:check
```

## License

No license has been published yet. Apache-2.0 is proposed and awaits the owner's decision. Until a license is added, normal copyright applies and the code is not licensed for reuse.
