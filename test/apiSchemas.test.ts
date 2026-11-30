import { describe, it, expect } from "vitest";
import {
  createChallengeSchema,
  updateChallengeSchema,
  createTeamSchema,
  inviteSchema,
  challengeIdQuery,
  canChangeStatus,
  scoringConfigSchema,
} from "../src/api/schemas.js";
import { DEFAULT_SCORING_CONFIG } from "../src/shared/types.js";

const chapter = (order: number, distanceGoal: number) => ({
  order,
  name: `Chapter ${order}`,
  startDate: "2026-12-01",
  endDate: "2026-12-08",
  distanceGoal,
});

const valid = {
  organizationId: "org-1",
  name: "Winter Walk",
  startDate: "2026-12-01",
  endDate: "2026-12-29",
  timezone: "America/Los_Angeles",
  chapters: [chapter(1, 500), chapter(2, 1000)],
};

function errors(result: { success: boolean; error?: { issues: { message: string }[] } }) {
  return result.success ? [] : result.error!.issues.map((i) => i.message);
}

describe("createChallengeSchema", () => {
  it("accepts a valid challenge and reads bare dates as local midnight in its timezone", () => {
    const result = createChallengeSchema.parse(valid);
    expect(result.startDate.toISOString()).toBe("2026-12-01T08:00:00.000Z"); // midnight PST, not UTC
    expect(result.chapters[0].startDate.toISOString()).toBe("2026-12-01T08:00:00.000Z");
  });

  it("keeps full ISO datetimes as given", () => {
    const result = createChallengeSchema.parse({ ...valid, startDate: "2026-12-01T05:00:00Z" });
    expect(result.startDate.toISOString()).toBe("2026-12-01T05:00:00.000Z");
  });

  it("rejects an end date before the start date", () => {
    expect(errors(createChallengeSchema.safeParse({ ...valid, endDate: "2026-11-01" }))).toContain("Must be after startDate");
  });

  it("rejects null dates instead of storing 1970-01-01", () => {
    expect(createChallengeSchema.safeParse({ ...valid, startDate: null, endDate: null }).success).toBe(false);
    expect(createChallengeSchema.safeParse({ ...valid, startDate: "not a date" }).success).toBe(false);
  });

  it("requires chapter goals to rise with chapter order", () => {
    const result = createChallengeSchema.safeParse({ ...valid, chapters: [chapter(1, 1000), chapter(2, 500)] });
    expect(errors(result)).toEqual(["Chapter 2's distanceGoal must be greater than chapter 1's"]);
  });

  it("rejects duplicate chapter orders, blank names and chapters outside the challenge", () => {
    expect(createChallengeSchema.safeParse({ ...valid, chapters: [chapter(1, 500), chapter(1, 900)] }).success).toBe(false);
    expect(createChallengeSchema.safeParse({ ...valid, name: "   " }).success).toBe(false);
    const late = { ...chapter(1, 500), endDate: "2027-02-01" };
    expect(errors(createChallengeSchema.safeParse({ ...valid, chapters: [late] }))).toContain("Chapter dates must fall inside the challenge");
  });

  it("caps the name so the Slack header stays under its limit", () => {
    expect(createChallengeSchema.safeParse({ ...valid, name: "x".repeat(101) }).success).toBe(false);
  });

  it("validates the scoring config's real shape", () => {
    expect(createChallengeSchema.safeParse({ ...valid, scoringConfig: DEFAULT_SCORING_CONFIG }).success).toBe(true);
    expect(createChallengeSchema.safeParse({ ...valid, scoringConfig: { conversion: {} } }).success).toBe(false);
  });
});

describe("scoringConfigSchema", () => {
  const withVp = (vp: Partial<typeof DEFAULT_SCORING_CONFIG.vp>) => ({ ...DEFAULT_SCORING_CONFIG, vp: { ...DEFAULT_SCORING_CONFIG.vp, ...vp } });

  it("rejects fractional VP, which the integer VP column would silently store as 0", () => {
    expect(scoringConfigSchema.safeParse(withVp({ streakBonus: 0.3 })).success).toBe(false);
  });

  it("rejects zero conversions and weights that don't sum to 1", () => {
    const zero = { ...DEFAULT_SCORING_CONFIG, conversion: { ...DEFAULT_SCORING_CONFIG.conversion, stepsPerMovementPoint: 0 } };
    expect(scoringConfigSchema.safeParse(zero).success).toBe(false);
    const weights = { ...DEFAULT_SCORING_CONFIG, weights: { ...DEFAULT_SCORING_CONFIG.weights, achievements: 0.5 } };
    expect(scoringConfigSchema.safeParse(weights).success).toBe(false);
  });
});

describe("challenge status changes", () => {
  it("allows the normal lifecycle and blocks reopening a completed challenge", () => {
    expect(canChangeStatus("draft", "active")).toBe(true);
    expect(canChangeStatus("active", "paused")).toBe(true);
    expect(canChangeStatus("paused", "active")).toBe(true);
    expect(canChangeStatus("active", "completed")).toBe(true);
    expect(canChangeStatus("completed", "draft")).toBe(false);
    expect(canChangeStatus("completed", "active")).toBe(false);
    expect(canChangeStatus("active", "draft")).toBe(false);
  });

  it("rejects a null end date on update", () => {
    expect(updateChallengeSchema.safeParse({ endDate: null }).success).toBe(false);
  });
});

describe("other request schemas", () => {
  it("rejects blank team names and invalid colors", () => {
    expect(createTeamSchema.safeParse({ challengeId: "c", name: "   " }).success).toBe(false);
    expect(createTeamSchema.safeParse({ challengeId: "c", name: "Phoenix", colorHex: "not-a-color" }).success).toBe(false);
    expect(createTeamSchema.safeParse({ challengeId: "c", name: "Phoenix", colorHex: "#ff8800" }).success).toBe(true);
  });

  it("rejects blank invite fields", () => {
    expect(inviteSchema.safeParse({ organizationId: "o", slackUserId: "", displayName: "" }).success).toBe(false);
  });

  it("rejects a repeated query parameter instead of passing an array to Prisma", () => {
    expect(challengeIdQuery.safeParse({ challengeId: ["a", "b"] }).success).toBe(false);
    expect(challengeIdQuery.safeParse({}).success).toBe(false);
    expect(challengeIdQuery.safeParse({ challengeId: "a" }).success).toBe(true);
  });
});
