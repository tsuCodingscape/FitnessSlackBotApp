import type { KnownBlock } from "@slack/bolt";
import type { LeaderboardEntry } from "../../shared/types.js";
import { HEADER_MAX, chunkLines, escapeMrkdwn, truncate } from "./text.js";

const MEDALS = ["🥇", "🥈", "🥉"];

export function formatLeaderboardBlocks(title: string, entries: LeaderboardEntry[], vpLabel = "VP"): KnownBlock[] {
  const lines = entries.map((e) => {
    const medal = MEDALS[e.rank - 1] ?? `#${e.rank}`;
    const emoji = e.emoji ? `${e.emoji} ` : "";
    return `${medal} ${emoji}*${escapeMrkdwn(e.name)}* — ${e.vp} ${escapeMrkdwn(vpLabel)}`;
  });

  // A long leaderboard is split across sections, since each is capped at 3000 characters.
  const sections = chunkLines(lines.length ? lines : ["_No standings yet._"]);
  return [
    { type: "header", text: { type: "plain_text", text: truncate(title, HEADER_MAX), emoji: true } },
    ...sections.map((text): KnownBlock => ({ type: "section", text: { type: "mrkdwn", text } })),
  ];
}
