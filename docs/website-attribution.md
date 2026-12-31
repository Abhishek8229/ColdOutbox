# Website attribution and Simple Analytics

Optional and off by default. Neither feature tracks email opens or clicks,
identifies a recipient or decides whether a message is sent.

This is a narrow exception to the rule against analytics parameters (owner
decision, 27 December 2026): only a direct website link with a static code that
names the sending mailbox is allowed. Still prohibited: per-recipient
identifiers, email addresses, lead IDs or tokens in links, open tracking,
pixels, click-tracking redirects, shortened links, hidden content and any other
analytics parameter.

## Mailbox website links (Mailboxes)

**Inbox health, Mailboxes.** Each mailbox has a compact **Website attribution**
switch, off for every mailbox until an owner turns it on and saves the
mailbox's own link, for example:

| Mailbox   | Link                                |
| --------- | ----------------------------------- |
| Mailbox 1 | `https://portfolio.example/?ref=m1` |
| Mailbox 2 | `https://portfolio.example/?ref=m2` |

The link is checked in the browser and again on the server. It must:

- start with `https://`, with no user name, password or port;
- point to a public website name, not an IP address, a local name, a
  shortener, a link-in-bio service or a redirect path;
- point to the workspace website when one is set in Workspace settings;
- carry exactly one `ref` parameter and no other parameter or `#` part;
- use a code of 1 to 32 lower-case letters, digits or hyphens that no other
  mailbox in the workspace uses (checked for the whole workspace, so a code
  always means one mailbox in the analytics);
- be the same for everyone: no placeholders, braces or email addresses.

The code is stored with the mailbox's existing attribution code, so there is
one source of truth: changing the code in Workspace settings changes the link.
**Edit** changes the link; **Disable** turns it off without disconnecting the
mailbox, and the link is kept for later. Setting up a link never turns
attribution on for a campaign.

## Campaigns

**Campaigns, Step 4, Structure and sequence.** Above the structure cards,
**Use mailbox-specific website attribution** appears when a chosen mailbox has
a link (or the campaign already uses it). It is off for every new campaign and
is saved with the campaign. It can be turned on only when every chosen mailbox
has its own link; otherwise the missing mailboxes are named with a link to
Mailboxes. No mailbox ever falls back to another mailbox's link.

When it is on:

- Every structure card and preview shows the structure with
  `{{portfolio_link}}` in wording that fits it (for example "My portfolio:
  {{portfolio_link}}" for the short recruiter introduction). Only the initial
  email changes; follow-ups keep their text but may use the placeholder.
- The campaign's own copy of the chosen structure gets the sentence once.
  Turning the option off removes exactly that sentence and keeps every other
  edit; a sentence the person reworded stays. Library and saved structures
  never change, and "Also save to my structures" saves without the added
  sentence.
- For your own structures, an editable suggested sentence can be added.
  Manual drafts have **Insert website link** at the cursor.
- Drafts written before keep their text. Nothing is rewritten or regenerated.
- The first email needs the link. A draft without it (for example one written
  before) is incomplete and waits until the placeholder is added or the option
  is turned off.

## How the right link reaches each person

`{{portfolio_link}}` is filled during the campaign evaluation, the same one
that serves previews, the checks, approvals, launch and the worker, from the
mailbox that actually sends that person's message (the stable equal
assignment; a person with a campaign message keeps their mailbox). With 71
people and two mailboxes, the 36 people of Mailbox A get `ref=m1` and the 35
of Mailbox B get `ref=m2`. The distribution tables in Steps 3, 4 and 5 show
each mailbox's link next to its recipients (and daily limit in Step 5).

The filled link is part of the message text, so the approval fingerprint
covers it. A changed sender, a changed link or switching the option returns
only the affected drafts for approval, in every approval mode; a draft back to exactly the approved
text counts as approved again. A placeholder without the sender's own link (the
option is off, or the mailbox has no link) makes the draft incomplete, so it
cannot be approved or sent. Another mailbox's link (a `ref` link to a
configured website that is not the sender's own) or the link twice are also
problems to fix.

Just before sending, the worker checks the stored approved text once more: no
placeholder left, the mailbox's own link at most once and no other mailbox's
link. Otherwise the message is held (`website_link_changed`). Nothing is
substituted at send time and nothing is resent. Campaign messages are sent as
the approved plain text, without an HTML part.

## Writers

**External AI.** With the option on, the prompt keeps the structure's
placeholder and says: include the literal placeholder `{{portfolio_link}}`
exactly once in the initial email, integrate it naturally, do not replace it
with a URL, invent a website or change it. No link or code is shared. Imported
answers are checked per person: a missing, repeated, changed (`{portfolio_link}`,
`{{website_link}}`) or invented (`?ref=` link) placeholder is reported for that
person, while the other drafts of the answer are imported.

**Built-in AI.** The same instruction is added and the answer is refused unless
the initial email has the placeholder exactly once. An earlier email shown to
the writer has its filled link replaced by the placeholder.

## Compose emails

Compose keeps its own workspace setting in **Workspace settings, Website
attribution**. It applies only when that setting is on **and** the sending
mailbox's own link is on. A mention of the website alone (no path or query)
then links to exactly that mailbox's link in the HTML part; anything else stays
as written, and the preview lists every link. A link carrying another mailbox's
code stops the email. Campaigns do not rewrite text; they use the mailbox links
above.

When the workspace website changes, a mailbox link to the old site is not used
by campaigns or Compose until it is edited and saved again.

## Simple Analytics

The server's operator allows it with `WEBSITE_ANALYTICS=live` (and
`MAILBOX_TOKEN_KEYS`, which seal each workspace's API key).
`WEBSITE_ANALYTICS=simulated` uses synthetic numbers for development only.

ColdOutbox needs Stats API access to that website. It does not check which
subscription the account has: any API key that can read the website through the
Stats API works. At the time of writing, Simple Analytics includes no APIs in
its free tier, and creating a key needs a trial or subscription with API access
([pricing](https://www.simpleanalytics.com/pricing),
[API keys](https://docs.simpleanalytics.com/api/authenticate)). A website that
must show the
[Simple Analytics badge](https://docs.simpleanalytics.com/free-plan-badge) and
does not is locked out of the API until the badge is back.

An owner then connects the workspace's own Simple Analytics website in the same
settings: the website name as Simple Analytics shows it, an API key
(`sa_api_key_.`, from Simple Analytics account settings) and, optionally, the
exact names of events the website already sends. ColdOutbox checks the key with
one small request before saving it. The key is stored encrypted and never
returned.

ColdOutbox reads the Stats API at `https://simpleanalytics.com/<website>.json`
only: daily pageviews for the last 180 days for the whole site (unfiltered) and
for each mailbox code, and event totals for 7, 14, 30 and 90 days. Events must be
sent by the website itself. A manual refresh needs the permission to run checks
(owners and operators), is paused by maintenance and quarantine like other paid
calls, and is accepted at most every five minutes. A failure keeps the last
numbers and says so; disconnecting deletes the key and the cached counts.

A refused request is reported as one of: the key is wrong, the key has no access
to the website, the subscription has no API access, the badge is missing, the
website was not found, too many requests (including Simple Analytics' temporary
block after repeated wrong keys), unavailable, or an unreadable answer. Simple
Analytics documents no separate answer for a subscription without API access, so
that case, or an expired trial, may show as no access to the website.

### How a code is counted

No change is needed on the website for visits. Simple Analytics' documentation
describes `?ref=<code>` in two ways: as the
[UTM source](https://docs.simpleanalytics.com/api/export-data-points) and as a
value that
[replaces the referrer](https://docs.simpleanalytics.com/how-to-use-query-parameters).
ColdOutbox asks for a code with the `utm_source` filter. Only when that finds
nothing in the whole period does it ask with the `referrer` filter and use that
answer instead. The two are never added, so a visit is not counted twice. This
has not been checked against a live account.

- A count covers pageviews that carried the code, normally the landing page.
  Later pages without `?ref=` are not counted for the mailbox.
- Visits are not recorded with the code if the website's script uses
  `strict-utm` or ignores the referrer or UTM metrics, and browsers with Do Not
  Track are by default not counted at all.
- Do not use a site name such as `google` or `linkedin` as a code: the referrer
  filter could then match ordinary visits from that site.
  Results, **Mailboxes and domains**, shows the numbers per mailbox and domain for
  7, 14, 30 or 90 days next to sending, replies, bounces, opt-outs and the latest
  placement test. Visits are website visits, not clicks or people: scanners,
  repeat visits, forwarding and privacy blockers change them, and no click rate
  is computed. They are an indirect signal and never prove inbox placement.
  Notes are advice only and never pause a campaign.
