import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { GuideImport, TeamAdmin, TeamGuide, TeamGuideSummary } from '../../web/src/api';
import { tokensOf } from '../../web/src/guideReader';
import { t } from '../../web/src/i18n';
import { assistantLines, Guides, messageTokens } from '../../web/src/pages/AdminGuides';
import { guideContextLines } from '../../src/shared/skill';
import { contextMessage } from '../../src/ai/prompt';
import { fakeServer } from './fake-server';

/**
 * The list of a team's guides as a lead uses it: a light row per guide that
 * opens it, the other actions in its menu, what the guides cost on every
 * message and the lines the assistant receives, and a page that says what a
 * guide is while there are none.
 */

const BASE = '/api/admin/teams/acme/sales/guides';
const DESCRIPTION = `Use when someone asks why orders or revenue changed between two periods: ${'by region, channel and store; '.repeat(30)}`.trim();

const summary = (over: Partial<TeamGuideSummary> & { name: string }): TeamGuideSummary => ({
  description: 'When someone asks for the weekly sales summary.',
  size: 2_000,
  updated_at: '2026-12-01T10:00:00Z',
  updated_by: 'Ana',
  files: 0,
  files_size: 0,
  unmentioned: 0,
  ...over,
});

const GUIDES: TeamGuideSummary[] = [
  summary({ name: 'campaign-review', description: 'When someone asks how a campaign did.', size: 400, files: 4, files_size: 1_200, unmentioned: 3 }),
  summary({ name: 'sales-analysis', description: DESCRIPTION, size: 9_000, files: 40, files_size: 182_000 }),
  summary({ name: 'weekly-report' }),
];

const team = (guides: TeamGuideSummary[]) => ({ guides }) as unknown as TeamAdmin;

function setup(guides = GUIDES, routes: Parameters<typeof fakeServer>[0] = {}) {
  const reload = vi.fn(async () => {});
  const server = fakeServer(routes);
  history.replaceState(null, '', '/admin/t/acme/sales?tab=guides');
  render(<Guides team="acme/sales" data={team(guides)} reload={reload} />);
  return { server, reload };
}

const list = () => screen.getByRole('list', { name: t('team.guides.list.label') });
const row = (name: string) => screen.getByRole('link', { name: t('team.guides.openNamed', { name }) }).closest('li')!;
const menuOf = async (user: ReturnType<typeof userEvent.setup>, name: string) => {
  await user.click(screen.getByRole('button', { name: t('team.guides.actionsFor', { name }) }));
  return screen.getByRole('menu');
};

beforeEach(() => {
  vi.spyOn(window, 'confirm').mockReturnValue(true);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the list of guides', () => {
  it('shows a light row per guide that opens its reader, with its figures and a one-line description', () => {
    setup();
    const links = within(list()).getAllByRole('link', { name: /^Open / });
    expect(links.map((a) => a.getAttribute('href'))).toEqual([
      '/admin/t/acme/sales?tab=guides&guide=campaign-review',
      '/admin/t/acme/sales?tab=guides&guide=sales-analysis',
      '/admin/t/acme/sales?tab=guides&guide=weekly-report',
    ]);
    const big = row('sales-analysis');
    // The description is there whole, for screen readers; its styles show one line.
    expect(big.querySelector('.guide-row-desc')!.textContent).toBe(DESCRIPTION);
    expect(big.textContent).toContain('40 files');
    expect(big.textContent).toContain(t('team.guides.reader.sizeTitle', { size: '191k' }));
    expect(within(big).getByText(t('team.guides.reader.sizeTitle', { size: '191k' })).closest('[title]')!.getAttribute('title')).toBe(
      t('team.guides.reader.sizeTitle', { size: (191_000).toLocaleString('en') }),
    );
    expect(big.querySelector('time')!.getAttribute('dateTime')).toBe('2026-12-01T10:00:00Z');
    expect(big.querySelector('time')!.getAttribute('title')).toMatch(/^Last change: /);
    // A guide without files says it is only its instructions; no loose buttons in any row.
    expect(row('weekly-report').textContent).toContain(t('team.guides.list.instructionsOnly'));
    expect(within(list()).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(GUIDES.map((g) => t('team.guides.actionsFor', { name: g.name })));
  });

  it('says what every guide adds to every message, and what all of them cost together', () => {
    setup();
    const big = GUIDES[1]!;
    // Its line in the context, as the server writes it, at about four characters a token.
    const line = `  - ${big.name}: ${JSON.stringify(big.description)}`;
    expect(messageTokens(big)).toBe(tokensOf(line.length + 1));
    expect(row('sales-analysis').textContent).toContain(`≈ ${messageTokens(big)} tokens`);
    expect(row('weekly-report').textContent).toContain(`≈ ${messageTokens(GUIDES[2]!)} tokens`);
    const total = tokensOf(guideContextLines(GUIDES).join('\n').length);
    const line1 = screen.getByText(t('team.guides.summary.tokens', { tokens: total.toLocaleString('en') }));
    expect(line1.closest('.guides-summary')!.textContent).toContain('3 of 50 guides');
    expect(line1.closest('.guides-summary')!.textContent).toContain('44 files');
  });

  it('shows how the assistant uses guides on demand, with the exact lines it receives on every message', async () => {
    setup();
    const user = userEvent.setup({ delay: null });
    const toggle = screen.getByRole('button', { name: t('team.guides.how.toggle') });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText(t('team.guides.how.step1.title'))).toBeNull();
    await user.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText(t('team.guides.how.step3.title'))).toBeTruthy();
    // The instructions of the shortest and the longest guide.
    expect(screen.getByText(t('team.guides.how.range', { from: '100', to: '2,300' }))).toBeTruthy();

    await user.click(screen.getByRole('button', { name: t('team.guides.how.showLines') }));
    const shown = document.querySelector('.guides-lines-text')!.textContent;
    expect(shown).toBe(assistantLines(GUIDES));
    // The very lines the server's context message carries for these guides.
    expect(contextMessage({ language: 'en', guides: GUIDES })).toContain(`\n${shown}`);
    expect(shown!.split('\n')).toHaveLength(GUIDES.length + 1);
  });

  it('links the files nothing mentions to the reader with that filter on', () => {
    setup();
    const link = within(row('campaign-review')).getByRole('link', { name: t('team.guides.list.unmentioned', { n: 3 }) });
    expect(link.getAttribute('href')).toBe('/admin/t/acme/sales?tab=guides&guide=campaign-review&show=unmentioned');
    expect(within(row('sales-analysis')).queryByText(/not mentioned/)).toBeNull();
  });

  it('opens the guide when the row is followed, and only its menu when the menu is used', async () => {
    setup();
    const user = userEvent.setup({ delay: null });
    const menu = await menuOf(user, 'sales-analysis');
    expect(location.search).toBe('?tab=guides');
    // A guide with files downloads as its folder, zipped.
    expect(within(menu).getAllByRole('menuitem').map((i) => i.textContent)).toEqual([
      t('team.guides.edit'),
      t('team.guides.downloadZip'),
      t('team.guides.replace'),
      t('team.guides.delete'),
    ]);
    // The keyboard moves through the items and Escape gives the focus back to the button.
    await waitFor(() => expect(document.activeElement).toBe(within(menu).getAllByRole('menuitem')[0]));
    await user.keyboard('{ArrowDown}');
    expect(document.activeElement!.textContent).toBe(t('team.guides.downloadZip'));
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: t('team.guides.actionsFor', { name: 'sales-analysis' }) }));

    await user.click(screen.getByRole('link', { name: t('team.guides.openNamed', { name: 'sales-analysis' }) }));
    expect(location.search).toBe('?tab=guides&guide=sales-analysis');
  });

  it('edits, downloads and deletes a guide from its menu', async () => {
    const guide: TeamGuide = { name: 'weekly-report', description: 'Weekly summary', body: '# Weekly\n\nSteps.', updated_at: '2026-12-01T10:00:00Z', updated_by: 'Ana' };
    const { server, reload } = setup(GUIDES, {
      [`GET ${BASE}/weekly-report`]: () => guide,
      [`DELETE ${BASE}/weekly-report`]: () => ({ ok: true }),
    });
    const user = userEvent.setup({ delay: null });
    const saved: string[] = [];
    // jsdom makes no object URLs: the file saved is the link's name.
    Object.defineProperty(URL, 'createObjectURL', { value: () => 'blob:guide', configurable: true });
    Object.defineProperty(URL, 'revokeObjectURL', { value: () => {}, configurable: true });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      saved.push(this.download);
    });

    await user.click(within(await menuOf(user, 'weekly-report')).getByRole('menuitem', { name: t('team.guides.download') }));
    await waitFor(() => expect(saved).toEqual(['weekly-report.SKILL.md']));
    // One with files, as its folder in a zip the server makes.
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      saved.push(new URL(this.href).pathname);
    });
    await user.click(within(await menuOf(user, 'campaign-review')).getByRole('menuitem', { name: t('team.guides.downloadZip') }));
    await waitFor(() => expect(saved).toEqual(['weekly-report.SKILL.md', `${BASE}/campaign-review/zip`]));

    await user.click(within(await menuOf(user, 'weekly-report')).getByRole('menuitem', { name: t('team.guides.delete') }));
    await waitFor(() => expect(server.to(`DELETE ${BASE}/weekly-report`)).toHaveLength(1));
    expect(window.confirm).toHaveBeenCalledWith(t('team.guides.confirmDelete', { name: 'weekly-report' }));
    await waitFor(() => expect(reload).toHaveBeenCalled());

    await user.click(within(await menuOf(user, 'weekly-report')).getByRole('menuitem', { name: t('team.guides.edit') }));
    expect(await screen.findByRole('heading', { name: t('team.guides.editTitle', { name: 'weekly-report' }) })).toBeTruthy();
    expect(await screen.findByDisplayValue('Weekly summary')).toBeTruthy();
  });

  it('replaces a guide with its folder again, after asking, and refuses a folder that holds another guide', async () => {
    const result: GuideImport = { name: 'campaign-review', status: 'replaced', files: 1, characters: 20, skipped: [] };
    const { server, reload } = setup(GUIDES, { [`POST ${BASE}/import`]: () => result });
    const user = userEvent.setup({ delay: null });
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    const picked = vi.spyOn(input, 'click').mockImplementation(() => {});
    const choose = (files: File[]) => act(async () => {
      Object.defineProperty(input, 'files', { value: files, configurable: true });
      fireEvent.change(input);
    });
    const folder = (name: string) => {
      const file = (path: string, text: string) => Object.defineProperty(new File([text], path.split('/').pop()!), 'webkitRelativePath', { value: path });
      return [file(`${name}/SKILL.md`, `---\nname: ${name}\ndescription: Campaigns\n---\n\nSteps.`), file(`${name}/notes.md`, '# Notes')];
    };

    await user.click(within(await menuOf(user, 'campaign-review')).getByRole('menuitem', { name: t('team.guides.replace') }));
    expect(picked).toHaveBeenCalled();
    await choose(folder('weekly-report'));
    expect(await screen.findByText(t('team.guides.folder.otherGuide', { found: 'weekly-report', name: 'campaign-review' }))).toBeTruthy();
    expect(server.to(`POST ${BASE}/import`)).toHaveLength(0);

    await user.click(within(await menuOf(user, 'campaign-review')).getByRole('menuitem', { name: t('team.guides.replace') }));
    await choose(folder('campaign-review'));
    await waitFor(() => expect(server.to(`POST ${BASE}/import`)).toHaveLength(1));
    expect(window.confirm).toHaveBeenCalledWith(t('team.guides.folder.confirmReplace', { name: 'campaign-review' }));
    expect(server.to(`POST ${BASE}/import`)[0]!.body).toMatchObject({ replace: true, files: [{ path: 'campaign-review/SKILL.md' }, { path: 'campaign-review/notes.md' }] });
    expect(await screen.findByText(/Replaced campaign-review with the folder/)).toBeTruthy();
    expect(reload).toHaveBeenCalled();
  });

  it('says what a guide is while the team has none, with both ways to add one and where the format is described', () => {
    setup([]);
    expect(screen.getByText(t('team.guides.empty.title'))).toBeTruthy();
    expect(screen.getByText(t('team.guides.empty.body'))).toBeTruthy();
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual([t('team.guides.importFolder'), t('team.guides.new')]);
    const format = screen.getByRole('link', { name: t('team.guides.empty.formatLink') });
    expect(format.getAttribute('href')).toBe('https://agentskills.io');
    expect(format.getAttribute('rel')).toContain('noopener');
    // No figures, no list and no explanation to open while there is nothing to count.
    expect(screen.queryByRole('list')).toBeNull();
    expect(screen.queryByRole('button', { name: t('team.guides.how.toggle') })).toBeNull();
  });

  it('keeps a new guide out of reach once the team has as many as it may', () => {
    setup(Array.from({ length: 50 }, (_, i) => summary({ name: `guide-${i}` })));
    const add = screen.getByRole('button', { name: t('team.guides.new') }) as HTMLButtonElement;
    expect(add.disabled).toBe(true);
    expect(add.title).toBe(t('team.guides.full', { max: 50 }));
  });
});
