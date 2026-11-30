import { describe, it, expect } from "vitest";
import {
  dayKeyInTimezone,
  startOfDayInTimezone,
  nextDayStartInTimezone,
  addDaysInTimezone,
  isValidTimeZone,
} from "../src/game-engine/days.js";

describe("dayKeyInTimezone", () => {
  it("uses the local calendar day, not the UTC one", () => {
    // 6pm PDT on Sep 1 is already Sep 2 in UTC.
    const evening = new Date("2026-09-02T01:00:00Z");
    expect(dayKeyInTimezone(evening, "America/Los_Angeles")).toBe("2026-09-01");
    expect(dayKeyInTimezone(evening, "UTC")).toBe("2026-09-02");
  });

  it("handles timezones ahead of UTC", () => {
    expect(dayKeyInTimezone(new Date("2026-09-01T20:00:00Z"), "Asia/Tokyo")).toBe("2026-09-02");
  });
});

describe("startOfDayInTimezone", () => {
  it("returns local midnight as a UTC instant", () => {
    const evening = new Date("2026-09-02T01:00:00Z");
    expect(startOfDayInTimezone(evening, "America/Los_Angeles").toISOString()).toBe("2026-09-01T07:00:00.000Z");
    expect(startOfDayInTimezone(evening, "Asia/Tokyo").toISOString()).toBe("2026-09-01T15:00:00.000Z");
  });

  it("uses the right offset on DST transition days", () => {
    // US DST ends 2026-11-01: midnight that day is still PDT (UTC-7).
    expect(startOfDayInTimezone(new Date("2026-11-01T20:00:00Z"), "America/Los_Angeles").toISOString()).toBe(
      "2026-11-01T07:00:00.000Z"
    );
    // ...and the next day's midnight is PST (UTC-8).
    expect(startOfDayInTimezone(new Date("2026-11-02T20:00:00Z"), "America/Los_Angeles").toISOString()).toBe(
      "2026-11-02T08:00:00.000Z"
    );
  });

  it("returns the first instant after the jump when DST skips midnight", () => {
    // Santiago 2024-09-08: 23:59:59 on the 7th (UTC-4) is followed by 01:00 on the 8th (UTC-3).
    const start = startOfDayInTimezone(new Date("2024-09-08T12:00:00Z"), "America/Santiago");
    expect(start.toISOString()).toBe("2024-09-08T04:00:00.000Z");
    expect(dayKeyInTimezone(start, "America/Santiago")).toBe("2024-09-08");
    expect(dayKeyInTimezone(new Date(start.getTime() - 1), "America/Santiago")).toBe("2024-09-07");
  });

  it("returns the first midnight when clocks go back across it", () => {
    // Tunis 1990-09-30: clocks went from 01:00 back to 00:00, so midnight happened twice.
    const start = startOfDayInTimezone(new Date("1990-09-30T12:00:00Z"), "Africa/Tunis");
    expect(start.toISOString()).toBe("1990-09-29T22:00:00.000Z");
    expect(dayKeyInTimezone(new Date(start.getTime() - 1), "Africa/Tunis")).toBe("1990-09-29");
  });

  it("handles 30- and 45-minute offsets", () => {
    expect(startOfDayInTimezone(new Date("2026-09-01T12:00:00Z"), "Asia/Kathmandu").toISOString()).toBe(
      "2026-08-31T18:15:00.000Z"
    );
    expect(startOfDayInTimezone(new Date("2026-09-01T12:00:00Z"), "America/St_Johns").toISOString()).toBe(
      "2026-09-01T02:30:00.000Z"
    );
  });
});

describe("addDaysInTimezone", () => {
  it("lands on local midnight across DST changes, unlike adding 24h steps", () => {
    const tz = "America/Los_Angeles";
    const start = new Date("2026-10-15T07:00:00Z"); // Oct 15 00:00 PDT
    const fourWeeks = addDaysInTimezone(start, 28, tz);
    expect(fourWeeks.toISOString()).toBe("2026-11-12T08:00:00.000Z"); // Nov 12 00:00 PST
    expect(new Date(start.getTime() + 28 * 24 * 60 * 60 * 1000).toISOString()).toBe("2026-11-12T07:00:00.000Z"); // 23:00 Nov 11
  });

  it("walks every day once through a skipped midnight", () => {
    const tz = "America/Santiago";
    let day = startOfDayInTimezone(new Date("2024-09-06T12:00:00Z"), tz);
    const keys: string[] = [];
    for (let k = 0; k < 4; k++) {
      keys.push(dayKeyInTimezone(day, tz));
      day = addDaysInTimezone(day, 1, tz);
    }
    expect(keys).toEqual(["2024-09-06", "2024-09-07", "2024-09-08", "2024-09-09"]);
  });
});

describe("nextDayStartInTimezone", () => {
  it("steps a normal day by 24h", () => {
    expect(nextDayStartInTimezone(new Date("2026-09-01T07:00:00Z"), "America/Los_Angeles").toISOString()).toBe(
      "2026-09-02T07:00:00.000Z"
    );
  });

  it("handles the 25h day when DST ends and the 23h day when it starts", () => {
    expect(nextDayStartInTimezone(new Date("2026-11-01T07:00:00Z"), "America/Los_Angeles").toISOString()).toBe(
      "2026-11-02T08:00:00.000Z"
    );
    expect(nextDayStartInTimezone(new Date("2026-03-08T08:00:00Z"), "America/Los_Angeles").toISOString()).toBe(
      "2026-03-09T07:00:00.000Z"
    );
  });
});

describe("isValidTimeZone", () => {
  it("accepts IANA names and rejects anything else", () => {
    expect(isValidTimeZone("America/Los_Angeles")).toBe(true);
    expect(isValidTimeZone("UTC")).toBe(true);
    expect(isValidTimeZone("Pacific Time")).toBe(false);
    expect(isValidTimeZone("")).toBe(false);
  });
});
