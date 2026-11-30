import { Router } from "express";
import { prisma } from "../db.js";
import {
  buildLeaderboard,
  individualRankingsVisible,
  movementPointsByTeam,
  movementPointsByUser,
} from "../../game-engine/index.js";
import type { ScoringConfig } from "../../shared/types.js";

export const leaderboardRouter = Router();

/**
 * Team leaderboard for a challenge (PRD Section 19). Respects the
 * challenge's visibilityMode (Section 36): "anonymous" masks team/user
 * names with a stable per-entity alias instead of real names.
 */
leaderboardRouter.get("/:challengeId/teams", async (req, res) => {
  const challenge = await prisma.challenge.findUnique({ where: { id: req.params.challengeId } });
  if (!challenge) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  const scoringConfig = challenge.scoringConfig as unknown as ScoringConfig;

  const teams = await prisma.team.findMany({
    where: { challengeId: challenge.id },
    include: { vpTransactions: true },
  });

  const [activities, memberships] = await Promise.all([
    prisma.activity.findMany({ where: { challengeId: challenge.id, flagged: false } }),
    prisma.teamMembership.findMany({ where: { team: { challengeId: challenge.id } }, select: { userId: true, teamId: true } }),
  ]);
  const teamIdByUserId = new Map(memberships.map((m) => [m.userId, m.teamId]));
  const movementByTeam = movementPointsByTeam(activities, teamIdByUserId, scoringConfig, challenge.timezone);

  const rankable = teams.map((team: { id: string; name: string; emoji: string; vpTransactions: { amount: number }[] }, i: number) => ({
    id: team.id,
    name: challenge.visibilityMode === "anonymous" ? `Team ${String.fromCharCode(65 + i)}` : team.name,
    emoji: challenge.visibilityMode === "anonymous" ? undefined : team.emoji,
    vp: team.vpTransactions.reduce((sum: number, t: { amount: number }) => sum + t.amount, 0),
    movementPoints: movementByTeam.get(team.id) ?? 0,
  }));

  res.json(buildLeaderboard(rankable));
});

leaderboardRouter.get("/:challengeId/individuals", async (req, res) => {
  const challenge = await prisma.challenge.findUnique({ where: { id: req.params.challengeId } });
  if (!challenge) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  if (!individualRankingsVisible(challenge.visibilityMode)) {
    res.status(403).json({ error: `Individual leaderboard disabled for visibilityMode="${challenge.visibilityMode}"` });
    return;
  }
  const scoringConfig = challenge.scoringConfig as unknown as ScoringConfig;

  const users = await prisma.user.findMany({
    where: { activities: { some: { challengeId: challenge.id } } },
    include: {
      activities: { where: { challengeId: challenge.id, flagged: false } },
      vpTransactions: { where: { challengeId: challenge.id } },
    },
  });

  const movementByUser = movementPointsByUser(
    users.flatMap((user) => user.activities),
    scoringConfig,
    challenge.timezone
  );
  const rankable = users.map((user, i: number) => ({
    id: user.id,
    name: challenge.visibilityMode === "anonymous" ? `Participant ${i + 1}` : user.displayName,
    emoji: challenge.visibilityMode === "anonymous" ? undefined : user.avatarEmoji,
    vp: user.vpTransactions.reduce((sum: number, t: { amount: number }) => sum + t.amount, 0),
    movementPoints: movementByUser.get(user.id) ?? 0,
  }));

  res.json(buildLeaderboard(rankable));
});
