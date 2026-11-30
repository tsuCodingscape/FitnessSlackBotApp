import type { Prisma, PrismaClient } from "@prisma/client";
import {
  dailyMovementPoints,
  stepsByDay,
  metDailyGoal,
  streakRuns,
  streakMilestonesReached,
  teamsThatWentFromLastToFirst,
  rankTeamsByChapterArrival,
  evaluateUnlockedAchievements,
  type AchievementFacts,
  type MovementPointsEvent,
} from "../game-engine/index.js";
import type { ScoringConfig } from "../shared/types.js";

/**
 * Orchestration layer that turns ingested Activity rows into VpTransaction
 * rows and unlocked achievements for a challenge. This is where the pure
 * game-engine functions (scoring.ts, chapters.ts, streaks.ts,
 * achievements.ts - all unit tested independently) meet persistence.
 *
 * In production this runs incrementally (e.g. once per day per challenge,
 * triggered by a scheduled job right after the activity sync window), so
 * it only settles "new" VP since the last run. For the MVP demo/seed we
 * run it once as a batch over the whole challenge history, which is why
 * it's idempotent-unsafe to call twice without clearing VpTransaction
 * first (tracked in GitHub issue #4, see docs/backlog.md).
 */
export async function settleChallenge(prisma: PrismaClient, challengeId: string, now: Date = new Date()) {
  const challenge = await prisma.challenge.findUniqueOrThrow({
    where: { id: challengeId },
    include: { chapters: { orderBy: { order: "asc" } }, teams: { include: { memberships: true } } },
  });
  const scoringConfig = challenge.scoringConfig as unknown as ScoringConfig;

  const activities = await prisma.activity.findMany({
    where: { challengeId, flagged: false },
    orderBy: { startTime: "asc" },
  });

  const activitiesByUser = new Map<string, typeof activities>();
  for (const activity of activities) {
    const list = activitiesByUser.get(activity.userId) ?? [];
    list.push(activity);
    activitiesByUser.set(activity.userId, list);
  }

  const teamIdByUserId = new Map<string, string>();
  for (const team of challenge.teams) {
    for (const membership of team.memberships) teamIdByUserId.set(membership.userId, team.id);
  }

  // Everything is computed first and written in one transaction at the end,
  // so a failure part-way (e.g. a bad scoring config) can't leave a
  // half-written ledger that a retry would then double-award.
  const vpRows: Prisma.VpTransactionCreateManyInput[] = [];
  const unlockedByUser = new Map<string, ReturnType<typeof evaluateUnlockedAchievements>>();

  // --- 1. Team movement timeline, chapter-arrival order, comebacks -------
  // Each user's day is credited when the day closes, so arrival order and
  // comebacks compare whole days, not who happened to sync first. Teams that
  // reach a goal on the same day are ordered by that day's closing total. Team
  // results are worked out before the per-user pass since team achievements
  // (Champion, Comeback Kid) depend on them.
  const movementEventsByTeam = new Map<string, MovementPointsEvent[]>();
  for (const day of dailyMovementPoints(activities, scoringConfig, challenge.timezone)) {
    // A day that hasn't closed yet (today, mid-challenge) is still changing,
    // so it can't decide who arrived first or came back from last place.
    if (day.closesAt > now) continue;
    const teamId = teamIdByUserId.get(day.userId);
    if (!teamId) continue;
    const events = movementEventsByTeam.get(teamId) ?? [];
    events.push({ at: day.closesAt, points: day.points });
    movementEventsByTeam.set(teamId, events);
  }
  const teamTimelines = [...movementEventsByTeam.entries()].map(([teamId, events]) => ({ teamId, events }));

  const arrivalOrderByChapter = challenge.chapters.map((chapter) => ({
    chapter,
    arrivalOrder: rankTeamsByChapterArrival(teamTimelines, chapter.distanceGoal),
  }));
  const chaptersWonFirstByTeam = new Map<string, number>();
  for (const { arrivalOrder } of arrivalOrderByChapter) {
    const winner = arrivalOrder[0];
    if (winner) chaptersWonFirstByTeam.set(winner, (chaptersWonFirstByTeam.get(winner) ?? 0) + 1);
  }
  const comebackTeams = teamsThatWentFromLastToFirst(
    // Teams with no activity at all still count as standing in last place.
    challenge.teams.map((team) => ({ teamId: team.id, events: movementEventsByTeam.get(team.id) ?? [] }))
  );

  // --- 2. Participation + per-user streak bonuses + achievements ---------
  for (const [userId, userActivities] of activitiesByUser) {
    const teamId = teamIdByUserId.get(userId);

    // Personal awards carry no teamId: team standings sum VP by team, so
    // tagging these would make a team's VP grow with its headcount.
    vpRows.push({ userId, challengeId, amount: scoringConfig.vp.participationBonus, reason: "participation_bonus" });

    const dailyGoalMet: Record<string, boolean> = {};
    for (const [day, steps] of stepsByDay(userActivities, challenge.timezone)) {
      dailyGoalMet[day] = metDailyGoal(steps, scoringConfig);
    }

    // Settlement covers the whole challenge, so every streak counts - not
    // just the one still running on the last day.
    const runs = streakRuns(dailyGoalMet);
    const milestones = runs.reduce(
      (sum, run) => sum + streakMilestonesReached(run, scoringConfig.vp.streakMilestoneDays),
      0
    );
    if (milestones > 0) {
      vpRows.push({
        userId,
        challengeId,
        amount: milestones * scoringConfig.vp.streakBonus,
        reason: "streak",
        metadata: { streakRuns: runs },
      });
    }

    const totalDistanceMiles =
      userActivities
        .filter((a: { activityType: string }) => a.activityType === "distance")
        .reduce((sum: number, a: { distanceMeters: number | null }) => sum + (a.distanceMeters ?? 0), 0) / 1609.34;
    const totalExerciseMinutes = userActivities
      .filter((a: { activityType: string }) => a.activityType === "exercise_minutes")
      .reduce((sum: number, a: { durationMinutes: number | null }) => sum + (a.durationMinutes ?? 0), 0);

    const facts: AchievementFacts = {
      totalActivitiesLogged: userActivities.length,
      longestStreakDays: Math.max(0, ...runs),
      totalDistanceMiles,
      totalExerciseMinutes,
      chaptersWonFirst: teamId ? chaptersWonFirstByTeam.get(teamId) ?? 0 : 0,
      helpedTeamReachDailyGoalCount: Object.values(dailyGoalMet).filter(Boolean).length,
      movedTeamFromLastToFirst: teamId ? comebackTeams.has(teamId) : false,
    };
    unlockedByUser.set(userId, evaluateUnlockedAchievements(facts));

    // Team daily-goal VP: award once per user per day the goal was hit,
    // attributed to their team (PRD Section 10: "Reach daily team goal +1").
    const daysGoalMet = Object.values(dailyGoalMet).filter(Boolean).length;
    if (daysGoalMet > 0 && teamId) {
      vpRows.push({ teamId, challengeId, amount: daysGoalMet * scoringConfig.vp.dailyTeamGoal, reason: "daily_team_goal" });
    }
  }

  // --- 3. Chapter-arrival bonuses ----------------------------------------
  for (const { chapter, arrivalOrder } of arrivalOrderByChapter) {
    for (const [index, teamId] of arrivalOrder.entries()) {
      vpRows.push({ teamId, challengeId, amount: scoringConfig.vp.chapterReached, reason: "chapter_reached", metadata: { chapter: chapter.name } });
      if (index === 0) {
        vpRows.push({
          teamId,
          challengeId,
          amount: scoringConfig.vp.firstToDestination + scoringConfig.vp.chapterCompleteBonus,
          reason: "first_to_destination",
          metadata: { chapter: chapter.name },
        });
      } else if (index === 1) {
        vpRows.push({ teamId, challengeId, amount: scoringConfig.vp.secondToDestination, reason: "second_to_destination", metadata: { chapter: chapter.name } });
      }
    }
  }

  // --- 4. Write everything at once ----------------------------------------
  const unlockedKeys = new Map([...unlockedByUser.values()].flat().map((a) => [a.key, a]));
  await prisma.$transaction(async (tx) => {
    await tx.vpTransaction.createMany({ data: vpRows });
    // Each achievement definition once, not once per user who unlocked it.
    const achievementIdByKey = new Map<string, string>();
    for (const achievement of unlockedKeys.values()) {
      const row = await tx.achievement.upsert({
        where: { key: achievement.key },
        create: { key: achievement.key, name: achievement.name, description: achievement.description, emoji: achievement.emoji },
        update: {},
      });
      achievementIdByKey.set(achievement.key, row.id);
    }
    for (const [userId, unlocked] of unlockedByUser) {
      for (const achievement of unlocked) {
        const achievementId = achievementIdByKey.get(achievement.key)!;
        await tx.userAchievement.upsert({
          where: { userId_achievementId_challengeId: { userId, achievementId, challengeId } },
          create: { userId, achievementId, challengeId },
          update: {},
        });
      }
    }
  });
}
