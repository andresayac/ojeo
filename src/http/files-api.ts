import { audit } from '../audit.js';
import { pinnedVersions } from '../catalog.js';
import { UserError } from '../errors.js';
import {
  columnNames,
  deleteImport,
  importTable,
  listImports,
  MAX_IMPORT_BYTES,
  MAX_IMPORT_COLUMNS,
  MAX_IMPORT_ROWS,
  MAX_TABLES_PER_TEAM,
  readTable,
} from '../imports.js';
import type { McpServices } from '../mcp.js';
import { loadSample } from '../sample.js';
import { fail, type ApiApp, type Ctx } from './common.js';

/**
 * Files as data: the active team's imported tables. Editors and team leads
 * import, replace and delete them; everyone in the team sees the list.
 */
export function filesRoutes(app: ApiApp, services: McpServices) {
  const db = services.db;

  const member = (c: Ctx) => {
    const s = c.get('session');
    if (!s) return { error: c.json({ error: 'Not signed in.' }, 401) };
    if (!s.principal) return { error: c.json({ error: 'You are not a member of any team yet.' }, 403) };
    return { who: s.principal };
  };
  const store = () => {
    if (!services.files) throw new UserError('Imported files are not available on this installation.', 'invalid', 'import.unavailable');
    return services.files;
  };

  app.get('/api/files', async (c) => {
    const ctx = member(c);
    if (ctx.error) return ctx.error;
    try {
      const rows = await db.query<{ name: string }>("SELECT name FROM connections WHERE team_id = $1 AND kind = 'files'", [ctx.who.teamId]);
      return c.json({
        available: Boolean(services.files),
        connection: rows[0]?.name ?? null,
        tables: await listImports(db, ctx.who.teamId),
        can_import: ctx.who.role !== 'viewer',
        limits: { bytes: MAX_IMPORT_BYTES, rows: MAX_IMPORT_ROWS, columns: MAX_IMPORT_COLUMNS, tables: MAX_TABLES_PER_TEAM },
      });
    } catch (err) {
      return fail(c, err);
    }
  });

  /** Imports a file as a table. The body is the file; ?name= its file name, ?table= the table, ?replace=1 to replace one. */
  app.post('/api/files', async (c) => {
    const ctx = member(c);
    if (ctx.error) return ctx.error;
    try {
      const who = ctx.who;
      if (who.role === 'viewer') throw new UserError('Viewers cannot import files. Ask an editor or a team lead.', 'forbidden', 'import.viewer');
      const fileName = (c.req.query('name') ?? 'file').split(/[\\/]/).pop()!.replace(/[\u0000-\u001f]/g, '').trim().slice(0, 200) || 'file';
      const table = (c.req.query('table') ?? '').trim() || columnNames([fileName.replace(/\.[^.]+$/, '')])[0]!;
      const read = readTable(fileName, new Uint8Array(await c.req.arrayBuffer()));
      const saved = await importTable(db, store(), services.pool, who, {
        table,
        fileName,
        ...read,
        replace: c.req.query('replace') === '1',
      });
      await audit(db, {
        organizationId: who.organizationId,
        teamId: who.teamId,
        actorId: who.userId,
        action: 'file.import',
        target: saved.name,
        details: { file: fileName, rows: saved.rows, columns: saved.columns.length },
      });
      return c.json(saved);
    } catch (err) {
      return fail(c, err);
    }
  });

  /** Sample data, its datasets and a dashboard on them: to try the platform without a database. */
  app.post('/api/files/sample', async (c) => {
    const ctx = member(c);
    if (ctx.error) return ctx.error;
    try {
      store();
      const result = await loadSample(services, ctx.who);
      await audit(db, { organizationId: ctx.who.organizationId, teamId: ctx.who.teamId, actorId: ctx.who.userId, action: 'file.sample', target: result.dashboard });
      return c.json(result);
    } catch (err) {
      return fail(c, err);
    }
  });

  app.delete('/api/files/:table', async (c) => {
    const ctx = member(c);
    if (ctx.error) return ctx.error;
    try {
      const who = ctx.who;
      const table = c.req.param('table');
      if (who.role === 'viewer') throw new UserError('Viewers cannot delete imported files.', 'forbidden', 'import.viewer');
      // Datasets that read the table would stop working: they go first.
      const word = new RegExp(`(^|[^A-Za-z0-9_])"?${table.replace(/[^a-z0-9_]/g, '')}"?($|[^A-Za-z0-9_])`, 'i');
      // So do older versions that published dashboards were published with.
      const files = await db.query<{ id: string }>("SELECT id FROM connections WHERE team_id = $1 AND kind = 'files'", [who.teamId]);
      const current = await db.query<{ name: string; sql: string }>(
        "SELECT d.name, d.sql FROM datasets d JOIN connections c ON c.id = d.connection_id WHERE d.team_id = $1 AND c.kind = 'files' ORDER BY d.name",
        [who.teamId],
      );
      const pinned = (await pinnedVersions(db, who.teamId)).filter((p) => files.some((f) => f.id === p.connection_id));
      const readers = new Set([...current, ...pinned].filter((d) => word.test(d.sql)).map((d) => d.name));
      const users = [...readers].sort().map((name) => ({ name }));
      if (users.length) {
        const names = users.slice(0, 5).map((d) => d.name).join(', ') + (users.length > 5 ? '…' : '');
        throw new UserError(
          `${users.length} dataset(s) read this table (${names}). Delete or change them first, or replace the table with a new file (a published dashboard can still read an earlier version of a dataset: publishing it again moves it to the latest).`,
          'invalid',
          'import.in_use',
          { p1: users.length, p2: names },
        );
      }
      await deleteImport(db, store(), who, table);
      await audit(db, { organizationId: who.organizationId, teamId: who.teamId, actorId: who.userId, action: 'file.delete', target: table });
      return c.json({ ok: true });
    } catch (err) {
      return fail(c, err);
    }
  });
}
