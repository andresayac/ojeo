import { describe, expect, it } from 'vitest';
import { nextRun, parseWhen, zonedInstant, type When } from '../src/schedules/when.js';

/** When a scheduled delivery goes out, in the team's time zone. */

const when = (over: Partial<When>): When => ({ frequency: 'daily', weekday: null, month_day: null, hour: 8, ...over });
const next = (w: Partial<When>, timeZone: string, after: string) => nextRun(when(w), timeZone, new Date(after)).toISOString();

describe('the next delivery', () => {
  it('comes at the hour of the team’s time zone, later today or on the next day it is due', () => {
    // Saturday 5 December 2026, 11:00 in Madrid.
    expect(next({}, 'Europe/Madrid', '2026-12-05T10:00:00Z')).toBe('2026-12-06T07:00:00.000Z');
    expect(next({ hour: 18 }, 'Europe/Madrid', '2026-12-05T10:00:00Z')).toBe('2026-12-05T17:00:00.000Z');
    // Exactly at the hour is not "after": the next one.
    expect(next({ hour: 11 }, 'Europe/Madrid', '2026-12-05T10:00:00Z')).toBe('2026-12-06T10:00:00.000Z');
  });

  it('skips the weekend on weekdays, and finds the day of the week or of the month', () => {
    expect(next({ frequency: 'weekdays', hour: 7 }, 'America/Bogota', '2026-12-05T10:00:00Z')).toBe('2026-12-07T12:00:00.000Z');
    expect(next({ frequency: 'weekly', weekday: 1 }, 'Europe/Madrid', '2026-12-05T10:00:00Z')).toBe('2026-12-07T07:00:00.000Z');
    expect(next({ frequency: 'weekly', weekday: 6, hour: 12 }, 'Europe/Madrid', '2026-12-05T10:00:00Z')).toBe('2026-12-05T11:00:00.000Z');
    expect(next({ frequency: 'monthly', month_day: 1, hour: 9 }, 'UTC', '2026-12-05T10:00:00Z')).toBe('2027-01-01T09:00:00.000Z');
    expect(next({ frequency: 'monthly', month_day: 28, hour: 9 }, 'UTC', '2027-01-29T00:00:00Z')).toBe('2027-02-28T09:00:00.000Z');
  });

  it('keeps the wall-clock hour across a change of clocks', () => {
    expect(zonedInstant(2027, 1, 15, 8, 'Europe/Madrid').toISOString()).toBe('2027-01-15T07:00:00.000Z');
    expect(zonedInstant(2027, 7, 1, 8, 'Europe/Madrid').toISOString()).toBe('2027-07-01T06:00:00.000Z');
    // 2:00 does not happen when clocks go forward: an hour later.
    expect(zonedInstant(2027, 3, 28, 2, 'Europe/Madrid').toISOString()).toBe('2027-03-28T01:00:00.000Z');
    // 2:00 happens twice when they go back: the first time.
    expect(zonedInstant(2027, 10, 31, 2, 'Europe/Madrid').toISOString()).toBe('2027-10-31T00:00:00.000Z');
  });

  it('comes at the start of the next hour for an alert checked every hour, on the zone’s clock', () => {
    const hourly = { frequency: 'hourly' as const, hour: 0 };
    expect(next(hourly, 'Europe/Madrid', '2026-12-05T10:20:00Z')).toBe('2026-12-05T11:00:00.000Z');
    // Exactly at the hour is not "after".
    expect(next(hourly, 'Europe/Madrid', '2026-12-05T10:00:00Z')).toBe('2026-12-05T11:00:00.000Z');
    // Where the clock is half an hour off UTC, its hours start at half past.
    expect(next(hourly, 'Asia/Kolkata', '2026-12-05T10:20:00Z')).toBe('2026-12-05T10:30:00.000Z');
    // Across a change of clocks, an hour of real time.
    expect(next(hourly, 'Europe/Madrid', '2027-03-28T00:59:00Z')).toBe('2027-03-28T01:00:00.000Z');
    expect(next(hourly, 'Europe/Madrid', '2027-03-28T01:00:00Z')).toBe('2027-03-28T02:00:00.000Z');
  });
});

describe('a schedule from a request', () => {
  it('keeps only what its frequency needs and refuses what does not fit', () => {
    expect(parseWhen({ frequency: 'daily', hour: 8, weekday: 3 })).toEqual(when({}));
    expect(parseWhen({ frequency: 'weekly', hour: 0, weekday: 7 })).toEqual(when({ frequency: 'weekly', hour: 0, weekday: 7 }));
    // Every hour needs no hour.
    expect(parseWhen({ frequency: 'hourly', hour: 8, weekday: 2 })).toEqual(when({ frequency: 'hourly', hour: 0 }));
    expect(() => parseWhen({ frequency: 'twice', hour: 8 })).toThrow(/frequency must be/);
    expect(() => parseWhen({ frequency: 'daily', hour: 24 })).toThrow(/hour must be/);
    expect(() => parseWhen({ frequency: 'weekly', hour: 8 })).toThrow(/weekday must be/);
    expect(() => parseWhen({ frequency: 'monthly', hour: 8, month_day: 31 })).toThrow(/month_day must be/);
  });
});
