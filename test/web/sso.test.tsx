import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ScimStatus, SsoSettings } from '../../web/src/api';
import { t } from '../../web/src/i18n';
import { keptText, ScimSetting } from '../../web/src/pages/AdminScim';
import { SsoSetting } from '../../web/src/pages/AdminSso';
import { Login, ssoErrorText } from '../../web/src/pages/Login';
import { Fail, fakeServer } from './fake-server';

/** Single sign-on in the web app: the sign-in page and the organization's settings. */

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

describe('the sign-in page', () => {
  it('offers the provider by its name, and goes there', async () => {
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, assign, search: '' });
    const server = fakeServer({
      'GET /api/auth/options': () => ({ mail: false, locale: 'en-US', sso: { label: 'Company login' } }),
      'POST /api/auth/sso/start': () => ({ url: 'https://idp.example/authorize?x=1' }),
    });
    render(<Login onSignedIn={async () => undefined} />);
    const user = userEvent.setup({ delay: null });
    await user.click(await screen.findByRole('button', { name: t('login.sso', { name: 'Company login' }) }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('https://idp.example/authorize?x=1'));
    // With one provider, the email is not sent: the provider asks for it.
    expect(server.to('POST /api/auth/sso/start')[0]!.body).toEqual({});
  });

  it('asks for the email first where several organizations have one', async () => {
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, assign, search: '' });
    const server = fakeServer({
      'GET /api/auth/options': () => ({ mail: false, locale: 'en-US', sso: 'discover' }),
      'POST /api/auth/sso/start': (r) =>
        (r.body as { email?: string }).email === 'ana@acme.com' ? { url: 'https://idp.acme/authorize' } : new Fail(404, 'No organization here signs in x.com with single sign-on.', 'sso.no_provider', { p1: 'x.com' }),
    });
    render(<Login onSignedIn={async () => undefined} />);
    const user = userEvent.setup({ delay: null });
    const button = await screen.findByRole('button', { name: t('login.sso.discover') });
    await user.click(button);
    expect(screen.getByText(t('login.sso.emailFirst'))).toBeTruthy();
    await user.type(screen.getByLabelText(t('login.email')), 'ana@x.com');
    await user.click(button);
    expect(await screen.findByText(/No organization here signs in x.com/)).toBeTruthy();
    await user.clear(screen.getByLabelText(t('login.email')));
    await user.type(screen.getByLabelText(t('login.email')), 'ana@acme.com');
    await user.click(button);
    await waitFor(() => expect(assign).toHaveBeenCalledWith('https://idp.acme/authorize'));
    expect(server.to('POST /api/auth/sso/start').at(-1)!.body).toEqual({ email: 'ana@acme.com' });
  });

  it('says why a sign-in came back without a session, and forgets it in the address', async () => {
    window.history.replaceState(null, '', '/login?sso=sso.no_team');
    fakeServer({ 'GET /api/auth/options': () => ({ mail: false, locale: 'en-US', sso: null }) });
    render(<Login onSignedIn={async () => undefined} />);
    expect(screen.getByRole('alert').textContent).toContain(t('sso.error.sso.no_team'));
    await waitFor(() => expect(window.location.search).toBe(''));
    expect(screen.queryByRole('button', { name: /single sign-on/i })).toBeNull();
    // A code it does not know (or one sent by hand) says only that it did not work.
    expect(ssoErrorText('<script>')).toBe(t('sso.error.sso.failed'));
    expect(ssoErrorText('constructor')).toBe(t('sso.error.sso.failed'));
  });
});

describe('the organization’s single sign-on', () => {
  const teams = [
    { id: 'spain', name: 'Spain' },
    { id: 'colombia', name: 'Colombia' },
  ];
  const saved: SsoSettings = {
    issuer: 'https://login.example.com/tenant/v2.0',
    client_id: 'app',
    has_secret: true,
    label: 'Microsoft',
    domains: ['acme.com'],
    groups_claim: 'groups',
    rules: [{ group: 'sales', team: 'spain', role: 'editor' }],
    required: false,
    enabled: true,
    redirect_uri: 'https://dash.acme.com/api/auth/sso/callback',
    updated_at: '2026-12-05T10:00:00Z',
  };

  it('is set up with the redirect URI to register, the provider, the domains and rules by group', async () => {
    const server = fakeServer({ 'PUT /api/admin/orgs/acme/sso': () => saved });
    const reload = vi.fn();
    render(<SsoSetting org="acme" sso={null} redirectUri="https://dash.acme.com/api/auth/sso/callback" teams={teams} reload={reload} />);
    const user = userEvent.setup({ delay: null });
    await user.click(screen.getByRole('button', { name: t('sso.setUp') }));
    expect(screen.getByText('https://dash.acme.com/api/auth/sso/callback')).toBeTruthy();
    await user.type(screen.getByLabelText(t('sso.label')), 'Microsoft');
    await user.type(screen.getByLabelText(t('sso.issuer')), 'https://login.example.com/tenant/v2.0');
    await user.type(screen.getByLabelText(t('sso.clientId')), 'app');
    await user.type(screen.getByLabelText(t('sso.clientSecret')), 's3cret');
    await user.type(screen.getByLabelText(t('sso.domains')), 'acme.com');
    await user.click(screen.getByRole('button', { name: t('sso.addRule') }));
    await user.type(screen.getByLabelText(t('sso.group', { n: 1 })), '*');
    await user.selectOptions(screen.getByLabelText(t('sso.team', { n: 1 })), 'colombia');
    await user.click(screen.getByLabelText(t('sso.required')));
    await user.click(screen.getByRole('button', { name: t('sso.save') }));
    await waitFor(() => expect(server.to('PUT /api/admin/orgs/acme/sso')).toHaveLength(1));
    expect(server.to('PUT /api/admin/orgs/acme/sso')[0]!.body).toEqual({
      issuer: 'https://login.example.com/tenant/v2.0',
      client_id: 'app',
      client_secret: 's3cret',
      label: 'Microsoft',
      domains: 'acme.com',
      groups_claim: 'groups',
      rules: [{ group: '*', team: 'colombia', role: 'viewer' }],
      required: true,
      enabled: true,
    });
    await waitFor(() => expect(reload).toHaveBeenCalled());
  });

  it('shows what is set up, keeps the secret unless replaced, and says why the provider was refused', async () => {
    const server = fakeServer({
      'PUT /api/admin/orgs/acme/sso': () => new Fail(400, 'The provider names itself https://x, not https://y.', 'sso.issuer_mismatch', { p1: 'https://x', p2: 'https://y' }),
    });
    render(<SsoSetting org="acme" sso={saved} redirectUri={saved.redirect_uri} teams={teams} reload={vi.fn()} />);
    expect(screen.getByText(t('sso.ruleText', { group: 'sales', team: 'Spain', role: t('role.editor') }))).toBeTruthy();
    const user = userEvent.setup({ delay: null });
    await user.click(screen.getByRole('button', { name: t('sso.edit') }));
    expect((screen.getByLabelText(t('sso.clientSecret')) as HTMLInputElement).placeholder).toBe(t('sso.secretKept'));
    await user.click(screen.getByRole('button', { name: t('sso.save') }));
    expect(await screen.findByText(/names itself https:\/\/x/)).toBeTruthy();
    expect((server.to('PUT /api/admin/orgs/acme/sso')[0]!.body as { client_secret: string }).client_secret).toBe('');
  });
});

describe('the organization’s directory sync', () => {
  const status: ScimStatus = { url: 'https://dash.acme.com/scim/v2', token: null, people: { active: 0, inactive: 0 }, groups: 0, ready: true };

  it('asks for single sign-on first', () => {
    render(<ScimSetting org="acme" scim={{ ...status, ready: false }} reload={vi.fn()} />);
    expect(screen.getByText(t('scim.needsSso'))).toBeTruthy();
    expect((screen.getByRole('button', { name: t('scim.create') }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('creates a token and shows it once, with the address to paste in the directory', async () => {
    const server = fakeServer({ 'POST /api/admin/orgs/acme/scim-token': () => ({ token: 'scim_abcdefghijklmnop', prefix: 'scim_abcdefg' }) });
    const reload = vi.fn();
    render(<ScimSetting org="acme" scim={status} reload={reload} />);
    expect(screen.getByText('https://dash.acme.com/scim/v2')).toBeTruthy();
    expect(screen.getByText(t('scim.noToken'))).toBeTruthy();
    const user = userEvent.setup({ delay: null });
    await user.click(screen.getByRole('button', { name: t('scim.create') }));
    await waitFor(() => expect(server.to('POST /api/admin/orgs/acme/scim-token')).toHaveLength(1));
    expect(((await screen.findByLabelText(t('scim.created'))) as HTMLInputElement).value).toBe('scim_abcdefghijklmnop');
    expect(reload).toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: t('share.createdDone') }));
    expect(screen.queryByLabelText(t('scim.created'))).toBeNull();
  });

  it('asks before replacing or removing the token the directory uses', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const server = fakeServer({ 'DELETE /api/admin/orgs/acme/scim-token': () => ({ ok: true }) });
    const withToken: ScimStatus = { ...status, token: { prefix: 'scim_abcdefg', created_at: '2026-12-05T10:00:00Z', last_used_at: null }, people: { active: 12, inactive: 2 }, groups: 3 };
    render(<ScimSetting org="acme" scim={withToken} reload={vi.fn()} />);
    expect(screen.getByText('12 active people · 2 deactivated · 3 groups')).toBeTruthy();
    expect(keptText({ people: { active: 1, inactive: 0 }, groups: 1 })).toBe('1 active person · 0 deactivated · 1 group');
    const user = userEvent.setup({ delay: null });
    await user.click(screen.getByRole('button', { name: t('scim.rotate') }));
    expect(confirm).toHaveBeenCalledWith(t('scim.confirmRotate'));
    confirm.mockReturnValue(true);
    await user.click(screen.getByRole('button', { name: t('scim.remove') }));
    await waitFor(() => expect(server.to('DELETE /api/admin/orgs/acme/scim-token')).toHaveLength(1));
  });
});
