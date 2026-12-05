import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { DashboardSummary, LayoutBlock, Me } from '../../web/src/api';
import { t } from '../../web/src/i18n';
import { TemplatePanel } from '../../web/src/pages/dashboard/TemplatePanel';
import { Home } from '../../web/src/pages/Home';
import { Wireframe } from '../../web/src/pages/Wireframe';
import { dashboard } from './dashboard/fixtures';
import { fakeServer } from './fake-server';

/** The template gallery: the shape of each template, offering one, and the library's Templates tab. */

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

const LAYOUT: LayoutBlock[] = [
  { label: 'Sales', width: 'full', kind: 'figures' },
  { label: 'By campaign', width: 'half', kind: 'chart' },
  { label: 'Detail', width: 'half', kind: 'table' },
];

describe('Wireframe', () => {
  it('draws each block at its width, and says what it shows', () => {
    render(<Wireframe blocks={LAYOUT} />);
    const img = screen.getByRole('img');
    expect(img.getAttribute('aria-label')).toBe(
      t('tpl.layout', { blocks: `Sales (${t('tpl.kind.figures')}), By campaign (${t('tpl.kind.chart')}), Detail (${t('tpl.kind.table')})` }),
    );
    const blocks = Array.from(img.children) as HTMLElement[];
    expect(blocks.map((b) => [b.className, b.style.gridColumn])).toEqual([
      ['wf-block wf-figures', 'span 12'],
      ['wf-block wf-chart', 'span 6'],
      ['wf-block wf-table', 'span 6'],
    ]);
  });
});

describe('TemplatePanel', () => {
  it('offers a published dashboard with what it is good for, and stops offering it', async () => {
    const server = fakeServer({
      'PUT /api/dashboards/sales/template': () => ({ name: 'sales', note: 'Weekly review.' }),
      'DELETE /api/dashboards/sales/template': () => ({ name: 'sales', note: null }),
    });
    const onChanged = vi.fn();
    const user = userEvent.setup({ delay: null });
    const view = render(<TemplatePanel dash={dashboard({ published: true, visibility: 'team' })} onChanged={onChanged} />);
    await user.type(screen.getByRole('textbox', { name: t('tpl.panel.note') }), 'Weekly review.');
    await user.click(screen.getByRole('button', { name: t('tpl.panel.offer') }));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(server.to('PUT /api/dashboards/sales/template')[0]!.body).toEqual({ note: 'Weekly review.' });
    // Offered: it says so, and can stop.
    view.rerender(<TemplatePanel dash={dashboard({ published: true, visibility: 'team', template: { note: 'Weekly review.', by: 'Ana', at: new Date().toISOString() } })} onChanged={onChanged} />);
    expect(screen.getByText(t('tpl.panel.offered'))).toBeTruthy();
    await user.click(screen.getByRole('button', { name: t('tpl.panel.stop') }));
    await waitFor(() => expect(server.to('DELETE /api/dashboards/sales/template')).toHaveLength(1));
  });

  it('asks to publish for the team or an area first', () => {
    render(<TemplatePanel dash={dashboard({ published: true, visibility: 'private' })} onChanged={() => undefined} />);
    expect(screen.getByText(t('tpl.panel.publishFirst'))).toBeTruthy();
    expect(screen.queryByRole('button', { name: t('tpl.panel.offer') })).toBeNull();
  });
});

describe('the library’s Templates tab', () => {
  it('shows the team’s templates and other teams’, each opening the creation wizard', async () => {
    window.history.replaceState(null, '', '/?scope=templates');
    const offered = { ...dashboard({ published: true, visibility: 'team' }), template: { note: 'Weekly review.', by: 'Ana', at: new Date().toISOString() } } as DashboardSummary;
    fakeServer({
      'GET /api/ai/status': () => ({ enabled: false, used_usd: 0, limit_usd: 0, default_limit: true }),
      'GET /api/dashboards': (req) => ({ dashboards: req.query.get('scope') === 'team' ? [offered] : [] }),
      'GET /api/team-shares': () => ({ shares: [{ id: 's1', title: 'Leads', team: 'Colombia', mode: 'template', shared_by: 'Eva', shared_at: new Date().toISOString() }] }),
      'GET /api/templates': () => ({
        team: [{ name: 'sales', title: 'Sales', description: null, note: 'Weekly review.', by: 'Ana', at: new Date().toISOString(), area: null, layout: LAYOUT }],
        shared: [{ id: 's1', title: 'Leads', team: 'Colombia', shared_by: 'Eva', shared_at: new Date().toISOString(), description: 'Leads by source.', layout: LAYOUT }],
      }),
    });
    const team = { id: 't1', name: 'Spain', role: 'lead' } as unknown as Me['teams'][number];
    render(<Home team={team} />);
    const tab = await screen.findByRole('tab', { name: new RegExp(t('home.tab.templates')) });
    await waitFor(() => expect(within(tab).getByText('2')).toBeTruthy());
    const own = await screen.findByRole('link', { name: t('tpl.use', { title: 'Sales' }) });
    expect(own.getAttribute('href')).toBe('/new?from=sales');
    expect(within(own).getByText('Weekly review.')).toBeTruthy();
    expect(within(own).getByRole('img')).toBeTruthy();
    expect(screen.getByRole('link', { name: t('tpl.use', { title: 'Leads' }) }).getAttribute('href')).toBe('/new?template=s1');
  });
});
