import { Router } from "express";
import { z } from "zod";
import { prisma } from "../db.js";
import { challengeIdQuery, createTeamSchema } from "../schemas.js";
import { HttpError } from "../httpError.js";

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

  // Every check runs inside the transaction that makes the move, so two
  // concurrent moves can't both pass the participant limit or leave one user
  // on two teams (SQLite runs one write transaction at a time).
  const membership = await prisma.$transaction(async (tx) => {
    const toTeam = await tx.team.findUnique({ where: { id: toTeamId }, include: { challenge: true } });
    if (!toTeam) throw new HttpError(404, "Target team not found");
    const user = await tx.user.findUnique({ where: { id: userId }, select: { organizationId: true } });
    if (!user) throw new HttpError(404, "User not found");
    if (user.organizationId !== toTeam.challenge.organizationId) {
      throw new HttpError(400, "User belongs to a different organization than the challenge");
    }

    const current = await tx.teamMembership.findFirst({
      where: { userId, team: { challengeId: toTeam.challengeId } },
      include: { team: true },
    });
    // Already there: re-creating the membership would drop isCaptain and reset joinedAt.
    if (current?.teamId === toTeamId) return current;
    if (toTeam.isLocked) throw new HttpError(409, "Target team is locked");
    if (current?.team.isLocked) throw new HttpError(409, "The participant's current team is locked");

    // participantLimit caps the whole challenge; a move within it doesn't add anyone.
    const limit = toTeam.challenge.participantLimit;
    if (limit !== null && !current) {
      const participants = await tx.teamMembership.count({ where: { team: { challengeId: toTeam.challengeId } } });
      if (participants >= limit) throw new HttpError(409, `The challenge is full (${limit} participants)`);
    }

    // Leave the old team and join the new one together, so a failure can't strand the participant.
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
