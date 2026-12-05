import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Plan } from '../../web/src/api';
import { t } from '../../web/src/i18n';
import { en } from '../../web/src/locales/en';
import { CreateWizard } from '../../web/src/pages/CreateWizard';
import { eventStream, fakeServer } from './fake-server';

/** The creation wizard: what it sends with each step, and what it makes of the assistant's turn. */

const plan: Plan = {
  title: 'Leads by campaign',
  summary: 'Leads and sales per campaign, with the previous period.',
  sources: [],
  measures: [{ name: 'Leads', definition: 'Contacts that filled the form' }],
  filters: [],
  blocks: [],
  not_found: [],
  assumptions: [],
  questions: [],
};

function setup(events: object[]) {
  const server = fakeServer({
    'GET /api/ai/status': () => ({ enabled: true, used_usd: 1, limit_usd: 10, default_limit: true }),
    'GET /api/create/options': () => ({ connections: [{ name: 'warehouse', kind: 'clickhouse', databases: ['sales'] }], datasets: 3, certified: 1, can_save_datasets: true, starters: [], shared_templates: [] }),
    'GET /api/dashboards': () => ({ dashboards: [] }),
    'POST /api/chat': () => ({ id: 'c9' }),
    'POST /api/chat/c9/messages': () => eventStream(events),
  });
  render(<CreateWizard conversation={null} theme="light" />);
  return server;
}

async function describeAndGo(text: string) {
  const user = userEvent.setup({ delay: null });
  await user.type(screen.getByRole('textbox', { name: t('wizard.describe.label') }), text);
  await user.click(screen.getByRole('button', { name: t('wizard.next.data') }));
}

beforeEach(() => {
  history.replaceState(null, '', '/new');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('CreateWizard', () => {
  it('plans at once with the only connection, and shows the plan with the notices of the turn', async () => {
    const server = setup([
      { type: 'turn', turn: 1, conversation: 'c9' },
      { type: 'notice', code: 'fallback', message: 'Another model answered this request after the first one declined it.' },
      { type: 'notice', code: 'brand_new', message: 'A notice from a newer server.' },
      { type: 'tool', id: 't1', name: 'run_query' },
      { type: 'tool_done', id: 't1', ok: true },
      { type: 'tool', id: 't2', name: 'submit_plan' },
      { type: 'plan', plan },
      { type: 'done', turn: 1 },
    ]);
    await describeAndGo('Leads and sales by campaign');
    await screen.findByText('Leads by campaign');
    expect(server.to('POST /api/chat')[0]!.body).toEqual({ mode: 'create' });
    expect(server.to('POST /api/chat/c9/messages')[0]!.body).toEqual({
      text: 'Leads and sales by campaign',
      context: { language: 'en', wizard: { phase: 'plan', start: 'describe', connection: 'warehouse' } },
    });
    // The conversation is in the address, so a reload comes back to it.
    expect(location.search).toBe('?chat=c9');
    expect(screen.getByText(en['chat.notice.fallback'])).toBeTruthy();
    expect(screen.getByText('A notice from a newer server.')).toBeTruthy();
    // The wizard remembers where it is in this browser tab.
    expect(JSON.parse(sessionStorage.getItem('create-wizard:c9')!)).toMatchObject({ step: 'data', plan: { title: 'Leads by campaign' } });
  });

  it('starts from a template another team shares, opened from the library', async () => {
    const server = fakeServer({
      'GET /api/ai/status': () => ({ enabled: true, used_usd: 1, limit_usd: 10, default_limit: true }),
      'GET /api/create/options': () => ({
        connections: [{ name: 'warehouse', kind: 'clickhouse', databases: ['sales'] }],
        datasets: 3,
        certified: 1,
        can_save_datasets: true,
        starters: [],
        shared_templates: [{ id: 'tpl-1', title: 'Sales by campaign', team: 'Spain' }],
      }),
      'GET /api/dashboards': () => ({ dashboards: [] }),
      'POST /api/chat': () => ({ id: 'c9' }),
      'POST /api/chat/c9/messages': () => eventStream([{ type: 'turn', turn: 1, conversation: 'c9' }, { type: 'done', turn: 1 }]),
    });
    render(<CreateWizard conversation={null} template="tpl-1" theme="light" />);
    const choice = await screen.findByRole('radio', { name: /Sales by campaign/ });
    await waitFor(() => expect(choice.getAttribute('aria-checked')).toBe('true'));
    expect(choice.textContent).toContain(t('wizard.template.from', { team: 'Spain' }));
    await userEvent.setup({ delay: null }).click(screen.getByRole('button', { name: t('wizard.next.data') }));
    await waitFor(() => expect(server.to('POST /api/chat/c9/messages')).toHaveLength(1));
    expect(server.to('POST /api/chat/c9/messages')[0]!.body).toEqual({
      text: t('wizard.msg.template', { name: 'Sales by campaign' }),
      context: { language: 'en', wizard: { phase: 'plan', start: 'template', connection: 'warehouse', template: { shared: 'tpl-1' } } },
    });
  });

  it('says why a turn failed, in the interface language, and offers to plan again', async () => {
    setup([
      { type: 'turn', turn: 1, conversation: 'c9' },
      { type: 'error', code: 'ai.rate_limited', message: 'The API is limiting requests for this key. Try again in a minute.' },
    ]);
    await describeAndGo('Leads and sales by campaign');
    await screen.findByText('The API is limiting requests for this key. Try again in a minute.');
    await waitFor(() => expect(screen.getByRole('button', { name: t('wizard.data.plan') })).toBeTruthy());
    expect(screen.queryByText('Leads by campaign')).toBeNull();
  });

  it('asks for a few words before going on', async () => {
    setup([]);
    const user = userEvent.setup({ delay: null });
    await user.type(screen.getByRole('textbox', { name: t('wizard.describe.label') }), 'Leads');
    expect((screen.getByRole('button', { name: t('wizard.next.data') }) as HTMLButtonElement).disabled).toBe(true);
  });
});
