import { z } from 'zod';
import { UserError } from './errors.js';
import { findNameParameters, findPlaceholders, type SqlDialect } from './sql-guard.js';

export const PARAM_TYPES = ['string', 'int', 'float', 'date', 'datetime', 'bool', 'string[]', 'int[]', 'float[]'] as const;
export type ParamType = (typeof PARAM_TYPES)[number];

export const ParamValue = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
  z.array(z.union([z.string(), z.number()])),
]);

export const ParamDefSchema = z.object({
  name: z
    .string()
    .regex(/^[A-Za-z_][A-Za-z0-9_]{0,62}$/, 'Use letters, digits and underscores; start with a letter or underscore'),
  type: z.enum(PARAM_TYPES),
  description: z.string().max(500).optional(),
  default: ParamValue.optional(),
  required: z.boolean().optional(),
});
export type ParamDef = z.infer<typeof ParamDefSchema>;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(:\d{2})?$/;

const TYPE_TEXT: Record<ParamType, string> = {
  string: 'a text',
  int: 'an integer',
  float: 'a number',
  date: 'a date like 2026-11-30',
  datetime: 'a date and time like 2026-11-30 14:00:00',
  bool: 'true or false',
  'string[]': 'a list of texts',
  'int[]': 'a list of integers',
  'float[]': 'a list of numbers',
};

const INTEGER = /^-?\d{1,80}$/;

/** An integer written in digits: a number when it is exact, else the digits themselves. */
function integer(digits: string): number | string {
  const n = Number(digits);
  return Number.isSafeInteger(n) ? n : digits.replace(/^(-?)0+(?=\d)/, '$1');
}

function toNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim() !== '') return Number(value);
  return undefined;
}

function validDate(value: string): boolean {
  const d = new Date(value + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(value);
}

export function coerceValue(def: ParamDef, value: unknown): unknown {
  if (value === null) return null;
  switch (def.type) {
    case 'string':
      if (typeof value === 'string') return value;
      if (typeof value === 'number') return String(value);
      break;
    case 'int': {
      // Beyond 2^53 a number loses digits: such integers pass as their digits, which both databases bind exactly.
      if (typeof value === 'string' && INTEGER.test(value.trim())) return integer(value.trim());
      if (typeof value === 'number' && Number.isInteger(value)) return value;
      break;
    }
    case 'float': {
      const n = toNumber(value);
      if (n !== undefined && Number.isFinite(n)) return n;
      break;
    }
    case 'bool':
      if (typeof value === 'boolean') return value;
      if (value === 'true' || value === 'false') return value === 'true';
      break;
    case 'date':
      if (typeof value === 'string' && DATE.test(value) && validDate(value)) return value;
      break;
    case 'datetime':
      if (typeof value === 'string') {
        const m = DATETIME.exec(value);
        if (m && validDate(m[1]!)) return `${m[1]} ${m[2]}${m[3] ?? ':00'}`;
      }
      break;
    case 'string[]':
      if (Array.isArray(value) && value.every((v) => typeof v === 'string')) return value;
      break;
    case 'int[]':
      if (Array.isArray(value) && value.every((v) => Number.isInteger(v) || (typeof v === 'string' && INTEGER.test(v)))) {
        return value.map((v) => (typeof v === 'string' ? integer(v) : v));
      }
      break;
    case 'float[]':
      if (Array.isArray(value) && value.every((v) => typeof v === 'number' && Number.isFinite(v))) return value;
      break;
  }
  throw new UserError(`Parameter "${def.name}" must be ${TYPE_TEXT[def.type]}; got ${JSON.stringify(value)}.`);
}

/** Values to bind for a dataset: given values, else defaults; unknown names are rejected. */
export function resolveParams(defs: readonly ParamDef[], given: Record<string, unknown> = {}): Record<string, unknown> {
  const known = new Set(defs.map((d) => d.name));
  for (const key of Object.keys(given)) {
    if (!known.has(key)) {
      throw new UserError(
        `Unknown parameter "${key}". This dataset accepts: ${[...known].join(', ') || 'no parameters'}.`,
      );
    }
  }
  const out: Record<string, unknown> = {};
  for (const def of defs) {
    const value = Object.hasOwn(given, def.name) ? given[def.name] : def.default;
    if (value === undefined) {
      if (def.required === false) {
        out[def.name] = null;
        continue;
      }
      throw new UserError(`Missing parameter "${def.name}" (${TYPE_TEXT[def.type]}).`);
    }
    out[def.name] = coerceValue(def, value);
  }
  return out;
}

/**
 * Every {name:Type} in the SQL must be declared, and every declared parameter
 * used. A parameter only carries a value: a declared one written with a type
 * such as Identifier (the name of a table or database) is refused.
 */
export function checkParamDefs(sql: string, defs: readonly ParamDef[], dialect: SqlDialect = 'clickhouse'): void {
  const seen = new Set<string>();
  for (const d of defs) {
    if (seen.has(d.name)) throw new UserError(`Parameter "${d.name}" is declared twice.`);
    seen.add(d.name);
  }
  // (ClickHouse's read-only check refuses them anywhere; in DuckDB, {a: x} is also a struct, so only declared names count.)
  for (const { name, type } of findNameParameters(sql, dialect)) {
    if (seen.has(name)) {
      throw new UserError(
        `The SQL uses {${name}:${type}}, but a parameter can only carry a value (String, Int64, Float64, Decimal, Date, DateTime, Bool, UUID, or these in Nullable(…) or Array(…)), never the name of a table, column or database. Write names in the SQL itself.`,
      );
    }
  }
  const placeholders = findPlaceholders(sql, dialect);
  for (const [name, type] of placeholders) {
    if (!seen.has(name)) {
      throw new UserError(
        `The SQL uses {${name}:${type}} but "${name}" is not declared in parameters. Declare it with a type (${PARAM_TYPES.join(', ')}).`,
      );
    }
  }
  for (const d of defs) {
    if (!placeholders.has(d.name)) {
      throw new UserError(
        `Parameter "${d.name}" is declared but the SQL never uses it. Write {${d.name}:Type} where its value goes, or remove it.`,
      );
    }
  }
}
