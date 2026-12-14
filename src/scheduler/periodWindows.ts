import { Language, PeriodicSummaryPeriod } from '../config/schema.js';
import { PeriodBucketSpec } from '../storage/statsRepo.js';

export interface ZonedDateParts {
  year: number;
  month: number; // 1..12
  day: number; // 1..31
  hour: number; // 0..23
  minute: number; // 0..59
  second: number; // 0..59
  /** 1 = Monday .. 7 = Sunday */
  isoWeekday: number;
}

export interface PeriodWindow {
  period: PeriodicSummaryPeriod;
  periodKey: string;
  startMs: number;
  endMs: number;
  prevStartMs: number;
  prevEndMs: number;
  /** Local date bounds (inclusive start, inclusive end) for clean locale formatting */
  startDate: { year: number; month: number; day: number };
  endDateInclusive: { year: number; month: number; day: number };
  /** Quarter number 1..4 when period === 'quarterly' */
  quarter?: number;
  chartBuckets: PeriodBucketSpec[];
}

function safeTimezone(tz: string): string {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date(0));
    return tz;
  } catch {
    return 'UTC';
  }
}

export function getZonedParts(date: Date, timezone: string): ZonedDateParts {
  const tz = safeTimezone(timezone);
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    weekday: 'short',
    hourCycle: 'h23'
  });
  const map: Record<string, string> = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== 'literal') map[part.type] = part.value;
  }
  const weekdayMap: Record<string, number> = {
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
    Sun: 7
  };
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(map.hour) % 24,
    minute: Number(map.minute),
    second: Number(map.second),
    isoWeekday: weekdayMap[map.weekday] || 1
  };
}

/**
 * Converts a wall-clock local date/time in `timezone` into a UTC epoch ms timestamp.
 * Handles DST transitions accurately via two-pass offset convergence.
 */
export function zonedDateTimeToUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timezone: string
): number {
  const tz = safeTimezone(timezone);
  const targetUtcGuess = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let candidate = targetUtcGuess;

  for (let i = 0; i < 3; i++) {
    const actual = getZonedParts(new Date(candidate), tz);
    const actualAsUtc = Date.UTC(
      actual.year,
      actual.month - 1,
      actual.day,
      actual.hour,
      actual.minute,
      actual.second,
      0
    );
    const diff = targetUtcGuess - actualAsUtc;
    if (diff === 0) break;
    candidate += diff;
  }
  return candidate;
}

function addCalendarDays(
  year: number,
  month: number,
  day: number,
  deltaDays: number
): { year: number; month: number; day: number } {
  const d = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate()
  };
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

const WEEKDAY_SHORT: Record<Language, string[]> = {
  EN: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
  ES: ['Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom']
};

const MONTH_SHORT: Record<Language, string[]> = {
  EN: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
  ES: ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic']
};

const MONTH_LONG: Record<Language, string[]> = {
  EN: [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'
  ],
  ES: [
    'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
    'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'
  ]
};

/**
 * Returns the most recently completed calendar-aligned period relative to `now` in `timezone`:
 * - weekly: previous Mon 00:00 .. Sun 23:59:59.999
 * - monthly: previous calendar month
 * - quarterly: previous calendar quarter (Q1–Q4)
 */
export function getCompletedPeriodWindow(
  period: PeriodicSummaryPeriod,
  timezone: string,
  language: Language = 'EN',
  now = new Date()
): PeriodWindow {
  const tz = safeTimezone(timezone);
  const local = getZonedParts(now, tz);

  if (period === 'weekly') {
    const thisMonday = addCalendarDays(local.year, local.month, local.day, -(local.isoWeekday - 1));
    const prevMonday = addCalendarDays(thisMonday.year, thisMonday.month, thisMonday.day, -7);
    const prevPrevMonday = addCalendarDays(prevMonday.year, prevMonday.month, prevMonday.day, -7);
    const endInclusive = addCalendarDays(thisMonday.year, thisMonday.month, thisMonday.day, -1);

    const startMs = zonedDateTimeToUtcMs(prevMonday.year, prevMonday.month, prevMonday.day, 0, 0, tz);
    const endMs = zonedDateTimeToUtcMs(thisMonday.year, thisMonday.month, thisMonday.day, 0, 0, tz);
    const prevStartMs = zonedDateTimeToUtcMs(
      prevPrevMonday.year,
      prevPrevMonday.month,
      prevPrevMonday.day,
      0,
      0,
      tz
    );

    const chartBuckets: PeriodBucketSpec[] = [];
    const labels = WEEKDAY_SHORT[language] || WEEKDAY_SHORT.EN;
    for (let i = 0; i < 7; i++) {
      const bStart = addCalendarDays(prevMonday.year, prevMonday.month, prevMonday.day, i);
      const bEnd = addCalendarDays(prevMonday.year, prevMonday.month, prevMonday.day, i + 1);
      chartBuckets.push({
        label: labels[i],
        startMs: zonedDateTimeToUtcMs(bStart.year, bStart.month, bStart.day, 0, 0, tz),
        endMs: zonedDateTimeToUtcMs(bEnd.year, bEnd.month, bEnd.day, 0, 0, tz)
      });
    }

    return {
      period,
      periodKey: `W-${prevMonday.year}-${pad2(prevMonday.month)}-${pad2(prevMonday.day)}`,
      startMs,
      endMs,
      prevStartMs,
      prevEndMs: startMs,
      startDate: prevMonday,
      endDateInclusive: endInclusive,
      chartBuckets
    };
  }

  if (period === 'monthly') {
    const startYear = local.month === 1 ? local.year - 1 : local.year;
    const startMonth = local.month === 1 ? 12 : local.month - 1;
    const prevYear = startMonth === 1 ? startYear - 1 : startYear;
    const prevMonth = startMonth === 1 ? 12 : startMonth - 1;
    const lastDay = daysInMonth(startYear, startMonth);

    const startMs = zonedDateTimeToUtcMs(startYear, startMonth, 1, 0, 0, tz);
    const endMs = zonedDateTimeToUtcMs(local.year, local.month, 1, 0, 0, tz);
    const prevStartMs = zonedDateTimeToUtcMs(prevYear, prevMonth, 1, 0, 0, tz);

    // Group the calendar month into 4–5 clean 7-day spans (1–7, 8–14, 15–21, 22–28, 29–end)
    const chartBuckets: PeriodBucketSpec[] = [];
    for (let d = 1; d <= lastDay; d += 7) {
      const spanEndDay = Math.min(d + 6, lastDay);
      const next = spanEndDay === lastDay
        ? { year: local.year, month: local.month, day: 1 }
        : { year: startYear, month: startMonth, day: spanEndDay + 1 };
      chartBuckets.push({
        label: d === spanEndDay ? `${d}` : `${d}-${spanEndDay}`,
        startMs: zonedDateTimeToUtcMs(startYear, startMonth, d, 0, 0, tz),
        endMs: zonedDateTimeToUtcMs(next.year, next.month, next.day, 0, 0, tz)
      });
    }

    return {
      period,
      periodKey: `M-${startYear}-${pad2(startMonth)}`,
      startMs,
      endMs,
      prevStartMs,
      prevEndMs: startMs,
      startDate: { year: startYear, month: startMonth, day: 1 },
      endDateInclusive: { year: startYear, month: startMonth, day: lastDay },
      chartBuckets
    };
  }

  // quarterly
  const currentQuarter = Math.floor((local.month - 1) / 3) + 1;
  const completedQuarter = currentQuarter === 1 ? 4 : currentQuarter - 1;
  const completedYear = currentQuarter === 1 ? local.year - 1 : local.year;
  const startMonth = (completedQuarter - 1) * 3 + 1;
  const endMonth = startMonth + 2;
  const endExclusiveYear = completedQuarter === 4 ? completedYear + 1 : completedYear;
  const endExclusiveMonth = completedQuarter === 4 ? 1 : startMonth + 3;

  const prevQuarter = completedQuarter === 1 ? 4 : completedQuarter - 1;
  const prevYear = completedQuarter === 1 ? completedYear - 1 : completedYear;
  const prevStartMonth = (prevQuarter - 1) * 3 + 1;

  const startMs = zonedDateTimeToUtcMs(completedYear, startMonth, 1, 0, 0, tz);
  const endMs = zonedDateTimeToUtcMs(endExclusiveYear, endExclusiveMonth, 1, 0, 0, tz);
  const prevStartMs = zonedDateTimeToUtcMs(prevYear, prevStartMonth, 1, 0, 0, tz);

  const monthNames = MONTH_SHORT[language] || MONTH_SHORT.EN;
  const chartBuckets: PeriodBucketSpec[] = [];
  for (let i = 0; i < 3; i++) {
    const m = startMonth + i;
    const nextM = m === 12 ? 1 : m + 1;
    const nextY = m === 12 ? completedYear + 1 : completedYear;
    chartBuckets.push({
      label: monthNames[m - 1],
      startMs: zonedDateTimeToUtcMs(completedYear, m, 1, 0, 0, tz),
      endMs: zonedDateTimeToUtcMs(nextY, nextM, 1, 0, 0, tz)
    });
  }

  return {
    period,
    periodKey: `Q-${completedYear}-Q${completedQuarter}`,
    startMs,
    endMs,
    prevStartMs,
    prevEndMs: startMs,
    startDate: { year: completedYear, month: startMonth, day: 1 },
    endDateInclusive: { year: completedYear, month: endMonth, day: daysInMonth(completedYear, endMonth) },
    quarter: completedQuarter,
    chartBuckets
  };
}

export function formatPeriodDateRange(window: PeriodWindow, language: Language): string {
  const monthsShort = MONTH_SHORT[language] || MONTH_SHORT.EN;
  const monthsLong = MONTH_LONG[language] || MONTH_LONG.EN;

  if (window.period === 'monthly') {
    return `${monthsLong[window.startDate.month - 1]} ${window.startDate.year}`;
  }

  if (window.period === 'quarterly') {
    const m1 = monthsShort[window.startDate.month - 1];
    const m3 = monthsShort[window.endDateInclusive.month - 1];
    return `Q${window.quarter} ${window.startDate.year} (${m1}–${m3})`;
  }

  // weekly
  const s = window.startDate;
  const e = window.endDateInclusive;
  const sm = monthsShort[s.month - 1];
  const em = monthsShort[e.month - 1];
  if (s.year !== e.year) {
    return `${sm} ${s.day}, ${s.year} – ${em} ${e.day}, ${e.year}`;
  }
  if (s.month !== e.month) {
    return `${sm} ${s.day} – ${em} ${e.day}, ${e.year}`;
  }
  return `${sm} ${s.day}–${e.day}, ${e.year}`;
}

export function formatMonthYear(tsMs: number, language: Language, timezone = 'UTC'): string {
  const parts = getZonedParts(new Date(tsMs), timezone);
  const monthsShort = MONTH_SHORT[language] || MONTH_SHORT.EN;
  return `${monthsShort[parts.month - 1]} ${parts.year}`;
}

/**
 * Returns the UTC timestamp when a completed period becomes eligible to send
 * (e.g. Monday at `HH:MM` for weekly, 1st of month at `HH:MM` for monthly/quarterly).
 */
export function getPeriodReleaseTimeMs(
  window: PeriodWindow,
  timeStr: string,
  timezone: string
): number {
  const tz = safeTimezone(timezone);
  const [rawH, rawM] = timeStr.split(':').map(Number);
  const hour = Number.isFinite(rawH) && rawH >= 0 && rawH <= 23 ? rawH : 10;
  const minute = Number.isFinite(rawM) && rawM >= 0 && rawM <= 59 ? rawM : 0;

  const endParts = getZonedParts(new Date(window.endMs), tz);
  return zonedDateTimeToUtcMs(endParts.year, endParts.month, endParts.day, hour, minute, tz);
}

/**
 * True when `now` is within the delivery window `[releaseMs, releaseMs + catchUpWindowMs)`.
 * Using a bounded catch-up window (default 36h) recovers cleanly from container restarts
 * without unexpectedly firing last week's report when an operator first enables the feature mid-week.
 */
export function isPeriodDueNow(
  window: PeriodWindow,
  timeStr: string,
  timezone: string,
  now = new Date(),
  catchUpWindowMs = 36 * 60 * 60 * 1000
): boolean {
  const releaseMs = getPeriodReleaseTimeMs(window, timeStr, timezone);
  const nowMs = now.getTime();
  return nowMs >= releaseMs && nowMs < releaseMs + catchUpWindowMs;
}
