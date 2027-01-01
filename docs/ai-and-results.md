# Results, A/B tests and optional AI (S07)

This guide covers the S07 screens and settings: **Results**, A/B tests in the campaign builder, the campaign writing methods, the campaign step **Writing help and research**, AI drafts in the review panel, reply labels in the inbox, and a lead's outcomes and timeline. Requirement IDs are from [PRD.md](../PRD.md): 1.06, 1.32, 1.43, 1.44, 1.49, 1.55, 2.10, 2.11, 2.12 and the S07 part of KEY.

**Status.** On the hosted service at <https://coldoutbox.abhishekt.dev> company research is on (`live`) and Built-in AI is off (owner decision, 1 January 2027). `AI_DRAFTS` and `COMPANY_RESEARCH` are `off` by default in the code, and the whole manual path works without them. Automated tests use synthetic leads, a local test writer and fixed test pages, so they do not verify live AI or live page reading; live checks are recorded in [PROGRESS.md](../PROGRESS.md).

**Final revamp (after S10).** The standalone **Writing and AI** page was removed. Each campaign now chooses its writing method: **Manual** (written by hand, from a template or from a saved structure), **External AI** (a batch prepared here, answered in another tool and imported back) or **Built-in AI** (the AI drafts described below; the **Writing help and research** step is shown only for this method). Manual and External AI work without any AI setting. The browser no longer has a screen to add or remove writing samples, save or remove the workspace's Wiro key, or turn reply suggestions on; the server endpoints behind them remain unchanged, and what replaces them has not been decided. Passages below that name **Writing and AI** describe S07 as it was built and are marked as superseded.

## Results (1.55, 1.06)

Every number comes from recorded events in the workspace: send intents and their attempts, kept mail, delivery reports, the do-not-contact list, interested handoffs, reply labels set by a person and recorded outcomes. Nothing is estimated, and there are no opens or clicks to count: ColdOutbox never tracks them.

- **People.** Each person counts once per campaign. _Initial email accepted_ is the denominator for the reply and positive rates; a rate with nobody in the denominator shows "No data".
- **Accepted is not delivered.** A provider's acceptance is shown as _Accepted_; _In Sent folder_ means mailbox sync also found it in the Sent folder. Neither proves delivery.
- **Human replies** are inbound messages from the person (or in their conversation) after their first message was handed over. Delivery reports, absences and other automatic replies are counted separately and never as replies.
- **Positive** means interest confirmed by a person: a reply labelled _Interested_, an interested handoff, or a recorded outcome of interest, a referral, a meeting, an interview or an offer.
- **Filters.** Campaign, sending mailbox and a date range. The dates choose a cohort: people whose initial email was handed to the provider in the range. Their follow-ups, replies and outcomes count whenever they happened.
- **Steps.** Initial email, Follow-up 1 and Follow-up 2 each show planned, upcoming, on hold, accepted, in the Sent folder, uncertain, refused and cancelled. The totals are checked against the send records and handover attempts they come from.
- **People behind the numbers** (needs lead access) lists each person with their step states and evidence, and opens their history.
- **Mailboxes and domains** (called **Mailbox activity** before the final revamp) shows, per mailbox and period, what it handed to its provider (campaign steps, manual replies, placement tests), what was refused or uncertain, and the human replies, automatic replies and delivery reports that came back. Counts only, no message text.

Viewers see campaign results; contact lists also need lead access, and the mailbox breakdown needs sending access.

## A/B tests (2.12)

Only older campaigns with one shared template can use A/B testing: campaigns with a writing method (every campaign created now) write one draft per person and cannot. For an older campaign, under **Messages and follow-ups**, _Compare a second version of the messages_ adds variant B. A step of B left empty uses variant A's text; delays are shared, so both variants follow the same schedule.

- Each person is allocated once, by a stable hash of the experiment ID and the person, half to A and half to B. The same inputs give the same variant after a retry, a restart or on another machine, and every step of a person uses that variant, so nobody receives both.
- At launch the allocation is written down (`campaign_variant_assignments`, never changed or deleted), and the database refuses any message whose variant differs from it.
- Variant B's templates have their own warnings and acknowledgments. Changing B's text returns the affected drafts for approval like any other change.
- After launch the test cannot be started, stopped or replaced; B's text can still be edited and goes back for approval.
- **Comparison.** Both variants are counted over the same observation period (3 to 60 days, default 14) after each person's initial email. Only people whose period has ended are compared. With fewer than 30 people per variant or fewer than 10 replies in total, Results says there is not enough data. Otherwise a two-sided two-proportion test at the 5% level decides whether the difference is clear.

## Optional AI writing (1.43, 1.44, 1.49, KEY)

AI help is off unless the operator sets `AI_DRAFTS`, and off for each campaign until someone turns it on under **Writing help and research**. AI never approves, schedules or sends anything.

| `AI_DRAFTS`     | What it does                                                                                                                                                                                                                                     |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `off` (default) | No AI. Write drafts by hand or paste them from another tool.                                                                                                                                                                                     |
| `simulated`     | Developer test double: a local writer with the same inputs and checks, no network call and no cost. Production refuses it.                                                                                                                       |
| `live`          | A workspace owner saves the workspace's own Wiro key (S07: under **Writing and AI**, a screen the final revamp removed); requests go to Wiro (`WIRO_MODEL`, as `owner-slug/model-slug`) with that key only. Needs the sealing keys of mailboxes. |

**What a draft may use.** The campaign's purpose, the person's own brief (_About you and your offer_), the lead fields and Extra Information the campaign allows (by default the essential fields: first name, last name, job title, company, company domain, website and industry), approved research facts of the person's company with their sources, and up to three writing samples for tone. The same field picker and server checks serve External AI: email addresses, phone numbers, personal addresses, sensitive attributes, notes, IDs, verification evidence, history, opt-out state and secrets are never shared, contact details are removed from every shared value, and hiring signals are kept but never shared. External AI batches freeze exactly what they shared when prepared. Nothing else about a person leaves the app: no address, credentials or inbox content. The review panel shows this list before anyone confirms, together with who pays and whether the request leaves the server. A request is bound to a digest of that reviewed input and model. If anything in it changes before the worker hands it over, or a queued request has no digest, nothing is sent, the drafting unit is returned and the request must be confirmed again. A task already submitted is still read to the end when the person or campaign stops being eligible; its result is withheld and its unit returned. Names that were not selected are removed from earlier emails as whole words, including short ones; redaction cannot catch every spelling.

**Checks on the answer.** The prompt marks every value as untrusted data. The answer must be JSON with a subject and a body; it is refused if it contains HTML or images, unfilled placeholders, a link nobody wrote into the campaign, or a claim the inputs do not support (a job opening, a meeting, a referral, funding, congratulations). A refused answer saves nothing.

**Imported External AI answers.** An answer is matched to each person by reference. It is held back as _Check first_ when the person's details changed after the batch was prepared, when the greeting names someone else, or when it adds a link the campaign never mentions. It is imported only if you ask for those too, and each draft still needs approval.

**Changed recipient details.** A batch records a one-way digest of every meaningful detail of each person, whether or not it was shared: email address, names, job title, company and its domain, website, industry, category, size, profile link, location and Extra Information. Fields that are never shared by name (contact details, notes, statuses, identifiers and the like) are left out, so ordinary record keeping raises no warning. The digests stay in ColdOutbox and are never in a prompt, an export or a response.

A draft imported from a batch keeps them. When a detail differs, at import or any time later, the draft shows **Recipient details changed** with the names of the changed fields. It cannot be approved or sent until someone ticks _I reviewed this warning_ for that exact version; an earlier approval stops counting and a queued email is held. Another change asks again. Editing the text does not drop the warning. To have it written again, discard the draft and prepare its batch again. Applying a structure or the built-in AI writes from current details.

A batch prepared before digests were recorded cannot be checked, so each of its answers is held as _Check first_ and its draft needs the same review (**Recipient details not verified**). Drafts imported before this check existed are left as they were.

**Versions and approvals.** A generated draft is saved as one more version of that person's draft, with the campaign's signature added, exactly like a hand edit: every earlier approval of it stops counting, it needs approval in every mode, and earlier versions stay in **Earlier versions** with what each AI version was written from. _Write again with AI_ asks again and creates another version. A person can still edit, reject or return to the template.

**Pasted text.** _Edit for this person_ has _I pasted this text from another tool_; the version is recorded as pasted and reviewed like any edit. No key is needed.

**Who pays (KEY).** Live requests use the workspace's own Wiro key; `simulated` is a developer test double that production refuses. A request names its payer and never falls back to another payer, key, account or provider; a refused key fails the request and marks the key. The hosted trial, purchased drafting units, credit accounting and top-ups (S08) are described in [credits-and-payments.md](credits-and-payments.md); the final revamp removed their purchase screen.

**Uncertain requests.** The request is committed as _running_ before the provider is called. A worker that finds a request already running (a crash or lost answer) marks it _Outcome unknown_ and never calls again. Wiro's task ID is saved as soon as it is known; later jobs only read that task's result, with backoff, and give up as unknown after an hour. _Check the provider again_ reads the result again; it never asks for a new draft.

**Writing samples.** Added by a person under **Writing and AI** (up to 30 per workspace, 6,000 characters each), read and removed there. Removing a sample deletes its text. Samples are never collected from an inbox. _Superseded in the final revamp:_ the screen for adding and removing samples was removed; a campaign's Built-in AI settings still list and use existing samples, and the server endpoints remain.

**Keys.** The key is sealed on the server (AES-256-GCM, bound to the workspace and provider), never returned to a browser and never logged; only its last four characters are shown. Only an owner saves or removes it (since the final revamp, only through the server endpoint; the screen was removed).

## Optional company research (2.10)

Research uses no AI, is chosen per campaign and is off unless the operator sets `COMPANY_RESEARCH`. The hosted service has it on. For **Manual** and **External AI** campaigns it is under **Messages and follow-ups**; for **Built-in AI** campaigns (and older ones with one shared template) it is under **Writing help and research**.

- Only a company of someone already in the campaign's audience, and only one public page a person names. No people, addresses or contact details are looked up, and nothing is discovered.
- `live` reads https on port 443 only. Every resolved address is checked, the connection goes to the checked address, and private, loopback, link-local, shared, documentation, multicast and metadata ranges are refused on every redirect (at most three). At most 512 KiB and 8 seconds, HTML or plain text only. `simulated` is a developer test double that reads fixed pages for reserved example domains; production refuses it.
- The page is read as text and nothing on it runs. Only short sentences found on it are kept, each with the page address and retrieval time. Sentences with email addresses or phone numbers, boilerplate and text written to steer a model are dropped.
- Check a sentence on its page before you use it in an email. Where built-in AI is offered, each sentence also waits for approval: only approved facts can reach a Built-in AI draft, and without them a draft makes no claim about the company. External AI prompts and manual templates do not include researched sentences.

## Reply labels and outcomes (2.11, 1.32)

- In the inbox, each human reply can be labelled _Interested_, _Not interested_, _Referral_ or _Unclear_ by anyone allowed to record outcomes who can read that mailbox. Corrections are kept in the history; the latest label counts.
- Delivery reports and automatic replies are never labelled; the fixed S04 rules handle them, and stop requests and opt-outs work as before.
- **AI suggestions** are off for every workspace until an owner turns them on (S07: under **Writing and AI**; since the final revamp only through the server endpoint, as the screen was removed). A suggestion is shown until a person confirms it; only a person's label counts. With `AI_DRAFTS=live`, reply text is never sent to an external model unless the operator also sets `AI_EXTERNAL_MAILBOX_CONTENT=true` after clearing Google's restricted-data rules, consent and the provider's terms. The local simulation never sends anything anywhere.
- A label never sends a reply, schedules anything or restarts a stopped sequence.
- A lead's panel records **outcomes** (interested, referral, meeting or call, interview, offer, not interested, other), optionally tied to a campaign, and shows its **Activity timeline**: imports, campaigns, draft versions, approvals, every step handed over or held, replies, delivery reports, do-not-contact entries, labels, handoffs and outcomes, in order. No message text is shown, and mail from mailboxes the reader may not open is left out.

## Storage

Migrations 0026 (tables `campaign_variant_assignments`, `writing_samples`, `ai_credentials`, `ai_settings`, `ai_tasks`, `company_research`, `research_facts`, `reply_labels`, `contact_outcomes`; columns `campaign_draft_edits.origin` and `ai_task_id`, `send_intents.experiment_id` and `variant`, all backward compatible) and 0027 (forced row security on every new table, guards keeping a person's variant on every message, a removed sample's text gone, an AI task's payer and target fixed and a finished task final, a research fact's text and source fixed, and an outcome withdrawn once). The runtime role cannot update or delete assignments or labels and cannot delete samples, tasks, research or outcomes. New permissions: `results.view` (everyone), `ai.generate`, `samples.manage`, `research.run` and `outcomes.record` (owners and operators) and `ai.manage` (owners).
