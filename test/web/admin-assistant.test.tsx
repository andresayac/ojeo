import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { OrganizationAi } from '../../web/src/api';
import { t } from '../../web/src/i18n';
import { AssistantSettings } from '../../web/src/pages/AdminAssistant';
import { fakeServer } from './fake-server';

/** The organization's assistant settings, and a model the platform no longer offers. */

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const settings = (over: Partial<OrganizationAi> = {}): OrganizationAi => ({
  configured: true,
  key_hint: 'sk-…abcd',
  model: 'claude-old',
  team_monthly_limit_usd: 50,
  updated_at: '2026-12-01T10:00:00Z',
  models: [
    { id: 'claude-new', label: 'Claude New' },
    { id: 'claude-fast', label: 'Claude Fast' },
  ],
  teams: [{ team: 'demo/spain', name: 'Spain', used_usd: 3, limit_usd: null }],
  ...over,
});

function setup(first: OrganizationAi) {
  let current = first;
  const server = fakeServer({
    'GET /api/admin/orgs/demo/ai': () => current,
    'PUT /api/admin/orgs/demo/ai': (r) => {
      current = settings({ model: (r.body as { model: string }).model, model_retired: false });
      return current;
    },
  });
  render(<AssistantSettings org="demo" />);
  return server;
}

const modelSelect = () => screen.getByRole('combobox', { name: t('ai.model') }) as HTMLSelectElement;

describe('AssistantSettings', () => {
  it('warns that the chosen model is retired, and makes the admin choose another before saving', async () => {
    const server = setup(settings({ model_retired: true }));
    await screen.findByText(t('ai.modelRetired', { model: 'claude-old' }));
    // The retired model is not among the choices: nothing is chosen yet.
    expect(modelSelect().value).toBe('');
    const placeholder = screen.getByRole('option', { name: t('ai.modelRetired.choose') }) as HTMLOptionElement;
    expect(placeholder.disabled).toBe(true);
    expect(modelSelect().required).toBe(true);
    expect(modelSelect().checkValidity()).toBe(false);

    const user = userEvent.setup({ delay: null });
    await user.selectOptions(modelSelect(), 'claude-fast');
    await user.click(within(modelSelect().form!).getByRole('button', { name: t('common.save') }));
    await waitFor(() => expect(server.to('PUT /api/admin/orgs/demo/ai')).toHaveLength(1));
    expect(server.to('PUT /api/admin/orgs/demo/ai')[0]!.body).toEqual({ model: 'claude-fast', team_monthly_limit_usd: 50 });
    await screen.findByText(t('ai.saved'));
    expect(screen.queryByText(t('ai.modelRetired', { model: 'claude-old' }))).toBeNull();
    expect(modelSelect().value).toBe('claude-fast');
  });

  it('shows the chosen model as it is when it is still offered', async () => {
    setup(settings({ model: 'claude-new' }));
    await waitFor(() => expect(modelSelect().value).toBe('claude-new'));
    expect(screen.queryByText(t('ai.modelRetired', { model: 'claude-new' }))).toBeNull();
    expect(screen.queryByRole('option', { name: t('ai.modelRetired.choose') })).toBeNull();
  });
});
