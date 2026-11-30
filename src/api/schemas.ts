import { z } from "zod";
import { isValidTimeZone, startOfDateInTimezone } from "../game-engine/days.js";
import { DEFAULT_SCORING_CONFIG, type ScoringConfig } from "../shared/types.js";

/**
 * Request schemas shared by the admin API routes. Kept out of the route
 * files so the rules (date order, chapter goals, status changes) are unit
 * tested without a server or database.
 */

// Slack rejects a header over 150 characters, and the theme emoji plus a
// space precede the name there, so names stay well under that.
export const MAX_NAME_LENGTH = 100;
// Counted in characters (code points), so an emoji counts once.
const name = z
  .string()
  .trim()
  .min(1)
  .refine((value) => [...value].length <= MAX_NAME_LENGTH, { message: `At most ${MAX_NAME_LENGTH} characters` });

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A date, in one of three unambiguous forms: "YYYY-MM-DD" (the start of that
 * day in the challenge's timezone), an ISO 8601 datetime with "Z" or an
 * offset, or epoch milliseconds. z.coerce.date would turn null, true or 0
 * into 1970-01-01, and a datetime without an offset would be read in the
 * server's timezone, so neither is accepted.
 */
const dateInput = z.union([z.string().regex(DATE_ONLY), z.string().datetime({ offset: true }), z.number().int().positive(), z.date()], {
  errorMap: () => ({ message: 'Use "YYYY-MM-DD", an ISO 8601 datetime with an offset or "Z", or epoch milliseconds' }),
});
type DateInput = z.infer<typeof dateInput>;

export function resolveDate(value: DateInput, timeZone: string): Date | null {
  if (typeof value === "string" && DATE_ONLY.test(value)) {
    // Reject dates that don't exist ("2026-02-30", "2026-13-01") instead of
    // letting them roll over into the next month or year.
    const [y, m, d] = value.split("-").map(Number);
    const check = new Date(Date.UTC(y, m - 1, d));
    if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) return null;
    return startOfDateInTimezone(value, timeZone);
  }
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

const nonNegativeInt = z.number().int().nonnegative();
const positive = z.number().positive();

/** The real shape of ScoringConfig (src/shared/types.ts); a bad value would break every leaderboard. */
const scoringConfigShape = z.object({
  conversion: z.object({
    stepsPerMovementPoint: positive,
    minutesPerMovementPoint: positive,
    metersPerMovementPoint: positive,
    dailyGoalSteps: z.number().int().positive(),
  }),
  // VpTransaction.amount is an integer column: a fractional award would be stored as 0.
  vp: z.object({
    dailyTeamGoal: nonNegativeInt,
    chapterReached: nonNegativeInt,
    firstToDestination: nonNegativeInt,
    secondToDestination: nonNegativeInt,
    chapterCompleteBonus: nonNegativeInt,
    sideQuestComplete: nonNegativeInt,
    obstacleDefeated: nonNegativeInt,
    streakBonus: nonNegativeInt,
    streakMilestoneDays: z.number().int().positive(),
    weeklyBonus: nonNegativeInt,
    participationBonus: nonNegativeInt,
  }),
  weights: z.object({
    teamObjectives: z.number().nonnegative(),
    individualConsistency: z.number().nonnegative(),
    rawActivity: z.number().nonnegative(),
    challengesAndEvents: z.number().nonnegative(),
    achievements: z.number().nonnegative(),
  }),
});

// Loose enough for hand-rounded thirds (0.333 + 0.333 + 0.334).
export const scoringConfigSchema = scoringConfigShape.refine(
  (c) => Math.abs(Object.values(c.weights).reduce((a, b) => a + b, 0) - 1) < 1e-3,
  { message: "Weights must sum to 1", path: ["weights"] }
);

/** What clients send: any subset of the fields, merged over the defaults or the current config. */
export const scoringConfigPatchSchema = scoringConfigShape.deepPartial();
type ScoringConfigPatch = z.infer<typeof scoringConfigPatchSchema>;

export function mergeScoringConfig(base: ScoringConfig, patch: ScoringConfigPatch = {}): ScoringConfig {
  return {
    conversion: { ...base.conversion, ...patch.conversion },
    vp: { ...base.vp, ...patch.vp },
    weights: { ...base.weights, ...patch.weights },
  };
}

/** Merges `patch` over `base` and validates the result, as a 400-ready message on failure. */
export function resolveScoringConfig(
  base: ScoringConfig,
  patch: ScoringConfigPatch | undefined
): { config: ScoringConfig } | { error: string } {
  const result = scoringConfigSchema.safeParse(mergeScoringConfig(base, patch));
  if (result.success) return { config: result.data };
  const issue = result.error.issues[0];
  return { error: `scoringConfig.${issue.path.join(".")}: ${issue.message}` };
}

const timezone = z
  .string()
  .refine(isValidTimeZone, { message: 'Must be an IANA timezone name, e.g. "America/Los_Angeles"' });

const chapterInput = z.object({
  order: z.number().int().positive(),
  name,
  description: z.string().max(1000).optional(),
  startDate: dateInput,
  endDate: dateInput,
  distanceGoal: z.number().int().positive(),
});

export const createChallengeSchema = z
  .object({
    organizationId: z.string().min(1),
    name,
    description: z.string().trim().max(1000).optional(),
    startDate: dateInput,
    endDate: dateInput,
    // Every day bucket (today, daily goals, streaks) is computed in this zone,
    // so an unknown name would break the Slack app for the whole challenge.
    timezone: timezone.default("America/Los_Angeles"),
    competitionMode: z.enum(["individual", "team", "department", "company_vs_company"]).default("team"),
    difficulty: z.enum(["casual", "standard", "competitive", "extreme"]).default("standard"),
    participantLimit: z.number().int().positive().optional(),
    visibilityMode: z.enum(["public", "team_only", "anonymous", "private"]).default("team_only"),
    antiCheatMode: z.enum(["strict", "moderate", "relaxed"]).default("moderate"),
    allowManualEntry: z.boolean().default(true),
    theme: z
      .object({
        key: z.string().trim().min(1).max(50),
        displayName: name,
        primaryColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
        accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
        logoUrl: z.string().url().optional(),
        boardEmojis: z.array(z.string().min(1)).optional(),
      })
      .optional(),
    terminology: z.record(z.string()).optional(),
    scoringConfig: scoringConfigPatchSchema.optional(),
    chapters: z.array(chapterInput).min(1),
  })
  .transform((input, ctx) => {
    const fail = (path: (string | number)[], message: string) => {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
      return z.NEVER;
    };
    const startDate = resolveDate(input.startDate, input.timezone);
    const endDate = resolveDate(input.endDate, input.timezone);
    if (!startDate) return fail(["startDate"], "Invalid date");
    if (!endDate) return fail(["endDate"], "Invalid date");
    if (endDate <= startDate) return fail(["endDate"], "Must be after startDate");

    const chapters = [];
    for (const [i, chapter] of input.chapters.entries()) {
      const chapterStart = resolveDate(chapter.startDate, input.timezone);
      const chapterEnd = resolveDate(chapter.endDate, input.timezone);
      if (!chapterStart) return fail(["chapters", i, "startDate"], "Invalid date");
      if (!chapterEnd) return fail(["chapters", i, "endDate"], "Invalid date");
      if (chapterEnd <= chapterStart) return fail(["chapters", i, "endDate"], "Must be after the chapter's startDate");
      if (chapterStart < startDate || chapterEnd > endDate) {
        return fail(["chapters", i], "Chapter dates must fall inside the challenge");
      }
      chapters.push({ ...chapter, startDate: chapterStart, endDate: chapterEnd });
    }

    // Goals are cumulative distances along one board, so they must rise with
    // the chapter order; otherwise progress and arrival bonuses come out wrong.
    const byOrder = [...chapters].sort((a, b) => a.order - b.order);
    for (let i = 1; i < byOrder.length; i++) {
      if (byOrder[i].order === byOrder[i - 1].order) return fail(["chapters"], `Two chapters have order ${byOrder[i].order}`);
      if (byOrder[i].distanceGoal <= byOrder[i - 1].distanceGoal) {
        return fail(["chapters"], `Chapter ${byOrder[i].order}'s distanceGoal must be greater than chapter ${byOrder[i - 1].order}'s`);
      }
    }

    const scoring = resolveScoringConfig(DEFAULT_SCORING_CONFIG, input.scoringConfig);
    if ("error" in scoring) return fail(["scoringConfig"], scoring.error);

    return { ...input, startDate, endDate, chapters, scoringConfig: scoring.config };
  });

export type ChallengeStatus = "draft" | "active" | "paused" | "completed";

/**
 * Allowed status changes. Nothing goes back to draft once it has run, but an
 * admin can cancel a draft (draft -> completed) and reopen a challenge that
 * was ended by mistake (completed -> active, subject to the one-active rule).
 */
const STATUS_TRANSITIONS: Record<ChallengeStatus, ChallengeStatus[]> = {
  draft: ["active", "completed"],
  active: ["paused", "completed"],
  paused: ["active", "completed"],
  completed: ["active"],
};

export function canChangeStatus(from: string, to: string): boolean {
  return from === to || (STATUS_TRANSITIONS[from as ChallengeStatus] ?? []).includes(to as ChallengeStatus);
}

// Strict: an unknown field (e.g. `name`, which can't be changed here) is a 400,
// not a 200 that silently changes nothing.
export const updateChallengeSchema = z.object({
  status: z.enum(["draft", "active", "paused", "completed"]).optional(),
  scoringConfig: scoringConfigPatchSchema.optional(),
  difficulty: z.enum(["casual", "standard", "competitive", "extreme"]).optional(),
  endDate: dateInput.optional(),
  terminology: z.record(z.string()).optional(),
  visibilityMode: z.enum(["public", "team_only", "anonymous", "private"]).optional(),
  antiCheatMode: z.enum(["strict", "moderate", "relaxed"]).optional(),
}).strict();

export const createTeamSchema = z.object({
  challengeId: z.string().min(1),
  name,
  // Room for Slack shortcodes such as ":woman-running::skin-tone-4:".
  emoji: z.string().trim().min(1).max(64).optional(),
  colorHex: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
});

export const inviteSchema = z.object({
  organizationId: z.string().min(1),
  slackUserId: z.string().trim().min(1),
  displayName: name,
});

/**
 * Query strings: a repeated parameter (?challengeId=a&challengeId=b) arrives
 * as an array, which the old `as string` casts passed straight to Prisma
 * and turned into a 500.
 */
export const challengeIdQuery = z.object({ challengeId: z.string().min(1) });
export const optionalOrganizationQuery = z.object({ organizationId: z.string().min(1).optional() });
export const organizationQuery = z.object({ organizationId: z.string().min(1) });
