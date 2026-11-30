import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { PrismaClient, type Prisma } from "@prisma/client";
import { createTestDatabase } from "../helpers/testDatabase.js";
import { ingestActivityForUser } from "../../src/providers/ingest.js";
import { getProvider } from "../../src/providers/registry.js";
import type { NormalizedActivity } from "../../src/shared/types.js";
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

/** Makes a registered provider return fixed records for the duration of `run`. */
async function withRecords<T>(provider: "garmin" | "apple_health", records: NormalizedActivity[], run: () => Promise<T>) {
  const target = getProvider(provider);
  const original = target.fetchActivities;
  target.fetchActivities = async () => records.map((r) => ({ ...r }));
  try {
    return await run();
  } finally {
    target.fetchActivities = original;
  }
}

describe("ingest edge cases against a database", () => {
  const walk = (provider: "garmin" | "apple_health", sourceId: string, start: string, end: string): NormalizedActivity => ({
    userId: "ignored",
    provider,
    activityType: "steps",
    startTime: new Date(start),
    endTime: new Date(end),
    steps: 4000,
    sourceId,
  });

  it("keeps the stored row (same id) when a provider sends a record twice", async () => {
    const { challenge, user } = await setup();
    const u = await user("u");
    await prisma.deviceConnection.create({ data: { userId: u.id, provider: "garmin" } });
    const g1 = walk("garmin", "g1", "2026-11-03T17:00:00Z", "2026-11-03T18:00:00Z");
    await withRecords("garmin", [g1], () => ingest(u.id, challenge.id));
    const before = await prisma.activity.findFirstOrThrow({ where: { userId: u.id } });
    const result = await withRecords("garmin", [g1, g1], () => ingest(u.id, challenge.id));
    const after = await prisma.activity.findMany({ where: { userId: u.id } });
    expect(after.map((r) => r.id)).toEqual([before.id]);
    expect(result).toMatchObject({ stored: 1, removed: 0, deduped: 0 });
  });

  it("dedups against a stored row that ends exactly where the next sync window starts", async () => {
    const { challenge, user } = await setup();
    const u = await user("u");
    await prisma.deviceConnection.create({ data: { userId: u.id, provider: "apple_health" } });
    const boundary = "2026-11-03T18:00:00Z";
    await withRecords("apple_health", [walk("apple_health", "a1", "2026-11-03T16:00:00Z", boundary)], () =>
      ingestActivityForUser(prisma, { userId: u.id, challengeId: challenge.id, since, until: new Date(boundary), timeZone: TZ, antiCheatMode: "moderate" })
    );
    await prisma.deviceConnection.create({ data: { userId: u.id, provider: "garmin" } });
    await withRecords("garmin", [walk("garmin", "g1", "2026-11-03T16:00:00Z", boundary)], () =>
      withRecords("apple_health", [], () =>
        ingestActivityForUser(prisma, { userId: u.id, challengeId: challenge.id, since: new Date(boundary), until, timeZone: TZ, antiCheatMode: "moderate" })
      )
    );
    const rows = await prisma.activity.findMany({ where: { userId: u.id } });
    expect(rows.map((r) => r.provider)).toEqual(["apple_health"]);
  });

  it("doesn't store overlapping records when two syncs for one user run at once", async () => {
    const { challenge, user } = await setup();
    const u = await user("u");
    await prisma.deviceConnection.create({ data: { userId: u.id, provider: "apple_health" } });
    await prisma.deviceConnection.create({ data: { userId: u.id, provider: "garmin" } });
    const a1 = walk("apple_health", "a1", "2026-11-03T17:00:00Z", "2026-11-03T18:00:00Z");
    const g1 = walk("garmin", "g1", "2026-11-03T17:00:00Z", "2026-11-03T18:00:00Z");
    // Each sync sees only one provider's copy (the other returned nothing that time).
    const apple = getProvider("apple_health");
    const garmin = getProvider("garmin");
    const [appleFetch, garminFetch] = [apple.fetchActivities, garmin.fetchActivities];
    let call = 0;
    apple.fetchActivities = async () => (call++ % 2 === 0 ? [{ ...a1 }] : []);
    garmin.fetchActivities = async () => (call % 2 === 0 ? [{ ...g1 }] : []);
    try {
      await Promise.all([ingest(u.id, challenge.id), ingest(u.id, challenge.id)]);
    } finally {
      apple.fetchActivities = appleFetch;
      garmin.fetchActivities = garminFetch;
    }
    const rows = await prisma.activity.findMany({ where: { userId: u.id, activityType: "steps" } });
    expect(rows).toHaveLength(1);
  });
});

describe("settlement against a database", () => {
  it("doesn't let a day that hasn't closed yet decide chapter arrivals", async () => {
    const { challenge, user } = await setup([10]);
    const team = await prisma.team.create({ data: { challengeId: challenge.id, name: "A" } });
    const u = await user("u");
    await prisma.teamMembership.create({ data: { userId: u.id, teamId: team.id } });
    // All of the team's activity is on Nov 4, which closes at Nov 5 00:00 PST.
    await prisma.activity.create({
      data: { userId: u.id, challengeId: challenge.id, provider: "garmin", activityType: "steps", steps: 5000, sourceId: "d4",
        startTime: new Date("2026-11-04T17:00:00Z"), endTime: new Date("2026-11-04T18:00:00Z") },
    });
    const arrivals = () => prisma.vpTransaction.count({ where: { challengeId: challenge.id, reason: "chapter_reached" } });

    await settleChallenge(prisma, challenge.id, new Date("2026-11-04T20:00:00Z")); // mid-day Nov 4
    expect(await arrivals()).toBe(0);
    await prisma.vpTransaction.deleteMany({ where: { challengeId: challenge.id } });
    await settleChallenge(prisma, challenge.id, new Date("2026-11-05T09:00:00Z")); // after Nov 4 closed
    expect(await arrivals()).toBe(1);
  });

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
