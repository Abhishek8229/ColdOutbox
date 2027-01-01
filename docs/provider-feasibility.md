# Provider feasibility (S01)

**Update (owner decision, 1 January 2027).** The hosted service at <https://coldoutbox.abhishekt.dev> now connects real Google Workspace and Microsoft 365 mailboxes and sends real email, after an explicit user launch. Google verification of the restricted Gmail scopes for public users is not confirmed. Self-hosters must register their own apps, and Google or Microsoft may require verification or admin consent. The record below is unchanged research; its build statuses and "stays simulated" notes describe 2026-12-19.

This is a research record dated 2026-12-19 for stage S01 of the [build sequence](../ARCHITECTURE.md#build-sequence). No mailbox is connected and no provider account was signed in to while writing it. Nothing here authorizes live access, real mail, spending or a cloud setting change. Every statement comes from an official page fetched on 2026-12-19 and listed in [Sources](#sources) by its ID, for example (G2). Text marked **Inference** is our reading, not a provider statement. Provider rules, limits and prices change. Recheck every item before S03 starts and again before the S09 release rehearsal.

Related product rules: PUB in [PRD section 3](../PRD.md#3-decisions-made-after-the-feature-review), [Identity and boundaries between customers](../ARCHITECTURE.md#identity-and-boundaries-between-customers) and [Provider connections](../ARCHITECTURE.md#provider-connections).

## Google sign-in (in use from S01)

### What ColdOutbox uses

- The Google Identity Services (GIS) "Sign in with Google" button in `popup` UX mode with a JavaScript `callback`. In popup mode the credential is returned only to the callback function (G7).
- The browser posts the ID token to the ColdOutbox API. The server verifies it with `verifyIdToken` from Google's maintained `google-auth-library` for Node.js (G2, G30).
- Scopes: only `openid`, `email` and `profile`. Google says the Sign in with Google SDKs request only authentication scopes, and other access must be requested separately (G3). The setup guide says the default scopes are sufficient for authentication and no sensitive scope is needed (G4). The button therefore grants no Gmail access.
- The GIS library must be loaded from `https://accounts.google.com/gsi/client`. Google says self-hosting or an offline copy is not supported (G4). This matters for self-hosted installs and the Content Security Policy.
- S01 status: implemented in S01. The server checks signature, issuer, audience, issue time and expiry through `verifyIdToken`, then a verified email, the subject, the authorized party and a single-use nonce bound to the browser. The sign-in page sends `Cross-Origin-Opener-Policy: same-origin-allow-popups`, the documented Content Security Policy entries and the documented Referrer-Policy values. Automated tests use a local test issuer only. A live check with real Google accounts is a manual step, recorded separately from automated proof in [PROGRESS.md](../PROGRESS.md).

### What the ID token proves and what to verify

A valid ID token proves that Google authenticated a Google Account and issued the token to our client ID. It is not an authorization to read or send mail (G1, G3).

| Claim            | Check                                                                                                                                                                                                 | Source |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| Signature        | Signed by Google's rotating public keys. The library fetches and caches them.                                                                                                                         | G2     |
| `iss`            | Equals `accounts.google.com` or `https://accounts.google.com`.                                                                                                                                        | G2     |
| `aud`            | Equals one of our own client IDs. Prevents tokens issued to another app from being replayed to us.                                                                                                    | G2     |
| `exp`            | Not passed.                                                                                                                                                                                           | G2     |
| `sub`            | The only user identifier. Unique among all Google Accounts and never reused.                                                                                                                          | G2, G3 |
| `email_verified` | Must be true before trusting `email`. Google is authoritative only for `@gmail.com` addresses, or when `email_verified` is true and `hd` is set. Otherwise ownership of the address may have changed. | G2     |
| `nonce`          | Optional GIS field to prevent replay (G7). ColdOutbox should issue a single-use server nonce per attempt and compare it.                                                                              | G7     |

The Node.js `verifyIdToken` call checks the signature, `aud`, `exp` and `iss` (G2). It does not check `nonce` or `email_verified`, so ColdOutbox must check those itself. Do not use `email` as the identifier, because a Google Account can have different addresses over time (G2, G3). Do not use `hd` or the email domain to grant workspace membership, which matches the architecture rule.

**Inference:** The `g_csrf_token` double-submit cookie described in G2 belongs to the POST sent by GIS to a `login_uri`. In popup mode our own code posts the token, so ColdOutbox's own forged-request protection applies.

### Sign-in and authorization are separate

GIS separates the authentication moment from the authorization moment. Data access needs the separate GIS authorization API or OAuth flow, requested later and in context (G1). Google's best practices say to request other permissions separately and only when the user needs them (G3). Revoking the ID token grant does not revoke OAuth scopes, and OAuth revocation does not manage ID token grants (G6).

### Consent screen, verification, testing and cost

- Apps that use only non-sensitive scopes do not have to complete app verification. Brand verification is needed to show the app name and logo (G8). Without it, users see only the app domain (G10).
- Brand verification checks name, logo, URLs and domain ownership. The FAQ estimates 2-3 business days (G9). The branding page says the automated check usually completes in a few minutes, and a passing result must be published within 7 days (G10).
- External production apps need a homepage on a verified domain, a privacy policy on the same domain and authorized domains for every link and origin (G10). Domain ownership is verified in Google Search Console by a project owner or editor (G13).
- Testing status limits an app to 100 listed test users and test authorizations expire after 7 days. Google exempts apps that request only name, email and profile through `openid`, `userinfo.email` and `userinfo.profile`, including Sign in with Google. Those users need not be listed, see no warning and are not subject to 7-day expiry (G11).
- The unverified-app screen and the 100 new-user cap apply to unapproved sensitive or restricted scopes (G11, G13). The cap applies for the lifetime of the project and cannot be reset (G9).
- Google recommends separate projects for development, testing and production (G3).
- Cost: none of the fetched pages documents a charge for Sign in with Google or for brand verification.

### Browser requirements

- **JavaScript origins:** scheme and full hostname only, for example `https://www.example.com`. For local development add both `http://localhost` and `http://localhost:<port>` (G4).
- **Referrer-Policy:** when testing over `http` on localhost, set `no-referrer-when-downgrade`. Otherwise `strict-origin-when-cross-origin` is recommended (G4).
- **Content Security Policy:** if the policy uses these directives, allow `script-src https://accounts.google.com/gsi/client`, `frame-src https://accounts.google.com/gsi/`, `connect-src https://accounts.google.com/gsi/` and `style-src https://accounts.google.com/gsi/style`. A `default-src` fallback needs `https://accounts.google.com/gsi/`. Google advises using the parent path in `connect-src` (G4). A wrong CSP stops the FedCM button from showing (G5).
- **Cross-Origin-Opener-Policy:** with FedCM enabled the browser renders the popup and no change is needed. With FedCM disabled, use `same-origin-allow-popups`, or popups can open blank (G4). `use_fedcm_for_button` defaults to `false` (G7). **Inference:** set `Cross-Origin-Opener-Policy: same-origin-allow-popups` on the sign-in page so both paths work.
- **FedCM and third-party cookies:** Chrome is phasing out third-party cookies and GIS integrates FedCM. Google recommends enabling FedCM for new web apps (G1). The FedCM button flow needs Chrome desktop M125+ or Android M128+ (G7). The Chrome "Third-party sign-in" setting affects One Tap only, not the FedCM button flow (G5). A cross-origin iframe needs `allow="identity-credentials-get"` (G5). ColdOutbox does not plan One Tap or iframes.

### Console warning in popup mode (checked 2026-12-19)

During the manual sign-in test, Chrome logged "Cross-Origin-Opener-Policy policy would block the window.postMessage call." Sign-in still completed. The warning is harmless and needs no change:

- ColdOutbox's sign-in page sends `Cross-Origin-Opener-Policy: same-origin-allow-popups`, the value Google asks for when the popup flow runs without FedCM (G4). The Vite development server and the API send the same header; integration tests assert the API's value.
- Google's own popup pages send a _report-only_ COOP header. Loaded in a browser without an account on 2026-12-19, `accounts.google.com/gsi/select` answered with `Cross-Origin-Opener-Policy-Report-Only: unsafe-none` with a `report-to` group, and the account pages it redirects to answered with `Cross-Origin-Opener-Policy-Report-Only: same-origin`. A report-only policy never blocks anything. Chrome logs what it _would_ block so that Google can collect reports, which is why the wording says "would block".
- Changing ColdOutbox's header cannot remove the warning, because it comes from Google's policy on Google's pages. Relaxing it to `unsafe-none` would weaken isolation for no benefit, and `same-origin` would break the popup (G4).
- Turning on the FedCM button (`use_fedcm_for_button: true`) would remove the popup window, and with it the warning, in recent Chrome (G4, G7). It changes the sign-in interface and needs its own manual test with real accounts, so it stays a later decision and is not made in S01.

### How a user revokes access

- The user removes the app under Google Account "Third-party apps with account access" at `https://myaccount.google.com/permissions` (G6, G26).
- ColdOutbox can call `google.accounts.id.revoke`. The user must consent again on the next visit (G6).
- Google recommends offering disconnection, and revoking all tokens on account deletion (G3).

### Sign-in risks

1. A shared Cloud project is the main risk to sign-in. If the same project later requests unverified Gmail scopes, the FAQ warns the 100-user cap can be exhausted and Google sign-in disabled (G9). See decision 3 below.
2. A Workspace administrator can block sign-in for their users. One setting allows only apps that request basic sign-in data, another blocks all unconfigured third-party apps (G25).
3. Missing `nonce` or `email_verified` checks are easy to miss because the library does not perform them (G2).
4. Browser policy changes (FedCM, cookies, COOP) can break popup sign-in without a code change. Keep a browser test at desktop and phone sizes.

## Gmail mailbox access (planned for S03, not built)

### Separate consent flow

Mailbox access uses the OAuth 2.0 authorization code flow for web server apps, separate from sign-in. Google recommends incremental authorization and requesting scopes in context (G17, G19). Relevant parameters: `access_type=offline` for a refresh token, `include_granted_scopes=true` for incremental grants, a random `state` checked on return, and an exact `redirect_uri` match including scheme, case and trailing slash (G17). The refresh token is returned only on the first authorization (G17). This pass did not confirm PKCE support in Google's web server flow. Recheck in S03.

**Inference:** the account chosen on Google's screen may differ from the signed-in account. ColdOutbox must confirm the connected address after the callback and refuse a personal Gmail sender, per AGENTS.md.

### Scopes and classification

From the Gmail API scopes page (G14):

| Scope                      | Classification | Use for ColdOutbox                                              |
| -------------------------- | -------------- | --------------------------------------------------------------- |
| `gmail.send`               | Sensitive      | Planned. Send only.                                             |
| `gmail.readonly`           | Restricted     | Planned. Read replies and settings.                             |
| `gmail.metadata`           | Restricted     | Narrower data (labels and headers, no body). Same review class. |
| `gmail.compose`            | Restricted     | Drafts and send. Not needed.                                    |
| `gmail.modify`             | Restricted     | Read, compose and send. Broader than needed.                    |
| `https://mail.google.com/` | Restricted     | Only for permanent deletion. Not needed.                        |

No non-restricted scope reads messages. `gmail.metadata` reduces data held but not the review burden. Storing or transmitting restricted data on servers requires a security assessment (G14). Google says using `https://mail.google.com/` only to send over SMTP violates the minimum scope policy (G9).

**Inference:** a send-only mode with `gmail.send` alone would need sensitive scope verification (10 business days in G9, up to 10 days in G16) but no CASA assessment. It cannot detect replies or opt-outs, so it conflicts with the worker rules unless replies are handled outside ColdOutbox.

### Policy obligations relevant to a cold email tool

- **Approved Gmail use cases** include web email clients and productivity tools such as CRM, delayed sending or mail merge (G20).
- **Disallowed** uses include apps that use multiple accounts to bypass Gmail limits or circumvent spam filters, and apps that distribute spam or unsolicited commercial mail. Bulk commercial mail is approved only "as long as the user consented to receive emails" (G20).
- **Minimum permissions:** do not request scopes for features not yet built (G19, G20).
- **Disclosure and consent:** an in-product disclosure must immediately precede the consent request and cannot live only in the privacy policy. Help documentation must explain how users manage and delete their data (G20).
- **Limited Use:** use data only for prominent user-facing features. Transfers are allowed only to provide those features with consent, for security or law. No ads, data brokers or credit decisions. Humans may read data only with documented consent, for security, law, or as aggregated anonymized data (G19, G20).
- **AI:** no training or improving models beyond that user's personalized model (G20). The FAQ repeats this and defines personalized models (G9). Restricted-scope apps must protect against prompt injection (G20).
- **Security:** encrypt user data and OAuth tokens at rest, use HTTPS, keep keys in an HSM or equivalent key management system, follow CASA, and report security incidents to Google (G20).
- **Limited Use statement:** a public statement that use of Google data follows the User Data Policy, including Limited Use, is required (G9, G20).

### Verification, CASA and exceptions

- Restricted scope verification requires a permitted application type, a demonstration video on YouTube (unlisted) showing consent and every scope in use, and a reason why narrower scopes are insufficient (G15). Brand verification must be published first (G10, G15).
- Expected times, not guaranteed: brand 2-3 business days, sensitive 10 business days, restricted 6 weeks (G9). G15 says "several weeks". G13 says some apps need "several months".
- A CASA assessment by an ADA-authorized lab is the final step. Google's Trust and Safety team says when to start (G29). Reverification and reassessment are needed at least every 12 months after the Letter of Assessment date. A new restricted scope may need reassessment (G15). Each annual reassessment is a complete test (G9).
- Assurance levels are AL1 and AL2. Google, not the developer, decides the level from data sensitivity, user count and risk signals (G29, A2). Requirements cover authentication, sessions, access control, TLS, input validation and configuration (A1).
- Cost: Google does not charge for the assessment. The developer pays the assessor at a price they agree (G9). No fetched page publishes a CASA price. The FAQ still mentions a "free tier 2 assessment" and self-scanning, which conflicts with the AL1/AL2 model on G29 and A2. Ask Google which applies.
- Critical or high findings must be fixed to get a Letter of Assessment. Unfixed critical findings can lead to API suspension (G9).
- Exceptions (G12, G15): Personal mode (only the creating account, cannot be shared or converted); a limited audience under 100 users who click through warnings; development and testing projects; service-owned data; Internal user type for a project owned by a Workspace or Cloud Identity organization; and apps an administrator marks as trusted. The User Data Policy says the additional restricted-scope requirements do not apply to an app used only within your own domain (G19).
- In Testing status, Gmail authorizations and refresh tokens expire after 7 days (G11, G18).

### Quotas and charges

- Per project: 1,200,000 quota units per minute. Per user per project: 6,000 units per minute. Exceeding returns `403: User rate limit exceeded`. Use exponential backoff (G21).
- Unit costs include `messages.send` 100, `messages.get` 20 (60 for `full` or `raw`), `messages.list` 5, `history.list` 2, `threads.get` 40 (120 for `full`) and `watch` 100 (G21). The API allows 500 recipients per message (G21).
- Standard Tier is the default, free and "never produces a charge". Since 2026-11-24 a project cannot request more quota without the Scaled Tier or the internal-use exception. From 2027-04-01 limits are enforced (G21, G22).
- The Scaled Tier needs a billing account. From 2027-04-01 Gmail REST requests above a daily allowance per billing account (70,000,000 Light, 10,000,000 Medium, 1,000,000 Premium) cost $0.10, $0.20 or $0.50 per 1,000 requests (G23).
- From 2027-02-01 "external AI agents or similar access tools" must use Workspace MCP servers or `gwscli`, and direct REST use by them is limited to Standard Tier quotas (G22). Whether ColdOutbox's optional AI features count is unresolved. The Workspace AI Tools Addendum could not be read (see [Sources](#sources)).

**Inference:** at the planned test size (about 24,000 messages over months across nine mailboxes, or up to 36,000 if every campaign uses two follow-ups), the Standard Tier is enough and the Gmail API should cost nothing. Pub/Sub, if used, has its own pricing, not reviewed here (G27).

### Workspace administrator controls

- Administrators can mark an app Trusted, Specific Google data, Limited or Blocked per organizational unit (G25).
- Setting Gmail to Restricted stops untrusted apps and revokes their tokens. All planned Gmail scopes, including `gmail.send` and `gmail.readonly`, are on the high-risk list that admins can block separately (G25).
- Unconfigured-app settings can allow all apps, allow basic sign-in only or block all third-party apps (G25).
- After an admin restriction, token refresh fails with `admin_policy_enforced` (G18).

### Sending limits for Google Workspace accounts

From G24, applied over a rolling 24 hours and subject to change without notice:

| Limit                                          | Value                                                            |
| ---------------------------------------------- | ---------------------------------------------------------------- |
| Messages per user per day                      | 2,000. 1,500 for mail merge. 500 for trial accounts.             |
| Total recipients per day                       | 10,000. 1,500 for mail merge.                                    |
| External recipients per day                    | 3,000                                                            |
| Unique recipients per day                      | 3,000, of which 2,000 external. 500 external for trial accounts. |
| Recipients per message sent with the Gmail API | 500                                                              |

Exceeding a limit can block sending for up to 24 hours. Trial limits rise only after the domain has paid at least $100 USD in total, and the increase can take up to 75 days. Accounts that send spam can be permanently restricted (G24).

### Gmail revocation and token lifetime

- Users remove access in their Google Account (G6, G26). Removing access does not delete data the app already holds. The user may need to ask the developer to delete it (G26). Users may grant time-limited access (G26).
- A refresh token stops working when revoked, unused for six months, after a password change if it carries Gmail scopes, after time-based access ends, or after an admin restriction. Each Google Account has a limit of 100 refresh tokens per client ID, and the oldest is silently invalidated (G18).
- Google's best practices point to the web server guide for server-side token revocation (G3). That section was not reviewed in this pass.

### Push and history sync

- `watch` sends changes through Cloud Pub/Sub. Renew it at least every 7 days. Google recommends daily. Gmail needs publish rights on the topic. Each watched user is limited to one notification per second. Notifications can be delayed or dropped, so keep periodic `history.list` polling (G27).
- History records are typically available for at least a week, sometimes much less. An expired start position returns HTTP 404 and requires a full sync (G28).
- **Inference:** polling `history.list` avoids a Pub/Sub dependency for self-hosters. Treat push as an optimization.

### Gmail risks and open questions

1. The use case may not pass review. Google disallows unsolicited commercial mail and allows bulk commercial mail only with consent to receive (G20). A cold outreach tool must show reviewers how it limits use to permitted outreach.
2. Several mailboxes on several domains could look like using multiple accounts to bypass limits (G20). Pacing must respect each mailbox's own limits, never route around them.
3. Sending AI drafts or replies to an outside model provider is a transfer under Limited Use. It needs consent, a prominent feature, a no-training guarantee and prompt-injection protection (G19, G20).
4. CASA cost, level and timing are unknown until Google assigns them (G9, G29).
5. Whether Gmail counts API sends as "mail merge" for the lower 1,500 limits is not documented (G24).

## Microsoft mailbox access (planned for S03, not built)

Microsoft is a mail provider only, never a ColdOutbox login method (PRD PUB). A Microsoft ID token or `/me` result may confirm which mailbox was connected. It must never create a ColdOutbox session.

### Flow and permissions

- Use the authorization code flow with PKCE (`code_challenge_method=S256`). Microsoft recommends PKCE for all app types, public and confidential, and requires it for single-page apps. A confidential web app redeems the code with a client secret or a certificate credential. `state` protects against forged requests (M1).
- Register the redirect as the **Web** platform, because the server holds the tokens (M10). Tokens sent to an `spa` redirect expire after 24 hours (M1, M4).

| Delegated permission | What it allows                                                                                                             | Admin consent required | Personal accounts |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------- | ---------------------- | ----------------- |
| `Mail.Read`          | Read the signed-in user's mailbox                                                                                          | No                     | Yes               |
| `Mail.ReadBasic`     | Read mail except body, preview, attachments and extended properties                                                        | No                     | Yes               |
| `Mail.Send`          | Send as the user. Saves to Sent Items without a write permission.                                                          | No                     | Yes               |
| `User.Read`          | Sign in and read the user's profile                                                                                        | No                     | Yes               |
| `offline_access`     | Refresh tokens ("Maintain access to data you have given it access to"). Must be requested explicitly on the v2.0 endpoint. | Not stated in M3       | Not stated in M3  |

Sources: M2 for mail and user permissions, M3 for `offline_access`. **Inference:** `Mail.ReadBasic` covers metadata-first sync. `Mail.Read` is still needed to read reply bodies for opt-out checks. Requesting `Mail.Read` only when body access is granted for that mailbox fits the architecture rule.

### Consent and publisher verification

- By default, users can consent to permissions that do not need admin consent, including mailbox access. Microsoft recommends that admins allow user consent only for apps from verified publishers. The built-in `microsoft-user-default-low` policy allows only verified publishers and permissions classified as low impact (M5).
- Apps that require user assignment always need admin consent (M5).
- With risk-based step-up consent enabled, users cannot consent to most multitenant apps registered after 2020-11-08 that are not publisher verified and request more than basic sign-in and profile (M7).
- Publisher verification needs a verified Microsoft AI Cloud Partner Program account, an app registered with a Microsoft Entra work or school account, and a publisher domain that is not `*.onmicrosoft.com`. Microsoft charges nothing for it (M7).
- The admin consent workflow lets users request approval. A Global Administrator enables it and designated reviewers decide (M6).

### Account types, endpoints and registration

- `common` accepts work or school and personal accounts, `organizations` work or school only and `consumers` personal accounts only. A tenant ID restricts sign-in to one tenant (M1, M8).
- Supporting both account types uses `signInAudience` `AzureADandPersonalMicrosoftAccount`. That allows at most 100 redirect URIs, no query parameters in redirect URIs and two client secrets (M9, M10).
- Redirect URIs must use `https`, except `http` for localhost during development. They are case-sensitive. Microsoft suggests `127.0.0.1` over `localhost`. Keep development redirect URIs in a separate registration (M10).

### Limits and charges

- Outlook limits per app and mailbox pair: 10,000 API requests in 10 minutes, four concurrent requests and 150 MB of uploads in 5 minutes (M11).
- Graph mail APIs are not metered. The only listed metered API is SharePoint and OneDrive `assignSensitivityLabel` (M12).
- Exchange Online sending limits for the Microsoft 365 business and enterprise plans (M13):

| Limit                                  | Value                                              |
| -------------------------------------- | -------------------------------------------------- |
| Recipient rate limit                   | 10,000 recipients per day                          |
| Message rate limit                     | 30 messages per minute                             |
| Recipients per message                 | Customizable up to 1,000                           |
| Tenant external recipient rate limit   | Depends on licenses. Trial tenants: 5,000 per day. |
| Sending from `onmicrosoft.com` domains | 100 external recipients per organization per day   |

Microsoft says customers who need legitimate bulk commercial email should use specialist providers (M13). Bulk email "isn't a supported use of the service" and is permitted only on a best-effort basis. Accounts that exceed undisclosed spam or volume thresholds are blocked from sending (M14). No fetched page documented sending limits for personal Outlook.com accounts.

### Microsoft APIs Terms of Use

Relevant points (M15):

- Request only the minimum data and permissions. Do not scrape or copy data except as needed for the intended scenario. Do not circumvent limits or technical restrictions.
- Use email APIs only to sync or back up mail, calendar and contacts, unless customers expressly grant other use permissions. **Inference:** sending needs a clear, specific customer permission recorded at connection.
- No use of API data for advertising or marketing targeting. No reselling or sublicensing of API data.
- Microsoft may filter spam, monitor, audit, and request up to two full-feature accounts of the app. Vulnerabilities and breaches go to the Microsoft Security Response Center.
- Delete data when a user leaves the app, keep a privacy statement as protective as Microsoft's, and link `https://account.live.com/consent/Manage` or `https://myapps.microsoft.com` for revoking consent.
- Microsoft may change the APIs, add fees or terminate access at any time.

### Microsoft revocation and token lifetime

- Users revoke through the pages listed in the terms (M15). Admins review and revoke admin-consented permissions under Enterprise apps, Permissions. User-consented grants are revoked with Microsoft Graph or PowerShell, not the portal (M16).
- Refresh token lifetime is not configurable. It is 90 days for member users of a confidential client and 24 hours for single-page apps. Each use returns a new refresh token, and the old one must be deleted securely (M4). Access tokens last about one hour (M3).
- A user changing their password does not revoke a confidential client's refresh token. User or admin revocation of all refresh tokens does (M4). ColdOutbox must handle refresh failure at any time (M1, M4).

### Microsoft risks

1. Unverified multitenant apps may be blocked from user consent in many tenants (M5, M7). Publisher verification needs a partner account that a solo self-hoster may not have.
2. Microsoft discourages bulk sending from Exchange Online and blocks at undisclosed thresholds (M13, M14). Consumer Outlook.com limits are undocumented here.
3. The email API terms default to sync and backup (M15). Sending needs explicit, recorded customer permission.

## Google Postmaster Tools (S10)

Rechecked 2026-12-21 against the [v2 reference](https://developers.google.com/workspace/gmail/postmaster/reference/rest), its [discovery document](https://gmailpostmastertools.googleapis.com/$discovery/rest?version=v2) (revision 20261221) and the [dashboards help page](https://support.google.com/mail/answer/14668346). Content was rephrased for compliance with licensing restrictions.

- **Scopes are split by purpose.** `domains.domainStats.query` accepts `postmaster.traffic.readonly` (read traffic metrics) or the full `postmaster` scope. `domains.list` and `domains.get` (domain metadata and verification state) accept only `postmaster.domain` or `postmaster`, and `postmaster.domain` also allows adding, verifying and deleting domains. ColdOutbox asks for `postmaster.traffic.readonly` plus `openid email`, and reads its own sending domains instead of listing the account's domains.
- **Data.** Daily or whole-period values per domain for standard metrics: spam rate, delivery error rate and count (filterable by `error_type` reject or temp_fail and a named `error_reason`), authentication success, TLS rates and feedback-loop metrics. Values come only for dates with data. Google's guide says statistics appear only for domains sending to at least 50 users a day, and the help page says low-volume days may be left out for privacy, data is usually updated within 24 hours and dates are UTC. The reference does not state whether rates are fractions or percentages; ColdOutbox treats them as fractions from 0 to 1 (as v1 did) and refuses values above 1 until live verification.
- **Access.** Google returns `PERMISSION_DENIED` for a domain the user cannot read. Domain verification is a DNS record the domain owner adds in Postmaster Tools; ColdOutbox never does it.
- **Not checked.** The scope's sensitivity class and verification needs for a public app, API quotas and charges, and the exact error bodies. Record them with the first authorized live test.

## Comparison table

| Item                   | Google sign-in                                                 | Gmail access                                                                          | Microsoft mail access                                                                 |
| ---------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Permissions            | `openid`, `email`, `profile`                                   | `gmail.send` (sensitive), `gmail.readonly` (restricted)                               | Delegated `Mail.Read` or `Mail.ReadBasic`, `Mail.Send`, `User.Read`, `offline_access` |
| Consent                | User, per Cloud project                                        | User, separate in-context flow. Workspace admin can block.                            | User where tenant policy allows. Otherwise admin consent or approval workflow.        |
| Review or verification | Brand verification for name and logo only                      | Brand, then restricted scope verification and annual CASA unless an exception applies | Publisher verification recommended. Strongly affects user consent.                    |
| Likely cost            | No charge documented                                           | Standard Tier API use free. CASA assessor fee paid by developer, amount unknown.      | Graph mail not metered. Publisher verification free.                                  |
| Revocation             | Google Account permissions page or `google.accounts.id.revoke` | Google Account, admin restriction, token expiry rules                                 | `account.live.com/consent/Manage`, `myapps.microsoft.com`, admin Enterprise apps      |
| S01 status             | Implemented. Automated proof uses a local test issuer.         | Not built. S03.                                                                       | Not built. S03.                                                                       |

## Unresolved risks and decisions for the owner

1. **Restricted review of the cold email use case (S03).** Decide whether to apply for `gmail.readonly` on the public service at all, given that Google disallows unsolicited commercial mail (G20). Until it is approved, the public Gmail path stays simulated.
2. **CASA cost and timing (S03, then S09).** Get Google's assigned assurance level and quotes from authorized labs before committing to public Gmail reading. Budget for an annual full reassessment (G9, G15).
3. **Separate Cloud projects for sign-in and mailbox access (S03).** Keep the sign-in project at basic scopes so a Gmail review or user cap cannot disable Google sign-in (G9). Confirm this is allowed for one brand (G3).
4. **Self-hosting operators need their own registrations (S09).** Each operator needs a Google Cloud project and Microsoft app registration. An operator in one Workspace organization may use Internal user type or admin trust and avoid verification (G12, G19). A public multi-customer operator cannot.
5. **Founder pilot mailboxes (S03).** Check whether the nine planned mailboxes belong to one Workspace organization. If so, Internal or admin-trusted setup avoids the 7-day test expiry (G11, G12). An internal pilot does not clear the public product.
6. **Workspace admin allowlisting (S03).** Write admin instructions for trusting the ColdOutbox client ID, and show a clear message when `admin_policy_enforced` appears (G18, G25).
7. **Microsoft tenant admin consent and publisher verification (S03).** Decide whether the public service obtains a partner account for publisher verification. Document admin consent for tenants that disable user consent (M5, M6, M7).
8. **Sending limits and permission (S06).** Configure per-mailbox budgets below Google (G24) and Exchange (M13) limits, never pool them across mailboxes, and record the customer's explicit sending permission for Microsoft (M15).
9. **AI data path (S07, S08).** Decide whether mailbox text may be sent to an outside model at all. If yes, meet Limited Use, no-training and prompt-injection rules (G9, G20). Read the Workspace AI Tools Addendum and decide whether the MCP requirement from 2027-02-01 applies (G22).
10. **Gmail quota tier after 2027-04-01 (S09).** Confirm the public service stays within Standard Tier quotas. If not, the Scaled Tier needs a billing account and has per-request charges (G22, G23).
11. **Outlook.com consumer accounts (S03).** Sending limits for personal Microsoft accounts are not documented in these sources. Decide whether to support them before S03 tests.
12. **Postmaster Tools for the public service (S10).** Confirm with Google whether `postmaster.traffic.readonly` needs app verification, use a Cloud project and OAuth client of its own, and run one authorized live test (consent, a verified domain, an unverified one, revocation) before setting `POSTMASTER_TOOLS=live`.

## Sources

All pages accessed 2026-12-19.

### Google

- G1: [Sign in with Google overview](https://developers.google.com/identity/gsi/web/guides/overview)
- G2: [Verify the Google ID token on your server side](https://developers.google.com/identity/gsi/web/guides/verify-google-id-token)
- G3: [Best Practices for Implementing Sign in with Google](https://developers.google.com/identity/siwg/best-practices)
- G4: [Get your Google API client ID (setup, CSP, COOP)](https://developers.google.com/identity/gsi/web/guides/get-google-api-clientid)
- G5: [Migrate to FedCM](https://developers.google.com/identity/gsi/web/guides/fedcm-migration)
- G6: [Revoke ID tokens](https://developers.google.com/identity/gsi/web/guides/revoke)
- G7: [Sign In With Google JavaScript API reference](https://developers.google.com/identity/gsi/web/reference/js-reference)
- G8: [OAuth App Verification Help Center](https://support.google.com/cloud/answer/13463073)
- G9: [OAuth App Verification FAQ](https://support.google.com/cloud/answer/13463817)
- G10: [Manage OAuth App Branding](https://support.google.com/cloud/answer/15549049)
- G11: [Manage App Audience](https://support.google.com/cloud/answer/15549945)
- G12: [When is verification not needed](https://support.google.com/cloud/answer/13464323)
- G13: [Unverified apps](https://support.google.com/cloud/answer/7454865)
- G14: [Choose Gmail API scopes](https://developers.google.com/workspace/gmail/api/auth/scopes)
- G15: [Restricted scope verification](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification)
- G16: [Sensitive scope verification](https://developers.google.com/identity/protocols/oauth2/production-readiness/sensitive-scope-verification)
- G17: [Using OAuth 2.0 for Web Server Applications](https://developers.google.com/identity/protocols/oauth2/web-server)
- G18: [Using OAuth 2.0 to Access Google APIs](https://developers.google.com/identity/protocols/oauth2)
- G19: [Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy)
- G20: [Google Workspace user data and developer policy](https://developers.google.com/workspace/workspace-api-user-data-developer-policy)
- G21: [Gmail API usage limits](https://developers.google.com/workspace/gmail/api/reference/quota)
- G22: [Usage tiers and quotas for Google Workspace APIs and MCP servers](https://developers.google.com/workspace/guides/quota-usage-tiers)
- G23: [Google Workspace API and MCP server pricing and billing tiers](https://developers.google.com/workspace/guides/quota-pricing)
- G24: [Gmail sending limits in Google Workspace](https://knowledge.workspace.google.com/admin/gmail/gmail-sending-limits-in-google-workspace) (redirected from `support.google.com/a/answer/166852`)
- G25: [Control which apps access Google Workspace data](https://knowledge.workspace.google.com/admin/apps/control-which-apps-access-google-workspace-data) (redirected from `support.google.com/a/answer/7281227`)
- G26: [Share some access to your Google Account data with apps from other developers](https://support.google.com/accounts/answer/3466521)
- G27: [Configure push notifications with the Gmail API](https://developers.google.com/workspace/gmail/api/guides/push)
- G28: [Synchronize clients with Gmail](https://developers.google.com/workspace/gmail/api/guides/sync)
- G29: [Security Assessment](https://support.google.com/cloud/answer/13465431)
- G30: [Google Auth Library for Node.js reference](https://docs.cloud.google.com/nodejs/docs/reference/google-auth-library/latest) (redirected from `cloud.google.com`)

### App Defense Alliance

- A1: [CASA overview](https://www.appdefensealliance.org/standards/casa) (redirected from `appdefensealliance.dev/casa`)
- A2: [CASA assurance levels](https://appdefensealliance.dev/casa/casa-tiering)

### Microsoft

- M1: [Microsoft identity platform and OAuth 2.0 authorization code flow](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow)
- M2: [Microsoft Graph permissions reference](https://learn.microsoft.com/en-us/graph/permissions-reference)
- M3: [Scopes and permissions in the Microsoft identity platform](https://learn.microsoft.com/en-us/entra/identity-platform/scopes-oidc)
- M4: [Refresh tokens in the Microsoft identity platform](https://learn.microsoft.com/en-us/entra/identity-platform/refresh-tokens)
- M5: [Configure how users consent to applications](https://learn.microsoft.com/en-us/entra/identity/enterprise-apps/configure-user-consent)
- M6: [Configure the admin consent workflow](https://learn.microsoft.com/en-us/entra/identity/enterprise-apps/configure-admin-consent-workflow)
- M7: [Publisher verification overview](https://learn.microsoft.com/en-us/entra/identity-platform/publisher-verification-overview)
- M8: [OAuth 2.0 and OpenID Connect protocols on the Microsoft identity platform](https://learn.microsoft.com/en-us/entra/identity-platform/v2-protocols)
- M9: [Validation differences by supported account types](https://learn.microsoft.com/en-us/entra/identity-platform/supported-accounts-validation)
- M10: [Redirect URI (reply URL) best practices and limitations](https://learn.microsoft.com/en-us/entra/identity-platform/reply-url)
- M11: [Microsoft Graph service-specific throttling limits](https://learn.microsoft.com/en-us/graph/throttling-limits)
- M12: [Metered APIs and services in Microsoft Graph](https://learn.microsoft.com/en-us/graph/metered-api-list)
- M13: [Exchange Online limits](https://learn.microsoft.com/en-us/office365/servicedescriptions/exchange-online-service-description/exchange-online-limits)
- M14: [Outbound spam protection](https://learn.microsoft.com/en-us/defender-office-365/outbound-spam-protection-about)
- M15: [Microsoft APIs Terms of Use](https://learn.microsoft.com/en-us/legal/microsoft-apis/terms-of-use)
- M16: [Review permissions granted to enterprise applications](https://learn.microsoft.com/en-us/entra/identity/enterprise-apps/manage-application-permissions)

### Pages that could not be used

- `https://workspace.google.com/terms/ai-tools` (Workspace AI Tools Addendum): the fetch returned only page form text, not the terms. Its content is not summarized here.
- `https://www.appdefensealliance.org/standards/casa/certify` (CASA certification steps): HTTP 404.
