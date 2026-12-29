# ColdOutbox — Product requirements

*Cold email made simple. Built for inboxes. No cost to start. Low cost to run.*

**Product decisions of 19 December 2026**

[How it works and build order](ARCHITECTURE.md) · [Instructions for coding agents](AGENTS.md)

ColdOutbox lets someone bring their own contacts, connect mailboxes, prepare a campaign and handle replies in one place. A person can do the entire job without AI. The most important result is knowing **who will receive what, why it is allowed, and when sending will stop**.

This is the product contract for the public service and the self-hosted edition. See [PROGRESS.md](PROGRESS.md) for implementation status, including the distinction between simulated and live mailbox checks. The numbers below come from the approved feature document. Later decisions about public access and AI payments are listed separately so the original 110 decisions remain traceable.

| Original decision | Count | Meaning |
|---|---:|---|
| Confirmed | 72 | 60 core features and 12 additions. Google Postmaster Tools comes last. |
| Postponed | 6 | Do not build until the owner reopens them. |
| Rejected | 32 | Excluded practices and promises the product cannot make. |
| Undecided | 0 | The original feature review is complete. |

**Reading guide.** Start with sections 1–4 for the user experience. Section 5 is the build checklist. Sections 6–8 explain what stays out, how to test success and what must be proven before launch. Section 9 lists the final revamp requirements added after S10.

## 1. Who this serves

- **An individual looking for work** can organize contacts, write in their own voice and see which conversations led to interest, referrals or interviews. Each campaign offers zero, one or two follow-ups, chosen during setup (see [follow-up options](#follow-up-options)).
- **A public user** can sign up with Google, start in a private workspace and use the manual features for free. No invitation or owner approval is required to sign up.
- **A small team** can share a workspace while controlling who may read replies, approve drafts, spend credits or start campaigns.
- **A self-hosting operator** can fork the public repository, use their own accounts and run the core product without the original operator’s server, secrets, credits or permission.

### First workload and boundaries

Design and test for three sending domains, nine Google Workspace mailboxes and 10,000–12,000+ imported records. These are the founder’s limits and test case. Other workspaces have configurable limits. At 12,000 distinct eligible recipients, one initial message and two follow-ups would mean **at most 36,000 planned messages** before exclusions (24,000 with one follow-up, 12,000 with none). This calculation sets test size only.

The founder originally targeted the start of readiness checks around 28 December 2026, first outreach around 11 January 2027 and completion by early April 2027. Mailbox purchase was still pending. Dates never authorize a send. There is no 14-day automatic unlock. The personal Gmail account stays outside outreach, including tests, fallback senders and Reply-To. The owner may use Google identity alone to sign in.

**Provider rules can prevent the original campaign.** A professional address, an import marked VALID, and an AI-written introduction do not establish permission. [AWS](https://aws.amazon.com/aup/) prohibits facilitating unsolicited mass email. [Google’s Workspace rules](https://developers.google.com/workspace/workspace-api-user-data-developer-policy) restrict unsolicited commercial mail and using multiple accounts to bypass controls. [Microsoft](https://learn.microsoft.com/en-us/defender-office-365/outbound-spam-protection-about) also restricts abusive sending. A third-party list must never be scheduled for unsolicited bulk outreach. Import, organize, draft and simulate remain useful when sending is unavailable.

## 2. The experience

A **workspace** is a private area for one user or team. A **mailbox** is an email account they connect. A **campaign** is a group of messages with an audience, review method and schedule. A **bounce** is a delivery failure. A **hold** keeps a message from leaving until someone resolves the reason.

The home screen offers three actions in order. Returning users see replies needing attention, paused work and the next scheduled messages first. Keep the emergency stop one action away wherever sending is possible: a red key in the top bar while messages are waiting, scheduled or being sent, and an entry in the profile menu otherwise (owner decision, frontend refinement after S08).

1. **Connect inboxes.** Sign in with Google. Separately choose Google Workspace or Microsoft under Mailboxes. Explain what the user is allowing, which mailbox was selected and how to disconnect it. Show missing safety checks plainly.
2. **Load leads.** Upload a spreadsheet, confirm columns, preview duplicates and exclusions, then save a list. No contacts are discovered for the user. No message is scheduled by importing a file.
3. **Launch a campaign.** Pick a saved audience and approved sender accounts. Choose timing, follow-ups and supervision. Type the email or request a draft. Preview the actual recipient, subject, body and links. Simulate first. Launch only the eligible, approved set after an explicit confirmation.

The inbox then becomes the daily work area. A reply cancels outstanding follow-ups as soon as it is observed. A human handles the conversation. A referral, interview or offer is a user-entered outcome, never inferred from a site visit.

**Example.** A user imports 100 contacts. Four are repeated rows, six distinct contacts previously opted out, and another ten have no evidence supporting this campaign. With no other problems the preview shows 80 eligible people and at most 160 messages for a one-follow-up campaign, or 240 with two follow-ups. A reply before a follow-up cancels every remaining reminder. The history tells the user why.

### Follow-up options

**Owner decision, 19 December 2026.** This replaces the earlier one-follow-up maximum for the job-search preset.

| Choice | Emails per contact at most | Steps |
|---|---:|---|
| 0 follow-ups | 1 | Initial email only. |
| 1 follow-up | 2 | Initial email, then Follow-up 1. |
| 2 follow-ups | 3 | Initial email, Follow-up 1, then Follow-up 2. |

- The user chooses during campaign setup. The choice belongs to the campaign revision, never to a lead, so the same lead can sit in campaigns with different choices over time without overlapping outreach (1.11).
- Follow-up 1 and Follow-up 2 are separate steps, each with its own draft, approval, schedule and status. Follow-up 2 is never scheduled or sent before Follow-up 1 has been sent and observed in the original conversation. Its text can be approved earlier, after Follow-up 1 is approved; approving a text never starts a step. If Follow-up 1 is cancelled, held or uncertain, Follow-up 2 cannot proceed.
- A reply, bounce, opt-out, stop, out-of-office hold or uncertain send cancels or holds every remaining step for that contact. Changing the choice on an approved campaign changes the plan and returns it for approval.
- Lead records keep imported outreach history for the initial email, Follow-up 1 and Follow-up 2 separately as historical evidence. History never schedules a step.

### Screens and interaction

| Area | What the user sees first |
|---|---|
| Overview | Needs attention, incoming replies, upcoming sends, current pauses and a stop button. |
| Mailboxes and deliverability | Domains grouped above mailboxes, evidence, last check time, problems and next action. |
| Leads | A searchable table with saved filters, count of unique results, list membership and contact/company details. |
| Campaigns | Audience, sequence, schedule, approval mode, test, simulation and launch. Make research opt-in per campaign. |
| Approvals | Exact draft alongside the facts used, changes since review, warnings, approve, edit and reject. |
| Inbox | Conversations by sender, unread state, manual response, interested handoff and stop contact. |
| Results and settings | Campaign outcomes, activity history, team permissions, AI balance, connections, privacy and export. |

Use plain language, readable spacing and restrained motion. On a phone, expose the next action and a compact contact card before secondary details. Support keyboard navigation, visible focus, text alongside color, reduced motion and screen reader announcements for errors and long jobs. Target [WCAG 2.2 AA](https://www.w3.org/TR/WCAG22/). Every main view has loading, empty, incomplete, error and retry states.

## 3. Decisions made after the feature review

These requirements apply alongside the original register. They do not reopen subscription billing or the general cost dashboard.

| Key | Decision | Acceptance example |
|---|---|---|
| PUB | Public signup through **Continue with Google** only. No password accounts, Microsoft login or approval queue. | A new Google user gets an empty private workspace. Signing in grants no Gmail read or send access. |
| OWN | Public code, self-hosting and a free manual path. Users provide their own service accounts. | On a fresh installation without AI or payment credentials, manual drafting, approvals and simulation work. Mail use still requires an authorized provider. |
| TRY | Offer **10 successful hosted AI email drafts** to one eligible account per IP address and once per Google identity. | Two simultaneous first requests cannot create two grants. The 11th draft offers manual writing, a personal provider key or a one-time top-up. Shared-network users retain free manual access. |
| KEY | Wiro is the initial candidate for hosted drafting. Also support a user-supplied AI key and text pasted from another tool. | A personal-key request cannot consume operator funds. A failed key never switches to a different paid account. |
| PAY | One-time packs of ColdOutbox drafting units. No subscription, automatic recharge or charge for sending. | A confirmed payment adds units once, even when the payment provider repeats the notice. A failed payment adds none. |
| BUD | Protect the personal AI balance and shared hosting budget. | When the operator’s separate trial allowance is exhausted, say so before any paid call. Manual use and existing purchased balances remain visible. Never debit an undisclosed source. |

**Where these ship.** PUB starts in S01. OWN spans S00 through S09. KEY starts in S07. TRY, PAY and BUD are S08. Each applies to the public release tests in S09.

**Superseded in part (owner decision, final revamp after S10).** The hosted AI monetization model behind TRY and PAY is being discontinued. The browser's purchasing interface (Credits and purchases, packs, orders, receipts and claiming the trial) and the standalone Writing and AI page were removed on purpose. The S08 trial, ledger, budget and payment backend remains as built, off by default, until a later decision. Billing has not been removed and no provider-independent replacement for hosted AI exists yet. The requirements above stay as the record of what S08 built. The KEY rules about payers still apply to every AI request.

**Counting AI use.** One usable new email draft costs one draft unit. Show the count before starting a batch. An explicit regeneration counts again, an edit does not. A failed or empty result costs the user zero. Reserve a unit while an outcome is uncertain. Show pending status and a support route. Company research and reply labels must not silently consume draft units. Offer them using a supported personal key or a separately approved allowance with clear terms.

The proposed trial is a product target. Enable it only after funding, usage rights and privacy checks. [Wiro’s terms](https://wiro.ai/agreement/terms-of-service) restrict spam and certain promotional uses. Its [service credits](https://wiro.ai/agreement/service-credit-terms/) cannot be sold or transferred. Do not promise a funded trial, take payments or resell provider credits before clearing the model, provider and payment arrangements. The tagline describes the free software and manual tier. Users may still pay for mailboxes, hosting and optional services.

## 4. What approval means

| Mode | What the person approves | What happens after a change |
|---|---|---|
| Individual, the default | One rendered message to one recipient from one sender, including each follow-up. | Editing, regeneration or sender/recipient changes require fresh approval. |
| Batch | The selected, visible versions with an explicit count and a reviewable list. | Unselected or newly added contacts stay out. Changed items return for review. |
| Campaign | A frozen audience, sender set, schedule, templates, allowed facts, writing style, sequence, variants and automation settings. | A changed plan returns for approval. Automatic drafts outside the approved boundaries go to individual review. |
| Per-campaign choice | Each campaign chooses its own mode. | Changing the mode never grants approval retroactively. |

The quality checker uses ordinary rules initially. Example warning — “The subject is all capitals.” Users can tick **I reviewed this warning** and proceed. Missing details are identified. An unresolved required recipient or an unrendered placeholder must be fixed before a message exists for approval. The warning checkbox never changes contact permission, suppression, sender restrictions, privacy rules or the emergency stop.

**Example of a hard stop.** A reviewed email is queued at 9:00. The contact opts out at 9:02. The worker checks at 9:05 and records “Cancelled — opted out.” Even an owner cannot tick a box to send it. No other campaign can pick it up later.

**Three separate decisions** govern an email. The contact must be eligible, the message must be approved, and sending must still be safe at the moment of dispatch. A user can pause a campaign, a mailbox, a domain or the workspace. Stop prevents new handoffs. A message already handed to a provider may still arrive. Resume is explicit and repeats the checks.

## 5. Feature register and acceptance checks

Each row describes a product requirement. The last column identifies its first [build stage](ARCHITECTURE.md#build-sequence). For S04 onward, use the [stage workflow](AGENTS.md#stage-workflow). After the stage is built, local checks cover only the changed behavior. GitHub Actions runs the full suite on the pull request. The owner monitors CI and separately authorizes any merge. Provider checks start with simulations. Live connections need separate authorization and evidence before release.

### Accounts and protection

| ID | Feature | What must be demonstrably true | Stage |
|---|---|---|---|
| 1.01 | Multiple mailboxes | Connect nine independent test mailboxes and show each once. Aliases do not create extra capacity. | S03 |
| 1.02 | Domain management | Group three mailboxes under each test domain and show combined activity. | S03 |
| 1.03 | Domain health checks | Explain SPF, DKIM, DMARC and receiving checks. Separate a published record from a passing message test. | S04 |
| 1.04 | Connection monitoring | Revoked access marks the mailbox disconnected and stops its work. | S03 |
| 1.05 | Daily limits | Concurrent work respects the mailbox, domain, campaign and workspace budgets together. *Final revamp:* workspace-wide limits shared by every kind of message (5.05). | S06 |
| 1.06 | Mailbox activity | Show accepted messages, failures and human replies for the selected sender and period. | S07 |
| 1.07 | Emergency stop | Stop all new outbound work in the workspace, including scheduled sends and test sends. Show any already in progress. | S06 |
| 1.08 | Bounce detection | A matched delivery failure stops that contact’s remaining sequence. | S04 |
| 1.09 | Failure reasons | Separate permanent address failures, temporary delays, sender restrictions and unclear results. | S04 |
| 1.10 | Automatic safety pause | A simulated spike pauses the affected work, shows the evidence and requires review. | S06 |
| 1.11 | Duplicate prevention | Two campaigns cannot both claim the same contact for overlapping outreach. | S06 |
| 1.12 | Company limits | Count staff across mailboxes and campaigns. Unrelated users of a public mail service are separate. | S06 |
| 1.13 | Stop on reply | A reply observed before handoff cancels outstanding automatic follow-ups. | S06 |
| 1.14 | Global opt-out list | A stop request survives deletion, restoration, another import and a sender change across the whole workspace. | S04 |
| 1.15 | Plain-text email | The outgoing message has direct links and no embedded tracking, including in signatures or follow-ups. *Final revamp:* a static, mailbox-level website link is allowed as a narrow exception (5.20); messages stay plain text. | S05 |
| 1.16 | Pre-launch checks | Show who is eligible, held, blocked and awaiting approval with reasons and counts. | S05 |
| 1.17 | Provider warnings | A provider restriction pauses the affected sender or domain and never routes work around the restriction. | S04 |

### Checks and lead tracker

| ID | Feature | What must be demonstrably true | Stage |
|---|---|---|---|
| 1.18 | Email format | Flag missing parts and invalid format with a row-level reason. | S02 |
| 1.19 | Domain existence | Separate an absent domain from a temporary lookup failure. | S02 |
| 1.20 | Mail routing | Distinguish receiving capability, explicit refusal and uncertainty. Never infer an individual mailbox exists. | S02 |
| 1.21 | Disposable addresses | Flag temporary domains with a reason and list version. | S02 |
| 1.22 | Shared addresses | Mark addresses such as careers@ for attention. Do not label them invalid solely for being shared. | S02 |
| 1.23 | Imported verification | Preserve source, original result and independent checks separately. | S02 |
| 1.24 | Verification age | Show the last known verification date or “Unknown.” An import timestamp is not a check date. | S02 |
| 1.25 | Company mismatch | Show both domains for review without silently replacing either. | S02 |
| 1.26 | CSV and Excel import | Preview CSV and XLSX rows, confirm import, see progress and download row errors. | S02 |
| 1.27 | Column matching | Correct suggested mappings and retain unmapped fields when requested. | S02 |
| 1.28 | Advanced filters | Combine title, location, source, company, status and check results. | S02 |
| 1.29 | Custom lists | Save overlapping lists without inflating the count of unique people. | S02 |
| 1.30 | Contact profile | View facts, sources, notes, activity, permission and previous conversations in one place. | S03 |
| 1.31 | Company profile | Review people, prior contact and current company holds before selecting colleagues. | S04 |
| 1.32 | Activity timeline | See import, approval, sending, reply and outcome changes in order. | S07 |
| 1.33 | Bulk actions | Preview affected count before edit, move, archive or export. | S02 |
| 1.34 | Custom statuses | Add stages such as Referred or Interview without overriding a safety state. | S02 |
| 1.35 | Import history | Trace each contact to one or more source files, batches and import dates. | S02 |
| 1.36 | CSV export | Export a selection or list with safe spreadsheet values and correct characters. | S02 |
| 1.37 | Recycle Bin | Restore deleted contacts (separate from Archive) without reviving stopped work or opt-outs. Restoring one contact may then open a review where the person chooses, step by step, which steps the deletion cancelled may go out again (never a sent or uncertain message, never in a paused, stopped or finished campaign). | S04 |

### Campaigns, inbox and operations

| ID | Feature | What must be demonstrably true | Stage |
|---|---|---|---|
| 1.38 | Campaign builder | Save separate audiences and sequences without scheduling a draft. | S05 |
| 1.39 | Sender assignment | Show and enforce the chosen mailbox set. Never use the login account implicitly. *Superseded in part:* the S05 rendezvous assignment was replaced by the stable equal assignment (5.10). | S05 |
| 1.40 | Scheduling | Show a time-zone-aware preview including quiet days, time changes and the next eligible time. | S05 |
| 1.41 | Follow-ups | Each campaign offers zero, one or two follow-ups. Follow-up 2 never precedes Follow-up 1. A reply, failure or stop cancels remaining automation. | S06 |
| 1.42 | Same-thread follow-up | Use the original sender and thread. If the thread cannot be established, hold for review. | S06 |
| 1.43 | AI email writer | Use permitted facts to produce an editable draft. The manual path works with AI disabled. | S07 |
| 1.44 | Writing samples | Add, inspect and remove examples supplied by the user. No automatic inbox training. *Final revamp:* the browser screen for adding and removing samples was removed with Writing and AI; existing samples are still used and the server endpoints remain. | S07 |
| 1.45 | Individual approval | A new campaign defaults to reviewing each exact draft. | S05 |
| 1.46 | Batch approval | Approve only the selected versions and see a count of items left out. | S05 |
| 1.47 | Campaign approval | Confirm the plan before automation. A changed audience or writing policy invalidates it. | S05 |
| 1.48 | Per-campaign controls | Two campaigns in the same workspace can run with different supervision. | S05 |
| 1.49 | Draft editor | Edit, reject or regenerate without losing the previous approval history. | S07 |
| 1.50 | Missing details | Show the missing field and affected draft before launch. | S05 |
| 1.51 | Unified inbox | Combine authorized work conversations. Filter by sender without exposing unrelated personal mail. | S03 |
| 1.52 | Manual replies | A person reviews and explicitly sends their reply from the correct connected account. | S06 |
| 1.53 | Interested handoff | A person marks interest, selects a conversation and confirms exactly what to move to personal Gmail. No bulk forwarding. | S06 |
| 1.54 | Out-of-office detection | Hold reminders on automated absences and exclude them from human replies. | S04 |
| 1.55 | Campaign results | Reconcile unique contacts, submissions, failures, human replies and positive outcomes to events. | S07 |
| 1.56 | Notifications | Show new replies, disconnected accounts, ambiguous sends and urgent safety pauses in the app. | S06 |
| 1.57 | Activity log | Show actor, action, time and reason for changes and automated decisions. | S01 |
| 1.58 | Backup and restore | Restore into an isolated installation with sending disabled. Check suppression and payment history before resuming. | S09 |
| 1.59 | Privacy and security | One workspace cannot read, edit, export or spend from another. Test again as each module lands. | S01 |
| 1.60 | Self-hosting | A fresh operator can install, update, back up and roll back without the original operator’s credentials. | S09 |

### Confirmed additions

| ID | Feature | What must be demonstrably true | Stage |
|---|---|---|---|
| 2.04 | Optional manual inbox test | Send only to authorized test accounts after confirmation. Record the folder a person observed, with provider and date. | S06 |
| 2.05 | HetrixTools Free | Surface blocklist alerts for monitored domains. Show the last check, limited coverage and any missing data. | S04 |
| 2.07 | Mailbox readiness | Explain setup, actual activity, failures and unknowns. Never issue a fabricated reputation score. | S04 |
| 2.08 | Optional gradual sending | Off by default. Increases stay inside all limits and freeze on warnings. No artificial messages. | S06 |
| 2.10 | Optional company research | Ask during setup. Show sources and dates. If unavailable, omit unsupported claims and never find contacts. | S07 |
| 2.11 | AI reply labels | Suggest interest, negative, referral or uncertain. Let a person correct the label. Never trigger a reply. | S07 |
| 2.12 | A/B testing | Allocate people once and compare reply outcomes. A contact cannot receive both variants of a test. | S07 |
| 2.13 | Simulation | Estimate workload, time and conflicts without sending mail, consuming AI units or changing live budgets. | S05 |
| 2.14 | Rule-based quality warnings | Explain the warning, accept an acknowledgment for that version and let the user continue. No AI needed. | S05 |
| 2.18 | Microsoft mailboxes | Connect supported Outlook and Microsoft 365 senders independently of Google login. | S03 |
| 2.20 | Team collaboration | Invite, change role and revoke access. An old session cannot keep the former permissions. | S01 |
| 2.06 | Google Postmaster Tools | Build last. For verified domains, show available complaint and delivery data, dates and gaps. | S10 |

## 6. Guardrails and exclusions

**No email engagement tracking.** No pixels, images used as beacons, link rewriting, recipient tags, analytics query parameters, read receipts or hidden campaign markers. Use direct links and plain text. Normal provider threading and a functional unsubscribe mechanism must never become analytics. Never attribute site visits back to contacts.

**Exception: mailbox-level website attribution** (owner decision, 27 December 2026). Optional and off at two levels. Under Mailboxes an owner may give a sending mailbox one direct HTTPS link to the workspace's own website with exactly one static reference code (`https://portfolio.example/?ref=m1`); codes are unique in the workspace. A campaign separately chooses "Use mailbox-specific website attribution" (Step 4, above the structure cards), only when every chosen mailbox has its own link. Its drafts then use `{{portfolio_link}}`, which ColdOutbox fills with the link of the mailbox actually assigned to each person (the stable equal assignment) before approval, so the approved text contains the exact link. Every structure gets wording for its purpose; follow-ups do not repeat the link automatically. Writers (External AI, Built-in AI) only see the placeholder. Messages stay plain text. Visits are counted in aggregate by Simple Analytics per code; they are an indirect signal and never proof of inbox placement or of a person's engagement. Still prohibited: per-recipient identifiers, email addresses, lead IDs or tokens in links, open tracking, pixels, click redirects, shorteners, hidden content and any other analytics parameter.

**Keep the tracker honest.** The legacy export has 34 columns. Reproduce its shape with generated people and reserved test domains. A fixture with 6,225 rows must yield 6,224 distinct addresses. Its 1,365 remote-friendly contacts belong within the 3,317 GetLeads rows. The other source groups are 708 Instantly and 2,200 other. Preserve 5,839 VALID, 292 good, 88 blank and six Verifying labels as imported evidence. The 2,900 MX_VALID notes do not confirm that individual mailboxes exist or that any company is hiring. Flag 360 domain differences in the matching fixture. Ignore stale hiring signals. A fresh list is still user-supplied and requires review.

### Postponed

| IDs | Decision |
|---|---|
| 2.01, 2.02, 2.03 | Individual mailbox probing, catch-all detection and third-party verification services wait. Domain checks and imported evidence remain available. |
| 2.09, 2.17, 2.19 | AI delivery assistant, general cost dashboard and unrelated integrations wait. A visible draft balance and spending protections are required for AI. |

### Rejected

| IDs | Exclusion and reason |
|---|---|
| 2.15, 2.16 | Open and link tracking violate the privacy decision. |
| 3.01, 3.02, 3.03 | No worldwide bounce database, shared customer bounce list or global mailbox reputation database. Keep each workspace’s data private. |
| 3.04, 3.05 | No Primary-tab guarantee or inspection of a recipient’s private inbox. |
| 3.06, 3.07, 3.08, 3.09 | No perfect verification, exact internal Google score, guaranteed spam-trap detection or guaranteed suspension prevention. |
| 3.10, 3.11, 3.12 | No large test network, predictive delivery AI or promise of unlimited enterprise verification for free. |
| 4.01, 4.02, 4.03, 4.04, 4.18 | No automatic warm-up through artificial engagement or third-party networks, invented conversations, simulated replies, spam-folder manipulation or artificial engagement. Scheduled delivery tests to consenting recipients (5.25) are permitted (owner decision, 29 December 2026). |
| 4.05, 4.06, 4.14 | No private prediction model, AI auto-replies or automatic forwarding. Remember actual failures and honor opt-outs. |
| 4.07, 4.08, 4.09 | No lead finder, scraping or built-in prospect database. Optional company research must stay within that boundary. |
| 4.10, 4.11, 4.12, 4.13 | No mailbox purchasing, domain purchasing, pre-warmed accounts or switching accounts to bypass a restriction. |
| 4.15, 4.16, 4.17 | No recurring subscriptions, marketing suite for the operator or agency management. One-time AI usage purchases and normal team roles remain in scope. *Superseded in part:* the one-time purchase interface was removed in the final revamp (see TRY and PAY above). |

## 7. How to judge success

These are release criteria. Use them for the release rehearsal. During ordinary stage work, select only the examples directly affected by the change.

| Measure | Definition and release test |
|---|---|
| Safe operation | Zero cross-workspace reads, unintended paid calls, duplicate submissions from retries or handoffs after a known stop in automated tests. Check queued and interrupted work. |
| Useful without AI | A fresh user can go from synthetic import to approval, simulated send, human response and recorded outcome with no AI key or card. |
| Honest results | Report attempted, provider-accepted, uncertain and failed separately. For a closed cohort, human reply rate is distinct contacts with a matched human reply divided by distinct contacts with an accepted initial message. Positive rate uses the same denominator and human-confirmed interest. Show counts, window and “No data” for a zero denominator. |
| Operational confidence | A user can find the reason for a hold, correct it, rerun checks and choose whether to resume. A provider acceptance is never labeled “Inbox.” |
| Scale | A 12,000-contact synthetic rehearsal finishes without a duplicate, lost decision or real email. A second workspace stays usable. Record elapsed time, peak memory and the limits used. |

## 8. Release decisions still requiring evidence

A confirmed feature is a commitment to build and test. It does not authorize spending, deployment, provider access or sending. Before public release, the owner must clear provider eligibility, applicable recipient and privacy obligations, the AI data path, trial funding, payment terms, infrastructure capacity and the open-source license. Unavailable capabilities must explain why and leave independent workflows usable. Record the result of each check with the release.

For real campaigns, determine the sender, recipient location, purpose, source and permission before enabling a route. Do not assume that a job inquiry is always commercial or always exempt. Cross-border review starts with applicable official guidance, including [India’s commencement timeline](https://www.meity.gov.in/documents/act-and-policies/enforcement-timeline-for-the-dpdp-act-2025-gDOxUjMtQWa?pageTitle=Enforcement-Timeline-for-the-DPDP-Act-2025.pdf) and the [US FTC guide for commercial email](https://www.ftc.gov/business-guidance/resources/can-spam-act-compliance-guide-business). These are starting points, not clearance for the whole list.

## 9. Final revamp requirements (after S10)

Owner decisions after S10, built locally on the final revamp branch (see [PROGRESS.md](PROGRESS.md#final-revamp-after-s10) for status and evidence). They are kept outside the section 5 register so the original 110 decisions (72 confirmed) stay traceable, like the later decisions in section 3. They do not renumber or remove any original decision. Built-in AI keeps the S07 and S08 provider paths: no provider-independent replacement for hosted AI exists yet.

| ID | Feature | What must be demonstrably true | Stage |
|---|---|---|---|
| 5.01 | Compose and manual scheduling | One email to one person without a campaign: a private draft, the exact preview, then Send now or Schedule send. It goes through the same worker checks as a campaign step (limits, stops, do-not-contact, mailbox holds). It can be edited, rescheduled or cancelled before submission. A lost or interrupted submission is held as uncertain and never resent. | Revamp |
| 5.02 | Manual recipient history | Compose shows earlier emails, replies, scheduled emails and campaign membership for the address. It warns without blocking, and a warning never overrides do-not-contact. | Revamp |
| 5.03 | Manual reply handling | A reply to a Compose email is kept through that email's own thread, Message-ID and reply headers, never because an address matches. It notifies once, with sender, mailbox and subject, only people who may read the mailbox. Automatic replies and delivery reports never notify. | Revamp |
| 5.04 | Manually Saved Leads | Each accepted Compose recipient appears once, linked to an existing lead when there is one. Nobody is added to Leads unless a person chooses to. | Revamp |
| 5.05 | Global sending limits | Daily limits per workspace, domain and mailbox are shared by every campaign step, manual email, reply and test, and are checked under the reservation lock. Where a global limit is stricter, it applies; the campaign's own saved limits do not change. | Revamp |
| 5.06 | Sending Activity | Show today, earlier days and what is planned, in the workspace's reporting time zone, with the rolling 24-hour capacity the worker enforces. No opens, clicks or recipient tracking. | Revamp |
| 5.07 | Simple and Advanced scheduling | One chosen mailbox shows the Simple schedule; several show the Advanced schedule with limits by level and capacity per domain. Switching keeps every value and unsaved change. | Revamp |
| 5.08 | Sending patterns | New campaigns use randomized intervals; fixed and custom intervals are available. Campaigns saved before patterns keep their original fixed pace, so their schedules and approvals do not change. The worker enforces each pattern's minimum gap. | Revamp |
| 5.09 | Scheduling recovery | After downtime, a mailbox's overdue messages are re-planned once, in bounded chunks, instead of being sent together. Uncertain messages are never touched, and a claim token keeps concurrent workers from acting on a stale decision. | Revamp |
| 5.10 | Stable equal mailbox distribution | People are shared equally between a campaign's chosen mailboxes (counts differ by at most one; 71 over two mailboxes gives 36 and 35), deterministically and independent of list order. A person with a campaign message keeps that mailbox, so launched campaigns keep their assignments and follow-ups their mailbox. A changed sender returns that person's drafts for approval. | Revamp |
| 5.11 | Recipient distribution visibility | Senders, Messages and follow-ups (every tab) and Schedule and limits (both modes, with each mailbox's daily limit) show recipients per mailbox from the server's actual assignment for the current, possibly unsaved, choice. Never a client-side estimate. | Revamp |
| 5.12 | Campaign writing methods | Each campaign chooses Manual, External AI or Built-in AI, at creation and changeable later. Every method produces one draft per person and step, approved under the usual rules; a person without a draft is incomplete and never gets a shared template. Manual works with AI off. Campaigns made before methods existed keep their shared template. | Revamp |
| 5.13 | External AI batches | A prepared prompt names people by opaque references and never includes addresses; only the fields chosen for the campaign are shared, and the server refuses contact details, notes, identifiers, history, opt-out state and hiring signals. The answer is imported by reference: unknown and duplicate references are refused, and a repeated import writes nothing new. ColdOutbox makes no AI request and uses no credits. | Revamp |
| 5.14 | Frozen batches | A batch keeps a snapshot of exactly what it shared. A value blocked by the privacy rules later is not shared again. Batches made before snapshots keep working without one. | Revamp |
| 5.22 | Recipient change detection | A draft from an External AI batch is checked against every meaningful recipient detail, shared or not, at import and afterwards. A difference names the fields, never their values, ends earlier approval and holds queued sends until a person reviews that exact version, or discards and rewrites it. Answers from batches without recorded details need the same review. Only one-way digests are kept, inside ColdOutbox (owner decision, 29 December 2026). | Revamp |
| 5.23 | SPF lookup evaluation | Domain health follows includes and redirects and applies the RFC 7208 limits (10 lookup terms, 2 void lookups, 10 MX names). It reports confirmed, potential or inconclusive, never calls an incomplete check healthy, bounds its own DNS queries and adds no sending restriction. | Revamp |
| 5.24 | Per-mailbox warm-up ramp | Each mailbox has its own allowance from a starting to a target volume over a chosen number of sending days, reaching the target on the last day and not before. It only lowers the mailbox limit, covers every kind of message from that mailbox, holds after a delivery failure or sending hold until a person resumes, and can be paused, resumed or stopped. The allowance is never a quota (owner decision, 29 December 2026). | Revamp |
| 5.25 | Scheduled delivery tests | Recipients are registered with recorded consent and may use personal addresses, never a lead's. Nothing is sent until an owner activates the exact saved schedule and message; saving a change turns it off. Each recipient gets at most one test per chosen gap, missed days are not caught up, pause and stop cancel queued tests, and every worker check and limit applies. 2.04's manual test is unchanged (owner decision, 29 December 2026). | Revamp |
| 5.26 | Warm-up Inbox | Replies in a test's own thread, by provider thread and Message-ID only, appear in the Warm-up Inbox and not in the main inbox, notifications, campaign or lead figures. Unrelated messages from the same address are treated normally, and opt-out, bounce and hold protections still apply. Nothing replies automatically. | Revamp |
| 5.27 | Sending plan calculator | Without a campaign, estimate capacity, mailboxes, domains, completion, test recipients and a day-by-day preview under the configured limits, with outreach and test volume apart. No guaranteed safe volume or placement. | Revamp |
| 5.15 | Extra Information | Unmatched import columns are kept by default as Extra Information; an earlier remembered "Leave out" asks for a decision. A lead panel section edits them. | Revamp |
| 5.16 | Safe reimports | A reimport enriches existing leads without duplicating them or overwriting hand edits. An export re-imports unchanged. A deleted address is never duplicated. | Revamp |
| 5.17 | Lead deletion effects | Extends 1.37. Deleting a lead cancels its unsent campaign steps and holds confirmed manual emails; restoring it restarts nothing unless a person reviews and chooses steps, as 1.37 describes. Opt-outs and sent history stay. | Revamp |
| 5.18 | Campaign deletion | Deleting needs a typed confirmation and cancels pending steps. Leads, sent history and do-not-contact entries stay. | Revamp |
| 5.19 | Removed screens | The standalone Writing and AI page and the purchasing interface are not offered (see the superseded note in section 3): their addresses redirect to Campaigns, the credit balance stays in the top bar while hosted drafting is offered or the workspace holds units, and the server endpoints remain, off by default. | Revamp |
| 5.20 | Mailbox website attribution | Off for every mailbox. An owner may give a mailbox one direct HTTPS link to the workspace's own website with exactly one static `ref` code, checked in the browser and on the server: no credentials, port, redirect, shortener, per-person value or other parameter, and a code unique in the workspace. It can be edited or disabled without disconnecting the mailbox. Saving it never turns attribution on for a campaign. | Revamp |
| 5.21 | Campaign attribution and dynamic structures | Off for every campaign; offered above the structure cards when a chosen mailbox has a link, and turned on only when every chosen mailbox has one. Then every structure shows `{{portfolio_link}}` in wording that fits it (initial email only), turning it off restores the structure without losing edits, and the library is never changed. Each person's placeholder is filled with the link of the mailbox assigned to them before approval, the distribution tables show each link, and the worker holds a message whose link is missing, repeated or another mailbox's. External and Built-in AI see only the placeholder. | Revamp |
