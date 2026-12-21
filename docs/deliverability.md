# Domain health, protection and recipient history (S04)

This guide covers the S04 screens and settings: **Deliverability**, **Protection**, **Companies** and **Recycle bin**, plus the holds and recipient history shown in each lead's panel. Requirement IDs are from [PRD.md](../PRD.md): 1.03, 1.08, 1.09, 1.14, 1.17, 1.31, 1.37, 1.54, 2.05 and 2.07.

**Status.** Everything here was checked with synthetic data, the local mailbox provider double, fixed DNS answers and simulated HetrixTools results. No real DNS record, mailbox, delivery report or HetrixTools account has been used. Nothing in S04 sends mail, changes DNS or creates monitors.

## Domain health (1.03)

ColdOutbox checks the domains of the connected mailboxes in DNS: SPF at the domain, DMARC at `_dmarc.<domain>`, DKIM at `<selector>._domainkey.<domain>` and MX. Each result is one of:

| Result     | Meaning                                                                     |
| ---------- | --------------------------------------------------------------------------- |
| Published  | The record exists and looks complete as far as DNS can show.                |
| Incomplete | Published but weak, such as DMARC `p=none` or an SPF record ending `?all`.  |
| Missing    | Nothing is published.                                                       |
| Incorrect  | Published but broken: two SPF records, `+all`, a revoked DKIM key, null MX. |
| Unknown    | The lookup did not finish, the domain is a reserved test name, or no check. |

Each result shows what was found, the published values, a next step and when it was checked. SPF is also compared with the provider the domain's mailboxes use (`include:_spf.google.com` for Google Workspace, `include:spf.protection.outlook.com` for Microsoft 365).

DNS cannot list DKIM keys. ColdOutbox looks up the provider defaults (`google`, `selector1`, `selector2`) and up to ten selectors an owner adds per domain.

**Published is not passing.** A record in DNS does not prove that a real message passed SPF, DKIM or DMARC. Only the authentication results of a test message received by a mailbox you control show that. The page keeps a separate **Message authentication results** panel. From S06, a person records those results from a manual placement test (**Manual placement tests**, see [docs/sending.md](sending.md#manual-placement-tests-204)); nothing else fills it.

Checks run when the page is opened and the last result is more than a day old, and on **Check domains now** (owners and operators). They use the same `DOMAIN_CHECKS` setting as lead domain checks. Reserved test names are never looked up in real DNS.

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

- An absence reply holds reminders to that person. When the reply states a return date in a sentence about returning (for example "back on 12 January 2027"), the hold ends by itself after that date. Numeric dates count only when day and month cannot be swapped, and only up to 180 days ahead. Otherwise the hold waits for a person.
- Other automatic replies (ticket acknowledgements) are labelled and not counted as human replies.
- Both are labelled in the inbox thread.

A human reply from a lead that may ask to stop contact ("remove me", "unsubscribe", "do not contact me") puts the person on hold as a **Possible stop request**. Quoted text is ignored. A person then confirms the opt-out or releases the hold.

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

**Companies** groups leads by the registrable company domain, else the domain of a work address, else the company name for public mail addresses. A profile shows each person, their stage, outreach recorded before ColdOutbox, conversations from the mailboxes you may read, the holds that apply and recipient history. **Hold this company** stops contact with everyone there, including people added later. **Open in the lead tracker** filters the leads table to the company.

## Recycle bin (1.37)

**Recycle bin** lists archived leads with the protection that stays with them. Restore one lead or a selection; the server counts the change first and applies it only to exactly those leads. Restoring brings a lead back as it was and never clears a block, hold or history entry. ColdOutbox does not delete leads permanently in S04.

## Blocklist monitoring with HetrixTools Free (2.05)

ColdOutbox reads the results of blacklist monitors that a workspace creates in its own [HetrixTools](https://hetrixtools.com/pricing/blacklist-monitor/) account. It calls `GET https://api.hetrixtools.com/v3/blacklist-monitors` with `type=domain`, `target=<domain>` and `exact_target=true`, authorised with the account's API key as a bearer token ([HetrixTools v3 API](https://docs.hetrixtools.com/api/v3/)). It never creates or edits monitors and never runs the credit-based on-demand checks. The free plan lists 32 monitors, daily checks and a login every 90 days.

`BLOCKLIST_MONITOR` (API and worker):

- `off` (default): no blocklist data. The screens say monitoring is not set up.
- `simulated`: fixed answers for development and tests, marked **Simulated**. Domains containing `listed` are reported on two lists, `unmonitored` have no monitor, `stale` were checked five days ago, `hxerror` fail. Refused in production.
- `live`: an owner pastes the workspace's own API key under Deliverability. It is sealed with `MAILBOX_TOKEN_KEYS` and `MAILBOX_TOKEN_KEY_ID`, bound to the workspace, and never returned. One account is never shared between workspaces.

States are kept apart: **Listed**, **Not listed**, **Not monitored**, **Out of date** (older than two days), **Not set up**, **Could not read** and **Not read yet**. Only a fresh check with no listing is "not listed". A listing puts the domain on hold for an owner. An error keeps the previous result with its date. Results are read when the page is opened and the last read is more than a day old, or on **Read blocklist results**. A public blocklist says nothing about a mailbox provider's private rating.

## Mailbox readiness (2.07)

Each mailbox lists its evidence item by item: connection, reply monitoring (sync), send permission, domain records, blocklists, holds and delivery reports from the last 30 days. The overall label is **Blocked**, **Needs attention**, **Incomplete evidence** or **No known problems**. There is no score. "No known problems" is never a promise of delivery. In S04 every mailbox has read access only, so send permission shows as unknown and the best label is "Incomplete evidence".

## Trying it locally

1. Set up the mailbox provider double as in [docs/mailboxes.md](mailboxes.md#trying-it-locally-with-the-provider-double).
2. In `.env`, add `BLOCKLIST_MONITOR=simulated` and `DOMAIN_CHECKS=fixture`. The fixture DNS answers are accepted outside tests only with `APP_ENV=development` and `MAILBOX_PROVIDERS=simulated`.
3. Run `pnpm db:migrate`, start `pnpm mail:simulator` and `pnpm dev`, sign in and import `test-results/s03-demo-leads.csv`.
4. Connect `ben@alpha.test` (it holds a bounce, a delay, an absence reply and a stop request), `outreach@nodmarc-demo.test` (a sending-limit report and no DMARC record) and `team@listed-demo.test` (a simulated blocklist listing).
5. Open **Deliverability**, **Protection**, **Companies**, **Recycle bin** and the lead panels.

The simulator script prints the exact mailbox names. Remove the added lines from `.env` to go back.

## What has not been verified

- Real delivery reports from Gmail and Microsoft 365, including their exact wording and headers. The rules use standard status codes and common phrases; unrecognised reports are held as unclear.
- Graph returns automation headers only with a message's details, so a Microsoft delivery report is recognised by its sender and subject.
- Real DNS lookups of real sending domains, and SPF records that rely on nested includes (only top-level lookups are counted).
- The live HetrixTools API, its rate limits and its response for a disabled monitor.
- Return dates in languages other than English month names.
