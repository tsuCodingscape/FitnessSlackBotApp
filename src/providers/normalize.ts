import type { ActivityType, NormalizedActivity } from "../shared/types.js";

/**
 * Example of the normalization layer's job (PRD Section 32): different
 * providers report activity in wildly different shapes. Real provider
 * implementations each ship their own `toNormalized(...)` mapping raw
 * API responses into this shape; this file just documents the contract
 * and gives us one shared validity check used on every ingest path,
 * mock or real.
 */

/** The metric each activity type is scored on; a record without it is useless. */
const REQUIRED_METRIC: Record<ActivityType, keyof NormalizedActivity | null> = {
  steps: "steps",
  distance: "distanceMeters",
  exercise_minutes: "durationMinutes",
  calories: "calories",
  active_day: null,
};

const METRICS = ["steps", "distanceMeters", "durationMinutes", "calories"] as const;

function isValidDate(value: unknown): value is Date {
  return value instanceof Date && Number.isFinite(value.getTime());
}

export function isValidNormalizedActivity(a: NormalizedActivity): boolean {
  if (!a.userId || !a.provider || !a.sourceId) return false;
  if (!(a.activityType in REQUIRED_METRIC)) return false;
  // An Invalid Date passes `instanceof Date` but makes the DB write throw.
  if (!isValidDate(a.startTime) || !isValidDate(a.endTime)) return false;
  if (a.endTime.getTime() < a.startTime.getTime()) return false;
  // Negative values would subtract points; NaN would be stored as null and silently lost.
  for (const metric of METRICS) {
    const value = a[metric];
    if (value !== undefined && value !== null && !(Number.isFinite(value) && value >= 0)) return false;
  }
  const required = REQUIRED_METRIC[a.activityType];
  if (required && (a[required] === undefined || a[required] === null)) return false;
  return true;
}
