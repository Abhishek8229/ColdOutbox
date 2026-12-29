import { test as base, expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { mintIdToken, syntheticIdentity, type FakeGoogleKeys, type SyntheticIdentity } from '../support/fake-google.ts';

/**
 * Every test fails on browser console errors, uncaught page errors, failed
 * requests, server errors and any request that leaves the local test server.
 * A test that aborts requests on purpose lists their URLs in `expectedFailures.urls`;
 * only those may fail.
 *
 * Google Identity Services is replaced by a local stand-in served at Google's
 * real script URL, so the production bundle runs unchanged. Its button returns
 * an ID token signed by the test issuer, which the API verifies with Google's
 * library against the test keys (accepted only when APP_ENV=test).
 */

export const STATUS_PATH = '/dev/status';
const GIS_URL = 'https://accounts.google.com/gsi/client';

export type FakeGoogleMode = 'sign-in' | 'cancel' | 'wrong-audience';

/** Controls the fake Google button of one page. */
export interface FakeGoogle {
  /** Sign in as this synthetic person on the next click. */
  as(person: SyntheticIdentity): void;
  mode(mode: FakeGoogleMode): void;
  readonly person: SyntheticIdentity;
}

function keysFromEnv(): FakeGoogleKeys {
  const raw = process.env.COLDOUTBOX_E2E_GOOGLE_KEYS;
  if (!raw) throw new Error('COLDOUTBOX_E2E_GOOGLE_KEYS is set by tests/e2e/global-setup.ts.');
  return JSON.parse(raw) as FakeGoogleKeys;
}

const FAKE_GIS = `(() => {
  let config = null;
  const id = {
    initialize(c) { config = c; },
    renderButton(parent) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'fake-gsi-button';
      button.textContent = 'Continue with Google';
      button.addEventListener('click', async () => {
        const credential = await window.__coldoutboxFakeGoogle(config.nonce);
        if (credential) config.callback({ credential, select_by: 'btn' });
      });
      parent.replaceChildren(button);
    },
    disableAutoSelect() {},
    prompt() {},
    cancel() {},
  };
  window.google = { accounts: { id } };
})();`;

/** Install the problem watcher and the fake Google library on a page. */
/** API requests in flight per page, so a test can wait for a screen to finish loading before it reloads. */
const inFlight = new WeakMap<Page, { count: number }>();
function trackInFlight(page: Page) {
  const state = { count: 0 };
  inFlight.set(page, state);
  const isApi = (url: string) => new URL(url).pathname.startsWith('/api/');
  page.on('request', (r) => {
    if (isApi(r.url())) state.count += 1;
  });
  const done = (r: { url: () => string }) => {
    if (isApi(r.url())) state.count = Math.max(0, state.count - 1);
  };
  page.on('requestfinished', done);
  page.on('requestfailed', done);
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) state.count = 0;
  });
}

/**
 * Waits until the page has had no API request in flight for a moment. A reload or a new address cancels
 * requests that are still running, which the problem collector would report; screens load several things
 * at once, and `waitForLoadState('networkidle')` does not wait again after a client-side route change.
 */
export async function settle(page: Page, quietMs = 300, timeoutMs = 15_000): Promise<void> {
  const state = inFlight.get(page);
  if (!state) return;
  const start = Date.now();
  let quietSince = state.count === 0 ? Date.now() : 0;
  while (Date.now() - start < timeoutMs) {
    await page.waitForTimeout(50);
    if (state.count > 0) quietSince = 0;
    else if (quietSince === 0) quietSince = Date.now();
    else if (Date.now() - quietSince >= quietMs) return;
  }
}
/**
 * Creates the draft from the open "Create campaign" dialog and waits for the step it opens, Audience, to load.
 * The heading shows as soon as the campaign is read, while the audience is still being requested, and a test
 * that then goes to another address cancels that request, which the problem collector reports.
 */
export async function createDraft(page: Page, name: string): Promise<void> {
  await page.getByRole('dialog').getByRole('button', { name: 'Create draft' }).click();
  await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
  await expect(page.getByLabel('Audience summary')).toBeVisible();
  await settle(page);
}
export async function preparePage(page: Page, baseURL: string, problems: string[], expected: RegExp[] = []) {
  const origin = new URL(baseURL).origin;
  trackInFlight(page);
  // The mailbox provider double serves the simulated consent screens (S03).
  const simulator = process.env.COLDOUTBOX_E2E_MAIL_SIMULATOR
    ? new URL(process.env.COLDOUTBOX_E2E_MAIL_SIMULATOR).origin
    : null;
  // S10: the Google Postmaster Tools double serves its own simulated consent screen.
  const postmaster = process.env.COLDOUTBOX_E2E_POSTMASTER_SIMULATOR
    ? new URL(process.env.COLDOUTBOX_E2E_POSTMASTER_SIMULATOR).origin
    : null;
  const isExpected = (url: string) => expected.some((pattern) => pattern.test(url));
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin && url.origin !== simulator && url.origin !== postmaster && url.protocol !== 'data:') {
      problems.push(`blocked external request: ${url.href}`);
      return route.abort('blockedbyclient');
    }
    return route.fallback();
  });
  // Registered after the blocker, so it is matched first.
  await page.route(GIS_URL, (route) => route.fulfill({ contentType: 'text/javascript', body: FAKE_GIS }));
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    // Chromium reports an aborted fetch, or an expected 4xx answer, as a console error naming the resource URL.
    const url = message.location().url;
    const text = message.text();
    if (
      (text.includes('net::ERR_FAILED') || /the server responded with a status of [45]/.test(text)) &&
      isExpected(url)
    )
      return;
    problems.push(`console error: ${message.text()} (${url})`);
  });
  page.on('pageerror', (error) => problems.push(`page error: ${error.message}`));
  page.on('requestfailed', (request) => {
    if (!isExpected(request.url()))
      problems.push(`request failed: ${request.url()} ${request.failure()?.errorText ?? ''}`);
  });
  page.on('response', (response) => {
    // A simulated failure the test lists on purpose is not a server error.
    if (response.status() >= 500 && !isExpected(response.url()))
      problems.push(`server error ${String(response.status())}: ${response.url()}`);
  });

  const keys = keysFromEnv();
  let person = syntheticIdentity('person');
  let mode: FakeGoogleMode = 'sign-in';
  await page.exposeFunction('__coldoutboxFakeGoogle', (nonce: string) => {
    if (mode === 'cancel') return null;
    return mintIdToken(keys, person, {
      nonce,
      ...(mode === 'wrong-audience' ? { clientId: '999999999999-someotherapp.apps.googleusercontent.com' } : {}),
    });
  });
  const google: FakeGoogle = {
    as(next) {
      person = next;
      mode = 'sign-in';
    },
    mode(next) {
      mode = next;
    },
    get person() {
      return person;
    },
  };
  return google;
}

export interface Profile {
  context: BrowserContext;
  page: Page;
  google: FakeGoogle;
}

/** A second, separate browser profile (own cookies), like a different Chrome profile. */
export async function openProfile(
  browser: Browser,
  baseURL: string,
  problems: string[],
  expected: RegExp[] = [],
): Promise<Profile> {
  const context = await browser.newContext({ baseURL, serviceWorkers: 'block' });
  const page = await context.newPage();
  const google = await preparePage(page, baseURL, problems, expected);
  return { context, page, google };
}

// An object, not a bare array: Playwright reads an array option as [value, options].
export const test = base.extend<{ expectedFailures: { urls: RegExp[] }; problems: string[]; google: FakeGoogle }>({
  expectedFailures: [{ urls: [] }, { option: true }],
  problems: [
    async ({ page, baseURL, expectedFailures }, use) => {
      const problems: string[] = [];
      const google = await preparePage(page, baseURL ?? 'http://127.0.0.1', problems, expectedFailures.urls);
      (page as Page & { fakeGoogle?: FakeGoogle }).fakeGoogle = google;
      await use(problems);
      expect(problems, 'browser problems during the test').toEqual([]);
    },
    { auto: true },
  ],
  // The auto problems fixture runs first and installs the stand-in on the page.
  google: async ({ page }, use) => {
    const google = (page as Page & { fakeGoogle?: FakeGoogle }).fakeGoogle;
    if (!google) throw new Error('The fake Google library was not installed.');
    await use(google);
  },
});

export { expect };

export async function openStatus(page: Page): Promise<void> {
  await page.goto(STATUS_PATH);
  await expect(page.getByRole('heading', { level: 1, name: 'cold email made simple.' })).toBeVisible();
}

export function node(page: Page, name: string) {
  return page.getByRole('listitem').filter({ has: page.getByRole('heading', { level: 3, name, exact: true }) });
}

/** Click a job button and return the table row for the job that click created. */
export async function startJob(page: Page, button: 'run a synthetic job' | 'run one that fails') {
  const created = page.waitForResponse(
    (r) => r.url().endsWith('/api/v1/diagnostics/runs') && r.request().method() === 'POST',
  );
  await page.getByRole('button', { name: button }).click();
  const response = await created;
  expect(response.status()).toBe(202);
  const { id } = (await response.json()) as { id: string };
  return page.getByRole('row').filter({ has: page.locator(`[title="${id}"]`) });
}

/** Sign in through the sign-in screen as `person` and wait for the workspace home. */
export async function signInAs(page: Page, google: FakeGoogle, person: SyntheticIdentity, path = '/sign-in') {
  google.as(person);
  await page.goto(path);
  await page.getByRole('button', { name: 'Continue with Google' }).click();
}

/**
 * Open a workspace section from the sidebar. On a phone the sidebar is a drawer
 * behind the menu button, so the button is pressed first, the way a person would.
 */
export async function openSection(page: Page, name: string): Promise<void> {
  // The shell is ready once the profile button shows; only then is the menu button's visibility meaningful.
  await expect(page.getByRole('button', { name: /account and sign out$/ })).toBeVisible();
  const menu = page.getByRole('button', { name: 'Open navigation' });
  if (await menu.isVisible()) await menu.click();
  const link = page
    .getByRole('navigation', { name: 'Workspace sections' })
    // A section may add a count to its name, such as "Inbox 1 unread".
    .getByRole('link', { name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\s|$)`) });
  const href = await link.getAttribute('href');
  await link.click();
  // Sections load on demand, so the address changes only once the section's code has arrived.
  if (href) await expect(page).toHaveURL((url) => url.pathname === href);
}

/**
 * Team page: open Invite member, create a link for this address and role, read it and close the dialog.
 * Returns the link, which is shown only once.
 */
export async function createInvitation(
  page: Page,
  email: string,
  role: 'Operator' | 'Reviewer' | 'Viewer' = 'Operator',
): Promise<string> {
  await openSection(page, 'Team');
  await expect(page.getByRole('heading', { level: 1, name: 'Team' })).toBeVisible();
  await page.getByRole('button', { name: 'Invite member' }).click();
  const dialog = page.getByRole('dialog', { name: 'Invite member' });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Google account email').fill(email);
  await dialog.getByLabel('Role', { exact: true }).selectOption({ label: role });
  await dialog.getByRole('button', { name: 'Create invitation link' }).click();
  const field = dialog.getByLabel('Invitation link');
  await expect(field).toHaveValue(/\/invite#[A-Za-z0-9_-]{43}$/);
  const link = await field.inputValue();
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(dialog).toBeHidden();
  return link;
}
/** Open the profile menu in the top bar. */
export async function openAccountMenu(page: Page): Promise<void> {
  await page.getByRole('button', { name: /account and sign out$/ }).click();
}

/** Sign out from the profile menu. */
export async function signOutFromMenu(page: Page): Promise<void> {
  await openAccountMenu(page);
  await page.getByRole('region', { name: 'Account' }).getByRole('button', { name: 'Sign out' }).click();
}

/** The workspace switcher at the top of the sidebar: its current name, and switching. */
export function workspaceSwitcher(page: Page) {
  return page.getByRole('button', { name: /Switch workspace$/ });
}
export async function switchWorkspace(page: Page, name: string): Promise<void> {
  await expect(page.getByRole('button', { name: /account and sign out$/ })).toBeVisible();
  const menu = page.getByRole('button', { name: 'Open navigation' });
  if (await menu.isVisible()) await menu.click();
  await workspaceSwitcher(page).click();
  await page
    .getByRole('region', { name: 'Workspaces' })
    .getByRole('button', { name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`) })
    .click();
}
