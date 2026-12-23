import { addDays } from '../tools/analytics.js';

export interface Period {
  startDate: string;
  endDate: string;
}

const DAY_MS = 86_400_000;

/** Number of days in the period, both ends included. */
export function daysIn(p: Period): number {
  return Math.round((Date.parse(`${p.endDate}T00:00:00Z`) - Date.parse(`${p.startDate}T00:00:00Z`)) / DAY_MS) + 1;
}

/** The period of the same length that ends the day before this one starts. */
export function previousPeriod(p: Period): Period {
  const endDate = addDays(p.startDate, -1);
  return { startDate: addDays(endDate, -(daysIn(p) - 1)), endDate };
}

/** The same period 52 weeks earlier, so weekdays line up. */
export function yearBefore(p: Period): Period {
  return { startDate: addDays(p.startDate, -364), endDate: addDays(p.endDate, -364) };
}

export function label(p: Period): string {
  return `${p.startDate} to ${p.endDate}`;
}
