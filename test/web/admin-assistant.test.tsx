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
  provider: 'anthropic',
  base_url: null,
  price_input: null,
  price_output: null,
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
    expect(server.to('PUT /api/admin/orgs/demo/ai')[0]!.body).toEqual({ provider: 'anthropic', model: 'claude-fast', team_monthly_limit_usd: 50 });
    await screen.findByText(t('ai.saved'));
    expect(screen.queryByText(t('ai.modelRetired', { model: 'claude-old' }))).toBeNull();
    expect(modelSelect().value).toBe('claude-fast');
  });

  it('switches to another provider: a known service fills the address, and the model and prices go with it', async () => {
    const server = setup(settings({ model: 'claude-new' }));
    const user = userEvent.setup({ delay: null });
    await user.click(await screen.findByRole('radio', { name: t('ai.provider.openai') }));
    expect(screen.getByText(t('ai.provider.openaiIntro'))).toBeTruthy();
    // No Claude model list for another provider: its model is typed.
    expect(screen.queryByRole('combobox', { name: t('ai.model') })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Ollama' }));
    const address = screen.getByLabelText(t('ai.baseUrl')) as HTMLInputElement;
    expect(address.value).toBe('http://localhost:11434/v1');
    await user.type(screen.getByLabelText(t('ai.modelName')), 'llama3.3');
    // A local server takes no key: the field is there, not required.
    expect((screen.getByLabelText(new RegExp(`^${t('ai.keyOther')}`)) as HTMLInputElement).required).toBe(false);
    await user.type(screen.getByLabelText(t('ai.priceInput')), '0');
    await user.type(screen.getByLabelText(t('ai.priceOutput')), '0');
    // The settings form's own Save (each team's row has one too).
    await user.click(within(address.form!).getByRole('button', { name: t('common.save') }));
    await waitFor(() => expect(server.to('PUT /api/admin/orgs/demo/ai')).toHaveLength(1));
    expect(server.to('PUT /api/admin/orgs/demo/ai')[0]!.body).toEqual({
      provider: 'openai',
      model: 'llama3.3',
      base_url: 'http://localhost:11434/v1',
      price_input: 0,
      price_output: 0,
      team_monthly_limit_usd: 50,
    });
  });

  it('shows the chosen model as it is when it is still offered', async () => {
    setup(settings({ model: 'claude-new' }));
    await waitFor(() => expect(modelSelect().value).toBe('claude-new'));
    expect(screen.queryByText(t('ai.modelRetired', { model: 'claude-new' }))).toBeNull();
    expect(screen.queryByRole('option', { name: t('ai.modelRetired.choose') })).toBeNull();
  });
});
