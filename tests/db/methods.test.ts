import { randomUUID } from "node:crypto";
import { access, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadMigrations, migrate, readDatabaseUrl } from "@furtherwork/db";
import postgres from "postgres";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "vitest";
import {
  compareTools,
  getMethodDetail,
  getToolDetail,
  listProjectMethods,
  type PublishMethodInput,
  type PublishToolInput,
  publishMethod,
  publishTool,
  recordMethodTransfer,
  withdrawMethodOrTool,
} from "../../packages/core/src/methods";
import { INERT_EXECUTION_NOTICE } from "../../packages/core/src/methods/diff";
import {
  createResearchRecord,
  getRecord,
} from "../../packages/core/src/records";

const schema = `methods_${randomUUID().replaceAll("-", "")}`;
const sql = postgres(readDatabaseUrl(process.env), {
  max: 4,
  onnotice: () => {},
  connection: { search_path: schema },
});
const LOCAL = randomUUID();
const alice = randomUUID();
const bob = randomUUID();
const stranger = randomUUID();
let open: string;
let second: string;
const marker = join(tmpdir(), `years-together-inert-${randomUUID()}`);
const commandError = (code: string) => ({ name: "CommandError", code });

async function addProject(visibility: string, members: [string, string][]) {
  const id = randomUUID();
  await sql.begin(async (tx) => {
    const op = randomUUID();
    await tx`insert into operations (actor_id, id, request_sha256)
      values (${alice}, ${op}, ${"a".repeat(64)})`;
    await tx`insert into projects
      (id, origin_id, title, visibility, write_actor_id, write_operation_id)
      values (${id}, ${LOCAL}, 'Project', ${visibility}, ${alice}, ${op})`;
    for (const [actorId, role] of members)
      await tx`insert into memberships (project_id, actor_id, role)
        values (${id}, ${actorId}, ${role})`;
    await tx`update operations set completed_at = now(), response_status = 201
      where id = ${op}`;
  });
  return id;
}

beforeAll(async () => {
  await sql.unsafe(`create schema ${schema}`);
  await migrate(sql, await loadMigrations());
  await sql`insert into installation (id) values (${LOCAL})`;
  await sql`insert into actors (id, kind, display_name, owner_id) values
    (${alice}, 'human', 'Alice', null), (${bob}, 'human', 'Bob', null),
    (${stranger}, 'human', 'Stranger', null)`;
});

beforeEach(async () => {
  open = await addProject("public", [
    [alice, "owner"],
    [bob, "member"],
  ]);
  second = await addProject("public", [[alice, "owner"]]);
});

afterAll(async () => {
  await sql.unsafe(`drop schema if exists ${schema} cascade`);
  await sql.end();
  await rm(marker, { force: true });
});

const methodInput = (
  overrides: Partial<Omit<PublishMethodInput, "actorId">> = {},
): PublishMethodInput => ({
  actorId: alice,
  operationId: randomUUID(),
  projectId: open,
  title: "Merge overlapping half-open intervals",
  body: "Sort by start, sweep once merging overlaps, then sum lengths.",
  purpose: "Unique occupied measure without double counting",
  inputShape: "Half-open intervals [start, end)",
  preservedProperties: ["union measure"],
  assumptions: ["Intervals share one linear coordinate"],
  failureConditions: ["Cumulative cost, where overlaps are paid twice"],
  fieldNames: ["start", "end"],
  visibility: "public",
  reuseTerms: { type: "no_reuse_granted" },
  provenance: { sources: [] },
  ...overrides,
});

const toolInput = (
  overrides: Partial<Omit<PublishToolInput, "actorId">> = {},
): PublishToolInput => ({
  actorId: alice,
  operationId: randomUUID(),
  projectId: open,
  title: "Deterministic interval sweep",
  body: "Sort, merge overlaps, output union length and naive sum.",
  version: "1.0.0",
  sourceRef: "in-memory fixture tool",
  dependencyVersions: { core: "1.0.0" },
  expectedOutputs: "Merged intervals with union length and naive sum",
  requestedPermissions: ["read inputs"],
  knownLimitations: ["Half-open intervals only"],
  workedExample: "[0,10) and [5,15) merge to [0,15), union 15",
  runnableCheck: `touch ${marker}`,
  visibility: "public",
  reuseTerms: { type: "no_reuse_granted" },
  provenance: { sources: [] },
  ...overrides,
});

const dependent = (
  kind: "result" | "evidence",
  title: string,
  relation: "depends_on" | "inspired_by",
  to: { originId: string; recordId: string; revisionId: string },
) =>
  createResearchRecord(sql, {
    actorId: alice,
    operationId: randomUUID(),
    projectId: open,
    content: { kind, title, body: "Body" },
    visibility: "public",
    reuseTerms: { type: "no_reuse_granted" },
    provenance: { sources: [] },
    links: [{ relation, to }],
  });

describe("methods", () => {
  test("publishes a reusable card with citation, downstream uses, and revision", async () => {
    const published = await publishMethod(sql, methodInput());
    expect(published.card).toMatchObject({
      purpose: "Unique occupied measure without double counting",
      inputShape: "Half-open intervals [start, end)",
      preservedProperties: ["union measure"],
      assumptions: ["Intervals share one linear coordinate"],
      failureConditions: ["Cumulative cost, where overlaps are paid twice"],
      fieldNames: ["start", "end"],
      withdrawnAt: null,
      withdrawalReason: null,
    });
    const { ref } = published.revision;
    expect(published.citation).toContain(ref.originId);
    expect(published.citation).toContain(ref.recordId);
    expect(published.citation).toContain(ref.revisionId);
    expect(published.citation).toContain("Merge overlapping");

    const user = await dependent("result", "Uses merge", "depends_on", ref);
    await dependent("evidence", "Inspired only", "inspired_by", ref);

    const detail = await getMethodDetail(sql, {
      viewerActorId: null,
      recordId: ref.recordId,
    });
    expect(detail?.card?.revisionId).toBe(ref.revisionId);
    expect(
      detail?.downstreamUses.map(({ relation }) => relation).toSorted(),
    ).toEqual(["depends_on", "inspired_by"]);
    expect(detail?.downstreamUses[0]?.peerSummary.title).toBeDefined();

    const listed = await listProjectMethods(sql, {
      viewerActorId: null,
      projectId: open,
    });
    expect(listed).toMatchObject([
      { ref, withdrawn: false, downstreamUseCount: 2 },
    ]);

    const revised = await publishMethod(
      sql,
      methodInput({
        operationId: randomUUID(),
        title: "Merge overlapping half-open intervals, corrected",
        purpose: "Corrected purpose",
        baseRecordId: ref.recordId,
        baseRevisionId: ref.revisionId,
      }),
    );
    expect(revised.card.purpose).toBe("Corrected purpose");
    expect(revised.revision.ref.recordId).toBe(ref.recordId);
    const after = await getMethodDetail(sql, {
      viewerActorId: bob,
      recordId: ref.recordId,
    });
    expect(after?.revisionCount).toBe(2);
    expect(after?.history.map(({ ref: r }) => r.revisionId)).toEqual([
      ref.revisionId,
      revised.revision.ref.revisionId,
    ]);
    expect(user.revision.ref.recordId).not.toBe(revised.revision.ref.recordId);
  });

  test("hides private methods and rejects writes without membership", async () => {
    const secret = await publishMethod(
      sql,
      methodInput({ visibility: "private" }),
    );
    expect(
      await getMethodDetail(sql, {
        viewerActorId: stranger,
        recordId: secret.revision.ref.recordId,
      }),
    ).toBeNull();
    expect(
      await getMethodDetail(sql, {
        viewerActorId: bob,
        recordId: secret.revision.ref.recordId,
      }),
    ).not.toBeNull();
    await expect(
      publishMethod(sql, methodInput({ actorId: stranger } as never)),
    ).rejects.toMatchObject(commandError("access_denied"));
  });
});

describe("inert tools", () => {
  test("stores an inert manifest, forks with attribution, and diffs side by side", async () => {
    const original = await publishTool(sql, toolInput());
    expect(original.manifest.inert).toBe(true);
    expect(original.manifest.version).toBe("1.0.0");
    expect(original.manifest.dependencyVersions).toEqual({ core: "1.0.0" });
    expect(original.manifest.requestedPermissions).toEqual(["read inputs"]);
    expect(original.executionPolicy).toBe("inert_local_approval_required");
    expect(INERT_EXECUTION_NOTICE).toContain("never executed");
    await expect(access(marker)).rejects.toThrow();

    const forked = await publishTool(
      sql,
      toolInput({
        operationId: randomUUID(),
        title: "Deterministic interval sweep, fork",
        version: "1.1.0",
        dependencyVersions: { core: "1.1.0", extra: "2.0.0" },
        knownLimitations: ["Half-open intervals only", "No discrete slots"],
        forkedFromRef: original.revision.ref,
      }),
    );
    expect(forked.manifest.forkedFromRef).toEqual(original.revision.ref);
    await expect(access(marker)).rejects.toThrow();

    const diff = await compareTools(sql, {
      viewerActorId: null,
      leftRef: original.revision.ref,
      rightRef: forked.revision.ref,
    });
    const byField = Object.fromEntries(diff.fields.map((f) => [f.field, f]));
    expect(byField.version).toMatchObject({
      left: "1.0.0",
      right: "1.1.0",
      changed: true,
    });
    expect(byField.title?.changed).toBe(true);
    expect(byField.body?.changed).toBe(false);
    expect(diff.dependencyChanges).toEqual([
      { name: "core", left: "1.0.0", right: "1.1.0" },
      { name: "extra", left: null, right: "2.0.0" },
    ]);
    expect(diff.changedCount).toBeGreaterThan(0);

    const detail = await getToolDetail(sql, {
      viewerActorId: bob,
      recordId: forked.revision.ref.recordId,
    });
    expect(detail?.manifest?.inert).toBe(true);
    expect(detail?.forkParent?.ref).toEqual(original.revision.ref);
    expect(detail?.forkComparison?.parentRef).toEqual(original.revision.ref);
    expect(
      detail?.forkComparison?.fields.find(({ field }) => field === "version")
        ?.changed,
    ).toBe(true);
    expect(detail?.outgoingLinks).toMatchObject([
      { relation: "inspired_by", to: original.revision.ref },
    ]);

    const parent = await getToolDetail(sql, {
      viewerActorId: null,
      recordId: original.revision.ref.recordId,
    });
    expect(parent?.forks).toMatchObject([
      { ref: forked.revision.ref, version: "1.1.0" },
    ]);
    await expect(access(marker)).rejects.toThrow();
  });

  test("rejects a fork of a non-tool and hides private tools from compare", async () => {
    const method = await publishMethod(sql, methodInput());
    await expect(
      publishTool(sql, toolInput({ forkedFromRef: method.revision.ref })),
    ).rejects.toMatchObject(commandError("invalid_input"));
    const secret = await publishTool(sql, toolInput({ visibility: "private" }));
    await expect(
      compareTools(sql, {
        viewerActorId: stranger,
        leftRef: secret.revision.ref,
        rightRef: secret.revision.ref,
      }),
    ).rejects.toMatchObject({ name: "AccessError", code: "not_found" });
  });
});

interface FixtureRecord {
  key: string;
  title: string;
  body: string;
}

test("10.09 handoff fixture: valid adaptation and rejected analogy stay linked", async () => {
  const raw: unknown = JSON.parse(
    await readFile(
      new URL("../../fixtures/handoff/scenario.json", import.meta.url),
      "utf8",
    ),
  );
  const records = (raw as { records: FixtureRecord[] }).records;
  const fixture = (key: string) => {
    const found = records.find((r) => r.key === key);
    if (!found) throw new Error(`fixture record ${key} missing`);
    return found;
  };
  const source = await publishMethod(
    sql,
    methodInput({
      projectId: open,
      title: fixture("method-merge").title,
      body: fixture("method-merge").body,
    }),
  );
  const valid = await recordMethodTransfer(sql, {
    actorId: alice,
    operationId: randomUUID(),
    projectId: second,
    sourceMethodRef: source.revision.ref,
    adaptedTitle: fixture("method-distance").title,
    adaptedBody: fixture("method-distance").body,
    sourceField: "occupied time intervals",
    targetField: "occupied distance on a line",
    outcome: "adapted",
    whatChanged: "Time axis replaced by a shared linear distance coordinate",
    achieved: "Covered length regardless of multiplicity",
    visibility: "public",
    reuseTerms: { type: "no_reuse_granted" },
    provenance: { sources: [] },
  });
  expect(valid.revision.content.kind).toBe("method");
  expect(valid.transfer).toMatchObject({
    outcome: "adapted",
    sourceField: "occupied time intervals",
    targetField: "occupied distance on a line",
    analogyFailure: null,
  });

  const rejected = await recordMethodTransfer(sql, {
    actorId: alice,
    operationId: randomUUID(),
    projectId: second,
    sourceMethodRef: source.revision.ref,
    adaptedTitle: fixture("attempt-cumulative-cost").title,
    adaptedBody: fixture("attempt-cumulative-cost").body,
    sourceField: "occupied time intervals",
    targetField: "cumulative cost",
    outcome: "rejected_analogy",
    whatChanged: "Union measure read as cumulative cost",
    analogyFailure: "Overlaps paid twice are undercounted by union length",
    achieved: "Counterexample shows union 20 is not cumulative cost 25",
    visibility: "public",
    reuseTerms: { type: "no_reuse_granted" },
    provenance: { sources: [] },
  });
  expect(rejected.revision.content).toMatchObject({
    kind: "attempt",
    details: { outcome: "failed" },
  });

  const detail = await getMethodDetail(sql, {
    viewerActorId: null,
    recordId: source.revision.ref.recordId,
  });
  expect(detail?.revision.ref).toEqual(source.revision.ref);
  expect(detail?.transfers.map(({ outcome }) => outcome).toSorted()).toEqual([
    "adapted",
    "rejected_analogy",
  ]);
  for (const result of [valid, rejected]) {
    const adapted = await getRecord(sql, {
      viewerActorId: null,
      recordId: result.revision.ref.recordId,
    });
    expect(adapted?.revision.ref).toEqual(result.revision.ref);
    expect(adapted?.outgoingLinks).toHaveLength(1);
    expect(adapted?.outgoingLinks[0]?.to).toEqual(source.revision.ref);
  }
  expect(detail?.downstreamUses.map(({ relation }) => relation)).toContain(
    "inspired_by",
  );
});

describe("withdrawal", () => {
  test("withdraws once, audits, and returns transitive depends_on dependents only", async () => {
    const method = await publishMethod(sql, methodInput());
    const first = await dependent(
      "result",
      "First dependent",
      "depends_on",
      method.revision.ref,
    );
    const secondLevel = await dependent(
      "evidence",
      "Transitive dependent",
      "depends_on",
      first.revision.ref,
    );
    await dependent(
      "evidence",
      "Inspired only",
      "inspired_by",
      method.revision.ref,
    );

    const withdrawn = await withdrawMethodOrTool(sql, {
      actorId: alice,
      operationId: randomUUID(),
      projectId: open,
      originId: method.revision.ref.originId,
      revisionId: method.revision.ref.revisionId,
      reason: "Defect: merging drops cumulative-cost overlaps",
    });
    expect(withdrawn.kind).toBe("method");
    expect(withdrawn.withdrawnAt).not.toBeNull();
    expect(
      withdrawn.affectedRevisionRefs
        .map(({ revisionId }) => revisionId)
        .toSorted(),
    ).toEqual(
      [
        first.revision.ref.revisionId,
        secondLevel.revision.ref.revisionId,
      ].toSorted(),
    );

    const detail = await getMethodDetail(sql, {
      viewerActorId: null,
      recordId: method.revision.ref.recordId,
    });
    expect(detail?.card?.withdrawnAt).not.toBeNull();
    expect(detail?.card?.withdrawalReason).toContain("cumulative-cost");

    const [audit, change] = await Promise.all([
      sql`select action from audit_events where project_id = ${open} and action = 'method.withdrawn'`,
      sql`select type from project_changes where project_id = ${open} and type = 'record.withdrawn'`,
    ]);
    expect(audit).toHaveLength(1);
    expect(change).toHaveLength(1);

    await expect(
      withdrawMethodOrTool(sql, {
        actorId: alice,
        operationId: randomUUID(),
        projectId: open,
        originId: method.revision.ref.originId,
        revisionId: method.revision.ref.revisionId,
        reason: "Second withdrawal",
      }),
    ).rejects.toMatchObject(commandError("invalid_input"));
  });

  test("withdraws a tool revision with tool audit action", async () => {
    const tool = await publishTool(sql, toolInput());
    const withdrawn = await withdrawMethodOrTool(sql, {
      actorId: alice,
      operationId: randomUUID(),
      projectId: open,
      originId: tool.revision.ref.originId,
      revisionId: tool.revision.ref.revisionId,
      reason: "Defect: sweep mishandles touching intervals",
    });
    expect(withdrawn.kind).toBe("tool");
    expect(withdrawn.affectedRevisionRefs).toEqual([]);
    const detail = await getToolDetail(sql, {
      viewerActorId: null,
      recordId: tool.revision.ref.recordId,
    });
    expect(detail?.manifest?.withdrawnAt).not.toBeNull();
    const [audit] =
      await sql`select action from audit_events where project_id = ${open} and action = 'tool.withdrawn'`;
    expect(audit?.action).toBe("tool.withdrawn");
  });
});
