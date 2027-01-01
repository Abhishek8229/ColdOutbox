# Mailboxes and the read-only inbox (S03)

This guide is for operators and self-hosters. It explains what ColdOutbox does with a connected mailbox, how to configure mailbox connections, how to rotate the encryption keys, and the steps to register real Google Workspace and Microsoft 365 apps. Product rules are in [PRD.md](../PRD.md) (1.01, 1.02, 1.04, 1.30, 1.51, 2.18) and the design in [ARCHITECTURE.md](../ARCHITECTURE.md#provider-connections). The provider research behind these choices, with dated sources, is [provider-feasibility.md](provider-feasibility.md).

**Status.** The hosted service at <https://coldoutbox.abhishekt.dev> connects real Google Workspace and Microsoft 365 work mailboxes (owner decision, 1 January 2027). Fresh self-hosted installations start with MAILBOX_PROVIDERS=off. Automated tests run the same adapters against the local provider double in [tests/support/mail-simulator.ts](../tests/support/mail-simulator.ts), so they do not verify a live provider; live checks are recorded in [PROGRESS.md](../PROGRESS.md). Connect only mailboxes you are allowed to use, and follow the provider's acceptable use rules.

## What ColdOutbox does with a mailbox

- **Separate from sign-in.** Signing in uses Google identity only and grants no mail access. A mailbox is connected afterwards, by an owner, on the provider's own consent screen. A Microsoft account is a mail provider only and never signs anyone in to ColdOutbox.
- **Read only, least permission.** Google: `https://www.googleapis.com/auth/gmail.readonly`. Microsoft Graph (delegated): `User.Read`, `Mail.Read` and `offline_access` (added by MSAL). No modify or delete permission is ever requested. Sending (S06) is asked for separately: an owner chooses **Allow sending** on a connected mailbox, and the provider's consent adds https://www.googleapis.com/auth/gmail.send (Google) or delegated Mail.Send (Microsoft). A mailbox without it stays read-only. See [docs/sending.md](sending.md).
- **Only work conversations are kept.** Sync reads message headers in the look-back window (`MAILBOX_LOOKBACK_DAYS`, default 90 days) and keeps a message only when it belongs to a conversation about outreach to a lead of the workspace: the same provider thread as a kept conversation; a message from a lead's exact address, or sent to it by the mailbox, where ColdOutbox has submitted a message to that address (only mail after the first one counts) or the imported history records earlier contact; or reply headers (In-Reply-To, References) naming a kept message or an email ColdOutbox submitted from that mailbox. A lead being saved, or merely copied on a message, is not enough. A matching subject alone never links a message. When the only link is a subject from a lead's domain, the sender, subject and date are held for a person to review, without the body. Everything else stays in the mailbox and is never stored.
- **Bodies are plain text, sealed.** For kept messages ColdOutbox stores the plain-text body (HTML converted to text, at most 60,000 characters) encrypted with AES-256-GCM. The inbox shows it as text: no HTML, scripts, styles, frames, images or other remote resources are ever rendered or loaded, and links are not made clickable.
- **Nothing changes in the mailbox.** ColdOutbox does not label, move, delete or mark anything as read. Unread state is the provider's. With send permission it sends only messages a person approved or wrote and confirmed, through the worker.
- **Per-mailbox message access.** Owners and operators may read the inbox, but only for mailboxes they were given access to. The person who connected a mailbox has access and decides who else gets it (owners and operators only); anyone can give up their own access, and owners can remove anyone's. Reviewers and viewers never see mailbox content.
- **One workspace per mailbox.** A provider account can be connected to one workspace at a time; disconnecting it frees it for another workspace. Its aliases (Gmail send-as addresses, Microsoft proxy addresses) are listed with it and never count as more mailboxes. Personal Gmail (`gmail.com`, `googlemail.com`) and personal Microsoft accounts are refused.
- **Disconnecting.** Disconnect stops all work at once and deletes the stored authorization; for Google ColdOutbox also revokes it. Microsoft offers no per-app revocation, so the screen asks the person to remove ColdOutbox at <https://myapps.microsoft.com>. Kept conversations stay until the mailbox is removed; Remove deletes the mailbox's conversations too.
- **Lost access.** When the provider refuses the authorization (revoked by the person or an administrator, expired, password change, missing permission), the worker marks the mailbox "Reconnect needed", deletes the stored authorization, stops scheduling it and records the event in the activity history.

## The inbox and lead profiles

- **Inbox** combines the kept conversations of every mailbox you may read, newest first, and names the mailbox each belongs to. Filter by mailbox, by sender or recipient, or to unread conversations, and search subjects, addresses and lead names. A thread shows its newest 200 messages and says how many older ones are left out. Reading works once a mailbox is connected; manual replying requires granting send permission (**Allow sending**) and enabling `OUTBOUND_SENDING` (see [docs/sending.md](sending.md#manual-replies-and-the-interested-handoff-152-153)).
- **Possible matches** lists messages that share a subject with a lead conversation and come from that lead's domain, with nothing else linking them. Only their sender, subject and date are kept. **Link to the lead** gives the message its own conversation with that lead and fetches its text on the next sync. **Not related** deletes those details and remembers only a hash of the provider's message ID, so later syncs skip it.
- A **lead's panel** on the Leads screen lists that lead's conversations from the mailboxes you may read, and opens them in the inbox.

## How sync works

- The worker's scheduler looks every `MAILBOX_SCHEDULER_SECONDS` (default 15) for mailboxes due, and queues one job per mailbox (`mailbox-sync`, at most one waiting and one running per mailbox). A lease in `mailbox_sync_state` also keeps two workers from syncing one mailbox at once. Mailboxes sync every `MAILBOX_SYNC_MINUTES` (default 5); **Sync now** runs one straight away.
- **Gmail.** A baseline reads the profile's history ID first, then lists messages in the window (`after:`, spam and trash included) and reads their headers. Afterwards `history.list` continues from the stored history ID, one page per transaction. A 404 from `history.list` means Google no longer has that history: the mailbox goes back to a baseline ("rebuilding"), which reconciles the whole window again, and the activity history records it. A baseline examines at most `MAILBOX_BASELINE_MAX_MESSAGES` (default 5,000) messages and then reports partial coverage.
- **Microsoft Graph.** Every folder is tracked with its own delta round (Inbox, Sent Items, Junk, Deleted Items, Archive and the person's own folders, where rules move mail; not Drafts or Outbox), with `Prefer: IdType="ImmutableId"` so a message keeps its ID when it moves. A move arrives as "left folder A" and "arrived in folder B" in either order and changes only the folder. A 410 resets that folder's position and starts its round again. The folder list is refreshed every 30 minutes.
- **Microsoft reply headers.** Graph's message lists carry no In-Reply-To or References; only a request for the single message returns them (`$select=internetMessageHeaders`). A reply from another address, in a new conversation and under a new subject is recognisable only by those headers, so ColdOutbox reads them for every incoming message outside a kept conversation that arrived after the mailbox first submitted outreach (at most four requests at a time, and again when Microsoft reports a change to the message, such as being read). These requests never ask for the body, and nothing about a message that proves unrelated is stored. A mailbox that has not submitted outreach makes no such requests for this.
- **Limits of reply detection.** A reply from an address never written to, in a new thread, whose mail program sends neither In-Reply-To nor References (or a system that replaces the Message-ID it answers) cannot be tied to the outreach; if it shares a subject and comes from the lead's domain it is listed under Possible matches. Header handling has been checked only against the local provider double, not a live Microsoft 365 tenant.
- **Positions only move with saved data.** Each page of messages, the new position and any refreshed tokens are written in one transaction, after confirming the lease and that the mailbox is still connected. A crash or a provider failure leaves the position where the last saved page put it. Saving is idempotent and versioned (Gmail history ID, Graph last-modified time), so repeated, delayed or out-of-order events cannot duplicate or roll back a message.
- **Failures.** Rate limits wait as long as the provider asks (Retry-After, between 30 s and 1 h). Other failures retry with backoff (1, 2, 4 ... up to 60 minutes) and appear on the Mailboxes screen after two in a row. Only database failures fall back to the queue's retry (two retries).
- **A Microsoft message that cannot be read.** When the request for one message fails (a server error, a timeout or an unreadable answer), the rest of the page is saved and the position moves on. Only the provider's message ID is remembered; a message already known by its sender or thread is kept at once, with its text pending. It is tried again after 1, 5, 30, 120 and 720 minutes, then only when Microsoft reports a change to it, and is dropped from the list only when Microsoft says it no longer exists. Until then the mailbox's reply history is incomplete: its follow-ups wait while retries remain and are held afterwards. Reading, moving or deleting the message in Outlook makes ColdOutbox try it again. Throttling (429, or Retry-After), lost authorization and failures where nothing answers still back off the whole sync.

## Settings

All settings apply to both the API (consent and callbacks) and the worker (sync). Mailbox connections are **off** unless `MAILBOX_PROVIDERS` says otherwise; everything else in ColdOutbox works without them.

| Setting                                                                                                       | Meaning                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `MAILBOX_PROVIDERS`                                                                                           | `off` (default) or `live` (real providers). `simulated` is a developer test double that production refuses at start-up. |
| `MAILBOX_TOKEN_KEYS`                                                                                          | Comma-separated `id:base64key` entries, each 32 random bytes. Required unless off.                                      |
| `MAILBOX_TOKEN_KEY_ID`                                                                                        | The key ID used for new values. Must be one of the IDs above.                                                           |
| `GOOGLE_MAILBOX_CLIENT_ID`, `GOOGLE_MAILBOX_CLIENT_SECRET`                                                    | Your Google OAuth web client for mailbox access. Both or neither.                                                       |
| `MICROSOFT_MAILBOX_CLIENT_ID`, `MICROSOFT_MAILBOX_CLIENT_SECRET`                                              | Your Microsoft Entra app registration. Both or neither.                                                                 |
| `MICROSOFT_MAILBOX_TENANT`                                                                                    | `organizations` (default, any work or school tenant), or one tenant ID or domain.                                       |
| `MAILBOX_SIMULATOR_URL`                                                                                       | Developer testing only: loopback address of the double.                                                                 |
| `MAILBOX_SYNC_MINUTES`, `MAILBOX_LOOKBACK_DAYS`, `MAILBOX_MAX_PER_WORKSPACE`, `MAILBOX_BASELINE_MAX_MESSAGES` | Sync interval (5), look-back window (90 days), mailboxes per workspace (25) and baseline size (5,000).                  |
| `MAILBOX_SCHEDULER_SECONDS`                                                                                   | Worker only: how often the scheduler looks for due mailboxes (15).                                                      |

In production `PUBLIC_ORIGIN` decides the callback addresses. Without it (local development) the callback uses the origin of the page that started the consent, for example `http://localhost:5310`.

The callback addresses to register are:

- Google: `<origin>/api/v1/mailbox-oauth/google/callback`
- Microsoft: `<origin>/api/v1/mailbox-oauth/microsoft/callback`

### Generating a key

```powershell
node -e "console.log('k1:' + require('crypto').randomBytes(32).toString('base64'))"
```

Put the output in `MAILBOX_TOKEN_KEYS` and set `MAILBOX_TOKEN_KEY_ID=k1`. Keep the key outside the database and its backups (a secret store, or the server's environment). Without the key, stored authorizations and message bodies cannot be read, and every mailbox must reconnect.

### Rotating keys

1. Generate a new entry, for example `k2:...`, and put it first: `MAILBOX_TOKEN_KEYS=k2:...,k1:...`. Set `MAILBOX_TOKEN_KEY_ID=k2`. Restart the API and the worker. New values now use `k2`; old ones stay readable with `k1`.
2. Run `pnpm mailbox:rotate-keys` (production build: `node apps/worker/dist/cli/rotate-mailbox-keys.js` with the worker's environment). It re-seals every value sealed with these keys under `k2` (mailbox authorizations, message bodies, blocklist, AI, Postmaster Tools and website analytics credentials), in every workspace, and prints how many values each key still protects. Consent screens opened before the change may need to be started again. A value it cannot open (damaged, or under a key the server no longer has) is left unchanged and reported, and the command then exits with code 2.
3. When the report says `key k1: 0 values`, remove `k1` from `MAILBOX_TOKEN_KEYS` and restart. `pnpm mailbox:rotate-keys --check` reports without changing anything.

Consent attempts in flight (10 minutes) are not re-sealed; finish or restart them before removing the old key.

## Trying it locally with the provider double

This is for developers and tests. Production refuses the double at start-up.

1. In `.env`, add (your existing values stay as they are):

   ```text
   MAILBOX_PROVIDERS=simulated
   MAILBOX_SIMULATOR_URL=http://127.0.0.1:4399
   MAILBOX_TOKEN_KEYS=k1:<output of the command above>
   MAILBOX_TOKEN_KEY_ID=k1
   ```

2. Start the double in its own terminal: `pnpm mail:simulator`. It creates nine synthetic mailboxes on `alpha.test`, `beta.test` (Google) and `gamma.test` (Microsoft), and writes the matching synthetic leads to `test-results/s03-demo-leads.csv`.
3. Start ColdOutbox as usual (`pnpm dev`), sign in, import that CSV, then open **Mailboxes** and connect the mailboxes. The double's consent screen lists the accounts.

The double also holds synthetic delivery reports, automatic replies and a stop request for S04. See [trying S04 locally](deliverability.md#trying-it-locally).

Remove the four lines again (or set `MAILBOX_PROVIDERS=off`) to go back to a server without mailbox connections.

## Setting up real Google Workspace mailboxes

Each operator uses their own Google Cloud project; never reuse another operator's credentials. Google verification of these restricted scopes for public users is not confirmed for ColdOutbox, so expect to verify your own app or keep to one organization.

1. **Use a separate Google Cloud project for mailboxes** (provider-feasibility decision 3), so a Gmail review or user cap can never disable Google sign-in.
2. In that project, enable the **Gmail API**.
3. Configure the **OAuth consent screen** (Google Auth Platform, Branding and Audience): app name, support email, the homepage and privacy policy on your verified domain, authorized domains. For a pilot inside one Google Workspace organization, choose **Internal** if the project belongs to that organization; otherwise **External** in Testing (100 test users, authorizations expire after 7 days).
4. Under **Data access**, add `https://www.googleapis.com/auth/gmail.readonly`, and `https://www.googleapis.com/auth/gmail.send` only if mailboxes will send (S06).
5. Create an **OAuth client** of type **Web application**. Add the authorized redirect URI `https://<your origin>/api/v1/mailbox-oauth/google/callback` (and `http://localhost:5310/api/v1/mailbox-oauth/google/callback` in a separate development client). Copy the client ID and secret into `GOOGLE_MAILBOX_CLIENT_ID` and `GOOGLE_MAILBOX_CLIENT_SECRET`.
6. Workspace administrators can block or restrict apps (Admin console, Security, API controls). For a pilot, the administrator can mark the ColdOutbox client ID as **Trusted**. A blocked app shows "An administrator ... blocks ColdOutbox".
7. Set `MAILBOX_PROVIDERS=live`, restart the API and the worker, open **Mailboxes** and connect one mailbox you own before anyone else's.

**External approvals before a public service** (provider-feasibility.md, decisions 1, 2, 5, 6): `gmail.readonly` is a restricted scope. A public multi-customer service needs brand verification, restricted-scope verification with a demonstration video, and an annual CASA security assessment by an authorized lab, paid by the developer. Google also restricts unsolicited commercial mail, so the use case must be justified. An internal pilot does not clear a public service.

## Setting up real Microsoft 365 mailboxes

1. In the **Microsoft Entra admin center**, App registrations, **New registration**. Supported account types: **Accounts in any organizational directory** (multitenant, work or school). Personal Microsoft accounts are not supported in S03.
2. Redirect URI: platform **Web**, `https://<your origin>/api/v1/mailbox-oauth/microsoft/callback`. Use a separate registration for development with `http://localhost:5310/...` (Microsoft suggests `127.0.0.1` for local addresses).
3. **Certificates & secrets**: create a client secret (note its expiry and calendar the renewal). Copy the Application (client) ID and the secret into `MICROSOFT_MAILBOX_CLIENT_ID` and `MICROSOFT_MAILBOX_CLIENT_SECRET`.
4. **API permissions**: Microsoft Graph, delegated: `User.Read`, `Mail.Read`, `offline_access`, and `Mail.Send` only if mailboxes will send (S06). Nothing else.
5. If a tenant does not let users consent to apps, an administrator grants consent for the tenant or approves the request through the admin consent workflow.
6. For a single organization, set `MICROSOFT_MAILBOX_TENANT` to its tenant ID; otherwise keep `organizations`.
7. Set `MAILBOX_PROVIDERS=live`, restart and connect one mailbox you own before anyone else's.

**External approvals** (decision 7): unverified multitenant apps may be blocked from user consent in many tenants. Publisher verification needs a Microsoft AI Cloud Partner Program account and a verified domain. It is free.

## What has not been verified

The automated tests do not cover these provider behaviors, and no live verification of them is recorded here:

- Live consent, token refresh, revocation, sync and sending (`gmail.send`, `Mail.Send`) with real Google and Microsoft accounts, and how each provider treats the Message-ID, In-Reply-To and List-Unsubscribe headers ColdOutbox sets.
- Whether Google accepts PKCE for this web client (ColdOutbox sends it; Google's web server guide documents state but not PKCE). Auth.js and other libraries use PKCE with Google web clients.
- Real Graph throttling and `Retry-After` behaviour, real Gmail history retention, and tenant policies such as conditional access.
- Exchange `proxyAddresses` visibility with `User.Read` in every tenant (aliases may be missing).
