import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { CommentThread } from '../../web/src/api';
import { t } from '../../web/src/i18n';
import { CommentsPanel } from '../../web/src/pages/dashboard/CommentsPanel';
import { fakeServer } from './fake-server';

/** Comments on a dashboard's blocks: threads by block, @ mentions, starting from a selection, resolving. */

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const BLOCKS = [
  { name: 'Summary', label: 'Summary' },
  { name: 'By campaign', label: 'By campaign' },
];
const PEOPLE = [
  { id: 'u-ana', name: 'Ana', me: false },
  { id: 'u-luis', name: 'Luis', me: true },
];
const thread = (id: string, block: string, more: Partial<CommentThread> = {}): CommentThread => ({
  id,
  block,
  resolved: false,
  resolved_by: null,
  resolved_at: null,
  can_resolve: true,
  comments: [{ id: `${id}-1`, author: 'Ana', mine: false, body: `On ${block}, @Luis`, mentions: [{ id: 'u-luis', name: 'Luis' }], created_at: new Date().toISOString(), edited_at: null }],
  ...more,
});
const BASE = '/api/dashboards/sales/comments';

describe('the comments of a dashboard', () => {
  it('are grouped by block in the order of the page, open or resolved, with the mentions marked', async () => {
    fakeServer({
      [`GET ${BASE}`]: () => ({
        threads: [thread('t2', 'By campaign'), thread('t1', 'Summary'), thread('t3', 'Gone'), thread('t4', 'Summary', { resolved: true, resolved_by: 'Ana', resolved_at: new Date().toISOString() })],
        can_moderate: false,
        people: PEOPLE,
      }),
    });
    const counted: number[] = [];
    render(<CommentsPanel name="sales" blocks={BLOCKS} startOn={null} onStarted={() => undefined} focus={null} onOpenCount={(n) => counted.push(n)} readOnly={false} />);
    const groups = await screen.findAllByRole('region');
    expect(groups.map((g) => g.getAttribute('aria-label'))).toEqual(['Summary', 'By campaign', t('cm.otherBlocks')]);
    expect(within(groups[0]!).getByText('@Luis').className).toBe('mention');
    await waitFor(() => expect(counted.at(-1)).toBe(3));
    const user = userEvent.setup({ delay: null });
    await user.click(screen.getByRole('radio', { name: t('cm.resolved', { n: 1 }) }));
    expect(screen.getAllByRole('region')).toHaveLength(1);
    expect(screen.getByText(/Resolved by Ana|Lo resolvió Ana/)).toBeTruthy();
  });

  it('starts on the block of a selection, and mentions with @ and the keyboard', async () => {
    const server = fakeServer({
      [`GET ${BASE}`]: () => ({ threads: [], can_moderate: false, people: [...PEOPLE, { id: 'u-andres', name: 'Andrea', me: false }] }),
      [`POST ${BASE}`]: (req) => ({ thread: thread('new', (req.body as { block: string }).block) }),
    });
    const started = vi.fn();
    render(<CommentsPanel name="sales" blocks={BLOCKS} startOn="By campaign" onStarted={started} focus={null} onOpenCount={() => undefined} readOnly={false} />);
    const box = await screen.findByRole('combobox', { name: t('cm.new') });
    expect(started).toHaveBeenCalled();
    expect((screen.getByRole('combobox', { name: t('cm.on') }) as HTMLSelectElement).value).toBe('By campaign');
    const user = userEvent.setup({ delay: null });
    const shown = () => within(screen.getByRole('listbox', { name: t('cm.mention'), hidden: true })).queryAllByRole('option', { hidden: true }).map((o) => o.textContent);
    const value = () => (box as HTMLTextAreaElement).value;
    await user.type(box, 'Look @An');
    // Ana and Andrea match; Luis is the person writing.
    await waitFor(() => expect(shown()).toEqual(['Ana', 'Andrea']));
    await user.keyboard('{ArrowDown}');
    await waitFor(() => expect(screen.getByRole('option', { name: 'Andrea' }).getAttribute('aria-selected')).toBe('true'));
    await user.keyboard('{Enter}');
    await waitFor(() => expect(value()).toBe('Look @Andrea '));
    await user.type(box, 'and @Ana', { initialSelectionStart: value().length, initialSelectionEnd: value().length });
    await waitFor(() => expect(shown()).toEqual(['Ana']));
    await user.keyboard('{Tab}');
    await waitFor(() => expect(value()).toBe('Look @Andrea and @Ana '));
    await user.type(box, 'please', { initialSelectionStart: value().length, initialSelectionEnd: value().length });
    await user.click(screen.getByRole('button', { name: t('cm.send') }));
    await waitFor(() =>
      expect(server.to(`POST ${BASE}`)[0]?.body).toEqual({ block: 'By campaign', body: 'Look @Andrea and @Ana please', mentions: ['u-andres', 'u-ana'] }),
    );
    expect(await screen.findByRole('region', { name: 'By campaign' })).toBeTruthy();
  });

  it('is resolved from its thread, and read only on an archived dashboard', async () => {
    const server = fakeServer({
      [`GET ${BASE}`]: () => ({ threads: [thread('t1', 'Summary')], can_moderate: false, people: PEOPLE }),
      [`PUT ${BASE}/t1/resolved`]: () => ({ thread: thread('t1', 'Summary', { resolved: true, resolved_by: 'Luis', resolved_at: new Date().toISOString() }) }),
    });
    const { unmount } = render(<CommentsPanel name="sales" blocks={BLOCKS} startOn={null} onStarted={() => undefined} focus="t1" onOpenCount={() => undefined} readOnly={false} />);
    const user = userEvent.setup({ delay: null });
    await user.click(await screen.findByRole('button', { name: t('cm.resolve') }));
    await waitFor(() => expect(server.to(`PUT ${BASE}/t1/resolved`)[0]?.body).toEqual({ resolved: true }));
    unmount();
    render(<CommentsPanel name="sales" blocks={BLOCKS} startOn={null} onStarted={() => undefined} focus={null} onOpenCount={() => undefined} readOnly />);
    await screen.findByRole('region', { name: 'Summary' });
    expect(screen.queryByRole('button', { name: t('cm.reply') })).toBeNull();
    expect(screen.queryByRole('button', { name: t('cm.new') })).toBeNull();
  });
});
