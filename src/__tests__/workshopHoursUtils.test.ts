import { describe, expect, it } from 'vitest';
import {
  getBreakOverlap,
  getCurrentActiveBreak,
  getNetWorkingSeconds,
  getSriLankaDayEndISO,
  getSriLankaDayStartISO,
  getSriLankaTodayString,
} from '../utils/workshopHoursUtils';

describe('workshopHoursUtils', () => {
  it('calculates Asia/Colombo calendar day boundaries accurately', () => {
    expect(getSriLankaDayStartISO('2026-11-28')).toBe('2026-11-27T18:30:00.000Z');
    expect(getSriLankaDayEndISO('2026-11-28')).toBe('2026-11-28T18:29:59.999Z');
    // 2026-11-28T01:00+05:30 is still 2026-11-27 in UTC
    expect(getSriLankaTodayString(new Date('2026-11-27T19:30:00Z'))).toBe('2026-11-28');
  });

  it('detects active shift breaks strictly inside SLST break windows', () => {
    expect(getCurrentActiveBreak(new Date('2026-11-28T09:50:00+05:30'))?.name).toBe('Morning Tea');
    expect(getCurrentActiveBreak(new Date('2026-11-28T12:45:00+05:30'))?.name).toBe('Lunch Break');
    expect(getCurrentActiveBreak(new Date('2026-11-28T14:55:00+05:30'))?.name).toBe('Evening Tea');
    expect(getCurrentActiveBreak(new Date('2026-11-28T15:00:00+05:30'))).toBeNull();
  });

  it('deducts multiple overlapping breaks and computes net working seconds', () => {
    // 09:30 to 13:15 SLST spans Morning Tea (15m = 900s) + Lunch Break (30m = 1800s) = 2700s
    const start = '2026-11-28T09:30:00+05:30';
    const end = '2026-11-28T13:15:00+05:30';
    const overlap = getBreakOverlap(start, end);
    expect(overlap.breakSeconds).toBe(2700);
    expect(overlap.breakNames).toEqual(['Morning Tea', 'Lunch Break']);

    // Gross 3h45m (13500s) minus 2700s break = 10800s
    expect(getNetWorkingSeconds(start, end)).toBe(10800);
  });
});
