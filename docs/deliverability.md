# Domain health, protection, recipient history and Postmaster Tools (S04, S10)

This guide covers the S04 screens and settings: **Deliverability**, **Protection**, **Companies** and **Recycle Bin**, plus the holds and recipient history shown in each lead's panel. Requirement IDs are from [PRD.md](../PRD.md): 1.03, 1.08, 1.09, 1.14, 1.17, 1.31, 1.37, 1.54, 2.05 and 2.07.

**Status.** The hosted service at <https://coldoutbox.abhishekt.dev> runs real DNS checks, HetrixTools monitoring with each workspace's own key and read-only Gmail Postmaster Tools (owner decision, 1 January 2027). Fresh self-hosted installations have monitoring and Postmaster Tools off. Automated tests use synthetic data, fixed DNS answers and local test doubles, so they do not verify live services; live checks are recorded in [PROGRESS.md](../PROGRESS.md). Nothing described here sends mail on its own, changes DNS or creates monitors.

## Domain health (1.03)

ColdOutbox checks the domains of the connected mailboxes in DNS: SPF at the domain, DMARC at `_dmarc.<domain>`, DKIM at `<selector>._domainkey.<domain>` and MX. Each result is one of:

| Result     | Meaning                                                                     |
| ---------- | --------------------------------------------------------------------------- |
| Published  | The record exists and looks complete as far as DNS can show.                |
| Incomplete | Published but weak, such as DMARC `p=none` or an SPF record ending `?all`.  |
| Missing    | Nothing is published.                                                       |
| Incorrect  | Published but broken: two SPF records, `+all`, a revoked DKIM key, null MX. |
| Unknown    | The lookup did not finish, the domain is a reserved test name, or no check. |

Each result shows what was found, the published values, a next step and when it was checked.

### SPF

ColdOutbox follows the record the way a receiver does ([RFC 7208](https://www.rfc-editor.org/rfc/rfc7208)): into every `include` and into `redirect`, stopping at `all`. SPF allows 10 terms that need a DNS lookup (`include`, `a`, `mx`, `ptr`, `exists`, `redirect`) across the whole evaluation, so lookups inside included records count. A term counts every time it appears, even when its answer is already known. The first term that matches the sending address decides, and inside an `include` a result other than pass only means that the include did not match.

**Terms ahead of the provider’s include.** ColdOutbox compares every `ip4`, `ip6`, `a`, `mx`, `exists` and `include` term with the addresses the connected provider’s own record lists, IPv4 and IPv6. A provider is authorized only if none of those addresses meets `-`, `~` or `?` before something lets it pass. If all of them do, the record rejects the provider and a later include cannot help. If only some do, the result is a **Potential problem**. If a `-`, `~` or `?` term’s addresses are not known in advance (a macro, `ptr`, a lookup that did not finish, or an unread provider record), the result is **Inconclusive**. This uses the answers the check already reads and makes no extra queries. After 1,000 `ip4` and `ip6` comparisons, later terms count as not known.

DNS cannot say which server will send a message. The number shown is for a server the record does not list, which is the most any message needs. For each connected provider (`include:_spf.google.com` for Google Workspace, `include:spf.protection.outlook.com` for Microsoft 365, directly or through another record) the page also shows how many lookups it takes to reach that provider's include. Each answer says how far it can be trusted:

| Shown             | Meaning                                                                                                                                                                                                                               |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Published         | Read completely: at most 10 lookups, no error, and each connected provider is authorized.                                                                                                                                             |
| Incorrect         | Confirmed. The connected provider's mail meets an SPF error (the limit, a circular or missing include, bad syntax, two records, more than two lookups that find nothing, an `mx` with more than 10 servers), or it is not authorized. |
| Potential problem | Only other senders, only some of the provider's servers, or only some receivers would meet the error, or the record rejects only some of the provider's addresses.                                                                    |
| Inconclusive      | A lookup failed or timed out, a term depends on the sender (a macro), an earlier term may reject the provider, or the records need more queries than the check makes. It is never shown as healthy.                                   |

**Address lookups.** For each `a` term, and for each server an `mx` term names, ColdOutbox reads the A and the AAAA record. A receiver asks for only one of them, depending on whether the sending server uses IPv4 or IPv6, so empty answers are counted separately for each. `exists` always asks for A. These address lookups do not count towards the 10, but an `mx` term that names more than 10 servers is an error, and their addresses are then not read. Addresses are also not read for terms past the 10th lookup, where a receiver has already stopped.

**Lookups that find nothing.** RFC 7208 recommends an error after two ([section 4.6.4](https://www.rfc-editor.org/rfc/rfc7208#section-4.6.4)). Receivers differ in what they count: the terms that find nothing, or every empty answer, such as each mail server without an AAAA record. ColdOutbox reports **Incorrect** only when more than two terms find nothing at all for both IP versions. More than two empty answers that do not meet that test is a **Potential problem**.

One check makes at most 40 DNS queries and starts no new one after 20 seconds or 30 counted lookups. A lookup that fails or times out, or a check that runs out of queries, is **Inconclusive** unless an error is already certain. SPF results change nothing about sending except the existing rule that live sending is refused for a domain with neither SPF nor DKIM.

DNS cannot list DKIM keys. ColdOutbox looks up the provider defaults (`google`, `selector1`, `selector2`) and up to ten selectors an owner adds per domain. One working key is enough for **Published**, whatever the other selectors answer. When no key is confirmed and a selector could not be checked, DKIM is **Unknown**, not missing or incorrect, because the unread selector may hold the key. If a key that was read is revoked or has no readable public key, the result says so, and real sending still counts it as broken: with SPF also missing or incorrect, launch is refused until a working key is confirmed.

**Published is not passing.** A record in DNS does not prove that a real message passed SPF, DKIM or DMARC. Only the authentication results of a test message received by a mailbox you control show that. The page keeps a separate **Message authentication results** panel. From S06, a person records those results from a manual placement test (**Manual placement tests**, see [docs/sending.md](sending.md#manual-placement-tests-204)); nothing else fills it.

Checks run when the page is opened and the last result is more than a day old, on **Check domains now** (owners and operators), and when real sending of a scheduled campaign message needs a current result (see [docs/sending.md](sending.md#what-the-worker-checks-before-each-message)). When neither SPF nor DKIM was found and a later check cannot finish reading them, the earlier result is kept and says so. A newly read record or a finished reading replaces it. They use the same `DOMAIN_CHECKS` setting as lead domain checks. Reserved test names are never looked up in real DNS.

## Delivery reports and failure reasons (1.08, 1.09, 1.17)

During mailbox sync the worker recognises delivery reports by their sender (`mailer-daemon`, `postmaster`), subject and report headers. It reads the report's own text to find the recipient (the `X-Failed-Recipients` header, `Final-Recipient` lines, or the provider's sentence) and the reason (the enhanced status code and fixed wording). A report outside a kept conversation is read once and never stored. Only the fixed reason, the status code and a hash of the message ID are kept.

| Category           | Examples                                         | What ColdOutbox does                                                        |
| ------------------ | ------------------------------------------------ | --------------------------------------------------------------------------- |
| Permanent failure  | 5.1.1 address not found, 5.1.2 domain not found  | The address joins the do-not-contact list (reason: address failed).         |
| Temporary delay    | 4.x.x delays, 5.2.2 mailbox full                 | The recipient is held until the final result or a person releases the hold. |
| Sender restriction | 5.4.5 sending limit, 5.7.26 DMARC, spam refusals | The sending mailbox (provider limit) or sending domain (policy) is held.    |
| Unclear result     | A report ColdOutbox cannot read with certainty   | The recipient is held for review.                                           |

A refusal about the sender never blocks the recipient's address. Each report is recorded and acted on once: the same report read again after a history rebuild, a folder move or a second worker changes nothing. Holds on a sending mailbox are keyed by its address, so disconnecting, reconnecting or removing the mailbox does not clear them, and no other mailbox is suggested instead.

## Automatic replies (1.54)

An automatic reply is recognised by `Auto-Submitted`, `X-Autoreply`, `X-Autorespond` or `Precedence: auto_reply`, or by an unmistakable subject ("Automatic reply:", "Out of office"). Wording in the body alone never makes a reply automatic, so a person who mentions a holiday in a real reply is still a human reply.

- An absence reply holds reminders to that person. When the reply states a return date in a sentence about returning (for example "back on 12 January 2027"), the hold ends by itself after that date. Numeric dates count only when day and month cannot be swapped, and only up to 180 days ahead. Otherwise the hold waits for a person. A follow-up that falls due during a dated absence stays scheduled for after that date and then passes every worker check again, so nothing needs approving a second time unless its text or the recipient changed. A later absence reply moves it, and releasing the hold early lets it go at the next allowed time. A first email, a message with no return date, or one with any other hold on the person or their company is held: resolve the hold, then choose **Apply approvals**.
- Other automatic replies (ticket acknowledgements) are labelled and not counted as human replies.
- An automatic reply from another address than the one written to (an assistant or colleague, linked by hand or naming the sent email in its reply headers) is read for who is away. "Jane is away until …" holds the person written to with that date, not the sender; a date stated for someone else is not used. A sender who only says "I am away" holds only themselves. When neither is clear ("Out of office until …", "She is away", an absence in another language), the person written to is held without a date until someone releases it, which also replaces an earlier stated date. A reply a person wrote stops follow-ups as before.
- Both are labelled in the inbox thread.

A human reply is also read for a request to stop, whether its sender is a lead or someone written to from Compose. Quoted text, the signature and the earlier message are ignored.

- **An unmistakable request** adds the address to the do-not-contact list at once as **The person asked to stop**, cancels queued steps and holds queued manual emails to it. This covers a reply that is only "stop", "unsubscribe" or "remove me" (with any capitals, punctuation or "please"), and direct wording such as "please stop emailing me", "never contact me again" or "remove my address from your list".
- **Wording that may be a request** ("not interested", "no thanks", "opt out") puts the person on hold as a **Possible stop request**. A person then confirms the opt-out or releases the hold.
- If the request comes from a different address than the one written to, that sender is handled as above and the written-to address is held for review.

A message already handed to a provider cannot be recalled. Replies synced before this behaviour existed are not read again.

## Holds

| Scope           | Placed by                                                 | Released by          |
| --------------- | --------------------------------------------------------- | -------------------- |
| Recipient       | Delays, unclear reports, absences, stop requests, by hand | Owners and operators |
| Company         | By hand from the company profile                          | Owners and operators |
| Sending mailbox | Provider limits and blocks                                | Owners only          |
| Sending domain  | Authentication and spam refusals, blocklist listings      | Owners only          |

Every release needs a reason. Holds are never deleted; the hold, its release and the reason stay in the history. A release sends nothing and never changes a do-not-contact entry.

## The do-not-contact list (1.14)

The list belongs to the workspace and stores a one-way, per-workspace hash of each address, apart from the lead. Archiving, restoring, re-importing, removing a lead from a list and changing mailboxes never remove an entry. **Protection** lists every entry with its lead (when one exists), checks any address and blocks any address, even one that is not a lead yet.

| Reason                      | Withdrawable                                |
| --------------------------- | ------------------------------------------- |
| Marked by hand              | By an owner, with a reason                  |
| Address failed permanently  | By an owner, with a reason (a wrong report) |
| Refusal in an imported file | Never                                       |
| The person asked to stop    | Never                                       |

Confirming a stop request replaces a weaker active entry with the person's own request.

## Company profiles (1.31)

**Companies** groups leads by the registrable company domain, else the domain of a work address, else the company name for public mail addresses. A profile shows each person, their stage, outreach recorded before ColdOutbox, conversations from the mailboxes you may read, the holds that apply and recipient history. **Hold this company** stops contact with everyone there, including people added later: campaign mail, Compose emails (also to colleagues who are not leads, by their work domain), scheduled mail and inbox replies. A hold on a person placed by hand or as a possible stop request also blocks inbox replies to them. **Open in the lead tracker** filters the leads table to the company.

## Recycle Bin (1.37)

**Recycle Bin** lists deleted leads with the protection that stays with them. Archive is separate: archived leads are in the lead tracker's **Archived** view. Deleting previews and then stops what has not been sent (campaign steps cancelled, confirmed manual emails held); the worker rechecks the lead immediately before handing any message to the provider. Restore one lead or a selection; the server counts the change first and applies it only to exactly those leads. Restoring brings a lead back as it was (archived again if it was archived before) and never clears a block, hold or history entry or restarts a cancelled message. An import or **Add a lead** with a deleted address never creates a duplicate; restore the lead instead. ColdOutbox does not delete leads permanently.

**Resuming outreach after a restore (optional).** Restoring one lead offers two choices: **Restore lead only** (recommended and the default), and **Restore and review pending outreach**. The second restores the lead and then opens a review that lists, for each campaign, the campaign and its status, the original mailbox, how many emails reached the person and when, and each step deleting the lead cancelled, with the earliest time it could go out or the reasons it cannot. Nothing is chosen in advance. Only steps cancelled because the lead was deleted, and never handed to the provider, can be resumed; a sent, accepted, submitting or uncertain message is never sent again. Each chosen step becomes a new message linked to the cancelled one, which stays in the history, so asking twice or two people asking at once resumes it once. A step resumes only in a running campaign, with no emergency stop, while the person is still eligible (no do-not-contact entry, bounce, reply, hold or expired permission), with a current approval, the same mailbox and a place in the schedule before the end date. Follow-up 2 can be chosen only with or after Follow-up 1, and a follow-up is never planned before its delay after the previous email. Resumed steps are planned by the campaign's pattern, count against every limit and pass every worker check again before sending. A paused, stopped or finished campaign is never restarted by this. Emails written in **Compose** stay on hold and are confirmed again in Compose. Restoring several leads at once only restores them. Resuming needs the right to launch campaigns.

## Blocklist monitoring with HetrixTools Free (2.05)

ColdOutbox reads the results of blacklist monitors that a workspace creates in its own [HetrixTools](https://hetrixtools.com/pricing/blacklist-monitor/) account. It calls `GET https://api.hetrixtools.com/v3/blacklist-monitors` with `type=domain`, `target=<domain>` and `exact_target=true`, authorised with the account's API key as a bearer token ([HetrixTools v3 API](https://docs.hetrixtools.com/api/v3/)). It never creates or edits monitors and never runs the credit-based on-demand checks. The free plan lists 32 monitors, daily checks and a login every 90 days.

`BLOCKLIST_MONITOR` (API and worker):

- `off` (default): no blocklist data. The screens say monitoring is not set up.
- `simulated`: developer test double with fixed answers, marked **Simulated**. Domains containing `listed` are reported on two lists, `unmonitored` have no monitor, `stale` were checked five days ago, `hxerror` fail. Production refuses it at start-up.
- `live`: an owner pastes the workspace's own API key under Deliverability. It is sealed with `MAILBOX_TOKEN_KEYS` and `MAILBOX_TOKEN_KEY_ID`, bound to the workspace, and never returned. One account is never shared between workspaces.

States are kept apart: **Listed**, **Not listed**, **Not monitored**, **Out of date** (older than two days), **Not set up**, **Could not read** and **Not read yet**. Only a fresh check with no listing is "not listed". A listing puts the domain on hold for an owner. An error keeps the previous result with its date. Results are read when the page is opened and the last read is more than a day old, or on **Read blocklist results**. A public blocklist says nothing about a mailbox provider's private rating.

## Gmail Postmaster Tools (2.06, S10)

The Deliverability page shows the statistics Google publishes in [Postmaster Tools](https://support.google.com/mail/answer/14668346) for a workspace's sending domains. ColdOutbox reads them with the [Postmaster Tools API v2 `domains.domainStats.query`](https://developers.google.com/workspace/gmail/postmaster/reference/rest/v2/domains.domainStats/query) after a separate, read-only Google consent. It never registers, verifies or deletes domains, never changes DNS and never changes sending because of these numbers.

### Permissions

Google's v2 API ([discovery document](https://gmailpostmastertools.googleapis.com/$discovery/rest?version=v2), checked 2026-12-21) has four scopes. ColdOutbox asks for the narrowest one that reads statistics.

| Scope                         | Allows                                        | Used                                                          |
| ----------------------------- | --------------------------------------------- | ------------------------------------------------------------- |
| `postmaster.traffic.readonly` | Read traffic statistics (`domainStats.query`) | Yes, the only Postmaster scope                                |
| `postmaster.domain`           | List, get, add, verify and delete domains     | No. Reading domain metadata would also grant changing domains |
| `postmaster.user`             | Manage the users of a domain                  | No                                                            |
| `postmaster`                  | All of the above                              | No                                                            |

It also asks for `openid email`, so the page shows which Google account is connected and a reconnection can tell the same account from another. There is no Gmail scope, and sign-in is unchanged. Without `postmaster.domain` ColdOutbox cannot list a person's verified domains, so it reads the workspace's own sending domains (the domains of its connected mailboxes). Google answers `PERMISSION_DENIED` for a domain that the account has not verified or been given access to. The page shows that as **Not verified or no access**, because the answer does not tell the two apart.

The consent uses the authorization code flow with state, PKCE (S256), a ten-minute single-use attempt bound to the browser (an HttpOnly cookie scoped to the callback) and the starting owner and workspace. It uses offline access, `prompt=consent` and no incremental grants. The callback checks that the person is still an owner, both before and inside the transaction that stores the result. Only the refresh token is kept, sealed with AES-256-GCM under `MAILBOX_TOKEN_KEYS` and bound to the workspace. Access tokens are fetched for each read and never stored.

### Google Cloud setup (live)

1. In a Google Cloud project, enable the **Gmail Postmaster Tools API**.
2. On the OAuth consent screen, add the scopes `openid`, `.../auth/userinfo.email` and `.../auth/postmaster.traffic.readonly`. Confirm the classification Google shows for the Postmaster scope and whether the app needs verification before the public can use it. That is not verified here.
3. Create an OAuth client of type **Web application** for Postmaster Tools only. Do not reuse the mailbox client: revoking a Postmaster authorization at Google ends every permission that client holds for that account. With a shared client, ColdOutbox does not revoke and `ops doctor` warns.
4. Add the authorized redirect URI exactly `https://<your PUBLIC_ORIGIN>/api/v1/postmaster-oauth/callback` (locally `http://localhost:5310/api/v1/postmaster-oauth/callback` with `pnpm dev`, or `http://127.0.0.1:4310/api/v1/postmaster-oauth/callback` when serving the built API directly).
5. Set `POSTMASTER_TOOLS=live`, `POSTMASTER_GOOGLE_CLIENT_ID` and `POSTMASTER_GOOGLE_CLIENT_SECRET` for the API and the worker. `MAILBOX_TOKEN_KEYS` and `MAILBOX_TOKEN_KEY_ID` must be set. When the client or the keys are missing, the integration says **not fully configured** and the rest of ColdOutbox starts normally; `ops doctor` names the missing setting. Production refuses the developer test double (`POSTMASTER_TOOLS=simulated`). Self-hosters need their own client, and Google may require app verification before other people can use it.

Before connecting, the domain owner adds and verifies the sending domain at [postmaster.google.com](https://postmaster.google.com) with a DNS TXT record, or adds the connecting Google account as a user of the domain.

### Connecting, reading and disconnecting

- **Connect** (owners): under Deliverability, **Connect Postmaster Tools** opens Google's consent screen. Connecting counts with the mailbox consent limit, and a quarantined workspace cannot connect. One Google account is connected per workspace. Connecting another account replaces the first and deletes the statistics read through it.
- **Read**: the worker reads up to 25 sending domains one after the other. The first read covers 120 days (the longest period Postmaster Tools offers). Later reads cover the last 14 days again, because Google fills in and revises recent days. A read starts after connecting, when the page is opened and the last read is more than six hours old, and on **Refresh** (owners and operators, at most every ten minutes per workspace, and never before a wait Google asked for). Reads are not paused by maintenance or recovery holds: they are read-only and change nothing outside ColdOutbox.
- **Before each read** the worker checks that the connection is in use, that the person who connected it is still an owner (otherwise it stops with **connector removed**) and that the authorization opens.
- **Disconnect** (owners) deletes the stored authorization and every statistic read through it, then asks Google to revoke the access. If revocation fails or is skipped, the page says to remove ColdOutbox under Google Account, Third-party apps. A restored older backup does not bring a disconnected authorization back: `ops decisions:export` records it, and the restore removes it again (see [backup and recovery](backup-and-recovery.md#newer-decisions)).

### What the numbers mean

- **User-reported spam rate**: of the DKIM-authenticated messages Gmail delivered to inboxes, the share that recipients marked as spam. Mail that Gmail itself put in spam cannot be reported, so a low rate does not prove inbox placement. Dashed lines mark Google's guideline values, below 0.1% and never 0.3%.
- **Delivery errors**: of the authenticated (SPF or DKIM) messages, the share Gmail rejected or temporarily refused, in total, by type and by the reasons Google names, plus the count of errors. Google publishes no daily message totals, so ColdOutbox never adds or averages daily rates. The reason table shows each reason's latest and highest single-day value and the days it was reported.
- The figures are aggregate for the whole domain, including mail not sent through ColdOutbox, in UTC calendar days. They name no recipient, campaign or mailbox. ColdOutbox shows no inbox placement percentage, mailbox score or reputation figure from them.

### Missing, delayed, partial and failed data

- Google returns statistics only for days it has data for, and leaves out low-volume days for privacy. A day without a value is a **gap** in the charts and "No data" in tables, never zero. A value Google sent as `0` stays 0.
- A day with one main rate and not the other is **partly reported**. If Google refuses only the breakdown by reason, the main numbers are replaced and the breakdown keeps its earlier values (**Partly read**).
- An answer with no statistics at all is **No data from Google**, which is not a zero spam rate. Newest data more than three days old is shown as **delayed**.
- Entries ColdOutbox cannot use (no numeric value, a rate above 100%, a negative or fractional count, an unknown metric, a date outside the period, conflicting duplicates) are left out and counted on the page. A page that is not the documented shape saves nothing (**Unexpected answer**).
- A rate limit (**Google asked to wait**) stops the read and sets when the next may start (Google's `Retry-After`, otherwise 15 minutes). An outage (**Could not reach Google**) keeps earlier values with their dates.
- A revoked or expired grant, a missing permission or a disabled API stops the connection (**Connect again**). The sealed token is erased and earlier statistics stay, with their dates.

### Trying it locally

For developers and tests only; production refuses the double.

1. In `.env`, add `POSTMASTER_TOOLS=simulated` and `POSTMASTER_SIMULATOR_URL=http://127.0.0.1:4398` next to the mailbox simulator settings (`MAILBOX_TOKEN_KEYS` must be set).
2. Start `pnpm mail:simulator`, `pnpm postmaster:simulator` and `pnpm dev`, sign in and connect `ana@alpha.test` and `ben@beta.test` under Mailboxes.
3. Under Deliverability, choose **Connect Postmaster Tools** and continue as `postmaster@alpha.test`. alpha.test has 120 days of synthetic history with gaps, beta.test only a few low-volume days, and gamma.test is refused as unverified.
4. Use the simulator's control endpoints, which its start-up message prints, to force a rate limit, an outage or a revoked grant, then choose **Refresh**.

On Windows the commands are the same in PowerShell. No real Google account, network call or DNS change is involved.

## Mailbox readiness (2.07)

Each mailbox lists its evidence item by item: connection, reply monitoring (sync), send permission, domain records, blocklists, holds and delivery reports from the last 30 days. The overall label is **Blocked**, **Needs attention**, **Incomplete evidence** or **No known problems**. There is no score. "No known problems" is never a promise of delivery. A mailbox connected read-only shows send permission as unknown and at best "Incomplete evidence" until an owner grants **Allow sending**.

## Trying it locally

For developers and tests only.

1. Set up the mailbox provider double as in [docs/mailboxes.md](mailboxes.md#trying-it-locally-with-the-provider-double).
2. In `.env`, add `BLOCKLIST_MONITOR=simulated` and `DOMAIN_CHECKS=fixture`. The fixture DNS answers are accepted outside tests only with `APP_ENV=development` and `MAILBOX_PROVIDERS=simulated`.
3. Run `pnpm db:migrate`, start `pnpm mail:simulator` and `pnpm dev`, sign in and import `test-results/s03-demo-leads.csv`.
4. Connect `ben@alpha.test` (it holds a bounce, a delay, an absence reply and a stop request), `outreach@nodmarc-demo.test` (a sending-limit report and no DMARC record) and `team@listed-demo.test` (a simulated blocklist listing).
5. Open **Deliverability**, **Protection**, **Companies**, **Recycle Bin** and the lead panels.

The simulator script prints the exact mailbox names. Remove the added lines from `.env` to go back.

## What has not been verified

The automated tests do not cover the following, and no live verification of them is recorded here:

- Real delivery reports from Gmail and Microsoft 365, including their exact wording and headers. The rules use standard status codes and common phrases; unrecognised reports are held as unclear.
- Graph returns automation headers only with a message's details, so a Microsoft delivery report is recognised by its sender and subject.
- Real DNS lookups of real sending domains. Nested includes, redirects, mail server addresses and the SPF limits are checked only against fixed DNS answers.
- The live HetrixTools API, its rate limits and its response for a disabled monitor.
- Return dates in languages other than English month names.
- Google Postmaster Tools (S10) against a real Google account and a verified domain. Tested only against the local double: Google's acceptance of the consent and scopes, whether postmaster.traffic.readonly needs app verification for public use, the exact filter syntax for error types and reasons, rate values as fractions from 0 to 1 (as in API v1), how Google encodes an explicit zero, its quotas and Retry-After behaviour, and the answer for an unverified domain.
