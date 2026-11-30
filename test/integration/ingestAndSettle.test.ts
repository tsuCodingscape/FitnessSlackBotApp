import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { PrismaClient, type Prisma } from "@prisma/client";
import { createTestDatabase } from "../helpers/testDatabase.js";
import { ingestActivityForUser } from "../../src/providers/ingest.js";
import { settleChallenge } from "../../src/scripts/settleChallenge.js";
import { DEFAULT_SCORING_CONFIG } from "../../src/shared/types.js";

const TZ = "America/Los_Angeles";
const since = new Date("2026-11-02T08:00:00Z"); // Nov 2, 00:00 PST
const until = new Date("2026-11-05T08:00:00Z"); // Nov 5, 00:00 PST

let prisma: PrismaClient;

beforeAll(async () => {
  prisma = new PrismaClient({ datasources: { db: { url: createTestDatabase() } } });
}, 60_000);

afterAll(async () => {
  await prisma?.$disconnect();
});

async function setup(chapterGoals = [500, 1000]) {
  const org = await prisma.organization.create({ data: { name: "Org", slackTeamId: `T${Math.random()}` } });
  const challenge = await prisma.challenge.create({
    data: {
      organizationId: org.id,
      name: "Test",
      startDate: since,
      endDate: until,
      timezone: TZ,
      status: "active",
      scoringConfig: DEFAULT_SCORING_CONFIG as unknown as Prisma.InputJsonObject,
      chapters: {
        create: chapterGoals.map((distanceGoal, i) => ({ order: i + 1, name: `C${i + 1}`, startDate: since, endDate: until, distanceGoal })),
      },
    },
  });
  const user = (name: string) => prisma.user.create({ data: { organizationId: org.id, slackUserId: `U-${name}-${Math.random()}`, displayName: name } });
  return { org, challenge, user };
}

const ingest = (userId: string, challengeId: string) =>
  ingestActivityForUser(prisma, { userId, challengeId, since, until, timeZone: TZ, antiCheatMode: "moderate" });

describe("ingest against a database", () => {
  it("lets two users store the same provider sourceId without overwriting each other", async () => {
    const { challenge, user } = await setup();
    const [u, v] = [await user("u"), await user("v")];
    const row = { challengeId: challenge.id, provider: "fitbit", activityType: "steps", startTime: since, endTime: since, sourceId: "2026-11-03" };
    await prisma.activity.create({ data: { ...row, userId: u.id, steps: 5000 } });
    await prisma.activity.create({ data: { ...row, userId: v.id, steps: 20000 } });
    const rows = await prisma.activity.findMany({ where: { challengeId: challenge.id, sourceId: "2026-11-03" }, orderBy: { steps: "asc" } });
    expect(rows.map((r) => [r.userId, r.steps])).toEqual([[u.id, 5000], [v.id, 20000]]);
  });

  it("rewrites every field of a re-synced record, leaving nothing stale", async () => {
    const { challenge, user } = await setup();
    const u = await user("u");
    await prisma.deviceConnection.create({ data: { userId: u.id, provider: "garmin" } });
    await ingest(u.id, challenge.id);
    const fresh = await prisma.activity.findFirstOrThrow({ where: { userId: u.id, activityType: "steps" }, orderBy: { startTime: "asc" } });

    // Corrupt the stored row the way an older sync might have left it.
    await prisma.activity.update({
      where: { id: fresh.id },
      data: { activityType: "distance", startTime: new Date("2026-11-01T12:00:00Z"), distanceMeters: 5, steps: 1 },
    });
    await ingest(u.id, challenge.id);
    const after = await prisma.activity.findUniqueOrThrow({ where: { id: fresh.id } });
    expect([after.activityType, after.startTime.toISOString(), after.steps, after.distanceMeters]).toEqual([
      "steps",
      fresh.startTime.toISOString(),
      fresh.steps,
      null,
    ]);
  });

  it("removes stored rows that a later, higher-priority provider supersedes, and keeps them out after it disconnects", async () => {
    const { challenge, user } = await setup();
    const u = await user("u");
    await prisma.deviceConnection.create({ data: { userId: u.id, provider: "garmin" } });
    await ingest(u.id, challenge.id);
    expect(await prisma.activity.count({ where: { userId: u.id, provider: "garmin" } })).toBeGreaterThan(0);

    // Apple Health connected later: it reports the same days and outranks Garmin.
    const apple = await prisma.deviceConnection.create({ data: { userId: u.id, provider: "apple_health" } });
    const result = await ingest(u.id, challenge.id);
    expect(result.removed).toBeGreaterThan(0);
    // Apple reports steps and distance every day, so Garmin's versions of those
    // must be gone. (Garmin exercise minutes can legitimately stay on a day
    // Apple logged none: nothing overlaps them.)
    const providers = async () =>
      (
        await prisma.activity.findMany({
          where: { userId: u.id, activityType: { in: ["steps", "distance"] } },
          select: { provider: true },
        })
      ).map((r) => r.provider);
    expect(new Set(await providers())).toEqual(new Set(["apple_health"]));

    // Apple disconnected: its stored rows still cover those days, so Garmin's don't come back.
    await prisma.deviceConnection.update({ where: { id: apple.id }, data: { status: "disconnected" } });
    await ingest(u.id, challenge.id);
    expect(new Set(await providers())).toEqual(new Set(["apple_health"]));
  });
});

describe("settlement against a database", () => {
  it("doesn't put personal awards on the team, so team VP doesn't grow with headcount", async () => {
    const { challenge, user } = await setup();
    const team = await prisma.team.create({ data: { challengeId: challenge.id, name: "A" } });
    for (const name of ["a1", "a2"]) {
      const u = await user(name);
      await prisma.teamMembership.create({ data: { userId: u.id, teamId: team.id } });
      await prisma.deviceConnection.create({ data: { userId: u.id, provider: "fitbit" } });
      await ingest(u.id, challenge.id);
    }
    await settleChallenge(prisma, challenge.id);
    const personal = await prisma.vpTransaction.findMany({
      where: { challengeId: challenge.id, reason: { in: ["participation_bonus", "streak"] } },
    });
    expect(personal.length).toBeGreaterThan(0);
    expect(personal.every((row) => row.teamId === null && row.userId !== null)).toBe(true);
  });

  it("writes nothing when it fails part-way, so a retry can't double-award", async () => {
    const { challenge, user } = await setup([10]);
    const team = await prisma.team.create({ data: { challengeId: challenge.id, name: "A" } });
    const u = await user("u");
    await prisma.teamMembership.create({ data: { userId: u.id, teamId: team.id } });
    await prisma.deviceConnection.create({ data: { userId: u.id, provider: "garmin" } });
    await ingest(u.id, challenge.id);

    // A config missing a VP value (possible before scoringConfig was validated) fails at the first chapter bonus.
    const broken = { ...DEFAULT_SCORING_CONFIG, vp: { ...DEFAULT_SCORING_CONFIG.vp, chapterCompleteBonus: undefined } };
    await prisma.challenge.update({ where: { id: challenge.id }, data: { scoringConfig: JSON.parse(JSON.stringify(broken)) } });

    await expect(settleChallenge(prisma, challenge.id)).rejects.toThrow();
    expect(await prisma.vpTransaction.count({ where: { challengeId: challenge.id } })).toBe(0);
    expect(await prisma.userAchievement.count({ where: { challengeId: challenge.id } })).toBe(0);
  });
});
