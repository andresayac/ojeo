import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { GuideFile, GuideSearch, TeamGuide } from '../../web/src/api';
import { t } from '../../web/src/i18n';
import { useLocation } from '../../web/src/router';
import { GuideReader } from '../../web/src/pages/GuideReader';
import { fakeServer } from './fake-server';

/**
 * The guide reader as a lead uses it: the guide opens on its instructions,
 * the tree works with the keyboard, words naming a file open it, a search
 * goes to the line it found, and deleting a file opens the next one.
 */

const BASE = '/api/admin/teams/acme/sales/guides/sales-guide';
const START = '/admin/t/acme/sales?tab=guides&guide=sales-guide';

const guide: TeamGuide = {
  name: 'sales-guide',
  description: 'Use when someone asks about orders',
  body: '# Sales guide\n\nStart with `references/rules.md`. Column notes are in `model/columns/`.\n\n## Queries\n\nSee [the orders query](sql/orders.sql).\n\n## Checks\n\nRun the checks.',
  updated_at: '2026-12-01T10:00:00Z',
  updated_by: 'Ana',
};

const entry = (path: string, over: Partial<GuideFile> = {}): GuideFile => ({
  path,
  size: 100,
  title: '',
  updated_at: '2026-12-01T10:00:00Z',
  updated_by: 'Ana',
  reads: 'whole',
  mentioned: true,
  ...over,
});

const RULES = '# Rules\n\n## Refunds\n\nA refund within 30 days cancels the order.\n\n## Valid sale\n\nPaid orders count.';
const BODIES: Record<string, string> = {
  'references/rules.md': RULES,
  'references/old.md': '# Old notes',
  'sql/orders.sql': '-- Orders\nSELECT 1\nFROM orders\nWHERE refunded_at IS NULL',
  ...Object.fromEntries(Array.from({ length: 14 }, (_, i) => [`model/columns/c${i + 1}.md`, `# c${i + 1}`])),
};

function Harness() {
  // As the team's administration does: the file, and the filter the list of guides asks for, come from the address.
  const { query } = useLocation();
  return (
    <GuideReader
      team="acme/sales"
      name="sales-guide"
      file={query.get('file')}
      unmentioned={query.get('show') === 'unmentioned'}
      summary={undefined}
      reload={async () => {}}
    />
  );
}

function setup(start = START, description = guide.description) {
  let files = Object.keys(BODIES).map((path) =>
    entry(path, {
      size: BODIES[path]!.length,
      mentioned: path !== 'references/old.md',
      reads: path === 'references/rules.md' ? 'outline' : 'whole',
    }),
  );
  // Files deleted from the guide, which its next import leaves out.
  let removed: string[] = [];
  const routes: Record<string, Parameters<typeof fakeServer>[0][string]> = {
    [`GET ${BASE}`]: () => ({ ...guide, description }),
    [`GET ${BASE}/files`]: () => ({ files, removed }),
    [`DELETE ${BASE}/removed`]: () => {
      const allowed = removed.length;
      removed = [];
      return { allowed };
    },
    [`GET ${BASE}/search`]: (r): GuideSearch => ({
      query: r.query.get('q') ?? '',
      total: 1,
      words: ['refund'],
      matches: [{ guide: 'sales-guide', file: 'references/rules.md', line: 5, heading: 'Refunds', text: 'A refund within 30 days cancels the order.' }],
    }),
  };
  for (const path of Object.keys(BODIES)) {
    routes[`GET ${BASE}/files/${path}`] = () => ({ ...entry(path), size: BODIES[path]!.length, body: BODIES[path] });
    routes[`DELETE ${BASE}/files/${path}`] = () => {
      files = files.filter((f) => f.path !== path);
      removed = [...removed, path];
      return { ok: true };
    };
  }
  const server = fakeServer(routes);
  history.replaceState(null, '', start);
  render(<Harness />);
  return server;
}

beforeEach(() => {
  // Nothing is laid out in jsdom: scrolling is only recorded.
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const tree = () => screen.getByRole('tree', { name: t('team.guides.reader.filesLabel') });
const item = (name: string | RegExp) => within(tree()).getByRole('treeitem', { name });

describe('the guide reader', () => {
  it('opens on the instructions, under the guide’s description and figures, with the tree beside them', async () => {
    setup();
    await screen.findByText('Use when someone asks about orders');
    expect(screen.getByRole('heading', { name: /Sales guide/, level: 2 })).toBeTruthy();
    expect(item(/^SKILL\.md/).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByText(/the assistant reads it whole each time it uses the guide/)).toBeTruthy();
    // A folder of many files starts collapsed; the others open.
    expect(item(/^columns/).getAttribute('aria-expanded')).toBe('false');
    expect(item(/^references/).getAttribute('aria-expanded')).toBe('true');
    // A file nothing mentions says so.
    expect(item(/^old\.md/).textContent).toContain(t('team.guides.reader.notMentioned'));
    // Three headings: an outline.
    expect(screen.getAllByRole('link', { name: 'Queries' }).length).toBeGreaterThan(0);
  });

  it('moves through the tree with the keyboard and opens a file with Enter', async () => {
    setup();
    const user = userEvent.setup({ delay: null });
    await user.click(await screen.findByRole('treeitem', { name: /^columns/ }));
    expect(item(/^columns/).getAttribute('aria-expanded')).toBe('true');
    await user.keyboard('{ArrowLeft}');
    expect(item(/^columns/).getAttribute('aria-expanded')).toBe('false');
    await user.keyboard('{ArrowRight}');
    expect(item(/^columns/).getAttribute('aria-expanded')).toBe('true');
    await user.keyboard('{ArrowRight}');
    expect(document.activeElement).toBe(item(/^c1\.md/));
    await user.keyboard('{ArrowLeft}');
    expect(document.activeElement).toBe(item(/^columns/));
    await user.keyboard('{ArrowUp}{ArrowUp}');
    expect(document.activeElement).toBe(item(/^SKILL\.md/));
    await user.keyboard('{End}{Enter}');
    await waitFor(() => expect(location.search).toContain('file=sql/orders.sql'));
    expect(await screen.findByText('FROM orders')).toBeTruthy();
    expect(item(/^orders\.sql/).getAttribute('aria-selected')).toBe('true');
  });

  it('opens a file named in the text, shows a folder named in it, and says how the assistant reads each file', async () => {
    setup();
    const user = userEvent.setup({ delay: null });
    await user.click(await screen.findByRole('link', { name: 'references/rules.md' }));
    await screen.findByText('A refund within 30 days cancels the order.');
    expect(location.search).toContain('file=references/rules.md');
    expect(screen.getByText(/the assistant reads its outline, then one section/)).toBeTruthy();
    // The path is in the document's bar; its folder shows the folder in the tree.
    const crumb = screen.getByRole('navigation', { name: t('team.guides.reader.path') });
    expect(crumb.textContent).toContain('rules.md');

    await user.click(item(/^SKILL\.md/));
    await user.click(await screen.findByRole('button', { name: 'model/columns/' }));
    await waitFor(() => expect(item(/^columns/).getAttribute('aria-expanded')).toBe('true'));
    expect(document.activeElement).toBe(item(/^columns/));
  });

  it('searches inside the files and goes to the line found, marking it', async () => {
    const server = setup();
    const user = userEvent.setup({ delay: null });
    await screen.findByText('Use when someone asks about orders');
    await user.click(screen.getByRole('button', { name: t('team.guides.reader.modeContents') }));
    await user.type(screen.getByRole('searchbox'), 'refund');
    const hit = await screen.findByRole('button', { name: /A refund within 30 days/ }, { timeout: 3000 });
    expect(server.to(`GET ${BASE}/search`).at(-1)!.query.get('q')).toBe('refund');
    expect(within(hit).getByText('refund').tagName).toBe('MARK');
    await user.click(hit);
    await waitFor(() => expect(document.querySelector('.md [data-line="5"]')?.classList.contains('is-flash')).toBe(true));
    expect(document.querySelector('.md [data-line="5"]')!.textContent).toBe('A refund within 30 days cancels the order.');
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
  });

  it('filters the files nothing mentions, and deleting one opens the next file', async () => {
    const server = setup();
    const user = userEvent.setup({ delay: null });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await user.click(await screen.findByRole('button', { name: new RegExp(t('team.guides.reader.unmentioned')) }));
    expect(within(tree()).getAllByRole('treeitem').map((li) => li.textContent?.split(/\d/)[0])).toEqual(['references', 'old.md']);
    await user.click(item(/^old\.md/));
    await screen.findByRole('heading', { name: /Old notes/ });
    await act(async () => {
      await user.click(screen.getByRole('button', { name: t('team.guides.file.delete') }));
    });
    await waitFor(() => expect(server.to(`DELETE ${BASE}/files/references/old.md`)).toHaveLength(1));
    await waitFor(() => expect(location.search).toContain('file=references/rules.md'));
    await screen.findByText('A refund within 30 days cancels the order.');
    expect(screen.queryByRole('button', { name: new RegExp(t('team.guides.reader.unmentioned')) })).toBeNull();
    // The last such file gone, the filter goes too: the whole tree shows again.
    expect(item(/^rules\.md/).getAttribute('aria-selected')).toBe('true');
    expect(item(/^SKILL\.md/)).toBeTruthy();
  });

  it('says which deleted files a new import leaves out, and lets them come back', async () => {
    const server = setup(`${START}&file=references/old.md`);
    const user = userEvent.setup({ delay: null });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await screen.findByRole('heading', { name: /Old notes/ });
    await act(async () => {
      await user.click(screen.getByRole('button', { name: t('team.guides.file.delete') }));
    });
    await waitFor(() => expect(server.to(`DELETE ${BASE}/files/references/old.md`)).toHaveLength(1));
    await user.click(item(/^SKILL\.md/));
    const note = await screen.findByText(t('team.guides.removed', { files: 'references/old.md' }));
    await user.click(within(note.closest('.guide-removed')! as HTMLElement).getByRole('button', { name: t('team.guides.removedAllow') }));
    await screen.findByText(t('team.guides.removedAllowed'));
    expect(server.to(`DELETE ${BASE}/removed`)).toHaveLength(1);
    expect(screen.queryByText(t('team.guides.removed', { files: 'references/old.md' }))).toBeNull();
  });

  it('opens with only the files nothing mentions when the list of guides asks for them', async () => {
    setup(`${START}&show=unmentioned`);
    const chip = await screen.findByRole('button', { name: new RegExp(t('team.guides.reader.unmentioned')) });
    expect(chip.getAttribute('aria-pressed')).toBe('true');
    expect(within(tree()).getAllByRole('treeitem').map((li) => li.textContent?.split(/\d/)[0])).toEqual(['references', 'old.md']);
    // The document is still the instructions; the filter goes off like any other.
    expect(screen.getByRole('heading', { name: /Sales guide/, level: 2 })).toBeTruthy();
    await userEvent.setup({ delay: null }).click(chip);
    expect(item(/^SKILL\.md/)).toBeTruthy();
  });

  it('shows the first lines of a long description and all of it on demand, without leaving the guide', async () => {
    // Nothing is laid out in jsdom: a clamped description is taller than its box, an open one is not.
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('is-clamped') ? 260 : 0;
    });
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('is-clamped') ? 102 : 0;
    });
    const long = `Use when someone asks about orders. ${'It covers refunds, channels and regions. '.repeat(25)}`.trim();
    setup(START, long);
    const text = await screen.findByText(long);
    expect(text.classList.contains('is-clamped')).toBe(true);
    // The button comes once the description has been measured, a render after the text.
    const more = await screen.findByRole('button', { name: t('team.guides.reader.showAll') });
    expect(more.getAttribute('aria-expanded')).toBe('false');
    await userEvent.setup({ delay: null }).click(more);
    expect(text.classList.contains('is-clamped')).toBe(false);
    expect(screen.getByRole('button', { name: t('team.guides.reader.showLess') }).getAttribute('aria-expanded')).toBe('true');
    expect(location.search).toBe('?tab=guides&guide=sales-guide');
  });

  it('shows a short description whole, with nothing to open', async () => {
    setup();
    await screen.findByText('Use when someone asks about orders');
    expect(screen.queryByRole('button', { name: t('team.guides.reader.showAll') })).toBeNull();
  });
});
