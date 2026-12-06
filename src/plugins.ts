import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { z } from 'zod';
import { PLATFORM_CONTRACT } from './shared/contract.js';
import { DESIGN_SLUG, readTokens, type DesignTokens } from './shared/design.js';

/**
 * Plugins add components to dashboards, design themes, connectors to databases
 * and formats to download data in. Each plugin is a folder with a plugin.json
 * manifest (read by the server: what the component is, which attributes it
 * takes, which data it expects) and, for components, a browser script (run
 * inside the isolated dashboard frame: how it draws). The built-in components
 * use the very same contract, from the "core" plugin.
 *
 * Themes are data only. Connectors and formats are code that runs in the
 * server (the manifest's "server" module): it is loaded only for the plugins
 * whoever runs the server allows (SERVER_PLUGINS), see server-plugins.ts.
 */

export const ATTRIBUTE_TYPES = ['string', 'number', 'boolean', 'enum', 'data', 'column', 'columns', 'format', 'condition', 'drill'] as const;

export { PLATFORM_CONTRACT };

const AttributeSpec = z
  .object({
    type: z.enum(ATTRIBUTE_TYPES),
    description: z.string().min(1).max(500),
    required: z.boolean().optional(),
    values: z.array(z.string()).min(1).optional(),
    of: z.string().optional(),
    min: z.number().optional(),
    max: z.number().optional(),
    default: z.union([z.string(), z.number(), z.boolean()]).optional(),
  })
  .strict();
export type AttributeSpec = z.infer<typeof AttributeSpec>;

export const ComponentSpecSchema = z
  .object({
    tag: z.string().regex(/^pt-[a-z][a-z0-9-]*$/, 'Component tags start with "pt-" and use lowercase letters, digits and hyphens'),
    title: z.string().min(1).max(80),
    description: z.string().min(1).max(1000),
    attributes: z.record(z.string().regex(/^[a-z][a-z0-9-]*$/), AttributeSpec),
    example: z.string().min(1).max(2000),
  })
  .strict();
export type ComponentSpec = z.infer<typeof ComponentSpecSchema>;

/** A design theme a plugin offers: an organization adds it to its design systems, as a copy it can change. */
const ThemeSpecSchema = z
  .object({
    id: z.string().regex(DESIGN_SLUG, 'Theme ids use lowercase letters, digits and hyphens'),
    name: z.string().min(1).max(80),
    description: z.string().min(1).max(500).optional(),
    tokens: z.record(z.string(), z.unknown()),
  })
  .strict();
export type ThemeSpec = Omit<z.infer<typeof ThemeSpecSchema>, 'tokens'> & { tokens: DesignTokens };

/** The SQL dialects the platform checks: a connector's SQL is read, checked and quoted as one of them. */
export const CONNECTOR_SQL = ['clickhouse', 'duckdb', 'postgres', 'mysql'] as const;
/** How a connector's driver takes values: ? in order, $1 $2… in order, or :name. */
export const PLACEHOLDERS = ['?', '$1', ':name'] as const;

/** A kind of database a plugin connects to (its code is in the plugin's server module). */
const ConnectorSpecSchema = z
  .object({
    kind: z.string().regex(/^[a-z][a-z0-9]{1,20}$/, 'Connector kinds use lowercase letters and digits'),
    title: z.string().min(1).max(60),
    description: z.string().min(1).max(500),
    /** Address schemes that pick it: "sqlite" for sqlite:sales.db. */
    schemes: z.array(z.string().regex(/^[a-z][a-z0-9+.-]{1,20}$/)).min(1).max(4),
    /** An address, as the connection form shows it. */
    example: z.string().min(1).max(200),
    /** Whose read-only checks, quoting and placeholders its SQL follows. */
    sql: z.enum(CONNECTOR_SQL),
    placeholder: z.enum(PLACEHOLDERS),
    /** For whoever writes SQL for it (the assistant): how it differs from the dialect in "sql". */
    notes: z.string().min(1).max(1000).optional(),
    /** false when it has no user or password (a file). */
    credentials: z.boolean().optional(),
  })
  .strict();
export type ConnectorSpec = z.infer<typeof ConnectorSpecSchema>;

/** A file format to download data in (its code is in the plugin's server module). */
const FormatSpecSchema = z
  .object({
    id: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/, 'Format ids use lowercase letters, digits and hyphens'),
    title: z.string().min(1).max(60),
    extension: z.string().regex(/^[a-z0-9]{1,8}$/),
    contentType: z.string().regex(/^[a-z]+\/[\w.+-]+(?:; ?charset=[\w-]+)?$/),
  })
  .strict();
export type FormatSpec = z.infer<typeof FormatSpecSchema>;

const Manifest = z
  .object({
    name: z.string().regex(/^[a-z][a-z0-9-]{1,40}$/),
    version: z.string().min(1).max(40),
    title: z.string().min(1).max(80),
    description: z.string().min(1).max(1000),
    /** The browser script that draws its components. */
    entry: z.string().regex(/^[\w./-]+\.js$/).optional(),
    /** The server module with its connectors and formats: an ES module. */
    server: z.string().regex(/^[\w./-]+\.m?js$/).optional(),
    /** The contract version it was written for (PLATFORM_CONTRACT); 1 when left out. */
    platform: z.number().int().min(1).optional(),
    components: z.array(ComponentSpecSchema).default([]),
    themes: z.array(ThemeSpecSchema).max(20).default([]),
    connectors: z.array(ConnectorSpecSchema).max(10).default([]),
    formats: z.array(FormatSpecSchema).max(10).default([]),
  })
  .strict();
type ManifestData = z.infer<typeof Manifest>;

export interface Plugin extends Omit<ManifestData, 'themes'> {
  themes: ThemeSpec[];
  dir: string;
  /** Built-in plugins are enabled for every team. */
  builtin: boolean;
  /** Where it comes from: the platform's plugins folder, or installed from a gallery (plugin-gallery.ts). */
  source?: 'shipped' | 'installed' | undefined;
}

/** Kinds of connection and address schemes the platform has itself. */
const OWN_KINDS = new Set(['clickhouse', 'postgres', 'mysql', 'files']);
const OWN_SCHEMES = new Set(['http', 'https', 'postgres', 'postgresql', 'mysql', 'mariadb']);
/** Formats the platform has itself. */
const OWN_FORMATS = new Set(['csv', 'pdf']);

export const BUILTIN_PLUGINS = new Set(['core']);
const GENERIC_COMPONENT_ATTRIBUTES = new Set(['class', 'style', 'data-if', 'data-if-off']);

/** What is wrong with one component's attributes, beyond their shape: reserved names, enums without values, columns of no data source. */
export function componentProblems(c: ComponentSpec): string[] {
  const problems: string[] = [];
  for (const [name, spec] of Object.entries(c.attributes)) {
    if (GENERIC_COMPONENT_ATTRIBUTES.has(name)) problems.push(`${c.tag}: "${name}" is reserved`);
    if (spec.type === 'enum' && !spec.values) problems.push(`${c.tag}.${name}: enum needs "values"`);
    if (spec.type === 'column' || spec.type === 'columns' || spec.type === 'condition') {
      const source = spec.of ? c.attributes[spec.of] : undefined;
      if (!source || source.type !== 'data') problems.push(`${c.tag}.${name}: "of" must name a "data" attribute`);
    }
  }
  return problems;
}

/** What is wrong with a manifest beyond its shape; empty when the plugin can load. */
export function manifestProblems(plugin: ManifestData): string[] {
  const problems = plugin.components.flatMap(componentProblems);
  if (!plugin.components.length && !plugin.themes.length && !plugin.connectors.length && !plugin.formats.length) {
    problems.push('it adds nothing: give it components, themes, connectors or formats');
  }
  if (plugin.components.length && !plugin.entry) problems.push('its components need an "entry": the script that draws them');
  if ((plugin.connectors.length || plugin.formats.length) && !plugin.server) problems.push('its connectors and formats need a "server" module');
  for (const t of plugin.themes) {
    const read = readTokens(t.tokens);
    if ('problem' in read) problems.push(`theme ${t.id}: ${read.problem.message}`);
  }
  for (const c of plugin.connectors) {
    if (OWN_KINDS.has(c.kind)) problems.push(`connector ${c.kind}: the platform has that kind itself`);
    for (const scheme of c.schemes) if (OWN_SCHEMES.has(scheme)) problems.push(`connector ${c.kind}: the scheme ${scheme} is the platform's`);
  }
  for (const f of plugin.formats) if (OWN_FORMATS.has(f.id)) problems.push(`format ${f.id}: the platform has that format itself`);
  const twice = (list: string[]) => list.filter((x, i) => list.indexOf(x) !== i);
  for (const id of twice(plugin.themes.map((t) => t.id))) problems.push(`theme ${id} is there twice`);
  for (const id of twice(plugin.formats.map((f) => f.id))) problems.push(`format ${id} is there twice`);
  for (const id of twice(plugin.connectors.map((c) => c.kind))) problems.push(`connector ${id} is there twice`);
  if ((plugin.platform ?? 1) > PLATFORM_CONTRACT) {
    problems.push(`it was written for version ${plugin.platform} of the platform's contract, and this server knows up to ${PLATFORM_CONTRACT}: update the platform`);
  }
  // Tags of the team's own components (pt-x-…) are theirs alone.
  for (const c of plugin.components) if (c.tag.startsWith('pt-x-')) problems.push(`${c.tag}: tags starting with pt-x- are for teams' own components`);
  return problems;
}

/** A manifest read as the registry reads it: its shape checked, then manifestProblems. */
export function parseManifest(value: unknown): { manifest: ManifestData } | { problems: string[] } {
  const result = Manifest.safeParse(value);
  if (!result.success) return { problems: [z.prettifyError(result.error)] };
  const problems = manifestProblems(result.data);
  return problems.length ? { problems } : { manifest: result.data };
}

export class PluginRegistry {
  readonly #plugins = new Map<string, Plugin>();
  readonly #tags = new Map<string, { plugin: Plugin; spec: ComponentSpec }>();

  constructor(plugins: Plugin[]) {
    for (const p of plugins) {
      this.#plugins.set(p.name, p);
      for (const spec of p.components) this.#tags.set(spec.tag, { plugin: p, spec });
    }
  }

  /**
   * Reads every plugin folder: the platform's plugins folder first, then the
   * folder of plugins installed from a gallery. Invalid plugins are skipped
   * and reported. The built-in ones load first, so a plugin that reuses one of
   * their tags is the one skipped, never the built-in component; and an
   * installed plugin never replaces one of the platform's folder.
   */
  static load(dirs: string | readonly string[], log: (message: string) => void = console.warn): PluginRegistry {
    const plugins: Plugin[] = [];
    const tags = new Set<string>();
    // Connector kinds, address schemes and formats are the first plugin's that names them.
    const kinds = new Set<string>();
    const schemes = new Set<string>();
    const formats = new Set<string>();
    const [first, ...more] = typeof dirs === 'string' ? [dirs] : dirs;
    for (const dir of [first, ...more]) {
      if (!dir) continue;
      const source = dir === first ? 'shipped' : 'installed';
      if (!existsSync(dir)) {
        // The installed plugins' folder exists once one is installed.
        if (source === 'shipped') log(`Plugins folder not found: ${dir}`);
        continue;
      }
      const names = readdirSync(dir)
        .filter((n) => !n.startsWith('.'))
        .sort((a, b) => Number(BUILTIN_PLUGINS.has(b)) - Number(BUILTIN_PLUGINS.has(a)) || a.localeCompare(b));
      for (const name of names) {
        if (plugins.some((p) => p.name === name)) {
          log(`Plugin "${name}" in ${dir} skipped: a plugin of that name is already loaded`);
          continue;
        }
        const plugin = PluginRegistry.#read(dir, name, { tags, kinds, schemes, formats }, log);
        if (plugin) plugins.push({ ...plugin, source });
      }
    }
    return new PluginRegistry(plugins);
  }

  /** One plugin folder, checked against what the plugins before it took (tags, kinds, schemes, formats); null when skipped. */
  static #read(
    dir: string,
    name: string,
    taken: { tags: Set<string>; kinds: Set<string>; schemes: Set<string>; formats: Set<string> },
    log: (message: string) => void,
  ): Plugin | null {
    const { tags, kinds, schemes, formats } = taken;
    {
      const folder = join(dir, name);
      const manifestFile = join(folder, 'plugin.json');
      try {
        // A broken link or an unreadable entry skips that folder, not the start of the server.
        if (!statSync(folder).isDirectory() || !existsSync(manifestFile)) return null;
      } catch (err) {
        log(`Plugin "${name}" skipped: ${err instanceof Error ? err.message : err}`);
        return null;
      }
      let parsed: ManifestData;
      try {
        const result = Manifest.safeParse(JSON.parse(readFileSync(manifestFile, 'utf8')));
        if (!result.success) {
          log(`Plugin "${name}" skipped: ${z.prettifyError(result.error)}`);
          return null;
        }
        parsed = result.data;
      } catch (err) {
        log(`Plugin "${name}" skipped: ${err instanceof Error ? err.message : err}`);
        return null;
      }
      const problems = manifestProblems(parsed);
      if (parsed.name !== name) problems.push(`its folder must be named "${parsed.name}"`);
      const root = resolve(folder);
      for (const [what, file] of [
        ['entry', parsed.entry],
        ['server', parsed.server],
      ] as const) {
        if (!file) continue;
        const full = resolve(root, file);
        if (!full.startsWith(root + sep)) problems.push(`${what} file ${file} must be inside the plugin's folder`);
        else if (!existsSync(full)) problems.push(`${what} file ${file} not found`);
      }
      for (const c of parsed.components) if (tags.has(c.tag)) problems.push(`component ${c.tag} already defined by another plugin`);
      for (const c of parsed.connectors) {
        if (kinds.has(c.kind)) problems.push(`connector ${c.kind} already defined by another plugin`);
        for (const scheme of c.schemes) if (schemes.has(scheme)) problems.push(`the scheme ${scheme} is already another plugin's`);
      }
      for (const f of parsed.formats) if (formats.has(f.id)) problems.push(`format ${f.id} already defined by another plugin`);
      if (problems.length) {
        log(`Plugin "${name}" skipped: ${problems.join('; ')}`);
        return null;
      }
      for (const c of parsed.components) tags.add(c.tag);
      for (const c of parsed.connectors) {
        kinds.add(c.kind);
        for (const scheme of c.schemes) schemes.add(scheme);
      }
      for (const f of parsed.formats) formats.add(f.id);
      return pluginFrom(parsed, resolve(folder), BUILTIN_PLUGINS.has(parsed.name));
    }
  }

  list(): Plugin[] {
    return [...this.#plugins.values()];
  }

  get(name: string): Plugin | undefined {
    return this.#plugins.get(name);
  }

  /** Components available to a team: built-in plugins plus the ones the team enabled. */
  components(enabled: Iterable<string>): Map<string, ComponentSpec & { plugin: string }> {
    const on = new Set(enabled);
    const out = new Map<string, ComponentSpec & { plugin: string }>();
    for (const p of this.#plugins.values()) {
      if (!p.builtin && !on.has(p.name)) continue;
      for (const spec of p.components) out.set(spec.tag, { ...spec, plugin: p.name });
    }
    return out;
  }

  /** Plugin names whose scripts a team's dashboards load, built-in first. */
  scriptsFor(enabled: Iterable<string>): string[] {
    const on = new Set(enabled);
    return this.list()
      .filter((p) => p.entry && p.components.length && (p.builtin || on.has(p.name)))
      .sort((a, b) => Number(b.builtin) - Number(a.builtin) || a.name.localeCompare(b.name))
      .map((p) => p.name);
  }

  /** Absolute path of a file inside a plugin, or undefined if it escapes the folder. */
  file(name: string, relative: string): string | undefined {
    const p = this.#plugins.get(name);
    if (!p) return undefined;
    const full = resolve(p.dir, relative);
    return full.startsWith(p.dir + sep) && existsSync(full) ? full : undefined;
  }

  /** Whether a file of a plugin is its server module, or inside the folder that holds it: never sent to browsers. */
  isServerFile(name: string, relative: string): boolean {
    const p = this.#plugins.get(name);
    if (!p?.server) return false;
    const full = resolve(p.dir, relative);
    const server = resolve(p.dir, p.server);
    const folder = resolve(server, '..');
    return full === server || (folder !== p.dir && full.startsWith(folder + sep));
  }

  /** The design themes plugins offer, each with its plugin. */
  themes(): (ThemeSpec & { plugin: string; pluginTitle: string })[] {
    return this.list().flatMap((p) => p.themes.map((t) => ({ ...t, plugin: p.name, pluginTitle: p.title })));
  }
}

/** A plugin as the registry keeps it, from a manifest without problems (manifestProblems): its themes' tokens read. */
export function pluginFrom(parsed: ManifestData, dir: string, builtin: boolean): Plugin {
  const themes = parsed.themes.map((t) => {
    const read = readTokens(t.tokens);
    if ('problem' in read) throw new Error(`theme ${t.id}: ${read.problem.message}`);
    return { ...t, tokens: read.tokens };
  });
  return { ...parsed, themes, dir, builtin };
}

export { GENERIC_COMPONENT_ATTRIBUTES };
