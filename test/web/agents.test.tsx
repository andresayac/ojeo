import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { DatabaseAgent } from '../../web/src/api';
import { t } from '../../web/src/i18n';
import { agentCommand, AgentsPanel } from '../../web/src/pages/AdminAgents';
import { NewConnection } from '../../web/src/pages/AdminTeam';
import { fakeServer } from './fake-server';

/** Database agents in the team's connections: adding one, its token once, and connections through it. */

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const office: DatabaseAgent = {
  name: 'office',
  prefix: 'agt_abcdefg',
  created_at: '2026-12-06T10:00:00Z',
  last_seen_at: new Date().toISOString(),
  online: true,
  version: '0.2.0',
  host: 'db-gateway',
  allow: ['10.0.0.5:8123'],
  connections: ['replica'],
};

describe('the team’s database agents', () => {
  it('shows whether each is connected, from where, and what goes through it', () => {
    render(<AgentsPanel team="acme/sales" agents={[office, { ...office, name: 'lab', online: false, last_seen_at: null, host: null, version: null, allow: [], connections: [] }]} reload={vi.fn()} />);
    expect(screen.getByText(t('agents.online'))).toBeTruthy();
    expect(screen.getByText(t('agents.offline'))).toBeTruthy();
    expect(screen.getByText(t('agents.reaches', { list: '10.0.0.5:8123' }))).toBeTruthy();
    expect(screen.getByText(t('agents.used', { list: 'replica' }))).toBeTruthy();
    expect(screen.getByText(t('agents.neverSeen'))).toBeTruthy();
    // One in use cannot be deleted.
    expect((screen.getByRole('button', { name: t('agents.deleteNamed', { name: 'office' }) }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: t('agents.deleteNamed', { name: 'lab' }) }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('adds one and shows its token once, with how to start it', async () => {
    const server = fakeServer({ 'POST /api/admin/teams/acme/sales/agents': () => ({ name: 'office', token: 'agt_secret-token-value', prefix: 'agt_secret-' }) });
    const reload = vi.fn();
    render(<AgentsPanel team="acme/sales" agents={[]} reload={reload} />);
    const user = userEvent.setup({ delay: null });
    await user.click(screen.getByRole('button', { name: t('agents.add') }));
    await user.type(screen.getByLabelText(t('agents.name')), 'office');
    await user.click(screen.getByRole('button', { name: t('agents.create') }));
    await waitFor(() => expect(server.to('POST /api/admin/teams/acme/sales/agents')[0]!.body).toEqual({ name: 'office' }));
    expect(((await screen.findByLabelText(t('agents.token', { name: 'office' }))) as HTMLInputElement).value).toBe('agt_secret-token-value');
    expect(screen.getByText(agentCommand('agt_secret-token-value'))).toBeTruthy();
    expect(agentCommand('agt_x')).toContain(`AGENT_URL=${location.origin}`);
    expect(agentCommand('agt_x', ['10.0.0.5:8123', 'db.internal'])).toContain('AGENT_ALLOW="10.0.0.5:8123,db.internal"');
    expect(reload).toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: t('share.createdDone') }));
    expect(screen.queryByLabelText(t('agents.token', { name: 'office' }))).toBeNull();
  });

  it('asks before replacing a token the agent uses', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const server = fakeServer({ 'POST /api/admin/teams/acme/sales/agents/office/token': () => ({ name: 'office', token: 'agt_new', prefix: 'agt_new' }) });
    render(<AgentsPanel team="acme/sales" agents={[office]} reload={vi.fn()} />);
    const user = userEvent.setup({ delay: null });
    await user.click(screen.getByRole('button', { name: t('agents.rotate') }));
    expect(confirm).toHaveBeenCalledWith(t('agents.confirmRotate', { name: 'office' }));
    expect(server.to('POST /api/admin/teams/acme/sales/agents/office/token')).toHaveLength(0);
  });
});

describe('a new connection through an agent', () => {
  it('offers the team’s agents, and checks and saves through the one chosen', async () => {
    const server = fakeServer({
      'POST /api/admin/teams/acme/sales/connections/check': () => ({ databases: ['sales'] }),
      'POST /api/admin/teams/acme/sales/connections': () => ({ ok: true, extra: [] }),
    });
    const onDone = vi.fn();
    render(<NewConnection team="acme/sales" agents={[office, { ...office, name: 'lab', online: false }]} onDone={onDone} onCancel={vi.fn()} />);
    const user = userEvent.setup({ delay: null });
    const reached = screen.getByLabelText(t('team.conn.reachedBy')) as HTMLSelectElement;
    expect([...reached.options].map((o) => o.text)).toEqual([t('team.conn.direct'), t('team.conn.throughAgent', { name: 'office' }), t('team.conn.throughAgentOffline', { name: 'lab' })]);
    await user.type(screen.getByLabelText(t('team.conn.name')), 'replica');
    await user.type(screen.getByLabelText(new RegExp(`^${t('team.conn.url')}`)), 'http://10.0.0.5:8123');
    await user.type(screen.getByLabelText(t('team.conn.user')), 'reader');
    await user.type(screen.getByLabelText(t('team.conn.password')), 'secret');
    await user.selectOptions(reached, 'office');
    await user.click(screen.getByRole('button', { name: t('team.conn.check') }));
    await waitFor(() => expect(server.to('POST /api/admin/teams/acme/sales/connections/check')).toHaveLength(1));
    expect(server.to('POST /api/admin/teams/acme/sales/connections/check')[0]!.body).toMatchObject({ url: 'http://10.0.0.5:8123', agent: 'office' });
    await user.click(await screen.findByLabelText('sales'));
    await user.click(screen.getByRole('button', { name: t('team.conn.save') }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(server.to('POST /api/admin/teams/acme/sales/connections')[0]!.body).toMatchObject({ name: 'replica', agent: 'office', databases: ['sales'] });
  });

  it('shows no choice to a team without agents', () => {
    render(<NewConnection team="acme/sales" onDone={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.queryByLabelText(t('team.conn.reachedBy'))).toBeNull();
  });
});
