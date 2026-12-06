import { createInterface } from 'node:readline';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig, loadDotEnv } from './config.js';
import { isUserError, UserError } from './errors.js';
import { openRuntime, type Runtime } from './runtime.js';
import {
  addAreaMember,
  CONNECTION_DEFAULTS,
  connectionKind,
  connectionUrl,
  createArea,
  createConnection,
  createOrganization,
  createTeam,
  renameTeam,
  createToken,
  createUser,
  getConnection,
  overview,
  removeMember,
  revokeToken,
  ROLES,
  setConnectionDatabases,
  setMember,
  setPassword,
  setPluginEnabled,
  type Role,
} from './admin.js';
import { componentGuide } from './plugin-contract.js';
import { usesCredentials } from './connectors/kinds.js';
import { checkPlugin, newPlugin, previewPlugin } from './plugin-kit.js';
import { installedRecords, installPlugin, packPlugin, readGallery, removePlugin } from './plugin-gallery.js';
import { clearTwoFactor } from './two-factor.js';
import { parseAllow, runAgent } from './agents/run.js';

/** A throwaway connector per kind of database, to check a credential before saving it. */
import { addOrganizationAdmin, createPasswordReset, listPeopleAdmins, removeOrganizationAdmin, setInstallationAdmin } from './access.js';

const HELP = `Dashboard platform administration

Usage: npm run cli -- <command> [options]

  show                                   Organizations, teams, members, areas, connections, plugins, tokens
  org create --name <text> [--id <id>]
  org admin-add --org <id> --email <email>      Appoint an organization admin
  org admin-remove --org <id> --email <email>
  team create --org <id> --name <text> [--id <id>]
  team rename --team <org/team> [--id <id>] [--name <text>]
  user create --email <email> --name <text>
  user password --email <email>          Asks for the new password (or reads USER_PASSWORD)
  user reset-link --email <email>        Prints a one-time link to set a new password
  user two-factor-off --email <email>    Takes two-step sign-in off someone who lost their phone and recovery codes
  admin grant --email <email>            Makes the person an installation admin
  admin revoke --email <email>
  member set --team <org/team> --email <email> --role lead|editor|viewer
  member remove --team <org/team> --email <email>
  area create --team <org/team> --name <text> [--id <id>]
  area add --team <org/team> --area <id> --email <email>
  token create --team <org/team> --email <email> [--name <text>]
  token revoke --prefix <pt_...>
  connection create --team <org/team> --name <id> --url <http://host:8123 | postgres://host:5432/db | mysql://host:3306 | a plugin's> --user <user>
                    [--databases <db1,db2>] [--timeout <seconds>] [--rows <n>]
                    Asks for the password (or reads CONNECTION_PASSWORD). A plugin's kind without credentials (sqlite:sales.db) takes neither.
  connection databases --team <org/team> --name <id> --databases <db1,db2>
  connection test --team <org/team> --name <id>
  plugin list
  plugin enable --team <org/team> --plugin <name>
  plugin disable --team <org/team> --plugin <name>

Plugin kit (no database needed; see docs/plugins.md):
  plugin new <name> [--dir <folder>]     A new plugin with one working component, to start from (folder: plugins)
  plugin check <folder> [--pictures <folder>] [--browser <path>]
                                         Reads it as the server will and draws every example, light and dark
  plugin preview <folder> [--port <n>]   Shows its components in the real frame; draws them again on every save
  plugin guide                           How to write a component: the platform's contract
  plugin pack <folder> [--out <folder>] [--index <index.json>]
                                         A plugin as a zip for a gallery, and its entry (added to --index)

Plugin gallery (PLUGIN_GALLERY, or --gallery <address or file>):
  plugin gallery                         The gallery's plugins, and which are installed
  plugin install <name> [--upgrade]      Downloads, checks and installs one in DATA_DIR/plugins; it loads at the next start
  plugin remove <name>                   Removes one installed from a gallery

Database agent, run in the network of databases the platform cannot reach (no database of its own):
  agent --url <platform> --allow <host:port,...>
                                         Asks the platform for the queries of the connections that go through
                                         it, and runs them on the addresses it allows. Its token comes from
                                         AGENT_TOKEN (or --token); AGENT_URL and AGENT_ALLOW stand for the others.

With the embedded database, stop the server before running these commands.`;

type Flags = Record<string, string | undefined>;

function need(flags: Flags, name: string): string {
  const value = flags[name]?.trim();
  if (!value) throw new UserError(`Missing --${name}.`);
  return value;
}

/** Comma or space separated. PowerShell turns an unquoted a,b,c into "a b c". */
function list(value: string | undefined): string[] {
  return (value ?? '')
    .split(/[\s,]+/)
    .map((v) => v.trim())
    .filter(Boolean);
}

function positiveInt(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new UserError(`--${name} must be a positive whole number.`);
  return n;
}

async function askHidden(question: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    const rl = createInterface({ input: stdin });
    for await (const line of rl) {
      rl.close();
      return line;
    }
    return '';
  }
  process.stdout.write(question);
  return new Promise((resolve, reject) => {
    let value = '';
    const cleanup = () => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write('\n');
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          cleanup();
          resolve(value);
          return;
        }
        if (ch === '\u0003') {
          cleanup();
          reject(new UserError('Cancelled.'));
          return;
        }
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.resume();
    stdin.on('data', onData);
  });
}

/** Compares what the credential reaches with what the team will use. */
function reportDatabases(reachable: string[], chosen: string[]) {
  console.log(`The credential reaches ${reachable.length} database(s): ${reachable.join(', ') || '(none)'}`);
  const missing = chosen.filter((d) => !reachable.includes(d));
  if (missing.length) throw new UserError(`The credential does not reach: ${missing.join(', ')}.`);
  const extra = reachable.filter((d) => !chosen.includes(d));
  if (chosen.length && extra.length) {
    console.log(
      `Warning: the credential also reaches ${extra.join(', ')}. The platform will only use ${chosen.join(', ')}, ` +
        'but real isolation depends on the credential: create a database user that only sees this team\'s databases.',
    );
  }
}

async function run(rt: Runtime, command: string, action: string | undefined, flags: Flags) {
  const key = action ? `${command} ${action}` : command;
  switch (key) {
    case 'show': {
      const data = await overview(rt.db);
      if (!data.organizations.length) console.log('No organizations yet. Start with: org create --name "My company"');
      for (const org of data.organizations) {
        console.log(`\n${org.name} (${org.slug})`);
        if (!org.teams.length) console.log('  No teams.');
        for (const team of org.teams) {
          console.log(`  Team ${team.name} (${org.slug}/${team.slug})`);
          for (const m of team.members) console.log(`    · ${m.name} <${m.email}>: ${m.role}`);
          for (const a of team.areas) console.log(`    Area ${a.name} (${a.slug}): ${a.members} member(s)`);
          for (const c of team.connections) {
            console.log(`    Connection ${c.name}: ${c.kind} ${c.url} as ${c.username}; databases: ${c.databases.join(', ') || '(none chosen)'}`);
          }
          if (team.plugins.length) console.log(`    Plugins: ${team.plugins.join(', ')}`);
          for (const t of team.tokens) {
            const used = t.lastUsedAt ? `used ${new Date(t.lastUsedAt).toISOString()}` : 'never used';
            console.log(`    Token ${t.prefix}… of ${t.email} ("${t.name}"): ${t.revoked ? 'revoked' : used}`);
          }
        }
      }
      if (data.people.length) {
        console.log(`\nPeople: ${data.people.map((p) => `${p.name} <${p.email}>${p.has_password ? '' : ' (no password)'}`).join(', ')}`);
      }
      const admins = await listPeopleAdmins(rt.db);
      console.log(`Installation admins: ${admins.installation.join(', ') || '(none: grant one with admin grant --email ...)'}`);
      for (const [org, emails] of Object.entries(admins.organizations)) console.log(`Admins of ${org}: ${emails.join(', ')}`);
      return;
    }
    case 'admin grant':
    case 'admin revoke': {
      const email = need(flags, 'email');
      await setInstallationAdmin(rt.db, { email, admin: action === 'grant' });
      console.log(action === 'grant' ? `${email} is an installation admin.` : `${email} is no longer an installation admin.`);
      return;
    }
    case 'org admin-add': {
      await addOrganizationAdmin(rt.db, { organization: need(flags, 'org'), email: need(flags, 'email') });
      console.log(`${flags.email} is an admin of ${flags.org}.`);
      return;
    }
    case 'org admin-remove': {
      await removeOrganizationAdmin(rt.db, { organization: need(flags, 'org'), email: need(flags, 'email') });
      console.log(`${flags.email} is no longer an admin of ${flags.org}.`);
      return;
    }
    case 'user reset-link': {
      const email = need(flags, 'email');
      const reset = await createPasswordReset(rt.db, email);
      if (!reset) throw new UserError(`Nobody has the email ${email}.`);
      console.log(`Send this link to ${reset.email}. It works once, until ${reset.expiresAt.toISOString()}:`);
      console.log(`  ${rt.config.publicUrl}/reset/${reset.token}`);
      return;
    }
    case 'org create': {
      const org = await createOrganization(rt.db, { name: need(flags, 'name'), ...(flags.id ? { slug: flags.id } : {}) });
      console.log(`Organization created: ${org.name} (${org.slug})`);
      return;
    }
    case 'team create': {
      const team = await createTeam(rt.db, { organization: need(flags, 'org'), name: need(flags, 'name'), ...(flags.id ? { slug: flags.id } : {}) });
      console.log(`Team created: ${team.name} (${team.ref})`);
      return;
    }
    case 'team rename': {
      if (!flags.id && !flags.name) throw new UserError('Give a new --id, a new --name, or both.');
      const team = await renameTeam(rt.db, {
        team: need(flags, 'team'),
        ...(flags.id ? { slug: flags.id } : {}),
        ...(flags.name ? { name: flags.name } : {}),
      });
      console.log(`Team renamed: ${team.name} (${team.ref})`);
      return;
    }
    case 'user create': {
      const user = await createUser(rt.db, { email: need(flags, 'email'), name: need(flags, 'name') });
      console.log(`Person created: ${user.name} <${user.email}>. Set a password with: user password --email ${user.email}`);
      return;
    }
    case 'user password': {
      const email = need(flags, 'email');
      const password = process.env['USER_PASSWORD'] ?? (await askHidden(`New password for ${email}: `));
      await setPassword(rt.db, { email, password });
      console.log('Password set. Open sessions of this person were closed.');
      return;
    }
    case 'user two-factor-off': {
      const email = need(flags, 'email').trim().toLowerCase();
      const [user] = await rt.db.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [email]);
      if (!user) throw new UserError(`No one has the email ${email}.`, 'not_found', 'person.not_found', { p1: email });
      await clearTwoFactor(rt.db, user.id);
      console.log(`Two-step sign-in is off for ${email}: the next sign-in asks only for the password, unless the organization requires it.`);
      return;
    }
    case 'member set': {
      const role = need(flags, 'role').toLowerCase() as Role;
      if (!ROLES.includes(role)) throw new UserError(`The role must be one of: ${ROLES.join(', ')}.`);
      const m = await setMember(rt.db, { team: need(flags, 'team'), email: need(flags, 'email'), role });
      console.log(`${m.email} is ${role} in ${m.team}.`);
      return;
    }
    case 'member remove': {
      await removeMember(rt.db, { team: need(flags, 'team'), email: need(flags, 'email') });
      console.log('Member removed. Their tokens for that team stop working.');
      return;
    }
    case 'area create': {
      const area = await createArea(rt.db, { team: need(flags, 'team'), name: need(flags, 'name'), ...(flags.id ? { slug: flags.id } : {}) });
      console.log(`Area created: ${area.name} (${area.slug})`);
      return;
    }
    case 'area add': {
      await addAreaMember(rt.db, { team: need(flags, 'team'), area: need(flags, 'area'), email: need(flags, 'email') });
      console.log('Added to the area.');
      return;
    }
    case 'token create': {
      const t = await createToken(rt.db, { team: need(flags, 'team'), email: need(flags, 'email'), ...(flags.name ? { name: flags.name } : {}) });
      console.log('Token created. Copy it now: it is not shown again.\n');
      console.log(`  ${t.token}\n`);
      console.log('To connect Claude Code:');
      console.log(`  claude mcp add --transport http dashboards ${rt.config.publicUrl}/mcp --header "Authorization: Bearer ${t.token}"`);
      return;
    }
    case 'token revoke': {
      await revokeToken(rt.db, need(flags, 'prefix'));
      console.log('Token revoked.');
      return;
    }
    case 'connection create': {
      const team = need(flags, 'team');
      const name = need(flags, 'name');
      const url = need(flags, 'url');
      // The kind of database comes from the address: http(s) for ClickHouse, postgres:// or mysql://, or a plugin's scheme.
      const kind = connectionKind(connectionUrl(url));
      // A file (a plugin's kind without credentials) has no user or password.
      const withCredentials = usesCredentials(kind);
      const username = withCredentials ? need(flags, 'user') : '';
      const databases = list(flags.databases);
      const timeoutS = positiveInt(flags.timeout, 'timeout');
      const maxRows = positiveInt(flags.rows, 'rows');
      const password = withCredentials ? (process.env['CONNECTION_PASSWORD'] ?? (await askHidden(`Password for ${username}: `))) : '';
      const probe = rt.pool.probe(kind, { url, username, timeoutMs: 30_000, maxRows: CONNECTION_DEFAULTS.maxRows, maxConcurrent: 1 }, password);
      let reachable: string[];
      try {
        reachable = await probe.listDatabases();
      } catch (err) {
        throw new UserError(`Could not connect to ${url} as ${username}. ${err instanceof Error ? err.message : err}`);
      } finally {
        await probe.close();
      }
      reportDatabases(reachable, databases);
      await createConnection(rt.db, rt.box, {
        team,
        name,
        kind,
        url,
        username,
        password,
        databases,
        ...(timeoutS ? { timeoutMs: timeoutS * 1000 } : {}),
        ...(maxRows ? { maxRows } : {}),
      });
      console.log(`Connection "${name}" saved in ${team}. The password is stored encrypted.`);
      if (!databases.length) {
        console.log(`Choose the databases the team will use: npm run cli -- connection databases --team ${team} --name ${name} --databases <db1,db2>`);
      }
      return;
    }
    case 'connection databases': {
      const team = need(flags, 'team');
      const name = need(flags, 'name');
      const databases = list(need(flags, 'databases'));
      const conn = await getConnection(rt.db, team, name);
      reportDatabases(await rt.pool.get(conn).listDatabases(), databases);
      await setConnectionDatabases(rt.db, { team, name, databases });
      console.log(`Team ${team} will use: ${databases.join(', ')}.`);
      return;
    }
    case 'connection test': {
      const conn = await getConnection(rt.db, need(flags, 'team'), need(flags, 'name'));
      const connector = rt.pool.get(conn);
      reportDatabases(await connector.listDatabases(), conn.databases);
      const tables = await connector.listTables(conn.databases);
      console.log(`Connection works. Tables visible to the team: ${tables.length}.`);
      return;
    }
    case 'plugin list': {
      const plugins = rt.plugins.list();
      if (!plugins.length) console.log(`No plugins found in ${rt.config.pluginsDir}.`);
      const running = new Set(rt.serverPlugins.kinds.map((k) => k.plugin).concat(rt.serverPlugins.formats.map((f) => f.plugin)));
      for (const p of plugins) {
        const parts = [
          p.components.length ? `components: ${p.components.map((c) => c.tag).join(', ')}` : '',
          p.themes.length ? `themes: ${p.themes.map((t) => t.name).join(', ')}` : '',
          p.connectors.length ? `connectors: ${p.connectors.map((c) => c.title).join(', ')}` : '',
          p.formats.length ? `formats: ${p.formats.map((f) => f.title).join(', ')}` : '',
          p.server ? (running.has(p.name) ? 'server code running' : 'server code off (SERVER_PLUGINS)') : '',
        ].filter(Boolean);
        console.log(`${p.name} ${p.version}${p.builtin ? ' (built in)' : ''}: ${p.title}. ${parts.join('; ')}`);
      }
      return;
    }
    case 'plugin enable':
    case 'plugin disable': {
      const enabled = action === 'enable';
      await setPluginEnabled(rt.db, rt.plugins, { team: need(flags, 'team'), plugin: need(flags, 'plugin'), enabled });
      console.log(`Plugin ${flags.plugin} ${enabled ? 'enabled' : 'disabled'} for ${flags.team}.`);
      return;
    }
    default:
      throw new UserError(`Unknown command: ${key || '(empty)'}\n\n${HELP}`);
  }
}

/** The gallery's commands: what it offers, and installing or removing one of its plugins. */
/** The database agent, until it is stopped (Ctrl+C, or the container stops). */
async function agent(flags: Flags) {
  const url = flags['url']?.trim() || process.env['AGENT_URL']?.trim();
  const token = flags['token']?.trim() || process.env['AGENT_TOKEN']?.trim();
  const allow = flags['allow'] ?? process.env['AGENT_ALLOW'] ?? '';
  if (!url || !token) throw new UserError("Give the platform's address (--url or AGENT_URL) and the agent's token (AGENT_TOKEN), as the team's Connections page shows them.");
  const stop = new AbortController();
  process.once('SIGINT', () => stop.abort());
  process.once('SIGTERM', () => stop.abort());
  await runAgent({ url, token, allow: parseAllow(allow), signal: stop.signal });
}

async function gallery(action: string, target: string | undefined, flags: Flags & { upgrade?: boolean }) {
  const config = loadConfig();
  const source = flags.gallery ?? config.pluginGallery;
  if (action === 'remove') {
    if (!target) throw new UserError('Name the plugin: npm run cli -- plugin remove <name>');
    removePlugin({ name: target, installedDir: config.installedPluginsDir });
    console.log(`Plugin "${target}" removed. It goes when the server starts again.`);
    return;
  }
  if (!source) throw new UserError('There is no gallery: set PLUGIN_GALLERY (an address or a file), or give --gallery.');
  const g = await readGallery(source);
  for (const p of g.problems) console.log(`! ${p}`);
  if (action === 'gallery') {
    const installed = new Map(installedRecords(config.installedPluginsDir).map((r) => [r.name, r.version]));
    if (!g.plugins.length) console.log(`The gallery at ${g.url} has no plugins.`);
    for (const p of g.plugins) {
      const have = installed.get(p.name);
      const status = existsSync(join(config.pluginsDir, p.name)) ? 'comes with the platform' : have === p.version ? 'installed' : have ? `installed ${have}, ${p.version} available` : 'not installed';
      console.log(`${p.name} ${p.version}: ${p.title}. Adds ${p.adds.join(', ')}${p.server ? '; has server code' : ''}. ${status}.`);
    }
    return;
  }
  if (!target) throw new UserError('Name the plugin: npm run cli -- plugin install <name>');
  const done = await installPlugin({ gallery: g, name: target, shippedDir: config.pluginsDir, installedDir: config.installedPluginsDir, upgrade: Boolean(flags.upgrade) });
  console.log(`Plugin "${done.name}" ${done.version} ${done.replaced ? `installed over ${done.replaced}` : 'installed'} in ${config.installedPluginsDir}. Start the server again to load it.`);
  if (done.server) {
    console.log(
      config.serverPlugins.includes(done.name)
        ? 'Its server code (connectors, formats) runs: SERVER_PLUGINS names it.'
        : `Its server code (connectors, formats) runs only if SERVER_PLUGINS names it (now: ${config.serverPlugins.join(', ') || 'none'}). Read that code first.`,
    );
  }
}

/** The plugin kit's commands. */
async function kit(action: string, target: string | undefined, flags: Flags) {
  const pluginsDir = process.env['PLUGINS_DIR'] || 'plugins';
  if (action === 'guide') {
    console.log(componentGuide());
    return;
  }
  if (action === 'pack') {
    if (!target) throw new UserError("Name the plugin's folder: npm run cli -- plugin pack <folder>");
    const { zip, entry } = packPlugin(target);
    const out = flags.out ?? (flags.index ? dirname(flags.index) : '.');
    mkdirSync(out, { recursive: true });
    const file = `${entry.name}-${entry.version}.zip`;
    writeFileSync(join(out, file), zip);
    const listed = { ...entry, url: file };
    if (flags.index) {
      const index = existsSync(flags.index) ? (JSON.parse(readFileSync(flags.index, 'utf8')) as { plugins?: { name: string }[] }) : {};
      const plugins = [...(index.plugins ?? []).filter((p) => p.name !== entry.name), listed].sort((a, b) => a.name.localeCompare(b.name));
      writeFileSync(flags.index, `${JSON.stringify({ ...index, plugins }, null, 2)}\n`);
    }
    console.log(`${join(out, file)}: ${zip.length} bytes, sha256 ${entry.sha256}${flags.index ? `; listed in ${flags.index}` : ''}`);
    console.log(JSON.stringify(listed, null, 2));
    return;
  }
  if (!target) throw new UserError(`Name the plugin${action === 'new' ? '' : "'s folder"}: npm run cli -- plugin ${action} <${action === 'new' ? 'name' : 'folder'}>`);
  if (action === 'new') {
    const files = newPlugin({ name: target, dir: flags.dir ?? pluginsDir });
    const folder = dirname(files[0]!);
    console.log(['A new plugin, ready to try:', ...files.map((f) => `  ${f}`), `Next: npm run cli -- plugin preview ${folder}`].join('\n'));
    return;
  }
  if (action === 'check') {
    const result = await checkPlugin({ dir: target, pluginsDir, pictures: flags.pictures, browser: flags.browser });
    console.log(result.lines.join('\n'));
    console.log(result.ok ? 'The plugin is ready.' : 'The plugin has problems (✗ above).');
    if (!result.ok) process.exitCode = 1;
    return;
  }
  const port = Number(flags.port ?? 4180);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new UserError('--port is a port number, such as 4180.');
  const preview = previewPlugin({ dir: target, pluginsDir, port });
  console.log(`Preview on ${preview.url} (Ctrl+C to stop). Each save draws the components again.`);
  await new Promise<void>((resolve) => process.once('SIGINT', () => {
    preview.close();
    resolve();
  }));
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    strict: true,
    options: Object.fromEntries(
      [
        ...['name', 'id', 'org', 'email', 'team', 'role', 'prefix', 'url', 'user', 'databases', 'timeout', 'rows', 'area', 'plugin', 'dir', 'pictures', 'port', 'browser', 'gallery', 'out', 'index', 'token', 'allow'].map((k) => [
          k,
          { type: 'string' as const },
        ]),
        ['upgrade', { type: 'boolean' as const }],
      ],
    ),
  });
  const [command, action] = positionals;
  if (!command || command === 'help') {
    console.log(HELP);
    return;
  }
  loadDotEnv();
  // The plugin kit works on a folder, without the platform's database.
  if (command === 'plugin' && action && ['new', 'check', 'preview', 'guide', 'pack'].includes(action)) {
    await kit(action, positionals[2], values as Flags);
    return;
  }
  // The database agent runs elsewhere, with no database of the platform's.
  if (command === 'agent') {
    await agent(values as Flags);
    return;
  }
  // So does the gallery: it works on the folder of installed plugins, which loads at the next start.
  if (command === 'plugin' && action && ['gallery', 'install', 'remove'].includes(action)) {
    await gallery(action, positionals[2], values as Flags & { upgrade?: boolean });
    return;
  }
  const rt = await openRuntime(loadConfig());
  try {
    await run(rt, command, action, values as Flags);
  } finally {
    await rt.close();
  }
}

main().catch((err: unknown) => {
  if (isUserError(err)) console.error(err.message);
  else if (err instanceof Error && /Unknown option|Unexpected argument/.test(err.message)) console.error(`${err.message}\n\n${HELP}`);
  else console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
