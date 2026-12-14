import { readFile } from "node:fs/promises";
import { expect, test } from "vitest";

interface Project {
  key: string;
}
interface Record {
  key: string;
  project: string;
}
interface Link {
  from: string;
  to: string;
  relation: string;
}
interface Check {
  record: string;
  intervals: Array<[number, number]>;
  expectedUnion: number;
  expectedSum: number;
}
interface Fixture {
  projects: Project[];
  records: Record[];
  links: Link[];
  checks: Check[];
}

const fixture = JSON.parse(
  await readFile(
    new URL("../../fixtures/handoff/scenario.json", import.meta.url),
    "utf8",
  ),
) as Fixture;

/** Independent reference: materialize each half-open interval as a set of integers. */
function integerSetUnionLength(intervals: Array<[number, number]>): number {
  const points = new Set<number>();
  for (const [start, end] of intervals) {
    for (let value = start; value < end; value++) points.add(value);
  }
  return points.size;
}

function naiveSum(intervals: Array<[number, number]>): number {
  return intervals.reduce((total, [start, end]) => total + (end - start), 0);
}

function checkFor(record: string): Check {
  const found = fixture.checks.find((check) => check.record === record);
  if (!found) throw new Error(`missing check for ${record}`);
  return found;
}

/** Records reachable from `key` by following only `depends_on` edges. */
function dependsOnClosure(key: string): Set<string> {
  const seen = new Set<string>();
  const queue = [key];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) break;
    for (const link of fixture.links) {
      if (
        link.from === current &&
        link.relation === "depends_on" &&
        !seen.has(link.to)
      ) {
        seen.add(link.to);
        queue.push(link.to);
      }
    }
  }
  return seen;
}

test("project, record and link keys are unique", () => {
  const projectKeys = fixture.projects.map((project) => project.key);
  const recordKeys = fixture.records.map((record) => record.key);
  const linkKeys = fixture.links.map(
    (link) => `${link.from}->${link.to}:${link.relation}`,
  );
  expect(new Set(projectKeys).size).toBe(projectKeys.length);
  expect(new Set(recordKeys).size).toBe(recordKeys.length);
  expect(new Set(linkKeys).size).toBe(linkKeys.length);
});

test("every record, link and check reference resolves", () => {
  const projectKeys = new Set(fixture.projects.map((project) => project.key));
  const recordKeys = new Set(fixture.records.map((record) => record.key));
  for (const record of fixture.records)
    expect(projectKeys.has(record.project)).toBe(true);
  for (const link of fixture.links) {
    expect(recordKeys.has(link.from), `link from ${link.from}`).toBe(true);
    expect(recordKeys.has(link.to), `link to ${link.to}`).toBe(true);
  }
  for (const check of fixture.checks)
    expect(recordKeys.has(check.record)).toBe(true);
});

test("expected unions and sums match an independent integer-set reference", () => {
  expect(fixture.checks.length).toBeGreaterThan(0);
  for (const check of fixture.checks) {
    for (const [start, end] of check.intervals) {
      expect(Number.isInteger(start)).toBe(true);
      expect(Number.isInteger(end)).toBe(true);
      expect(end).toBeGreaterThan(start);
    }
    expect(integerSetUnionLength(check.intervals), check.record).toBe(
      check.expectedUnion,
    );
    expect(naiveSum(check.intervals), check.record).toBe(check.expectedSum);
  }
});

test("private correction moves the roster union from 10 to 13 through the actual edges", () => {
  const original = checkFor("result-roster-original");
  const corrected = checkFor("result-roster-corrected");
  expect(original.intervals).toEqual([
    [0, 8],
    [6, 10],
  ]);
  expect(corrected.intervals).toEqual([
    [0, 8],
    [6, 13],
  ]);
  expect(integerSetUnionLength(original.intervals)).toBe(10);
  expect(integerSetUnionLength(corrected.intervals)).toBe(13);
  expect(corrected.expectedUnion - original.expectedUnion).toBe(3);

  // The changed value is tied to the dependent results by real edges, not by naming.
  expect(fixture.links).toContainEqual({
    from: "input-roster-v2",
    to: "input-roster-v1",
    relation: "replaces",
  });
  expect(
    dependsOnClosure("result-roster-original").has("input-roster-v1"),
  ).toBe(true);
  expect(
    dependsOnClosure("result-roster-original").has("input-roster-v2"),
  ).toBe(false);
  expect(
    dependsOnClosure("result-roster-corrected").has("input-roster-v2"),
  ).toBe(true);
  expect(dependsOnClosure("result-roster-corrected").has("method-merge")).toBe(
    true,
  );
});

test("inspired-only result is unaffected by the roster correction via actual edges", () => {
  const outgoing = fixture.links.filter(
    (link) => link.from === "result-inspired-days",
  );
  expect(outgoing).toEqual([
    {
      from: "result-inspired-days",
      to: "method-merge",
      relation: "inspired_by",
    },
  ]);
  const closure = dependsOnClosure("result-inspired-days");
  for (const rosterKey of [
    "input-roster-v1",
    "input-roster-v2",
    "result-roster-original",
    "result-roster-corrected",
  ]) {
    expect(closure.has(rosterKey), rosterKey).toBe(false);
  }
});
