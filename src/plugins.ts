import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { z } from 'zod';
import { PLATFORM_CONTRACT } from './shared/contract.js';

/**
 * Plugins add components to dashboards. Each plugin is a folder with a
 * plugin.json manifest (read by the server: what the component is, which
 * attributes it takes, which data it expects) and a browser script (run inside
 * the isolated dashboard frame: how it draws). The built-in components use the
 * very same contract, from the "core" plugin.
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

const Manifest = z
  .object({
    name: z.string().regex(/^[a-z][a-z0-9-]{1,40}$/),
    version: z.string().min(1).max(40),
    title: z.string().min(1).max(80),
    description: z.string().min(1).max(1000),
    entry: z.string().regex(/^[\w./-]+\.js$/),
    /** The contract version it was written for (PLATFORM_CONTRACT); 1 when left out. */
    platform: z.number().int().min(1).optional(),
    components: z.array(ComponentSpecSchema).min(1),
  })
  .strict();

export interface Plugin extends z.infer<typeof Manifest> {
  dir: string;
  /** Built-in plugins are enabled for every team. */
  builtin: boolean;
}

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
export function manifestProblems(plugin: z.infer<typeof Manifest>): string[] {
  const problems = plugin.components.flatMap(componentProblems);
  if ((plugin.platform ?? 1) > PLATFORM_CONTRACT) {
    problems.push(`it was written for version ${plugin.platform} of the platform's contract, and this server knows up to ${PLATFORM_CONTRACT}: update the platform`);
  }
  // Tags of the team's own components (pt-x-…) are theirs alone.
  for (const c of plugin.components) if (c.tag.startsWith('pt-x-')) problems.push(`${c.tag}: tags starting with pt-x- are for teams' own components`);
  return problems;
}

/** A manifest read as the registry reads it: its shape checked, then manifestProblems. */
export function parseManifest(value: unknown): { manifest: z.infer<typeof Manifest> } | { problems: string[] } {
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
   * Reads every plugin folder. Invalid plugins are skipped and reported. The
   * built-in ones load first, so a plugin that reuses one of their tags is the
   * one skipped, never the built-in component.
   */
  static load(dir: string, log: (message: string) => void = console.warn): PluginRegistry {
    const plugins: Plugin[] = [];
    const tags = new Set<string>();
    if (!existsSync(dir)) {
      log(`Plugins folder not found: ${dir}`);
      return new PluginRegistry([]);
    }
    const names = readdirSync(dir).sort((a, b) => Number(BUILTIN_PLUGINS.has(b)) - Number(BUILTIN_PLUGINS.has(a)) || a.localeCompare(b));
    for (const name of names) {
      const folder = join(dir, name);
      const manifestFile = join(folder, 'plugin.json');
      try {
        // A broken link or an unreadable entry skips that folder, not the start of the server.
        if (!statSync(folder).isDirectory() || !existsSync(manifestFile)) continue;
      } catch (err) {
        log(`Plugin "${name}" skipped: ${err instanceof Error ? err.message : err}`);
        continue;
      }
      let parsed: z.infer<typeof Manifest>;
      try {
        const result = Manifest.safeParse(JSON.parse(readFileSync(manifestFile, 'utf8')));
        if (!result.success) {
          log(`Plugin "${name}" skipped: ${z.prettifyError(result.error)}`);
          continue;
        }
        parsed = result.data;
      } catch (err) {
        log(`Plugin "${name}" skipped: ${err instanceof Error ? err.message : err}`);
        continue;
      }
      const problems = manifestProblems(parsed);
      if (parsed.name !== name) problems.push(`its folder must be named "${parsed.name}"`);
      const root = resolve(folder);
      const entry = resolve(root, parsed.entry);
      if (!entry.startsWith(root + sep)) problems.push(`entry file ${parsed.entry} must be inside the plugin's folder`);
      else if (!existsSync(entry)) problems.push(`entry file ${parsed.entry} not found`);
      for (const c of parsed.components) if (tags.has(c.tag)) problems.push(`component ${c.tag} already defined by another plugin`);
      if (problems.length) {
        log(`Plugin "${name}" skipped: ${problems.join('; ')}`);
        continue;
      }
      for (const c of parsed.components) tags.add(c.tag);
      plugins.push({ ...parsed, dir: resolve(folder), builtin: BUILTIN_PLUGINS.has(parsed.name) });
    }
    return new PluginRegistry(plugins);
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
      .filter((p) => p.builtin || on.has(p.name))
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
}

export { GENERIC_COMPONENT_ATTRIBUTES };
