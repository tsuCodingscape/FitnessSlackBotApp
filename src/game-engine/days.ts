/**
 * Calendar-day helpers. "Today", daily goals, and streaks are all about the
 * participant's local day, so day buckets use the challenge's IANA
 * timezone (Challenge.timezone) rather than UTC - otherwise a Pacific-time
 * user checking in at 6pm would already be on "tomorrow".
 */

// Building an Intl.DateTimeFormat is far slower than using one, and these
// helpers run once per activity during settlement, so keep one per zone.
const HOUR_MS = 60 * 60 * 1000;
const dayKeyFormats = new Map<string, Intl.DateTimeFormat>();
const offsetFormats = new Map<string, Intl.DateTimeFormat>();

/** The "YYYY-MM-DD" calendar date of `date` in `timeZone`. */
export function dayKeyInTimezone(date: Date, timeZone: string): string {
  let format = dayKeyFormats.get(timeZone);
  if (!format) {
    // en-CA formats dates as YYYY-MM-DD.
    format = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
    dayKeyFormats.set(timeZone, format);
  }
  return format.format(date);
}

/** Offset of `timeZone` from UTC at `date`, in milliseconds (e.g. -7h for PDT). */
function timezoneOffsetMs(date: Date, timeZone: string): number {
  let format = offsetFormats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    offsetFormats.set(timeZone, format);
  }
  const parts = format.formatToParts(date);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/**
 * The first instant of the calendar day containing `date` in `timeZone`:
 * local midnight, or the moment right after a DST jump when the zone skips
 * midnight (e.g. America/Santiago goes from 23:59:59 straight to 01:00).
 */
export function startOfDayInTimezone(date: Date, timeZone: string): Date {
  return startOfDateInTimezone(dayKeyInTimezone(date, timeZone), timeZone);
}

/** The first instant of the calendar date `key` ("YYYY-MM-DD") in `timeZone`. */
export function startOfDateInTimezone(key: string, timeZone: string): Date {
  const [y, m, d] = key.split("-").map(Number);
  const utcMidnight = Date.UTC(y, m - 1, d);
  const isDayStart = (t: number) =>
    dayKeyInTimezone(new Date(t), timeZone) === key && dayKeyInTimezone(new Date(t - 1000), timeZone) < key;

  // Fast path: local midnight is utcMidnight minus the offset in force then.
  // We can only read the offset at a guess, so try it at utcMidnight and at
  // the first guess. That covers every day without a DST change at midnight.
  const first = utcMidnight - timezoneOffsetMs(new Date(utcMidnight), timeZone);
  if (isDayStart(first)) return new Date(first);
  const second = utcMidnight - timezoneOffsetMs(new Date(first), timeZone);
  if (isDayStart(second)) return new Date(second);

  // Midnight was skipped or happened twice (clocks set back across it).
  // Offsets stay within UTC-12..UTC+14, so the day starts somewhere in
  // utcMidnight +/- 15h: binary-search for its first second.
  let lo = (utcMidnight - 15 * HOUR_MS) / 1000; // always on an earlier day
  let hi = (utcMidnight + 15 * HOUR_MS) / 1000; // always on `key` or later
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (dayKeyInTimezone(new Date(mid * 1000), timeZone) < key) lo = mid;
    else hi = mid;
  }
  return new Date(hi * 1000);
}

/**
 * The start of the local calendar day `days` after the one starting at
 * `dayStart`. Days aren't always 24h - DST days are 23h or 25h - so jump to
 * around noon of the target day and snap back to its start.
 */
export function addDaysInTimezone(dayStart: Date, days: number, timeZone: string): Date {
  return startOfDayInTimezone(new Date(dayStart.getTime() + (days * 24 + 12) * HOUR_MS), timeZone);
}

/** The start of the local calendar day after the one starting at `dayStart`. */
export function nextDayStartInTimezone(dayStart: Date, timeZone: string): Date {
  return addDaysInTimezone(dayStart, 1, timeZone);
}

/** Whether `timeZone` is an IANA zone name this runtime understands (e.g. "America/Los_Angeles"). */
export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}
