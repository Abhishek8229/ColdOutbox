/**
 * Local development only: simulated Google Workspace sending mailboxes in an existing workspace.
 *
 *   pnpm dev:mailboxes                    add them (safe to rerun: nothing is duplicated)
 *   pnpm dev:mailboxes -- --list          show workspaces and the simulated mailboxes, change nothing
 *   pnpm dev:mailboxes -- --workspace <id>  choose the workspace when there is more than one
 *   pnpm dev:mailboxes -- --config <file>   use another configuration file (default below)
 *   pnpm dev:mailboxes:cleanup            remove exactly the configured simulated mailboxes
 *   pnpm dev:mailboxes:repair-access      give the person who connected them read and send access (idempotent)
 *
 * The addresses come from a local configuration file, never from this script: dev-mailboxes.local.json in
 * the repository root (ignored by Git, like .env), or the file named by --config or DEV_MAILBOXES_CONFIG.
 * Copy dev-mailboxes.example.json (fictional names, reserved .test domains) to start. The file holds a
 * display name, the domains and the local parts; every local part is used on every domain, in that order
 * (three domains and three local parts make nine mailboxes). Without a valid file nothing is changed.
 *
 * A real connection gives the connecting person access to the mailbox (mailbox_access), and Compose and
 * Inbox only use mailboxes a person has access to. Setup records the same access for these rows;
 * repair-access adds it to rows created before it did, and changes nothing else.
 *
 * The rows use ColdOutbox's own simulated-mailbox flag, the same one the local provider double sets.
 * They have no OAuth credentials, no sync schedule and no aliases, so nothing ever calls Google or
 * syncs them. The worker refuses to send from a simulated mailbox unless OUTBOUND_SENDING=simulated
 * (held as mailbox_mode_mismatch), and this script refuses to run unless OUTBOUND_SENDING is off, the
 * environment is not production and the database is on this machine. Their provider identity is
 * prefixed "simulated:", so a real connection of the same address later is never blocked by them.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const args = process.argv.slice(2);
const mode = args.includes('--cleanup')
  ? 'cleanup'
  : args.includes('--list')
    ? 'list'
    : args.includes('--repair-access')
      ? 'repair-access'
      : 'setup';
const chosen = args[args.indexOf('--workspace') + 1];
const workspaceArg = args.includes('--workspace') ? chosen : undefined;

function fail(message: string): never {
  console.error(`dev-mailboxes: ${message}`);
  process.exit(1);
}

/**
 * The local configuration: { "displayName": "...", "domains": ["..."], "localParts": ["..."] }.
 * Validated strictly so a typo can never produce an unexpected address. Its values are never printed here.
 */
function loadConfig(): { name: string; addresses: string[] } {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const configArg = args.includes('--config') ? args[args.indexOf('--config') + 1] : undefined;
  const path = resolve(repoRoot, configArg ?? process.env.DEV_MAILBOXES_CONFIG ?? 'dev-mailboxes.local.json');
  if (!existsSync(path))
    fail(
      `no configuration at ${path}. Copy dev-mailboxes.example.json to dev-mailboxes.local.json (ignored by Git) and edit it.`,
    );
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    fail(`${path} is not valid JSON.`);
  }
  const c = (raw ?? {}) as { displayName?: unknown; domains?: unknown; localParts?: unknown };
  const domainRx = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
  const localRx = /^[a-z0-9](?:[a-z0-9._+-]{0,62}[a-z0-9])?$/;
  const list = (v: unknown, rx: RegExp, what: string): string[] => {
    if (!Array.isArray(v) || v.length < 1 || v.length > 10 || !v.every((x) => typeof x === 'string' && rx.test(x)))
      fail(`${path}: "${what}" must be a list of 1 to 10 lowercase values.`);
    if (new Set(v).size !== v.length) fail(`${path}: "${what}" lists a value twice.`);
    return v as string[];
  };
  const name = typeof c.displayName === 'string' ? c.displayName.trim() : '';
  // eslint-disable-next-line no-control-regex
  if (name.length < 1 || name.length > 100 || /[\u0000-\u001f\u007f]/.test(name))
    fail(`${path}: "displayName" must be 1 to 100 characters.`);
  const domains = list(c.domains, domainRx, 'domains');
  const localParts = list(c.localParts, localRx, 'localParts');
  return { name, addresses: domains.flatMap((d) => localParts.map((local) => `${local}@${d}`)) };
}

const { name: NAME, addresses: ADDRESSES } = loadConfig();
const ACCOUNT = (email: string) => `simulated:${email}`;
// The same scopes a simulated connection with "Allow sending" records. Sending still cannot happen (see above).
const SCOPES = ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.send'];

// Safety: never production, never with sending on, never a remote database.
const env = process.env;
if (env.APP_ENV === 'production' || env.NODE_ENV === 'production') fail('refusing to run in production.');
if ((env.OUTBOUND_SENDING ?? 'off') !== 'off')
  fail(`OUTBOUND_SENDING is "${env.OUTBOUND_SENDING ?? ''}". Keep it off for these simulated mailboxes.`);
const adminUrl = env.DATABASE_ADMIN_URL;
const runtimeUrl = env.DATABASE_URL;
if (!adminUrl || !runtimeUrl) fail('DATABASE_ADMIN_URL and DATABASE_URL must be set (the local .env).');
const local = (url: string) => ['localhost', '127.0.0.1', '::1', '[::1]'].includes(new URL(url).hostname);
if (!local(adminUrl) || !local(runtimeUrl)) fail('refusing to touch a database that is not on this machine.');
const appDb = new URL(runtimeUrl).pathname.slice(1);
const adminConn = new URL(adminUrl);
adminConn.pathname = `/${appDb}`;

/** Read-only discovery with the administrator role (workspaces are behind row security). */
async function discover() {
  const admin = new pg.Client({ connectionString: adminConn.toString(), application_name: 'coldoutbox-dev-mailboxes' });
  await admin.connect();
  try {
    await admin.query('set transaction_read_only = on');
    const workspaces = await admin.query<{
      id: string;
      name: string;
      owner_id: string;
      owner: string | null;
      campaigns: string | null;
      leads: string;
      mailboxes: string;
    }>(`
      select w.id, w.name, m.user_id as owner_id, u.display_name as owner,
             (select string_agg(c.name, ', ') from coldoutbox.campaigns c
               where c.workspace_id = w.id and c.deleted_at is null) as campaigns,
             (select count(*) from coldoutbox.leads l where l.workspace_id = w.id)::text as leads,
             (select count(*) from coldoutbox.mailboxes x where x.workspace_id = w.id and x.status <> 'disconnected')::text as mailboxes
        from coldoutbox.workspaces w
        join coldoutbox.memberships m on m.workspace_id = w.id and m.role = 'owner'
        left join coldoutbox.users u on u.id = m.user_id
       order by w.created_at`);
    const existing = await admin.query<{ workspace_id: string; email: string; simulated: boolean; account: string }>(
      `select workspace_id, email, simulated, provider_account_id as account from coldoutbox.mailboxes
        where email = any($1::text[]) and status <> 'disconnected'`,
      [ADDRESSES],
    );
    return { workspaces: workspaces.rows, existing: existing.rows };
  } finally {
    await admin.end();
  }
}

/** Writes go through the runtime role inside the workspace's row security context, like the app. */
async function inWorkspace<T>(workspaceId: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const pool = new pg.Pool({ connectionString: runtimeUrl, max: 1, application_name: 'coldoutbox-dev-mailboxes' });
  const c = await pool.connect();
  try {
    await c.query('begin');
    await c.query(`select set_config('coldoutbox.workspace_id', $1, true)`, [workspaceId]);
    const out = await fn(c);
    await c.query('commit');
    return out;
  } catch (e) {
    await c.query('rollback');
    throw e;
  } finally {
    c.release();
    await pool.end();
  }
}

/**
 * The access a real connection records: the person who connected the mailbox (still an owner or operator of
 * the workspace) may read and send from it. Only these simulated rows; repeated runs add nothing.
 */
async function grantConnectorAccess(c: pg.PoolClient, workspaceId: string): Promise<number> {
  const res = await c.query(
    `insert into coldoutbox.mailbox_access (workspace_id, mailbox_id, user_id, granted_by)
     select m.workspace_id, m.id, m.connected_by, m.connected_by
       from coldoutbox.mailboxes m
       join coldoutbox.memberships ms
         on ms.workspace_id = m.workspace_id and ms.user_id = m.connected_by and ms.role in ('owner', 'operator')
      where m.workspace_id = $1 and m.simulated and m.provider = 'google' and m.provider_account_id = any($2::text[])
     on conflict do nothing`,
    [workspaceId, ADDRESSES.map(ACCOUNT)],
  );
  return res.rowCount ?? 0;
}

const { workspaces, existing } = await discover();
if (mode === 'list') {
  for (const w of workspaces)
    console.log(
      `${w.id}  ${w.name}  (owner: ${w.owner ?? 'unknown'}; leads ${w.leads}; mailboxes ${w.mailboxes}; campaigns: ${w.campaigns ?? 'none'})`,
    );
  for (const e of existing)
    console.log(`  ${e.email}  workspace ${e.workspace_id}  ${e.simulated ? 'simulated' : 'REAL'}`);
  process.exit(0);
}
const workspace = workspaceArg
  ? workspaces.find((w) => w.id === workspaceArg)
  : workspaces.length === 1
    ? workspaces[0]
    : undefined;
if (!workspace)
  fail(
    workspaces.length === 0
      ? 'no workspace found. Sign in on http://localhost:5310 first.'
      : `choose a workspace with --workspace <id>:\n${workspaces.map((w) => `  ${w.id}  ${w.name}`).join('\n')}`,
  );

if (mode === 'setup') {
  const real = existing.filter((e) => !e.simulated || e.account !== ACCOUNT(e.email));
  if (real.length > 0)
    fail(
      `these addresses are already connected as real mailboxes, so they were left alone: ${real.map((r) => r.email).join(', ')}`,
    );
  const elsewhere = existing.filter((e) => e.workspace_id !== workspace.id);
  if (elsewhere.length > 0) fail(`already simulated in another workspace: ${elsewhere.map((e) => e.email).join(', ')}`);
  const added = await inWorkspace(workspace.id, async (c) => {
    let n = 0;
    for (const email of ADDRESSES) {
      const res = await c.query(
        `insert into coldoutbox.mailboxes
           (workspace_id, provider, provider_account_id, email, display_name, domain, granted_scopes, simulated, connected_by)
         select $1, 'google', $2, $3, $4, $5, $6::text[], true, $7
          where not exists (select 1 from coldoutbox.mailboxes
                             where workspace_id = $1 and email = $3 and status <> 'disconnected')`,
        [workspace.id, ACCOUNT(email), email, NAME, email.split('@')[1], SCOPES, workspace.owner_id],
      );
      n += res.rowCount ?? 0;
    }
    return { n, access: await grantConnectorAccess(c, workspace.id) };
  });
  console.log(
    `Workspace "${workspace.name}": ${String(added.n)} simulated mailboxes added, ${String(ADDRESSES.length - added.n)} already there; access recorded for ${String(added.access)}.`,
  );
  console.log(
    'They show as "Simulated" under Mailboxes and are selectable under Campaigns → Senders. Nothing can be sent.',
  );
}

if (mode === 'repair-access') {
  const granted = await inWorkspace(workspace.id, (c) => grantConnectorAccess(c, workspace.id));
  console.log(
    `Workspace "${workspace.name}": access recorded for ${String(granted)} simulated mailboxes (the others already had it).`,
  );
}

if (mode === 'cleanup') {
  const result = await inWorkspace(workspace.id, async (c) => {
    const mine = await c.query<{ id: string; email: string }>(
      `select id, email from coldoutbox.mailboxes
        where workspace_id = $1 and simulated and provider = 'google' and provider_account_id = any($2::text[])`,
      [workspace.id, ADDRESSES.map(ACCOUNT)],
    );
    const ids = mine.rows.map((r) => r.id);
    if (ids.length === 0) return { removed: 0, blocked: null as string | null };
    // Keep any history: mail or sends recorded through them stop the cleanup instead of being deleted.
    const history = await c.query<{ n: string }>(
      `select (select count(*) from coldoutbox.mail_conversations where workspace_id = $1 and mailbox_id = any($2::uuid[]))
            + (select count(*) from coldoutbox.send_intents where workspace_id = $1 and mailbox_id = any($2::uuid[])) as n`,
      [workspace.id, ids],
    );
    if (Number(history.rows[0]?.n ?? 0) > 0)
      return { removed: 0, blocked: 'they have mail or send history. Nothing was removed.' };
    // A campaign still choosing one of them would point at a missing sender: name it and stop.
    const using = await c.query<{ name: string }>(
      `select name from coldoutbox.campaigns
        where workspace_id = $1 and deleted_at is null
          and exists (select 1 from jsonb_array_elements_text(settings->'senders'->'mailboxIds') x where x = any($2::text[]))`,
      [workspace.id, ids],
    );
    if (using.rows.length > 0)
      return {
        removed: 0,
        blocked: `these campaigns still choose them under Senders; deselect them there first: ${using.rows.map((r) => r.name).join(', ')}`,
      };
    await c.query(
      `delete from coldoutbox.mailbox_attribution_codes where workspace_id = $1 and mailbox_id = any($2::uuid[])`,
      [workspace.id, ids],
    );
    const del = await c.query(`delete from coldoutbox.mailboxes where workspace_id = $1 and id = any($2::uuid[])`, [
      workspace.id,
      ids,
    ]);
    return { removed: del.rowCount ?? 0, blocked: null };
  });
  if (result.blocked) fail(`cleanup stopped: ${result.blocked}`);
  console.log(`Workspace "${workspace.name}": ${String(result.removed)} simulated mailboxes removed.`);
}
