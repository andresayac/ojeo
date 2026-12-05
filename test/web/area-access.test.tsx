import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { TeamAdmin } from '../../web/src/api';
import { t } from '../../web/src/i18n';
import { AreaAccess } from '../../web/src/pages/AreaAccess';
import { fakeServer } from './fake-server';

/** How each area queries a connection: the team's database user, one of its own, or none. */

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const areas: TeamAdmin['areas'] = [
  { id: 'brand-a', name: 'Brand A', members: ['luis@demo.com'], dashboards: 0 },
  { id: 'brand-b', name: 'Brand B', members: [], dashboards: 0 },
];

describe('AreaAccess', () => {
  it('says how each area queries the connection, and gives one a database user of its own', async () => {
    const server = fakeServer({
      'PUT /api/admin/teams/demo/spain/connections/replica/access/brand-b': () => ({ access: 'own', missing: ['hr'] }),
    });
    const reload = vi.fn(async () => undefined);
    render(
      <AreaAccess
        team="demo/spain"
        conn={{ name: 'replica', kind: 'clickhouse', access: [{ area: 'brand-a', area_name: 'Brand A', access: 'none', username: null }] }}
        areas={areas}
        reload={reload}
      />,
    );
    const user = userEvent.setup({ delay: null });
    expect(screen.getByText(t('connAccess.summaryChanged', { n: 1 }))).toBeTruthy();
    expect(screen.getByText(t('connAccess.none'))).toBeTruthy();
    expect(screen.getByText(t('connAccess.team'))).toBeTruthy();
    await user.click(screen.getByRole('button', { name: t('connAccess.changeFor', { area: 'Brand B' }) }));
    await user.click(screen.getByRole('radio', { name: t('connAccess.choice.own') }));
    await user.type(screen.getByRole('textbox', { name: t('connAccess.username') }), 'reader_b');
    await user.type(screen.getByLabelText(t('connAccess.password')), 'secret');
    await user.click(screen.getByRole('button', { name: t('connAccess.tryAndSave') }));
    await waitFor(() => expect(reload).toHaveBeenCalled());
    expect(server.to('PUT /api/admin/teams/demo/spain/connections/replica/access/brand-b')[0]!.body).toEqual({ access: 'own', username: 'reader_b', password: 'secret' });
    // What the user does not reach is said, for the lead to check.
    expect(screen.getByText(t('connAccess.missing', { area: 'Brand B', dbs: 'hr' }))).toBeTruthy();
  });

  it('puts an area back on the team’s user, and offers imported files only "no access"', async () => {
    const server = fakeServer({ 'DELETE /api/admin/teams/demo/spain/connections/files/access/brand-a': () => ({ ok: true }) });
    render(
      <AreaAccess
        team="demo/spain"
        conn={{ name: 'files', kind: 'files', access: [{ area: 'brand-a', area_name: 'Brand A', access: 'none', username: null }] }}
        areas={areas}
        reload={async () => undefined}
      />,
    );
    const user = userEvent.setup({ delay: null });
    await user.click(screen.getByRole('button', { name: t('connAccess.changeFor', { area: 'Brand A' }) }));
    const form = screen.getByRole('group', { name: t('connAccess.changeFor', { area: 'Brand A' }) });
    expect(within(form).getAllByRole('radio').map((r) => r.parentElement!.textContent)).toEqual([t('connAccess.choice.team'), t('connAccess.choice.none')]);
    await user.click(within(form).getByRole('radio', { name: t('connAccess.choice.team') }));
    await user.click(screen.getByRole('button', { name: t('common.save') }));
    await waitFor(() => expect(server.to('DELETE /api/admin/teams/demo/spain/connections/files/access/brand-a')).toHaveLength(1));
  });
});
