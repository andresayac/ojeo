import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { OwnComponentVersion, TeamAdmin } from '../../web/src/api';
import { t } from '../../web/src/i18n';
import { OwnComponents } from '../../web/src/pages/AdminComponents';
import { frameAddress } from '../../web/src/pages/dashboard/frame';
import { fakeServer } from './fake-server';

/** The team's own components in the team's settings: the list, and a lead's review of a version. */

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const version = (over: Partial<OwnComponentVersion> = {}): OwnComponentVersion => ({
  version: 2,
  status: 'pending',
  spec: {
    title: 'Goal ring',
    description: 'A ring that fills toward a goal.',
    attributes: { data: { type: 'data', description: 'Data source.', required: true }, goal: { type: 'number', description: 'The goal.' } },
    example: '<pt-x-goal-ring data="sales" goal="100"></pt-x-goal-ring>',
    sample: { sales: { columns: [{ name: 'sales', type: 'UInt64' }], rows: [[42]] } },
  },
  code: "platform.defineComponent('pt-x-goal-ring', { render(ctx) {} });",
  proposed_by: 'Ana',
  proposed_at: new Date().toISOString(),
  reviewed_by: null,
  reviewed_at: null,
  review_note: null,
  frame: { src: '/api/components/own/pt-x-goal-ring/2.js', sha256: 'AbC+/d'.padEnd(43, 'x') + '=' },
  ...over,
});

const team = (): TeamAdmin =>
  ({
    region: { locale: null, currency: null, time_zone: null },
    region_defaults: { locale: 'en-US', currency: 'USD', time_zone: 'UTC' },
    own_components: [
      {
        tag: 'pt-x-goal-ring',
        title: 'Goal ring',
        description: 'A ring that fills toward a goal.',
        approved: { version: 1, by: 'Ana', at: new Date().toISOString() },
        pending: { version: 2, by: 'Ana', at: new Date().toISOString() },
        rejected: null,
      },
    ],
  }) as unknown as TeamAdmin;

describe('the team’s own components', () => {
  it('names the frame’s script of own components by its address and hash', () => {
    expect(frameAddress(['core'], null)).toBe('/frame?plugins=core');
    expect(frameAddress(['core', 'maps'], { src: '/api/components/own/draft.js', sha256: 'a+b/c=' })).toBe(
      '/frame?plugins=core%2Cmaps&components=%2Fapi%2Fcomponents%2Fown%2Fdraft.js&csha=a-b_c',
    );
  });

  it('lists what waits for review, and a lead approves it after seeing it drawn, its settings and its code', async () => {
    const server = fakeServer({
      'GET /api/admin/teams/demo/spain/components/pt-x-goal-ring': () => ({ tag: 'pt-x-goal-ring', versions: [version(), version({ version: 1, status: 'approved' })] }),
      'POST /api/admin/teams/demo/spain/components/pt-x-goal-ring/2/review': () => ({ tag: 'pt-x-goal-ring', versions: [version({ status: 'approved' })] }),
    });
    const reload = vi.fn();
    render(<OwnComponents team="demo/spain" data={team()} reload={reload} />);
    expect(screen.getByText(t('own.waiting', { n: 2 }))).toBeTruthy();
    expect(screen.getByText(t('own.approved', { n: 1 }))).toBeTruthy();
    const user = userEvent.setup({ delay: null });
    await user.click(screen.getByRole('button', { name: t('own.review') }));
    // Drawn in the isolated frame with that version's script, its settings, its code.
    const frame = (await screen.findByTitle(t('own.preview'))) as HTMLIFrameElement;
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame.getAttribute('src')).toContain(encodeURIComponent('/api/components/own/pt-x-goal-ring/2.js'));
    expect(screen.getByText('goal')).toBeTruthy();
    expect(screen.getByText("platform.defineComponent('pt-x-goal-ring', { render(ctx) {} });")).toBeTruthy();
    await user.type(screen.getByLabelText(t('own.note')), 'Looks right');
    await user.click(screen.getByRole('button', { name: t('own.approve') }));
    await waitFor(() => expect(server.to('POST /api/admin/teams/demo/spain/components/pt-x-goal-ring/2/review')[0]?.body).toEqual({ decision: 'approve', note: 'Looks right' }));
    await waitFor(() => expect(reload).toHaveBeenCalled());
  });
});
