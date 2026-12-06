import type { BetaTool } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { z } from 'zod';
import type { Db } from '../db.js';
import type { Look } from '../shared/template.js';
import { ANALYSIS_TOOLS } from './analysis.js';
import { CHAT_SYSTEM_PROMPT } from './prompt.js';

/**
 * The creation wizard: a dashboard is created in steps (how to start, where
 * the data comes from, look and format) and ends in a draft the assistant
 * builds. Before building, the assistant explains its plan in plain words
 * (where the data comes from, what it counts, which filters, what it did not
 * find) and the person corrects it. Afterwards the same conversation goes on
 * next to the draft, to change it by talking.
 */

export const WIZARD_PHASES = ['propose', 'plan', 'build'] as const;
export type WizardPhase = (typeof WIZARD_PHASES)[number];

/** How a person starts: describing it, with a report they already receive, from a template, or exploring the data. */
export const STARTS = ['describe', 'report', 'template', 'explore'] as const;
export type Start = (typeof STARTS)[number];

/** Layouts to start from when the team has no dashboard to copy. */
export const STARTERS = {
  overview:
    'Key figures and their trend: a row of three to five key figures with their change against the previous period, a line chart of the main figure by day, and a table that breaks the figures down by the main dimension.',
  funnel:
    'A funnel: the stages from the first contact to the final result with the conversion between stages, then the same funnel by the main dimension (campaign, channel or brand) in a table.',
  ranking:
    'A ranking: the best and the worst items of one dimension by the main figure, as a bar chart of the top 10 and a table with every item and its other figures.',
  review:
    'A periodic review as a visual analysis (format report): what happened in the period in two sentences, the main figures against the previous period, what moved the result, and what to watch next.',
  highlights:
    'The highlights of the period as an animated summary (format short): a first scene with what it covers and the period, a scene for each of the three or four key figures against the previous period, one with the main trend as a small chart, and a last scene with the conclusion.',
} as const;
export type Starter = keyof typeof STARTERS;
export const STARTER_NAMES = Object.keys(STARTERS) as [Starter, ...Starter[]];

/** What the plan and proposal steps may use: reading the team's data, and the format of dashboards. */
export const PLANNING_TOOLS = new Set([...ANALYSIS_TOOLS, 'get_dashboard_guide', 'list_components', 'get_shared_template']);
/** Spending, steps and time for one plan or one set of proposals. */
export const PLANNING_BUDGET = { steps: 16, usd: 1.2, seconds: 300 };

export const SUBMIT_PLAN = 'submit_plan';
export const SUBMIT_PROPOSALS = 'submit_proposals';

const DatasetName = z.string().regex(/^[a-z][a-z0-9_]{0,62}$/);

export const PlanSchema = z.object({
  title: z.string().trim().min(1).max(120).describe('Title of the dashboard.'),
  summary: z.string().trim().min(1).max(700).describe('What the dashboard will show and what for, in one or two plain sentences.'),
  sources: z
    .array(
      z.object({
        dataset: DatasetName.describe('Name of the dataset: a saved one, or the new one you will save.'),
        status: z.enum(['existing', 'new']).describe('existing: a saved dataset of the team, used as it is. new: one you will save, with its SQL in sql.'),
        reads: z.string().trim().min(1).max(400).describe('Where its data comes from, in plain words: which tables, and from which connection.'),
        counts: z.string().trim().min(1).max(500).describe('What it counts or adds up and the rules that matter (which rows are left in or out), in plain words.'),
        sql: z.string().max(20_000).describe('A new dataset: the SQL you will save, tested with run_query. Empty for a saved one.'),
      }),
    )
    .min(1)
    .max(10),
  measures: z
    .array(z.object({ name: z.string().trim().min(1).max(80), definition: z.string().trim().min(1).max(400) }))
    .max(14)
    .describe('The figures the page will show and how each one is calculated, in plain words.'),
  filters: z
    .array(
      z.object({
        label: z.string().trim().min(1).max(60),
        kind: z.enum(['date_range', 'list']),
        default: z.string().max(80).describe('The default value or period, in plain words. Empty if none.'),
      }),
    )
    .max(6),
  blocks: z
    .array(z.object({ name: z.string().trim().min(1).max(60), shows: z.string().trim().min(1).max(300) }))
    .min(1)
    .max(16)
    .describe('The blocks of the page in order, and what each one shows.'),
  not_found: z
    .array(z.string().trim().min(1).max(400))
    .max(8)
    .describe('Only what was asked for (or what the attached report shows) that the data does not have, and what you will do instead. Not notes on how you will build it: those go in sources or assumptions.'),
  assumptions: z.array(z.string().trim().min(1).max(300)).max(10).describe('What you assumed that the person should check.'),
  questions: z
    .array(z.string().trim().min(1).max(300))
    .max(3)
    .describe('Questions whose answers would change the plan, each with the default you will use if the person goes on without answering. Empty if none.'),
});
export type Plan = z.infer<typeof PlanSchema>;

/** A plan as the web app shows it: saved datasets carry their certification and their query, from the catalog. */
export type PlanView = Omit<Plan, 'sources'> & { sources: (Plan['sources'][number] & { certified: boolean })[] };

export const ProposalsSchema = z.object({
  proposals: z
    .array(
      z.object({
        title: z.string().trim().min(1).max(120),
        pitch: z.string().trim().min(1).max(500).describe('What it shows and what someone would use it for, in one or two sentences.'),
        uses: z.array(z.string().trim().min(1).max(120)).min(1).max(6).describe('The datasets or tables it would read.'),
      }),
    )
    .min(2)
    .max(4),
});
export type Proposals = z.infer<typeof ProposalsSchema>['proposals'];

function inputSchema(schema: z.ZodType): BetaTool['input_schema'] {
  const json = z.toJSONSchema(schema) as Record<string, unknown>;
  delete json['$schema'];
  return json as BetaTool['input_schema'];
}

/** Delivers the plan to the person. Handled by the platform, not by MCP. */
export const SUBMIT_PLAN_TOOL: BetaTool = {
  name: SUBMIT_PLAN,
  description:
    'Creation wizard, plan step: show the person, in plain words, where the data of the new dashboard will come from, what it will count, which filters and blocks it will have, what you did not find and what you assumed. The person reads it and corrects it before you build. Call it once per plan; after a correction, call it again with the whole plan.',
  input_schema: inputSchema(PlanSchema),
  eager_input_streaming: true,
};

/** Delivers dashboard ideas to the person. Handled by the platform, not by MCP. */
export const SUBMIT_PROPOSALS_TOOL: BetaTool = {
  name: SUBMIT_PROPOSALS,
  description: "Creation wizard, explore step: offer the person two to four dashboards the team's data supports, the most useful first. The person picks one.",
  input_schema: inputSchema(ProposalsSchema),
  eager_input_streaming: true,
};

export const CREATE_SYSTEM_PROMPT = `${CHAT_SYSTEM_PROMPT}

The creation wizard:
This conversation started in the creation wizard, where a person creates a dashboard in steps: how to start (describe it, attach a report they already receive, start from a template, or explore the team's data), where the data comes from, and the look. The context messages say the step.
- propose: look at the team's data and call submit_proposals. Read only.
- plan: work out where the data will come from and call submit_plan. Read only: do not save datasets or dashboards in this step. Prefer certified datasets, then other saved ones; plan a new dataset only when none fits, and test its SQL with run_query before you put it in the plan. Write the plan for someone who does not read SQL: where the data comes from, what each figure counts and which rows it leaves out, the filters, and what you did not find. When the person corrects it, call submit_plan again with the whole corrected plan.
- build: the person approved your last plan, with the corrections in their messages since. Build it without asking: save each new dataset of the plan, then save the dashboard once, with the look the context gives and the plan's assumptions (plus any you make while building) in "assumptions". If something does not work as planned, adapt and add it to the assumptions. When you have view_dashboard, look at the draft once after saving it (and, when the person attached a report, compare it with that) and fix what looks wrong with edit_dashboard_block. Then say in two or three lines what you built.
After the draft exists, the person keeps talking with you next to it: work as usual.`;

/** The wizard's choices for one turn, as the server checked them. */
export interface WizardContext {
  phase: WizardPhase;
  start?: Start | undefined;
  /** A connection of the team, by name. */
  connection?: string | undefined;
  /** A dashboard of the team, a template another team shared with it, or one of the common layouts. */
  template?: { dashboard: string; title: string; note?: string } | { shared: string; title: string; team: string } | { starter: Starter } | undefined;
  look?: Look | undefined;
  /** False for viewers: they cannot save datasets, so plans use saved ones only. */
  canSaveDatasets: boolean;
}

/** The wizard's lines of the context message. */
export function wizardLines(w: WizardContext): string[] {
  const lines = [`- Creation wizard, step: ${w.phase}${w.start ? ` (the person started by: ${w.start})` : ''}.`];
  if (w.connection) lines.push(`- Data: use only the connection "${w.connection}" (its tables and the datasets saved on it).`);
  if (!w.canSaveDatasets) lines.push('- This person cannot save datasets (viewer role): plan and build only with saved datasets.');
  if (w.template && 'dashboard' in w.template) {
    lines.push(
      `- Template: the team's dashboard "${w.template.dashboard}" (title ${JSON.stringify(w.template.title)}). Read it with get_dashboard and keep its layout, blocks and components, with the data of this plan.`,
    );
    // Offered as a template with what it is good for: the person who offered it wrote it.
    if (w.template.note) lines.push(`- What the team says the template is good for: ${JSON.stringify(w.template.note)}`);
  } else if (w.template && 'shared' in w.template) {
    lines.push(
      `- Template: "${w.template.title}", which the team ${JSON.stringify(w.template.team)} shared with this team. Read it with get_shared_template (id "${w.template.shared}") and keep its layout, blocks, components and filters, with this team's data from the plan: its data sources name the other team's datasets, which do not exist here, so plan this team's own (its description of each says what it held).`,
    );
  } else if (w.template) {
    lines.push(`- Template: ${STARTERS[w.template.starter]}`);
  }
  if (w.start === 'report' && w.phase === 'plan') {
    lines.push('- The person attached a report they already receive: rebuild what it shows with the team\'s data, and list in not_found what the data does not have.');
  }
  if (w.phase === 'propose') {
    lines.push('- Look at the team\'s data (get_workspace and list_datasets first) and call submit_proposals. Read only. Do not write a message after it.');
  } else if (w.phase === 'plan') {
    lines.push('- Call submit_plan. Read only: do not save anything yet. Do not write a message after it: the plan is shown to the person.');
  } else {
    const look = w.look && Object.keys(w.look).length ? JSON.stringify(w.look) : '{} (the defaults)';
    lines.push(
      `- Build the plan now. Read get_dashboard_guide and list_components, save the new datasets, then save_dashboard once with "look": ${look} and "assumptions". Name the dashboard with a short slug from its title.`,
    );
  }
  return lines;
}

/** Problems that make a plan unusable, for the model to fix; empty when it is fine. */
export async function planProblems(db: Db, teamId: string, plan: Plan, canSaveDatasets: boolean): Promise<string[]> {
  const saved = await savedDatasets(db, teamId);
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const s of plan.sources) {
    if (seen.has(s.dataset)) problems.push(`sources: "${s.dataset}" is listed twice.`);
    seen.add(s.dataset);
    if (s.status === 'existing' && !saved.has(s.dataset)) {
      problems.push(`sources: there is no saved dataset "${s.dataset}". Mark it new with its SQL, or use a saved one: ${[...saved.keys()].join(', ') || 'none yet'}.`);
    }
    if (s.status === 'new') {
      if (!canSaveDatasets) problems.push(`sources: "${s.dataset}" is new, but this person cannot save datasets. Use saved datasets only.`);
      if (saved.has(s.dataset)) problems.push(`sources: a dataset named "${s.dataset}" is already saved. Use it (status existing) or give the new one another name.`);
      if (!s.sql.trim()) problems.push(`sources: "${s.dataset}" is new: put the SQL you will save in sql.`);
    }
  }
  return problems;
}

/** The plan with what the catalog says about saved datasets: certified or not, and their query. */
export async function planView(db: Db, teamId: string, plan: Plan): Promise<PlanView> {
  const saved = await savedDatasets(db, teamId);
  return {
    ...plan,
    sources: plan.sources.map((s) => {
      const known = s.status === 'existing' ? saved.get(s.dataset) : undefined;
      return known ? { ...s, sql: known.sql, certified: known.certified } : { ...s, certified: false };
    }),
  };
}

async function savedDatasets(db: Db, teamId: string): Promise<Map<string, { sql: string; certified: boolean }>> {
  const rows = await db.query<{ name: string; sql: string; certified: boolean }>(
    'SELECT name, sql, certified_at IS NOT NULL AS certified FROM datasets WHERE team_id = $1',
    [teamId],
  );
  return new Map(rows.map((r) => [r.name, { sql: r.sql, certified: Boolean(r.certified) }]));
}
