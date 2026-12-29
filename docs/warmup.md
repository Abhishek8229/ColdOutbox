# Warm-up, scheduled delivery tests and the sending plan

Requirement IDs 5.24 to 5.27 in [PRD.md](../PRD.md). Checked with synthetic data and the local mailbox double only. No ramp length, volume or test result guarantees that mail reaches the inbox.

## Ramp (Sending Plan tab)

An owner gives mailboxes a starting daily allowance, a target, a length in sending days, a start date, sending days and a time zone. The allowance on sending day `k` of `D` is `start + floor((target - start) * (k - 1) / (D - 1))`, so the target is reached on day `D` and not before.

- It is the most that mailbox may send in any rolling 24 hours, across campaigns, Compose, replies and tests. It never raises the mailbox, domain, workspace or campaign limit.
- It applies from the moment it is saved. Before the start date the allowance is the starting one.
- Saving again restarts from day 1.
- Pause keeps today's allowance. Resume continues from it. Stop removes the ramp, so the mailbox returns to its normal limit.
- A sending hold on the mailbox or its domain, or a permanent delivery failure since the ramp last started, holds the allowance until a person resumes.
- Campaign timing still follows each campaign's own hours. The ramp's window controls when tests go.

## Scheduled tests (Test Recipients tab)

1. An owner adds recipients and records that each agreed. Personal Gmail and Outlook addresses are accepted here only. A lead's address is refused.
2. The owner saves the mailboxes, tests per mailbox per day, days between tests to one person, days, window and message.
3. **Activate** confirms that exact version. Saving any change turns testing off again.

The worker then queues, on each sending day inside the window, at most one test per due recipient, longest-waiting first, and at most the chosen number per mailbox. Each message carries the reply-to-stop line and, with `PUBLIC_ORIGIN` set, the one-click opt-out header. It passes the same checks as every message, is cancelled if the window passed or the schedule, recipient or mailbox changed, and counts against the same limits. Pause and Stop cancel queued tests. A restore from backup turns the schedule off. Sending needs `OUTBOUND_SENDING`, send permission and, for live sending, a chosen limit or ramp.

Record where a test landed (Inbox, Promotions, Spam, Not received) after looking in the test mailbox. Until then it is Pending. ColdOutbox has no access to recipients' mailboxes and detects nothing by itself.

## Warm-up Inbox

Replies are matched to a test by its provider thread, Message-ID and reply headers. They appear only in the Warm-up Inbox, raise no notification and are left out of campaign and lead figures. A person may reply by hand. A request to stop adds the address to the do-not-contact list as for any message. The provider's own inbox is not changed.

## Calculator

The calculator needs no campaign. It applies the ramp to the number of mailboxes, caps each day at the domain and workspace limits, subtracts delivery tests and shows what is left for outreach. It ignores campaign hours, follow-up delays and company limits, so real sending can only be slower.
