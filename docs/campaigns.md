# Manual campaigns, approvals and simulation (S05)

This guide covers the S05 screens: **Campaigns** (the step-by-step builder) and **Approvals**. Requirement IDs are from [PRD.md](../PRD.md): 1.15, 1.16, 1.38, 1.39, 1.40, 1.45, 1.46, 1.47, 1.48, 1.50, 2.13 and 2.14.

**Status.** Everything here works without AI, payment or operator credentials and was checked with synthetic leads and simulated mailboxes. Preparing, approving and simulating never schedules, reserves or sends anything. Launching and sending arrived in S06 and are described in [docs/sending.md](sending.md); every check and approval runs again at dispatch.

## The builder (1.38, 1.39, 1.40)

A campaign is a draft worked through in six steps. Each step shows what is still missing. A draft can be saved half-done and reopened later. Every save writes an immutable revision (`campaign_revisions`), and the revision number is checked on save, so two people cannot overwrite each other's changes silently.

1. **Name and purpose.** The purpose is shown to reviewers and is part of the approved plan. Supervision is chosen here (see below).
2. **Audience.** Choose saved lists, search and add individual leads, or add every lead matching a search. People on several lists count once and archived leads are left out. One enrollment per campaign and lead (primary key). **New list members never join on their own:** the screen says how many joined the lists since the last update, and only **Add new list members** brings them in. The audience shows possible duplicates (same LinkedIn profile, or the same name at the same company), people in another campaign draft, existing conversations, earlier outreach and do-not-contact entries. Up to 25,000 people per campaign.
3. **Senders.** Only connected mailboxes of the workspace, grouped by domain, with their state. **Nothing is selected by default and the sign-in account is never used implicitly**; a mailbox that is also a member's sign-in address is labelled. Personal Gmail is refused. People are shared equally between the chosen mailboxes (71 over two: 36 and 35; the counts never differ by more than one), by a fixed, deterministic assignment that keeps a person with their mailbox when the audience or the selection changes unless balance requires a move, so only a few people move and the rest keep their reviewed drafts. Once a person has a campaign message, their mailbox never changes, and every follow-up comes from it. Campaigns launched before equal assignment keep the mailboxes they launched with. The Senders, Messages and Schedule and limits steps show how many people each mailbox gets. A held mailbox keeps its people on hold; work is never moved to another mailbox to get around a restriction.
4. **Messages and follow-ups.** Zero, one or two follow-ups (owner decision, 19 December 2026), each with its own text and delay in days after the previous step. A follow-up without its own subject replies under the initial subject ("Re: …"). One signature is added to every step. Placeholders such as `{{first_name}}`, with an optional fallback `{{first_name|there}}`, and custom import fields as `{{custom.Field name}}`. Merge tags pasted from other tools (`*|FNAME|*`, `[First Name]`, `%FIRSTNAME%`) are flagged so nothing goes out unrendered. Text stays plain: nothing is added, no link is rewritten. With optional mailbox-specific website attribution turned on for the campaign, `{{portfolio_link}}` is filled with the sending mailbox’s own link before approval ([website attribution](website-attribution.md)).
5. **Schedule and limits.** An IANA time zone, start date, optional end date, sending days, a daily window, and quiet days or excluded periods. The step shows the next eligible time and the clock changes of the coming year. A wall time skipped in spring moves to the first valid minute; a repeated hour in autumn uses its first occurrence. Limits per mailbox, per sending domain, per campaign and per company per day, each below a fixed ceiling; the workspace has a fixed ceiling of 2,000 a day and each person gets at most one message a day. **ColdOutbox never raises a limit to meet a date.**
6. **Checks and approval.** Pre-launch checks, permission evidence, sending readiness, the list of people and the simulation.

## Exact drafts (1.15, 1.50)

The review panel shows the exact message for one person and one step: sender, recipient, subject, plain-text body with the signature, and every direct link as written. It lists the facts available for personalization (imported fields only; nothing is researched or generated) and any missing field. A draft with a missing value, an unknown or broken placeholder, or a blocking rule is not approvable. A person can edit one person's draft by hand (placeholders still work) or return it to the template; edits are kept as append-only versions (`campaign_draft_edits`).

## Quality rules (2.14, 1.15)

Deterministic rules, no model.

- **Not allowed (cannot be acknowledged):** analytics or tracking parameters in links (`utm_*`, `gclid`, `fbclid`, `mc_eid` and similar), link shorteners, image tags that can act as pixels, and invisible characters that can act as hidden markers.
- **Warnings (can be acknowledged):** a subject in capitals, many words in capitals, exclamation marks, repeated punctuation, more than three links, promotional wording, a long subject or message, HTML markup, unusual spacing, no way to opt out mentioned, and a first-message subject that starts like a reply or forward ("Re:", "Fwd:").

**I reviewed this warning** is recorded for that exact version: a step's template (fingerprint of subject, body, signature and delay) or one hand-edited draft. Changing the text asks again. An acknowledgment never changes eligibility, permission, suppression, sender limits or any other safety rule.

## Approval (1.45, 1.46, 1.47, 1.48)

Each campaign chooses its own mode; two campaigns in one workspace can differ.

| Mode                    | What is approved                                                                                          | What returns it for approval                                                                                                                                                                                                                                                                                      |
| ----------------------- | --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Individual, the default | One exact draft: step, delay, sender, recipient, subject and body (SHA-256 fingerprint).                  | Any change to those, including a change that is undone later.                                                                                                                                                                                                                                                     |
| Batch                   | Exactly the selected versions, with the selected, left-out and remaining counts shown before confirming.  | Same as individual. One changed draft in the selection refuses the whole request.                                                                                                                                                                                                                                 |
| Campaign                | The frozen plan: audience, senders, purpose, messages, follow-ups, schedule and limits (one fingerprint). | Any change to the plan, including adding a person. Each approval records the exact version of every message: a later change that alters one person's message (their details, a mailbox's website link) returns only that message for review. Hand-edited drafts are outside the plan and need their own approval. |

Rules that apply in every mode:

- Every change records a value of the campaign's change counter, and every decision records the value it was made at. A decision counts only when nothing it covers changed after it. The counter only moves forward (database guard).
- Switching the mode starts approvals again. Earlier decisions stay in the history but no longer count.
- Requests carry the fingerprint and revision the person saw. A stale request is refused with 409 and nothing is recorded.
- Follow-up 1 is approved after the initial email and Follow-up 2 after Follow-up 1. Approving a follow-up approves its text only: it can start only after the previous step was sent and observed (S06), and a reply, bounce, opt-out or stop cancels it.
- A blocked person cannot be approved. Approval never overrides a do-not-contact entry, a hold or any other safety rule.
- Owners, operators and reviewers approve (`campaigns.approve`); owners and operators edit (`campaigns.edit`). Decisions are append-only (`campaign_decisions`) and keep a copy of exactly what was reviewed.

## Pre-launch checks (1.16)

Eligibility, approval and sending readiness are shown separately, with counts and the reason for each person.

- **Blocked:** do-not-contact (opt-out, imported refusal, permanent delivery failure or by hand), archived, refused or bounced in the imported history, a domain that cannot receive mail, a temporary inbox.
- **On hold:** a hold on the person or their company, the assigned mailbox or its domain on hold or not connected, no sending mailbox, earlier outreach in the imported history, an existing conversation, another campaign draft with the same person, a possible duplicate, **no permission evidence** or expired evidence.
- **Warnings:** shared mailbox, an earlier delivery report, domain not checked, public mail service.

**Permission evidence.** An imported, checked or "VALID" address is never permission. A person records the basis (they asked to be contacted, an existing relationship, a referral, or an assessment that the message is expected and lawful) and where the evidence is kept. It is stored per address hash (`contact_permissions`), applies across the workspace, is due for review after a year and can be withdrawn with a reason. Nothing is preselected: the basis is chosen each time. Recording it for everyone missing it at once shows where those people came from (each source, how many, and since when), requires confirming the same basis applies to each person, and applies only to the people shown: if that set changes before the confirmation, nothing is recorded. Someone whose evidence was withdrawn is never included; recording it again for them is a separate, explicit decision from their drafts. Owners and operators record evidence (`permissions.record`).

**Sending readiness.** Simulated readiness counts eligible people whose every planned draft is approved. Real readiness (S06) counts those of them whose mailbox is connected with send permission, and is zero while OUTBOUND_SENDING is off; the reasons say what is missing.

## Simulation (2.13)

**Run simulation** forecasts the worst case: every eligible person with complete drafts (or only fully approved people) gets every planned step and nobody replies. It shows the unique audience, eligible, held, blocked and pending people, initial and follow-up counts, the most possible messages, daily workload, workload per mailbox and domain, the next eligible time, first and last sending day, the estimated completion, clock changes, the limits that set the pace, and the people and messages that do not fit before the end date.

The simulation runs in a database transaction switched to read-only before it reads the campaign, so it cannot create a job, a reservation, a counter or any record. It consumes no AI units. The response states `simulated: true` and zero effects, and the screen says the real readiness separately. The forecast for the target workload (12,000 people, nine mailboxes on three domains, two follow-ups, 36,000 messages) runs in well under a second.

## Planning without a mailbox

A campaign can be prepared, approved and simulated before any mailbox is connected, including on an installation with `MAILBOX_PROVIDERS=off`. Planning mode applies only while the campaign was never launched, chooses no sender and its workspace has no connected mailbox.

- Choosing senders is not required to finish setup or approve. Sender placeholders show as `[Your name]`, `[Your first name]` and `[your email address]`; a fallback such as `{{sender_name|Asha}}` is used instead. `{{portfolio_link}}` still needs a mailbox.
- Every person-level check still applies: do-not-contact, permission evidence, holds, duplicates and address problems.
- The simulation uses assumed capacity: 1 to 10 mailboxes on one assumed domain, at 1 to 200 emails a day each. The campaign's own limits still apply, so an assumption can lower the daily number but not raise it. The screen marks the figures as hypothetical. The browser remembers them; the server does not store them.
- Nothing can be sent. Launch still needs sending switched on, a connected mailbox with send permission and a confirmation.
- After a mailbox is connected, choose it under Senders. Each message then has a different sender address and fingerprint, so drafts need approval again. Drafts and the campaign's settings are kept. Nothing launches by itself.

## Trying it locally

With the local stack running (`pnpm dev`) and the mailbox simulator (`pnpm mail:simulator`, see [docs/mailboxes.md](mailboxes.md#trying-it-locally-with-the-provider-double)):

1. Connect a few of the simulator's nine mailboxes under **Mailboxes** and import the synthetic leads the simulator prints, or any file with reserved example domains.
2. Put some of them on a list under **Leads**.
3. Under **Campaigns**, create a draft, choose the list, choose two or three mailboxes, write the messages with `{{first_name}}`, choose two follow-ups and a start date.
4. On **Checks and approval**, record permission evidence, open a person's drafts, acknowledge any warnings and approve. Edit the template and watch the approval stop counting.
5. Switch to batch or campaign approval under **Name and purpose** and try **Approvals**.
6. Run the simulation. The mailboxes are labelled simulated and nothing is sent.
