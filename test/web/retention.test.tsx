import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { t } from '../../web/src/i18n';
import { RetentionSetting } from '../../web/src/pages/AdminOrganization';
import { ConfirmHost } from '../../web/src/ui';
import { fakeServer } from './fake-server';

/** How long the organization keeps what its people asked and did: chosen by an admin, asked first when it is less. */

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('RetentionSetting', () => {
  it('offers each length in words, and asks before keeping less', async () => {
    const server = fakeServer({
      'PUT /api/admin/orgs/demo/retention': (req) => ({ conversations: null, query_log: 90, activity: null, ...(req.body as object) }),
    });
    const reload = vi.fn();
    render(
      <>
        <ConfirmHost />
        <RetentionSetting org="demo" retention={{ conversations: null, query_log: 90, activity: null }} reload={reload} />
      </>,
    );
    const user = userEvent.setup({ delay: null });
    const conversations = screen.getByRole('combobox', { name: t('org.keep.conversations') }) as HTMLSelectElement;
    expect([...conversations.options].map((o) => o.text)).toEqual(['1 month', '3 months', '6 months', '1 year', '2 years', t('org.keep.always')]);
    expect(conversations.value).toBe('');
    expect((screen.getByRole('combobox', { name: t('org.keep.query_log') }) as HTMLSelectElement).value).toBe('90');

    // Less than now: asked first; cancelled, nothing is sent.
    await user.selectOptions(conversations, '365');
    expect(screen.getByRole('alertdialog').textContent).toContain(t('org.keep.confirmShorter', { what: t('org.keep.what.conversations'), time: '1 year' }));
    await user.click(screen.getByRole('button', { name: t('common.cancel') }));
    expect(server.to('PUT /api/admin/orgs/demo/retention')).toHaveLength(0);
    await user.selectOptions(conversations, '365');
    await user.click(screen.getByRole('button', { name: t('org.keep.shorten') }));
    await waitFor(() => expect(server.to('PUT /api/admin/orgs/demo/retention')[0]!.body).toEqual({ conversations: 365 }));
    await waitFor(() => expect(reload).toHaveBeenCalled());
    // More than now: no question.
    await user.selectOptions(screen.getByRole('combobox', { name: t('org.keep.query_log') }), '365');
    await waitFor(() => expect(server.to('PUT /api/admin/orgs/demo/retention')[1]!.body).toEqual({ query_log: 365 }));
  });
});
