#!/usr/bin/env node
/**
 * Creates the GitHub labels, milestones and issues described in
 * docs/backlog.md. The backlog is the only copy of the issue text - this
 * script just parses it - so edit issues there, not here.
 *
 * Issues are matched to GitHub by number: a backlog heading "### 33. Title"
 * means GitHub issue #33. Existing issues are never edited; if one has
 * drifted from the backlog (title, labels, milestone or body), the plan says
 * so and you fix whichever side is wrong. Missing labels and milestones are
 * created; existing ones are left as they are.
 *
 * Usage:
 *   node docs/create-issues.mjs             create what's missing (needs `gh auth login`)
 *   node docs/create-issues.mjs --dry-run   print the plan; reads GitHub but never writes
 *   node docs/create-issues.mjs --offline   print the parsed backlog; never calls gh
 *
 * Env: REPO (default tsuCodingscape/FitnessSlackBotApp), GH_BIN (default gh),
 *      DRY_RUN=1 (same as --dry-run).
 */
import { readFileSync, realpathSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = process.env.REPO ?? "tsuCodingscape/FitnessSlackBotApp";
const GH = process.env.GH_BIN ?? "gh";
const OFFLINE = process.argv.includes("--offline");
const DRY_RUN = OFFLINE || process.env.DRY_RUN === "1" || process.argv.includes("--dry-run");
const BACKLOG = join(dirname(fileURLToPath(import.meta.url)), "backlog.md");

const PRIORITY_COLORS = { P0: "b60205", P1: "d93f0b", P2: "fbca04", P3: "0e8a16" };
const AREA_COLOR = "ededed";
const SIZES = ["S", "M", "L", "XL"];

// --- Parse docs/backlog.md ---------------------------------------------------

export function parseBacklog(markdown) {
  const milestones = [];
  const issues = [];
  const summaryRows = [];
  let section = null;
  let milestone = null;
  let issue = null;

  const finishIssue = () => {
    if (!issue) return;
    issue.body = issue.lines.join("\n").trim();
    delete issue.lines;
    issues.push(issue);
    issue = null;
  };

  // Split on CRLF too, so a Windows checkout parses the same as a Unix one.
  for (const line of markdown.split(/\r?\n/)) {
    const milestoneHeading = line.match(/^## (M\d+ - .+)$/);
    if (milestoneHeading) {
      finishIssue();
      section = "milestone";
      milestone = { title: milestoneHeading[1].trim(), description: "" };
      milestones.push(milestone);
      continue;
    }
    if (/^## /.test(line)) {
      // Any other second-level heading (e.g. "Summary") ends the current milestone.
      finishIssue();
      section = line.slice(3).trim();
      milestone = null;
      continue;
    }
    if (section === "Summary") {
      const row = line.match(/^\|\s*#?(\d+)\s*\|\s*(P\d)\s*\|\s*(\S+)\s*\|\s*(M\d+)\s*\|\s*(.+?)\s*\|\s*$/);
      if (row) summaryRows.push({ number: Number(row[1]), priority: row[2], size: row[3], milestone: row[4], title: row[5] });
      continue;
    }
    const issueHeading = line.match(/^### (\d+)\. (.+)$/);
    if (issueHeading) {
      finishIssue();
      if (!milestone) throw new Error(`Issue "${line}" is not under an "## M<n> - ..." milestone heading`);
      issue = { number: Number(issueHeading[1]), title: issueHeading[2].trim(), milestone: milestone.title, lines: [] };
      continue;
    }
    if (issue) {
      const meta = line.match(/^<!--\s*labels:\s*(.+?)\s*\|\s*size:\s*(\S+)\s*-->$/);
      if (meta && !issue.labels) {
        issue.labels = meta[1].split(",").map((l) => l.trim()).filter(Boolean);
        issue.size = meta[2];
        continue;
      }
      issue.lines.push(line.replace(/^#### /, "## "));
    } else if (milestone && !milestone.description && line.trim()) {
      milestone.description = line.trim();
    }
  }
  finishIssue();

  // Fail loudly on a malformed backlog rather than creating half-labelled issues.
  const errors = [];
  const seenTitles = new Set();
  issues.forEach((i, index) => {
    // Numbers are GitHub issue numbers, so they need not start at 1, but must stay in order.
    if (index > 0 && i.number <= issues[index - 1].number) {
      errors.push(`Issue "${i.title}" is numbered ${i.number}, after ${issues[index - 1].number}; numbers must increase`);
    }
    if (seenTitles.has(i.title)) errors.push(`Issue ${i.number} repeats the title "${i.title}"`);
    seenTitles.add(i.title);
    if (!i.labels) {
      errors.push(`Issue ${i.number} has no "<!-- labels: ... | size: ... -->" line`);
    } else {
      const priorities = i.labels.filter((l) => l in PRIORITY_COLORS);
      if (priorities.length !== 1) errors.push(`Issue ${i.number} needs exactly one P0-P3 label, has ${priorities.length}`);
      else if (!i.title.startsWith(`[${priorities[0]}] `)) errors.push(`Issue ${i.number}'s title should start with "[${priorities[0]}] "`);
      if (!SIZES.includes(i.size)) errors.push(`Issue ${i.number} has size "${i.size}", expected one of ${SIZES.join(", ")}`);
    }
    if (!i.body) errors.push(`Issue ${i.number} has an empty body`);
  });
  if (issues.length === 0) errors.push("No issues found");
  errors.push(...checkSummary(summaryRows, issues));
  if (errors.length) throw new Error(`docs/backlog.md is malformed:\n  - ${errors.join("\n  - ")}`);

  for (const i of issues) {
    const priority = i.labels.find((l) => l in PRIORITY_COLORS);
    i.body = `**Priority:** ${priority}  |  **Size:** ${i.size}  |  **Milestone:** ${i.milestone}\n\n${i.body}`;
  }
  return { milestones, issues };
}

// The summary table repeats each issue's number, priority, size, milestone and
// title, so check it against the sections instead of letting the two drift.
function checkSummary(rows, issues) {
  if (rows.length === 0) return ['No rows found in the "## Summary" table'];
  const errors = [];
  const byNumber = new Map(rows.map((r) => [r.number, r]));
  for (const i of issues) {
    const row = byNumber.get(i.number);
    if (!row) {
      errors.push(`Summary table has no row for issue ${i.number}`);
      continue;
    }
    byNumber.delete(i.number);
    const expected = {
      priority: i.labels?.find((l) => l in PRIORITY_COLORS),
      size: i.size,
      milestone: i.milestone.split(" ")[0],
      title: i.title.replace(/^\[P\d\] /, ""),
    };
    for (const [field, value] of Object.entries(expected)) {
      if (row[field] !== value) errors.push(`Summary table row ${i.number} has ${field} "${row[field]}", section says "${value}"`);
    }
  }
  for (const number of byNumber.keys()) errors.push(`Summary table row ${number} has no matching "### ${number}." section`);
  return errors;
}

// --- Plan --------------------------------------------------------------------

/**
 * Compares the backlog with the repo's current labels, milestones and issues
 * (pull requests included, since they share GitHub's numbering) and returns
 * what to create, what to skip and anything that blocks the run.
 */
export function planChanges({ milestones, issues }, remote) {
  const labels = [...new Set(issues.flatMap((i) => i.labels))].sort();
  const byNumber = new Map(remote.items.map((item) => [item.number, item]));
  const issueNumberByTitle = new Map(remote.items.filter((item) => !item.isPR).map((item) => [item.title, item.number]));
  let nextNumber = Math.max(0, ...remote.items.map((item) => item.number)) + 1;

  const plan = {
    labels: labels.filter((l) => !remote.labels.has(l)),
    milestones: milestones.filter((m) => !remote.milestones.has(m.title)),
    create: [],
    existing: [],
    warnings: [],
    errors: [],
  };

  for (const i of issues) {
    const item = byNumber.get(i.number);
    if (item?.isPR) {
      plan.errors.push(`#${i.number} is a pull request on GitHub; give "${i.title}" an unused number`);
    } else if (item) {
      const drift = describeDrift(i, item);
      plan.existing.push({ issue: i, drift });
      if (drift.length) plan.warnings.push(`#${i.number} differs from the backlog in: ${drift.join(", ")}`);
    } else if (issueNumberByTitle.has(i.title)) {
      plan.errors.push(`"${i.title}" already exists as #${issueNumberByTitle.get(i.title)}; renumber its heading to ${issueNumberByTitle.get(i.title)}`);
    } else {
      // GitHub hands out the next free number, so a heading that doesn't match it
      // means the backlog would disagree with GitHub straight after creation.
      if (i.number !== nextNumber) plan.warnings.push(`"${i.title}" is numbered ${i.number} but will probably become #${nextNumber}`);
      plan.create.push({ issue: i, expectedNumber: nextNumber });
      nextNumber += 1;
    }
  }
  return plan;
}

function describeDrift(issue, item) {
  const drift = [];
  if (item.title !== issue.title) drift.push(`title (GitHub: "${item.title}")`);
  if ((item.milestone ?? "") !== issue.milestone) drift.push(`milestone (GitHub: ${item.milestone ?? "none"})`);
  const missing = issue.labels.filter((l) => !item.labels.includes(l));
  if (missing.length) drift.push(`labels (GitHub is missing ${missing.join(", ")})`);
  if (comparableBody(item.body ?? "") !== comparableBody(issue.body)) drift.push("body");
  return drift;
}

// Ticking an acceptance-criteria box on GitHub is progress, not drift.
function comparableBody(body) {
  return body.replace(/\r\n/g, "\n").replace(/^(\s*- )\[[xX]\]/gm, "$1[ ]").trim();
}

// --- GitHub ------------------------------------------------------------------

function gh(args, input) {
  try {
    return execFileSync(GH, args, { encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"] });
  } catch (err) {
    const detail = (err.stderr || err.message || "").toString().trim();
    throw new Error(`gh ${args.slice(0, 3).join(" ")} failed: ${detail}`);
  }
}

function lines(output) {
  return output.split("\n").map((l) => l.trim()).filter(Boolean);
}

function readRemote() {
  const items = lines(
    gh([
      "api", "--paginate", `repos/${REPO}/issues?state=all&per_page=100`,
      "--jq", '.[] | {number, title, body, state, isPR: (.pull_request != null), labels: [.labels[].name], milestone: .milestone.title} | tojson',
    ])
  ).map((l) => JSON.parse(l));
  return {
    labels: new Set(lines(gh(["api", "--paginate", `repos/${REPO}/labels?per_page=100`, "--jq", ".[].name"]))),
    milestones: new Set(lines(gh(["api", "--paginate", `repos/${REPO}/milestones?state=all&per_page=100`, "--jq", ".[].title"]))),
    items,
  };
}

// --- Main --------------------------------------------------------------------

function printOffline({ milestones, issues }) {
  const labels = [...new Set(issues.flatMap((i) => i.labels))].sort();
  console.log(`[offline] Parsed docs/backlog.md; GitHub was not checked.`);
  console.log(`[offline] ${labels.length} labels: ${labels.join(", ")}`);
  console.log(`[offline] ${milestones.length} milestones:`);
  for (const m of milestones) console.log(`  - ${m.title}`);
  console.log(`[offline] ${issues.length} issues:`);
  for (const i of issues) console.log(`  #${i.number} ${i.title}  [${i.labels.join(", ")}] -> ${i.milestone}`);
}

function printPlan(plan) {
  const tag = DRY_RUN ? "[dry-run] " : "";
  console.log(`${tag}Repo: ${REPO}`);
  console.log(`${tag}Labels to create: ${plan.labels.length ? plan.labels.join(", ") : "none"}`);
  console.log(`${tag}Milestones to create: ${plan.milestones.length ? plan.milestones.map((m) => m.title).join(", ") : "none"}`);
  console.log(`${tag}Issues already on GitHub: ${plan.existing.length}`);
  console.log(`${tag}Issues to create: ${plan.create.length}`);
  for (const { issue } of plan.create) console.log(`  #${issue.number} ${issue.title}  [${issue.labels.join(", ")}] -> ${issue.milestone}`);
  for (const w of plan.warnings) console.log(`  warning: ${w}`);
  for (const e of plan.errors) console.log(`  error: ${e}`);
}

function main() {
  const backlog = parseBacklog(readFileSync(BACKLOG, "utf8"));
  if (OFFLINE) {
    printOffline(backlog);
    return;
  }

  gh(["auth", "status"]);
  const plan = planChanges(backlog, readRemote());
  printPlan(plan);
  if (plan.errors.length) throw new Error("Nothing was changed. Fix the errors above in docs/backlog.md and run again.");
  if (DRY_RUN) return;

  for (const label of plan.labels) {
    gh(["label", "create", label, "--repo", REPO, "--color", PRIORITY_COLORS[label] ?? AREA_COLOR]);
    console.log(`  created label: ${label}`);
  }
  for (const m of plan.milestones) {
    gh(["api", `repos/${REPO}/milestones`, "-f", `title=${m.title}`, "-f", `description=${m.description}`]);
    console.log(`  created milestone: ${m.title}`);
  }
  const renumber = [];
  for (const { issue } of plan.create) {
    const url = gh(
      ["issue", "create", "--repo", REPO, "--title", issue.title, "--label", issue.labels.join(","), "--milestone", issue.milestone, "--body-file", "-"],
      issue.body
    ).trim();
    console.log(`  created: ${url}`);
    const actual = Number(url.match(/\/issues\/(\d+)$/)?.[1]);
    if (actual !== issue.number) renumber.push(`"${issue.title}": change "### ${issue.number}." to "### ${actual}."`);
  }
  console.log(`Done: ${plan.create.length} created, ${plan.existing.length} already existed.`);
  if (renumber.length) {
    console.log("GitHub assigned different numbers. Update docs/backlog.md (headings and the summary table):");
    for (const r of renumber) console.log(`  - ${r}`);
  }
}

// Run only when executed directly, so tests can import the parser.
if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  try {
    main();
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
