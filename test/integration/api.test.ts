import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createTestDatabase } from "../helpers/testDatabase.js";

const KEY = "test-admin-key";
let server: Server;
let base: string;
let prisma: (typeof import("../../src/api/db.js"))["prisma"];

beforeAll(async () => {
  // The API's Prisma client reads DATABASE_URL when its module loads, so set it first.
  process.env.DATABASE_URL = createTestDatabase();
  process.env.ADMIN_API_KEY = KEY;
  const [{ app }, db] = await Promise.all([import("../../src/api/app.js"), import("../../src/api/db.js")]);
  prisma = db.prisma;
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 60_000);

afterAll(async () => {
  server?.close();
  await prisma?.$disconnect();
});

async function api(method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json", "x-admin-api-key": KEY },
    body: typeof body === "string" ? body : body === undefined ? undefined : JSON.stringify(body),
  });
  // Response bodies are loosely typed on purpose: tests read whichever fields they check.
  const json: any = await res.json().catch(() => null);
  return { status: res.status, body: json };
}

let orgCounter = 0;
async function org() {
  orgCounter += 1;
  return prisma.organization.create({ data: { name: `Org ${orgCounter}`, slackTeamId: `T-${orgCounter}-${Date.now()}` } });
}

const challengeBody = (organizationId: string, overrides: Record<string, unknown> = {}) => ({
  organizationId,
  name: "Winter Walk",
  startDate: "2026-12-01",
  endDate: "2026-12-29",
  timezone: "America/Los_Angeles",
  chapters: [
    { order: 1, name: "One", startDate: "2026-12-01", endDate: "2026-12-15", distanceGoal: 500 },
    { order: 2, name: "Two", startDate: "2026-12-15", endDate: "2026-12-29", distanceGoal: 1000 },
  ],
  ...overrides,
});

describe("admin API", () => {
  it("never returns device OAuth tokens", async () => {
    const { id: organizationId } = await org();
    const user = await prisma.user.create({ data: { organizationId, slackUserId: "U1", displayName: "Ana" } });
    await prisma.deviceConnection.create({
      data: { userId: user.id, provider: "fitbit", accessToken: "SECRET-ACCESS", refreshToken: "SECRET-REFRESH" },
    });
    const devices = await api("GET", `/api/participants/${user.id}/devices`);
    const participants = await api("GET", `/api/participants?organizationId=${organizationId}`);
    expect(devices.status).toBe(200);
    expect(JSON.stringify(devices.body)).not.toContain("SECRET");
    expect(JSON.stringify(participants.body)).not.toContain("SECRET");
  });

  it("returns 400, not 500, for a repeated or missing query parameter", async () => {
    expect((await api("GET", "/api/prizes?challengeId=a&challengeId=b")).status).toBe(400);
    expect((await api("GET", "/api/prizes")).status).toBe(400);
    expect((await api("GET", "/api/teams?challengeId=a&challengeId=b")).status).toBe(400);
    expect((await api("GET", "/api/participants")).status).toBe(400);
  });

  it("rejects inverted dates and chapter goals that don't rise", async () => {
    const { id } = await org();
    expect((await api("POST", "/api/challenges", challengeBody(id, { endDate: "2026-11-01" }))).status).toBe(400);
    const descending = challengeBody(id);
    descending.chapters[1].distanceGoal = 100;
    expect((await api("POST", "/api/challenges", descending)).status).toBe(400);
  });

  it("stores a bare date as local midnight in the challenge's timezone", async () => {
    const { id } = await org();
    const created = await api("POST", "/api/challenges", challengeBody(id));
    expect(created.status).toBe(201);
    expect(created.body.startDate).toBe("2026-12-01T08:00:00.000Z");
  });

  it("allows only one active challenge per organization and blocks invalid status changes", async () => {
    const { id } = await org();
    const first = await api("POST", "/api/challenges", challengeBody(id));
    const second = await api("POST", "/api/challenges", challengeBody(id, { name: "Second" }));
    expect((await api("PATCH", `/api/challenges/${first.body.id}`, { status: "active" })).status).toBe(200);
    expect((await api("PATCH", `/api/challenges/${second.body.id}`, { status: "active" })).status).toBe(409);

    expect((await api("PATCH", `/api/challenges/${first.body.id}`, { status: "completed" })).status).toBe(200);
    expect((await api("PATCH", `/api/challenges/${first.body.id}`, { status: "draft" })).status).toBe(409);
    expect((await api("PATCH", `/api/challenges/${second.body.id}`, { endDate: "2026-11-01" })).status).toBe(400);
  });

  it("moves participants without losing captaincy, leaving a locked team, or passing the participant limit", async () => {
    const { id: organizationId } = await org();
    const created = await api("POST", "/api/challenges", challengeBody(organizationId, { participantLimit: 2 }));
    const challengeId = created.body.id;
    const teamA = (await api("POST", "/api/teams", { challengeId, name: "A" })).body;
    const teamB = (await api("POST", "/api/teams", { challengeId, name: "B" })).body;
    const [captain, other, extra] = await Promise.all(
      ["cap", "other", "extra"].map((n) => prisma.user.create({ data: { organizationId, slackUserId: n, displayName: n } }))
    );
    await prisma.teamMembership.create({ data: { userId: captain.id, teamId: teamA.id, isCaptain: true } });

    // Moving someone onto the team they're already on is a no-op, not a demotion.
    const same = await api("POST", "/api/teams/move-participant", { userId: captain.id, toTeamId: teamA.id });
    expect(same.status).toBe(200);
    expect(same.body.isCaptain).toBe(true);

    // Two participants fill the challenge.
    expect((await api("POST", "/api/teams/move-participant", { userId: other.id, toTeamId: teamB.id })).status).toBe(200);
    expect((await api("POST", "/api/teams/move-participant", { userId: extra.id, toTeamId: teamB.id })).status).toBe(409);

    // A locked team can't be left.
    await api("PATCH", `/api/teams/${teamA.id}/lock`, { locked: true });
    expect((await api("POST", "/api/teams/move-participant", { userId: captain.id, toTeamId: teamB.id })).status).toBe(409);
  });

  it("keeps chapters inside the challenge when the end date moves", async () => {
    const { id } = await org();
    const created = await api("POST", "/api/challenges", challengeBody(id));
    expect((await api("PATCH", `/api/challenges/${created.body.id}`, { endDate: "2026-12-20" })).status).toBe(400);
    expect((await api("PATCH", `/api/challenges/${created.body.id}`, { endDate: "2027-01-05" })).status).toBe(200);
  });

  it("changes only the scoring fields a PATCH names, and rejects unknown fields", async () => {
    const { id } = await org();
    const created = await api("POST", "/api/challenges", challengeBody(id));
    const patched = await api("PATCH", `/api/challenges/${created.body.id}`, { scoringConfig: { vp: { dailyTeamGoal: 4 } } });
    expect(patched.status).toBe(200);
    expect(patched.body.scoringConfig.vp.dailyTeamGoal).toBe(4);
    expect(patched.body.scoringConfig.vp.firstToDestination).toBe(3);
    expect((await api("PATCH", `/api/challenges/${created.body.id}`, { name: "Renamed" })).status).toBe(400);
  });

  it("lets an admin cancel a draft, and reopen a challenge only when nothing else is active", async () => {
    const { id } = await org();
    const draft = await api("POST", "/api/challenges", challengeBody(id));
    expect((await api("PATCH", `/api/challenges/${draft.body.id}`, { status: "completed" })).status).toBe(200);
    const running = await api("POST", "/api/challenges", challengeBody(id, { name: "Running" }));
    await api("PATCH", `/api/challenges/${running.body.id}`, { status: "active" });
    expect((await api("PATCH", `/api/challenges/${draft.body.id}`, { status: "active" })).status).toBe(409);
    await api("PATCH", `/api/challenges/${running.body.id}`, { status: "completed" });
    expect((await api("PATCH", `/api/challenges/${draft.body.id}`, { status: "active" })).status).toBe(200);
  });

  it("returns 404 for an unknown user and 400 for a user from another organization", async () => {
    const { id: organizationId } = await org();
    const { id: otherOrg } = await org();
    const created = await api("POST", "/api/challenges", challengeBody(organizationId));
    const team = (await api("POST", "/api/teams", { challengeId: created.body.id, name: "A" })).body;
    const outsider = await prisma.user.create({ data: { organizationId: otherOrg, slackUserId: "outsider", displayName: "O" } });
    expect((await api("POST", "/api/teams/move-participant", { userId: "nope", toTeamId: team.id })).status).toBe(404);
    expect((await api("POST", "/api/teams/move-participant", { userId: outsider.id, toTeamId: team.id })).status).toBe(400);
  });

  it("returns 200 when re-inviting an existing participant", async () => {
    const { id: organizationId } = await org();
    const body = { organizationId, slackUserId: "U-repeat", displayName: "Sam" };
    expect((await api("POST", "/api/participants/invite", body)).status).toBe(201);
    expect((await api("POST", "/api/participants/invite", body)).status).toBe(200);
  });

  it("returns 400 for a malformed JSON body", async () => {
    expect((await api("POST", "/api/teams", '{"name": }')).status).toBe(400);
  });
});
