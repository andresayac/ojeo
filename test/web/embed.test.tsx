import { afterEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { CreatedLink } from '../../web/src/api';
import { t } from '../../web/src/i18n';
import { embedCode, SharePanel } from '../../web/src/pages/SharePanel';
import { SharedView } from '../../web/src/pages/SharedView';
import { Fail, fakeServer } from './fake-server';

/** A dashboard shown inside another site: the embedded view, and the link that lets a site show it. */

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const TOKEN = 'sl_abcdefgh0123456789abcdefghijklmnop';

const shared = {
  title: 'Sales',
  description: 'Every order',
  version: { number: 3, saved_at: new Date().toISOString() },
  team: 'Spain',
  doc: {
    title: 'Sales',
    filters: [
      { name: 'period', type: 'date_range', label: 'Period', default: 'last_30_days' },
      { name: 'country', type: 'list', label: 'Country', options: { data: 'countries', column: 'country' } },
    ],
    data: { sales: { label: 'Sales' }, countries: { label: 'countries' } },
    drill: {},
    html: '<section data-block="a"><p>Hello</p></section>',
  },
  frame_html: '<section data-block="a"><p>Hello</p></section>',
  frame_plugins: ['core'],
  locale: 'en-US',
  currency: 'USD',
  design: null,
};

const data = () => ({ name: 'sales', version: 3, filters: {}, data: {}, loaded_at: new Date().toISOString() });

describe('SharedView inside another site', () => {
  it('shows only the dashboard: no bar, the title as the site asked, and not the filters its token fixes', async () => {
    history.replaceState(null, '', `/embed/${TOKEN}?title=0&theme=dark&country=campaign_5#jwt=head.body.sig`);
    const server = fakeServer({
      [`GET /api/shared/${TOKEN}`]: () => ({ ...shared, fixed: ['country'] }),
      [`GET /api/shared/${TOKEN}/data`]: data,
    });
    render(<SharedView source={{ kind: 'link', token: TOKEN }} theme="dark" embed={{ title: false, filters: true }} />);
    await screen.findByRole('combobox', { name: 'Period' });
    expect(screen.queryByText('Country')).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Sales', level: 1 })).toBeNull();
    expect(document.querySelector('.shared-top')).toBeNull();
    expect(document.querySelector('.shared-foot')).toBeNull();
    await waitFor(() => expect(server.to(`GET /api/shared/${TOKEN}/data`)).toHaveLength(1));
    // The site's token goes with every request, in a header.
    expect(server.requests.every((r) => r.headers['x-share-key'] === 'head.body.sig')).toBe(true);
    // How it looks stays in its address; the token does not, nor what the display asked of the filters.
    expect(location.pathname + location.search + location.hash).toBe(`/embed/${TOKEN}?country=campaign_5&title=0&theme=dark`);
    expect(server.to(`GET /api/shared/${TOKEN}/data`)[0]!.query.has('title')).toBe(false);
    // The frame may be shown in that site too: it names the link by its start.
    expect(document.querySelector('iframe.dash-frame')?.getAttribute('src')).toContain('&embed=sl_abcdefgh');
  });

  it('hides the filters when the site asks, and keeps the title', async () => {
    history.replaceState(null, '', `/embed/${TOKEN}?filters=0`);
    fakeServer({ [`GET /api/shared/${TOKEN}`]: () => shared, [`GET /api/shared/${TOKEN}/data`]: data });
    render(<SharedView source={{ kind: 'link', token: TOKEN }} theme="light" embed={{ title: true, filters: false }} />);
    await screen.findByRole('heading', { name: 'Sales', level: 1 });
    expect(screen.queryByRole('combobox', { name: 'Period' })).toBeNull();
  });

  it('says it opens inside its site, without a token or once it expired', async () => {
    history.replaceState(null, '', `/embed/${TOKEN}`);
    fakeServer({ [`GET /api/shared/${TOKEN}`]: () => new Fail(401, 'This view opens only inside the site that shows it.', 'share.token_needed') });
    const { unmount } = render(<SharedView source={{ kind: 'link', token: TOKEN }} theme="light" embed={{ title: true, filters: true }} />);
    await screen.findByText(t('embed.token.title'));
    expect(screen.getByText(t('embed.token.body'))).toBeTruthy();
    // No password to ask for.
    expect(screen.queryByText(t('shared.password.title'))).toBeNull();
    unmount();
    history.replaceState(null, '', `/embed/${TOKEN}#jwt=old.token.sig`);
    render(<SharedView source={{ kind: 'link', token: TOKEN }} theme="light" embed={{ title: true, filters: true }} />);
    await screen.findByText(t('embed.token.expired'));
  });
});

/** The panel as the dashboard holds it: the new link is kept above it until dismissed. */
function Panel() {
  const [created, setCreated] = useState<CreatedLink | null>(null);
  return <SharePanel name="sales" title='Sales "2026"' filters={['region', 'period']} published created={created} onCreated={setCreated} onDismiss={() => setCreated(null)} />;
}

describe('SharePanel, for other sites', () => {
  it('creates a signed link: its sites, the code for them, the secret once, and how to sign', async () => {
    const server = fakeServer({
      'GET /api/dashboards/sales/links': () => ({
        enabled: true,
        url_base: 'https://dash.example.org/s/',
        embed_base: 'https://dash.example.org/embed/',
        links: [
          {
            prefix: 'sl_abcdefgh',
            label: '',
            created_by: 'Ana',
            created_at: new Date().toISOString(),
            expires_at: null,
            password: false,
            last_used_at: null,
            uses: 0,
            status: 'active',
            embed_sites: ['https://portal.example.com'],
            signed: true,
          },
        ],
      }),
      'POST /api/dashboards/sales/links': () => ({
        url: `https://dash.example.org/s/${TOKEN}`,
        embed_url: `https://dash.example.org/embed/${TOKEN}`,
        prefix: 'sl_abcdefgh',
        expires_at: null,
        embed_sites: ['https://portal.example.com'],
        secret: 'the-secret-0123456789',
      }),
    });
    render(<Panel />);
    const user = userEvent.setup({ delay: null });
    await screen.findByText(t('share.embeddedIn', { sites: 'https://portal.example.com' }));
    expect(screen.getByText(t('share.signedTag'))).toBeTruthy();

    await user.click(screen.getByRole('checkbox', { name: t('share.embed') }));
    await user.type(screen.getByRole('textbox', { name: t('share.embedSites') }), 'https://portal.example.com\nhttps://*.example.com');
    await user.type(screen.getByLabelText(t('share.password')), 'a password here');
    await user.click(screen.getByRole('checkbox', { name: t('share.signed') }));
    // A signed link has no password.
    expect(screen.queryByLabelText(t('share.password'))).toBeNull();
    expect(screen.getByText(t('share.signedNoPassword'))).toBeTruthy();
    await user.click(screen.getByRole('button', { name: t('share.create') }));

    const code = (await screen.findByRole('textbox', { name: t('share.embedCode') })) as HTMLTextAreaElement;
    expect(server.to('POST /api/dashboards/sales/links')[0]!.body).toEqual({
      expires_days: 30,
      embed: { sites: ['https://portal.example.com', 'https://*.example.com'], signed: true },
    });
    expect(code.value).toContain(`<iframe src="https://dash.example.org/embed/${TOKEN}#jwt=TOKEN" title="Sales &quot;2026&quot;"`);
    expect(code.value).toContain('e.origin !== "https://dash.example.org"');
    expect((screen.getByRole('textbox', { name: t('share.secret') }) as HTMLInputElement).value).toBe('the-secret-0123456789');
    expect(screen.getByText(t('share.onceSigned'))).toBeTruthy();
    // The example fixes the dashboard's first filter.
    expect(document.querySelector('.share-code')?.textContent).toContain('new SignJWT({ params: { region: "…" } })');
    await user.click(screen.getByRole('button', { name: t('share.createdDone') }));
    expect(screen.queryByRole('textbox', { name: t('share.secret') })).toBeNull();
  });
});

describe('the code for a site', () => {
  it('fits the frame to the height the page tells, from the platform only', () => {
    const code = embedCode(`https://dash.example.org/embed/${TOKEN}`, 'Sales', false);
    expect(code).toContain(`src="https://dash.example.org/embed/${TOKEN}"`);
    expect(code).not.toContain('#jwt');
    expect(code).toContain('e.data.type !== "pt-embed-height"');
    expect(code).toContain('f.style.height = e.data.height + "px"');
  });
});
