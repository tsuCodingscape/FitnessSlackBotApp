import { describe, it, expect } from "vitest";
import { computeTeamProgress, rankTeamsByChapterArrival, type ChapterDef } from "../src/game-engine/chapters.js";

const chapters: ChapterDef[] = [
  { order: 1, name: "Beach Dash", distanceGoal: 500 },
  { order: 2, name: "Mountain Climb", distanceGoal: 1100 },
  { order: 3, name: "City Race", distanceGoal: 1800 },
];

describe("computeTeamProgress", () => {
  it("places a team in chapter 1 when under its goal", () => {
    const progress = computeTeamProgress("team-1", 200, chapters);
    expect(progress.currentChapterOrder).toBe(1);
    expect(progress.percentComplete).toBe(40);
  });

  it("moves a team into chapter 2 once chapter 1's goal is cleared", () => {
    const progress = computeTeamProgress("team-1", 700, chapters);
    expect(progress.currentChapterOrder).toBe(2);
    // 700 is 200 into the [500, 1100] span of 600 -> 33%
    expect(progress.percentComplete).toBe(33);
  });

  it("caps at 100% once the final chapter's goal is reached", () => {
    const progress = computeTeamProgress("team-1", 5000, chapters);
    expect(progress.percentComplete).toBe(100);
  });
});

describe("computeTeamProgress edge cases", () => {
  it("rounds down, so a team just short of its destination never reads 100%", () => {
    const progress = computeTeamProgress("t", 1099, chapters);
    expect(progress.currentChapterOrder).toBe(2);
    expect(progress.percentComplete).toBe(99);
  });

  it("reports the full final chapter once the board is finished", () => {
    const progress = computeTeamProgress("t", 5000, chapters);
    expect(progress.percentComplete).toBe(100);
    expect(progress.movementPointsIntoChapter).toBe(700); // 1800 - 1100
  });

  it("doesn't crash when a challenge has no chapters", () => {
    expect(computeTeamProgress("t", 10, [])).toEqual({
      teamId: "t",
      currentChapterOrder: 0,
      movementPointsIntoChapter: 0,
      chapterDistanceGoal: 0,
      percentComplete: 0,
    });
  });
});

describe("rankTeamsByChapterArrival", () => {
  const day = (n: number) => new Date(Date.UTC(2026, 8, n));

  it("only ranks teams that have actually reached the chapter goal", () => {
    const ranking = rankTeamsByChapterArrival(
      [
        { teamId: "phoenix", events: [{ at: day(1), points: 1200 }] },
        { teamId: "galaxy", events: [{ at: day(1), points: 900 }] },
        { teamId: "rockets", events: [{ at: day(1), points: 400 }] },
      ],
      1000
    );
    expect(ranking).toEqual(["phoenix"]);
  });

  it("orders by when the goal was crossed, not by current totals", () => {
    const ranking = rankTeamsByChapterArrival(
      [
        // Galaxy arrives later (day 6) but ends up far ahead overall.
        { teamId: "galaxy", events: [{ at: day(6), points: 600 }, { at: day(7), points: 2000 }] },
        // Events are deliberately out of order; Phoenix crosses 500 on day 3.
        { teamId: "phoenix", events: [{ at: day(5), points: 100 }, { at: day(1), points: 300 }, { at: day(3), points: 250 }] },
      ],
      500
    );
    expect(ranking).toEqual(["phoenix", "galaxy"]);
  });

  it("breaks same-moment arrivals by the larger total at that moment", () => {
    const ranking = rankTeamsByChapterArrival(
      [
        { teamId: "a", events: [{ at: day(2), points: 520 }] },
        { teamId: "b", events: [{ at: day(2), points: 700 }] },
      ],
      500
    );
    expect(ranking).toEqual(["b", "a"]);
  });

  it("counts every event at the arrival instant, whatever order they come in", () => {
    // Team a crosses with 100 then adds 500 at the same instant: 600 beats b's 200.
    for (const aEvents of [[100, 500], [500, 100]]) {
      const ranking = rankTeamsByChapterArrival(
        [
          { teamId: "a", events: aEvents.map((points) => ({ at: day(2), points })) },
          { teamId: "b", events: [{ at: day(2), points: 200 }] },
        ],
        100
      );
      expect(ranking).toEqual(["a", "b"]);
    }
  });

  it("orders exact ties by teamId so input order can't decide them", () => {
    const team = (teamId: string) => ({ teamId, events: [{ at: day(2), points: 600 }] });
    expect(rankTeamsByChapterArrival([team("b"), team("a")], 500)).toEqual(["a", "b"]);
    expect(rankTeamsByChapterArrival([team("a"), team("b")], 500)).toEqual(["a", "b"]);
  });
});
