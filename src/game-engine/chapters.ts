import type { TeamProgress } from "../shared/types.js";

export interface ChapterDef {
  order: number;
  name: string;
  distanceGoal: number; // cumulative movement points needed to *reach* this chapter's destination
}

/**
 * Given a team's total cumulative movement points and the ordered list of
 * chapters (PRD Section 7-8), figure out which chapter they're currently in
 * and how far through it they are. Chapter goals are cumulative thresholds,
 * so chapter N's distanceGoal is the total distance from the start of the
 * challenge, not just that chapter's length.
 */
export function computeTeamProgress(teamId: string, cumulativeMovementPoints: number, chapters: ChapterDef[]): TeamProgress {
  const sorted = [...chapters].sort((a, b) => a.order - b.order);
  if (sorted.length === 0) {
    // A challenge whose chapters were all removed has no board to be on.
    return { teamId, currentChapterOrder: 0, movementPointsIntoChapter: 0, chapterDistanceGoal: 0, percentComplete: 0 };
  }

  // The current chapter is the first whose destination isn't reached yet;
  // a team past the final destination stays on the final chapter.
  const reached = sorted.findIndex((chapter) => cumulativeMovementPoints < chapter.distanceGoal);
  const isFinished = reached === -1;
  const index = isFinished ? sorted.length - 1 : reached;
  const currentChapter = sorted[index];
  const previousGoal = index > 0 ? sorted[index - 1].distanceGoal : 0;

  const chapterSpan = Math.max(currentChapter.distanceGoal - previousGoal, 1);
  const intoChapter = Math.max(cumulativeMovementPoints - previousGoal, 0);

  return {
    teamId,
    currentChapterOrder: currentChapter.order,
    movementPointsIntoChapter: Math.min(intoChapter, chapterSpan),
    chapterDistanceGoal: currentChapter.distanceGoal,
    // Round down so 99.6% doesn't read as "arrived"; only finishing shows 100.
    percentComplete: isFinished ? 100 : Math.min(99, Math.floor((intoChapter / chapterSpan) * 100)),
  };
}

/** Movement points a team earned, and when (e.g. one entry per activity, at its endTime). */
export interface MovementPointsEvent {
  at: Date;
  points: number;
}

/**
 * Which teams reached a given chapter's destination, in the order they got
 * there, for first/second-place VP bonuses. Order is by the moment each
 * team's running total first crossed the goal - not by current totals, or a
 * team that arrived later but has since pulled ahead would steal "first to
 * destination". Teams arriving at the same instant are tie-broken by the
 * larger running total at that moment (counting every event at that
 * instant), then by teamId so the result never depends on input order.
 */
export function rankTeamsByChapterArrival(
  teams: Array<{ teamId: string; events: MovementPointsEvent[] }>,
  chapterGoal: number
): string[] {
  const arrivals: Array<{ teamId: string; arrivedAt: number; totalAtArrival: number }> = [];
  for (const team of teams) {
    const events = [...team.events].sort((a, b) => a.at.getTime() - b.at.getTime());
    let total = 0;
    for (let i = 0; i < events.length; i++) {
      total += events[i].points;
      if (total < chapterGoal) continue;
      // Mock and daily-summary activities often share an end time, so take
      // in the rest of this instant before recording the total.
      const arrivedAt = events[i].at.getTime();
      while (i + 1 < events.length && events[i + 1].at.getTime() === arrivedAt) total += events[++i].points;
      arrivals.push({ teamId: team.teamId, arrivedAt, totalAtArrival: total });
      break;
    }
  }
  return arrivals
    .sort(
      (a, b) =>
        a.arrivedAt - b.arrivedAt ||
        b.totalAtArrival - a.totalAtArrival ||
        (a.teamId < b.teamId ? -1 : a.teamId > b.teamId ? 1 : 0)
    )
    .map((a) => a.teamId);
}
