import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { parseBacklog, planChanges } from "../docs/create-issues.mjs";

const backlogFile = readFileSync(new URL("../docs/backlog.md", import.meta.url), "utf8");

const sampleBacklog = `# Backlog

## Summary

| Issue | Pri | Size | Milestone | Title |
|-------|-----|------|-----------|-------|
| #2 | P0 | M | M1 | First thing |
| #3 | P1 | S | M1 | Second thing |

## M1 - Pilot-ready

Pilot description.

### 2. [P0] First thing
<!-- labels: P0, scoring | size: M -->

#### Context
Why.

- [ ] Done when this works.

### 3. [P1] Second thing
<!-- labels: P1, slack | size: S -->

#### Context
More.
`;

function remote(items = [], { labels = [], milestones = [] } = {}) {
  return { labels: new Set(labels), milestones: new Set(milestones), items };
}

function remoteIssue(issue, overrides = {}) {
  return {
    number: issue.number,
    title: issue.title,
    body: issue.body,
    state: "open",
    isPR: false,
    labels: issue.labels,
    milestone: issue.milestone,
    ...overrides,
  };
}

describe("docs/backlog.md", () => {
  it("parses, with numbers that increase and a summary table that matches", () => {
    const { milestones, issues } = parseBacklog(backlogFile);
    expect(milestones.length).toBeGreaterThan(0);
    expect(issues.length).toBeGreaterThan(0);
    for (let k = 1; k < issues.length; k++) expect(issues[k].number).toBeGreaterThan(issues[k - 1].number);
  });
});

describe("parseBacklog", () => {
  it("parses milestones, labels, sizes and bodies", () => {
    const { milestones, issues } = parseBacklog(sampleBacklog);
    expect(milestones).toEqual([{ title: "M1 - Pilot-ready", description: "Pilot description." }]);
    expect(issues.map((i) => [i.number, i.title, i.size])).toEqual([
      [2, "[P0] First thing", "M"],
      [3, "[P1] Second thing", "S"],
    ]);
    expect(issues[0].labels).toEqual(["P0", "scoring"]);
    expect(issues[0].body).toBe(
      "**Priority:** P0  |  **Size:** M  |  **Milestone:** M1 - Pilot-ready\n\n## Context\nWhy.\n\n- [ ] Done when this works."
    );
  });

  it("parses a file with Windows line endings the same way", () => {
    expect(parseBacklog(sampleBacklog.replace(/\n/g, "\r\n"))).toEqual(parseBacklog(sampleBacklog));
  });

  it("rejects a summary table that disagrees with the sections", () => {
    const drifted = sampleBacklog.replace("| #3 | P1 | S |", "| #3 | P2 | S |");
    expect(() => parseBacklog(drifted)).toThrow(/Summary table row 3 has priority "P2", section says "P1"/);
  });

  it("rejects a missing summary row, duplicate titles, bad sizes and mismatched priorities", () => {
    expect(() => parseBacklog(sampleBacklog.replace("| #3 | P1 | S | M1 | Second thing |\n", ""))).toThrow(
      /Summary table has no row for issue 3/
    );
    expect(() => parseBacklog(sampleBacklog.replace(/Second thing/g, "First thing").replace("[P1] First", "[P0] First"))).toThrow();
    expect(() => parseBacklog(sampleBacklog.replace(/size: S/, "size: XXL"))).toThrow(/size "XXL"/);
    expect(() => parseBacklog(sampleBacklog.replace("### 3. [P1]", "### 3. [P2]"))).toThrow(/should start with "\[P1\] "/);
  });

  it("rejects numbers that do not increase", () => {
    const swapped = sampleBacklog.replace("### 3.", "### 1.").replace("| #3 |", "| #1 |");
    expect(() => parseBacklog(swapped)).toThrow(/numbers must increase/);
  });
});

describe("planChanges", () => {
  const backlog = parseBacklog(sampleBacklog);
  const [first, second] = backlog.issues;

  it("creates only what is missing and predicts the numbers GitHub will assign", () => {
    const plan = planChanges(backlog, remote([{ number: 1, title: "A PR", isPR: true, labels: [] }], { labels: ["P0"] }));
    expect(plan.labels).toEqual(["P1", "scoring", "slack"]);
    expect(plan.milestones.map((m) => m.title)).toEqual(["M1 - Pilot-ready"]);
    expect(plan.create.map((c) => c.expectedNumber)).toEqual([2, 3]);
    expect(plan.warnings).toEqual([]);
    expect(plan.errors).toEqual([]);
  });

  it("matches existing issues by number, so a retitled issue is not created again", () => {
    const plan = planChanges(backlog, remote([remoteIssue(first, { title: "[P1] First thing" }), remoteIssue(second)]));
    expect(plan.create).toEqual([]);
    expect(plan.existing).toHaveLength(2);
    expect(plan.warnings).toEqual(['#2 differs from the backlog in: title (GitHub: "[P1] First thing")']);
  });

  it("does not count ticked checkboxes or closed issues as drift", () => {
    const ticked = remoteIssue(first, { body: first.body.replace("- [ ]", "- [x]"), state: "closed" });
    expect(planChanges(backlog, remote([ticked, remoteIssue(second)])).warnings).toEqual([]);
  });

  it("reports body, label and milestone drift", () => {
    const drifted = remoteIssue(first, { body: "Edited on GitHub", labels: ["P0"], milestone: null });
    const [warning] = planChanges(backlog, remote([drifted, remoteIssue(second)])).warnings;
    expect(warning).toMatch(/milestone \(GitHub: none\)/);
    expect(warning).toMatch(/labels \(GitHub is missing scoring\)/);
    expect(warning).toMatch(/body/);
  });

  it("refuses to run when a backlog number belongs to a pull request", () => {
    const plan = planChanges(backlog, remote([{ number: 2, title: "Some PR", isPR: true, labels: [] }]));
    expect(plan.errors).toEqual(['#2 is a pull request on GitHub; give "[P0] First thing" an unused number']);
  });

  it("refuses to create an issue whose title already exists under another number", () => {
    const plan = planChanges(backlog, remote([remoteIssue(first, { number: 7 })]));
    expect(plan.errors).toEqual(['"[P0] First thing" already exists as #7; renumber its heading to 7']);
  });

  it("warns when a new issue's heading will not match the number GitHub assigns", () => {
    const plan = planChanges(backlog, remote([{ number: 5, title: "Newer PR", isPR: true, labels: [] }]));
    expect(plan.create.map((c) => c.expectedNumber)).toEqual([6, 7]);
    expect(plan.warnings).toEqual([
      '"[P0] First thing" is numbered 2 but will probably become #6',
      '"[P1] Second thing" is numbered 3 but will probably become #7',
    ]);
  });
});
