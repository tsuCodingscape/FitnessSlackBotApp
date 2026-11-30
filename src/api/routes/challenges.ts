import { Router } from "express";
import type { Prisma } from "@prisma/client";
import { prisma } from "../db.js";
import { DEFAULT_SCORING_CONFIG } from "../../shared/types.js";
import {
  canChangeStatus,
  createChallengeSchema,
  optionalOrganizationQuery,
  resolveDate,
  updateChallengeSchema,
} from "../schemas.js";

export const challengesRouter = Router();

// Challenge Builder: create (PRD Section 21-24).
challengesRouter.post("/", async (req, res) => {
  const parsed = createChallengeSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const input = parsed.data;

  // The challenge and its audit row are written together or not at all.
  const challenge = await prisma.$transaction(async (tx) => {
    const created = await tx.challenge.create({
      data: {
        organizationId: input.organizationId,
        name: input.name,
        description: input.description,
        startDate: input.startDate,
        endDate: input.endDate,
        timezone: input.timezone,
        competitionMode: input.competitionMode,
        difficulty: input.difficulty,
        participantLimit: input.participantLimit,
        visibilityMode: input.visibilityMode,
        antiCheatMode: input.antiCheatMode,
        allowManualEntry: input.allowManualEntry,
        terminology: input.terminology ?? {},
        scoringConfig: (input.scoringConfig ?? DEFAULT_SCORING_CONFIG) as unknown as Prisma.InputJsonObject,
        status: "draft",
        chapters: { create: input.chapters },
        ...(input.theme
          ? {
              theme: {
                create: {
                  key: input.theme.key,
                  displayName: input.theme.displayName,
                  primaryColor: input.theme.primaryColor ?? "#2563eb",
                  accentColor: input.theme.accentColor ?? "#f97316",
                  logoUrl: input.theme.logoUrl,
                  boardEmojis: input.theme.boardEmojis ?? [],
                },
              },
            }
          : {}),
      },
      include: { chapters: true, theme: true },
    });
    await tx.auditLog.create({
      data: {
        organizationId: input.organizationId,
        challengeId: created.id,
        actorSlackId: req.header("x-actor-slack-id") ?? "unknown",
        action: "challenge.created",
        details: { name: created.name },
      },
    });
    return created;
  });

  res.status(201).json(challenge);
});

challengesRouter.get("/", async (req, res) => {
  const query = optionalOrganizationQuery.safeParse(req.query);
  if (!query.success) {
    res.status(400).json({ error: query.error.flatten() });
    return;
  }
  const { organizationId } = query.data;
  const challenges = await prisma.challenge.findMany({
    where: organizationId ? { organizationId } : undefined,
    include: { chapters: true, theme: true, teams: true, prizes: true },
    orderBy: { createdAt: "desc" },
  });
  res.json(challenges);
});

challengesRouter.get("/:id", async (req, res) => {
  const challenge = await prisma.challenge.findUnique({
    where: { id: req.params.id },
    include: { chapters: true, theme: true, teams: { include: { memberships: true } }, prizes: true, events: true },
  });
  if (!challenge) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  res.json(challenge);
});

// Admin controls (PRD Section 30): start/pause/end, adjust scoring, difficulty, theme, etc.
challengesRouter.patch("/:id", async (req, res) => {
  const parsed = updateChallengeSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() });
    return;
  }
  const existing = await prisma.challenge.findUnique({ where: { id: req.params.id } });
  if (!existing) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  const { endDate: endDateInput, ...changes } = parsed.data;

  let endDate: Date | undefined;
  if (endDateInput !== undefined) {
    const resolved = resolveDate(endDateInput, existing.timezone);
    if (!resolved || resolved <= existing.startDate) {
      res.status(400).json({ error: "endDate must be a valid date after the challenge's startDate" });
      return;
    }
    endDate = resolved;
  }

  if (changes.status && !canChangeStatus(existing.status, changes.status)) {
    res.status(409).json({ error: `Can't change status from "${existing.status}" to "${changes.status}"` });
    return;
  }
  // The Slack app shows one active challenge per organization; a second one
  // would silently replace the running challenge everywhere.
  if (changes.status === "active" && existing.status !== "active") {
    const otherActive = await prisma.challenge.findFirst({
      where: { organizationId: existing.organizationId, status: "active", id: { not: existing.id } },
      select: { id: true, name: true },
    });
    if (otherActive) {
      res.status(409).json({ error: `"${otherActive.name}" is already active in this organization` });
      return;
    }
  }

  const data = { ...changes, ...(endDate ? { endDate } : {}) };
  const updated = await prisma.$transaction(async (tx) => {
    const result = await tx.challenge.update({ where: { id: existing.id }, data });
    // Every admin change is logged for transparency (Section 30).
    await tx.auditLog.create({
      data: {
        organizationId: existing.organizationId,
        challengeId: existing.id,
        actorSlackId: req.header("x-actor-slack-id") ?? "unknown",
        action: "challenge.updated",
        details: JSON.parse(JSON.stringify(data)),
      },
    });
    return result;
  });

  res.json(updated);
});
