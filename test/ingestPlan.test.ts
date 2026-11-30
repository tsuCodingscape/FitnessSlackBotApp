import { describe, it, expect } from "vitest";
import { planIngest, type StoredActivity } from "../src/providers/ingest.js";
import { isValidNormalizedActivity } from "../src/providers/normalize.js";
import { applyAntiCheatPolicy } from "../src/providers/antiCheat.js";
import { deduplicateActivities } from "../src/providers/dedup.js";
import { getProvider } from "../src/providers/registry.js";
import { createMockProvider } from "../src/providers/mock/index.js";
import type { NormalizedActivity } from "../src/shared/types.js";

const day = { start: new Date("2026-11-01T07:00:00Z"), end: new Date("2026-11-02T06:59:59Z") };

function steps(provider: NormalizedActivity["provider"], sourceId: string, count: number, overrides: Partial<NormalizedActivity> = {}): NormalizedActivity {
  return { userId: "u1", provider, activityType: "steps", startTime: day.start, endTime: day.end, steps: count, sourceId, ...overrides };
}

function stored(activity: NormalizedActivity, id: string, flagged = false): StoredActivity {
  return { ...activity, id, flagged };
}

const window = { since: new Date("2026-10-31T07:00:00Z"), until: new Date("2026-11-03T07:00:00Z") };
const base = { userId: "u1", ...window, timeZone: "America/Los_Angeles", antiCheatMode: "strict" as const };

describe("planIngest", () => {
  it("removes a stored lower-priority row when a higher-priority provider's data arrives later", () => {
    // Garmin synced first; now Apple Health reports the same day.
    const plan = planIngest({
      ...base,
      fetched: [steps("apple_health", "a-d1", 10500)],
      existing: [stored(steps("garmin", "g-d1", 10000), "row-garmin")],
    });
    expect(plan.store.map((s) => s.activity.sourceId)).toEqual(["a-d1"]);
    expect(plan.removeIds).toEqual(["row-garmin"]);
  });

  it("keeps a stored higher-priority row and skips the overlapping new one (e.g. Apple since disconnected)", () => {
    const plan = planIngest({
      ...base,
      fetched: [steps("garmin", "g-d7", 8100)],
      existing: [stored(steps("apple_health", "a-d7", 8000), "row-apple")],
    });
    expect(plan.store).toEqual([]);
    expect(plan.removeIds).toEqual([]);
    expect(plan.counts.deduped).toBe(1);
  });

  it("screens before deduping, so an implausible record can't knock out a valid one", () => {
    const plan = planIngest({
      ...base,
      fetched: [steps("apple_health", "a1", 70000), steps("garmin", "g1", 11000)],
      existing: [],
    });
    expect(plan.store.map((s) => s.activity.sourceId)).toEqual(["g1"]);
    expect(plan.counts.rejected).toBe(1);
  });

  it("stores flagged records for review without letting them win dedup", () => {
    const plan = planIngest({
      ...base,
      antiCheatMode: "moderate",
      fetched: [steps("apple_health", "a1", 70000), steps("garmin", "g1", 11000)],
      existing: [],
    });
    expect(plan.store.map((s) => [s.activity.sourceId, s.flagged])).toEqual([["g1", false], ["a1", true]]);
  });

  it("removes a stored row that strict mode now rejects", () => {
    const plan = planIngest({
      ...base,
      fetched: [steps("garmin", "g1", 90000)],
      existing: [stored(steps("garmin", "g1", 9000), "row-g1")],
    });
    expect(plan.store).toEqual([]);
    expect(plan.removeIds).toEqual(["row-g1"]);
  });

  it("keeps one copy of a record the provider sent twice, without touching the stored row", () => {
    const g1 = steps("garmin", "g1", 35000);
    const plan = planIngest({ ...base, fetched: [g1, { ...g1 }], existing: [stored(g1, "row-g1")] });
    expect(plan.store.map((s) => [s.activity.sourceId, s.flagged])).toEqual([["g1", false]]);
    expect(plan.removeIds).toEqual([]);
    expect(plan.counts).toMatchObject({ stored: 1, rejected: 0, deduped: 0, removed: 0 });
  });

  it("replaces a stored record the same provider re-sends under a new sourceId", () => {
    const plan = planIngest({
      ...base,
      fetched: [steps("apple_health", "a-new", 9000)],
      existing: [stored(steps("apple_health", "a-old", 9000), "row-old")],
    });
    expect(plan.store.map((s) => s.activity.sourceId)).toEqual(["a-new"]);
    expect(plan.removeIds).toEqual(["row-old"]);
  });

  it("pins records to the synced user and drops invalid or out-of-window ones", () => {
    const plan = planIngest({
      ...base,
      fetched: [
        steps("garmin", "g1", 9000, { userId: "someone-else" }),
        steps("garmin", "g-old", 9000, { startTime: new Date("2026-01-01T00:00:00Z"), endTime: new Date("2026-01-01T12:00:00Z") }),
        steps("garmin", "g-neg", -50000, { startTime: new Date("2026-11-02T08:00:00Z"), endTime: new Date("2026-11-02T09:00:00Z") }),
      ],
      existing: [],
    });
    expect(plan.store.map((s) => [s.activity.sourceId, s.activity.userId])).toEqual([["g1", "u1"]]);
    expect(plan.counts.invalid).toBe(2);
  });
});

describe("isValidNormalizedActivity", () => {
  const ok = steps("garmin", "g1", 9000);

  it("accepts a well-formed record", () => {
    expect(isValidNormalizedActivity(ok)).toBe(true);
  });

  it("rejects negative or non-finite metrics, which would subtract points or be silently dropped", () => {
    expect(isValidNormalizedActivity({ ...ok, steps: -50000 })).toBe(false);
    expect(isValidNormalizedActivity({ ...ok, steps: NaN })).toBe(false);
    expect(isValidNormalizedActivity({ ...ok, distanceMeters: Infinity })).toBe(false);
  });

  it("rejects Invalid Dates, which pass instanceof but crash the DB write", () => {
    expect(isValidNormalizedActivity({ ...ok, startTime: new Date("x") })).toBe(false);
    expect(isValidNormalizedActivity({ ...ok, endTime: new Date("x") })).toBe(false);
  });

  it("rejects unknown activity types and records missing their metric", () => {
    expect(isValidNormalizedActivity({ ...ok, activityType: "Steps" as NormalizedActivity["activityType"] })).toBe(false);
    expect(isValidNormalizedActivity({ ...ok, steps: undefined })).toBe(false);
    expect(isValidNormalizedActivity({ ...ok, activityType: "active_day", steps: undefined })).toBe(true);
  });
});

describe("applyAntiCheatPolicy", () => {
  it("judges the day's total, so splitting a day into several records doesn't get around the limit", () => {
    const hour = (h: number) => new Date(Date.UTC(2026, 10, 1, 15 + h));
    const split = [0, 1, 2, 3].map((h) =>
      steps("manual", `m${h}`, 59999, { startTime: hour(h), endTime: new Date(hour(h).getTime() + 30 * 60_000) })
    );
    const { accepted, rejected } = applyAntiCheatPolicy(split, "strict", "America/Los_Angeles");
    // Only the records that take the day past 60k are rejected, not the first honest one.
    expect(accepted.map((a) => a.sourceId)).toEqual(["m0"]);
    expect(rejected.map((a) => a.sourceId)).toEqual(["m1", "m2", "m3"]);
  });

  it("counts rows stored by earlier syncs toward the day's total, without rejecting them", () => {
    const morning = stored(steps("garmin", "g-am", 50000, { startTime: new Date("2026-11-01T15:00:00Z"), endTime: new Date("2026-11-01T20:00:00Z") }), "row-am");
    const evening = steps("garmin", "g-pm", 50000, { startTime: new Date("2026-11-02T04:00:00Z"), endTime: new Date("2026-11-02T05:00:00Z") });
    const { accepted, rejected } = applyAntiCheatPolicy([evening], "strict", "America/Los_Angeles", [morning]);
    expect(accepted).toEqual([]);
    expect(rejected).toEqual([evening]);
  });

  it("only flags the suspicious record when another provider reuses its sourceId", () => {
    const fitbit = steps("fitbit", "2026-11-01", 8000);
    const manual = steps("manual", "2026-11-01", 20000, { startTime: new Date("2026-11-01T20:00:00Z"), endTime: new Date("2026-11-01T21:00:00Z") });
    const { accepted, rejected } = applyAntiCheatPolicy([fitbit, manual], "strict");
    expect(accepted).toEqual([fitbit]);
    expect(rejected).toEqual([manual]);
  });
});

describe("deduplicateActivities", () => {
  it("keeps separate records from the same provider even when they overlap", () => {
    const morning = steps("manual", "m1", 3000, { activityType: "exercise_minutes", steps: undefined, durationMinutes: 30 });
    const later = { ...morning, sourceId: "m2", durationMinutes: 45, startTime: new Date(day.start.getTime() + 60 * 60_000) };
    expect(deduplicateActivities([morning, later])).toHaveLength(2);
  });

  it("treats identical instant records from two providers as the same reading", () => {
    const at = new Date("2026-11-01T17:00:00Z");
    const result = deduplicateActivities([
      steps("garmin", "g1", 5000, { startTime: at, endTime: at }),
      steps("apple_health", "a1", 5000, { startTime: at, endTime: at }),
    ]);
    expect(result.map((a) => a.provider)).toEqual(["apple_health"]);
  });
});

describe("provider registry and mock", () => {
  it("gives every key its own provider name, so records carry the right provider", async () => {
    for (const key of ["samsung_health", "oura", "manual", "mock"] as const) {
      const records = await getProvider(key).fetchActivities({
        userId: "u1",
        externalUserId: "x",
        since: window.since,
        until: window.until,
        timeZone: "UTC",
      });
      expect(new Set(records.map((r) => r.provider))).toEqual(new Set([key]));
    }
  });

  it("never dates today's record past the end of the sync window", async () => {
    const until = new Date("2026-11-02T18:30:00Z");
    const records = await createMockProvider("garmin").fetchActivities({
      userId: "u1",
      externalUserId: "x",
      since: window.since,
      until,
      timeZone: "America/Los_Angeles",
    });
    expect(Math.max(...records.map((r) => r.endTime.getTime()))).toBe(until.getTime());
  });
});
