import type { NormalizedActivity } from "../shared/types.js";
import { dayKeyInTimezone } from "../game-engine/days.js";

export type AntiCheatMode = "strict" | "moderate" | "relaxed";

export interface AntiCheatFinding {
  activity: NormalizedActivity;
  reason: string;
}

/**
 * Suspicious-activity screening (PRD Section 37). Kept intentionally
 * simple and explainable - a few physically-implausible thresholds -
 * rather than an opaque ML model, since admins need to be able to
 * explain to an employee why an activity was flagged.
 */
const MAX_PLAUSIBLE_STEPS_PER_DAY = 60000; // elite ultramarathon territory; anything beyond is almost certainly bad data or manual entry error
const MAX_PLAUSIBLE_MINUTES_PER_DAY = 16 * 60; // > 16 hours of continuous "exercise" in a day
const MAX_PLAUSIBLE_METERS_PER_DAY = 160934; // 100 miles

const DAILY_LIMITS = [
  { activityType: "steps", metric: "steps", max: MAX_PLAUSIBLE_STEPS_PER_DAY, label: "step count", unit: "" },
  { activityType: "exercise_minutes", metric: "durationMinutes", max: MAX_PLAUSIBLE_MINUTES_PER_DAY, label: "exercise duration", unit: " minutes" },
  { activityType: "distance", metric: "distanceMeters", max: MAX_PLAUSIBLE_METERS_PER_DAY, label: "distance", unit: "m" },
] as const;

/**
 * The limits are per day, so they apply to each user's total per local day
 * (in `timeZone`), activity type and provider, not to each record: otherwise
 * splitting 240k steps into four 59,999-step entries would pass. Totals stay
 * per provider because two providers usually describe the same walk (dedup
 * sorts that out), so adding them together would flag honest days.
 *
 * `alreadyStored` are rows from earlier syncs for the same days: they count
 * toward the totals (so splitting a day across syncs doesn't pass either)
 * but are never flagged here. Records are taken in time order and only the
 * ones that take the day past the limit are flagged, so an implausible
 * evening entry doesn't take the honest morning down with it.
 */
export function findSuspiciousActivities(
  activities: NormalizedActivity[],
  timeZone = "UTC",
  alreadyStored: NormalizedActivity[] = []
): AntiCheatFinding[] {
  const findings: AntiCheatFinding[] = [];
  const incoming = new Set(activities);
  for (const limit of DAILY_LIMITS) {
    const days = new Map<string, NormalizedActivity[]>();
    for (const activity of [...alreadyStored, ...activities]) {
      if (activity.activityType !== limit.activityType) continue;
      const key = `${activity.userId}:${activity.provider}:${dayKeyInTimezone(activity.startTime, timeZone)}`;
      days.set(key, [...(days.get(key) ?? []), activity]);
    }
    for (const day of days.values()) {
      // Stored rows first (they were accepted already), then incoming records by start time.
      const ordered = [
        ...day.filter((a) => !incoming.has(a)),
        ...day.filter((a) => incoming.has(a)).sort((a, b) => a.startTime.getTime() - b.startTime.getTime()),
      ];
      let total = 0;
      for (const activity of ordered) {
        total += activity[limit.metric] ?? 0;
        if (total > limit.max && incoming.has(activity)) {
          findings.push({ activity, reason: `Implausible ${limit.label}: ${total}${limit.unit} in one day` });
        }
      }
    }
  }
  for (const activity of activities) {
    if (activity.provider === "manual" && (activity.steps ?? 0) > 0 && (activity.steps ?? 0) % 10000 === 0) {
      // Heuristic only, and deliberately weak: a suspiciously "round" manual
      // entry is a signal worth a second look, not proof of cheating.
      findings.push({ activity, reason: "Round-number manual entry flagged for review" });
    }
  }
  return findings;
}

/**
 * Applies the challenge's configured anti-cheat mode to a batch of
 * incoming activities, returning which should be persisted as-is,
 * which should be persisted but flagged for admin review, and which
 * should be rejected outright.
 */
export function applyAntiCheatPolicy(
  activities: NormalizedActivity[],
  mode: AntiCheatMode,
  timeZone = "UTC",
  alreadyStored: NormalizedActivity[] = []
): { accepted: NormalizedActivity[]; flagged: NormalizedActivity[]; rejected: NormalizedActivity[] } {
  // Match findings by record, not sourceId: different providers can reuse the same id.
  const suspicious = new Set(findSuspiciousActivities(activities, timeZone, alreadyStored).map((f) => f.activity));

  const accepted: NormalizedActivity[] = [];
  const flagged: NormalizedActivity[] = [];
  const rejected: NormalizedActivity[] = [];

  for (const activity of activities) {
    if (!suspicious.has(activity)) {
      accepted.push(activity);
      continue;
    }
    if (mode === "relaxed") accepted.push(activity);
    else if (mode === "moderate") flagged.push(activity);
    else rejected.push(activity);
  }

  return { accepted, flagged, rejected };
}
