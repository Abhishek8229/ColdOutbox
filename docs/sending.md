# Sending, replies and placement tests (S06)

This guide covers what S06 added: launching a campaign, how the worker sends, the emergency stop, limits, automatic safety pauses, follow-ups, manual replies, the interested handoff, notifications, one-click opt-out and manual placement tests. Requirement IDs are from [PRD.md](../PRD.md): 1.05, 1.07, 1.10, 1.11, 1.12, 1.13, 1.41, 1.42, 1.52, 1.53, 1.56, 2.04 and 2.08.

**Status.** The hosted service at <https://coldoutbox.abhishekt.dev> sends real email (owner decision, 1 January 2027), and only after a person launches a campaign or sends a message. Automated tests use synthetic leads and a local mailbox double, so they do not verify a live provider; live checks are recorded in [PROGRESS.md](../PROGRESS.md). Email only people you have permission to contact, and follow the Google Workspace, Microsoft and AWS acceptable use rules.

## Turning sending on

Sending is off unless the operator sets `OUTBOUND_SENDING` for both the API and the worker. It is the platform switch above every workspace stop.

| Value           | What happens                                                                                                                                      |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `off` (default) | Nothing is ever submitted. Campaigns can be prepared and approved; Launch explains why it is unavailable.                                         |
| `simulated`     | Developer test double: messages go only to the local mailbox double. Needs `MAILBOX_PROVIDERS=simulated`. Production refuses it.                  |
| `live`          | Real providers, as on the hosted service. Needs `MAILBOX_PROVIDERS=live`. Set it only after the provider and recipient checks in ARCHITECTURE.md. |

A mailbox sends only when an owner chose **Allow sending** for it on the Mailboxes page. That repeats the provider's consent with one more permission, separate from signing in: `gmail.send` for Google Workspace and delegated `Mail.Send` for Microsoft 365. A mailbox connected read-only stays read-only, and the worker refuses a mailbox whose live or test-double state does not match `OUTBOUND_SENDING`.

Switching a server to `live` never sends by itself. When a worker starts with `OUTBOUND_SENDING=live` after another recorded mode, or for the first time, every workspace with scheduled, waiting or held mail gets the [emergency stop](#emergency-stop-107) and an urgent notification. Nothing from before goes out until someone there resumes sending. The same happens after a rollback to a release that does not record the mode, once this release starts again. Resuming releases every scheduled message of running campaigns and every scheduled manual email, reply and placement test, however old, so check them first.

## Launching a campaign

Open a campaign and choose **Review and launch** in step 6, or **Sending** in the campaign list. The Sending page shows how many people are ready and why the others are not. A person is launched only when they are eligible, every planned message for them is approved, their assigned mailbox can send and no other campaign is writing to them. An imported address is never permission.

**Launch campaign** asks for confirmation with the number of people and the exact number of messages that will be scheduled, counting held messages that come back, the sending mailboxes and the plain stop line added to every message. If the people, the messages or their text changed since the confirmation was shown, the launch is refused and nothing is scheduled. Launching writes one send intent per person and step (`send_intents`), claims each address for this campaign (`outreach_claims`) and spreads the first messages through the sending windows. Follow-ups wait for the step before them.

After launch, a person can **Pause**, **Resume** or **Cancel sending**. A changed draft or plan returns the affected messages for approval; once they are approved again, **Apply approvals** puts held messages back on the schedule and replaces the text of unsent messages that are still on it, without waiting for them to fall due. New list members and newly approved people join only through Apply approvals. A follow-up approved again after the first email went out keeps its delay, counted from when the previous step was sent. A planned time that the delay still allows stays; a longer delay moves it later. Applying sends nothing. A message the worker is already handing over is left out, and the worker submits it only if its approved text is still current at its last check. Messages held by a restore from a backup are never put back. While a campaign runs, the Sending page polls counts and states only; recipients are checked again when the page opens, after an action, before a confirmation and when those figures change. A sending campaign cannot be archived; cancel its sending first.

The launch page also names each sending domain whose SPF, DKIM or DMARC records are missing, wrong, unconfirmed, never checked or older than seven days. These are warnings, except that real sending is refused from a domain with neither SPF nor DKIM. A published record does not prove that a message passes; send a manual placement test as well.

## What the worker checks before each message

The worker is the only code that submits mail: campaign steps, manual replies and placement tests all go through the same checks, inside one short transaction that serializes the workspace's reservations and locks the message:

1. The emergency stop, the campaign's state and this server's sending mode.
2. The mailbox: connected, send permission, no hold on it or its domain, and still the mailbox assigned to the person. A message is never moved to another mailbox.
3. The do-not-contact list, eligibility (holds, permission, blocks) and the exact approved version (fingerprint).
4. For a follow-up: the previous step is in the Sent folder in its conversation, the mailbox's history is complete and was refreshed in the last few minutes (the worker syncs it first), and the person has not replied. If the latest refresh failed, is still running or did not catch up, the follow-up stays scheduled and is tried again after a growing delay (2 to 30 minutes), however recent the last successful refresh was. A reply counts when it comes from the person, is in the conversation or refers to a sent message of the sequence, so an answer from another address counts too. A new thread or a changed subject does not matter when the reply headers are there; [how sync works](mailboxes.md#how-sync-works) says how Microsoft 365 reply headers are read and what cannot be recognised.
5. The automatic safety rule, the sending window, every limit and the spacing between messages from one mailbox.
6. For real sending of campaign messages: the sending domain still passes the launch rule (not both SPF and DKIM missing or wrong). Otherwise the message stays on the schedule with that reason, its follow-ups wait, and it is looked at again every 15 minutes. It goes by itself once a check reads a working SPF or DKIM record. A lookup that fails or times out never clears a confirmed failure. While messages are due, the worker asks for a new check of a result older than a day, or older than 15 minutes when neither record is confirmed (one waiting check per workspace). A message with a result older than a day, or none, waits up to 30 minutes for that check; then the stored result decides, as at launch. With `DOMAIN_CHECKS=off` only the stored result counts. Compose emails, replies and placement tests are not covered, as at launch.

Then the worker commits **Submitting** with the reservation and an open attempt and prepares the provider session. Immediately before the call it looks again at the stop, the campaign, the do-not-contact list, holds, replies, the mailbox and the approved version; anything that changed cancels or holds the message and returns its reservation. The same final look checks that the lead was not deleted, that no maintenance or recovery hold or quarantine started, that the mailbox may still send, that a placement test address is still authorized and that this worker's attempt is still open, so a worker that resumes late never sends. It then makes exactly one provider call with library retries turned off. An event that arrives while that call is running cannot recall the message. Gmail uses `users.messages.send`; Microsoft 365 uses `/me/sendMail` with a plain-text message, which needs only `Mail.Send`. Each message carries its own random, standard Message-ID; it is never per recipient and never used for tracking.

| Outcome                                   | State and action                                                                                                      |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Accepted                                  | **Accepted**, then **Sent** once mailbox sync shows it in the Sent folder. The next step is scheduled from that time. |
| Failed before submission (token, network) | Back on the schedule after a bounded delay, at most three times, then held. Nothing was sent.                         |
| Explicit refusal (4xx, quota)             | **Refused**. Nothing was sent. A quota or permission refusal puts the mailbox on hold. Later steps are cancelled.     |
| Lost response, timeout, 5xx, crash        | **Uncertain**. Never retried. Later steps are held, an urgent notification appears, and sync can still confirm it.    |

A message left in Submitting by a crash becomes Uncertain after five minutes, also when an emergency stop or a campaign pause happened in between. A provider's retry time after a rate limit is never shortened by re-planning, resume or Apply approvals. On the Sending page, **Record outcome** lets a person record what the Sent folder shows: sent (later steps stay held without thread evidence) or not sent (cancelled for good, never resent).

## Emergency stop (1.07)

**Emergency stop** sits in the top bar for owners and operators. It commits at once, parks every scheduled message of the workspace and survives restarts, because it is a database row. It never waits for a campaign launch: a launch that the stop interrupts launches nothing. If the sending status cannot be loaded, the control is still offered and the server's own answer confirms the stop. Messages already handed to a provider are counted and may still arrive. A stop and resume that finish while a message is being prepared leave it on the schedule. **Review and resume** shows how many messages go back on the schedule, how many stay held and how many are uncertain, and each message is checked again before it goes out.

## Limits and gradual sending (1.05, 1.12, 2.08)

Every limit is counted over the last 24 hours of reservations, so no limit can be exceeded on any day and a backlog after a stop or downtime never leaves at once:

- the workspace limit (an owner sets it on the Sending overview, at most 2,000) and the platform ceilings of 200 per mailbox and 600 per sending domain across all campaigns, replies and tests;
- the campaign's own limits per mailbox, per sending domain and per campaign;
- per company across all mailboxes and campaigns; people at public mail services are never grouped;
- one message per person per day.

A message that would exceed a limit waits for the next allowed time. A wait that belongs to the mailbox (spacing, a shared limit, or its domain's authentication) is applied at once to the campaign's other due messages from that mailbox, in their earlier order, so a long backlog does not delay other mail; each one is checked again in full when it comes due. Gradual sending is off by default; when switched on in the schedule step, the campaign's daily allowance starts small and grows each day, never above any limit, and stops growing at the first warning (a delivery failure or a sending hold) until a person resumes. No artificial messages are ever sent.

Real sending (`OUTBOUND_SENDING=live`) also needs a daily limit that someone chose for each sending mailbox or its domain. The platform ceiling alone is not enough: campaign limits count only their own campaign, so several campaigns would add up. Launch, Compose and inbox replies name the mailbox that has none, and the worker holds a message that reaches it without one.

## Automatic safety pause (1.10)

After two distinct permanent address failures among the latest 20 people whose first message was accepted (including a smaller first sample), the campaign pauses with the evidence (counts and rule version, no addresses) and an urgent notification. The first failure warns and freezes gradual sending. Resuming after a safety pause requires a note saying what was checked. The failures reviewed then stay on record and their addresses stay blocked, but they do not pause the campaign again by themselves; a new permanent failure that brings the window to two pauses it again. These thresholds are product safeguards, not provider allowances.

## Duplicate prevention and replies (1.11, 1.13)

One active outreach claim per address in a workspace means two campaigns can never both write to the same person. The claim is released when the person's sequence ends. After every mailbox sync, a human reply from the person (or in the conversation) cancels every remaining step for them; automatic replies never count, and absences, delayed deliveries and possible stop requests hold the steps instead. Compose shows who wrote, when and whether they answered only for mailboxes you may read; contact from any other mailbox appears as one warning without details. Sending Activity lists manual emails and replies only from mailboxes you may read.

## Compose emails: first contact

A Compose email goes to someone new only with a basis. When there is no current permission record for the address and the person has not written to you, the preview asks why you may write to them: one of the same bases campaigns use, plus where the evidence is kept. Confirming records it as permission evidence. A withdrawn permission is recorded again only when you also tick that they agreed again. The worker checks this again just before sending and holds the email if the permission was withdrawn or passed its review date meanwhile. Emails scheduled before this rule, without a record, are held the same way until you open and confirm them.

## Follow-ups (1.41, 1.42)

Each campaign keeps its choice of zero, one or two follow-ups. Follow-up 1 is scheduled only after the initial message is confirmed in the Sent folder, Follow-up 2 only after Follow-up 1, each after its own delay in calendar days in the campaign's time zone, at the same local time or the next sending window, and never less than 24 hours for each day of delay (when the clocks go forward it goes later by the clock). A follow-up goes from the same mailbox, in the same thread (the Gmail thread ID, In-Reply-To and References), under "Re:" and to exactly the original recipient. Without evidence of the original conversation it is held. A reply, bounce, opt-out, cancellation or uncertain step cancels or holds the rest.

## Manual replies and the interested handoff (1.52, 1.53)

Under a conversation in the inbox, **Review reply** shows the exact sender, recipient, subject and text; **Send reply** hands it to the worker, which applies the same checks. A request key makes a repeated click harmless. A manual reply cancels remaining automatic steps for the conversation's leads.

**Mark interested and hand off** records that a person is interested, cancels remaining automatic steps and explains how to forward exactly this conversation by hand: it links to the conversation in Gmail or Outlook for real mailboxes. ColdOutbox never forwards, exports the mailbox, creates a forwarding rule or asks for the personal address; only the fact of the handoff (conversation, message count, who and when) is stored.

## Notifications (1.56)

**Notifications** lists new replies, mailboxes that need reconnecting, uncertain and refused sends, safety warnings and pauses, with a link to where to act. Wording is fixed and never includes addresses or message text. Reply notifications are shown only to people who may read that mailbox.

## Opt-out

Every campaign message ends with a plain line: reply "stop". A reply that says so adds the address to the do-not-contact list for the whole workspace without waiting for a person ([how replies are read](deliverability.md#automatic-replies-154)). When `PUBLIC_ORIGIN` is set, messages also carry a one-click opt-out header (RFC 8058) with an opaque token used for nothing else. Opening the link shows a confirmation page; only a POST, from that page or from the mail client's button, adds the address to the do-not-contact list and cancels its open steps. Both RFC 8058 body encodings are accepted. An explicit opt-out replaces a removable entry for the address, so withdrawing an earlier manual or delivery-failure block cannot bring it back. No login, scripts or redirects, and the token is scrubbed from logs.

## Manual placement tests (2.04)

**Deliverability → Manual placement tests**: an owner authorizes test addresses (never a lead's address or personal Gmail). A person sends one plain message from a mailbox with send permission, opens the test mailbox themselves and records the folder, the test mailbox's provider, the date, and the SPF, DKIM and DMARC results shown in the message headers. Tests count against the same limits and the emergency stop. A provider acceptance is never recorded as "Inbox".

## Trying it locally

This is for developers and tests; production refuses the test double. With the mailbox simulator ([docs/mailboxes.md](mailboxes.md#trying-it-locally-with-the-provider-double)) set up, add `OUTBOUND_SENDING=simulated` for the API and the worker (for example in the PowerShell session that runs `pnpm dev`: `$env:OUTBOUND_SENDING='simulated'`).

1. Start `pnpm mail:simulator`, then `pnpm dev`. Import `test-results/s06-demo-prospects.csv`, which the simulator writes.
2. On **Mailboxes**, connect a simulator mailbox and choose **Allow sending**; tick the send permission on the simulated consent screen.
3. Build a campaign with those prospects, choose a sending window that is open now, record permission evidence, approve every draft, then open **Sending** and launch. Within a few seconds the first message is accepted; after the next sync it is **Sent**. Follow-ups come after their delay in days, so they can be seen the next day (or by shortening the delay to one day and waiting).
4. Make a prospect reply: `Invoke-RestMethod -Method Post http://127.0.0.1:4399/__control/lead-reply -ContentType application/json -Body '{"email":"<mailbox>","lead":"nina.prospect@prospect-one.test","text":"Interested."}'`. After the next sync the follow-up is cancelled and a notification appears.
5. Make the next send lose its response with `/__control/lose-sends`, or report a bounce with `/__control/bounce`, and watch the message become Uncertain or the safety rule warn and pause.
6. Use **Emergency stop**, then **Review and resume**.
7. Reply by hand and mark a conversation interested in the **Inbox**.
8. Authorize `inbox-check@placement-demo.test` under **Manual placement tests**, send a test and look at `http://127.0.0.1:4399/mailbox?email=inbox-check@placement-demo.test` to record what arrived.
