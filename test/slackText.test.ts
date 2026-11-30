import { describe, it, expect } from "vitest";
import { escapeMrkdwn, truncate, chunkLines, formatChallengeDates, HEADER_MAX, SECTION_TEXT_MAX } from "../src/slack-app/blocks/text.js";
import { formatLeaderboardBlocks } from "../src/slack-app/blocks/leaderboard.js";
import { buildHomeTabView } from "../src/slack-app/blocks/homeTab.js";
import { parseSubcommand } from "../src/slack-app/commands/fitness.js";
import type { LeaderboardEntry } from "../src/shared/types.js";

describe("escapeMrkdwn", () => {
  it("keeps mentions and links in names literal and strips formatting characters", () => {
    expect(escapeMrkdwn("<!channel> *bold* <https://evil|click> & co")).toBe(
      "&lt;!channel&gt; bold &lt;https://evil|click&gt; &amp; co"
    );
  });
});

describe("truncate and chunkLines", () => {
  it("cuts to the limit with an ellipsis, without splitting an emoji", () => {
    expect(truncate("🏆".repeat(5), 3)).toBe("🏆🏆…");
    expect(truncate("short", 10)).toBe("short");
  });

  it("splits lines into chunks under the limit", () => {
    const chunks = chunkLines(Array.from({ length: 10 }, () => "x".repeat(40)), 100);
    expect(chunks.every((c) => c.length <= 100)).toBe(true);
    expect(chunks.join("\n").split("\n")).toHaveLength(10);
  });
});

describe("formatChallengeDates", () => {
  it("shows dates in the challenge's timezone, with the last day rather than the closing instant", () => {
    // Stored as LA midnights: Nov 9 00:00 PST to Dec 8 00:00 PST (the challenge's last day is Dec 7).
    const start = new Date("2026-11-09T08:00:00Z");
    const end = new Date("2026-12-08T08:00:00Z");
    expect(formatChallengeDates(start, end, "America/Los_Angeles")).toBe("Mon, Nov 9, 2026 → Mon, Dec 7, 2026");
  });
});

describe("Block Kit limits", () => {
  const team = (i: number): LeaderboardEntry => ({
    id: `t${i}`,
    name: `A team with a fairly long name number ${i}`,
    vp: 100 - i,
    movementPoints: 0,
    rank: i + 1,
  });

  it("splits a long leaderboard across sections and caps the header", () => {
    const blocks = formatLeaderboardBlocks(`🏆 ${"x".repeat(200)} Leaderboard`, Array.from({ length: 60 }, (_, i) => team(i)));
    const header = blocks[0] as { text: { text: string } };
    expect([...header.text.text].length).toBeLessThanOrEqual(HEADER_MAX);
    const sections = blocks.slice(1) as Array<{ text: { text: string } }>;
    expect(sections.length).toBeGreaterThan(1);
    for (const s of sections) expect(s.text.text.length).toBeLessThanOrEqual(SECTION_TEXT_MAX);
  });

  it("escapes team names on the leaderboard", () => {
    const [, section] = formatLeaderboardBlocks("Board", [{ ...team(0), name: "<!channel>" }]) as Array<{ text: { text: string } }>;
    expect(section.text.text).toContain("&lt;!channel&gt;");
    expect(section.text.text).not.toContain("<!channel>");
  });

  it("caps the Home tab header", () => {
    const view = buildHomeTabView({
      challengeName: "y".repeat(300),
      themeEmoji: "🏁",
      currentChapterName: "Start",
      daysRemaining: 3,
      personalTodaySteps: 0,
      personalDailyGoalSteps: 8000,
      personalStreakDays: 0,
      personalVp: 0,
    });
    const header = view.blocks[0] as { text: { text: string } };
    expect([...header.text.text].length).toBeLessThanOrEqual(HEADER_MAX);
  });
});

describe("parseSubcommand", () => {
  it("is case-insensitive and ignores extra spaces", () => {
    expect(parseSubcommand("  Leaderboard  ")).toBe("leaderboard");
    expect(parseSubcommand("TODAY")).toBe("today");
    expect(parseSubcommand("")).toBe("");
  });
});
