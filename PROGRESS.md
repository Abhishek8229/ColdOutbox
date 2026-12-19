# ColdOutbox progress

- **Owner:** Abhishek Kumar Tiwari ([@Abhishek8229](https://github.com/Abhishek8229))
- **Repository:** <https://github.com/Abhishek8229/ColdOutbox> (default branch `main`)
- **Current stage:** S00 Engineering foundation, in progress

## Roadmap

Stage definitions and evidence requirements live in [ARCHITECTURE.md](ARCHITECTURE.md#build-sequence). This list only tracks status.

| Stage | Deliverable                                                          | Status      |
| ----- | -------------------------------------------------------------------- | ----------- |
| S00   | Reproducible project and CI                                          | In progress |
| S01   | Google-only login, teams, data isolation and provider feasibility    | Not started |
| S02   | Import, field checks and lead tracker                                | Not started |
| S03   | Google and Microsoft mailbox adapters, read-only inbox               | Not started |
| S04   | Domain checks, protection and recipient history                      | Not started |
| S05   | Manual campaigns, approvals and simulation                           | Not started |
| S06   | Worker dispatch, manual replies and manual placement tests           | Not started |
| S07   | Results, variants and optional AI                                    | Not started |
| S08   | Trial, personal keys and one-time top-ups                            | Not started |
| S09   | Portable installation, abuse controls, restore and release rehearsal | Not started |
| S10   | Google Postmaster Tools, last                                        | Not started |

## S00 milestones

- **M0 Repository bootstrap on `main`.** Done. Owner documents, repository configuration, documentation check and gate. Commit `a8ecd65`, CI run [50466592579](https://github.com/Abhishek8229/ColdOutbox/actions/runs/50466592579) passed (docs, gate).
- **M1 Workspace toolchain, shared runtime package and unit tests.** Done. Commits `204047b` and `a16e02c` (gate artifact-layout fix). CI run [50467658625](https://github.com/Abhishek8229/ColdOutbox/actions/runs/50467658625) passed docs, quality, unit (58 tests) and gate.
- **M2 PostgreSQL, migrations, job queue and worker with integration tests.** Pushed for CI. Local: 75 unit tests and 31 integration tests pass on Windows.
- **M3 API, web shell, browser tests and smoke tests.** In progress.
- **M4 Final reviews, gate rehearsal, pull request and merge.** Not started.

## Resuming after an interruption

1. Read [AGENTS.md](AGENTS.md), then this file.
2. Run `git status --short --branch`, `git log --oneline -5` and `git fetch`, then compare the local branch with its remote.
3. Check the CI runs for the latest pushed commit before doing anything else. If a run is pending, wait. If it failed, diagnose it first.
