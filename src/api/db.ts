import { PrismaClient } from "@prisma/client";

// Single shared Prisma client instance across the API process. Device OAuth
// tokens are omitted from every query, so no route can return them by
// accident (e.g. via `include: { deviceConnections: true }`).
export const prisma = new PrismaClient({
  omit: { deviceConnection: { accessToken: true, refreshToken: true } },
});
