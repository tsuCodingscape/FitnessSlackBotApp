import { Router } from "express";
import type { Prisma } from "@prisma/client";
import { prisma } from "../db.js";
import { DEFAULT_SCORING_CONFIG } from "../../shared/types.js";
import {
  canChangeStatus,
  createChallengeSchema,
  mergeScoringConfig,
  optionalOrganizationQuery,
  resolveDate,
  resolveScoringConfig,
  updateChallengeSchema,
} from "../schemas.js";
import { HttpError } from "../httpError.js";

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
        scoringConfig: input.scoringConfig as unknown as Prisma.InputJsonObject,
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
  const { endDate: endDateInput, scoringConfig: scoringPatch, ...changes } = parsed.data;

  let endDate: Date | undefined;
  if (endDateInput !== undefined) {
    const resolved = resolveDate(endDateInput, existing.timezone);
    if (!resolved || resolved <= existing.startDate) {
      res.status(400).json({ error: "endDate must be a valid date after the challenge's startDate" });
      return;
    }
    // Chapters must stay inside the challenge, as they must on create.
    const lastChapter = await prisma.chapter.findFirst({ where: { challengeId: existing.id }, orderBy: { endDate: "desc" } });
    if (lastChapter && lastChapter.endDate > resolved) {
      res.status(400).json({ error: `endDate is before chapter "${lastChapter.name}" ends` });
      return;
    }
    endDate = resolved;
  }

  // A partial scoringConfig changes only the fields it names.
  let scoringConfig: Prisma.InputJsonObject | undefined;
  if (scoringPatch !== undefined) {
    const current = mergeScoringConfig(DEFAULT_SCORING_CONFIG, existing.scoringConfig as Parameters<typeof mergeScoringConfig>[1]);
    const scoring = resolveScoringConfig(current, scoringPatch);
    if ("error" in scoring) {
      res.status(400).json({ error: scoring.error });
      return;
    }
    scoringConfig = scoring.config as unknown as Prisma.InputJsonObject;
  }

  const data = { ...changes, ...(endDate ? { endDate } : {}), ...(scoringConfig ? { scoringConfig } : {}) };
  // The status rules are checked inside the transaction that applies the change,
  // so two concurrent requests can't both pass them (SQLite runs one write
  // transaction at a time).
  const updated = await prisma.$transaction(async (tx) => {
    const current = await tx.challenge.findUniqueOrThrow({ where: { id: existing.id } });
    if (changes.status && !canChangeStatus(current.status, changes.status)) {
      throw new HttpError(409, `Can't change status from "${current.status}" to "${changes.status}"`);
    }
    // The Slack app shows one active challenge per organization; a second one
    // would silently replace the running challenge everywhere.
    if (changes.status === "active" && current.status !== "active") {
      const otherActive = await tx.challenge.findFirst({
        where: { organizationId: current.organizationId, status: "active", id: { not: current.id } },
        select: { name: true },
      });
      if (otherActive) throw new HttpError(409, `"${otherActive.name}" is already active in this organization`);
    }

    const result = await tx.challenge.update({ where: { id: current.id }, data });
    // Every admin change is logged for transparency (Section 30).
    await tx.auditLog.create({
      data: {
        organizationId: current.organizationId,
        challengeId: current.id,
        actorSlackId: req.header("x-actor-slack-id") ?? "unknown",
        action: "challenge.updated",
        details: JSON.parse(JSON.stringify({ ...data, ...(scoringPatch ? { scoringConfig: scoringPatch } : {}) })),
      },
    });
    return result;
  });

  res.json(updated);
});
