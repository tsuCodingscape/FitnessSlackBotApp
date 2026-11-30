/**
 * Text helpers for Slack messages. Names come from admins and users, so they
 * are escaped before going into mrkdwn, and Block Kit's size limits are
 * enforced here rather than discovered as `invalid_blocks` errors.
 */

/** Block Kit limits (https://api.slack.com/reference/block-kit/blocks). */
export const HEADER_MAX = 150;
export const SECTION_TEXT_MAX = 3000;

/**
 * Escapes text for mrkdwn: `&`, `<` and `>` (so `<!channel>` or a
 * `<https://...|link>` in a team name stays literal) and the formatting
 * characters `*`, `_`, `~` and `` ` ``, which would otherwise break the
 * surrounding bold text.
 */
export function escapeMrkdwn(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/[*_~`]/g, "");
}

/** Cuts `text` to at most `max` characters, ending with an ellipsis when cut. */
export function truncate(text: string, max: number): string {
  const chars = [...text]; // count code points, so an emoji isn't split in half
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`;
}

/** Joins lines into as few chunks as possible, each at most `max` characters. */
export function chunkLines(lines: string[], max = SECTION_TEXT_MAX): string[] {
  const chunks: string[] = [];
  let current = "";
  for (const raw of lines) {
    const line = truncate(raw, max);
    if (current && current.length + 1 + line.length > max) {
      chunks.push(current);
      current = "";
    }
    current = current ? `${current}\n${line}` : line;
  }
  if (current) chunks.push(current);
  return chunks;
}

/**
 * "Mon, Nov 9, 2026 → Mon, Dec 7, 2026" in the challenge's timezone. The
 * stored end is the instant the challenge closes (the next local midnight),
 * so the last day shown is the day before it.
 */
export function formatChallengeDates(start: Date, end: Date, timeZone: string): string {
  const format = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", month: "short", day: "numeric", year: "numeric" });
  return `${format.format(start)} → ${format.format(new Date(end.getTime() - 1))}`;
}
