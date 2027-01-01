# Free trial, drafting units and one-time purchases

S08 adds hosted AI drafts paid with ColdOutbox drafting units, the free trial (TRY), the operator's budget protection (BUD), one-time purchases (PAY) and the remaining personal-key rules (KEY). Requirements are in [PRD.md](../PRD.md) and the design in [ARCHITECTURE.md](../ARCHITECTURE.md#ai-and-credits).

**Everything here is off by default, and off on the hosted service.** Writing by hand, editing, pasting text from another tool and using the workspace's own Wiro key never need a trial, a unit or a payment. Nothing in S08 was tested against a live Wiro account, a live Razorpay account or real money.

**Superseded in part (final revamp, after S10).** The owner is discontinuing the hosted AI monetization model, and the purchasing interface was removed on purpose together with the standalone **Writing and AI** page. In the browser:

- Removed: the **Credits and purchases** screen, buying packs, orders and receipts, claiming the free trial, the usage history and **Close and return the unit**.
- Kept: the drafting-unit balance beside the avatar in the top bar for people who may see credits, and the payer choice shown before a Built-in AI draft.
- Unchanged on the server (legacy backend): the trial, ledger, budget, checkout, order and payment-notice endpoints, the worker's accounting and the `HOSTED_AI`, `TRIAL_GRANTS` and `PAYMENTS` settings, all still off by default.

Billing has not been removed, and no provider-independent replacement for hosted AI has been built; both are future decisions. The rest of this guide describes S08 as it was built.

## Who pays

Before an AI draft is written, the draft panel (and the batch dialog in **Approvals**) shows each way to pay, what one draft costs and what information leaves ColdOutbox:

| Payer                                              | Who pays                                      | Uses units         |
| -------------------------------------------------- | --------------------------------------------- | ------------------ |
| Local simulation (`AI_DRAFTS=simulated`)           | Nobody; development only                      | No                 |
| Your own Wiro key (`AI_DRAFTS=live`)               | The workspace's own Wiro account              | No                 |
| Free trial drafts (`HOSTED_AI`, `TRIAL_GRANTS=on`) | ColdOutbox, from the separate trial allowance | 1 per usable draft |
| Purchased drafting units (`HOSTED_AI`, `PAYMENTS`) | ColdOutbox, prepaid by the workspace          | 1 per usable draft |

A request names one payer and never moves to another. A refused or removed key fails the request; it never falls back to the trial, purchased units or the operator's account. Reply-label suggestions and company research never spend units.

## Counting units

- One usable new draft uses one unit. **Write again with AI** uses another one and says so first.
- The unit is reserved when the request is accepted and used in the same database transaction that saves the draft.
- A failed, empty or rejected answer (the S07 output checks) returns the unit.
- An unknown outcome (a crash or lost answer after the request may have reached the provider) keeps the unit reserved and is never sent again. **Read the result again** asks the provider for the saved task's result only. An owner can **Close and return the unit**; the reserved maximum cost then counts as spent on the operator's budget.
- Balances can never go negative: every change is one entry in an append-only ledger with a unique key (`reserve:<task>`, `consume:<task>`, `release:<task>`, `purchase:<order>`, `refund:<refund>`, …), under a row lock.

**Credits and purchases** (under **Writing and AI**, both removed in the final revamp) showed the trial and purchased balances (left, in progress, used, held in a dispute), hosted requests in progress and the usage history. Owners and operators see balances and spend units; reviewers and viewers never spend. Only owners claim the trial, buy packs, see receipts and close held requests.

## The free trial

Ten successful hosted drafts, claimed by a workspace owner:

- **Once per Google identity**, for good: the SHA-256 of the Google issuer and subject is unique. Signing in again or creating another workspace does not renew it.
- **One account per network**: the client address is taken only through `TRUST_PROXY`, normalized (IPv4 as itself, IPv6 as its /64, mapped IPv4 as IPv4) and stored as an HMAC-SHA-256 digest with `TRIAL_NETWORK_KEY`. The address itself is never stored. The digest is erased after `TRIAL_NETWORK_RETENTION_DAYS` (default 90) by the worker each hour; the grant stays. A person on a shared network is told the trial was used from their network, without learning who, and keeps free manual use.
- Both keys are unique in the database, so simultaneous requests create at most one grant. The check for another person's grant runs in an owner-owned function that returns only a code.
- **Funding first**: a grant commits ten times `HOSTED_AI_MAX_COST_USD` from `TRIAL_ALLOWANCE_USD`. When the uncommitted allowance cannot cover another ten drafts, or the maximum cost is unknown, no grant is made and the screen says so.

After the trial, the screen lists the free ways to continue: write by hand, paste text, use your own key, or buy units when purchases are offered.

## The operator's budget

The operator's Wiro balance is personal and limited. Hosted spending is capped independently of user units:

- `HOSTED_AI_TOTAL_LIMIT_USD` (all hosted spending, ever), `HOSTED_AI_DAILY_LIMIT_USD` (per UTC day), `HOSTED_AI_USER_DAILY_DRAFTS` (per person per day, across workspaces) and `HOSTED_AI_CONCURRENCY` (requests at once). The defaults allow no spending at all.
- `TRIAL_ALLOWANCE_USD` must cover at least one trial and fit inside the total limit. Money promised to granted trials is never used for purchased units.
- With `HOSTED_AI=live`, `HOSTED_AI_OPERATOR_BALANCE_USD` and `HOSTED_AI_RESERVE_USD` are required, and the total limit plus the reserve must fit in the declared balance. For example, with a balance of 25 and a reserve of 20, the total limit is at most 5. `HOSTED_AI=live` also needs `HOSTED_AI_APPROVED=true`, `WIRO_OPERATOR_KEY` and `WIRO_MODEL`.
- Each hosted request reserves the maximum cost when accepted and takes a concurrent slot just before the provider is called. The actual cost Wiro reports is recorded on the budget, apart from user units. A cost above the maximum pauses hosted AI until the operator checks the account and runs `pnpm ai:budget --resume` (needs `DATABASE_MIGRATION_URL`).
- `AI_EMERGENCY_STOP=true` stops every new AI request (hosted and personal keys); results already requested are still read, never requested again.
- `pnpm ai:budget` prints installation-wide sums only. The budget tables are closed to the runtime role; the API and worker reach them through fixed owner-owned functions.
- ColdOutbox never buys or tops up provider credits, and units are not Wiro credits.

## One-time purchases

Owners bought a pack under **Credits and purchases** (removed in the final revamp; the checkout endpoints remain). The server fixes the pack, units, amount (integer minor units) and currency from `CREDIT_PACKS`; the browser only names a pack. No pack or price is built in. The values in `.env.example` are simulator placeholders.

1. **Checkout**: one order per request (repeated clicks reuse it), a hosted payment page at the provider (Razorpay Payment Links, or the local simulator), and the disclosure of payer, beneficiary workspace, terms and refunds. No card or bank details reach ColdOutbox.
2. **Confirmation**: units are added only after ColdOutbox reads the checkout from the provider, server to server, and finds one captured payment whose amount, currency, merchant, environment and reference match the order. The return page only asks the server to check. Anything that does not match is held for review and adds nothing.
3. **Notices**: `POST /api/v1/payments/webhooks/razorpay` checks the HMAC-SHA-256 signature over the exact body and the merchant account, then reads the provider's state. Repeated or out-of-order notices change nothing twice: event IDs are unique, and every ledger change has its own key. A notice that does not verify gets 401; when the provider cannot be read, 503 so the provider retries.
4. **Failed, cancelled or expired** checkouts add nothing; a failed attempt is shown while the page can still be used.
5. **Refunds** take back units in proportion, rounded down, from the spendable balance only; units already used are recorded as unrecovered, never as a negative balance. **Disputes** hold the disputed units, return them when won and remove them when lost, each with linked ledger entries.
6. **Receipts** show the receipt number (`CO-<date>-<order>`), pack, amount, provider references, refunds, disputes and the notices received.

Real checkout (`PAYMENTS=razorpay`) needs `PAYMENTS_APPROVED=true` after merchant eligibility, provider permissions, pricing, tax, privacy, refunds and fulfilment are approved, plus `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` and `RAZORPAY_ACCOUNT_ID`. Checkout also stays closed whenever hosted drafts cannot be fulfilled. No subscriptions, automatic recharge or charge for sending exist.

## Trying it locally with simulators

Add to `.env` (synthetic values only; generate your own network key):

```dotenv
HOSTED_AI=simulated
HOSTED_AI_MAX_COST_USD=0.02
HOSTED_AI_TOTAL_LIMIT_USD=1.00
HOSTED_AI_DAILY_LIMIT_USD=0.50
TRIAL_GRANTS=on
TRIAL_ALLOWANCE_USD=0.40
TRIAL_NETWORK_KEY=<output of: node -e "console.log(require('crypto').randomBytes(32).toString('base64'))">
PAYMENTS=simulated
CREDIT_PACKS=[{"id":"sample","units":25,"amountMinor":10000,"currency":"INR","label":"Sample pack (simulator)"}]
```

Then, in separate PowerShell windows from the repository root:

```powershell
pnpm db:migrate
pnpm payments:simulator
pnpm dev
```

The simulator listens on <http://127.0.0.1:4397> and sends signed notices to the local API. Its admin page, <http://127.0.0.1:4397/admin>, refunds payments, opens, wins or loses disputes, sends a notice again and holds notices to deliver them last first. Its state is kept in memory only.

A campaign needs **Writing help and research** turned on before AI drafts are offered. Simulated drafts move units and the simulated budget exactly as live ones would; nothing leaves the machine.
