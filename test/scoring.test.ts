import { describe, it, expect } from "vitest";
import { DEFAULT_SCORING_CONFIG } from "../src/shared/types.js";
import {
  movementPointsForActivity,
  sumMovementPoints,
  metDailyGoal,
  blendedTeamScore,
  dailyMovementPoints,
  movementPointsByTeam,
  type DatedScorableActivity,
} from "../src/game-engine/scoring.js";

describe("movementPointsForActivity", () => {
  it("converts steps using the configured ratio", () => {
    expect(movementPointsForActivity({ activityType: "steps", steps: 10000 }, DEFAULT_SCORING_CONFIG)).toBe(100);
  });

  it("converts exercise minutes 1:1 by default", () => {
    expect(movementPointsForActivity({ activityType: "exercise_minutes", durationMinutes: 45 }, DEFAULT_SCORING_CONFIG)).toBe(45);
  });

  it("converts distance using the configured ratio", () => {
    expect(movementPointsForActivity({ activityType: "distance", distanceMeters: 5000 }, DEFAULT_SCORING_CONFIG)).toBe(500);
  });

  it("gives zero movement points for calories and active_day by default", () => {
    expect(movementPointsForActivity({ activityType: "calories" }, DEFAULT_SCORING_CONFIG)).toBe(0);
    expect(movementPointsForActivity({ activityType: "active_day" }, DEFAULT_SCORING_CONFIG)).toBe(0);
  });

  it("floors partial movement points rather than rounding up", () => {
    expect(movementPointsForActivity({ activityType: "steps", steps: 150 }, DEFAULT_SCORING_CONFIG)).toBe(1);
  });
});

describe("sumMovementPoints", () => {
  it("sums across a mixed batch of activity types", () => {
    const total = sumMovementPoints(
      [
        { activityType: "steps", steps: 10000 },
        { activityType: "exercise_minutes", durationMinutes: 30 },
      ],
      DEFAULT_SCORING_CONFIG
    );
    expect(total).toBe(130);
  });
});

describe("metDailyGoal", () => {
  it("is true at or above the configured daily step goal", () => {
    expect(metDailyGoal(DEFAULT_SCORING_CONFIG.conversion.dailyGoalSteps, DEFAULT_SCORING_CONFIG)).toBe(true);
    expect(metDailyGoal(DEFAULT_SCORING_CONFIG.conversion.dailyGoalSteps - 1, DEFAULT_SCORING_CONFIG)).toBe(false);
  });
});

describe("blendedTeamScore", () => {
  it("weights sub-scores per the configured breakdown (Section 40 anti-arms-race blend)", () => {
    const perfectAcrossTheBoard = blendedTeamScore(
      {
        teamObjectivesScore: 1,
        individualConsistencyScore: 1,
        rawActivityScore: 1,
        challengesAndEventsScore: 1,
        achievementsScore: 1,
      },
      DEFAULT_SCORING_CONFIG
    );
    expect(perfectAcrossTheBoard).toBeCloseTo(1, 5);

    // A team that's all raw-activity and nothing else should score lower
    // than a team hitting objectives and consistency, since those are
    // weighted higher by default - this is the whole point of Section 40.
    const stepsArmsRaceTeam = blendedTeamScore(
      { teamObjectivesScore: 0, individualConsistencyScore: 0, rawActivityScore: 1, challengesAndEventsScore: 0, achievementsScore: 0 },
      DEFAULT_SCORING_CONFIG
    );
    const consistentTeamTeam = blendedTeamScore(
      { teamObjectivesScore: 1, individualConsistencyScore: 1, rawActivityScore: 0, challengesAndEventsScore: 0, achievementsScore: 0 },
      DEFAULT_SCORING_CONFIG
    );
    expect(consistentTeamTeam).toBeGreaterThan(stepsArmsRaceTeam);
  });
});

describe("dailyMovementPoints", () => {
  const tz = "America/Los_Angeles";
  const morning = new Date("2026-11-03T16:00:00Z"); // 8am PST, Nov 3
  const record = (overrides: Partial<DatedScorableActivity>): DatedScorableActivity => ({
    userId: "u1",
    activityType: "steps",
    startTime: morning,
    ...overrides,
  });

  it("counts a walk reported as both steps and distance once, not twice", () => {
    // 10,000 steps = 100 points; the same walk's 7,800 m would be 780 on its own.
    const [day] = dailyMovementPoints(
      [record({ steps: 10000 }), record({ activityType: "distance", distanceMeters: 7800 })],
      DEFAULT_SCORING_CONFIG,
      tz
    );
    expect(day.points).toBe(780); // the larger of the two, not 880
  });

  it("doesn't lose points when a day arrives as many small records", () => {
    const samples = Array.from({ length: 200 }, () => record({ steps: 50 }));
    expect(dailyMovementPoints(samples, DEFAULT_SCORING_CONFIG, tz)[0].points).toBe(100);
    // Rounding each record first would give 0.
    expect(sumMovementPoints(samples, DEFAULT_SCORING_CONFIG)).toBe(0);
  });

  it("adds exercise minutes on top of walking", () => {
    const [day] = dailyMovementPoints(
      [record({ steps: 10000 }), record({ activityType: "exercise_minutes", durationMinutes: 30 })],
      DEFAULT_SCORING_CONFIG,
      tz
    );
    expect(day.points).toBe(130);
  });

  it("buckets by local day and credits each day when it closes", () => {
    const lateEvening = new Date("2026-11-04T07:30:00Z"); // 11:30pm PST, still Nov 3
    const days = dailyMovementPoints(
      [record({ steps: 5000 }), record({ steps: 5000, startTime: lateEvening }), record({ userId: "u2", steps: 3000 })],
      DEFAULT_SCORING_CONFIG,
      tz
    );
    expect(days.map((d) => [d.userId, d.dayKey, d.points, d.closesAt.toISOString()])).toEqual([
      ["u1", "2026-11-03", 100, "2026-11-04T08:00:00.000Z"],
      ["u2", "2026-11-03", 30, "2026-11-04T08:00:00.000Z"],
    ]);
  });

  it("treats a zero conversion as contributing nothing instead of NaN or Infinity", () => {
    const config = { ...DEFAULT_SCORING_CONFIG, conversion: { ...DEFAULT_SCORING_CONFIG.conversion, metersPerMovementPoint: 0 } };
    const [day] = dailyMovementPoints([record({ steps: 1000 }), record({ activityType: "distance", distanceMeters: 0 })], config, tz);
    expect(day.points).toBe(10);
  });
});

describe("movementPointsByTeam", () => {
  it("sums members' daily points and leaves out users without a team", () => {
    const at = new Date("2026-11-03T16:00:00Z");
    const totals = movementPointsByTeam(
      [
        { userId: "a", activityType: "steps", steps: 10000, startTime: at },
        { userId: "b", activityType: "steps", steps: 5000, startTime: at },
        { userId: "loner", activityType: "steps", steps: 9000, startTime: at },
      ],
      new Map([["a", "t1"], ["b", "t1"]]),
      DEFAULT_SCORING_CONFIG,
      "UTC"
    );
    expect([...totals]).toEqual([["t1", 150]]);
  });
});
