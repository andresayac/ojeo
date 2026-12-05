import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { t } from '../../web/src/i18n';
import { SharedView } from '../../web/src/pages/SharedView';
import { Fail, fakeServer } from './fake-server';

/** A dashboard another team shared with this one, with its data: the shared view, inside the app. */

beforeEach(() => {
  history.replaceState(null, '', '/from/abc');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const shared = {
  title: 'Sales',
  description: '',
  version: { number: 3, saved_at: new Date().toISOString() },
  team: 'Spain',
  doc: { title: 'Sales', data: { sales: { label: 'Sales' } }, drill: {}, html: '<section data-block="a"><p>Hello</p></section>' },
  frame_html: '<section data-block="a"><p>Hello</p></section>',
  frame_plugins: ['core'],
  locale: 'en-US',
  currency: 'USD',
};

describe('SharedView from another team', () => {
  it('opens inside the app, with no password, link or header of its own, and reads its data', async () => {
    const server = fakeServer({
      'GET /api/team-shares/abc': () => shared,
      'GET /api/team-shares/abc/data': () => ({ name: 'sales', version: 3, filters: {}, data: {}, loaded_at: new Date().toISOString() }),
    });
    render(<SharedView source={{ kind: 'team', id: 'abc' }} theme="light" />);
    await screen.findByRole('heading', { name: 'Sales', level: 1 });
    expect(screen.getByText(/Spain/, { selector: '.dash-meta' })).toBeTruthy();
    expect(screen.getByText(t('teamShare.foot', { team: 'Spain' }))).toBeTruthy();
    expect(document.querySelector('.shared-top')).toBeNull();
    expect(document.querySelector('main')).toBeNull();
    await waitFor(() => expect(server.to('GET /api/team-shares/abc/data')).toHaveLength(1));
    // Its address stays the app's: it is not made into a share link's.
    expect(location.pathname).toBe('/from/abc');
    expect(server.requests.every((r) => !r.headers['x-share-key'])).toBe(true);
  });

  it('says when it is no longer shared', async () => {
    fakeServer({ 'GET /api/team-shares/abc': () => new Fail(404, 'This shared dashboard is not available.', 'team_share.gone') });
    render(<SharedView source={{ kind: 'team', id: 'abc' }} theme="light" />);
    await screen.findByText(t('teamShare.gone.title'));
    expect(screen.getByText(t('teamShare.gone.body'))).toBeTruthy();
  });
});
