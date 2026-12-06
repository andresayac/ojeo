import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AppTool, TeamApp } from '../../web/src/api';
import { t } from '../../web/src/i18n';
import { Apps } from '../../web/src/pages/AdminApps';
import { ActionCard } from '../../web/src/pages/ActionCard';
import type { AppAction } from '../../web/src/api';
import { EvidenceBody } from '../../web/src/pages/AnalysisAnswer';
import { toolLabel } from '../../web/src/pages/ChatPanel';
import { Fail, fakeServer } from './fake-server';

/** The team's applications in its administration: deciding about their tools, and the calls the assistant made. */

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const tool = (name: string, more: Partial<AppTool> = {}): AppTool => ({
  name,
  title: null,
  description: `What ${name} does.`,
  input_schema: { type: 'object', properties: {} },
  class: null,
  status: 'unclassified',
  suggestion: null,
  approved_by: null,
  approved_at: null,
  max_per_turn: 5,
  max_per_day: 200,
  calls_24h: 0,
  failed_24h: 0,
  ...more,
});

const crm = (tools: AppTool[]): TeamApp => ({
  name: 'crm',
  description: 'Customers and contracts',
  url: 'https://crm.example.com/mcp',
  header_name: 'X-API-Key',
  has_secret: true,
  sign_in: 'team',
  accounts: 0,
  timeout_s: 30,
  checked_at: new Date().toISOString(),
  created_by: 'Ana',
  tools,
});

const BASE = '/api/admin/teams/demo/spain/apps';

describe('Applications', () => {
  it('shows each tool with what was decided, and saves a decision with its limits', async () => {
    const server = fakeServer({
      [`GET ${BASE}`]: () => ({
        apps: [
          crm([
            tool('find_customer', { class: 'read', status: 'enabled', approved_by: 'Ana', approved_at: new Date().toISOString(), calls_24h: 12, failed_24h: 1 }),
            tool('delete_customer', { suggestion: 'action' }),
            tool('customer_notes', { class: 'sensitive', status: 'changed' }),
          ]),
        ],
        calls: [
          { at: new Date().toISOString(), app: 'crm', tool: 'customer_notes', by: 'Luis', outcome: 'ok', error: null, duration_ms: 120, bytes: 2048, args: null },
          { at: new Date().toISOString(), app: 'crm', tool: 'find_customer', by: 'Ana', outcome: 'timeout', error: 'it did not answer within 30 s.', duration_ms: 30000, bytes: 0, args: { name: 'north' } },
        ],
      }),
      [`PUT ${BASE}/crm/tools/delete_customer`]: () => ({ ok: true, status: 'action' }),
      [`PUT ${BASE}/crm/tools/customer_notes`]: () => ({ ok: true, status: 'enabled' }),
    });
    render(<Apps team="demo/spain" reload={() => undefined} />);
    const table = await screen.findByRole('table', { name: t('apps.toolsOf', { name: 'crm' }) });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(within(rows[0]!).getByText(t('apps.status.enabled'))).toBeTruthy();
    expect(within(rows[1]!).getByText(t('apps.status.unclassified'))).toBeTruthy();
    expect(within(rows[1]!).getByText(t('apps.suggested', { cls: t('apps.class.action') }))).toBeTruthy();
    expect(within(rows[2]!).getByText(t('apps.status.changed'))).toBeTruthy();
    expect(screen.getByText(t('apps.waiting', { n: 2 }))).toBeTruthy();

    const user = userEvent.setup({ delay: null });
    // A tool nobody decided about: nothing to save until a decision is chosen.
    const save = within(rows[1]!).getByRole('button', { name: /delete_customer/ });
    expect((save as HTMLButtonElement).disabled).toBe(true);
    await user.selectOptions(within(rows[1]!).getByRole('combobox', { name: t('apps.decisionFor', { tool: 'delete_customer' }) }), 'action');
    const perDay = within(rows[1]!).getByRole('spinbutton', { name: t('apps.perDayFor', { tool: 'delete_customer' }) });
    await user.clear(perDay);
    await user.type(perDay, '20');
    await user.click(save);
    await waitFor(() => expect(server.to(`PUT ${BASE}/crm/tools/delete_customer`)[0]?.body).toEqual({ class: 'action', max_per_turn: 5, max_per_day: 20 }));

    // A changed tool is approved again as it is now.
    await user.click(within(rows[2]!).getByRole('button', { name: new RegExp(t('apps.approveAgain')) }));
    await waitFor(() => expect(server.to(`PUT ${BASE}/crm/tools/customer_notes`)[0]?.body).toEqual({ class: 'sensitive', max_per_turn: 5, max_per_day: 200 }));

    // The calls: a sensitive one keeps no arguments; a failure says why.
    expect(screen.getByText(t('apps.calls.argsHidden'))).toBeTruthy();
    expect(screen.getByText('it did not answer within 30 s.')).toBeTruthy();
    expect(screen.getByText('{"name":"north"}')).toBeTruthy();
  });

  it('connects a new application, and says why when its server cannot be used', async () => {
    let fail = true;
    const server = fakeServer({
      [`GET ${BASE}`]: () => ({ apps: [], calls: [] }),
      [`POST ${BASE}`]: () => (fail ? new Fail(400, 'The server refused the key: check the header and its value.', 'app.rejected') : { ok: true, tools: 4 }),
    });
    render(<Apps team="demo/spain" reload={() => undefined} />);
    const user = userEvent.setup({ delay: null });
    await user.click(await screen.findByRole('button', { name: t('apps.new') }));
    await user.type(screen.getByLabelText(t('apps.name')), 'crm');
    await user.type(screen.getByLabelText(t('apps.url')), 'https://crm.example.com/mcp');
    await user.type(screen.getByLabelText(t('apps.header')), 'X-API-Key');
    await user.type(screen.getByLabelText(t('apps.secret')), 'k-1');
    await user.click(screen.getByRole('button', { name: t('apps.connect') }));
    expect(await screen.findByText(/refused the key/)).toBeTruthy();
    fail = false;
    await user.click(screen.getByRole('button', { name: t('apps.connect') }));
    expect(await screen.findByText(t('apps.added', { n: 4 }))).toBeTruthy();
    expect(server.to(`POST ${BASE}`)[1]?.body).toEqual({ name: 'crm', url: 'https://crm.example.com/mcp', description: '', header_name: 'X-API-Key', secret: 'k-1', timeout_s: 30, sign_in: 'team' });
  });
});

describe('many tools', () => {
  it('are filtered by what was decided, and several get one decision at once', async () => {
    const server = fakeServer({
      [`GET ${BASE}`]: () => ({
        apps: [
          crm([
            tool('find_customer', { class: 'read', status: 'enabled' }),
            tool('read_file'),
            tool('tail_file'),
            tool('list_directory'),
            tool('sip_show_users', { class: 'blocked', status: 'blocked' }),
          ]),
        ],
        calls: [],
      }),
      [`PUT ${BASE}/crm/tools`]: () => ({ ok: true, decided: 3 }),
    });
    render(<Apps team="demo/spain" reload={() => undefined} />);
    const user = userEvent.setup({ delay: null });
    const filters = await screen.findByRole('radiogroup', { name: t('apps.filter', { name: 'crm' }) });
    const table = () => screen.getByRole('table', { name: t('apps.toolsOf', { name: 'crm' }) });
    expect(within(table()).getAllByRole('row')).toHaveLength(6);
    await user.click(within(filters).getByRole('radio', { name: t('apps.filter.pending', { n: 3 }) }));
    expect(within(table()).getAllByRole('row')).toHaveLength(4);
    await user.click(within(filters).getByRole('radio', { name: t('apps.filter.enabled', { n: 1 }) }));
    expect(within(table()).getByRole('checkbox', { name: t('apps.select', { tool: 'find_customer' }) })).toBeTruthy();
    expect(within(table()).queryByRole('checkbox', { name: t('apps.select', { tool: 'read_file' }) })).toBeNull();
    // The three waiting, chosen together and blocked in one go.
    await user.click(within(filters).getByRole('radio', { name: t('apps.filter.pending', { n: 3 }) }));
    await user.click(screen.getByRole('checkbox', { name: t('apps.selectShown', { n: 3 }) }));
    const bar = screen.getByRole('group', { name: t('apps.bulk', { n: 3 }) });
    await user.click(within(bar).getByRole('button', { name: t('apps.bulk.blocked') }));
    await waitFor(() => expect(server.to(`PUT ${BASE}/crm/tools`)[0]?.body).toEqual({ tools: ['read_file', 'tail_file', 'list_directory'], class: 'blocked' }));
    expect(await screen.findByText(t('apps.bulkDone', { n: 3, cls: t('apps.class.blocked') }))).toBeTruthy();
    // One unticked: only the others are chosen.
    await user.click(screen.getByRole('checkbox', { name: t('apps.select', { tool: 'tail_file' }) }));
    expect(screen.queryByRole('group', { name: /3/ })).toBeNull();
  });
});

describe('an application’s answer in the assistant', () => {
  it('names the application and tool in the steps and in the evidence, with the arguments it was asked with', async () => {
    expect(toolLabel('app_crm__find_customer')).toBe(t('chat.tool.app', { app: 'crm', tool: 'find_customer' }));
    expect(toolLabel('run_query')).toBe(t('chat.tool.run_query'));
    // The search for the applications' tools (MCP-8) is a step of its own.
    expect(toolLabel('tool_search_tool_bm25')).toBe(t('chat.tool.search_apps'));
    fakeServer({
      'GET /api/chat/c1/evidence/E1': () => ({
        id: 'E1',
        tool: 'app_crm__find_customer',
        input: { name: 'northwind' },
        columns: [{ name: 'name', type: 'String' }],
        rows: [['Northwind']],
        truncated: false,
        origin: null,
      }),
    });
    render(<EvidenceBody conversation="c1" id="E1" />);
    expect(await screen.findByText(t('ana.evidence.app', { app: 'crm', tool: 'find_customer' }))).toBeTruthy();
    expect(screen.getByText(/name = northwind/)).toBeTruthy();
    expect(screen.queryByText(t('ana.evidence.dataset', { dataset: 'northwind' }))).toBeNull();
  });
});

describe('an action the assistant proposed', () => {
  const action = (more: Partial<AppAction> = {}): AppAction => ({
    id: 'a1',
    app: 'crm',
    tool: 'delete_customer',
    title: 'Delete a customer',
    args: { id: 'C-3', reason: 'inactive' },
    status: 'pending',
    result: null,
    created_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    decided_at: null,
    ...more,
  });

  it('shows what would be sent, and runs only when the person confirms it', async () => {
    const server = fakeServer({
      'POST /api/chat/c1/actions/a1': () => ({ action: action({ status: 'done', result: 'Deleted C-3.', decided_at: new Date().toISOString() }) }),
    });
    render(<ActionCard conversation="c1" action={action()} />);
    expect(screen.getByText(t('action.asks', { app: 'crm', tool: 'Delete a customer' }))).toBeTruthy();
    expect(screen.getByText(t('action.notRun'))).toBeTruthy();
    expect(screen.getByText('C-3')).toBeTruthy();
    expect(screen.getByText('inactive')).toBeTruthy();
    const user = userEvent.setup({ delay: null });
    await user.click(screen.getByRole('button', { name: t('action.confirm') }));
    expect(await screen.findByText(t('action.status.done'))).toBeTruthy();
    expect(server.to('POST /api/chat/c1/actions/a1')[0]?.body).toEqual({ decision: 'confirm' });
    expect(screen.queryByRole('button', { name: t('action.confirm') })).toBeNull();
    expect(screen.getByText('Deleted C-3.')).toBeTruthy();
  });

  it('is rejected, says why it failed, and offers nothing to decide in a conversation read only', async () => {
    const server = fakeServer({ 'POST /api/chat/c1/actions/a1': () => ({ action: action({ status: 'rejected', decided_at: new Date().toISOString() }) }) });
    const { unmount } = render(<ActionCard conversation="c1" action={action()} />);
    const user = userEvent.setup({ delay: null });
    await user.click(screen.getByRole('button', { name: t('action.reject') }));
    expect(await screen.findByText(t('action.status.rejected'))).toBeTruthy();
    expect(server.to('POST /api/chat/c1/actions/a1')[0]?.body).toEqual({ decision: 'reject' });
    unmount();
    render(<ActionCard conversation="c1" action={action({ status: 'failed', result: 'it did not answer within 30 s. It may still have happened: check in the application.' })} />);
    expect(screen.getByText(t('action.status.failed'))).toBeTruthy();
    expect(screen.getByText(/It may still have happened/)).toBeTruthy();
    render(<ActionCard conversation="c1" action={action({ id: 'a2' })} readOnly />);
    expect(screen.queryByRole('button', { name: t('action.confirm') })).toBeNull();
  });
});
