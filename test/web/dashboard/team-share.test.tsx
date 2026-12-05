import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { DashboardTeams } from '../../../web/src/api';
import { t } from '../../../web/src/i18n';
import { TeamSharePanel } from '../../../web/src/pages/dashboard/TeamSharePanel';
import { Fail, fakeServer } from '../fake-server';

/** Sharing a dashboard with other teams of the organization, in the share tab. */

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const page = (over: Partial<DashboardTeams> = {}): DashboardTeams => ({
  can_share: true,
  published: true,
  visibility: 'team',
  teams: [
    { ref: 'demo/colombia', name: 'Colombia' },
    { ref: 'demo/peru', name: 'Peru' },
  ],
  shares: [],
  ...over,
});

const show = () => render(<TeamSharePanel name="sales" published visibility="team" />);

describe('TeamSharePanel', () => {
  it('is hidden from people who cannot share it, and where the organization has no other team', async () => {
    const server = fakeServer({ 'GET /api/dashboards/sales/teams': () => new Fail(403, 'Only the owner of "sales" or a lead of the team shares it with other teams.', 'team_share.forbidden') });
    const { container, unmount } = show();
    await waitFor(() => expect(server.to('GET /api/dashboards/sales/teams')).toHaveLength(1));
    await waitFor(() => expect(container.innerHTML).toBe(''));
    unmount();
    vi.unstubAllGlobals();
    const alone = fakeServer({ 'GET /api/dashboards/sales/teams': () => page({ teams: [] }) });
    const second = show();
    await waitFor(() => expect(alone.to('GET /api/dashboards/sales/teams')).toHaveLength(1));
    await waitFor(() => expect(second.container.innerHTML).toBe(''));
  });

  it('shares it with another team with its data, once the person confirms what that team will see', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const server = fakeServer({
      'GET /api/dashboards/sales/teams': () => page(),
      'POST /api/dashboards/sales/teams': () =>
        page({ shares: [{ team: 'demo/peru', team_name: 'Peru', mode: 'data', shared_by: 'Marta', shared_at: new Date().toISOString(), working: true }] }),
    });
    show();
    const user = userEvent.setup({ delay: null });
    await user.selectOptions(await screen.findByRole('combobox', { name: t('teamShare.team') }), 'demo/peru');
    expect((screen.getByRole('radio', { name: new RegExp(t('teamShare.mode.data')) }) as HTMLInputElement).checked).toBe(true);
    await user.click(screen.getByRole('button', { name: t('teamShare.share') }));
    expect(confirm).toHaveBeenCalledWith(t('teamShare.confirmData', { team: 'Peru' }));
    await waitFor(() => expect(server.to('POST /api/dashboards/sales/teams')[0]!.body).toEqual({ team: 'demo/peru', mode: 'data' }));
    expect((await screen.findByRole('listitem')).textContent).toContain('Peru');
    // Peru is taken: the form offers the team left.
    expect(screen.getByRole('option', { name: 'Colombia' })).toBeTruthy();
    expect(screen.queryByRole('option', { name: 'Peru' })).toBeNull();
  });

  it('shares it as a template without asking, says when a share stopped working, and stops one', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    let current = page({ shares: [{ team: 'demo/peru', team_name: 'Peru', mode: 'data', shared_by: 'Marta', shared_at: new Date().toISOString(), working: false }] });
    const server = fakeServer({
      'GET /api/dashboards/sales/teams': () => current,
      'POST /api/dashboards/sales/teams': () => {
        current = { ...current, shares: [...current.shares, { team: 'demo/colombia', team_name: 'Colombia', mode: 'template', shared_by: 'Ana', shared_at: new Date().toISOString(), working: true }] };
        return current;
      },
      'DELETE /api/dashboards/sales/teams/demo/peru': () => {
        current = { ...current, shares: current.shares.filter((s) => s.team !== 'demo/peru') };
        return current;
      },
    });
    show();
    const user = userEvent.setup({ delay: null });
    await screen.findByText(t('teamShare.stopped'));
    await user.click(screen.getByRole('radio', { name: new RegExp(t('teamShare.mode.template')) }));
    await user.click(screen.getByRole('button', { name: t('teamShare.share') }));
    await waitFor(() => expect(server.to('POST /api/dashboards/sales/teams')[0]!.body).toEqual({ team: 'demo/colombia', mode: 'template' }));
    expect(confirm).not.toHaveBeenCalled();
    await screen.findByText(new RegExp(t('teamShare.mode.template')));

    const stops = screen.getAllByRole('button', { name: t('teamShare.stop') });
    await user.click(stops[0]!);
    expect(confirm).toHaveBeenCalledWith(t('teamShare.confirmStop', { team: 'Peru' }));
    await waitFor(() => expect(server.to('DELETE /api/dashboards/sales/teams/demo/peru')).toHaveLength(1));
    await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(1));
  });

  it('says why it cannot be shared while it is published for its owner only', async () => {
    fakeServer({ 'GET /api/dashboards/sales/teams': () => page({ can_share: false, visibility: 'private' }) });
    show();
    await screen.findByText(t('teamShare.private'));
    expect(screen.queryByRole('button', { name: t('teamShare.share') })).toBeNull();
  });
});
