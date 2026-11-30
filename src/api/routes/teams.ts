import { Router } from "express";
import { z } from "zod";
import { prisma } from "../db.js";
import { challengeIdQuery, createTeamSchema } from "../schemas.js";

export const teamsRouter = Router();

teamsRouter.post("/", async (req, res) => {
  const parsed = createTeamSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const team = await prisma.team.create({ data: parsed.data });
  res.status(201).json(team);
});

teamsRouter.get("/", async (req, res) => {
  // Required: without it every challenge's teams (and their members) would be returned.
  const query = challengeIdQuery.safeParse(req.query);
  if (!query.success) {
    res.status(400).json({ error: query.error.flatten() });
    return;
  }
  const { challengeId } = query.data;
  const teams = await prisma.team.findMany({
    where: { challengeId },
    include: { memberships: { include: { user: true } } },
  });
  res.json(teams);
});

// Participant management (PRD Section 29): move between teams, lock teams, etc.
const moveParticipantSchema = z.object({
  userId: z.string(),
  toTeamId: z.string(),
});

teamsRouter.post("/move-participant", async (req, res) => {
  const parsed = moveParticipantSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const { userId, toTeamId } = parsed.data;

  const toTeam = await prisma.team.findUnique({ where: { id: toTeamId }, include: { challenge: true } });
  if (!toTeam) {
    res.status(404).json({ error: "Target team not found" });
    return;
  }
  const current = await prisma.teamMembership.findFirst({
    where: { userId, team: { challengeId: toTeam.challengeId } },
    include: { team: true },
  });
  // Already there: re-creating the membership would drop isCaptain and reset joinedAt.
  if (current?.teamId === toTeamId) {
    res.json(current);
    return;
  }
  if (toTeam.isLocked) {
    res.status(409).json({ error: "Target team is locked" });
    return;
  }
  if (current?.team.isLocked) {
    res.status(409).json({ error: "The participant's current team is locked" });
    return;
  }
  // participantLimit caps the whole challenge; a move within it doesn't add anyone.
  const limit = toTeam.challenge.participantLimit;
  if (limit !== null && !current) {
    const participants = await prisma.teamMembership.count({ where: { team: { challengeId: toTeam.challengeId } } });
    if (participants >= limit) {
      res.status(409).json({ error: `The challenge is full (${limit} participants)` });
      return;
    }
  }

  // Leave the old team and join the new one together, so a failure can't strand the participant.
  const membership = await prisma.$transaction(async (tx) => {
    if (current) await tx.teamMembership.delete({ where: { id: current.id } });
    const created = await tx.teamMembership.create({ data: { userId, teamId: toTeamId } });
    await tx.auditLog.create({
      data: {
        organizationId: toTeam.challenge.organizationId,
        challengeId: toTeam.challengeId,
        actorSlackId: req.header("x-actor-slack-id") ?? "unknown",
        action: "participant.moved_team",
        details: { userId, fromTeamId: current?.teamId ?? null, toTeamId },
      },
    });
    return created;
  });

  res.json(membership);
});

const lockTeamSchema = z.object({ locked: z.boolean() });

teamsRouter.patch("/:id/lock", async (req, res) => {
  const parsed = lockTeamSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const team = await prisma.team.update({ where: { id: req.params.id }, data: { isLocked: parsed.data.locked } });
  res.json(team);
});
