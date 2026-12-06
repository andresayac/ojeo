import { randomUUID } from 'node:crypto';
import type { BetaUsage } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import type { SecretBox } from '../crypto.js';
import type { Db } from '../db.js';
import { UserError } from '../errors.js';
import { metrics } from '../metrics.js';

/**
 * The assistant's settings: each organization brings its own API key (stored
 * sealed) and sets how much each team may spend per month.
 */

export const AI_MODELS = {
  'claude-opus-5-5': { label: 'Claude Opus 5.5', fallbacks: true },
  'claude-sonnet-5-5': { label: 'Claude Sonnet 5.5', fallbacks: false },
} as const;
export type AiModel = keyof typeof AI_MODELS;
export const DEFAULT_MODEL: AiModel = 'claude-opus-5-5';

/**
 * Where the assistant's model runs: Claude through Anthropic's API, or any
 * model behind an OpenAI-compatible API (OpenAI, Google Gemini, Mistral,
 * DeepSeek, OpenRouter, a local server such as Ollama), named by its address.
 */
export type AiProvider = 'anthropic' | 'openai';
export const AI_PROVIDERS: readonly AiProvider[] = ['anthropic', 'openai'];

/** What a model of another provider costs, in US dollars per million tokens; the organization says it. */
export interface ModelPrice {
  input: number;
  output: number;
}

/** A model name as the other provider writes it: gpt-…, gemini-…, mistral-large-latest, llama3.3:70b, org/model… */
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;
export const DEFAULT_TEAM_LIMIT_USD = 50;
export const MAX_LIMIT_USD = 100_000;

/** US dollars per million tokens. Cache writes cost 1.25 × input for 5 minutes and 2 × input for an hour. */
interface Price {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
}
const PRICES: Record<string, Price> = {
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 8 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1, cacheWrite5m: 2.5, cacheWrite1h: 4 },
  // Models a declined request may fall back to.
  'claude-opus-5': { input: 5, output: 25, cacheRead: 0.5, cacheWrite5m: 6.25, cacheWrite1h: 10 },
  'claude-opus-4-8': { input: 5, output: 25, cacheRead: 0.5, cacheWrite5m: 6.25, cacheWrite1h: 10 },
};
/** Unknown models are counted at the highest known price, so the limit errs on the safe side. */
const FALLBACK_PRICE: Price = { input: 5, output: 25, cacheRead: 0.5, cacheWrite5m: 6.25, cacheWrite1h: 10 };

export interface UsageCost {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  usd: number;
}

interface TokenCounts {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  cache_creation?: { ephemeral_5m_input_tokens: number; ephemeral_1h_input_tokens: number } | null;
}

function priced(model: string, u: TokenCounts, own?: ModelPrice): UsageCost {
  // Another provider's model, at the prices the organization gave (its cached input at the input price, to err safe).
  const p: Price = own ? { input: own.input, output: own.output, cacheRead: own.input, cacheWrite5m: own.input, cacheWrite1h: own.input } : (PRICES[model] ?? FALLBACK_PRICE);
  const input = u.input_tokens ?? 0;
  const output = u.output_tokens ?? 0;
  const cacheRead = u.cache_read_input_tokens ?? 0;
  const cacheWrite = u.cache_creation_input_tokens ?? 0;
  // Writes the API does not break down by duration are counted as hour-long ones, the dearer kind.
  const write5m = Math.min(u.cache_creation?.ephemeral_5m_input_tokens ?? 0, cacheWrite);
  const write1h = cacheWrite - write5m;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    usd: (input * p.input + output * p.output + cacheRead * p.cacheRead + write5m * p.cacheWrite5m + write1h * p.cacheWrite1h) / 1_000_000,
  };
}

/**
 * What one response cost. When the API reports each model attempt (for
 * example a declined request answered by a fallback model), each attempt is
 * priced at its own model's rates.
 */
export function costOf(usage: BetaUsage, model: string, own?: ModelPrice): UsageCost {
  const parts = usage.iterations?.length ? usage.iterations : null;
  if (!parts || own) return priced(model, usage, own);
  const total: UsageCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, usd: 0 };
  for (const it of parts) {
    if (!('input_tokens' in it)) continue;
    const m = 'model' in it && typeof it.model === 'string' && it.model ? it.model : model;
    const c = priced(m, it as TokenCounts);
    total.input += c.input;
    total.output += c.output;
    total.cacheRead += c.cacheRead;
    total.cacheWrite += c.cacheWrite;
    total.usd += c.usd;
  }
  return total;
}

// ---------------------------------------------------------------- settings

interface OrganizationAiRow {
  api_key_sealed: string;
  key_hint: string;
  model: string;
  team_monthly_limit_usd: number;
  updated_at: string | Date;
  provider: AiProvider;
  base_url: string | null;
  price_input: number | null;
  price_output: number | null;
}

export interface AiSettingsView {
  configured: boolean;
  key_hint: string | null;
  provider: AiProvider;
  /** The API's address, for a model of another provider. */
  base_url: string | null;
  /** The model the organization chose, as stored: it may be one the platform no longer offers. */
  model: string;
  /** The platform no longer offers that model: the assistant stops until an admin chooses another one. */
  model_retired: boolean;
  /** Prices of another provider's model, in US dollars per million tokens; null counts at the highest known price. */
  price_input: number | null;
  price_output: number | null;
  team_monthly_limit_usd: number;
  updated_at: string | null;
  models: { id: AiModel; label: string }[];
}

const MODEL_LIST = (Object.keys(AI_MODELS) as AiModel[]).map((id) => ({ id, label: AI_MODELS[id].label }));

/**
 * The id as a model the platform offers, or null when it offers no such
 * model (any more). Nothing is put in its place: a dearer or different model
 * is the organization's choice, never a silent default.
 */
export function offeredModel(value: string | null | undefined): AiModel | null {
  return value && Object.hasOwn(AI_MODELS, value) ? (value as AiModel) : null;
}

/** For people using the assistant: the organization's model is gone until an admin chooses another one. */
export function retiredModelError(model: string): UserError {
  return new UserError(
    `The assistant's model (${model}) is no longer offered. An organization admin needs to choose another one in Administration.`,
    'invalid',
    'ai.model_retired',
    { p1: model },
  );
}

/** For the admin saving the settings: the stored model is gone, so one must be chosen. */
const chooseModel = (model: string) =>
  new UserError(`The model "${model}" is no longer offered. Choose another one.`, 'invalid', 'ai.choose_model', { p1: model });

async function settingsRow(db: Db, organizationId: string): Promise<OrganizationAiRow | undefined> {
  const rows = await db.query<OrganizationAiRow>('SELECT * FROM organization_ai WHERE organization_id = $1', [organizationId]);
  return rows[0];
}

export async function readAiSettings(db: Db, organizationId: string): Promise<AiSettingsView> {
  const r = await settingsRow(db, organizationId);
  const provider = r?.provider ?? 'anthropic';
  const model = r?.model ?? DEFAULT_MODEL;
  return {
    configured: Boolean(r),
    key_hint: r?.key_hint || null,
    provider,
    base_url: r?.base_url ?? null,
    model,
    // Another provider's models are named by the organization: the platform has no list of them to retire.
    model_retired: provider === 'anthropic' && !offeredModel(model),
    price_input: r?.price_input ?? null,
    price_output: r?.price_output ?? null,
    team_monthly_limit_usd: r?.team_monthly_limit_usd ?? DEFAULT_TEAM_LIMIT_USD,
    updated_at: r ? new Date(r.updated_at).toISOString() : null,
    models: MODEL_LIST,
  };
}

/**
 * The model an organization chose, and whether it can be used (Claude's while
 * the platform offers it; another provider's always); null when it has no
 * settings. Server side, without the key.
 */
export async function organizationModel(db: Db, organizationId: string): Promise<{ chosen: string; model: string | null; provider: AiProvider } | null> {
  const rows = await db.query<{ model: string; provider: AiProvider }>('SELECT model, provider FROM organization_ai WHERE organization_id = $1', [organizationId]);
  const r = rows[0];
  if (!r) return null;
  return { chosen: r.model, model: r.provider === 'openai' ? r.model : offeredModel(r.model), provider: r.provider };
}

function checkLimit(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_LIMIT_USD) {
    throw new UserError(`The monthly limit must be a number of dollars between 0 and ${MAX_LIMIT_USD}.`, 'invalid', 'ai.bad_limit', { max: MAX_LIMIT_USD });
  }
  return Math.round(value * 100) / 100;
}

export function keyHint(key: string): string {
  return key ? `…${key.slice(-4)}` : '';
}

/** Checks the shape of a key before it is stored. Whether it works is checked with the API. */
export function checkKeyShape(key: string, provider: AiProvider = 'anthropic'): string {
  const k = key.trim();
  // Other providers' keys vary more (a local server may take any word).
  const min = provider === 'anthropic' ? 20 : 1;
  if (k.length < min || k.length > 400 || /\s/.test(k)) throw new UserError('That does not look like an API key.', 'invalid', 'ai.bad_key');
  return k;
}

/**
 * The address of an OpenAI-compatible API: http or https, without a user or
 * password in it, and never a link-local address (cloud metadata services).
 * Local servers (http://localhost:11434/v1) are fine: the organization's
 * admins choose it.
 */
export function checkBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new UserError(`Invalid address: ${value}. Example: https://api.openai.com/v1`, 'invalid', 'ai.bad_base_url', { p1: value });
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new UserError('The address must start with http:// or https://.', 'invalid', 'ai.bad_base_url', { p1: value });
  if (url.username || url.password) throw new UserError('Do not put a user or password inside the address.', 'invalid', 'ai.bad_base_url', { p1: value });
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (/^169\.254\./.test(host) || /^fe[89ab][0-9a-f]:/.test(host) || host === 'metadata.google.internal' || host === 'fd00:ec2::254') {
    throw new UserError('That address is reserved for the machine itself, not for a model API.', 'invalid', 'ai.bad_base_url', { p1: value });
  }
  return url.toString().replace(/\/+$/, '');
}

function checkPrice(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 10_000) {
    throw new UserError(`The ${name} price must be a number of dollars per million tokens between 0 and 10,000.`, 'invalid', 'ai.bad_price', { p1: name });
  }
  return value;
}

/** Saves the organization's settings. The key is only replaced when a new one is given. */
export async function saveAiSettings(
  db: Db,
  box: SecretBox,
  input: {
    organizationId: string;
    userId: string;
    apiKey?: string | undefined;
    model?: string | undefined;
    teamMonthlyLimitUsd?: unknown;
    provider?: unknown;
    baseUrl?: string | undefined;
    priceInput?: unknown;
    priceOutput?: unknown;
  },
): Promise<AiSettingsView> {
  const current = await settingsRow(db, input.organizationId);
  const provider: AiProvider = input.provider === undefined ? (current?.provider ?? 'anthropic') : AI_PROVIDERS.includes(input.provider as AiProvider) ? (input.provider as AiProvider) : (() => {
    throw new UserError(`Unknown provider "${String(input.provider)}".`, 'invalid', 'ai.bad_provider', { p1: String(input.provider) });
  })();
  const switched = Boolean(current) && current!.provider !== provider;
  const key = input.apiKey?.trim() ? checkKeyShape(input.apiKey, provider) : undefined;
  // A key belongs to its provider: changing provider needs the new one's (a local server may need none).
  if ((!current || switched) && !key && provider === 'anthropic') throw new UserError('Enter the API key.', 'invalid', 'ai.key_required');
  let model: string;
  let baseUrl: string | null = null;
  let price: ModelPrice | null = null;
  if (provider === 'anthropic') {
    model = input.model ?? (switched ? DEFAULT_MODEL : (current?.model ?? DEFAULT_MODEL));
    if (!offeredModel(model)) {
      // The model it had is gone (the form sends it back as it was): it has to choose again, whatever else changes.
      if (model === current?.model) throw chooseModel(model);
      throw new UserError(`Unknown model "${model}".`, 'invalid', 'ai.bad_model', { p1: model });
    }
  } else {
    const rawUrl = input.baseUrl ?? (switched ? undefined : (current?.base_url ?? undefined));
    if (!rawUrl?.trim()) throw new UserError('Enter the address of the API, for example https://api.openai.com/v1.', 'invalid', 'ai.base_url_required');
    baseUrl = checkBaseUrl(rawUrl);
    model = (input.model ?? (switched ? '' : (current?.model ?? ''))).trim();
    if (!MODEL_NAME.test(model)) throw new UserError('Enter the name of the model as the provider writes it, for example gpt-5.1 or llama3.3.', 'invalid', 'ai.model_name', { p1: model });
    const pin = input.priceInput === undefined ? (switched ? null : (current?.price_input ?? null)) : input.priceInput;
    const pout = input.priceOutput === undefined ? (switched ? null : (current?.price_output ?? null)) : input.priceOutput;
    if ((pin === null || pin === '') !== (pout === null || pout === '')) {
      throw new UserError('Give both prices, for input and output tokens, or neither.', 'invalid', 'ai.prices_both');
    }
    if (pin !== null && pin !== '') price = { input: checkPrice(pin, 'input'), output: checkPrice(pout, 'output') };
  }
  const limit = input.teamMonthlyLimitUsd === undefined ? (current?.team_monthly_limit_usd ?? DEFAULT_TEAM_LIMIT_USD) : checkLimit(input.teamMonthlyLimitUsd);
  const sealed = key ? box.seal(key) : current && !switched ? current.api_key_sealed : box.seal('');
  const hint = key ? keyHint(key) : current && !switched ? current.key_hint : '';
  await db.query(
    `INSERT INTO organization_ai (organization_id, api_key_sealed, key_hint, model, team_monthly_limit_usd, updated_by, updated_at, provider, base_url, price_input, price_output)
     VALUES ($1, $2, $3, $4, $5, $6, now(), $7, $8, $9, $10)
     ON CONFLICT (organization_id) DO UPDATE SET api_key_sealed = $2, key_hint = $3, model = $4,
       team_monthly_limit_usd = $5, updated_by = $6, updated_at = now(), provider = $7, base_url = $8, price_input = $9, price_output = $10`,
    [input.organizationId, sealed, hint, model, limit, input.userId, provider, baseUrl, price?.input ?? null, price?.output ?? null],
  );
  return readAiSettings(db, input.organizationId);
}

export async function removeAiKey(db: Db, organizationId: string): Promise<void> {
  await db.query('DELETE FROM organization_ai WHERE organization_id = $1', [organizationId]);
}

/** A team's own monthly limit; null follows the organization's. */
export async function setTeamAiLimit(db: Db, teamId: string, limit: unknown): Promise<void> {
  const value = limit === null ? null : checkLimit(limit);
  await db.query('UPDATE teams SET ai_monthly_limit_usd = $2 WHERE id = $1', [teamId, value]);
}

/** What the assistant needs to call the organization's model. Server side only. */
export interface AiCredentials {
  provider: AiProvider;
  apiKey: string;
  model: string;
  /** The API's address, for another provider's model. */
  baseUrl?: string;
  /** Another provider's prices, when the organization gave them. */
  price?: ModelPrice;
}

/**
 * The key and model to use for an organization, or null when it has none.
 * Server side only. A Claude model the platform no longer offers stops the
 * assistant, saying so, until an admin chooses another one.
 */
export async function aiCredentials(db: Db, box: SecretBox, organizationId: string): Promise<AiCredentials | null> {
  const r = await settingsRow(db, organizationId);
  if (!r) return null;
  if (r.provider === 'openai') {
    return {
      provider: 'openai',
      apiKey: box.open(r.api_key_sealed),
      model: r.model,
      baseUrl: r.base_url ?? '',
      ...(r.price_input !== null && r.price_output !== null ? { price: { input: r.price_input, output: r.price_output } } : {}),
    };
  }
  const model = offeredModel(r.model);
  if (!model) throw retiredModelError(r.model);
  return { provider: 'anthropic', apiKey: box.open(r.api_key_sealed), model };
}

// ---------------------------------------------------------------- usage

/** First instant of the current month in the installation's time zone ($2). */
const MONTH_START = `(date_trunc('month', now() AT TIME ZONE $2) AT TIME ZONE $2)`;

export interface TeamUsage {
  /** The organization has a key. */
  enabled: boolean;
  /** The organization's model is no longer offered: the assistant answers nothing until an admin chooses another one. */
  model_retired: boolean;
  used_usd: number;
  limit_usd: number;
  /** True when the team follows the organization's limit. */
  default_limit: boolean;
}

export async function teamUsage(db: Db, input: { teamId: string; timeZone: string }): Promise<TeamUsage> {
  const rows = await db.query<{ used: number | null; own: number | null; org: number | null; configured: boolean; model: string | null; provider: string | null }>(
    `SELECT (SELECT sum(cost_usd) FROM ai_usage WHERE team_id = t.id AND created_at >= ${MONTH_START}) AS used,
            t.ai_monthly_limit_usd AS own, a.team_monthly_limit_usd AS org, a.organization_id IS NOT NULL AS configured, a.model, a.provider
       FROM teams t LEFT JOIN organization_ai a ON a.organization_id = t.organization_id
      WHERE t.id = $1`,
    [input.teamId, input.timeZone],
  );
  const r = rows[0];
  const own = r?.own ?? null;
  return {
    enabled: Boolean(r?.configured),
    // Another provider's models are named by the organization: the platform has no list of them to retire.
    model_retired: Boolean(r?.configured) && r?.provider !== 'openai' && !offeredModel(r?.model),
    used_usd: Number(r?.used ?? 0),
    limit_usd: own ?? r?.org ?? DEFAULT_TEAM_LIMIT_USD,
    default_limit: own === null,
  };
}

/** Spending this month of every team of an organization. */
export async function organizationUsage(db: Db, input: { organizationId: string; timeZone: string }) {
  const rows = await db.query<{ slug: string; name: string; used: number | null; own: number | null }>(
    `SELECT t.slug, t.name, t.ai_monthly_limit_usd AS own,
            (SELECT sum(cost_usd) FROM ai_usage u WHERE u.team_id = t.id AND u.created_at >= ${MONTH_START}) AS used
       FROM teams t WHERE t.organization_id = $1 ORDER BY t.name`,
    [input.organizationId, input.timeZone],
  );
  return rows.map((r) => ({ team: r.slug, name: r.name, used_usd: Number(r.used ?? 0), limit_usd: r.own }));
}

export async function recordUsage(
  db: Db,
  input: { organizationId: string; teamId: string; userId: string; conversationId: string | null; model: string; cost: UsageCost },
): Promise<void> {
  metrics.aiCalls.inc({ model: input.model.slice(0, 80) });
  metrics.aiTokens.inc({ kind: 'input' }, input.cost.input);
  metrics.aiTokens.inc({ kind: 'output' }, input.cost.output);
  metrics.aiTokens.inc({ kind: 'cache_read' }, input.cost.cacheRead);
  metrics.aiTokens.inc({ kind: 'cache_write' }, input.cost.cacheWrite);
  metrics.aiCost.inc({}, input.cost.usd);
  await db.query(
    `INSERT INTO ai_usage (id, organization_id, team_id, user_id, conversation_id, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      randomUUID(),
      input.organizationId,
      input.teamId,
      input.userId,
      input.conversationId,
      input.model,
      input.cost.input,
      input.cost.output,
      input.cost.cacheRead,
      input.cost.cacheWrite,
      input.cost.usd,
    ],
  );
}
