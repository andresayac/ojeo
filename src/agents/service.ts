import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Db } from '../db.js';
import { UserError } from '../errors.js';
import { ONLINE_MS } from './protocol.js';

/**
 * A team's database agents: each one a program the team runs in a network
 * its databases are in, known to the platform by its token. A connection of
 * the team can reach its database through one of them.
 */

const NAME = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

export interface AgentRow {
  id: string;
  team_id: string;
  name: string;
}

function newToken() {
  const token = `agt_${randomBytes(32).toString('base64url')}`;
  return { token, prefix: token.slice(0, 11), hash: sha(token) };
}

/** A new agent of the team, and its token: shown once. */
export async function createAgent(db: Db, input: { teamId: string; name: string; by: string }): Promise<{ name: string; token: string; prefix: string }> {
  const name = input.name.trim();
  if (!NAME.test(name)) {
    throw new UserError(`Invalid agent name "${name}". Use lowercase letters, digits, hyphens and underscores.`, 'invalid', 'agent.name_invalid', { p1: name });
  }
  if ((await db.query('SELECT 1 FROM db_agents WHERE team_id = $1 AND name = $2', [input.teamId, name])).length) {
    throw new UserError(`The team already has an agent named "${name}".`, 'invalid', 'agent.exists', { p1: name });
  }
  const t = newToken();
  await db.query('INSERT INTO db_agents (id, team_id, name, token_hash, prefix, created_by) VALUES ($1, $2, $3, $4, $5, $6)', [
    randomUUID(),
    input.teamId,
    name,
    t.hash,
    t.prefix,
    input.by,
  ]);
  return { name, token: t.token, prefix: t.prefix };
}

export async function findAgent(db: Db, teamId: string, name: string): Promise<AgentRow> {
  const row = (await db.query<AgentRow>('SELECT id, team_id, name FROM db_agents WHERE team_id = $1 AND name = $2', [teamId, name]))[0];
  if (!row) throw new UserError(`The team has no agent named "${name}".`, 'not_found', 'agent.not_found', { p1: name });
  return row;
}

/** A new token for an agent: the one it has stops working at once. */
export async function rotateAgentToken(db: Db, teamId: string, name: string): Promise<{ name: string; token: string; prefix: string }> {
  const agent = await findAgent(db, teamId, name);
  const t = newToken();
  await db.query('UPDATE db_agents SET token_hash = $2, prefix = $3, last_seen_at = NULL WHERE id = $1', [agent.id, t.hash, t.prefix]);
  return { name, token: t.token, prefix: t.prefix };
}

/** Deletes an agent no connection goes through. */
export async function deleteAgent(db: Db, teamId: string, name: string): Promise<void> {
  const agent = await findAgent(db, teamId, name);
  const using = await db.query<{ name: string }>('SELECT name FROM connections WHERE agent_id = $1 ORDER BY name', [agent.id]);
  if (using.length) {
    const names = using.map((c) => c.name).join(', ');
    throw new UserError(`Connections reach their databases through this agent: ${names}. Change them first.`, 'invalid', 'agent.in_use', { p1: names });
  }
  await db.query('DELETE FROM db_agents WHERE id = $1', [agent.id]);
}

/** The agent a token belongs to, or null. */
export async function agentByToken(db: Db, token: string | undefined): Promise<AgentRow | null> {
  if (!token?.startsWith('agt_')) return null;
  return (await db.query<AgentRow>('SELECT id, team_id, name FROM db_agents WHERE token_hash = $1', [sha(token)]))[0] ?? null;
}

/** What an agent says of itself when it asks for work. */
export async function touchAgent(db: Db, id: string, body: Record<string, unknown>): Promise<void> {
  const text = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '');
  const info = {
    version: text(body['version'], 40),
    host: text(body['host'], 200),
    allow: Array.isArray(body['allow']) ? body['allow'].slice(0, 50).map((a) => text(a, 300)).filter(Boolean) : [],
  };
  await db.query('UPDATE db_agents SET last_seen_at = now(), info = $2 WHERE id = $1', [id, JSON.stringify(info)]);
}

/** The team's agents, for its leads: whether each is connected, from where, and which connections use it. */
export async function listAgents(db: Db, teamId: string) {
  const rows = await db.query<{
    id: string;
    name: string;
    prefix: string;
    created_at: Date | string;
    last_seen_at: Date | string | null;
    info: { version?: string; host?: string; allow?: string[] };
  }>('SELECT id, name, prefix, created_at, last_seen_at, info FROM db_agents WHERE team_id = $1 ORDER BY name', [teamId]);
  const used = await db.query<{ agent_id: string; name: string }>('SELECT agent_id, name FROM connections WHERE team_id = $1 AND agent_id IS NOT NULL ORDER BY name', [teamId]);
  return rows.map((r) => {
    const seen = r.last_seen_at ? new Date(r.last_seen_at) : null;
    return {
      name: r.name,
      prefix: r.prefix,
      created_at: new Date(r.created_at).toISOString(),
      last_seen_at: seen?.toISOString() ?? null,
      online: seen !== null && Date.now() - seen.getTime() < ONLINE_MS,
      version: r.info.version ?? null,
      host: r.info.host ?? null,
      allow: r.info.allow ?? [],
      connections: used.filter((u) => u.agent_id === r.id).map((u) => u.name),
    };
  });
}
