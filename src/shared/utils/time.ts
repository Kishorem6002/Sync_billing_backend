import { IST_OFFSET_MINUTES } from "../config/constants";

export interface CalendarDate {
  year: number;
  month: number; // 1-12
  day: number;
}

/** Calendar date in India (IST) for an instant. */
export function istCalendarDate(instant: Date): CalendarDate {
  const shifted = new Date(instant.getTime() + IST_OFFSET_MINUTES * 60_000);
  return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1, day: shifted.getUTCDate() };
}

/** A Date at UTC midnight carrying an IST calendar date, for Postgres DATE columns. */
export function istDateOnly(instant: Date): Date {
  const { year, month, day } = istCalendarDate(instant);
  return new Date(Date.UTC(year, month - 1, day));
}

export interface FinancialYear {
  startYear: number;
  /** e.g. "2627" for 2026-27 */
  code: string;
  start: Date; // 1 April, as DATE
  end: Date; // 31 March, as DATE
}

/** Indian financial year (1 April – 31 March) of an instant, evaluated in IST. */
export function financialYearOf(instant: Date): FinancialYear {
  const { year, month } = istCalendarDate(instant);
  return financialYearStarting(month >= 4 ? year : year - 1);
}

export function financialYearStarting(startYear: number): FinancialYear {
  const yy = (n: number) => String(n % 100).padStart(2, "0");
  return {
    startYear,
    code: `${yy(startYear)}${yy(startYear + 1)}`,
    start: new Date(Date.UTC(startYear, 3, 1)),
    end: new Date(Date.UTC(startYear + 1, 2, 31)),
  };
}

export function parseFyCode(code: string): FinancialYear {
  if (!/^\d{4}$/.test(code)) throw new RangeError(`Invalid FY code ${code}`);
  const start = 2000 + Number(code.slice(0, 2));
  const fy = financialYearStarting(start);
  if (fy.code !== code) throw new RangeError(`Invalid FY code ${code}`);
  return fy;
}

export const toIsoDate = (d: Date) => d.toISOString().slice(0, 10);
