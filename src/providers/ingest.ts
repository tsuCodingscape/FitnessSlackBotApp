import type { PrismaClient } from "@prisma/client";
import { getProvider } from "./registry.js";
import { deduplicateActivities } from "./dedup.js";
import { isValidNormalizedActivity } from "./normalize.js";
import { applyAntiCheatPolicy, type AntiCheatMode } from "./antiCheat.js";
import type { NormalizedActivity, ProviderKey } from "../shared/types.js";
import { startOfDayInTimezone } from "../game-engine/days.js";

/**
 * The end-to-end ingestion pipeline (PRD Section 31-37):
 *
 *   provider.fetchActivities()
 *     -> validate (and pin to the user and sync window)
 *     -> anti-cheat screening
 *     -> deduplicate across providers, including rows already stored
 *     -> upsert winners, remove stored rows that lost, in one transaction
 *        (DB-level @@unique([challengeId, userId, provider, sourceId]) is
 *        the final backstop against double-counting on repeated syncs)
 *
 * Called by the sync scheduler (every few minutes for real providers, or
 * on demand by the demo script) for one user across all of their connected
 * device providers at once, since de-dup has to happen across providers,
 * not per-provider.
 */
export async function ingestActivityForUser(
  prisma: PrismaClient,
  params: {
    userId: string;
    challengeId: string;
    since: Date;
    until: Date;
    /** The challenge's IANA timezone, so providers bucket daily totals by local day. */
    timeZone: string;
    antiCheatMode: AntiCheatMode;
  }
): Promise<IngestCounts> {
  const connections = await prisma.deviceConnection.findMany({
    where: { userId: params.userId, status: "connected" },
  });

  const fetched: NormalizedActivity[] = [];
  for (const connection of connections) {
    const provider = getProvider(connection.provider as ProviderKey);
    fetched.push(
      ...(await provider.fetchActivities({
        userId: params.userId,
        externalUserId: connection.externalUserId ?? connection.userId,
        since: params.since,
        until: params.until,
        timeZone: params.timeZone,
      }))
    );
  }

  // Reading what's stored, planning and writing happen in one transaction, so
  // two syncs for the same user can't each plan against a snapshot that
  // misses the other's rows (SQLite runs one write transaction at a time).
  const plan = await prisma.$transaction(async (tx) => {
    // Whole local days, from the start of `since`'s day: anti-cheat judges
    // daily totals, so it needs earlier rows from the same day too.
    const existing = await tx.activity.findMany({
      where: {
        userId: params.userId,
        challengeId: params.challengeId,
        startTime: { lt: params.until },
        endTime: { gte: startOfDayInTimezone(params.since, params.timeZone) },
      },
    });
    const plan = planIngest({
      ...params,
      fetched,
      existing: existing.map((row) => ({
        id: row.id,
        userId: row.userId,
        provider: row.provider as ProviderKey,
        activityType: row.activityType as NormalizedActivity["activityType"],
        startTime: row.startTime,
        endTime: row.endTime,
        steps: row.steps ?? undefined,
        distanceMeters: row.distanceMeters ?? undefined,
        durationMinutes: row.durationMinutes ?? undefined,
        calories: row.calories ?? undefined,
        sourceId: row.sourceId,
        flagged: row.flagged,
      })),
    });

    if (plan.removeIds.length) await tx.activity.deleteMany({ where: { id: { in: plan.removeIds } } });
    for (const { activity, flagged } of plan.store) {
      // Every field is written on update too, with absent metrics cleared,
      // so a re-sync that changes a record leaves nothing stale behind.
      const fields = {
        activityType: activity.activityType,
        startTime: activity.startTime,
        endTime: activity.endTime,
        steps: activity.steps ?? null,
        distanceMeters: activity.distanceMeters ?? null,
        durationMinutes: activity.durationMinutes ?? null,
        calories: activity.calories ?? null,
        flagged,
      };
      await tx.activity.upsert({
        where: {
          challengeId_userId_provider_sourceId: {
            challengeId: params.challengeId,
            userId: params.userId,
            provider: activity.provider,
            sourceId: activity.sourceId,
          },
        },
        create: { ...fields, userId: params.userId, challengeId: params.challengeId, provider: activity.provider, sourceId: activity.sourceId },
        update: fields,
      });
    }
    await tx.deviceConnection.updateMany({
      where: { userId: params.userId },
      data: { lastSyncAt: new Date() },
    });
    return plan;
  });

  return plan.counts;
}

export interface IngestCounts {
  /** Rows written (created or updated), flagged ones included. */
  stored: number;
  /** Stored but held for admin review, so not scored. */
  flagged: number;
  /** Dropped by strict anti-cheat. */
  rejected: number;
  /** Incoming records that lost to an overlapping record from a higher-priority provider. */
  deduped: number;
  /** Previously stored rows deleted because they now lose dedup or are rejected. */
  removed: number;
  /** Records that failed validation or fell outside the sync window. */
  invalid: number;
}

/** A row already in the Activity table. */
export interface StoredActivity extends NormalizedActivity {
  id: string;
  flagged: boolean;
}

/**
 * Decides what one sync should write, without touching the database.
 *
 * Dedup has to see rows stored by earlier syncs as well as this batch:
 * otherwise a higher-priority provider whose data arrives later (or a
 * provider that has since been disconnected) leaves both versions of the
 * same activity in the table, and both are scored.
 */
export function planIngest(params: {
  userId: string;
  since: Date;
  until: Date;
  timeZone: string;
  antiCheatMode: AntiCheatMode;
  fetched: NormalizedActivity[];
  existing: StoredActivity[];
}): { store: Array<{ activity: NormalizedActivity; flagged: boolean }>; removeIds: string[]; counts: IngestCounts } {
  const key = (a: NormalizedActivity) => `${a.provider}:${a.sourceId}`;

  // Records are always stored against the user being synced, and only for
  // the requested window. A record the provider sent twice (a retry, or
  // overlapping pages) is kept once, before anything counts it.
  const valid: NormalizedActivity[] = [];
  const seenKeys = new Set<string>();
  let invalid = 0;
  for (const fetched of params.fetched) {
    const a = { ...fetched, userId: params.userId };
    const inWindow = a.startTime.getTime() < params.until.getTime() && a.endTime.getTime() >= params.since.getTime();
    if (!isValidNormalizedActivity(a) || !inWindow) {
      invalid += 1;
      continue;
    }
    if (seenKeys.has(key(a))) continue;
    seenKeys.add(key(a));
    valid.push(a);
  }

  // Stored rows this sync didn't re-fetch still count: toward anti-cheat's
  // daily totals, and in dedup.
  const storedOnly = params.existing.filter((row) => !row.flagged && !seenKeys.has(key(row)));

  // Screen before dedup, so an implausible record from a high-priority
  // provider can't knock out a plausible one from another provider.
  const { accepted, flagged, rejected } = applyAntiCheatPolicy(valid, params.antiCheatMode, params.timeZone, storedOnly);
  const winners = new Set<NormalizedActivity>(deduplicateActivities([...accepted, ...storedOnly]));

  const acceptedWinners = accepted.filter((a) => winners.has(a));
  const keptKeys = new Set([...acceptedWinners, ...flagged].map(key));
  const losingKeys = new Set(
    [
      ...accepted.filter((a) => !winners.has(a)).map(key),
      ...storedOnly.filter((row) => !winners.has(row)).map(key),
      ...rejected.map(key),
    ].filter((k) => !keptKeys.has(k)) // a row being written now is never also deleted
  );
  const removeIds = params.existing.filter((row) => losingKeys.has(key(row))).map((row) => row.id);

  const store = [
    ...acceptedWinners.map((activity) => ({ activity, flagged: false })),
    // Flagged records are kept for admin review; they aren't scored, so they
    // can't double count even when they overlap a winner.
    ...flagged.map((activity) => ({ activity, flagged: true })),
  ];

  return {
    store,
    removeIds,
    counts: {
      stored: store.length,
      flagged: flagged.length,
      rejected: rejected.length,
      deduped: accepted.length - acceptedWinners.length,
      removed: removeIds.length,
      invalid,
    },
  };
}
