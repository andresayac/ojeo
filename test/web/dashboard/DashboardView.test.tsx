import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Dashboard, Me } from '../../../web/src/api';
import { t } from '../../../web/src/i18n';
import { DashboardView } from '../../../web/src/pages/DashboardView';
import { DashboardTitle } from '../../../web/src/pages/dashboard/DashboardHeader';
import { StatusStrip } from '../../../web/src/pages/dashboard/StatusStrip';
import { fakeServer } from '../fake-server';
import { dashboard, pageData } from './fixtures';

/**
 * The dashboard page: the state it says the dashboard is in (draft, published,
 * an earlier version, archived), and that it shows what was just published.
 */

const team: Me['teams'][number] = { id: 'demo/spain', name: 'Spain', organization: 'demo', role: 'lead' };
const me: Me = {
  user: { name: 'Ana', email: 'ana@demo.com' },
  admin: { installation: false, organizations: [], teams: [] },
  teams: [team],
  active_team: 'demo/spain',
  locale: 'en-US',
  mcp_url: 'http://localhost/mcp',
};

beforeEach(() => {
  history.replaceState(null, '', '/');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const badge = () => document.querySelector('.dash-titles .tag')!.textContent;

describe('DashboardView', () => {
  it('shows the published version right after a first publish, though the address does not change', async () => {
    // A dashboard never published opens at the address of its published version, and shows its draft there.
    history.replaceState(null, '', '/d/sales');
    let shown: Dashboard = dashboard({ published: false, version: { kind: 'draft', number: 2 } });
    const server = fakeServer({
      'GET /api/ai/status': () => ({ enabled: false, used_usd: 0, limit_usd: 10, default_limit: true }),
      'GET /api/dashboards/sales': () => shown,
      'GET /api/dashboards/sales/data': () => pageData(),
      'POST /api/dashboards/sales/publish': () => {
        shown = dashboard({ published: true, published_version: 2, unpublished_changes: false, version: { kind: 'published', number: 2 } });
        return { ok: true };
      },
    });
    render(<DashboardView name="sales" me={me} team={team} theme="light" />);
    await screen.findByRole('heading', { name: 'Sales', level: 1 });
    expect(badge()).toBe(t('dash.version.draft'));
    expect(screen.getByText(t('dash.draftNotice'))).toBeTruthy();

    const user = userEvent.setup({ delay: null });
    await user.click(screen.getByRole('button', { name: t('dash.publish') }));
    const dialog = screen.getByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: t('dash.publish.confirm') }));
    // What was reviewed is what gets published: the draft on screen, by its number.
    expect(server.to('POST /api/dashboards/sales/publish')[0]!.body).toEqual({ visibility: 'team', version: 2 });
    await waitFor(() => expect(badge()).toBe(t('dash.version.published')));
    expect(location.pathname + location.search).toBe('/d/sales');
    expect(screen.getByText(t('dash.publish.done'))).toBeTruthy();
    expect(screen.queryByText(t('dash.draftNotice'))).toBeNull();
    expect(screen.queryByRole('button', { name: t('dash.publish') })).toBeNull();
  });

  it('opens the newer draft when it moved since it was reviewed, and publishes nothing', async () => {
    history.replaceState(null, '', '/d/sales?version=draft');
    fakeServer({
      'GET /api/ai/status': () => ({ enabled: false, used_usd: 0, limit_usd: 10, default_limit: true }),
      'GET /api/dashboards/sales': () => dashboard(),
      'GET /api/dashboards/sales/data': () => pageData(),
      'POST /api/dashboards/sales/publish': () => Response.json({ error: 'The draft moved: review version 3 first.', code: 'dashboard.stale' }, { status: 409 }),
    });
    render(<DashboardView name="sales" me={me} team={team} theme="light" />);
    await screen.findByRole('heading', { name: 'Sales', level: 1 });
    const user = userEvent.setup({ delay: null });
    await user.click(screen.getByRole('button', { name: t('dash.publish') }));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: t('dash.publish.confirm') }));
    await screen.findByText('The draft moved: review version 3 first.');
    expect(badge()).toBe(t('dash.version.draft'));
  });

  it('says when there is no such dashboard', async () => {
    history.replaceState(null, '', '/d/nope');
    fakeServer({
      'GET /api/ai/status': () => ({ enabled: false, used_usd: 0, limit_usd: 10, default_limit: true }),
      'GET /api/dashboards/nope': () => Response.json({ error: 'Not found' }, { status: 404 }),
    });
    render(<DashboardView name="nope" me={me} team={team} theme="light" />);
    await screen.findByText(t('dash.notFound'));
  });
});

describe('the state of a dashboard', () => {
  const states: [string, Dashboard, string][] = [
    ['a draft never published', dashboard({ published: false }), t('dash.version.draft')],
    ['a draft with changes not yet published', dashboard({ published: true }), t('dash.unpublished')],
    ['the published version', dashboard({ published: true, version: { kind: 'published', number: 2 } }), t('dash.version.published')],
    ['an earlier version', dashboard({ version: { kind: 'history', number: 1 } }), t('hist.version', { n: 1 })],
    ['an archived dashboard', dashboard({ archived: true, published: true, version: { kind: 'published', number: 2 } }), t('home.card.archived')],
  ];

  it.each(states)('names %s', (_what, dash, tag) => {
    render(<DashboardTitle dash={dash} copied={false} />);
    expect(badge()).toBe(tag);
  });

  it('says one thing at a time in the status line, the most important first', () => {
    const noop = () => undefined;
    const handlers = {
      onRestoreArchived: noop,
      onDelete: noop,
      onRestoreVersion: noop,
      onToDraft: noop,
      onStopSelecting: noop,
      onDismissNotice: noop,
      onShowAssumptions: noop,
    };
    const strip = (dash: Dashboard, more: Partial<Parameters<typeof StatusStrip>[0]> = {}) => {
      const view = render(<StatusStrip dash={dash} editing={false} editStatus={null} selecting={false} notice="" assumptions={0} busy={false} {...handlers} {...more} />);
      const text = view.container.textContent;
      view.unmount();
      return text;
    };
    const editing = strip(dashboard(), { editing: true, selecting: true, notice: 'Published.', editStatus: { kind: 'error', text: 'Could not save' } });
    expect(editing).toContain(t('edit.notice'));
    expect(editing).toContain('Could not save');
    expect(strip(dashboard(), { selecting: true, notice: 'Published.' })).toContain(t('sel.modeNotice'));
    expect(strip(dashboard(), { notice: 'Published.' })).toContain('Published.');
    expect(strip(dashboard(), { assumptions: 2 })).toContain(t('dash.assumptions', { n: 2 }));
    expect(strip(dashboard({ version: { kind: 'published', number: 2 } }))).toBe('');
    expect(strip(dashboard({ archived: true, archived_by: 'Eva', can_delete: false }), { editing: true })).not.toContain(t('dash.delete'));
    expect(strip(dashboard({ version: { kind: 'history', number: 1 } }), { editing: true })).toContain(t('hist.restore'));
  });
});
