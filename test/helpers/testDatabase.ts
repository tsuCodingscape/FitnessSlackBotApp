import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Creates an empty SQLite database with the current schema in a fresh temp
 * directory and returns its URL. Each test file gets its own, so tests never
 * touch prisma/dev.db or each other's data.
 */
export function createTestDatabase(): string {
  const url = `file:${join(mkdtempSync(join(tmpdir(), "team-sprint-test-")), "test.db")}`;
  execFileSync("npx", ["prisma", "db", "push", "--skip-generate"], {
    env: { ...process.env, DATABASE_URL: url },
    stdio: "pipe",
  });
  return url;
}
