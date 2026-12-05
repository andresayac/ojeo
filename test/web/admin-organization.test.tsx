import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { t } from '../../web/src/i18n';
import { DeliveryDomainsSetting } from '../../web/src/pages/AdminOrganization';
import { Fail, fakeServer } from './fake-server';

/** The organization's approved domains for deliveries outside the teams. */

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('DeliveryDomainsSetting', () => {
  it('says deliveries go to members only until a domain is approved, and saves them as the server wrote them', async () => {
    const server = fakeServer({ 'PUT /api/admin/orgs/demo/delivery-domains': () => ({ domains: ['client.org', 'partner.com'] }) });
    const reload = vi.fn();
    render(<DeliveryDomainsSetting org="demo" domains={[]} outside={0} reload={reload} />);
    expect(screen.getByText(t('org.outside.none'))).toBeTruthy();
    const user = userEvent.setup({ delay: null });
    const box = screen.getByRole('textbox', { name: t('org.outside.domains') });
    await user.type(box, '@Partner.com client.org');
    await user.click(screen.getByRole('button', { name: t('org.outside.save') }));
    await screen.findByText(t('org.outside.saved'));
    expect(server.to('PUT /api/admin/orgs/demo/delivery-domains')[0]!.body).toEqual({ domains: '@Partner.com client.org' });
    expect((box as HTMLInputElement).value).toBe('client.org, partner.com');
    expect(reload).toHaveBeenCalled();
  });

  it('counts the addresses that get deliveries, and shows a refused domain', async () => {
    fakeServer({ 'PUT /api/admin/orgs/demo/delivery-domains': () => new Fail(400, 'These are not email domains: nope. Write them as example.com.', 'org.bad_domain', { p1: 'nope' }) });
    render(<DeliveryDomainsSetting org="demo" domains={['partner.com']} outside={3} reload={() => undefined} />);
    expect(screen.getByText(t('org.outside.count.other', { n: 3 }))).toBeTruthy();
    const user = userEvent.setup({ delay: null });
    await user.type(screen.getByRole('textbox', { name: t('org.outside.domains') }), ', nope');
    await user.click(screen.getByRole('button', { name: t('org.outside.save') }));
    expect((await screen.findByRole('alert')).textContent).toContain('nope');
  });
});
