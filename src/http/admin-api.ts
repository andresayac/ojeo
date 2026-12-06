import {
  addAreaMember,
  CONNECTION_DEFAULTS,
  connectionKind,
  connectionUrl,
  createArea,
  createConnection,
  createOrganization,
  createTeam,
  deleteArea,
  deleteConnection,
  findTeam,
  getConnection,
  listPeople,
  organizationAdminView,
  removeAreaMember,
  removeMember,
  renameArea,
  renameTeam,
  ROLES,
  setMember,
  setPluginEnabled,
  teamAdminView,
  updateConnection,
  type Role,
  type TeamRef,
} from '../admin.js';
import { pluginKind, serverCodeRuns, usesCredentials } from '../connectors/kinds.js';
import { addsOf, installedOnDisk, installedRecords, installPlugin, readGallery, removePlugin, type Gallery } from '../plugin-gallery.js';
import {
  canManageOrganization,
  canManageTeam,
  createInvitation,
  createPasswordReset,
  findOrganization,
  isInstallationAdmin,
  listInvitations,
  removeOrganizationAdmin,
  renewInvitation,
  revokeInvitation,
} from '../access.js';
import { checkApiKey, type ModelCall } from '../ai/agent.js';
import { checkOpenAiKey } from '../ai/openai-compatible.js';
import {
  aiCredentials,
  checkBaseUrl,
  checkKeyShape,
  organizationUsage,
  readAiSettings,
  removeAiKey,
  saveAiSettings,
  setTeamAiLimit,
  teamUsage,
} from '../ai/settings.js';
import type { PlatformServices } from '../dashboards/service.js';
import { UserError } from '../errors.js';
import {
  allowRemovedFiles,
  deleteGuide,
  deleteGuideFile,
  GUIDE_ADMIN_MATCHES,
  importGuide,
  guideZip,
  listGuideFiles,
  listGuidesForAdmin,
  readGuide,
  removedGuideFiles,
  readGuideFile,
  saveGuide,
  searchGuides,
  searchWords,
} from '../guides.js';
import { datasetRuns, deleteDataset, renameDataset, setCertified, setDatasetCache, teamDataset, teamDatasets } from '../catalog.js';
import { shareLinksEnabled } from '../shares.js';
import { parseDomains } from '../schedules/outside.js';
import { deleteDesignSystem, listDesignSystems, saveDesignSystem, setTeamDesignSystem, teamDesignChoices } from '../design-systems.js';
import { removeSso, saveSso, SSO_CALLBACK_PATH, ssoSettings } from '../sso.js';
import { createScimToken, removeScimToken, scimStatus } from '../scim.js';
import { SCIM_PATH } from './scim.js';
import { createAgent, deleteAgent, findAgent, rotateAgentToken } from '../agents/service.js';
import { AGENT_KINDS } from '../agents/protocol.js';
import { TeamComponents } from '../team-components.js';
import { approveBundle, pageAddress, pageToken, pendingPages } from '../pages.js';
import { adminAction, audit, listAudit, redact } from '../audit.js';
import { invitationMail, trySend, type Mailer } from '../mail.js';
import { body, fail, str, type ApiApp, type Ctx } from './common.js';
import { canonicalLocale, DEFAULT_CURRENCY, isCurrency, isTimeZone } from '../shared/template.js';
import { clearTwoFactor } from '../two-factor.js';
import { retentionOf, setRetention } from '../retention.js';
import { clearAreaAccess, setAreaAccess } from '../connection-access.js';
import { classifyTool, classifyTools, createApp, deleteApp, listApps, refreshApp, toolsWaiting, updateApp } from '../apps/apps.js';
import { endpointFor } from '../apps/accounts.js';
import { createExtract, deleteExtract, listExtracts, runExtract, updateExtract } from '../extracts.js';
import { principalFor } from '../auth.js';
import { designFromImage } from '../design-from-image.js';

/**
 * Administration API. Installation admins manage organizations and people,
 * organization admins their teams, team leads their team. Anything a person
 * cannot manage answers 404, so it does not reveal what exists.
 */

export interface AdminApiOptions {
  publicUrl: string;
  /** Language of the installation's emails. */
  locale: string;
  mailer?: Mailer | undefined;
  /** Checks an API key before it is stored. Tests replace it. */
  checkAiKey?: typeof checkApiKey | undefined;
  /** Checks an OpenAI-compatible address and key; tests pass their own. */
  checkOpenAiKey?: typeof checkOpenAiKey | undefined;
  /** The model client; tests (and the end-to-end suite) pass their own. */
  model?: ((apiKey: string) => ModelCall) | undefined;
}

const NOT_FOUND = 'Not found, or you cannot manage it.';

/**
 * Why a connection could not be made, in words that say what to check and
 * nothing of what the other end answered (it may not be a database at all).
 */
export function connectionProblem(err: unknown): { code: string; text: string } {
  const message = err instanceof Error ? err.message : String(err);
  const status = (err as { code?: unknown; statusCode?: unknown } | null)?.statusCode;
  if (/ECONNREFUSED/i.test(message)) return { code: 'connection.refused', text: 'nothing answers at that address and port.' };
  if (/ENOTFOUND|EAI_AGAIN/i.test(message)) return { code: 'connection.unknown_host', text: 'the host name is not known.' };
  if (/ETIMEDOUT|timeout|timed out|EHOSTUNREACH|ENETUNREACH/i.test(message)) return { code: 'connection.timeout', text: 'the server did not answer in time.' };
  const sqlCode = (err as { code?: unknown } | null)?.code;
  // ClickHouse's 516, PostgreSQL's 28P01 and 28000, MySQL's 1045 (ER_ACCESS_DENIED_ERROR).
  const refused =
    /Authentication failed|password is incorrect|AUTHENTICATION_FAILED|REQUIRED_PASSWORD|\b516\b|password authentication failed|role .{1,100} does not exist|Access denied for user/i.test(message) ||
    sqlCode === '28P01' ||
    sqlCode === '28000' ||
    sqlCode === 'ER_ACCESS_DENIED_ERROR';
  // MySQL 8 checks the password over TLS only (caching_sha2_password): the address must ask for it.
  if (/caching_sha2_password|serverPublicKey|allowPublicKeyRetrieval/.test(message)) {
    return { code: 'connection.mysql_tls', text: 'the server checks passwords only over an encrypted connection: add ?ssl=true to the address.' };
  }
  if (refused || status === 401 || status === 403) {
    return { code: 'connection.rejected', text: 'the server refused the user or the password.' };
  }
  if (/self[- ]signed|certificate|SSL|TLS/i.test(message)) return { code: 'connection.tls', text: 'the secure connection could not be set up (check https and the certificate).' };
  return {
    code: 'connection.failed',
    text: 'the server did not answer as that kind of database does. Check the address and the port (8123 or 8443 for ClickHouse, 5432 for PostgreSQL, 3306 for MySQL).',
  };
}

function list(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((v): v is string => typeof v === 'string').map((v) => v.trim()).filter(Boolean);
}

function int(value: unknown, name: string, min: number, max: number): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new UserError(`${name} must be a whole number from ${min} to ${max}.`, 'invalid', 'number.range', { p1: name, p2: min, p3: max });
  return n;
}

export function adminRoutes(app: ApiApp, services: PlatformServices, options: AdminApiOptions) {
  const db = services.db;
  const pool = services.pool;

  const session = (c: Ctx) => c.get('session') ?? null;

  // Every administration change that worked goes to the audit log.
  app.use('/api/admin/*', async (c, next) => {
    const found = c.req.method === 'GET' ? null : adminAction(c.req.method, c.req.path);
    // Where it happens is resolved before the change: renaming a team's id
    // would otherwise leave the path naming a team that no longer exists.
    let organizationIds: string[] = [];
    let teamId: string | null = null;
    if (found?.org && found.team) {
      const team = await findTeam(db, `${found.org}/${found.team}`).catch(() => null);
      if (team) organizationIds = [team.organizationId];
      teamId = team?.id ?? null;
    } else if (found?.org) {
      const org = await findOrganization(db, found.org).catch(() => null);
      if (org) organizationIds = [org.id];
    }
    await next();
    if (!found || c.res.status >= 400) return;
    const s = session(c);
    if (!s) return;
    const b = await body(c);
    if (found.action === 'organization.create') {
      const slug = ((await c.res.clone().json().catch(() => ({}))) as { id?: string }).id;
      const org = slug ? await findOrganization(db, slug).catch(() => null) : null;
      if (org) organizationIds = [org.id];
    } else if (found.action === 'person.reset_link' && typeof b['email'] === 'string') {
      // A reset link is installation-wide; it is recorded in every organization the person belongs to.
      organizationIds = (
        await db.query<{ id: string }>(
          `SELECT DISTINCT o.id FROM users u
             JOIN organizations o ON o.id IN (
               SELECT t.organization_id FROM team_members m JOIN teams t ON t.id = m.team_id WHERE m.user_id = u.id
               UNION SELECT a.organization_id FROM organization_admins a WHERE a.user_id = u.id)
            WHERE u.email = $1`,
          [b['email'].trim().toLowerCase()],
        )
      ).map((r) => r.id);
    }
    // What it acts on: named in the path, or for something new, its name or email.
    let named = typeof b['name'] === 'string' ? b['name'] : typeof b['email'] === 'string' ? b['email'] : '';
    let details = redact(b) as Record<string, unknown>;
    if (found.action === 'page.allow') {
      // The log names the dashboard whose page was allowed, and what it may reach.
      const r = (await c.res.clone().json().catch(() => ({}))) as { dashboard?: string | null; sites?: string[]; files?: number };
      named = r.dashboard ?? '';
      found.target = '';
      details = { sites: r.sites ?? [], files: r.files };
    }
    if (found.action === 'guide.import') {
      // The files are kept with the guide: the log says which guide, and how many files came and stayed out.
      const r = (await c.res.clone().json().catch(() => ({}))) as { name?: string; status?: string; files?: number; characters?: number; skipped?: unknown[] };
      named = r.name ?? '';
      details = { status: r.status, replace: b['replace'] === true, files: r.files, characters: r.characters, skipped: r.skipped?.length ?? 0 };
    }
    for (const organizationId of organizationIds) {
      await audit(db, {
        organizationId,
        teamId,
        actorId: s.userId,
        action: found.action,
        target: found.target || named || found.team || found.org || '',
        details,
      });
    }
  });

  /** Runs a handler with a session, mapping errors to answers. */
  const guarded = (handler: (c: Ctx, s: NonNullable<ReturnType<typeof session>>) => Promise<Response>) => async (c: Ctx) => {
    const s = session(c);
    if (!s) return c.json({ error: 'Not signed in.' }, 401);
    try {
      return await handler(c, s);
    } catch (err) {
      return fail(c, err);
    }
  };

  const managedTeam = async (c: Ctx, userId: string): Promise<TeamRef> => {
    const ref = `${c.req.param('org')}/${c.req.param('team')}`;
    let team: TeamRef;
    try {
      team = await findTeam(db, ref);
    } catch {
      throw new UserError(NOT_FOUND, 'not_found', 'admin.not_found');
    }
    if (!(await canManageTeam(db, userId, team.id))) throw new UserError(NOT_FOUND, 'not_found', 'admin.not_found');
    return team;
  };

  const managedOrganization = async (c: Ctx, userId: string) => {
    let org: { id: string; slug: string; name: string };
    try {
      org = await findOrganization(db, c.req.param('org') ?? '');
    } catch {
      throw new UserError(NOT_FOUND, 'not_found', 'admin.not_found');
    }
    if (!(await canManageOrganization(db, userId, org.id))) throw new UserError(NOT_FOUND, 'not_found', 'admin.not_found');
    return org;
  };

  const needInstallationAdmin = async (userId: string) => {
    if (!(await isInstallationAdmin(db, userId))) throw new UserError(NOT_FOUND, 'not_found', 'admin.not_found');
  };

  const teamRef = (t: TeamRef) => `${t.organizationSlug}/${t.slug}`;
  const inviteUrl = (token: string) => `${options.publicUrl}/invite/${token}`;

  /** Sends the invitation by email when possible; otherwise the inviter gets the link to pass on. */
  const deliver = async (
    inv: { token: string; email: string; expiresAt: Date },
    invitedBy: string,
    target: { kind: 'team'; team: TeamRef; role: Role } | { kind: 'organization'; organization: string },
  ) => {
    const url = inviteUrl(inv.token);
    const organization =
      target.kind === 'organization'
        ? target.organization
        : ((await db.query<{ name: string }>('SELECT name FROM organizations WHERE id = $1', [target.team.organizationId]))[0]?.name ?? '');
    const mail = invitationMail(
      {
        to: inv.email,
        url,
        invitedBy,
        kind: target.kind,
        organization,
        ...(target.kind === 'team' ? { team: target.team.name, role: target.role } : {}),
        expiresAt: inv.expiresAt,
      },
      { locale: options.locale, timeZone: services.timeZone },
    );
    const sent = await trySend(options.mailer, mail);
    return { email: inv.email, sent, ...(sent ? {} : { url }), expires_at: inv.expiresAt.toISOString() };
  };

  const roleOf = (value: unknown): Role => {
    if (typeof value !== 'string' || !ROLES.includes(value as Role)) throw new UserError(`The role must be one of: ${ROLES.join(', ')}.`, 'invalid', 'role.invalid', { p1: ROLES.join(', ') });
    return value as Role;
  };

  // ------------------------------------------------------------ installation

  /** An entry in every organization's activity: what the installation admin did affects them all. */
  const auditEverywhere = async (actorId: string, action: string, target: string, details: Record<string, unknown>) => {
    for (const o of await db.query<{ id: string }>('SELECT id FROM organizations')) await audit(db, { organizationId: o.id, actorId, action, target, details });
  };

  const pluginSetup = () => {
    if (!services.pluginSetup) throw new UserError('Plugins are not managed from here in this installation.', 'invalid', 'gallery.unmanaged');
    return services.pluginSetup;
  };

  /**
   * The plugins of the installation and of its gallery. What was installed or
   * removed since the server started is told apart: it loads at the next start.
   */
  app.get(
    '/api/admin/plugins',
    guarded(async (c, s) => {
      await needInstallationAdmin(s.userId);
      const setup = pluginSetup();
      const loaded = services.plugins.list();
      const records = installedRecords(setup.installedDir);
      const onDisk = installedOnDisk(setup.installedDir);
      let gallery: Gallery | null = null;
      let galleryError: string | null = null;
      if (setup.gallery) {
        try {
          gallery = await readGallery(setup.gallery);
        } catch (err) {
          galleryError = err instanceof UserError ? err.message : 'The gallery could not be read.';
        }
      }
      const statusOf = (name: string, version: string) => {
        const p = loaded.find((x) => x.name === name);
        if (p && p.source !== 'installed') return 'shipped';
        const have = records.find((r) => r.name === name)?.version ?? (onDisk.includes(name) ? p?.version : undefined);
        return have === undefined ? 'available' : have === version ? 'installed' : 'update';
      };
      return c.json({
        installed: loaded.map((p) => ({
          name: p.name,
          version: p.version,
          title: p.title,
          description: p.description,
          source: p.source ?? 'shipped',
          adds: addsOf(p),
          server: Boolean(p.server),
          server_runs: Boolean(p.server) && serverCodeRuns(p.name),
          // Installed from a gallery and gone from the folder: it goes at the next start.
          removed: p.source === 'installed' && !onDisk.includes(p.name),
          // On disk in another version than the one running: the other loads at the next start.
          next_version: p.source === 'installed' ? (records.find((r) => r.name === p.name && r.version !== p.version)?.version ?? null) : null,
        })),
        // Installed since the server started: they load at the next start.
        pending: onDisk.filter((n) => !loaded.some((p) => p.name === n)).map((n) => ({ name: n, version: records.find((r) => r.name === n)?.version ?? '' })),
        gallery: setup.gallery
          ? {
              url: gallery?.url ?? setup.gallery,
              error: galleryError,
              problems: gallery?.problems ?? [],
              plugins: (gallery?.plugins ?? []).map((p) => ({ ...p, status: statusOf(p.name, p.version) })),
            }
          : null,
        server_plugins: setup.serverPlugins,
      });
    }),
  );

  app.post(
    '/api/admin/plugins/install',
    guarded(async (c, s) => {
      await needInstallationAdmin(s.userId);
      const setup = pluginSetup();
      if (!setup.gallery) throw new UserError('This installation has no gallery (PLUGIN_GALLERY).', 'invalid', 'gallery.off');
      const b = await body(c);
      const name = str(b, 'name') ?? '';
      const done = await installPlugin({
        gallery: await readGallery(setup.gallery),
        name,
        shippedDir: setup.shippedDir,
        installedDir: setup.installedDir,
        upgrade: b['upgrade'] === true,
      });
      await auditEverywhere(s.userId, 'plugin.install', done.name, { version: done.version, ...(done.replaced ? { replaced: done.replaced } : {}), server: done.server });
      return c.json({ ...done, server_runs: done.server && setup.serverPlugins.includes(done.name) });
    }),
  );

  app.delete(
    '/api/admin/plugins/:name',
    guarded(async (c, s) => {
      await needInstallationAdmin(s.userId);
      const setup = pluginSetup();
      const name = c.req.param('name') ?? '';
      removePlugin({ name, installedDir: setup.installedDir });
      await auditEverywhere(s.userId, 'plugin.remove', name, {});
      return c.json({ ok: true });
    }),
  );

  app.get(
    '/api/admin/installation',
    guarded(async (c, s) => {
      await needInstallationAdmin(s.userId);
      const orgs = await db.query<{ slug: string; name: string; teams: number; admins: string[] | null }>(
        `SELECT o.slug, o.name,
                (SELECT count(*)::int FROM teams t WHERE t.organization_id = o.id) AS teams,
                (SELECT array_agg(u.name ORDER BY u.name) FROM organization_admins a JOIN users u ON u.id = a.user_id
                  WHERE a.organization_id = o.id) AS admins
           FROM organizations o ORDER BY o.name`,
      );
      return c.json({
        organizations: orgs.map((o) => ({ id: o.slug, name: o.name, teams: o.teams, admins: o.admins ?? [] })),
        people: await listPeople(db),
        mail: Boolean(options.mailer),
      });
    }),
  );

  app.post(
    '/api/admin/organizations',
    guarded(async (c, s) => {
      await needInstallationAdmin(s.userId);
      const b = await body(c);
      const org = await createOrganization(db, { name: str(b, 'name') ?? '', ...(str(b, 'id') ? { slug: str(b, 'id')! } : {}) });
      return c.json({ id: org.slug, name: org.name });
    }),
  );

  /** A one-time link to set a new password, for installations without email. */
  app.post(
    '/api/admin/people/reset-link',
    guarded(async (c, s) => {
      await needInstallationAdmin(s.userId);
      const email = str(await body(c), 'email') ?? '';
      const reset = await createPasswordReset(db, email);
      if (!reset) throw new UserError(`Nobody has the email ${email}.`, 'not_found', 'person.not_found', { p1: email });
      return c.json({ email: reset.email, url: `${options.publicUrl}/reset/${reset.token}`, expires_at: reset.expiresAt.toISOString() });
    }),
  );

  // ------------------------------------------------------------ organizations

  app.get(
    '/api/admin/orgs/:org',
    guarded(async (c, s) => {
      const org = await managedOrganization(c, s.userId);
      const view = await organizationAdminView(db, org.id);
      return c.json({
        id: org.slug,
        name: org.name,
        ...view,
        invitations: await listInvitations(db, { organizationId: org.id }),
        mail: Boolean(options.mailer),
        share_links: await shareLinksEnabled(db, org.id),
        // How long it keeps assistant conversations, the query log and the activity log.
        retention: await retentionOf(db, org.id),
        // Members who sign in with a password also need a code from an app.
        require_two_factor: (await db.query<{ r: boolean }>('SELECT require_two_factor AS r FROM organizations WHERE id = $1', [org.id]))[0]?.r ?? false,
        active_share_links:
          (
            await db.query<{ n: number }>(
              `SELECT count(*)::int AS n FROM share_links l JOIN teams t ON t.id = l.team_id
                WHERE t.organization_id = $1 AND l.revoked_at IS NULL AND (l.expires_at IS NULL OR l.expires_at > now())`,
              [org.id],
            )
          )[0]?.n ?? 0,
        delivery_domains: await deliveryDomainsOf(org.id),
        design_systems: await listDesignSystems(db, org.id),
        // Themes plugins offer: an admin adds one as a design system of the organization, a copy it can then change.
        plugin_themes: services.plugins.themes().map((t) => ({ plugin: t.plugin, plugin_title: t.pluginTitle, id: t.id, name: t.name, description: t.description ?? '', tokens: t.tokens })),
        sso: await ssoSettings(db, org.id, options.publicUrl),
        sso_redirect_uri: `${options.publicUrl}${SSO_CALLBACK_PATH}`,
        // The directory (SCIM): where it reaches the platform, its token, and the people and groups it keeps.
        scim: { url: `${options.publicUrl.replace(/\/+$/, '')}${SCIM_PATH}`, ...(await scimStatus(db, org.id)) },
        // Addresses outside the teams that deliveries go to now, in the approved domains or not.
        outside_recipients:
          (
            await db.query<{ n: number }>(
              `SELECT count(DISTINCT g.email)::int AS n FROM dashboard_schedule_guests g
                 JOIN dashboard_schedules s ON s.id = g.schedule_id
                 JOIN dashboards d ON d.id = s.dashboard_id
                 JOIN teams t ON t.id = d.team_id
                WHERE t.organization_id = $1`,
              [org.id],
            )
          )[0]?.n ?? 0,
      });
    }),
  );

  const deliveryDomainsOf = async (orgId: string) =>
    (await db.query<{ delivery_domains: string[] }>('SELECT delivery_domains FROM organizations WHERE id = $1', [orgId]))[0]?.delivery_domains ?? [];

  // Email domains scheduled deliveries may go to outside the team. Removing one stops
  // its addresses getting them (they stay listed, and get them again if it comes back).
  app.put(
    '/api/admin/orgs/:org/delivery-domains',
    guarded(async (c, s) => {
      const org = await managedOrganization(c, s.userId);
      const domains = parseDomains((await body(c))['domains']);
      await db.query('UPDATE organizations SET delivery_domains = $2 WHERE id = $1', [org.id, domains]);
      return c.json({ domains });
    }),
  );

  // Single sign-on: the organization's identity provider for its email domains. Saving checks that the provider answers.
  app.put(
    '/api/admin/orgs/:org/sso',
    guarded(async (c, s) => {
      const org = await managedOrganization(c, s.userId);
      return c.json(await saveSso(db, pool.box, { organizationId: org.id, userId: s.userId, input: await body(c), publicUrl: options.publicUrl }));
    }),
  );

  app.delete(
    '/api/admin/orgs/:org/sso',
    guarded(async (c, s) => {
      const org = await managedOrganization(c, s.userId);
      await removeSso(db, org.id);
      return c.json({ ok: true });
    }),
  );

  // The directory's token (SCIM): a new one replaces the one it had, and is shown once.
  app.post(
    '/api/admin/orgs/:org/scim-token',
    guarded(async (c, s) => {
      const org = await managedOrganization(c, s.userId);
      return c.json(await createScimToken(db, org.id, s.userId));
    }),
  );

  // Without a token the directory reaches nothing; the people it created stay as they are.
  app.delete(
    '/api/admin/orgs/:org/scim-token',
    guarded(async (c, s) => {
      const org = await managedOrganization(c, s.userId);
      await removeScimToken(db, org.id);
      return c.json({ ok: true });
    }),
  );

  // Design systems: the organization's colors, type and styles. Its admins define them; each team picks its default.
  app.post(
    '/api/admin/orgs/:org/design-systems',
    guarded(async (c, s) => {
      const org = await managedOrganization(c, s.userId);
      const b = await body(c);
      return c.json(await saveDesignSystem(db, { organizationId: org.id, userId: s.userId, name: b['name'], tokens: b['tokens'] }));
    }),
  );

  // A design system from a picture of a report or page: the assistant reads its style, an admin reviews it (nothing is saved).
  app.post(
    '/api/admin/orgs/:org/design-systems/from-image',
    guarded(async (c, s) => {
      const org = await managedOrganization(c, s.userId);
      const image = new Uint8Array(await c.req.arrayBuffer());
      return c.json(
        await designFromImage(services, { organizationId: org.id, userId: s.userId, image, language: c.req.query('language') ?? options.locale }, options.model),
      );
    }),
  );

  app.put(
    '/api/admin/orgs/:org/design-systems/:id',
    guarded(async (c, s) => {
      const org = await managedOrganization(c, s.userId);
      const b = await body(c);
      return c.json(await saveDesignSystem(db, { organizationId: org.id, userId: s.userId, id: c.req.param('id') ?? '', name: b['name'], tokens: b['tokens'] }));
    }),
  );

  app.delete(
    '/api/admin/orgs/:org/design-systems/:id',
    guarded(async (c, s) => {
      const org = await managedOrganization(c, s.userId);
      await deleteDesignSystem(db, org.id, c.req.param('id') ?? '');
      return c.json({ ok: true });
    }),
  );

  // Share links: an organization admin turns them off for every team; the links stop working while they are off.
  app.put(
    '/api/admin/orgs/:org/share-links',
    guarded(async (c, s) => {
      const org = await managedOrganization(c, s.userId);
      const enabled = (await body(c))['enabled'] === true;
      await db.query('UPDATE organizations SET share_links = $2 WHERE id = $1', [org.id, enabled]);
      return c.json({ enabled });
    }),
  );

  // Two-step sign-in: an organization admin requires it of the members who sign in with a password.
  app.put(
    '/api/admin/orgs/:org/two-factor',
    guarded(async (c, s) => {
      const org = await managedOrganization(c, s.userId);
      const required = (await body(c))['required'] === true;
      await db.query('UPDATE organizations SET require_two_factor = $2 WHERE id = $1', [org.id, required]);
      return c.json({ required });
    }),
  );

  // How long the organization keeps what its people asked and did.
  app.put(
    '/api/admin/orgs/:org/retention',
    guarded(async (c, s) => {
      const org = await managedOrganization(c, s.userId);
      return c.json(await setRetention(db, org.id, await body(c)));
    }),
  );

  // Someone who lost their phone and their recovery codes: an organization admin takes two-step sign-in off them.
  app.delete(
    '/api/admin/teams/:org/:team/members/:email/two-factor',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      if (!(await canManageOrganization(db, s.userId, team.organizationId))) {
        throw new UserError('Only an admin of the organization takes two-step sign-in off someone.', 'forbidden', 'two_factor.admin_only');
      }
      const email = (c.req.param('email') ?? '').trim().toLowerCase();
      const [member] = await db.query<{ id: string }>(
        'SELECT u.id FROM team_members m JOIN users u ON u.id = m.user_id WHERE m.team_id = $1 AND lower(u.email) = $2',
        [team.id, email],
      );
      if (!member) throw new UserError(`${email} is not a member of this team.`, 'not_found', 'member.not_in_team', { p1: email });
      await clearTwoFactor(db, member.id);
      return c.json({ ok: true });
    }),
  );

  app.post(
    '/api/admin/orgs/:org/teams',
    guarded(async (c, s) => {
      const org = await managedOrganization(c, s.userId);
      const b = await body(c);
      const team = await createTeam(db, { organization: org.slug, name: str(b, 'name') ?? '', ...(str(b, 'id') ? { slug: str(b, 'id')! } : {}) });
      return c.json({ id: team.slug, name: team.name, ref: team.ref });
    }),
  );

  app.patch(
    '/api/admin/orgs/:org/teams/:team',
    guarded(async (c, s) => {
      const org = await managedOrganization(c, s.userId);
      const b = await body(c);
      const team = await renameTeam(db, {
        team: `${org.slug}/${c.req.param('team')}`,
        ...(str(b, 'id') !== undefined ? { slug: str(b, 'id')! } : {}),
        ...(str(b, 'name') !== undefined ? { name: str(b, 'name')! } : {}),
      });
      return c.json({ id: team.slug, name: team.name, ref: team.ref });
    }),
  );

  app.post(
    '/api/admin/orgs/:org/invitations',
    guarded(async (c, s) => {
      const org = await managedOrganization(c, s.userId);
      const inv = await createInvitation(db, {
        email: str(await body(c), 'email') ?? '',
        invitedBy: s.userId,
        target: { kind: 'organization', organizationId: org.id },
      });
      return c.json(await deliver(inv, s.name, { kind: 'organization', organization: org.name }));
    }),
  );

  app.post(
    '/api/admin/orgs/:org/invitations/:id/renew',
    guarded(async (c, s) => {
      const org = await managedOrganization(c, s.userId);
      const inv = await renewInvitation(db, c.req.param('id') ?? '', { organizationId: org.id }, s.userId);
      return c.json(await deliver(inv, s.name, { kind: 'organization', organization: org.name }));
    }),
  );

  app.delete(
    '/api/admin/orgs/:org/invitations/:id',
    guarded(async (c, s) => {
      const org = await managedOrganization(c, s.userId);
      await revokeInvitation(db, c.req.param('id') ?? '', { organizationId: org.id });
      return c.json({ ok: true });
    }),
  );

  // ------------------------------------------------------------ assistant

  /** The organization's assistant settings (never the key) and what each team spent this month. */
  app.get(
    '/api/admin/orgs/:org/ai',
    guarded(async (c, s) => {
      const org = await managedOrganization(c, s.userId);
      return c.json({
        ...(await readAiSettings(db, org.id)),
        teams: await organizationUsage(db, { organizationId: org.id, timeZone: services.timeZone }),
      });
    }),
  );

  /** A new key is checked with the API before it is stored, sealed. */
  app.put(
    '/api/admin/orgs/:org/ai',
    guarded(async (c, s) => {
      const org = await managedOrganization(c, s.userId);
      const b = await body(c);
      const apiKey = str(b, 'api_key');
      const model = str(b, 'model');
      const current = await readAiSettings(db, org.id);
      const provider = b['provider'] === undefined ? current.provider : b['provider'];
      const baseUrlIn = str(b, 'base_url');
      if (provider === 'openai') {
        // Another provider's API is checked whenever its address or key changes; a local server may take no key.
        const baseUrl = baseUrlIn !== undefined ? checkBaseUrl(baseUrlIn) : current.provider === 'openai' ? current.base_url : null;
        if (baseUrl && (apiKey?.trim() || baseUrlIn !== undefined || current.provider !== 'openai')) {
          const key = apiKey?.trim() ? checkKeyShape(apiKey, 'openai') : current.provider === 'openai' ? (await aiCredentials(db, pool.box, org.id))?.apiKey ?? '' : '';
          const check = await (options.checkOpenAiKey ?? checkOpenAiKey)({ baseUrl, apiKey: key });
          if (!check.ok) throw new UserError(check.message, 'invalid', `ai.key_${check.reason}`);
        }
      } else if (apiKey?.trim()) {
        const key = checkKeyShape(apiKey);
        const check = await (options.checkAiKey ?? checkApiKey)(key, model ?? current.model);
        if (!check.ok) throw new UserError(check.message, 'invalid', `ai.key_${check.reason}`);
      }
      return c.json(
        await saveAiSettings(db, pool.box, {
          organizationId: org.id,
          userId: s.userId,
          apiKey,
          model,
          provider,
          ...(baseUrlIn !== undefined ? { baseUrl: baseUrlIn } : {}),
          ...(b['price_input'] !== undefined ? { priceInput: b['price_input'] } : {}),
          ...(b['price_output'] !== undefined ? { priceOutput: b['price_output'] } : {}),
          ...(b['team_monthly_limit_usd'] !== undefined ? { teamMonthlyLimitUsd: b['team_monthly_limit_usd'] } : {}),
        }),
      );
    }),
  );

  app.delete(
    '/api/admin/orgs/:org/ai',
    guarded(async (c, s) => {
      const org = await managedOrganization(c, s.userId);
      await removeAiKey(db, org.id);
      return c.json({ ok: true });
    }),
  );

  /** A team's own monthly limit (null: the organization's). Set by whoever pays: organization admins. */
  app.put(
    '/api/admin/orgs/:org/teams/:team/ai',
    guarded(async (c, s) => {
      const org = await managedOrganization(c, s.userId);
      let team: TeamRef;
      try {
        team = await findTeam(db, `${org.slug}/${c.req.param('team')}`);
      } catch {
        throw new UserError(NOT_FOUND, 'not_found', 'admin.not_found');
      }
      await setTeamAiLimit(db, team.id, (await body(c))['limit_usd'] ?? null);
      return c.json({ ok: true });
    }),
  );

  app.delete(
    '/api/admin/orgs/:org/admins/:email',
    guarded(async (c, s) => {
      const org = await managedOrganization(c, s.userId);
      await removeOrganizationAdmin(db, { organization: org.slug, email: c.req.param('email') ?? '' });
      return c.json({ ok: true });
    }),
  );

  // ------------------------------------------------------------------- teams

  app.get(
    '/api/admin/teams/:org/:team',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      const org = await db.query<{ name: string }>('SELECT name FROM organizations WHERE id = $1', [team.organizationId]);
      return c.json({
        id: teamRef(team),
        name: team.name,
        organization: { id: team.organizationSlug, name: org[0]?.name ?? team.organizationSlug },
        can_manage_organization: await canManageOrganization(db, s.userId, team.organizationId),
        ...(await teamAdminView(db, services.plugins, team.id)),
        ai: await teamUsage(db, { teamId: team.id, timeZone: services.timeZone }),
        guides: await listGuidesForAdmin(db, team.id),
        datasets: await teamDatasets(db, team.id),
        invitations: await listInvitations(db, { teamId: team.id }),
        mail: Boolean(options.mailer),
        region: (
          await db.query<{ currency: string | null; time_zone: string | null; locale: string | null }>(
            'SELECT currency, time_zone, locale FROM teams WHERE id = $1',
            [team.id],
          )
        )[0] ?? { currency: null, time_zone: null, locale: null },
        region_defaults: { currency: services.currency ?? DEFAULT_CURRENCY, time_zone: services.timeZone, locale: options.locale },
        // The organization's design systems, and the one the team's dashboards use unless they pick another.
        design: await teamDesignChoices(db, team.id),
        // The team's own components and their review.
        own_components: await new TeamComponents(db, team.id).list(),
        // Tools of the team's applications waiting for a lead: new or changed.
        apps_waiting: await toolsWaiting(db, team.id),
        // Pages made outside the platform waiting for a lead to allow them.
        pages_waiting: (await pendingPages(db, team.id)).length,
      });
    }),
  );

  // Pages made outside the platform waiting for a lead: their files to look at, and allowing them.
  app.get(
    '/api/admin/teams/:org/:team/pages',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      const pages = await pendingPages(db, team.id);
      // Each with an address to open it and its files (closed: no other site, no data).
      return c.json({ pages: pages.map((p) => ({ ...p, folder: pageAddress(pageToken(pool.box, { bundle: p.bundle }), '') })) });
    }),
  );

  app.post(
    '/api/admin/teams/:org/:team/pages/:bundle/allow',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      const bundle = c.req.param('bundle') ?? '';
      const waiting = (await pendingPages(db, team.id)).find((p) => p.bundle === bundle);
      // Whoever manages the team allows it as its lead.
      const info = await approveBundle(db, { teamId: team.id, userId: s.userId, role: 'lead' }, bundle);
      return c.json({ allowed: true, sites: info.sites, dashboard: waiting?.dashboard ?? null, files: info.files });
    }),
  );

  // The team's own components: the assistant proposes them; a lead reviews each version.
  app.get(
    '/api/admin/teams/:org/:team/components',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      return c.json({ components: await new TeamComponents(db, team.id).list() });
    }),
  );

  app.get(
    '/api/admin/teams/:org/:team/components/:tag',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      return c.json(await new TeamComponents(db, team.id).detail(c.req.param('tag') ?? ''));
    }),
  );

  app.post(
    '/api/admin/teams/:org/:team/components/:tag/:version/review',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      const b = await body(c);
      const decision = b['decision'] === 'approve' ? 'approve' : b['decision'] === 'reject' ? 'reject' : null;
      if (!decision) throw new UserError('Say whether you approve or reject it.', 'invalid', 'component.decision');
      // Whoever manages the team reviews as its lead.
      return c.json(
        await new TeamComponents(db, team.id).review({ userId: s.userId, role: 'lead' }, c.req.param('tag') ?? '', Number(c.req.param('version')), decision, str(b, 'note')),
      );
    }),
  );

  app.delete(
    '/api/admin/teams/:org/:team/components/:tag',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      await new TeamComponents(db, team.id).remove({ role: 'lead' }, c.req.param('tag') ?? '');
      return c.json({ ok: true });
    }),
  );

  // The design system the team's dashboards are drawn with, unless one picks another; null: the platform's look.
  app.put(
    '/api/admin/teams/:org/:team/design-system',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      const value = (await body(c))['design'];
      if (value !== null && typeof value !== 'string') throw new UserError('Send the id of a design system, or null for none.', 'invalid', 'design.invalid');
      return c.json({ design: await setTeamDesignSystem(db, team, value) });
    }),
  );

  // Where the team works: the currency of its money, its "today" and how its numbers and dates read.
  // Each field left empty takes the installation's.
  app.put(
    '/api/admin/teams/:org/:team/region',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      const b = await body(c);
      const text = (key: string) => (typeof b[key] === 'string' && (b[key] as string).trim() ? (b[key] as string).trim() : null);
      const currency = text('currency')?.toUpperCase() ?? null;
      const timeZone = text('time_zone');
      const rawLocale = text('locale');
      const locale = rawLocale === null ? null : canonicalLocale(rawLocale);
      if (currency !== null && !isCurrency(currency)) {
        throw new UserError('Use an ISO 4217 currency code, such as EUR, USD, COP or MXN.', 'invalid', 'team.currency_invalid');
      }
      if (timeZone !== null && !isTimeZone(timeZone)) {
        throw new UserError('Use a time zone such as America/Bogota or Europe/Madrid.', 'invalid', 'team.time_zone_invalid');
      }
      if (rawLocale !== null && !locale) {
        throw new UserError('Use a language and country code such as es-CO, es-ES or en-US.', 'invalid', 'team.locale_invalid');
      }
      await db.query('UPDATE teams SET currency = $2, time_zone = $3, locale = $4 WHERE id = $1', [team.id, currency, timeZone, locale]);
      return c.json({ currency, time_zone: timeZone, locale });
    }),
  );

  // The audit log: an organization's for its admins, a team's for its leads.
  const auditQuery = (c: Ctx) => {
    const before = Number(c.req.query('before'));
    return Number.isInteger(before) && before > 0 ? before : undefined;
  };

  app.get(
    '/api/admin/orgs/:org/audit',
    guarded(async (c, s) => {
      const org = await managedOrganization(c, s.userId);
      const teamParam = c.req.query('team');
      const team = teamParam ? await findTeam(db, `${org.slug}/${teamParam}`).catch(() => null) : null;
      if (teamParam && !team) throw new UserError(NOT_FOUND, 'not_found');
      return c.json(await listAudit(db, { organizationId: org.id, teamId: team?.id, before: auditQuery(c) }));
    }),
  );

  app.get(
    '/api/admin/teams/:org/:team/audit',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      return c.json(await listAudit(db, { organizationId: team.organizationId, teamId: team.id, before: auditQuery(c) }));
    }),
  );

  // The team's datasets: leads review them and certify the ones whose rules they checked.
  app.get(
    '/api/admin/teams/:org/:team/datasets/:name',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      return c.json(await teamDataset(db, team.id, c.req.param('name') ?? ''));
    }),
  );

  // How the dataset's runs went: the last day, and the latest runs.
  app.get(
    '/api/admin/teams/:org/:team/datasets/:name/runs',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      return c.json(await datasetRuns(db, team.id, c.req.param('name') ?? ''));
    }),
  );

  app.put(
    '/api/admin/teams/:org/:team/datasets/:name/certified',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      await setCertified(db, team.id, c.req.param('name') ?? '', s.userId);
      return c.json({ ok: true });
    }),
  );

  app.delete(
    '/api/admin/teams/:org/:team/datasets/:name/certified',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      await setCertified(db, team.id, c.req.param('name') ?? '', null);
      return c.json({ ok: true });
    }),
  );

  // How long dashboards are served a dataset's results before its query runs again.
  app.put(
    '/api/admin/teams/:org/:team/datasets/:name/cache',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      const seconds = (await body(c))['seconds'];
      await setDatasetCache(db, team.id, c.req.param('name') ?? '', seconds === undefined ? null : seconds);
      return c.json({ seconds: seconds ?? null });
    }),
  );

  // A dataset no dashboard reads can be deleted or renamed.
  app.delete(
    '/api/admin/teams/:org/:team/datasets/:name',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      await deleteDataset(db, team.id, c.req.param('name') ?? '');
      return c.json({ ok: true });
    }),
  );

  app.patch(
    '/api/admin/teams/:org/:team/datasets/:name',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      const next = str(await body(c), 'name')?.trim() ?? '';
      await renameDataset(db, team.id, c.req.param('name') ?? '', next);
      return c.json({ ok: true, name: next });
    }),
  );

  // Guides for the assistant: the team's leads write them.
  app.get(
    '/api/admin/teams/:org/:team/guides/:name',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      return c.json(await readGuide(db, team.id, c.req.param('name') ?? ''));
    }),
  );

  app.post(
    '/api/admin/teams/:org/:team/guides',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      const b = await body(c);
      const guide = { name: str(b, 'name') ?? '', description: str(b, 'description') ?? '', body: str(b, 'body') ?? '' };
      return c.json(await saveGuide(db, { teamId: team.id, userId: s.userId, guide }));
    }),
  );

  /** Changes the guide named in the path; a different name in the body renames it. */
  app.put(
    '/api/admin/teams/:org/:team/guides/:name',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      const b = await body(c);
      const previous = c.req.param('name') ?? '';
      const guide = { name: str(b, 'name') ?? previous, description: str(b, 'description') ?? '', body: str(b, 'body') ?? '' };
      return c.json(await saveGuide(db, { teamId: team.id, userId: s.userId, guide, previous }));
    }),
  );

  app.delete(
    '/api/admin/teams/:org/:team/guides/:name',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      await deleteGuide(db, team.id, c.req.param('name') ?? '');
      return c.json({ ok: true });
    }),
  );

  /**
   * Imports a skill folder: { files: [{ path, text }], replace }. Its SKILL.md
   * becomes the guide and the other text files come with it; replace swaps a
   * guide of the same name for the folder. Its body limit is larger (app.ts).
   */
  app.post(
    '/api/admin/teams/:org/:team/guides/import',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      const b = await body(c);
      const files = (Array.isArray(b['files']) ? (b['files'] as unknown[]) : []).filter(
        (f): f is { path: string; text: string } =>
          typeof f === 'object' && f !== null && typeof (f as { path?: unknown }).path === 'string' && typeof (f as { text?: unknown }).text === 'string',
      );
      return c.json(await importGuide(db, { teamId: team.id, userId: s.userId, files, replace: b['replace'] === true }));
    }),
  );

  // A guide's files: listed, read one (to view or download it) and delete one.
  app.get(
    '/api/admin/teams/:org/:team/guides/:name/files',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      const name = c.req.param('name') ?? '';
      return c.json({ files: await listGuideFiles(db, team.id, name), removed: await removedGuideFiles(db, team.id, name) });
    }),
  );

  /** Lets the files removed from a guide come back with its next import. */
  app.delete(
    '/api/admin/teams/:org/:team/guides/:name/removed',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      return c.json(await allowRemovedFiles(db, { teamId: team.id, name: c.req.param('name') ?? '' }));
    }),
  );

  /** The guide as the skill folder it can be imported from, zipped. */
  app.get(
    '/api/admin/teams/:org/:team/guides/:name/zip',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      const name = c.req.param('name') ?? '';
      const zip = await guideZip(db, team.id, name);
      return c.body(new Uint8Array(zip), 200, {
        'content-type': 'application/zip',
        'content-disposition': `attachment; filename="${name}.zip"`,
        'cache-control': 'no-store',
      });
    }),
  );

  app.get(
    '/api/admin/teams/:org/:team/guides/:name/files/:path{.+}',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      return c.json(await readGuideFile(db, team.id, c.req.param('name') ?? '', c.req.param('path') ?? ''));
    }),
  );

  /**
   * Searches one guide's instructions and files, as search_guides does for
   * the assistant but with more matches, and the words it looked for, so the
   * page can mark them in each line.
   */
  app.get(
    '/api/admin/teams/:org/:team/guides/:name/search',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      const query = c.req.query('q') ?? '';
      const found = await searchGuides(db, team.id, { query, guide: c.req.param('name') ?? '', limit: GUIDE_ADMIN_MATCHES }, GUIDE_ADMIN_MATCHES);
      return c.json({ query, total: found.total, matches: found.matches, words: searchWords(query) });
    }),
  );

  app.delete(
    '/api/admin/teams/:org/:team/guides/:name/files/:path{.+}',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      await deleteGuideFile(db, { teamId: team.id, userId: s.userId, name: c.req.param('name') ?? '', path: c.req.param('path') ?? '' });
      return c.json({ ok: true });
    }),
  );

  app.post(
    '/api/admin/teams/:org/:team/invitations',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      const b = await body(c);
      const role = roleOf(b['role']);
      const inv = await createInvitation(db, { email: str(b, 'email') ?? '', invitedBy: s.userId, target: { kind: 'team', teamId: team.id, role } });
      return c.json(await deliver(inv, s.name, { kind: 'team', team, role }));
    }),
  );

  app.post(
    '/api/admin/teams/:org/:team/invitations/:id/renew',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      const inv = await renewInvitation(db, c.req.param('id') ?? '', { teamId: team.id }, s.userId);
      const role = ((await db.query<{ role: Role }>('SELECT role FROM invitations WHERE id = $1', [inv.id]))[0]?.role ?? 'viewer') as Role;
      return c.json(await deliver(inv, s.name, { kind: 'team', team, role }));
    }),
  );

  app.delete(
    '/api/admin/teams/:org/:team/invitations/:id',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      await revokeInvitation(db, c.req.param('id') ?? '', { teamId: team.id });
      return c.json({ ok: true });
    }),
  );

  app.patch(
    '/api/admin/teams/:org/:team/members/:email',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      const email = c.req.param('email') ?? '';
      const member = await db.query('SELECT 1 FROM team_members m JOIN users u ON u.id = m.user_id WHERE m.team_id = $1 AND u.email = $2', [
        team.id,
        email.toLowerCase(),
      ]);
      // Changing a role never adds anyone: people join by invitation.
      if (!member.length) throw new UserError(`${email} is not a member of this team.`, 'not_found', 'member.not_in_team', { p1: email });
      await setMember(db, { team: teamRef(team), email, role: roleOf((await body(c))['role']) });
      return c.json({ ok: true });
    }),
  );

  app.delete(
    '/api/admin/teams/:org/:team/members/:email',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      await removeMember(db, { team: teamRef(team), email: c.req.param('email') ?? '' });
      return c.json({ ok: true });
    }),
  );

  app.post(
    '/api/admin/teams/:org/:team/areas',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      const b = await body(c);
      const area = await createArea(db, { team: teamRef(team), name: str(b, 'name') ?? '', ...(str(b, 'id') ? { slug: str(b, 'id')! } : {}) });
      return c.json({ id: area.slug, name: area.name });
    }),
  );

  app.patch(
    '/api/admin/teams/:org/:team/areas/:area',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      await renameArea(db, { team: teamRef(team), area: c.req.param('area') ?? '', name: str(await body(c), 'name') ?? '' });
      return c.json({ ok: true });
    }),
  );

  app.delete(
    '/api/admin/teams/:org/:team/areas/:area',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      await deleteArea(db, { team: teamRef(team), area: c.req.param('area') ?? '' });
      return c.json({ ok: true });
    }),
  );

  app.put(
    '/api/admin/teams/:org/:team/areas/:area/members/:email',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      await addAreaMember(db, { team: teamRef(team), area: c.req.param('area') ?? '', email: c.req.param('email') ?? '' });
      return c.json({ ok: true });
    }),
  );

  app.delete(
    '/api/admin/teams/:org/:team/areas/:area/members/:email',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      await removeAreaMember(db, { team: teamRef(team), area: c.req.param('area') ?? '', email: c.req.param('email') ?? '' });
      return c.json({ ok: true });
    }),
  );

  // ------------------------------------------------------------- connections

  /** Lists the databases a credential reaches, directly or through an agent, without saving anything. */
  const reachable = async (settings: { url: string; username: string }, password: string, agentId?: string | null): Promise<string[]> => {
    const probe = pool.probe(
      connectionKind(settings.url),
      { url: settings.url, username: settings.username, timeoutMs: 20_000, maxRows: CONNECTION_DEFAULTS.maxRows, maxConcurrent: 1 },
      password,
      agentId,
    );
    try {
      return await probe.listDatabases();
    } catch (err) {
      // The agent's own words: it is not connected, or does not reach that address.
      if (err instanceof UserError && /^(agent\.|connection\.agent_)/.test(err.code ?? '')) throw err;
      // What the other end answered stays in the server's log: it may be an internal
      // service's page, and the address is whatever the lead typed.
      console.error('[connection check]', settings.url, err instanceof Error ? err.message : String(err));
      // A plugin's connector says what is wrong in its own words (its code is the server's own, allowed by whoever runs it).
      const added = pluginKind(connectionKind(settings.url));
      if (added && err instanceof UserError) {
        throw new UserError(`Could not connect to ${settings.url}: ${err.message.slice(0, 300)}`, 'invalid', 'connection.plugin_failed', {
          p1: settings.url,
          p2: err.message.slice(0, 300),
        });
      }
      const reason = connectionProblem(err);
      throw new UserError(`Could not connect to ${settings.url} as ${settings.username}: ${reason.text}`, 'invalid', reason.code, {
        p1: settings.url,
        p2: settings.username,
      });
    } finally {
      await probe.close().catch(() => undefined);
    }
  };

  /** The connection of imported files has no address or credential: its tables change by importing files. */
  const filesConnection = () =>
    new UserError('This connection holds the files the team imported. Import, replace or delete files instead.', 'invalid', 'connection.files');

  const checkChosen = (found: string[], chosen: string[]) => {
    const missing = chosen.filter((d) => !found.includes(d));
    if (missing.length) throw new UserError(`The credential does not reach: ${missing.join(', ')}.`, 'invalid', 'connection.missing_dbs', { p1: missing.join(', ') });
    return found.filter((d) => !chosen.includes(d));
  };

  /**
   * The team's agent a request names in `agent` (null: none, the platform
   * reaches the database itself), or what the stored connection has when it
   * names none. Agents reach the platform's own kinds of database.
   */
  const agentFor = async (team: TeamRef, b: Record<string, unknown>, url: string | undefined, stored?: { agent_id?: string | null } | null): Promise<string | null> => {
    if (!('agent' in b)) return stored?.agent_id ?? null;
    const name = typeof b['agent'] === 'string' ? b['agent'].trim() : '';
    if (!name) return null;
    const agent = await findAgent(db, team.id, name);
    if (url && !(AGENT_KINDS as readonly string[]).includes(connectionKind(url))) {
      throw new UserError('An agent reaches ClickHouse, PostgreSQL and MySQL databases only.', 'invalid', 'connection.agent_kind');
    }
    return agent.id;
  };

  /**
   * Credential to check: the one typed now, or the stored one of an existing
   * connection. A stored password is only sent to the address, user and
   * agent it was saved for; a new address, user or agent needs the password
   * typed again, so a saved password can never be sent to a server someone
   * else chooses (the same address in another network is another server).
   */
  const credential = async (team: TeamRef, b: Record<string, unknown>) => {
    const name = str(b, 'name');
    const stored = name ? await getConnection(db, teamRef(team), name).catch(() => null) : null;
    const url = str(b, 'url') !== undefined ? connectionUrl(str(b, 'url')!) : stored?.settings.url;
    const username = str(b, 'username')?.trim() || stored?.settings.username;
    const typed = str(b, 'password');
    const agentId = await agentFor(team, b, url, stored);
    const sameTarget = Boolean(stored && url === stored.settings.url && username === stored.settings.username && agentId === (stored.agent_id ?? null));
    if (typed === undefined && stored && !sameTarget) {
      throw new UserError(
        'Type the password again: a saved password is only used with the address and user it was saved for.',
        'invalid',
        'connection.password_again',
      );
    }
    // A kind without credentials (a plugin's file database) has neither user nor password.
    if (url && !usesCredentials(connectionKind(url))) return { url, username: '', password: '', agentId };
    const password = typed ?? (stored && sameTarget ? pool.box.open(stored.secret) : undefined);
    if (!url || !username || password === undefined) throw new UserError('Give the address, the database user and the password.', 'invalid', 'connection.credential_required');
    return { url, username, password, agentId };
  };

  app.post(
    '/api/admin/teams/:org/:team/connections/check',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      const cred = await credential(team, await body(c));
      return c.json({ databases: await reachable(cred, cred.password, cred.agentId) });
    }),
  );

  app.post(
    '/api/admin/teams/:org/:team/connections',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      const b = await body(c);
      const url = connectionUrl(str(b, 'url') ?? '');
      const credentials = usesCredentials(connectionKind(url));
      const username = credentials ? (str(b, 'username') ?? '').trim() : '';
      const password = credentials ? (str(b, 'password') ?? '') : '';
      const databases = list(b['databases']) ?? [];
      if (!databases.length) throw new UserError('Choose at least one database for the team.', 'invalid', 'connection.no_databases');
      const agentId = await agentFor(team, b, url);
      const extra = checkChosen(await reachable({ url, username }, password, agentId), databases);
      const timeout = int(b['timeout_s'], 'The time limit', 1, 600);
      const maxRows = int(b['max_rows'], 'The row limit', 1, 1_000_000);
      await createConnection(db, pool.box, {
        team: teamRef(team),
        name: str(b, 'name') ?? '',
        kind: connectionKind(url),
        url,
        username,
        password,
        databases,
        agentId,
        ...(timeout ? { timeoutMs: timeout * 1000 } : {}),
        ...(maxRows ? { maxRows } : {}),
      });
      return c.json({ ok: true, extra });
    }),
  );

  app.patch(
    '/api/admin/teams/:org/:team/connections/:name',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      const name = c.req.param('name') ?? '';
      const b = await body(c);
      const conn = await getConnection(db, teamRef(team), name);
      if (conn.kind === 'files') throw filesConnection();
      const databases = list(b['databases']);
      if (databases && !databases.length) throw new UserError('Choose at least one database for the team.', 'invalid', 'connection.no_databases');
      const cred = await credential(team, { ...b, name });
      const extra = checkChosen(await reachable(cred, cred.password, cred.agentId), databases ?? conn.databases);
      const timeout = int(b['timeout_s'], 'The time limit', 1, 600);
      const maxRows = int(b['max_rows'], 'The row limit', 1, 1_000_000);
      await updateConnection(db, pool.box, {
        team: teamRef(team),
        name,
        ...(str(b, 'url') !== undefined ? { url: cred.url } : {}),
        ...(str(b, 'username') !== undefined ? { username: cred.username } : {}),
        ...(str(b, 'password') !== undefined ? { password: cred.password } : {}),
        ...(databases ? { databases } : {}),
        ...('agent' in b ? { agentId: cred.agentId } : {}),
        ...(timeout ? { timeoutMs: timeout * 1000 } : {}),
        ...(maxRows ? { maxRows } : {}),
      });
      return c.json({ ok: true, extra });
    }),
  );

  app.post(
    '/api/admin/teams/:org/:team/connections/:name/test',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      const conn = await getConnection(db, teamRef(team), c.req.param('name') ?? '');
      if (conn.kind === 'files') return c.json({ ok: true, missing: [], extra: [] });
      const found = await reachable(conn.settings, pool.box.open(conn.secret), conn.agent_id);
      return c.json({
        ok: true,
        missing: conn.databases.filter((d) => !found.includes(d)),
        extra: found.filter((d) => !conn.databases.includes(d)),
      });
    }),
  );

  app.delete(
    '/api/admin/teams/:org/:team/connections/:name',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      await deleteConnection(db, { team: teamRef(team), name: c.req.param('name') ?? '' });
      return c.json({ ok: true });
    }),
  );

  // Database agents: programs the team runs in a network the platform cannot reach. The token is shown once.
  app.post(
    '/api/admin/teams/:org/:team/agents',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      return c.json(await createAgent(db, { teamId: team.id, name: str(await body(c), 'name') ?? '', by: s.userId }));
    }),
  );

  app.post(
    '/api/admin/teams/:org/:team/agents/:name/token',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      const agent = await findAgent(db, team.id, c.req.param('name') ?? '');
      const rotated = await rotateAgentToken(db, team.id, agent.name);
      // A request the old token keeps open ends now, with nothing.
      pool.relay.release(agent.id);
      return c.json(rotated);
    }),
  );

  app.delete(
    '/api/admin/teams/:org/:team/agents/:name',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      const agent = await findAgent(db, team.id, c.req.param('name') ?? '');
      await deleteAgent(db, team.id, agent.name);
      pool.relay.release(agent.id);
      return c.json({ ok: true });
    }),
  );

  // How an area's members query a connection: a database user of its own, whose privileges and
  // row policies the database enforces, or no access. The user is tried before it is saved.
  app.put(
    '/api/admin/teams/:org/:team/connections/:name/access/:area',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      const conn = await getConnection(db, teamRef(team), c.req.param('name') ?? '');
      const b = await body(c);
      const access = b['access'];
      if (access !== 'own' && access !== 'none') throw new UserError('access must be "own" or "none".', 'invalid', 'connection.bad_access');
      let missing: string[] = [];
      if (access === 'own') {
        if (conn.kind === 'files') {
          throw new UserError('Imported files have no database users: an area either reads them all or has no access.', 'invalid', 'connection.files_access');
        }
        const username = str(b, 'username')?.trim() ?? '';
        const password = str(b, 'password') ?? '';
        if (!username || !password) throw new UserError('Give the database user of the area, and its password.', 'invalid', 'connection.access_credential');
        const found = await reachable({ url: conn.settings.url, username }, password, conn.agent_id);
        // Databases of the team this user does not reach: the area's queries on them will fail, as its rules may want.
        missing = conn.databases.filter((d) => !found.includes(d));
        await setAreaAccess(db, pool.box, { teamId: team.id, conn, area: c.req.param('area') ?? '', access, username, password, by: s.userId });
      } else {
        await setAreaAccess(db, pool.box, { teamId: team.id, conn, area: c.req.param('area') ?? '', access, by: s.userId });
      }
      return c.json({ access, missing });
    }),
  );

  app.delete(
    '/api/admin/teams/:org/:team/connections/:name/access/:area',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      const conn = await getConnection(db, teamRef(team), c.req.param('name') ?? '');
      await clearAreaAccess(db, { teamId: team.id, conn, area: c.req.param('area') ?? '' });
      return c.json({ ok: true });
    }),
  );

  // ------------------------------------------------------------ applications

  // The team's other applications, through their MCP servers: the assistant reads the tools a lead enables.
  const seconds = (v: unknown) => int(v, 'The time limit', 1, 120);
  app.get(
    '/api/admin/teams/:org/:team/apps',
    guarded(async (c, s) => c.json(await listApps(db, (await managedTeam(c, s.userId)).id))),
  );

  app.post(
    '/api/admin/teams/:org/:team/apps',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      const b = await body(c);
      const made = await createApp(db, pool.box, {
        teamId: team.id,
        by: s.userId,
        name: str(b, 'name') ?? '',
        description: str(b, 'description'),
        url: str(b, 'url') ?? '',
        header_name: str(b, 'header_name'),
        secret: str(b, 'secret'),
        timeout_s: seconds(b['timeout_s']),
        sign_in: str(b, 'sign_in'),
      });
      return c.json({ ok: true, ...made });
    }),
  );

  app.patch(
    '/api/admin/teams/:org/:team/apps/:name',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      const b = await body(c);
      const changes = await updateApp(db, pool.box, {
        teamId: team.id,
        name: c.req.param('name') ?? '',
        description: str(b, 'description'),
        url: str(b, 'url'),
        header_name: b['header_name'] === null ? null : str(b, 'header_name'),
        secret: str(b, 'secret'),
        timeout_s: seconds(b['timeout_s']),
        sign_in: str(b, 'sign_in'),
      });
      return c.json({ ok: true, ...changes });
    }),
  );

  app.delete(
    '/api/admin/teams/:org/:team/apps/:name',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      await deleteApp(db, team.id, c.req.param('name') ?? '');
      return c.json({ ok: true });
    }),
  );

  app.post(
    '/api/admin/teams/:org/:team/apps/:name/refresh',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      // Without a key of the team's, the lead's own account reads them.
      const asLead = (row: Parameters<typeof endpointFor>[1]) => endpointFor({ db, box: pool.box, publicUrl: options.publicUrl }, row, s.userId);
      return c.json({ ok: true, ...(await refreshApp(db, pool.box, team.id, c.req.param('name') ?? '', asLead)) });
    }),
  );

  // The same decision about several tools at once.
  app.put(
    '/api/admin/teams/:org/:team/apps/:name/tools',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      const b = await body(c);
      const result = await classifyTools(db, {
        teamId: team.id,
        app: c.req.param('name') ?? '',
        tools: list(b['tools']) ?? [],
        class: str(b, 'class') ?? '',
        by: s.userId,
      });
      return c.json({ ok: true, ...result });
    }),
  );

  app.put(
    '/api/admin/teams/:org/:team/apps/:name/tools/:tool',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      const b = await body(c);
      const result = await classifyTool(db, {
        teamId: team.id,
        app: c.req.param('name') ?? '',
        tool: c.req.param('tool') ?? '',
        class: str(b, 'class') ?? '',
        by: s.userId,
        max_per_turn: int(b['max_per_turn'], 'Calls per question', 1, 50),
        max_per_day: int(b['max_per_day'], 'Calls per day', 1, 100_000),
      });
      return c.json({ ok: true, ...result });
    }),
  );

  // ---------------------------------------------------------------- extracts

  // A dataset saved on a schedule into a table of imported files: a history, or a copy of a slow source.
  const filesOf = () => {
    if (!services.files) throw new UserError('This installation has no imported files.', 'invalid', 'import.unavailable');
    return services.files;
  };
  app.get(
    '/api/admin/teams/:org/:team/extracts',
    guarded(async (c, s) => c.json({ extracts: await listExtracts(db, (await managedTeam(c, s.userId)).id) })),
  );

  app.post(
    '/api/admin/teams/:org/:team/extracts',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      filesOf();
      const who = await principalFor(db, s.userId, team.id);
      if (!who) throw new UserError('Join the team to set an extract: it runs as you may read its dataset.', 'invalid', 'extract.not_member');
      const b = await body(c);
      return c.json({ extract: await createExtract(db, who, { dataset: b['dataset'], table: b['table'], mode: b['mode'], every_minutes: b['every_minutes'], keep_days: b['keep_days'] }) });
    }),
  );

  app.patch(
    '/api/admin/teams/:org/:team/extracts/:id',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      const b = await body(c);
      return c.json({ extract: await updateExtract(db, team.id, c.req.param('id') ?? '', { every_minutes: b['every_minutes'], keep_days: b['keep_days'], paused: b['paused'] }) });
    }),
  );

  app.delete(
    '/api/admin/teams/:org/:team/extracts/:id',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      await deleteExtract(db, filesOf(), team.id, c.req.param('id') ?? '', c.req.query('table') === 'drop');
      return c.json({ ok: true });
    }),
  );

  app.post(
    '/api/admin/teams/:org/:team/extracts/:id/run',
    guarded(async (c, s) => {
      const team = await managedTeam(c, s.userId);
      const id = c.req.param('id') ?? '';
      // Run now, and the next run a whole interval from now: the schedule does not run it again at once.
      if (/^[0-9a-f-]{36}$/i.test(id)) {
        await db.query("UPDATE dataset_extracts SET next_run_at = now() + make_interval(mins => every_minutes) WHERE team_id = $1 AND id = $2", [team.id, id]);
      }
      return c.json({ extract: await runExtract({ ...services, files: filesOf() }, id, team.id) });
    }),
  );

  // ----------------------------------------------------------------- plugins

  for (const [method, enabled] of [
    ['put', true],
    ['delete', false],
  ] as const) {
    app[method](
      '/api/admin/teams/:org/:team/plugins/:plugin',
      guarded(async (c, s) => {
        const team = await managedTeam(c, s.userId);
        await setPluginEnabled(db, services.plugins, { team: teamRef(team), plugin: c.req.param('plugin') ?? '', enabled });
        return c.json({ ok: true });
      }),
    );
  }
}
