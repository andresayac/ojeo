import { UserError } from '../errors.js';

/**
 * When a scheduled delivery goes out: every day, on weekdays (Monday to
 * Friday), one day a week or one day a month, at an hour of the team's time
 * zone. Days of the month stop at 28 so that every month has them. An alert
 * may also be checked every hour, at the start of each hour.
 */

export const FREQUENCIES = ['hourly', 'daily', 'weekdays', 'weekly', 'monthly'] as const;
export type Frequency = (typeof FREQUENCIES)[number];

export interface When {
  frequency: Frequency;
  /** 1 (Monday) to 7 (Sunday), for weekly. */
  weekday: number | null;
  /** 1 to 28, for monthly. */
  month_day: number | null;
  /** 0 to 23, in the team's time zone; 0 and unused for hourly. */
  hour: number;
}

const int = (v: unknown, min: number, max: number) => (typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : null);

/** Reads a schedule from a request: only what its frequency needs is kept. */
export function parseWhen(input: { frequency?: unknown; weekday?: unknown; month_day?: unknown; hour?: unknown }): When {
  const frequency = input.frequency;
  if (typeof frequency !== 'string' || !(FREQUENCIES as readonly string[]).includes(frequency)) {
    throw new UserError(`frequency must be one of: ${FREQUENCIES.join(', ')}.`, 'invalid', 'schedule.bad_frequency');
  }
  if (frequency === 'hourly') return { frequency, weekday: null, month_day: null, hour: 0 };
  const hour = int(input.hour, 0, 23);
  if (hour === null) throw new UserError('hour must be a whole number from 0 to 23.', 'invalid', 'schedule.bad_hour');
  const when: When = { frequency: frequency as Frequency, weekday: null, month_day: null, hour };
  if (frequency === 'weekly') {
    when.weekday = int(input.weekday, 1, 7);
    if (when.weekday === null) throw new UserError('weekday must be 1 (Monday) to 7 (Sunday).', 'invalid', 'schedule.bad_weekday');
  }
  if (frequency === 'monthly') {
    when.month_day = int(input.month_day, 1, 28);
    if (when.month_day === null) throw new UserError('month_day must be 1 to 28.', 'invalid', 'schedule.bad_month_day');
  }
  return when;
}

interface Local {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

/** The wall-clock date and time of an instant in a time zone. */
function localOf(instant: number, timeZone: string): Local {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' });
    formatters.set(timeZone, f);
  }
  const parts: Record<string, number> = {};
  for (const p of f.formatToParts(new Date(instant))) if (p.type !== 'literal') parts[p.type] = Number(p.value);
  return { year: parts['year']!, month: parts['month']!, day: parts['day']!, hour: parts['hour']! % 24, minute: parts['minute']! };
}

/**
 * The instant a wall-clock hour happens in a time zone. An hour skipped when
 * clocks go forward comes out an hour later; one repeated when they go back,
 * the first time.
 */
export function zonedInstant(year: number, month: number, day: number, hour: number, timeZone: string): Date {
  const wanted = Date.UTC(year, month - 1, day, hour);
  const wall = (t: number) => {
    const l = localOf(t, timeZone);
    return Date.UTC(l.year, l.month - 1, l.day, l.hour, l.minute);
  };
  // The zone's offset half a day before and after: one of them is the offset at that hour.
  const before = wall(wanted - 43_200_000) - (wanted - 43_200_000);
  const after = wall(wanted + 43_200_000) - (wanted + 43_200_000);
  const fits = [wanted - before, wanted - after].filter((t) => wall(t) === wanted).sort((a, b) => a - b);
  // In a gap no instant reads that hour: the offset from before the change puts it an hour later.
  return new Date(fits[0] ?? wanted - before);
}

/** Whether a delivery goes out on a calendar day. */
function dueOn(when: When, year: number, month: number, day: number): boolean {
  const weekday = ((new Date(Date.UTC(year, month - 1, day)).getUTCDay() + 6) % 7) + 1;
  switch (when.frequency) {
    case 'hourly':
    case 'daily':
      return true;
    case 'weekdays':
      return weekday <= 5;
    case 'weekly':
      return weekday === when.weekday;
    case 'monthly':
      return day === when.month_day;
  }
}

/** The next time a delivery goes out, strictly after a moment. */
export function nextRun(when: When, timeZone: string, after: Date): Date {
  if (when.frequency === 'hourly') {
    // The start of the next hour on the zone's clock (half-hour zones too); across a change of clocks, an hour later.
    const minute = Math.floor(after.getTime() / 60_000) * 60_000;
    const hourStart = minute - localOf(minute, timeZone).minute * 60_000;
    return new Date(hourStart + 3_600_000);
  }
  const start = localOf(after.getTime(), timeZone);
  for (let i = 0; i < 62; i++) {
    const d = new Date(Date.UTC(start.year, start.month - 1, start.day + i));
    const [y, m, day] = [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()];
    if (!dueOn(when, y, m, day)) continue;
    const at = zonedInstant(y, m, day, when.hour, timeZone);
    if (at.getTime() > after.getTime()) return at;
  }
  throw new Error(`No delivery time found for ${JSON.stringify(when)}`);
}
