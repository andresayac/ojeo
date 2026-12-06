import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Browser, type BrowserContext, type FrameLocator, type Page } from '@playwright/test';
import { SCRIPTED } from './scripted.js';
import { codeAt, fromBase32, stepOf } from '../src/two-factor.js';
import { startFakeApp } from '../test/fake-app.js';
import { parseAllow, runAgent } from '../src/agents/run.js';

/**
 * One installation, from its first start: the admin sets a password with the
 * one-time link and signs in, names the organization and its team, adds the
 * assistant's key, loads the sample data, filters and publishes the sample
 * dashboard, shares it by link with a password, schedules it by email and
 * reads the test that arrives, asks the (scripted) assistant,
 * selects part of the page, edits it by touching and undoes, switches the
 * language, imports a guide and reads it, and signs out. Each test goes on
 * from the one before.
 */

const BASE_URL = process.env['E2E_BASE_URL'] ?? '';
const RESET_URL = process.env['E2E_RESET_URL'] ?? '';
const ADMIN_EMAIL = process.env['E2E_ADMIN_EMAIL'] ?? '';
/** Where the server leaves the emails it would send, one JSON line each. */
const OUTBOX = process.env['E2E_OUTBOX'] ?? '';
const PASSWORD = 'e2e correct horse battery';
const SHARE_PASSWORD = 'share e2e password';
const DASHBOARD = 'sample-sales';

test.describe.configure({ mode: 'serial' });

let context: BrowserContext;
let page: Page;
/** The share link made by one test and opened by the next. */
let shareLink = '';
/** Script files of the web app the signed-in browser downloaded (each page and language is a file of its own). */
const scripts: string[] = [];
const downloaded = (list: string[], file: RegExp) => list.some((url) => file.test(new URL(url).pathname));
/** The Spanish catalog, and the parts of the app only editors' pages use. */
const SPANISH = /^\/assets\/es-[\w-]+\.js$/;
const EDITOR = /^\/assets\/(DashboardView|ChatPanel)-[\w-]+\.js$/;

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
  context.on('request', (r) => r.resourceType() === 'script' && scripts.push(r.url()));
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
  // An English page never downloads the Spanish catalog, and signing in no dashboard editor.
  expect(downloaded(scripts, SPANISH)).toBe(false);
  expect(downloaded(scripts, EDITOR)).toBe(false);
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
  // The dashboard's page came in its own file, when it was opened.
  expect(downloaded(scripts, EDITOR)).toBe(true);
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
  // Its owner sees who it is for and who edits it, above the links.
  await expect(panel.getByRole('heading', { name: 'Who sees and edits it' })).toBeVisible();
  await expect(panel.getByText('Only you see the published version.')).toBeVisible();
  await panel.getByLabel('Password (optional)').fill(SHARE_PASSWORD);
  await panel.getByRole('button', { name: 'Create link' }).click();
  const created = panel.getByLabel('New link');
  await expect(created).toHaveValue(/\/s\/\S+$/);
  shareLink = await created.inputValue();
  await expect(panel.getByText('Copy it now: it is not shown again.')).toBeVisible();
});

test('a delivery by email is scheduled, and a test of it arrives with the dashboard as PDF', async () => {
  const panel = page.getByRole('tabpanel', { name: 'Share' });
  await expect(panel.getByRole('heading', { name: 'Send by email' })).toBeVisible();
  await panel.getByRole('button', { name: 'Schedule a delivery' }).click();
  // Weekly on Monday at 8:00, for the person scheduling it, to start with.
  await expect(panel.getByRole('checkbox', { name: /admin/ })).toBeChecked();
  await panel.getByLabel('Period').selectOption('last_7_days');
  await panel.getByLabel('Attach the dashboard as PDF').check();
  // The data in a format the excel plugin adds, next to CSV.
  await panel.getByRole('checkbox', { name: 'Attach the data as' }).check();
  await panel.getByLabel('Format of the data').selectOption('xlsx');
  await panel.getByRole('button', { name: 'Schedule', exact: true }).click();
  await expect(panel.getByText('Delivery saved.')).toBeVisible();
  await expect(panel.getByRole('listitem').filter({ hasText: 'Every Monday at 08:00' })).toContainText('Last 7 days');
  await expect(panel.getByRole('listitem').filter({ hasText: 'Every Monday at 08:00' })).toContainText('with PDF and the data in Excel');
  await panel.getByRole('button', { name: 'Send me a test' }).click();
  // The server prints the dashboard in its own headless browser first.
  await expect(panel.getByText('Test sent to your email.')).toBeVisible({ timeout: 30_000 });
  const sent = readFileSync(OUTBOX, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { to: string; subject: string; text: string; html: string; attachments: { filename: string; contentType: string; content: string }[] });
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ to: ADMIN_EMAIL, subject: '[Test] Sample shop sales · Last 7 days' });
  // Its key figures, worked out on the server as the page shows them.
  expect(sent[0]!.text).toMatch(/Revenue: \$[\d,.]+/);
  expect(sent[0]!.html).toContain(`/d/${DASHBOARD}?period=last_7_days`);
  // The dashboard printed as a PDF first, then the data.
  const [pdf, ...data] = sent[0]!.attachments;
  expect(pdf).toMatchObject({ contentType: 'application/pdf', filename: expect.stringMatching(/^sample-sales-\d{4}-\d{2}-\d{2}\.pdf$/) });
  const printed = Buffer.from(pdf!.content, 'base64');
  expect(printed.subarray(0, 5).toString()).toBe('%PDF-');
  // Kept with the run's results (dist/e2e-results), to look at.
  writeFileSync(test.info().outputPath('delivery.pdf'), printed);
  expect(data.length).toBeGreaterThan(0);
  expect(data[0]).toMatchObject({ contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', filename: expect.stringMatching(/\.xlsx$/) });
  expect(Buffer.from(data[0]!.content, 'base64').subarray(0, 2).toString()).toBe('PK');
  expect(sent[0]!.text).toContain('The dashboard is attached as PDF, and its data as Excel.');
});

test('an alert is set on a key figure, says how it stands now, and its test says it holds', async () => {
  const panel = page.getByRole('tabpanel', { name: 'Share' });
  await panel.getByRole('button', { name: 'Set an alert' }).click();
  await panel.getByRole('combobox', { name: 'Figure', exact: true }).selectOption({ label: 'Revenue' });
  await panel.getByRole('combobox', { name: 'When it', exact: true }).selectOption('above');
  await panel.getByRole('spinbutton', { name: 'Threshold', exact: true }).fill('0');
  // Checked against the data as it is now, before it is saved.
  await expect(panel.getByText(/^Now: Revenue: \$[\d,.]+ — it holds$/)).toBeVisible();
  await panel.getByRole('button', { name: 'Set alert', exact: true }).click();
  await expect(panel.getByText('Alert saved.')).toBeVisible();
  const item = panel.getByRole('listitem').filter({ hasText: 'Revenue is above 0' });
  await expect(item).toContainText('Every hour');
  await expect(item).toContainText('Not checked yet');
  await item.getByRole('button', { name: 'Send me a test' }).click();
  await expect(panel.getByText('Test sent to your email.')).toBeVisible({ timeout: 30_000 });
  const last = JSON.parse(readFileSync(OUTBOX, 'utf8').trim().split('\n').at(-1)!) as { to: string; subject: string; text: string };
  expect(last).toMatchObject({ to: ADMIN_EMAIL, subject: '[Test] ⚠ Revenue is above $0 · Sample shop sales' });
  expect(last.text).toMatch(/⚠ Revenue is above \$0\nRevenue: \$[\d,.]+/);
});

test('the link opens signed out: a wrong password is refused, the right one draws the page', async ({ browser }) => {
  expect(shareLink).not.toBe('');
  const outsider = await newContext(browser);
  const outsiderScripts: string[] = [];
  outsider.on('request', (r) => r.resourceType() === 'script' && outsiderScripts.push(r.url()));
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
    // A shared page downloads what draws it, not the dashboard editor nor the assistant.
    expect(downloaded(outsiderScripts, EDITOR)).toBe(false);
  } finally {
    await outsider.close();
  }
});

test('a link other sites may show draws inside a page of such a site, and its frame takes the dashboard’s height', async ({ browser }) => {
  // Another site, at another origin: a server of its own on this computer, whose page pastes the code as it was given.
  let html = '';
  const other = createServer((_, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise<void>((done) => other.listen(0, '127.0.0.1', done));
  const SITE = `http://localhost:${(other.address() as AddressInfo).port}`;
  const panel = page.getByRole('tabpanel', { name: 'Share' });
  await panel.getByRole('checkbox', { name: 'Let other sites show it' }).check();
  await panel.getByRole('textbox', { name: 'Sites that may show it' }).fill(SITE);
  await panel.getByRole('button', { name: 'Create link' }).click();
  const code = await panel.getByRole('textbox', { name: 'Code for the site' }).inputValue();
  expect(code).toMatch(/<iframe src="http:\/\/[^"]+\/embed\/sl_[\w-]{32}"/);
  await panel.getByRole('button', { name: 'Done' }).click();
  html = `<!doctype html><title>Intranet</title><h1>Reports</h1>${code.replace('<iframe ', '<iframe id="dash" ')}`;
  const site = await newContext(browser);
  try {
    const host = await site.newPage();
    await host.goto(`${SITE}/reports`);
    const embedded = host.frameLocator('#dash');
    await expect(embedded.getByRole('heading', { name: 'Sample shop sales', level: 1 })).toBeVisible();
    // The dashboard draws in its own frame inside it, which that site may show too.
    await expect(embedded.frameLocator('iframe.dash-frame').getByText('Revenue').first()).toBeVisible();
    await expect
      .poll(() =>
        host.locator('#dash').evaluate((el) => {
          // The e2e project has no DOM types: the frame's height as the site's code set it.
          const f = el as unknown as { style: { height: string } };
          return parseInt(f.style.height || '0', 10);
        }),
      )
      .toBeGreaterThan(600);
  } finally {
    await site.close();
    other.close();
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
  // The side panel closes; the conversation stays alive behind it.
  await page.getByRole('button', { name: 'Assistant' }).click();
  await expect(page.getByPlaceholder('Ask for a change or a figure…')).toBeHidden();
});

test('the assistant looks at the dashboard, drawn on the server, and its pictures show in its steps', async () => {
  await page.getByRole('button', { name: 'Assistant' }).click();
  const input = page.getByPlaceholder('Ask for a change or a figure…');
  await input.fill(`${SCRIPTED.lookWords}?`);
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(page.getByText(SCRIPTED.look)).toBeVisible();
  await expect(page.getByText(SCRIPTED.answer).last()).toBeVisible({ timeout: 30_000 });
  // The steps of the turn fold once it ends: opened, they show what the assistant saw.
  await expect(page.getByRole('button', { name: 'Send' })).toBeVisible();
  const steps = page.locator('details.chat-steps').last();
  await expect(steps).not.toHaveAttribute('open');
  await steps.locator('summary').click();
  await expect(steps.getByText('Look at the dashboard')).toBeVisible();
  const picture = steps.getByRole('link', { name: /What the assistant saw \(1 of \d\)/ });
  await expect(picture).toBeVisible();
  // A real picture of the page, served to the person who owns the conversation.
  await expect
    .poll(() =>
      picture.locator('img').evaluate((el) => {
        // The e2e project has no DOM types: what an image says about itself.
        const img = el as unknown as { complete: boolean; naturalWidth: number };
        return img.complete && img.naturalWidth;
      }),
    )
    .toBe(1280);
  await page.getByRole('button', { name: 'Assistant' }).click();
  await expect(input).toBeHidden();
});

test('a part of the page is selected and says where its data comes from', async () => {
  await page.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: 'Select a part' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Click any part of the dashboard' })).toBeVisible();
  await frameOf(page).locator('.kpi-value').first().click();
  const card = page.getByRole('tabpanel', { name: 'Selection' });
  await expect(card).toBeVisible();
  await expect(card).toContainText('dataset sample_sales_totals');
  // Selecting ends with the click: the strip says so no more.
  await expect(page.getByRole('status').filter({ hasText: 'Click any part of the dashboard' })).toBeHidden();
  await page.getByRole('button', { name: 'Close the panel' }).click();
  await expect(card).toBeHidden();
});

test('editing by touching saves drafts that undo and redo, with the buttons and the keys', async () => {
  await page.getByRole('button', { name: 'Edit' }).click();
  // Editing is always on the latest draft.
  await expect(page).toHaveURL(/version=draft/);
  const outline = page.getByRole('complementary', { name: 'Outline' });
  const stores = outline.getByRole('button', { name: /Stores/ });
  await expect(stores).toContainText('Full');
  await stores.click();
  const block = page.getByRole('tabpanel', { name: 'Block' });
  await block.getByRole('radiogroup', { name: 'Width' }).getByRole('radio', { name: '1/2' }).click();
  const status = page.locator('.edit-status');
  await expect(status).toHaveText(/Saved as version \d+/);
  await expect(stores).toContainText('1/2');

  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(stores).toContainText('Full');
  await page.getByRole('button', { name: 'Redo', exact: true }).click();
  await expect(stores).toContainText('1/2');
  await expect(page.getByRole('button', { name: 'Redo', exact: true })).toBeDisabled();
  // Ctrl+Z outside a text field undoes as well.
  await page.locator('.dash-body h1').click();
  await page.keyboard.press('Control+z');
  await expect(stores).toContainText('Full');
  await expect(page.getByRole('button', { name: 'Redo', exact: true })).toBeEnabled();

  await page.getByRole('button', { name: 'Done' }).click();
  await expect(outline).toBeHidden();
  await expectSampleDrawn(page);
});

test('as an animated summary the page plays scene after scene, is moved through with its controls, and passes an accessibility check', async () => {
  const pickFormat = async (name: RegExp) => {
    await page.getByRole('button', { name: 'Edit' }).click();
    await page.getByRole('tab', { name: 'Look' }).click();
    await page.getByRole('radio', { name }).click();
    await expect(page.locator('.edit-status')).toHaveText(/Saved as version \d+/);
    await page.getByRole('button', { name: 'Done' }).click();
  };
  await pickFormat(/Animated summary/);
  const frame = frameOf(page);
  const controls = frame.getByRole('group', { name: 'Animated summary' });
  await expect(controls).toBeVisible();
  // Its five blocks are five scenes, one shown at a time, and it plays by itself.
  await expect(controls.getByRole('button', { name: 'Pause' })).toBeVisible();
  await expect(frame.locator('.pt-block')).toHaveCount(5);
  await expect(frame.locator('.pt-block.pt-scene-on')).toHaveCount(1);
  await controls.getByRole('button', { name: 'Pause' }).click();
  const scene = async () => Number(/Scene (\d) of 5/.exec((await controls.locator('.pt-player-count').textContent()) ?? '')?.[1]);
  const at = await scene();
  await controls.getByRole('button', { name: 'Next scene' }).click();
  await expect(controls.locator('.pt-player-count')).toHaveText(`Scene ${Math.min(at + 1, 5)} of 5`);
  await controls.getByRole('button', { name: 'Previous scene' }).click();
  await expect(controls.locator('.pt-player-count')).toHaveText(`Scene ${at} of 5`);

  for (const theme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: theme });
    await page.evaluate(async () => {
      const doc = (globalThis as unknown as { document: { getAnimations(): { finished: Promise<unknown> }[] } }).document;
      await Promise.all(doc.getAnimations().map((a) => a.finished));
    });
    const result = await new AxeBuilder({ page }).include('iframe.dash-frame').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
    expect(result.violations.map((v) => `${theme}: ${v.id} at ${v.nodes.map((n) => n.target.join(' ')).join('; ')}`)).toEqual([]);
  }
  await page.emulateMedia({ colorScheme: null });

  // Editing shows every scene, still, one under another; back to a panel, it is the sample as it was.
  await page.getByRole('button', { name: 'Edit' }).click();
  await expect(frame.locator('.pt-player')).toBeHidden();
  await expect(frame.locator('.pt-block').last()).toBeVisible();
  await page.getByRole('button', { name: 'Done' }).click();
  await pickFormat(/^Panel/);
  await expectSampleDrawn(page);
});

test('a page made outside the platform is uploaded, reads the team’s data in its sandbox, and a lead allows it', async () => {
  const html = `<!doctype html><html><head><title>Outside report</title>
<script type="application/json" id="platform">{"data": {"totals": {"dataset": "sample_sales_totals"}}, "sites": ["https://cdn.example.com"]}</script>
</head><body><h1>Outside report</h1><p id="orders">waiting</p>
<script>platform.onData(function (s) { document.getElementById('orders').textContent = 'Orders: ' + s.data.totals.rows[0].orders + ' · ' + (window.origin === 'null' ? 'sandboxed' : 'open'); });</script>
</body></html>`;
  // The tests after this one go on from where the one before left the page.
  const before = page.url();
  await page.goto('/');
  await page.locator('.page-upload input[type="file"][accept]').setInputFiles({ name: 'outside.html', mimeType: 'text/html', buffer: Buffer.from(html) });
  await expect(page).toHaveURL(/\/d\/outside-report\?version=draft$/);
  const frame = page.frameLocator('iframe.page-frame');
  await expect(frame.locator('#orders')).toHaveText(/^Orders: \d+ · sandboxed$/);
  // Nothing in it to select, to edit by touching or to picture: Edit opens its files.
  await page.getByRole('button', { name: 'More actions' }).click();
  await expect(page.getByRole('menuitem', { name: 'Select a part' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Edit' }).click();
  const panel = page.getByRole('tabpanel', { name: 'Page' });
  await expect(panel.getByRole('heading', { name: 'Runs closed' })).toBeVisible();
  await expect(panel.getByText('https://cdn.example.com')).toBeVisible();
  for (const theme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: theme });
    // The page takes the theme a moment later, and its colors fade into it: measured once they settle.
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await page.evaluate(async () => {
      const doc = (globalThis as unknown as { document: { getAnimations(): { finished: Promise<unknown> }[] } }).document;
      await Promise.all(doc.getAnimations().map((a) => a.finished));
    });
    const result = await new AxeBuilder({ page }).include('.inspector').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
    expect(result.violations.map((v) => `${theme}: ${v.id} at ${v.nodes.map((n) => `${n.target.join(' ')} (${n.failureSummary ?? ''})`).join('; ')}`)).toEqual([]);
  }
  await page.emulateMedia({ colorScheme: null });
  await panel.getByRole('button', { name: 'Allow it' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Allow it' }).click();
  await expect(panel.getByRole('heading', { name: 'Allowed' })).toBeVisible();
  await expect(page.locator('iframe.page-frame')).toHaveAttribute('sandbox', /allow-popups/);
  await expect(frame.locator('#orders')).toHaveText(/^Orders: \d+ · sandboxed$/);
  await page.goto(before);
  await expectSampleDrawn(page);
});

test('the interface switches to Spanish, keeps it after a reload, and back to English', async () => {
  const person = page.locator('button.person');
  expect(downloaded(scripts, SPANISH)).toBe(false);
  await person.click();
  await page.getByRole('menuitemradio', { name: 'Español' }).click();
  await expect(page.getByRole('menuitemradio', { name: 'Español' })).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByText('Idioma')).toBeVisible();
  // Spanish is a file of its own, downloaded when it is picked.
  expect(downloaded(scripts, SPANISH)).toBe(true);
  await page.keyboard.press('Escape');

  await page.reload();
  await expect(page.getByRole('button', { name: 'Compartir' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Más acciones' })).toBeVisible();
  // The draft edited above was not published again.
  await expect(page.locator('.dash-titles .tag')).toHaveText('Cambios sin publicar');
  await expectSampleDrawn(page);

  await person.click();
  await page.getByRole('menuitemradio', { name: 'English' }).click();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: 'Share' })).toBeVisible();
});

test('a skill folder imported as a guide reads in its reader: the tree, a link to a file, a search', async () => {
  const team = ((await (await page.request.get('/api/me')).json()) as { active_team: string }).active_team;
  const folder = [
    {
      path: 'orders-guide/SKILL.md',
      text: '---\nname: orders-guide\ndescription: Use when someone asks how orders are counted\n---\n\n# Orders guide\n\nRead `references/order-rules.md` first. Queries are in `sql/`.\n',
    },
    {
      path: 'orders-guide/references/order-rules.md',
      text: '# Order rules\n\n## Valid order\n\nAn order counts once it is paid.\n\n## Refunds\n\nA refund within 30 days cancels the order.\n\n## Channels\n\nOnline and stores.\n',
    },
    { path: 'orders-guide/sql/orders.sql', text: '-- Orders by day\nSELECT day, count() FROM orders GROUP BY day\n' },
    { path: 'orders-guide/notes/draft.md', text: '# Draft\n\nOld notes.\n' },
  ];
  const imported = await page.request.post(`/api/admin/teams/${team}/guides/import`, { data: { files: folder }, headers: { origin: new URL(BASE_URL).origin } });
  expect(imported.ok()).toBe(true);

  await page.goto(`/admin/t/${team}?tab=guides`);
  // A light row per guide: the whole row opens it, the other actions wait in its menu.
  const row = page.getByRole('listitem').filter({ has: page.getByRole('link', { name: 'Open orders-guide' }) });
  await expect(row).toContainText('3 files');
  await expect(row.getByRole('link', { name: '1 not mentioned' })).toHaveAttribute('href', /guide=orders-guide&show=unmentioned$/);
  await row.getByRole('button', { name: 'Actions for orders-guide' }).click();
  await expect(page.getByRole('menuitem', { name: 'Replace with folder…' })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('link', { name: 'Open orders-guide' }).click();
  await expect(page.getByText('Use when someone asks how orders are counted')).toBeVisible();
  const tree = page.getByRole('tree', { name: 'Files of the guide' });
  await expect(tree.getByRole('treeitem', { name: /^SKILL\.md/ })).toHaveAttribute('aria-selected', 'true');
  // Nothing names the draft: it is marked, to prune it.
  await expect(tree.getByRole('treeitem', { name: /^draft\.md/ })).toContainText('Not mentioned by any other file of the guide');

  // Words naming a file of the guide open it.
  await page.getByRole('link', { name: 'references/order-rules.md' }).click();
  await expect(page).toHaveURL(/file=references\/order-rules\.md/);
  await expect(page.getByRole('heading', { name: /Refunds/ })).toBeVisible();
  await expect(page.getByText('the assistant reads it whole')).toBeVisible();
  await expect(tree.getByRole('treeitem', { name: /^order-rules\.md/ })).toHaveAttribute('aria-selected', 'true');

  // A search inside the files goes to the line it found.
  await page.getByRole('group', { name: 'Look in' }).getByRole('button', { name: 'Contents' }).click();
  await page.getByRole('searchbox').fill('refund days');
  await page.getByRole('button', { name: /A refund within 30 days/ }).click();
  await expect(page.locator('.md [data-line="9"]')).toHaveText('A refund within 30 days cancels the order.');
  await expect(page.locator('.md [data-line="9"]')).toBeInViewport();

  await page.getByRole('link', { name: 'Back to guides' }).click();
  await expect(page.getByRole('link', { name: 'Open orders-guide' })).toBeVisible();
});

test('a question scheduled for the analysis assistant runs when asked, and its answer arrives by email because it holds', async () => {
  await page.goto('/analysis');
  await page.getByRole('button', { name: 'Scheduled' }).click();
  const panel = page.getByRole('complementary', { name: 'Scheduled questions' });
  await panel.getByRole('button', { name: 'Schedule a question' }).click();
  await panel.getByRole('textbox', { name: 'Question' }).fill('Are returns too high this week?');
  await panel.getByRole('checkbox', { name: 'Send it only when something holds' }).check();
  await panel.getByRole('textbox', { name: 'Send it only when' }).fill('returns go above 5 %');
  await panel.getByRole('button', { name: 'Schedule', exact: true }).click();
  await expect(panel.getByText('Scheduled question saved.')).toBeVisible();
  await panel.getByRole('button', { name: 'Run now' }).click();
  await expect(panel.getByText(/It runs within a minute/)).toBeVisible();
  // This suite's server checks every second; the scripted assistant finds that it holds.
  const alerts = () =>
    readFileSync(OUTBOX, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { to: string; subject: string; text: string })
      .filter((m) => m.subject === '⚠ Investigation: Are returns too high this week?');
  await expect.poll(() => alerts().length, { timeout: 20_000 }).toBe(1);
  const [mail] = alerts();
  expect(mail).toMatchObject({ to: ADMIN_EMAIL });
  expect(mail!.text).toContain(`⚠ ${SCRIPTED.holds}`);
  expect(mail!.text).toContain(SCRIPTED.conclusion);
  expect(mail!.text).toContain('It is sent only when: returns go above 5 %');
  // The answer is one of the person's conversations, linked from the list.
  await page.reload();
  await page.getByRole('button', { name: 'Scheduled' }).click();
  await expect(panel.getByText(/Last answer .*: sent\./)).toBeVisible();
  await panel.getByRole('link', { name: 'Open it' }).click();
  await expect(page.getByText(SCRIPTED.conclusion)).toBeVisible();
});

test('a block gets a comment and a reply in the side panel, and the thread is resolved', async () => {
  await page.goto(`/d/${DASHBOARD}`);
  await page.getByRole('button', { name: 'Comments', exact: true }).click();
  await page.getByRole('button', { name: 'New comment' }).click();
  await page.getByRole('combobox', { name: 'New comment' }).fill('Is this the whole month?');
  await page.getByRole('button', { name: 'Send' }).click();
  const thread = page.getByRole('article', { name: /^Thread started by/ });
  await expect(thread.getByText('Is this the whole month?')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Comments: 1 open' })).toBeVisible();
  await thread.getByRole('button', { name: 'Reply' }).click();
  await page.getByRole('combobox', { name: 'Reply' }).fill('Yes, up to yesterday.');
  await thread.getByRole('button', { name: 'Send' }).click();
  await expect(thread.getByText('Yes, up to yesterday.')).toBeVisible();
  for (const theme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: theme });
    await page.evaluate(async () => {
      const doc = (globalThis as unknown as { document: { getAnimations(): { finished: Promise<unknown> }[] } }).document;
      await Promise.all(doc.getAnimations().map((a) => a.finished));
    });
    const result = await new AxeBuilder({ page }).include('.comments-panel').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
    expect(result.violations.map((v) => `${theme}: ${v.id} at ${v.nodes.map((n) => n.target.join(' ')).join('; ')}`)).toEqual([]);
  }
  await page.emulateMedia({ colorScheme: null });
  await thread.getByRole('button', { name: 'Resolve' }).click();
  await expect(page.getByText(/^No open comments\./)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Comments', exact: true })).toBeVisible();
});

test('a team lead connects another application and decides which of its tools the assistant may read', async () => {
  const team = ((await (await page.request.get('/api/me')).json()) as { active_team: string }).active_team;
  // A pretend CRM behind an MCP server, wanting a key in X-API-Key.
  const fake = await startFakeApp();
  try {
    await page.goto(`/admin/t/${team}?tab=apps`);
    await page.getByRole('button', { name: 'Add an application' }).click();
    await page.getByLabel('Name', { exact: true }).fill('crm');
    await page.getByLabel('Address of the MCP server').fill(fake.url);
    await page.getByLabel('What it is (the assistant reads it)').fill('Customers and contracts');
    await page.getByLabel('Header for the key').fill('X-API-Key');
    await page.getByLabel('Value of the header').fill('wrong-key');
    await page.getByRole('button', { name: 'Connect and read its tools' }).click();
    await expect(page.getByText('The server refused the key: check the header and its value.')).toBeVisible();
    await page.getByLabel('Value of the header').fill('test-key');
    await page.getByRole('button', { name: 'Connect and read its tools' }).click();
    await expect(page.getByText(/Connected\. Tools it offers: 5\./)).toBeVisible();
    await expect(page.getByText('Tools to decide about: 5')).toBeVisible();
    // Nothing is used until a lead decides; the server's hint is only a suggestion.
    const tools = page.getByRole('table', { name: 'Tools of crm' });
    const row = tools.getByRole('row').filter({ hasText: 'find_customer' });
    await expect(row.getByText('To decide')).toBeVisible();
    await expect(row.getByText('The server suggests: Read')).toBeVisible();
    await row.getByRole('combobox', { name: 'Decision about find_customer' }).selectOption('read');
    await row.getByRole('button', { name: /Save find_customer/ }).click();
    await expect(row.getByText('Enabled', { exact: true })).toBeVisible();
    await expect(page.getByText('Tools to decide about: 4')).toBeVisible();
    await expect(page.getByRole('link', { name: /Applications/ })).toContainText('4');
    // Tools the team has no use for, blocked together.
    await page.getByRole('radio', { name: 'To decide (4)' }).click();
    await tools.getByRole('checkbox', { name: 'Select open_tickets' }).check();
    await tools.getByRole('checkbox', { name: 'Select slow_report' }).check();
    await page.getByRole('group', { name: 'Selected: 2' }).getByRole('button', { name: 'Block' }).click();
    await expect(page.getByText('Decided: 2 tools, as Blocked.')).toBeVisible();
    await expect(page.getByText('Tools to decide about: 2')).toBeVisible();
    await page.getByRole('radio', { name: 'All (5)' }).click();

    // An action: the assistant proposes it in the chat, and it runs only when the person confirms it.
    const del = tools.getByRole('row').filter({ hasText: 'delete_customer' });
    await del.getByRole('combobox', { name: 'Decision about delete_customer' }).selectOption('action');
    await del.getByRole('button', { name: /Save delete_customer/ }).click();
    await expect(del.getByText('Enabled, with confirmation')).toBeVisible();
    await page.goto(`/d/${DASHBOARD}`);
    await page.getByRole('button', { name: 'Assistant' }).click();
    await page.getByPlaceholder('Ask for a change or a figure…').fill(`Please ${SCRIPTED.actionWords}`);
    await page.getByRole('button', { name: 'Send' }).click();
    const card = page.getByRole('region', { name: 'crm: delete_customer' });
    await expect(card.getByText('The assistant wants to do this in crm: Delete a customer')).toBeVisible();
    await expect(card.getByText('C-3')).toBeVisible();
    await expect(page.getByText(SCRIPTED.answer).last()).toBeVisible();
    expect(fake.state.calls.some((c) => c.tool === 'delete_customer')).toBe(false);
    for (const theme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: theme });
      // Colors fade into the other theme: measured once they settle.
      await page.evaluate(async () => {
        const doc = (globalThis as unknown as { document: { getAnimations(): { finished: Promise<unknown> }[] } }).document;
        await Promise.all(doc.getAnimations().map((a) => a.finished));
      });
      const result = await new AxeBuilder({ page }).include('.chat-action').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
      expect(result.violations.map((v) => `${theme}: ${v.id} at ${v.nodes.map((n) => `${n.target.join(' ')} (${n.failureSummary ?? ''})`).join('; ')}`)).toEqual([]);
    }
    await page.emulateMedia({ colorScheme: null });
    await card.getByRole('button', { name: 'Confirm and run' }).click();
    await expect(card.getByText('Done: you confirmed it and it ran.')).toBeVisible();
    expect(fake.state.calls.filter((c) => c.tool === 'delete_customer')).toEqual([{ tool: 'delete_customer', args: { id: 'C-3' } }]);
    await page.getByRole('button', { name: 'Assistant' }).click();
  } finally {
    await fake.close();
  }
});

test('an application of personal accounts: the lead signs in to it as themselves, at the application, and comes back connected', async () => {
  const team = ((await (await page.request.get('/api/me')).json()) as { active_team: string }).active_team;
  // A pretend CRM whose MCP server signs people in (OAuth), each seeing their own customers.
  const fake = await startFakeApp(0, { oauth: { people: { ada: ['C-1'] } } });
  try {
    await page.goto(`/admin/t/${team}?tab=apps`);
    await page.getByRole('button', { name: 'Add an application' }).click();
    await page.getByLabel('Name', { exact: true }).fill('people_crm');
    await page.getByLabel('Address of the MCP server').fill(fake.url);
    await page.getByLabel('What it is (the assistant reads it)').fill('Customers, as each person sees them');
    await page.getByLabel('Who the application sees asking').selectOption('person');
    await page.getByRole('button', { name: 'Connect and read its tools' }).click();
    await expect(page.getByText('Application added. Connect your account in it to read its tools.')).toBeVisible();
    const card = page.locator('.panel').filter({ has: page.getByRole('heading', { name: /people_crm/ }) });
    await expect(card).toContainText('each person’s account (0 connected)');
    await card.getByRole('button', { name: 'Connect my account' }).click();
    // The application's own sign-in page, then back to the platform.
    await page.getByRole('link', { name: 'Sign in as ada' }).click();
    await expect(page).toHaveURL(/\/security\?app=people_crm#apps$|\/security#apps$/);
    await expect(page.getByText('Your account in people_crm is connected.')).toBeVisible();
    const mine = page.getByRole('region', { name: 'Applications' });
    await expect(mine.getByRole('listitem').filter({ hasText: 'people_crm' })).toContainText('Connected');
    // Its tools were read with the lead's account.
    await page.goto(`/admin/t/${team}?tab=apps`);
    await expect(card).toContainText('each person’s account (1 connected)');
    await expect(card.getByRole('table', { name: 'Tools of people_crm' })).toContainText('whoami');
  } finally {
    await fake.close();
  }
});

test('an installation admin installs a plugin from the gallery, and is told it loads at the next start', async () => {
  await page.goto('/admin');
  const panel = page.locator('.panel').filter({ has: page.getByRole('heading', { name: 'Plugins', level: 2 }) });
  // The platform's own plugins, and the gallery's (the repository's, read from disk here).
  await expect(panel.getByRole('listitem').filter({ hasText: 'Excel' })).toContainText('Comes with the platform');
  const gauge = panel.getByRole('listitem').filter({ hasText: 'A figure on a half-circle dial' });
  await expect(gauge).toContainText('Adds components.');
  await gauge.getByRole('button', { name: 'Install' }).click();
  await expect(panel.getByText('Gauge is installed. Start the server again to load it.')).toBeVisible();
  await expect(panel.getByText('gauge 1.0.0, installed')).toBeVisible();
  await expect(gauge).toContainText('Installed');
  const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  expect(result.violations.map((v) => `${v.id} at ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([]);
});

test('an organization admin connects its directory: SCIM adds a person whose group gives a team, and deactivating them takes it away', async () => {
  const team = ((await (await page.request.get('/api/me')).json()) as { active_team: string }).active_team;
  const org = team.split('/')[0]!;
  // An identity provider that answers its discovery: the directory works within the organization's single sign-on.
  let issuer = '';
  const idp = createServer((req, res) => {
    res.writeHead(req.url === '/.well-known/openid-configuration' ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks` }));
  });
  await new Promise<void>((resolve) => idp.listen(0, '127.0.0.1', resolve));
  issuer = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
  try {
    await page.goto(`/admin/o/${org}`);
    const directory = page.locator('.panel').filter({ has: page.getByRole('heading', { name: 'Directory sync (SCIM)' }) });
    await expect(directory.getByText(/Set up single sign-on first/)).toBeVisible();
    await expect(directory.getByRole('button', { name: 'Create token' })).toBeDisabled();
    await page.getByRole('button', { name: 'Set up single sign-on' }).click();
    await page.getByLabel('Name on the button').fill('Company login');
    await page.getByLabel('Issuer').fill(issuer);
    await page.getByLabel('Client ID').fill('platform');
    await page.getByLabel('Client secret').fill('e2e-client-secret');
    await page.getByLabel('Email domains').fill('example.org');
    await page.getByRole('button', { name: 'Add a rule' }).click();
    await page.getByLabel('Group of rule 1').fill('Analysts');
    await page.getByLabel('Team of rule 1').selectOption({ label: 'Sales' });
    await page.getByLabel('Role of rule 1').selectOption('editor');
    await page.getByRole('form', { name: 'Single sign-on' }).getByRole('button', { name: 'Save' }).click();
    await expect(page.getByText('Company login', { exact: true })).toBeVisible();

    await directory.getByRole('button', { name: 'Create token' }).click();
    const token = await directory.getByLabel('The directory’s token').inputValue();
    expect(token).toMatch(/^scim_/);
    await expect(directory).toContainText('/scim/v2');
    await expect(directory).toContainText('Copy it now: it is not shown again.');

    // The directory, as Microsoft Entra ID calls it.
    const scim = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${BASE_URL}/scim/v2${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/scim+json' },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, json: (res.status === 204 ? null : await res.json()) as { id: string; active: boolean } };
    };
    const person = await scim('POST', '/Users', {
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
      userName: 'nora@example.org',
      name: { givenName: 'Nora', familyName: 'Vidal' },
      emails: [{ value: 'nora@example.org', type: 'work', primary: true }],
      active: true,
    });
    expect(person.status).toBe(201);
    expect((await scim('POST', '/Groups', { displayName: 'Analysts', members: [{ value: person.json.id }] })).status).toBe(201);
    const nora = async () =>
      ((await (await page.request.get(`/api/admin/teams/${team}`)).json()) as { members: { email: string; role: string; sso: boolean }[] }).members.filter((m) => m.email === 'nora@example.org');
    expect(await nora()).toMatchObject([{ role: 'editor', sso: true }]);
    await page.reload();
    await expect(directory).toContainText('1 active person · 0 deactivated · 1 group');

    // Deactivated in the directory: out of the team at once, and in the activity log.
    const off = await scim('PATCH', `/Users/${person.json.id}`, { schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'], Operations: [{ op: 'Replace', path: 'active', value: 'False' }] });
    expect(off.json.active).toBe(false);
    expect(await nora()).toEqual([]);
    await page.reload();
    await expect(directory).toContainText('0 active people · 1 deactivated · 1 group');
    await expect(page.getByText('Person deactivated by the directory')).toBeVisible();
    const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
    expect(result.violations.map((v) => `${v.id} at ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([]);
  } finally {
    // The sign-in page of the tests that follow offers no provider.
    await page.request.delete(`/api/admin/orgs/${org}/sso`, { headers: { origin: new URL(BASE_URL).origin } });
    idp.close();
  }
});

test('a team lead adds a database agent, starts it in the database’s network, and a connection reaches its database through it', async () => {
  const team = ((await (await page.request.get('/api/me')).json()) as { active_team: string }).active_team;
  // A ClickHouse the agent reaches: it answers with its databases and a row.
  const db = createServer((req, res) => {
    let sql = '';
    req.on('data', (chunk: Buffer) => (sql += chunk.toString()));
    req.on('end', () => {
      const rows = sql.includes('system.databases') ? [['name'], ['String'], ['sales_es']] : [['n'], ['UInt64'], [1]];
      res.end(`${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
    });
  });
  await new Promise<void>((resolve) => db.listen(0, '127.0.0.1', resolve));
  const port = (db.address() as AddressInfo).port;
  const stop = new AbortController();
  let running: Promise<void> | undefined;
  try {
    await page.goto(`/admin/t/${team}?tab=connections`);
    const agents = page.getByRole('region', { name: 'Database agents' });
    await agents.getByRole('button', { name: 'Add an agent' }).click();
    await agents.getByLabel('Name of the agent').fill('office');
    await agents.getByRole('button', { name: 'Create and show its token' }).click();
    const token = await agents.getByLabel('Token of office').inputValue();
    expect(token).toMatch(/^agt_/);
    await expect(agents.locator('.agent-command')).toContainText(`AGENT_TOKEN=${token}`);
    await expect(agents.getByText('Not connected', { exact: true })).toBeVisible();

    // The agent, as `node dist/cli.js agent` runs it, allowed to reach that database only.
    running = runAgent({ url: BASE_URL, token, allow: parseAllow(`127.0.0.1:${port}`), signal: stop.signal, log: () => undefined });
    await expect(async () => {
      await page.reload();
      await expect(agents.getByText('Connected', { exact: true })).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: 15_000 });
    await expect(agents).toContainText(`Allows: 127.0.0.1:${port}`);

    await page.getByRole('button', { name: 'New connection' }).click();
    const form = page.locator('form.panel');
    await form.getByLabel('Name').fill('remote');
    await form.getByLabel(/^Address/).fill(`http://127.0.0.1:${port}`);
    await form.getByLabel('Database user').fill('reader');
    await form.getByLabel('Password').fill('reader-password');
    await form.getByLabel('Reached').selectOption('office');
    await form.getByRole('button', { name: 'Check credential' }).click();
    await form.getByLabel('sales_es').check();
    await form.getByRole('button', { name: 'Save connection' }).click();
    const card = page.locator('.panel').filter({ has: page.getByRole('heading', { name: /^remote/ }) });
    await expect(card).toContainText('through the agent office');
    await card.getByRole('button', { name: 'Test' }).click();
    await expect(card.getByText('It works and reaches every chosen database.')).toBeVisible();
    await expect(agents).toContainText('Used by: remote');
  } finally {
    stop.abort();
    await running?.catch(() => undefined);
    db.close();
  }
});

test('the main pages pass an accessibility check (WCAG 2.1 AA) in both themes, the dashboard with its frame', async () => {
  const team = ((await (await page.request.get('/api/me')).json()) as { active_team: string }).active_team;
  const problems: string[] = [];
  for (const theme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: theme });
    for (const path of ['/', '/?scope=templates', `/d/${DASHBOARD}`, '/new', '/analysis', `/admin/t/${team}`, `/admin/t/${team}?tab=connections`, `/admin/t/${team}?tab=apps`, '/security']) {
      await page.goto(path);
      if (path.startsWith('/d/')) await expectSampleDrawn(page);
      else await expect(page.locator('h1').first()).toBeVisible();
      const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
      for (const v of result.violations) problems.push(`${theme} ${path}: ${v.id} (${v.impact}) at ${v.nodes.slice(0, 2).map((n) => n.target.join(' ')).join(', ')}`);
    }
  }
  await page.emulateMedia({ colorScheme: null });
  expect(problems).toEqual([]);
});

test('a dashboard whose data is in the cache draws in under two seconds', async () => {
  await page.goto(`/d/${DASHBOARD}`);
  await expectSampleDrawn(page);
  const started = Date.now();
  await page.reload();
  await expectSampleDrawn(page);
  expect(Date.now() - started).toBeLessThan(2_000);
});

test('two-step sign-in is turned on in Security, and the next sign-in asks for a code from the app', async () => {
  await page.goto('/security');
  await page.getByRole('button', { name: 'Turn on' }).click();
  // What an authenticator app would compute from the key the page shows.
  const key = ((await page.locator('.tf-secret').textContent()) ?? '').replace(/\s+/g, '');
  const appCode = (ahead = 0) => codeAt(fromBase32(key), stepOf(Date.now()) + ahead);
  await page.getByRole('textbox', { name: 'Code from your app' }).fill(appCode());
  await page.getByRole('button', { name: 'Turn on' }).click();
  await expect(page.getByText(/Keep these recovery codes somewhere safe/)).toBeVisible();
  expect(await page.locator('.tf-codes code').allTextContents()).toHaveLength(10);
  await page.getByRole('button', { name: 'I have saved them' }).click();
  await expect(page.getByText('Two-step sign-in is on. Your other sessions were closed.')).toBeVisible();

  await page.locator('button.person').click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await page.getByLabel('Email').fill(ADMIN_EMAIL);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Two-step sign-in' })).toBeVisible();
  // The code that turned it on does not work twice: the next one does.
  await page.getByRole('textbox', { name: 'Code from your app, or a recovery code' }).fill(appCode(1));
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.locator('button.person')).toBeVisible();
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
