import type { Request, Response, NextFunction } from "express";
import { Prisma } from "@prisma/client";

/**
 * Last-resort error handler. Express 5 forwards rejected promises from
 * async route handlers here, so a bad id or a DB constraint violation turns
 * into an HTTP error response instead of an unhandled rejection that would
 * take the whole API process down.
 */
export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction) {
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    // P2025: record to update/delete not found. P2003: foreign key points at nothing.
    if (err.code === "P2025") {
      res.status(404).json({ error: "Not found" });
      return;
    }
    if (err.code === "P2003") {
      res.status(400).json({ error: "Referenced record does not exist" });
      return;
    }
    if (err.code === "P2002") {
      res.status(409).json({ error: "Already exists" });
      return;
    }
  }
  // Errors that already carry a 4xx status, e.g. express.json() rejecting a
  // malformed or oversized body, are the client's fault, not a server crash.
  const status = (err as { status?: unknown } | null)?.status;
  if (typeof status === "number" && status >= 400 && status < 500) {
    const expose = (err as { expose?: unknown }).expose === true && err instanceof Error;
    res.status(status).json({ error: expose ? err.message : "Bad request" });
    return;
  }
  console.error(err);
  res.status(500).json({ error: "Internal server error" });
}
