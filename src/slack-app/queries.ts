import { prisma } from "./db.js";
import {
  buildLeaderboard,
  movementPointsByTeam,
  movementPointsByUser,
  stepsByDay,
  computeTeamProgress,
  currentStreak,
  dayKeyInTimezone,
} from "../game-engine/index.js";
import type { ScoringConfig } from "../shared/types.js";

/** Find the single active challenge for an org (MVP: one running challenge at a time; Phase 3 adds concurrent challenges). */
export async function getActiveChallenge(organizationId: string) {
  return prisma.challenge.findFirst({
    where: { organizationId, status: "active" },
    include: { chapters: { orderBy: { order: "asc" } }, theme: true, teams: true },
    orderBy: { createdAt: "desc" },
  });
}

export async function getUserBySlackId(organizationId: string, slackUserId: string) {
  return prisma.user.findUnique({ where: { organizationId_slackUserId: { organizationId, slackUserId } } });
}

export async function getTeamLeaderboard(challengeId: string) {
  const challenge = await prisma.challenge.findUniqueOrThrow({ where: { id: challengeId } });
  const scoringConfig = challenge.scoringConfig as unknown as ScoringConfig;

  const teams = await prisma.team.findMany({ where: { challengeId }, include: { vpTransactions: true } });
  const movementByTeam = await teamMovementPoints(challengeId, scoringConfig, challenge.timezone);

  return buildLeaderboard(
    teams.map((team: { id: string; name: string; emoji: string; vpTransactions: { amount: number }[] }) => ({
      id: team.id,
      name: team.name,
      emoji: team.emoji,
      vp: team.vpTransactions.reduce((sum: number, t: { amount: number }) => sum + t.amount, 0),
      movementPoints: movementByTeam.get(team.id) ?? 0,
    }))
  );
}

/** Individual standings (VP, then movement points) across everyone with activity or VP in the challenge. */
export async function getIndividualLeaderboard(challengeId: string) {
  const challenge = await prisma.challenge.findUniqueOrThrow({ where: { id: challengeId } });
  const scoringConfig = challenge.scoringConfig as unknown as ScoringConfig;

  const [activities, vpByUser] = await Promise.all([
    prisma.activity.findMany({
      where: { challengeId, flagged: false },
      select: { userId: true, provider: true, startTime: true, activityType: true, steps: true, durationMinutes: true, distanceMeters: true },
    }),
    prisma.vpTransaction.groupBy({
      by: ["userId"],
      where: { challengeId, userId: { not: null } },
      _sum: { amount: true },
    }),
  ]);

  const movementByUser = movementPointsByUser(activities, scoringConfig, challenge.timezone);
  const vpByUserId = new Map(vpByUser.map((row) => [row.userId as string, row._sum.amount ?? 0]));

  const userIds = new Set([...movementByUser.keys(), ...vpByUserId.keys()]);
  return buildLeaderboard(
    [...userIds].map((id) => ({ id, name: id, vp: vpByUserId.get(id) ?? 0, movementPoints: movementByUser.get(id) ?? 0 }))
  );
}

export async function getTeamBoardProgress(challengeId: string) {
  const challenge = await prisma.challenge.findUniqueOrThrow({
    where: { id: challengeId },
    include: { chapters: { orderBy: { order: "asc" } } },
  });
  const scoringConfig = challenge.scoringConfig as unknown as ScoringConfig;
  const teams = await prisma.team.findMany({ where: { challengeId } });
  const movementByTeam = await teamMovementPoints(challengeId, scoringConfig, challenge.timezone);

  return teams.map((team: { id: string }) =>
    computeTeamProgress(
      team.id,
      movementByTeam.get(team.id) ?? 0,
      challenge.chapters.map((c: { order: number; name: string; distanceGoal: number }) => ({
        order: c.order,
        name: c.name,
        distanceGoal: c.distanceGoal,
      }))
    )
  );
}

/** Personal "My Progress" stats for the Home tab / `/fitness profile` (PRD Section 16). */
export async function getPersonalProgress(userId: string, challengeId: string) {
  const challenge = await prisma.challenge.findUniqueOrThrow({ where: { id: challengeId } });
  const scoringConfig = challenge.scoringConfig as unknown as ScoringConfig;

  const activities = await prisma.activity.findMany({ where: { userId, challengeId, flagged: false } });
  const vpTransactions = await prisma.vpTransaction.findMany({ where: { userId, challengeId } });

  const dailySteps = stepsByDay(activities, challenge.timezone);
  const dailyGoalMet: Record<string, boolean> = {};
  for (const [day, steps] of dailySteps) {
    dailyGoalMet[day] = steps >= scoringConfig.conversion.dailyGoalSteps;
  }

  const today = dayKeyInTimezone(new Date(), challenge.timezone);
  const totalMovementPoints = movementPointsByUser(activities, scoringConfig, challenge.timezone).get(userId) ?? 0;
  const totalVp = vpTransactions.reduce((sum: number, t: { amount: number }) => sum + t.amount, 0);

  return {
    todaySteps: dailySteps.get(today) ?? 0,
    totalMovementPoints,
    totalVp,
    streakDays: currentStreak(dailyGoalMet, today),
    dailyGoalSteps: scoringConfig.conversion.dailyGoalSteps,
  };
}

/** Movement points per team, from unflagged activity of each team's members. */
async function teamMovementPoints(challengeId: string, scoringConfig: ScoringConfig, timeZone: string) {
  const [activities, memberships] = await Promise.all([
    prisma.activity.findMany({ where: { challengeId, flagged: false } }),
    prisma.teamMembership.findMany({ where: { team: { challengeId } }, select: { userId: true, teamId: true } }),
  ]);
  const teamIdByUserId = new Map(memberships.map((m) => [m.userId, m.teamId]));
  return movementPointsByTeam(activities, teamIdByUserId, scoringConfig, timeZone);
}
