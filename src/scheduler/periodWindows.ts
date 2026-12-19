import { Language, PeriodicSummaryPeriod } from '../config/schema.js';
import { DEFAULT_STATS_RETENTION_HOURS, PeriodBucketSpec } from '../storage/statsRepo.js';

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

const ZONED_FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>();
const VALID_TIMEZONES_CACHE = new Map<string, string>();
const MAX_TZ_CACHE_SIZE = 128;

const WEEKDAY_MAP: Record<string, number> = {
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
  Sun: 7
};

function getZonedFormatter(tz: string): Intl.DateTimeFormat {
  let formatter = ZONED_FORMATTER_CACHE.get(tz);
  if (!formatter) {
    if (ZONED_FORMATTER_CACHE.size >= MAX_TZ_CACHE_SIZE) {
      const oldest = ZONED_FORMATTER_CACHE.keys().next().value;
      if (oldest !== undefined) ZONED_FORMATTER_CACHE.delete(oldest);
    }
    formatter = new Intl.DateTimeFormat('en-US', {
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
    ZONED_FORMATTER_CACHE.set(tz, formatter);
  }
  return formatter;
}

function safeTimezone(tz: string): string {
  const key = typeof tz === 'string' ? tz.trim() : '';
  if (!key) return 'UTC';
  const cached = VALID_TIMEZONES_CACHE.get(key);
  if (cached) return cached;
  try {
    getZonedFormatter(key).format(new Date(0));
    if (VALID_TIMEZONES_CACHE.size >= MAX_TZ_CACHE_SIZE) {
      const oldest = VALID_TIMEZONES_CACHE.keys().next().value;
      if (oldest !== undefined) VALID_TIMEZONES_CACHE.delete(oldest);
    }
    VALID_TIMEZONES_CACHE.set(key, key);
    return key;
  } catch {
    return 'UTC';
  }
}

export function getZonedParts(date: Date, timezone: string): ZonedDateParts {
  const tz = safeTimezone(timezone);
  const formatter = getZonedFormatter(tz);
  let year = 1970;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let second = 0;
  let isoWeekday = 1;
  for (const part of formatter.formatToParts(date)) {
    switch (part.type) {
      case 'year':
        year = Number(part.value);
        break;
      case 'month':
        month = Number(part.value);
        break;
      case 'day':
        day = Number(part.value);
        break;
      case 'hour':
        hour = Number(part.value) % 24;
        break;
      case 'minute':
        minute = Number(part.value);
        break;
      case 'second':
        second = Number(part.value);
        break;
      case 'weekday':
        isoWeekday = WEEKDAY_MAP[part.value] || 1;
        break;
    }
  }
  return { year, month, day, hour, minute, second, isoWeekday };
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

export class InvalidDashboardRangeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidDashboardRangeError';
  }
}

export type DashboardRangePreset = '24h' | '7d' | '30d' | '90d' | '1y' | 'all' | 'custom';

export interface DashboardWindow {
  range: DashboardRangePreset;
  rangeLabel: string;
  startMs: number;
  endMs: number;
  prevStartMs?: number;
  prevEndMs?: number;
  granularity: 'hour' | 'day' | 'week' | 'month';
  timezone: string;
  buckets: PeriodBucketSpec[];
}

function parseIsoDate(raw: string | undefined): { year: number; month: number; day: number } | null {
  if (!raw || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const [y, m, d] = raw.split('-').map(Number);
  if (m < 1 || m > 12 || d < 1 || d > daysInMonth(y, m)) return null;
  return { year: y, month: m, day: d };
}

function compareIsoDate(
  a: { year: number; month: number; day: number },
  b: { year: number; month: number; day: number }
): number {
  if (a.year !== b.year) return a.year - b.year;
  if (a.month !== b.month) return a.month - b.month;
  return a.day - b.day;
}

export function buildDashboardWindow(params: {
  range?: string;
  from?: string;
  to?: string;
  timezone?: string;
  firstTradeMs?: number | null;
  firstOfferMs?: number | null;
  retentionHours?: number;
  now?: Date;
}): DashboardWindow {
  const tz = safeTimezone(params.timezone || 'UTC');
  const now = params.now ?? new Date();
  const nowMs = now.getTime();
  const monthsShort = MONTH_SHORT.EN;
  const hourMs = 60 * 60 * 1000;
  const dayMs = 24 * hourMs;
  const retentionHours =
    params.retentionHours && Number.isFinite(params.retentionHours) && params.retentionHours > 0
      ? params.retentionHours
      : DEFAULT_STATS_RETENTION_HOURS;
  const retentionCutoffMs = Math.floor(nowMs / hourMs - retentionHours) * hourMs;

  const validPresets: DashboardRangePreset[] = ['24h', '7d', '30d', '90d', '1y', 'all', 'custom'];
  const requested = (params.range || '7d').toLowerCase() as DashboardRangePreset;
  const range: DashboardRangePreset = validPresets.includes(requested) ? requested : '7d';

  let startMs: number;
  let endMs: number = nowMs;
  let prevStartMs: number | undefined;
  let prevEndMs: number | undefined;
  let rangeLabel = 'Last 7 Days';

  if (range === 'custom') {
    const parsedFrom = parseIsoDate(params.from);
    const parsedTo = parseIsoDate(params.to);
    if (!parsedFrom || !parsedTo) {
      throw new InvalidDashboardRangeError('Custom range requires valid From and To dates (YYYY-MM-DD)');
    }
    if (compareIsoDate(parsedFrom, parsedTo) > 0) {
      throw new InvalidDashboardRangeError('From date must be on or before To date');
    }

    const requestedStartMs = zonedDateTimeToUtcMs(
      parsedFrom.year,
      parsedFrom.month,
      parsedFrom.day,
      0,
      0,
      tz
    );
    if (requestedStartMs > nowMs) {
      throw new InvalidDashboardRangeError('Custom range start date cannot be in the future');
    }

    const nextDay = addCalendarDays(parsedTo.year, parsedTo.month, parsedTo.day, 1);
    const requestedEndMs = zonedDateTimeToUtcMs(nextDay.year, nextDay.month, nextDay.day, 0, 0, tz);
    endMs = Math.min(nowMs, requestedEndMs);
    if (endMs <= requestedStartMs) {
      endMs = Math.min(nowMs + 1, requestedEndMs);
    }

    const maxSpanMs = retentionHours * hourMs;
    startMs = requestedStartMs;
    let labelFrom = parsedFrom;
    let labelTo = parsedTo;
    if (endMs - startMs > maxSpanMs) {
      startMs = endMs - maxSpanMs;
      const clampedStart = getZonedParts(new Date(startMs), tz);
      labelFrom = { year: clampedStart.year, month: clampedStart.month, day: clampedStart.day };
    }
    if (requestedEndMs > nowMs) {
      const clampedEnd = getZonedParts(new Date(Math.max(startMs, endMs - 1)), tz);
      labelTo = { year: clampedEnd.year, month: clampedEnd.month, day: clampedEnd.day };
    }

    const span = endMs - startMs;
    if (startMs - span >= retentionCutoffMs) {
      prevStartMs = startMs - span;
      prevEndMs = startMs;
    }
    rangeLabel = `${monthsShort[labelFrom.month - 1]} ${labelFrom.day}, ${labelFrom.year} – ${monthsShort[labelTo.month - 1]} ${labelTo.day}, ${labelTo.year}`;
  } else if (range === '24h') {
    startMs = nowMs - 24 * hourMs;
    prevStartMs = startMs - 24 * hourMs;
    prevEndMs = startMs;
    rangeLabel = 'Last 24 Hours';
  } else if (range === '7d') {
    startMs = nowMs - 7 * dayMs;
    prevStartMs = startMs - 7 * dayMs;
    prevEndMs = startMs;
    rangeLabel = 'Last 7 Days';
  } else if (range === '30d') {
    startMs = nowMs - 30 * dayMs;
    prevStartMs = startMs - 30 * dayMs;
    prevEndMs = startMs;
    rangeLabel = 'Last 30 Days';
  } else if (range === '90d') {
    startMs = nowMs - 90 * dayMs;
    if (startMs - 90 * dayMs >= retentionCutoffMs) {
      prevStartMs = startMs - 90 * dayMs;
      prevEndMs = startMs;
    }
    rangeLabel = 'Last 90 Days';
  } else if (range === '1y') {
    startMs = nowMs - 365 * dayMs;
    // Include YoY comparison only when the full 730-day lookback fits within retained raw history.
    if (startMs - 365 * dayMs >= retentionCutoffMs) {
      prevStartMs = startMs - 365 * dayMs;
      prevEndMs = startMs;
    }
    rangeLabel = 'Last 12 Months';
  } else {
    // 'all' — cover all retained raw history (up to retentionHours, starting at earliest retained offer or trade)
    const maxRawStart = nowMs - retentionHours * hourMs;
    const candidates = [params.firstOfferMs, params.firstTradeMs].filter(
      (v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0
    );
    const earliest = candidates.length > 0 ? Math.min(...candidates) : nowMs - 30 * dayMs;
    startMs = Math.max(maxRawStart, Math.min(earliest, nowMs - 24 * hourMs));
    rangeLabel = 'All Retained History';
  }

  const spanMs = Math.max(hourMs, endMs - startMs);
  const spanDays = spanMs / dayMs;
  const buckets: PeriodBucketSpec[] = [];
  let granularity: DashboardWindow['granularity'];

  if (spanDays <= 2.2) {
    granularity = 'hour';
    // Align first bucket to local wall-clock hour in `tz` so fractional-offset timezones
    // (e.g. Asia/Kolkata UTC+5:30, Asia/Kathmandu UTC+5:45) start at :00 local time.
    const startParts = getZonedParts(new Date(startMs), tz);
    let cursorMs = zonedDateTimeToUtcMs(
      startParts.year,
      startParts.month,
      startParts.day,
      startParts.hour,
      0,
      tz
    );
    if (cursorMs > startMs) cursorMs -= hourMs;
    for (let i = 0; i < 60 && cursorMs < endMs; i++) {
      const bStart = cursorMs;
      const bEnd = bStart + hourMs;
      const p = getZonedParts(new Date(bStart), tz);
      const hh = String(p.hour).padStart(2, '0');
      const mm = String(p.minute).padStart(2, '0');
      buckets.push({
        label: mm === '00' ? `${hh}:00` : `${hh}:${mm}`,
        startMs: bStart,
        endMs: bEnd
      });
      cursorMs = bEnd;
    }
  } else if (spanDays <= 45) {
    granularity = 'day';
    const startParts = getZonedParts(new Date(startMs), tz);
    let cursor = { year: startParts.year, month: startParts.month, day: startParts.day };
    for (let i = 0; i < 60; i++) {
      const bStart = zonedDateTimeToUtcMs(cursor.year, cursor.month, cursor.day, 0, 0, tz);
      if (bStart >= endMs) break;
      const next = addCalendarDays(cursor.year, cursor.month, cursor.day, 1);
      const bEnd = zonedDateTimeToUtcMs(next.year, next.month, next.day, 0, 0, tz);
      buckets.push({
        label: `${monthsShort[cursor.month - 1]} ${cursor.day}`,
        startMs: bStart,
        endMs: bEnd
      });
      cursor = next;
    }
  } else if (spanDays <= 180) {
    granularity = 'week';
    const startParts = getZonedParts(new Date(startMs), tz);
    let cursor = addCalendarDays(startParts.year, startParts.month, startParts.day, -(startParts.isoWeekday - 1));
    for (let i = 0; i < 32; i++) {
      const bStart = zonedDateTimeToUtcMs(cursor.year, cursor.month, cursor.day, 0, 0, tz);
      if (bStart >= endMs) break;
      const next = addCalendarDays(cursor.year, cursor.month, cursor.day, 7);
      const bEnd = zonedDateTimeToUtcMs(next.year, next.month, next.day, 0, 0, tz);
      buckets.push({
        label: `${monthsShort[cursor.month - 1]} ${cursor.day}`,
        startMs: bStart,
        endMs: bEnd
      });
      cursor = next;
    }
  } else {
    granularity = 'month';
    const startParts = getZonedParts(new Date(startMs), tz);
    let year = startParts.year;
    let month = startParts.month;
    for (let i = 0; i < 16; i++) {
      const bStart = zonedDateTimeToUtcMs(year, month, 1, 0, 0, tz);
      if (bStart >= endMs) break;
      const nextMonth = month === 12 ? 1 : month + 1;
      const nextYear = month === 12 ? year + 1 : year;
      const bEnd = zonedDateTimeToUtcMs(nextYear, nextMonth, 1, 0, 0, tz);
      buckets.push({
        label: `${monthsShort[month - 1]} ${String(year).slice(-2)}`,
        startMs: bStart,
        endMs: bEnd
      });
      year = nextYear;
      month = nextMonth;
    }
  }

  return {
    range,
    rangeLabel,
    startMs,
    endMs,
    prevStartMs,
    prevEndMs,
    granularity,
    timezone: tz,
    buckets
  };
}
