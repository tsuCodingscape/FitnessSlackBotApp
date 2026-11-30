import type { ActivityType, ScoringConfig } from "../shared/types.js";
import { dayKeyInTimezone, nextDayStartInTimezone, startOfDayInTimezone } from "./days.js";

/**
 * The fields scoring needs from an activity. Loose enough to accept both a
 * NormalizedActivity and a Prisma `Activity` row (nullable numbers, plain
 * string activityType) without casting at every call site.
 */
export interface ScorableActivity {
  activityType: ActivityType | (string & {});
  steps?: number | null;
  durationMinutes?: number | null;
  distanceMeters?: number | null;
}

/**
 * Converts a single activity record into "movement points" - the unit that
 * drives game-board / chapter progress (PRD Section 9). Standings use
 * dailyMovementPoints instead, which totals a user's day before converting.
 */
export function movementPointsForActivity(
  activity: ScorableActivity,
  config: ScoringConfig
): number {
  switch (activity.activityType) {
    case "steps":
      return Math.floor((activity.steps ?? 0) / config.conversion.stepsPerMovementPoint);
    case "exercise_minutes":
      return Math.floor((activity.durationMinutes ?? 0) / config.conversion.minutesPerMovementPoint);
    case "distance":
      return Math.floor((activity.distanceMeters ?? 0) / config.conversion.metersPerMovementPoint);
    case "active_day":
      return 0; // active_day contributes to streaks, not raw movement
    case "calories":
      return 0; // tracked for optional display only by default
    default:
      return 0;
  }
}

/** A scorable activity with the owner and time needed to bucket it into a local day. */
export interface DatedScorableActivity extends ScorableActivity {
  userId: string;
  startTime: Date;
  /** Which source reported it; a provider's steps and distance for a day describe the same walking. */
  provider?: string;
}

/** One user's movement points for one local calendar day. */
export interface DailyMovement {
  userId: string;
  dayKey: string;
  /** When the day closes (the next local midnight); points are credited then. */
  closesAt: Date;
  points: number;
}

// Float sums such as 10.1 + 10.2 + 9.7 come out a hair under the whole
// number; without this the result would depend on the order records arrive in.
const FLOOR_TOLERANCE = 1e-9;

/**
 * Movement points per user per local day. Converting each record separately
 * goes wrong two ways: a provider reports the same walk as both a steps and a
 * distance record, so summing them counts it twice (and distance outweighs
 * steps several times over), and rounding each record down loses most of the
 * total when data arrives as many small samples. So raw amounts are totalled
 * per user, day and provider first. Within one provider, walking counts once,
 * as the larger of its step and distance conversions; different providers'
 * amounts are added, since cross-provider dedup has already removed copies of
 * the same activity, so what remains (e.g. steps from a watch and a ride from
 * a bike computer) is separate activity. Exercise minutes are added on top,
 * and the day is rounded down once.
 *
 * Crediting each day when it closes means standings and chapter arrivals
 * compare whole days rather than whoever happened to sync first.
 */
export function dailyMovementPoints(
  activities: DatedScorableActivity[],
  config: ScoringConfig,
  timeZone: string
): DailyMovement[] {
  type Amounts = { steps: number; meters: number; minutes: number };
  const days = new Map<string, { userId: string; dayKey: string; sample: Date; byProvider: Map<string, Amounts> }>();
  for (const activity of activities) {
    const dayKey = dayKeyInTimezone(activity.startTime, timeZone);
    const key = `${activity.userId}:${dayKey}`;
    const day = days.get(key) ?? { userId: activity.userId, dayKey, sample: activity.startTime, byProvider: new Map() };
    const provider = activity.provider ?? "";
    const amounts = day.byProvider.get(provider) ?? { steps: 0, meters: 0, minutes: 0 };
    if (activity.activityType === "steps") amounts.steps += activity.steps ?? 0;
    else if (activity.activityType === "distance") amounts.meters += activity.distanceMeters ?? 0;
    else if (activity.activityType === "exercise_minutes") amounts.minutes += activity.durationMinutes ?? 0;
    day.byProvider.set(provider, amounts);
    days.set(key, day);
  }

  const { stepsPerMovementPoint, metersPerMovementPoint, minutesPerMovementPoint } = config.conversion;
  const per = (amount: number, unit: number) => (unit > 0 ? amount / unit : 0);
  // Every user's day shares the same close, and working it out takes several
  // Intl calls, so compute it once per day rather than once per user-day.
  const closesAtByDay = new Map<string, Date>();
  const closesAt = (dayKey: string, sample: Date) => {
    let close = closesAtByDay.get(dayKey);
    if (!close) {
      close = nextDayStartInTimezone(startOfDayInTimezone(sample, timeZone), timeZone);
      closesAtByDay.set(dayKey, close);
    }
    return close;
  };

  return [...days.values()].map((day) => {
    let points = 0;
    for (const a of day.byProvider.values()) {
      points += Math.max(per(a.steps, stepsPerMovementPoint), per(a.meters, metersPerMovementPoint)) + per(a.minutes, minutesPerMovementPoint);
    }
    return { userId: day.userId, dayKey: day.dayKey, closesAt: closesAt(day.dayKey, day.sample), points: Math.floor(points + FLOOR_TOLERANCE) };
  });
}

/**
 * Steps per local day for one user's activities: what daily goals and
 * streaks are judged on. Shared so settlement and the Home tab can't drift.
 */
export function stepsByDay(activities: DatedScorableActivity[], timeZone: string): Map<string, number> {
  const totals = new Map<string, number>();
  for (const a of activities) {
    if (a.activityType !== "steps" || a.steps == null) continue;
    const day = dayKeyInTimezone(a.startTime, timeZone);
    totals.set(day, (totals.get(day) ?? 0) + a.steps);
  }
  return totals;
}

/** Total movement points per user (see dailyMovementPoints for how a day is scored). */
export function movementPointsByUser(
  activities: DatedScorableActivity[],
  config: ScoringConfig,
  timeZone: string
): Map<string, number> {
  const totals = new Map<string, number>();
  for (const day of dailyMovementPoints(activities, config, timeZone)) {
    totals.set(day.userId, (totals.get(day.userId) ?? 0) + day.points);
  }
  return totals;
}

/** Total movement points per team; users not in `teamIdByUserId` are left out. */
export function movementPointsByTeam(
  activities: DatedScorableActivity[],
  teamIdByUserId: Map<string, string>,
  config: ScoringConfig,
  timeZone: string
): Map<string, number> {
  const totals = new Map<string, number>();
  for (const [userId, points] of movementPointsByUser(activities, config, timeZone)) {
    const teamId = teamIdByUserId.get(userId);
    if (teamId) totals.set(teamId, (totals.get(teamId) ?? 0) + points);
  }
  return totals;
}

export function sumMovementPoints(
  activities: ScorableActivity[],
  config: ScoringConfig
): number {
  return activities.reduce((total, a) => total + movementPointsForActivity(a, config), 0);
}

/**
 * Did this user's activity on a given day meet the challenge's daily goal?
 * Used both for "daily team goal" VP and for streak calculation.
 */
export function metDailyGoal(dailySteps: number, config: ScoringConfig): boolean {
  return dailySteps >= config.conversion.dailyGoalSteps;
}

/**
 * Blended team score per PRD Section 40: avoid a pure step-count arms race
 * by combining several normalized (0-1) sub-scores with admin-configurable
 * weights. Each sub-score should already be normalized by the caller
 * (e.g. "this team's VP from objectives" / "max VP from objectives across
 * all teams") before being passed in here.
 */
export interface BlendedScoreInputs {
  teamObjectivesScore: number; // 0-1
  individualConsistencyScore: number; // 0-1
  rawActivityScore: number; // 0-1
  challengesAndEventsScore: number; // 0-1
  achievementsScore: number; // 0-1
}

export function blendedTeamScore(inputs: BlendedScoreInputs, config: ScoringConfig): number {
  const w = config.weights;
  const totalWeight =
    w.teamObjectives + w.individualConsistency + w.rawActivity + w.challengesAndEvents + w.achievements;

  const raw =
    inputs.teamObjectivesScore * w.teamObjectives +
    inputs.individualConsistencyScore * w.individualConsistency +
    inputs.rawActivityScore * w.rawActivity +
    inputs.challengesAndEventsScore * w.challengesAndEvents +
    inputs.achievementsScore * w.achievements;

  // Defensive normalization in case an admin's weights don't sum to exactly 1.0.
  return totalWeight > 0 ? raw / totalWeight : 0;
}
