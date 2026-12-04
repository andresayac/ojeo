import { expect, test, type Browser, type BrowserContext, type FrameLocator, type Page } from '@playwright/test';
import { SCRIPTED } from './scripted.js';

/**
 * One installation, from its first start: the admin sets a password with the
 * one-time link and signs in, names the organization and its team, adds the
 * assistant's key, loads the sample data, filters and publishes the sample
 * dashboard, shares it by link with a password, asks the (scripted) assistant,
 * switches the language and signs out. Each test goes on from the one before.
 */

const BASE_URL = process.env['E2E_BASE_URL'] ?? '';
const RESET_URL = process.env['E2E_RESET_URL'] ?? '';
const ADMIN_EMAIL = process.env['E2E_ADMIN_EMAIL'] ?? '';
const PASSWORD = 'e2e correct horse battery';
const SHARE_PASSWORD = 'share e2e password';
const DASHBOARD = 'sample-sales';

test.describe.configure({ mode: 'serial' });

let context: BrowserContext;
let page: Page;
/** The share link made by one test and opened by the next. */
let shareLink = '';

const newContext = (browser: Browser) => browser.newContext({ baseURL: BASE_URL, locale: 'en-US', timezoneId: 'UTC' });
const frameOf = (p: Page): FrameLocator => p.frameLocator('iframe.dash-frame');

/** The sample dashboard is drawn in its frame: key figures with numbers, a chart and table rows. */
async function expectSampleDrawn(p: Page) {
  const frame = frameOf(p);
  await expect(frame.locator('.kpi-label', { hasText: 'Revenue' })).toBeVisible();
  await expect(frame.locator('.kpi-value')).toHaveCount(4);
  await expect(frame.locator('.kpi-value').first()).toHaveText(/\d/);
  await expect(frame.locator('.pt-chart canvas, .pt-chart svg').first()).toBeVisible();
  await expect(frame.locator('.pt-table tbody tr').first()).toBeVisible();
}

const isDataRequest = (url: string, period?: string) => {
  const u = new URL(url);
  return u.pathname === `/api/dashboards/${DASHBOARD}/data` && (period === undefined || u.searchParams.get('period') === period);
};

test.beforeAll(async ({ browser }) => {
  expect(BASE_URL, 'the global setup starts the server').not.toBe('');
  context = await newContext(browser);
  page = await context.newPage();
});

test.afterAll(async () => {
  await context?.close();
});

test('the admin chooses a password with the one-time link and signs in', async () => {
  await page.goto(RESET_URL);
  await expect(page.getByRole('heading', { name: 'Choose a new password' })).toBeVisible();
  await expect(page.getByText(`For ${ADMIN_EMAIL}.`)).toBeVisible();
  await page.getByLabel('New password').fill(PASSWORD);
  await page.getByLabel('Repeat the password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Set password' }).click();
  await expect(page.getByRole('status')).toContainText('Your password is set');

  await page.getByRole('link', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/login$/);
  await page.getByLabel('Email').fill(ADMIN_EMAIL);
  await page.getByLabel('Password').fill('not the password');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('alert')).toContainText('Wrong email or password.');
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Welcome' })).toBeVisible();
});

test('first run: the admin names the organization and its first team', async () => {
  await page.getByLabel('Organization').fill('Example Company');
  await page.getByLabel('First team').fill('Sales');
  await page.getByRole('button', { name: 'Create and continue' }).click();
  const start = page.getByRole('region', { name: 'Getting started' });
  await expect(start).toBeVisible();
  await expect(start.getByText('Connect your data')).toBeVisible();
});

test("getting started: the assistant's key is added", async () => {
  const start = page.getByRole('region', { name: 'Getting started' });
  await start.getByRole('button', { name: 'Add the key' }).click();
  await start.getByLabel('Anthropic API key').fill('sk-ant-e2e-0123456789abcdef');
  await start.getByRole('button', { name: 'Turn on' }).click();
  await expect(start.getByText('The key works and was saved.')).toBeVisible();
  await start.getByRole('button', { name: 'Done' }).click();
  await expect(start.getByText('The assistant is ready.')).toBeVisible();
});

test('the sample data loads and its dashboard draws in the frame', async () => {
  const start = page.getByRole('region', { name: 'Getting started' });
  await start.getByRole('button', { name: 'Import a file' }).click();
  const firstData = page.waitForResponse((r) => isDataRequest(r.url()) && r.ok());
  await start.getByRole('button', { name: 'Load sample data' }).click();
  await expect(page).toHaveURL(new RegExp(`/d/${DASHBOARD}`));
  await expect(page.getByRole('heading', { name: 'Sample shop sales', level: 1 })).toBeVisible();
  await firstData;
  await expectSampleDrawn(page);
});

test('changing the period asks for the data of that period and draws it', async () => {
  const asked = page.waitForRequest((r) => isDataRequest(r.url(), 'last_7_days'));
  const answered = page.waitForResponse((r) => isDataRequest(r.url(), 'last_7_days'));
  await page.getByLabel('Period').selectOption('last_7_days');
  await asked;
  expect((await answered).ok()).toBe(true);
  // The address keeps the filter, so the view can be passed on as it is.
  await expect(page).toHaveURL(/period=last_7_days/);
  await expect(page.locator('.dash-data [role="status"]')).toContainText('Data as of');
  await expectSampleDrawn(page);
});

test('the draft is published for its owner only, naming the version that was reviewed', async () => {
  const meta = await page.locator('.dash-meta').textContent();
  const reviewed = Number(/Version (\d+)/.exec(meta ?? '')?.[1]);
  expect(reviewed).toBeGreaterThan(0);

  await page.getByRole('button', { name: 'Publish' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Only me').check();
  const publishing = page.waitForRequest((r) => r.url().endsWith(`/api/dashboards/${DASHBOARD}/publish`) && r.method() === 'POST');
  await dialog.getByRole('button', { name: 'Publish' }).click();
  expect((await publishing).postDataJSON()).toEqual({ visibility: 'private', version: reviewed });

  await expect(page.getByRole('status').filter({ hasText: 'Published.' })).toBeVisible();
  await expect(page.locator('.dash-titles .tag')).toHaveText('Published');
  await expect(page.locator('.dash-meta')).toContainText('Only me');
  await expectSampleDrawn(page);
});

test('a share link with a password is created', async () => {
  await page.getByRole('button', { name: 'Share' }).click();
  const panel = page.getByRole('tabpanel', { name: 'Share' });
  await panel.getByLabel('Password (optional)').fill(SHARE_PASSWORD);
  await panel.getByRole('button', { name: 'Create link' }).click();
  const created = panel.getByLabel('New link');
  await expect(created).toHaveValue(/\/s\/\S+$/);
  shareLink = await created.inputValue();
  await expect(panel.getByText('Copy it now: it is not shown again.')).toBeVisible();
});

test('the link opens signed out: a wrong password is refused, the right one draws the page', async ({ browser }) => {
  expect(shareLink).not.toBe('');
  const outsider = await newContext(browser);
  try {
    const shared = await outsider.newPage();
    await shared.goto(shareLink);
    await expect(shared.getByRole('heading', { name: 'This link has a password' })).toBeVisible();
    await shared.getByLabel('Password').fill('not the password');
    await shared.getByRole('button', { name: 'Open' }).click();
    await expect(shared.getByRole('alert')).toBeVisible();
    await expect(shared.getByRole('heading', { name: 'This link has a password' })).toBeVisible();

    await shared.getByLabel('Password').fill(SHARE_PASSWORD);
    await shared.getByRole('button', { name: 'Open' }).click();
    await expect(shared.getByRole('heading', { name: 'Sample shop sales', level: 1 })).toBeVisible();
    await expectSampleDrawn(shared);
    // Nobody is signed in there: the app's own pages are not reachable from it.
    expect((await shared.request.get('/api/me')).status()).toBe(401);
  } finally {
    await outsider.close();
  }
});

test('the assistant answers a turn (a scripted model, without the API)', async () => {
  await page.getByRole('button', { name: 'Assistant' }).click();
  const input = page.getByPlaceholder('Ask for a change or a figure…');
  await input.fill('Is there anything to change on this page?');
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(page.getByText(SCRIPTED.first)).toBeVisible();
  await expect(page.getByText(SCRIPTED.answer)).toBeVisible();
  // The turn is over: a new message can be sent.
  await expect(page.getByRole('button', { name: 'Send' })).toBeVisible();
});

test('the interface switches to Spanish, keeps it after a reload, and back to English', async () => {
  const person = page.locator('button.person');
  await person.click();
  await page.getByRole('menuitemradio', { name: 'Español' }).click();
  await expect(page.getByRole('menuitemradio', { name: 'Español' })).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByText('Idioma')).toBeVisible();
  await page.keyboard.press('Escape');

  await page.reload();
  await expect(page.getByRole('button', { name: 'Compartir' })).toBeVisible();
  await expect(page.locator('.dash-titles .tag')).toHaveText('Publicado');
  await expectSampleDrawn(page);

  await person.click();
  await page.getByRole('menuitemradio', { name: 'English' }).click();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: 'Share' })).toBeVisible();
});

test('signing out ends the session and shows the sign-in page', async () => {
  await page.locator('button.person').click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  await expect(page).toHaveURL(new URL('/', BASE_URL).href);
  expect((await page.request.get('/api/me')).status()).toBe(401);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
});
