import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Role } from './admin.js';
import { audit } from './audit.js';
import type { Db } from './db.js';
import { UserError } from './errors.js';
import { componentProblems, ComponentSpecSchema, type AttributeSpec, type ComponentSpec } from './plugins.js';

/**
 * A team's own components: when no plugin's component fits, the assistant
 * (or Claude over MCP) writes one, with the same contract as a plugin's (a
 * manifest and code that calls platform.defineComponent), and a team lead
 * reviews it. Every version is kept. A draft may use the newest version,
 * still pending; a published dashboard draws the approved one, and cannot be
 * published while a component it uses waits for approval.
 *
 * The code runs only inside the isolated dashboard frame, like a plugin's: it
 * gets its attributes and data and reaches nothing else. Tags start with
 * pt-x-, which no plugin may use, and the frame keeps the first definition of
 * a tag, so a team's code can never replace a plugin's component.
 */

export const CUSTOM_TAG = /^pt-x-[a-z][a-z0-9-]{1,40}$/;
export const MAX_CODE_CHARS = 60_000;
const MAX_TEAM_COMPONENTS = 40;
const MAX_SAMPLE_ROWS = 200;
const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** Data to preview a component with: data sources by name, as the frame gets them. */
export const SampleSchema = z
  .record(
    z.string().regex(NAME),
    z.object({
      columns: z.array(z.object({ name: z.string().min(1).max(200), type: z.string().max(100) })).min(1).max(50),
      rows: z.array(z.array(z.unknown()).max(50)).max(MAX_SAMPLE_ROWS),
    }),
  )
  .refine((r) => Object.keys(r).length <= 10, 'At most 10 sample data sources.');
export type Sample = z.infer<typeof SampleSchema>;

export const ProposalSchema = z.object({
  tag: z.string().regex(CUSTOM_TAG, 'A team’s component is named pt-x-, then lowercase letters, digits and hyphens: pt-x-cohort-grid.'),
  title: z.string().min(1).max(80),
  description: z.string().min(1).max(1000),
  attributes: z.record(z.string(), z.record(z.string(), z.unknown())),
  example: z.string().min(1).max(2000),
  sample: SampleSchema,
  code: z.string().min(1).max(MAX_CODE_CHARS),
});
export type Proposal = z.infer<typeof ProposalSchema>;

/** What a version holds besides its code: the manifest, and sample data to preview it. */
export interface StoredSpec {
  title: string;
  description: string;
  attributes: Record<string, AttributeSpec>;
  example: string;
  sample: Sample;
}

export type ComponentStatus = 'pending' | 'approved' | 'rejected' | 'replaced';

interface Row {
  id: string;
  tag: string;
  version: number;
  spec: StoredSpec;
  code: string;
  status: ComponentStatus;
  proposed_by: string | null;
  proposed_at: Date | string;
  reviewed_by: string | null;
  reviewed_at: Date | string | null;
  review_note: string | null;
}

/** Which version a page draws: a published dashboard the approved one, a draft the newest (pending or approved). */
export type DrawMode = 'published' | 'draft';

export interface ActiveComponent {
  tag: string;
  version: number;
  spec: StoredSpec;
  code: string;
}

const fail = (message: string, code: string, params?: Record<string, string | number>) => new UserError(message, 'invalid', code, params);

/** The newest version per tag that a page in this mode draws. */
function activeOf(rows: Row[], mode: DrawMode): ActiveComponent[] {
  const out = new Map<string, Row>();
  for (const r of rows) {
    if (r.status !== 'approved' && !(mode === 'draft' && r.status === 'pending')) continue;
    const had = out.get(r.tag);
    if (!had || r.version > had.version) out.set(r.tag, r);
  }
  return [...out.values()].sort((a, b) => a.tag.localeCompare(b.tag)).map((r) => ({ tag: r.tag, version: r.version, spec: r.spec, code: r.code }));
}

/** A component's manifest as the validator and the assistant read it. */
export function specOf(c: { tag: string; spec: StoredSpec }): ComponentSpec {
  return { tag: c.tag, title: c.spec.title, description: c.spec.description, attributes: c.spec.attributes, example: c.spec.example };
}

/**
 * Code for the frame: each component's code in a function of its own, so one
 * that fails while loading leaves the others working. The frame allows it by
 * the hash of this exact text.
 */
export function bundleOf(components: { tag: string; version: number; code: string }[]): { code: string; sha256: string } | null {
  if (!components.length) return null;
  const parts = components.map(
    (c) => `// ${c.tag}, version ${c.version}\n(function () {\n  try {\n${c.code}\n  } catch (err) {\n    console.error(${JSON.stringify(c.tag)}, err);\n  }\n})();\n`,
  );
  const code = `// The team's own components.\n${parts.join('\n')}`;
  return { code, sha256: createHash('sha256').update(code).digest('base64') };
}

/** Tags of team components a page's html uses. */
export function customTagsIn(html: string): string[] {
  return [...new Set([...html.matchAll(/<(pt-x-[a-z][a-z0-9-]*)/gi)].map((m) => m[1]!.toLowerCase()))];
}

export class TeamComponents {
  readonly #db: Db;
  readonly #teamId: string;

  constructor(db: Db, teamId: string) {
    this.#db = db;
    this.#teamId = teamId;
  }

  async #rows(tag?: string): Promise<Row[]> {
    return this.#db.query<Row>(
      `SELECT c.id, c.tag, c.version, c.spec, c.code, c.status, p.name AS proposed_by, c.proposed_at, r.name AS reviewed_by, c.reviewed_at, c.review_note
         FROM team_components c LEFT JOIN users p ON p.id = c.proposed_by LEFT JOIN users r ON r.id = c.reviewed_by
        WHERE c.team_id = $1 ${tag ? 'AND c.tag = $2' : ''} ORDER BY c.tag, c.version`,
      tag ? [this.#teamId, tag] : [this.#teamId],
    );
  }

  /** The components a page in this mode draws, with their code. */
  async active(mode: DrawMode): Promise<ActiveComponent[]> {
    return activeOf(await this.#rows(), mode);
  }

  /** Their manifests, as the validator and the controls read them. */
  async specs(mode: DrawMode): Promise<(ComponentSpec & { plugin: string })[]> {
    return (await this.active(mode)).map((c) => ({ ...specOf(c), plugin: 'team' }));
  }

  /** The frame's script for a page in this mode; null when the team has no component of its own. */
  async bundle(mode: DrawMode): Promise<{ code: string; sha256: string } | null> {
    return bundleOf(await this.active(mode));
  }

  /** The components of the team with their state: the approved version and any waiting for review. */
  async list() {
    const rows = await this.#rows();
    const tags = [...new Set(rows.map((r) => r.tag))];
    return tags.map((tag) => {
      const mine = rows.filter((r) => r.tag === tag);
      const approved = mine.filter((r) => r.status === 'approved').at(-1);
      const pending = mine.find((r) => r.status === 'pending');
      const latest = mine.at(-1)!;
      return {
        tag,
        title: latest.spec.title,
        description: latest.spec.description,
        approved: approved ? { version: approved.version, by: approved.reviewed_by, at: approved.reviewed_at ? new Date(approved.reviewed_at).toISOString() : null } : null,
        pending: pending ? { version: pending.version, by: pending.proposed_by, at: new Date(pending.proposed_at).toISOString() } : null,
        rejected: latest.status === 'rejected' ? { version: latest.version, note: latest.review_note } : null,
      };
    });
  }

  /** One component with its versions (newest first): manifest, code, who proposed and reviewed each. */
  async detail(tag: string) {
    const rows = await this.#rows(tag);
    if (!rows.length) throw new UserError(`There is no component <${tag}> in this team.`, 'not_found', 'component.not_found', { p1: tag });
    return {
      tag,
      versions: rows
        .filter((r) => r.status !== 'replaced')
        .reverse()
        .slice(0, 10)
        .map((r) => ({
          version: r.version,
          status: r.status,
          spec: r.spec,
          code: r.code,
          proposed_by: r.proposed_by,
          proposed_at: new Date(r.proposed_at).toISOString(),
          reviewed_by: r.reviewed_by,
          reviewed_at: r.reviewed_at ? new Date(r.reviewed_at).toISOString() : null,
          review_note: r.review_note,
          // Its script alone, to draw its example in a review: by address and hash, as a page's.
          frame:
            r.status === 'approved' || r.status === 'pending'
              ? { src: `/api/components/own/${r.tag}/${r.version}.js`, sha256: bundleOf([r])!.sha256 }
              : null,
        })),
    };
  }

  /** One version's code, for the frame of a preview; versions replaced or rejected are not served. */
  async version(tag: string, version: number): Promise<ActiveComponent & { status: ComponentStatus }> {
    const r = (await this.#rows(tag)).find((x) => x.version === version && (x.status === 'approved' || x.status === 'pending'));
    if (!r) throw new UserError(`<${tag}> has no version ${version} to show.`, 'not_found', 'component.no_version', { p1: tag, p2: version });
    return { tag: r.tag, version: r.version, spec: r.spec, code: r.code, status: r.status };
  }

  /**
   * Saves a new version, waiting for a team lead: its manifest is checked like
   * a plugin's, its code compiled (not run) so a mistake is said now. A
   * version still waiting gives way to this one.
   */
  async propose(who: { userId: string; role: Role; organizationId: string }, input: unknown): Promise<{ tag: string; version: number; status: 'pending'; warnings: string[] }> {
    if (who.role === 'viewer') throw new UserError('Viewers cannot propose components: ask an editor or a lead.', 'forbidden', 'component.viewer');
    const parsed = ProposalSchema.safeParse(input);
    if (!parsed.success) {
      throw fail(`The component is not complete: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'it'}: ${i.message}`).join('; ')}`, 'component.invalid', {
        p1: parsed.error.issues[0]?.message ?? '',
      });
    }
    const p = parsed.data;
    const manifest = ComponentSpecSchema.safeParse({ tag: p.tag, title: p.title, description: p.description, attributes: p.attributes, example: p.example });
    if (!manifest.success) {
      throw fail(`Its attributes are not as a manifest describes them: ${manifest.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`, 'component.invalid', {
        p1: manifest.error.issues[0]?.message ?? '',
      });
    }
    const problems = componentProblems(manifest.data);
    if (problems.length) throw fail(`Its attributes have problems: ${problems.join('; ')}.`, 'component.invalid', { p1: problems.join('; ') });
    if (!p.example.includes(`<${p.tag}`)) throw fail(`The example must use <${p.tag}>.`, 'component.example');
    if (!p.code.includes('defineComponent') || !p.code.includes(p.tag)) {
      throw fail(`The code must define the component: platform.defineComponent('${p.tag}', { render(ctx) { … } }).`, 'component.no_define', { p1: p.tag });
    }
    try {
      // Compiled, never run: a syntax error is said before anyone draws it.
      new Function(p.code);
    } catch (err) {
      throw fail(`The code does not compile: ${err instanceof Error ? err.message : String(err)}`, 'component.syntax', { p1: err instanceof Error ? err.message : '' });
    }
    // Sources the example reads that the sample lacks: the preview would show their error.
    const warnings = [...p.example.matchAll(/\bdata(?:-[a-z]+)?="([^"]+)"/g)]
      .map((m) => m[1]!)
      .filter((s) => NAME.test(s) && !Object.hasOwn(p.sample, s))
      .map((s) => `The example reads "${s}", which the sample data does not have.`);

    const spec: StoredSpec = { title: p.title, description: p.description, attributes: manifest.data.attributes, example: p.example, sample: p.sample };
    const version = await this.#db.transaction(async (tx) => {
      await tx.query('SELECT id FROM teams WHERE id = $1 FOR UPDATE', [this.#teamId]);
      const tags = await tx.query<{ tag: string; latest: number }>('SELECT tag, max(version) AS latest FROM team_components WHERE team_id = $1 GROUP BY tag', [this.#teamId]);
      const existing = tags.find((t) => t.tag === p.tag);
      if (!existing && tags.length >= MAX_TEAM_COMPONENTS) {
        throw fail(`A team keeps at most ${MAX_TEAM_COMPONENTS} components of its own: a lead can delete one it no longer uses.`, 'component.too_many', { p1: MAX_TEAM_COMPONENTS });
      }
      const next = (existing ? Number(existing.latest) : 0) + 1;
      await tx.query(`UPDATE team_components SET status = 'replaced' WHERE team_id = $1 AND tag = $2 AND status = 'pending'`, [this.#teamId, p.tag]);
      await tx.query(
        `INSERT INTO team_components (id, team_id, tag, version, spec, code, status, proposed_by) VALUES ($1, $2, $3, $4, $5::jsonb, $6, 'pending', $7)`,
        [randomUUID(), this.#teamId, p.tag, next, JSON.stringify(spec), p.code, who.userId],
      );
      return next;
    });
    await audit(this.#db, {
      organizationId: who.organizationId,
      teamId: this.#teamId,
      actorId: who.userId,
      action: 'component.propose',
      target: p.tag,
      details: { version, title: p.title, characters: p.code.length },
    });
    return { tag: p.tag, version, status: 'pending', warnings };
  }

  /** A lead approves or rejects the version waiting: an approved one is what published dashboards draw from now on. */
  async review(who: { userId: string; role: Role }, tag: string, version: number, decision: 'approve' | 'reject', note: string | undefined) {
    if (who.role !== 'lead') throw new UserError('Only a team lead reviews components.', 'forbidden', 'component.lead_only');
    const rows = await this.#db.query<{ id: string }>(
      `UPDATE team_components SET status = $4, reviewed_by = $5, reviewed_at = now(), review_note = $6
        WHERE team_id = $1 AND tag = $2 AND version = $3 AND status = 'pending' RETURNING id`,
      [this.#teamId, tag, version, decision === 'approve' ? 'approved' : 'rejected', who.userId, note?.trim().slice(0, 1000) || null],
    );
    if (!rows.length) throw fail(`<${tag}> version ${version} is not waiting for review.`, 'component.not_pending', { p1: tag, p2: version });
    return this.detail(tag);
  }

  /** Deletes a component no dashboard of the team uses, with all its versions. */
  async remove(who: { role: Role }, tag: string): Promise<void> {
    if (who.role !== 'lead') throw new UserError('Only a team lead deletes components.', 'forbidden', 'component.lead_only');
    const using = await this.#db.query<{ slug: string }>(
      `SELECT DISTINCT d.slug FROM dashboards d JOIN dashboard_versions v ON v.dashboard_id = d.id
        WHERE d.team_id = $1 AND (v.version = d.draft_version OR v.version = d.published_version) AND position($2 IN v.doc->>'html') > 0
        ORDER BY d.slug`,
      [this.#teamId, `<${tag}`],
    );
    if (using.length) {
      throw fail(`<${tag}> is used by ${using.map((u) => u.slug).join(', ')}: take it out of them first.`, 'component.in_use', { p1: tag, p2: using.map((u) => u.slug).join(', ') });
    }
    const gone = await this.#db.query('DELETE FROM team_components WHERE team_id = $1 AND tag = $2 RETURNING id', [this.#teamId, tag]);
    if (!gone.length) throw new UserError(`There is no component <${tag}> in this team.`, 'not_found', 'component.not_found', { p1: tag });
  }

  /**
   * Why a page cannot be published yet: a component of the team it uses that
   * has no approved version, or whose newest version waits for review (the
   * published page would draw the older one, not what the draft shows).
   */
  async publishProblems(html: string): Promise<string[]> {
    const used = customTagsIn(html);
    if (!used.length) return [];
    const rows = await this.#rows();
    return used.flatMap((tag) => {
      const mine = rows.filter((r) => r.tag === tag);
      const approved = mine.filter((r) => r.status === 'approved').at(-1);
      const pending = mine.find((r) => r.status === 'pending');
      if (!approved) return [`<${tag}> waits for a team lead to approve it`];
      if (pending && pending.version > approved.version) return [`a new version of <${tag}> waits for a team lead to approve it`];
      return [];
    });
  }
}
