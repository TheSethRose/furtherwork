import { randomUUID } from "node:crypto";
import { loadMigrations, migrate, readDatabaseUrl } from "@furtherwork/db";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  type PublishMethodInput,
  type PublishToolInput,
  publishMethod,
  publishTool,
  withdrawMethodOrTool,
} from "../../packages/core/src/methods";
import { createResearchRecord } from "../../packages/core/src/records";
import {
  buildSearchBenchmarkCorpus,
  measureSearchIndexLag,
  rebuildSearchIndex,
  recordSearchFeedback,
  searchResearch,
  suggestPriorWork,
  syncSearchIndexFromChanges,
} from "../../packages/core/src/search";

const schema = `search_${randomUUID().replaceAll("-", "")}`;
const sql = postgres(readDatabaseUrl(process.env), {
  max: 4,
  onnotice: () => {},
  connection: { search_path: schema },
});
const LOCAL = randomUUID();
const alice = randomUUID();
const bob = randomUUID();
const member = randomUUID();
const stranger = randomUUID();

const reuseTerms = { type: "no_reuse_granted" } as const;
const provenance = { sources: [] };

async function addProject(
  visibility: "public" | "private",
  members: [string, string][],
): Promise<string> {
  const id = randomUUID();
  await sql.begin(async (tx) => {
    const operationId = randomUUID();
    await tx`insert into operations (actor_id, id, request_sha256)
      values (${alice}, ${operationId}, ${"a".repeat(64)})`;
    await tx`insert into projects
      (id, origin_id, title, visibility, write_actor_id, write_operation_id)
      values (${id}, ${LOCAL}, 'Project', ${visibility}, ${alice}, ${operationId})`;
    for (const [actorId, role] of members) {
      await tx`insert into memberships (project_id, actor_id, role)
        values (${id}, ${actorId}, ${role})`;
    }
    await tx`update operations set completed_at = now(), response_status = 201
      where id = ${operationId}`;
  });
  return id;
}

function methodInput(
  projectId: string,
  overrides: Partial<Omit<PublishMethodInput, "actorId">> = {},
): PublishMethodInput {
  return {
    actorId: alice,
    operationId: randomUUID(),
    projectId,
    title: "Merge overlapping half-open intervals",
    body: "Sort by start, sweep once merging overlapping or touching intervals, then sum the merged lengths. This preserves union measure and discards multiplicity.",
    purpose:
      "Measure total unique occupied extent of overlapping half-open intervals, counting shared regions once.",
    inputShape: "Half-open intervals [start, end)",
    preservedProperties: ["union measure"],
    assumptions: ["one shared linear coordinate"],
    failureConditions: ["cumulative cost, where overlaps are paid twice"],
    fieldNames: ["interval", "sweep"],
    visibility: "public",
    reuseTerms,
    provenance,
    ...overrides,
  };
}

function toolInput(
  projectId: string,
  overrides: Partial<Omit<PublishToolInput, "actorId">> = {},
): PublishToolInput {
  return {
    actorId: alice,
    operationId: randomUUID(),
    projectId,
    title: "Deterministic interval sweep",
    body: "Sort by start then end, merge overlapping or touching intervals, and report the union length next to the naive sum.",
    version: "1.0.0",
    sourceRef: "inert fixture tool",
    dependencyVersions: {},
    expectedOutputs: "Merged intervals with union length and naive sum",
    requestedPermissions: ["read inputs"],
    knownLimitations: ["half-open intervals only"],
    workedExample: "[0,10) and [5,15) merge to [0,15), union 15",
    runnableCheck: "true",
    visibility: "public",
    reuseTerms,
    provenance,
    ...overrides,
  };
}

const countDocuments = async (projectId?: string): Promise<number> => {
  const [row] = await sql<{ count: string }[]>`
    select count(*)::text as count from search_documents
    ${projectId === undefined ? sql`` : sql`where project_id = ${projectId}`}`;
  return Number(row?.count ?? 0);
};

async function expectAccessError(
  work: Promise<unknown>,
  code: string,
): Promise<void> {
  try {
    await work;
  } catch (error) {
    expect((error as { name?: string }).name).toBe("AccessError");
    expect((error as { code?: string }).code).toBe(code);
    return;
  }
  throw new Error(`expected an AccessError with code ${code}`);
}

let time = "";
let routing = "";

beforeAll(async () => {
  await sql.unsafe(`create schema ${schema}`);
  await migrate(sql, await loadMigrations());
  await sql`insert into installation (id) values (${LOCAL})`;
  await sql`insert into actors (id, kind, display_name, owner_id) values
    (${alice}, 'human', 'Alice', null), (${bob}, 'human', 'Bob', null),
    (${member}, 'human', 'Member', null),
    (${stranger}, 'human', 'Stranger', null)`;
  time = await addProject("public", [
    [alice, "owner"],
    [bob, "member"],
  ]);
  routing = await addProject("public", [[alice, "owner"]]);
});

afterAll(async () => {
  await sql.unsafe(`drop schema if exists ${schema} cascade`);
  await sql.end();
});

describe("search index", () => {
  test("indexes revisions, method cards, tools, and withdrawn work", async () => {
    const method = await publishMethod(sql, methodInput(time));
    await publishTool(sql, toolInput(time));
    const retired = await publishMethod(
      sql,
      methodInput(time, {
        title: "Retired estimate of occupied time from average overlap",
        body: "Estimate occupied time from the average pairwise overlap of intervals and multiply by the interval count.",
        purpose: "Estimate occupied time from average pairwise overlap.",
      }),
    );
    await withdrawMethodOrTool(sql, {
      actorId: alice,
      operationId: randomUUID(),
      projectId: time,
      originId: retired.revision.ref.originId,
      revisionId: retired.revision.ref.revisionId,
      reason: "Superseded by the deterministic sweep",
    });
    const rebuilt = await rebuildSearchIndex(sql);
    expect(rebuilt.indexed).toBeGreaterThanOrEqual(3);
    const lag = await measureSearchIndexLag(sql);
    expect(lag.lagCount).toBe(0);
    expect(lag.unindexedCurrentRevisions).toBe(0);
    expect(lag.maxIndexedSeq).toBeGreaterThanOrEqual(lag.maxCommittedSeq);
    const [card] = await sql<{ withdrawn: boolean; purpose: string }[]>`
      select withdrawn, purpose from search_documents
      where origin_id = ${method.revision.ref.originId}
        and revision_id = ${retired.revision.ref.revisionId}`;
    expect(card?.withdrawn).toBe(true);
    expect(card?.purpose).toContain("average pairwise overlap");
  });

  test("syncs committed changes and rebuilds identically twice", async () => {
    await createResearchRecord(sql, {
      actorId: alice,
      operationId: randomUUID(),
      projectId: time,
      content: {
        kind: "gap",
        title: "Endpoint convention for touching intervals",
        body: "Confirm the half-open convention before reusing the sweep on discrete slots.",
      },
      visibility: "public",
      reuseTerms,
      provenance,
    });
    const behind = await measureSearchIndexLag(sql);
    expect(behind.lagCount).toBeGreaterThan(0);
    const synced = await syncSearchIndexFromChanges(sql, { projectId: time });
    expect(synced.indexed).toBeGreaterThan(0);
    const caughtUp = await measureSearchIndexLag(sql);
    expect(caughtUp.lagCount).toBe(0);
    expect(caughtUp.unindexedCurrentRevisions).toBe(0);

    const before = await countDocuments();
    await rebuildSearchIndex(sql);
    const after = await countDocuments();
    expect(after).toBe(before);
  });
});

describe("scoped search", () => {
  test("explains matches, paginates stably, and flags withdrawn work", async () => {
    const query =
      "How much unique occupied time is covered when intervals overlap?";
    const first = await searchResearch(sql, {
      viewerActorId: bob,
      query,
      limit: 2,
    });
    expect(first.totalCount).toBeGreaterThan(1);
    expect(first.items.length).toBeGreaterThan(0);
    expect(first.nextCursor).not.toBeNull();
    const [top] = first.items;
    expect(top?.explanation.summary).toContain("Match");
    expect(top?.explanation.matchedPurposeTerms.length).toBeGreaterThan(0);
    expect(top?.snippet.length).toBeGreaterThan(0);

    const seen = new Set(first.items.map((item) => item.ref.revisionId));
    let cursor = first.nextCursor;
    let pages = 1;
    while (cursor !== null && pages < 5) {
      const next = await searchResearch(sql, {
        viewerActorId: bob,
        query,
        limit: 2,
        cursor,
      });
      for (const item of next.items) {
        expect(seen.has(item.ref.revisionId)).toBe(false);
        seen.add(item.ref.revisionId);
      }
      expect(next.totalCount).toBe(first.totalCount);
      cursor = next.nextCursor;
      pages += 1;
    }
    expect(pages).toBeGreaterThan(1);

    const withWithdrawn = await searchResearch(sql, {
      viewerActorId: bob,
      query: "retired estimate of occupied time from average overlap",
    });
    expect(withWithdrawn.items.some((item) => item.withdrawn)).toBe(true);
    const withdrawnRef = withWithdrawn.items.find(
      (item) => item.withdrawn,
    )?.ref;
    expect(withdrawnRef).toBeDefined();
    const withoutWithdrawn = await searchResearch(sql, {
      viewerActorId: bob,
      query: "retired estimate of occupied time from average overlap",
      includeWithdrawn: false,
    });
    expect(withoutWithdrawn.items.every((item) => !item.withdrawn)).toBe(true);
    expect(
      withoutWithdrawn.items.some(
        (item) => item.ref.revisionId === withdrawnRef?.revisionId,
      ),
    ).toBe(false);
  });

  test("suggests live-readable prior work and records feedback", async () => {
    const suggested = await suggestPriorWork(sql, {
      viewerActorId: bob,
      draftTitle: "How much unique time is occupied when intervals overlap?",
      draftPurpose:
        "Measure total unique occupied extent of overlapping intervals, counting shared regions once.",
      draftConstraints: [
        "half-open endpoints of measure zero",
        "preserves union measure and discards multiplicity",
      ],
      projectId: time,
    });
    expect(suggested.suggestions.length).toBeGreaterThan(0);
    expect(suggested.suggestions[0]?.explanation.summary).toContain("Match");
    expect(suggested.querySuggestions.length).toBeGreaterThan(0);

    const subject = suggested.suggestions[0];
    if (subject === undefined) throw new Error("expected a suggestion");
    const feedback = await recordSearchFeedback(sql, {
      actorId: bob,
      projectId: time,
      queryText: "unique occupied time overlap",
      originId: subject.ref.originId,
      revisionId: subject.ref.revisionId,
      verdict: "irrelevant",
    });
    const [stored] = await sql<{ verdict: string }[]>`
      select verdict from search_feedback where id = ${feedback.feedbackId}`;
    expect(stored?.verdict).toBe("irrelevant");
  });
});

describe("live permissions", () => {
  test("11.08: removing a membership hides matches, snippets, counts, and suggestions without reindexing", async () => {
    const roster = await addProject("private", [
      [alice, "owner"],
      [member, "member"],
    ]);
    const input = await createResearchRecord(sql, {
      actorId: alice,
      operationId: randomUUID(),
      projectId: roster,
      content: {
        kind: "evidence",
        title: "Private roster intervals, original version",
        body: "Original private roster intervals: [0, 8) and [6, 10).",
      },
      visibility: "private",
      reuseTerms,
      provenance,
    });
    await publishMethod(
      sql,
      methodInput(roster, {
        title: "Rehearsal method for rostered occupancy",
        body: "Sort the roster windows by start, sweep once merging overlapping or touching duty windows, then total the merged duration so a shared stretch is counted once.",
        purpose:
          "Measure total unique rostered duration covered by overlapping roster windows, counting shared windows once.",
        visibility: "private",
        fieldNames: ["roster", "duty"],
        links: [{ relation: "depends_on", to: input.revision.ref }],
      }),
    );
    await rebuildSearchIndex(sql);
    const indexed = await countDocuments(roster);
    expect(indexed).toBe(2);

    const found = await searchResearch(sql, {
      viewerActorId: member,
      query: "rehearsal",
    });
    expect(found.totalCount).toBe(1);
    expect(found.items).toHaveLength(1);
    expect(found.items[0]?.title).toContain("Rehearsal");
    expect(found.items[0]?.snippet).toContain("roster windows");
    expect(found.relatedRecords.length).toBeGreaterThan(0);

    const suggestedBefore = await suggestPriorWork(sql, {
      viewerActorId: member,
      draftTitle: "Rehearsal plan for rostered occupancy",
      draftPurpose: "Count each shared roster window once.",
      projectId: roster,
    });
    expect(suggestedBefore.suggestions).toHaveLength(1);

    // No reindex, no cache refresh: only the membership disappears.
    await sql`delete from memberships
      where project_id = ${roster} and actor_id = ${member}`;
    expect(await countDocuments(roster)).toBe(2);

    const hidden = await searchResearch(sql, {
      viewerActorId: member,
      query: "rehearsal",
    });
    expect(hidden.totalCount).toBe(0);
    expect(hidden.items).toHaveLength(0);
    expect(hidden.relatedRecords).toHaveLength(0);
    expect(hidden.nextCursor).toBeNull();

    const suggestedAfter = await suggestPriorWork(sql, {
      viewerActorId: member,
      draftTitle: "Rehearsal plan for rostered occupancy",
      draftPurpose: "Count each shared roster window once.",
      projectId: roster,
    });
    expect(suggestedAfter.suggestions).toHaveLength(0);
    expect(suggestedAfter.querySuggestions).toHaveLength(0);

    const anonymous = await searchResearch(sql, {
      viewerActorId: null,
      query: "rehearsal",
    });
    expect(anonymous.totalCount).toBe(0);
    expect(anonymous.items).toHaveLength(0);
    expect(anonymous.relatedRecords).toHaveLength(0);

    const anonymousSuggestions = await suggestPriorWork(sql, {
      viewerActorId: null,
      draftTitle: "Rehearsal plan for rostered occupancy",
      draftPurpose: "Count each shared roster window once.",
    });
    // Public prior work may still match; nothing from the private roster may.
    expect(
      anonymousSuggestions.suggestions.every(
        (suggestion) => suggestion.projectId !== roster,
      ),
    ).toBe(true);

    // Feedback needs a live read of the target revision, not a stale index row.
    const privateRows = await sql<{ originId: string; revisionId: string }[]>`
      select origin_id as "originId", revision_id as "revisionId"
      from search_documents where project_id = ${roster}`;
    const target = privateRows[0];
    if (target === undefined) throw new Error("expected an indexed row");
    await expectAccessError(
      recordSearchFeedback(sql, {
        actorId: member,
        projectId: roster,
        queryText: "rehearsal",
        originId: target.originId,
        revisionId: target.revisionId,
        verdict: "irrelevant",
      }),
      "forbidden",
    );
    await expectAccessError(
      recordSearchFeedback(sql, {
        actorId: stranger,
        projectId: roster,
        queryText: "rehearsal",
        originId: target.originId,
        revisionId: target.revisionId,
        verdict: "irrelevant",
      }),
      "forbidden",
    );
  });
});

describe("cross-field retrieval", () => {
  test("PostgreSQL search ranks a renamed-concept method in the top 10 for the target vocabulary", async () => {
    const corpus = buildSearchBenchmarkCorpus({ distractorCount: 40 });
    const renamed = corpus.documents.find(
      (document) => document.key === "method-scheduling-union",
    );
    const query = corpus.queries.find(
      (entry) => entry.id === "q-distance-routing",
    );
    if (renamed === undefined || query === undefined) {
      throw new Error("benchmark corpus is missing the cross-field pair");
    }
    await publishMethod(
      sql,
      methodInput(routing, {
        title: renamed.title,
        body: renamed.body,
        purpose: renamed.purpose,
        inputShape: renamed.originalTerms[0] ?? "shift windows",
        preservedProperties: [
          renamed.constraints[0] ?? "preserves union measure",
        ],
        assumptions: [renamed.constraints[1] ?? "one shared linear coordinate"],
        failureConditions: [
          renamed.failureModes[0] ?? "does not measure cumulative pay",
        ],
        fieldNames: renamed.projectVocabulary,
      }),
    );
    const distractors = corpus.documents.filter(
      (document) => document.isDistractor,
    );
    for (const document of distractors.slice(0, 40)) {
      await publishMethod(
        sql,
        methodInput(routing, {
          title: document.title.slice(0, 300),
          body: document.body,
          purpose: document.purpose,
          inputShape: document.originalTerms[0] ?? "sample input",
          preservedProperties: [
            document.constraints[0] ?? "stated assumptions",
          ],
          assumptions: [document.constraints[1] ?? "stated scope"],
          failureConditions: [
            document.failureModes[0] ?? "fails outside the stated scope",
          ],
          fieldNames: document.projectVocabulary,
        }),
      );
    }
    await rebuildSearchIndex(sql, routing);
    const results = await searchResearch(sql, {
      viewerActorId: alice,
      query: query.queryText,
      projectId: routing,
      limit: 10,
    });
    expect(results.totalCount).toBeGreaterThan(10);
    const top = results.items.slice(0, 10);
    expect(top.some((item) => item.title === renamed.title)).toBe(true);
  });
});
