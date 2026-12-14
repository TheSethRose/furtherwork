import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadMigrations, migrate, readDatabaseUrl } from "@furtherwork/db";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { POST as register } from "../../apps/web/app/api/account/register/route";
import { POST as signIn } from "../../apps/web/app/api/account/sign-in/route";
import { POST as createInvitation } from "../../apps/web/app/api/admin/invitations/route";
import { POST as createRecord } from "../../apps/web/app/api/projects/[projectId]/records/route";
import { POST as requestReview } from "../../apps/web/app/api/projects/[projectId]/reviews/route";
import { POST as createProject } from "../../apps/web/app/api/projects/route";
import { POST as decide } from "../../apps/web/app/api/reviews/[reviewId]/decide/route";
import { GET as reviewDetail } from "../../apps/web/app/api/reviews/[reviewId]/route";
import { GET as reviewQueue } from "../../apps/web/app/api/reviews/queue/route";
import { POST as v1RequestReview } from "../../apps/web/app/api/v1/projects/[id]/reviews/route";
import { POST as v1TaskAction } from "../../apps/web/app/api/v1/tasks/[id]/[action]/route";
import { closeWebSql, getWebSql } from "../../apps/web/server/db";
import {
  type AccessAction,
  bootstrapFirstAdmin,
  upsertMembership,
} from "../../packages/core/src/access";
import {
  issueAgentGrant,
  registerAgent,
  setProjectAutomationControls,
} from "../../packages/core/src/agents";
import {
  checkpointTaskWork,
  claimTaskWork,
  createTask,
  expireTaskClaim,
  getTaskDetail,
  listWorkQueue,
  StaleReservationError,
  submitTaskWork,
  type TaskClaim,
  WorkError,
} from "../../packages/core/src/work";
import {
  claimJob,
  completeJobWithEffect,
  enqueueJob,
} from "../../packages/db/src/jobs";

/**
 * Package 19.05, 19.06 and 19.07.
 *
 * 19.05 throws 100 claims at 20 exclusive tasks, then walks every task through
 * a disconnect, an expiry, or a late submission. 19.06 floods the review queue
 * with five agent submissions for each piece of human work. 19.07 measures both
 * runs, checks the numbers against limits, and writes them to
 * `test-results/hardening-metrics.json`.
 */

const ORIGIN = "http://localhost:3000";
const PASSWORD = "correct horse battery";
const MODEL = "load-model-1";
const TASKS = 20;
const CONTENDERS = 5;
const LEASE_SECONDS = 4;
const BACKLOG_CAP = 12;
const RETRY_AFTER_SECONDS = 45;
const NOISY_AGENTS = 5;
const SUBMISSIONS_PER_AGENT = 10;
const HUMAN_REQUESTS = 10;

/** Regression limits. Loose enough for a laptop, tight enough to catch a stall. */
const LIMITS = {
  claimP95Ms: 2500,
  claimStormTotalMs: 15_000,
  checkpointP95Ms: 2500,
  submitP95Ms: 2500,
  queueClaimDelayP95Ms: 2500,
  humanReviewP95Ms: 2500,
  throttledP95Ms: 2500,
  recoveryDelayMs: 3000,
  workerRecoveryMs: 4000,
  databaseBytesPerWorkWrite: 262_144,
  storageGrowthBytes: 64 * 1024 * 1024,
};

const databaseUrl = readDatabaseUrl(process.env);
const admin = postgres(databaseUrl, { max: 1, onnotice: () => {} });
const schema = `load_${randomUUID().replaceAll("-", "")}`;
/** The services under load share this pool, as worker and web processes would. */
const sql = postgres(databaseUrl, {
  max: 24,
  onnotice: () => {},
  connection: { search_path: schema },
});

type Caller =
  | { kind: "anonymous" }
  | { kind: "person"; cookie: string; actorId: string }
  | { kind: "agent"; token: string; agentId: string };
type Person = Extract<Caller, { kind: "person" }>;
type Agent = Extract<Caller, { kind: "agent" }>;
type Ref = { originId: string; recordId: string; revisionId: string };
// biome-ignore lint/suspicious/noExplicitAny: response bodies are asserted, not typed.
type Json = any;
// biome-ignore lint/suspicious/noExplicitAny: routes differ in their params type.
type Route = (request: Request, context: any) => Promise<Response>;
interface Reply {
  status: number;
  text: string;
  body: Json;
  headers: Headers;
  ms: number;
}

const ANONYMOUS: Caller = { kind: "anonymous" };
const metrics: Record<string, unknown> = {};
let fileRoot: string;
let rootCookie: string;

async function send(
  route: Route,
  params: object,
  caller: Caller,
  body?: object,
  query = "",
): Promise<Reply> {
  const identity: Record<string, string> =
    caller.kind === "agent"
      ? { authorization: `Bearer ${caller.token}`, "x-agent-model": MODEL }
      : {
          origin: ORIGIN,
          ...(caller.kind === "person" && { cookie: caller.cookie }),
        };
  const request = new Request(`${ORIGIN}/api${query}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      ...identity,
      ...(body !== undefined && { "idempotency-key": randomUUID() }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const started = performance.now();
  const response = await route(request, { params: Promise.resolve(params) });
  const text = await response.text();
  const ms = performance.now() - started;
  let parsed: Json = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  const { status, headers } = response;
  return { status, text, body: parsed, headers, ms };
}

async function ok(
  route: Route,
  params: object,
  caller: Caller,
  body?: object,
): Promise<Json> {
  const reply = await send(route, params, caller, body);
  expect(reply.status, reply.text).toBeLessThan(300);
  return reply.body;
}

async function addPerson(username: string): Promise<Person> {
  const root: Caller = { kind: "person", cookie: rootCookie, actorId: "" };
  const invite = await ok(createInvitation, {}, root, {});
  const reply = await send(register, {}, ANONYMOUS, {
    inviteToken: invite.token,
    username,
    displayName: username,
    password: PASSWORD,
  });
  expect(reply.status, reply.text).toBeLessThan(300);
  const cookie = (reply.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  return { kind: "person", cookie, actorId: reply.body.account.actorId };
}

async function newProject(owner: Person, title: string): Promise<string> {
  const body = await ok(createProject, {}, owner, {
    title,
    visibility: "public",
    participationRules: "Cite sources.",
    permittedTools: ["search"],
    evidenceCriteria: "One primary source.",
  });
  return body.project.id;
}

const terms = () => ({
  visibility: "public" as const,
  reuseTerms: { type: "no_reuse_granted" as const },
  provenance: { sources: [] },
});
const question = (title: string) => ({
  kind: "question" as const,
  title,
  body: `${title} body`,
});

async function newRecord(owner: Caller, projectId: string, title: string) {
  const created = await ok(createRecord, { projectId }, owner, {
    content: question(title),
    ...terms(),
  });
  return created.revision.ref as Ref;
}

const ALL_ACTIONS: AccessAction[] = [
  "project.read",
  "record.read",
  "record.create",
  "record.revise",
  "revision.link",
  "task.claim",
];

async function newAgent(owner: Person, projectId: string): Promise<Agent> {
  const { agentId } = await registerAgent(sql, {
    ownerActorId: owner.actorId,
    displayName: "Noisy agent",
  });
  const { token } = await issueAgentGrant(sql, {
    ownerActorId: owner.actorId,
    agentId,
    projectId,
    actions: ALL_ACTIONS,
    expiresAt: new Date(Date.now() + 3_600_000),
    // The grant's own limits are out of the way: the project's are under test.
    limits: {
      maxConcurrency: 1000,
      maxRequestsPerHour: 100_000,
      maxWorkSubmissionsPerDay: 100_000,
    },
  });
  return { kind: "agent", token, agentId };
}

const note = (text: string) => ({
  inputs: `${text} inputs`,
  method: `${text} method`,
  output: `${text} output`,
  uncertainty: `${text} uncertainty`,
  failedConditions: `${text} failed conditions`,
  nextOpenQuestion: `${text} next question`,
});

function p95(samples: number[]): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const index = Math.ceil(sorted.length * 0.95) - 1;
  return Math.round((sorted[Math.max(0, index)] ?? 0) * 100) / 100;
}
const max = (samples: number[]) =>
  Math.round(Math.max(0, ...samples) * 100) / 100;

async function timed<T>(
  into: number[],
  work: () => Promise<T>,
): Promise<PromiseSettledResult<T>> {
  const started = performance.now();
  try {
    const value = await work();
    into.push(performance.now() - started);
    return { status: "fulfilled", value };
  } catch (reason) {
    into.push(performance.now() - started);
    return { status: "rejected", reason };
  }
}

async function databaseBytes(): Promise<number> {
  const [row] = await sql<{ bytes: string }[]>`
    select coalesce(sum(pg_total_relation_size(c.oid)), 0)::text as bytes
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = ${schema} and c.relkind = 'r'`;
  return Number(row?.bytes ?? 0);
}

async function directoryBytes(dir: string): Promise<number> {
  let total = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    total += entry.isDirectory()
      ? await directoryBytes(path)
      : (await stat(path)).size;
  }
  return total;
}

/** Tasks with more than one live exclusive holder right now. Must be none. */
async function doubleHeld(): Promise<string[]> {
  const rows = await sql<{ taskId: string }[]>`
    select task_id as "taskId" from reservations
    where state = 'active' and exclusive
    group by task_id having count(*) > 1`;
  return rows.map(({ taskId }) => taskId);
}

/** Watches for a double holder for as long as `work` runs. */
async function whileWatching<T>(
  work: () => Promise<T>,
): Promise<{ value: T; samples: number; violations: string[] }> {
  let running = true;
  let samples = 0;
  const violations: string[] = [];
  const watcher = (async () => {
    while (running) {
      violations.push(...(await doubleHeld()));
      samples += 1;
    }
  })();
  try {
    const value = await work();
    return { value, samples, violations };
  } finally {
    running = false;
    await watcher;
    violations.push(...(await doubleHeld()));
  }
}

async function waitForExpiry(claims: TaskClaim[]): Promise<void> {
  const latest = Math.max(
    ...claims.map(({ reservation }) => Date.parse(reservation.expiresAt)),
  );
  await sql`select pg_sleep(greatest(0, extract(epoch from
    ${new Date(latest).toISOString()}::timestamptz - clock_timestamp())) + 0.05)`;
}

const codeOf = (result: PromiseSettledResult<unknown>) =>
  result.status === "rejected" && result.reason instanceof WorkError
    ? result.reason.code
    : result.status === "rejected"
      ? `unexpected: ${String(result.reason)}`
      : "ok";

interface World {
  people: Person[];
  fay: Person;
  work: string;
  busy: string;
  base: Ref;
}
let w: World;

beforeAll(async () => {
  fileRoot = await mkdtemp(join(tmpdir(), "fw-load-"));
  await admin.unsafe(`create schema "${schema}"`);
  const scoped = new URL(databaseUrl);
  scoped.searchParams.set("search_path", schema);
  vi.stubEnv("DATABASE_URL", scoped.toString());
  vi.stubEnv("PUBLIC_URL", ORIGIN);
  vi.stubEnv("ALLOWED_ORIGINS", "");
  vi.stubEnv("FILE_ROOT", fileRoot);
  vi.stubEnv("MAX_UPLOAD_BYTES", "1000");
  vi.stubEnv("SESSION_SECRET", randomUUID() + randomUUID());
  vi.spyOn(console, "log").mockImplementation(() => {});
  const web = getWebSql();
  await migrate(web, await loadMigrations());
  await web`insert into installation (id) values (${randomUUID()})`;
  const account = { username: "root.admin", password: PASSWORD };
  await bootstrapFirstAdmin(web, { ...account, displayName: "Root" });
  const signedIn = await send(signIn, {}, ANONYMOUS, {
    ...account,
    label: "Test",
  });
  rootCookie = (signedIn.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

  const people: Person[] = [];
  for (let index = 0; index < CONTENDERS; index += 1) {
    people.push(await addPerson(`worker${index}`));
  }
  const fay = await addPerson("fay");
  const [alice] = people;
  if (!alice) throw new Error("no people");
  const work = await newProject(alice, "Work under load");
  const busy = await newProject(alice, "Review queue under load");
  for (const projectId of [work, busy]) {
    for (const person of people.slice(1)) {
      await upsertMembership(sql, {
        actorId: alice.actorId,
        projectId,
        targetActorId: person.actorId,
        role: "member",
      });
    }
    await upsertMembership(sql, {
      actorId: alice.actorId,
      projectId,
      targetActorId: fay.actorId,
      role: "reviewer",
    });
  }
  const base = await newRecord(alice, work, "Why does it drift?");
  w = { people, fay, work, busy, base };
}, 120_000);

afterAll(async () => {
  await mkdir(join(process.cwd(), "test-results"), { recursive: true });
  await writeFile(
    join(process.cwd(), "test-results", "hardening-metrics.json"),
    `${JSON.stringify(
      { generatedAt: new Date().toISOString(), limits: LIMITS, ...metrics },
      null,
      2,
    )}\n`,
  );
  vi.restoreAllMocks();
  await closeWebSql();
  await sql.end({ timeout: 5 });
  vi.unstubAllEnvs();
  await admin.unsafe(`drop schema if exists "${schema}" cascade`);
  await admin.end({ timeout: 5 });
  await rm(fileRoot, { recursive: true, force: true });
});

describe("19.05 one hundred claims on twenty exclusive tasks", () => {
  test("one holder at a time, no double acceptance, no lost work, full recovery", async () => {
    const { people, work, base } = w;
    const [alice] = people;
    if (!alice) throw new Error("no people");
    const bytesBefore = await databaseBytes();
    const taskIds: string[] = [];
    for (let index = 0; index < TASKS; index += 1) {
      const made = await createTask(sql, {
        actorId: alice.actorId,
        operationId: randomUUID(),
        projectId: work,
        title: `Load task ${index}`,
        baseRevisionRef: base,
      });
      taskIds.push(made.taskId);
    }
    const detail = async (taskId: string) => {
      const found = await getTaskDetail(sql, {
        viewerActorId: alice.actorId,
        taskId,
      });
      if (!found) throw new Error("task is not visible");
      return found;
    };
    const claim = (actorId: string, taskId: string, leaseSeconds = 3600) =>
      claimTaskWork(sql, {
        actorId,
        operationId: randomUUID(),
        taskId,
        leaseSeconds,
      });
    const held = ({ reservation }: TaskClaim) => ({
      operationId: randomUUID(),
      taskId: reservation.taskId,
      reservationId: reservation.reservationId,
      expectedGeneration: reservation.generation,
    });
    const save = (from: TaskClaim, label: string) =>
      checkpointTaskWork(sql, {
        actorId: from.reservation.claimantId,
        ...terms(),
        ...held(from),
        content: question(label),
        note: note(label),
      });
    const submit = (
      from: TaskClaim,
      label: string,
      basedOnRevisionId: string,
      operationId = randomUUID(),
    ) =>
      submitTaskWork(sql, {
        actorId: from.reservation.claimantId,
        ...terms(),
        ...held(from),
        operationId,
        content: question(label),
        basedOnRevisionId,
      });
    /** Tasks 0-4 finish, 5-9 disconnect after a checkpoint, 10-14 walk away,
     * 15-19 checkpoint twice and hand over. */
    const group = (index: number) => Math.floor(index / 5);

    // 1. The storm: every contender claims every task at the same moment.
    const claimMs: number[] = [];
    const stormStarted = performance.now();
    const storm = await whileWatching(() =>
      Promise.all(
        taskIds.flatMap((taskId, index) =>
          people.map((person) =>
            timed(claimMs, () =>
              claim(
                person.actorId,
                taskId,
                [1, 2].includes(group(index)) ? LEASE_SECONDS : 3600,
              ),
            ),
          ),
        ),
      ),
    );
    const stormMs = performance.now() - stormStarted;
    expect(storm.value).toHaveLength(TASKS * CONTENDERS);
    expect(storm.violations).toEqual([]);
    expect(storm.samples).toBeGreaterThan(0);
    const winners: TaskClaim[] = [];
    for (const [index, taskId] of taskIds.entries()) {
      const results = storm.value.slice(
        index * CONTENDERS,
        (index + 1) * CONTENDERS,
      );
      const codes = results.map(codeOf).sort();
      // Exactly one winner. Every loser is told why, and none of them crashed.
      expect(codes).toEqual([
        ...Array(CONTENDERS - 1).fill("already_claimed"),
        "ok",
      ]);
      const won = results.find((each) => each.status === "fulfilled");
      if (won?.status !== "fulfilled") throw new Error("no winner");
      expect(won.value.reservation).toMatchObject({ taskId, generation: 1 });
      winners.push(won.value);
      const { reservations } = await detail(taskId);
      expect(reservations).toHaveLength(1);
    }
    const [reserved] = await sql<{ n: number }[]>`
      select count(*)::int as n from reservations`;
    expect(reserved?.n).toBe(TASKS);

    // 2. Every winner but the ones who walk away saves a checkpoint.
    const checkpointMs: number[] = [];
    const saved = new Map<number, TaskClaim>();
    await Promise.all(
      winners.map(async (winner, index) => {
        if (group(index) === 2) return;
        const first = await timed(checkpointMs, () =>
          save(winner, `Checkpoint ${index}a`),
        );
        if (first.status !== "fulfilled") throw first.reason;
        saved.set(index, first.value);
        if (group(index) !== 3) return;
        const second = await timed(checkpointMs, () =>
          save(first.value, `Checkpoint ${index}b`),
        );
        if (second.status !== "fulfilled") throw second.reason;
        saved.set(index, second.value);
      }),
    );
    const savedCheckpoints = checkpointMs.length;
    expect(savedCheckpoints).toBe(5 + 5 + 10);

    // 3. Tasks 0-4: the winner submits five times at once, with two operation
    // IDs repeated, while the four losers try to claim. One submission lands.
    const submitMs: number[] = [];
    const finished = await whileWatching(() =>
      Promise.all(
        winners.slice(0, 5).map(async (_, index) => {
          const from = saved.get(index);
          if (!from) throw new Error("no checkpoint");
          const basis = from.reservation.checkpointRevisionId;
          if (!basis) throw new Error("no checkpoint revision");
          const repeated = randomUUID();
          const submits = [repeated, repeated, undefined, undefined, undefined];
          const [submitted, claims] = await Promise.all([
            Promise.all(
              submits.map((operationId) =>
                timed(submitMs, () =>
                  submit(from, `Result ${index}`, basis, operationId),
                ),
              ),
            ),
            Promise.all(
              people.map((person) =>
                timed([], () => claim(person.actorId, from.reservation.taskId)),
              ),
            ),
          ]);
          return { submitted, claims };
        }),
      ),
    );
    expect(finished.violations).toEqual([]);
    let lateDraftsExpected = 0;
    for (const [index, { submitted, claims }] of finished.value.entries()) {
      const taskId = taskIds[index] ?? "";
      const accepted = submitted.filter(
        (each) => each.status === "fulfilled" && !each.value.replayed,
      );
      // One real acceptance. A repeat of its own operation ID may replay it.
      expect(accepted).toHaveLength(1);
      for (const each of submitted) {
        if (each.status === "fulfilled") continue;
        // A losing submission is kept as a late draft, never dropped.
        expect(each.reason).toBeInstanceOf(StaleReservationError);
        if (!(each.reason as StaleReservationError).replayed) {
          lateDraftsExpected += 1;
        }
      }
      for (const each of claims) {
        expect(["already_claimed", "task_finished"]).toContain(codeOf(each));
      }
      const task = await detail(taskId);
      expect(task.state).toBe("submitted");
      expect(task.reservations.map(({ state }) => state)).toEqual(["consumed"]);
      expect(task.evidenceRef).not.toBeNull();
    }
    const [consumed] = await sql<{ n: number; tasks: number }[]>`
      select count(*)::int as n, count(distinct task_id)::int as tasks
      from reservations where state = 'consumed'`;
    expect(consumed).toEqual({ n: 5, tasks: 5 });

    // 4. Tasks 5-14: the holder disconnects and the lease runs out.
    const abandoned = winners.slice(5, 15);
    await waitForExpiry(abandoned);
    const lapsedAt = performance.now();
    const claimable = await listWorkQueue(sql, {
      viewerActorId: alice.actorId,
      projectId: work,
      availability: "claimable",
      limit: 100,
    });
    const offered = claimable.map(({ taskId }) => taskId);
    for (const { reservation } of abandoned) {
      expect(offered).toContain(reservation.taskId);
    }

    // Tasks 10-14: five people free the same expired claim at once.
    const expired = await Promise.all(
      winners.slice(10, 15).map(({ reservation }) =>
        Promise.all(
          people.map((person) =>
            timed([], () =>
              expireTaskClaim(sql, {
                actorId: person.actorId,
                operationId: randomUUID(),
                taskId: reservation.taskId,
                reservationId: reservation.reservationId,
              }),
            ),
          ),
        ),
      ),
    );
    for (const [offset, results] of expired.entries()) {
      const freed = results.filter(
        (each) => each.status === "fulfilled" && !each.value.replayed,
      );
      expect(freed.length).toBeGreaterThanOrEqual(1);
      for (const each of results) {
        if (each.status === "rejected") {
          expect(each.reason).toBeInstanceOf(WorkError);
        }
      }
      const task = await detail(taskIds[10 + offset] ?? "");
      expect(task.state).toBe("open");
      expect(task.reservations.map(({ state }) => state)).toEqual(["expired"]);
    }

    // Every abandoned task is taken over by exactly one of five new claims.
    const recoveryMs: number[] = [];
    const takeover = await whileWatching(() =>
      Promise.all(
        abandoned.map(({ reservation }) =>
          Promise.all(
            people.map((person) =>
              timed(recoveryMs, () =>
                claim(person.actorId, reservation.taskId),
              ),
            ),
          ),
        ),
      ),
    );
    const recoveredAfterMs = performance.now() - lapsedAt;
    expect(takeover.violations).toEqual([]);
    const successors: TaskClaim[] = [];
    for (const results of takeover.value) {
      const codes = results.map(codeOf).sort();
      expect(codes).toEqual([
        ...Array(CONTENDERS - 1).fill("already_claimed"),
        "ok",
      ]);
      const won = results.find((each) => each.status === "fulfilled");
      if (won?.status !== "fulfilled") throw new Error("no successor");
      expect(won.value.reservation.generation).toBe(2);
      successors.push(won.value);
    }
    // The successor of a checkpointed task starts from that checkpoint.
    for (const [offset, successor] of successors.slice(0, 5).entries()) {
      const before = saved.get(5 + offset);
      expect(successor.reservation.checkpointRevisionId).toBe(
        before?.reservation.checkpointRevisionId,
      );
    }

    // 5. The disconnected holders come back and send their work anyway, twice
    // each: one submission and one checkpoint. Nothing is thrown away.
    const late = await Promise.all(
      abandoned.flatMap((winner, offset) => {
        const from = saved.get(5 + offset) ?? winner;
        const basis =
          from.reservation.checkpointRevisionId ??
          from.reservation.baseRevisionId;
        return [
          timed([], () => submit(from, `Late result ${offset}`, basis)),
          timed([], () => save(from, `Late checkpoint ${offset}`)),
        ];
      }),
    );
    for (const each of late) {
      if (each.status === "fulfilled") throw new Error("stale work accepted");
      expect(each.reason).toBeInstanceOf(StaleReservationError);
      expect(each.reason).toMatchObject({ code: "stale_reservation" });
    }
    lateDraftsExpected += late.length;
    for (const [offset, winner] of abandoned.entries()) {
      const task = await detail(winner.reservation.taskId);
      const drafts = task.lateDrafts.filter(
        ({ staleReservationId }) =>
          staleReservationId === winner.reservation.reservationId,
      );
      expect(drafts).toHaveLength(2);
      const kept = late
        .slice(offset * 2, offset * 2 + 2)
        .map((each) =>
          each.status === "rejected"
            ? (each.reason as StaleReservationError).lateDraftRef.revisionId
            : "",
        );
      expect(drafts.map(({ draftRef }) => draftRef.revisionId).sort()).toEqual(
        kept.sort(),
      );
      // The new holder's claim is untouched by the late work.
      const live = task.reservations.filter(({ isLive }) => isLive);
      expect(live).toHaveLength(1);
      expect(live[0]?.generation).toBe(2);
    }

    // 6. Every successor finishes. Tasks 15-19 are finished by their holder.
    const closing = [
      ...successors,
      ...[15, 16, 17, 18, 19].map((index) => {
        const from = saved.get(index);
        if (!from) throw new Error("no checkpoint");
        return from;
      }),
    ];
    await Promise.all(
      closing.map(async (from) => {
        const basis =
          from.reservation.checkpointRevisionId ??
          from.reservation.baseRevisionId;
        const done = await timed(submitMs, () => submit(from, "Final", basis));
        if (done.status !== "fulfilled") throw done.reason;
        expect(done.value.taskState).toBe("submitted");
      }),
    );

    // The books: nothing held twice, accepted twice, or lost.
    expect(await doubleHeld()).toEqual([]);
    const [books] = await sql<
      {
        tasks: number;
        submitted: number;
        consumed: number;
        consumedTasks: number;
        active: number;
        checkpoints: number;
        lateDrafts: number;
      }[]
    >`
      select (select count(*)::int from tasks) as tasks,
        (select count(*)::int from tasks where state = 'submitted') as submitted,
        (select count(*)::int from reservations where state = 'consumed') as consumed,
        (select count(distinct task_id)::int from reservations
          where state = 'consumed') as "consumedTasks",
        (select count(*)::int from reservations where state = 'active') as active,
        (select count(*)::int from task_checkpoints) as checkpoints,
        (select count(*)::int from task_late_drafts) as "lateDrafts"`;
    expect(books).toEqual({
      tasks: TASKS,
      submitted: TASKS,
      consumed: TASKS,
      consumedTasks: TASKS,
      active: 0,
      checkpoints: savedCheckpoints,
      lateDrafts: lateDraftsExpected,
    });
    let checkpointsSeen = 0;
    for (const taskId of taskIds) {
      checkpointsSeen += (await detail(taskId)).checkpoints.length;
    }
    expect(checkpointsSeen).toBe(savedCheckpoints);

    const bytesAfter = await databaseBytes();
    const writes = savedCheckpoints + lateDraftsExpected + TASKS * 2;
    metrics.work = {
      tasks: TASKS,
      contendersPerTask: CONTENDERS,
      claimAttempts: claimMs.length,
      claimP95Ms: p95(claimMs),
      claimMaxMs: max(claimMs),
      claimStormTotalMs: Math.round(stormMs),
      holderSamplesDuringStorm: storm.samples,
      doubleHolderViolations: 0,
      doubleAcceptances: 0,
      checkpointsSaved: savedCheckpoints,
      checkpointsLost: 0,
      checkpointP95Ms: p95(checkpointMs),
      submitP95Ms: p95(submitMs),
      lateDraftsPreserved: lateDraftsExpected,
      abandonedTasks: abandoned.length,
      abandonedTasksRecovered: successors.length,
      queueClaimDelayP95Ms: p95(recoveryMs),
      recoveryDelayAfterExpiryMs: Math.round(recoveredAfterMs),
      databaseBytesGrowth: bytesAfter - bytesBefore,
      databaseBytesPerWorkWrite: Math.round(
        (bytesAfter - bytesBefore) / writes,
      ),
    };
    expect(claimMs).toHaveLength(TASKS * CONTENDERS);
    expect(p95(claimMs)).toBeLessThan(LIMITS.claimP95Ms);
    expect(stormMs).toBeLessThan(LIMITS.claimStormTotalMs);
    expect(p95(checkpointMs)).toBeLessThan(LIMITS.checkpointP95Ms);
    expect(p95(submitMs)).toBeLessThan(LIMITS.submitP95Ms);
    expect(p95(recoveryMs)).toBeLessThan(LIMITS.queueClaimDelayP95Ms);
    expect(recoveredAfterMs).toBeLessThan(LIMITS.recoveryDelayMs);
    expect((bytesAfter - bytesBefore) / writes).toBeLessThan(
      LIMITS.databaseBytesPerWorkWrite,
    );
  }, 120_000);
});

describe("19.06 a review queue under five agent submissions per human one", () => {
  test("agents are throttled at the cap and reviewers are never blocked", async () => {
    const { people, fay, busy } = w;
    const [alice, bob] = people;
    if (!alice || !bob) throw new Error("no people");
    await setProjectAutomationControls(sql, {
      actorId: alice.actorId,
      projectId: busy,
      maxUnresolvedReviews: BACKLOG_CAP,
      retryAfterSeconds: RETRY_AFTER_SECONDS,
    });
    const agents: Agent[] = [];
    for (let index = 0; index < NOISY_AGENTS; index += 1) {
      agents.push(await newAgent(alice, busy));
    }
    const [worker] = agents;
    if (!worker) throw new Error("no agent");
    const agentAttempts = NOISY_AGENTS * SUBMISSIONS_PER_AGENT;
    expect(agentAttempts / HUMAN_REQUESTS).toBe(5);
    // One subject per submission, written by alice, so bob and fay may review.
    const subjects: Ref[] = [];
    for (
      let index = 0;
      index < agentAttempts * 2 + HUMAN_REQUESTS + BACKLOG_CAP + 8;
      index += 1
    ) {
      subjects.push(await newRecord(alice, busy, `Subject ${index}`));
    }
    const nextSubject = () => {
      const subject = subjects.pop();
      if (!subject) throw new Error("out of subjects");
      return subject;
    };
    const unresolved = async () => {
      const [row] = await sql<{ n: number }[]>`
        select count(*)::int as n from reviews
        where project_id = ${busy} and state in ('requested', 'in-progress')`;
      return row?.n ?? 0;
    };
    const agentAsk = (agent: Agent) =>
      send(v1RequestReview, { id: busy }, agent, { subjectRef: nextSubject() });
    const humanMs: number[] = [];
    const human = async (
      route: Route,
      params: object,
      caller: Person,
      body?: object,
      query?: string,
    ) => {
      const reply = await send(route, params, caller, body, query);
      humanMs.push(reply.ms);
      return reply;
    };
    const humanSubjects = new Map<string, Ref>();
    const humanAsk = async () => {
      const subjectRef = nextSubject();
      const reply = await human(requestReview, { projectId: busy }, alice, {
        subjectRef,
      });
      if (reply.status < 300)
        humanSubjects.set(reply.body.reviewId, subjectRef);
      return reply;
    };

    // Four human requests are already waiting when the agents arrive.
    const early = 4;
    for (let index = 0; index < early; index += 1) {
      expect((await humanAsk()).status).toBe(201);
    }
    const room = BACKLOG_CAP - early;

    // One at a time, agents fill the room that is left, and the next is refused.
    for (let index = 0; index < room; index += 1) {
      const filled = await agentAsk(agents[index % NOISY_AGENTS] ?? worker);
      expect(filled.status, filled.text).toBe(201);
    }
    expect((await agentAsk(worker)).status).toBe(503);

    // The flood: fifty agent submissions at once, with human work in the middle.
    const [flood, lateHumans, reads] = await Promise.all([
      Promise.all(
        agents.flatMap((agent) =>
          Array.from({ length: SUBMISSIONS_PER_AGENT }, () => agentAsk(agent)),
        ),
      ),
      Promise.all(
        Array.from({ length: HUMAN_REQUESTS - early }, () => humanAsk()),
      ),
      Promise.all(
        Array.from({ length: 10 }, () =>
          human(reviewQueue, {}, fay, undefined, `?projectId=${busy}`),
        ),
      ),
    ]);
    const acceptedFlood = flood.filter(({ status }) => status === 201);
    const throttled = flood.filter(({ status }) => status !== 201);
    // Human requests never wait on the agents, and are never refused.
    expect(lateHumans.map(({ status }) => status)).toEqual(
      Array(HUMAN_REQUESTS - early).fill(201),
    );
    expect(reads.map(({ status }) => status)).toEqual(Array(10).fill(200));
    // The queue is full, so every one of the fifty is turned away.
    expect(acceptedFlood).toHaveLength(0);
    expect(throttled).toHaveLength(agentAttempts);
    for (const reply of throttled) {
      expect(reply.status, reply.text).toBe(503);
      expect(reply.body).toMatchObject({
        code: "service_unavailable",
        retryable: true,
      });
      expect(reply.headers.get("retry-after")).toBe(
        String(RETRY_AFTER_SECONDS),
      );
      expect(reply.text).not.toContain("Subject");
    }
    const waiting = await unresolved();
    expect(waiting).toBe(HUMAN_REQUESTS + room);

    // A task submission by an agent is throttled the same way, and its work
    // is not half-written.
    const [revisionsBefore] = await sql<{ n: number }[]>`
      select count(*)::int as n from record_revisions`;
    const base = nextSubject();
    const made = await createTask(sql, {
      actorId: alice.actorId,
      operationId: randomUUID(),
      projectId: busy,
      title: "Agent task",
      baseRevisionRef: base,
    });
    const claimed = await send(
      v1TaskAction,
      { id: made.taskId, action: "claim" },
      worker,
      {},
    );
    expect(claimed.status, claimed.text).toBe(200);
    const blocked = await send(
      v1TaskAction,
      { id: made.taskId, action: "submit" },
      worker,
      {
        reservationId: claimed.body.reservation.reservationId,
        expectedGeneration: claimed.body.reservation.generation,
        content: question("Agent result"),
        ...terms(),
        basedOnRevisionId: base.revisionId,
      },
    );
    expect(blocked.status, blocked.text).toBe(503);
    expect(blocked.headers.get("retry-after")).toBe(
      String(RETRY_AFTER_SECONDS),
    );
    const [revisionsAfter] = await sql<{ n: number }[]>`
      select count(*)::int as n from record_revisions`;
    expect(revisionsAfter?.n).toBe(revisionsBefore?.n);

    // Reviewers work the queue while the agents keep hammering it.
    const queue = await human(
      reviewQueue,
      {},
      fay,
      undefined,
      `?projectId=${busy}&limit=100`,
    );
    expect(queue.status, queue.text).toBe(200);
    const listed: Json[] = queue.body.reviews ?? queue.body.items ?? [];
    expect(listed).toHaveLength(waiting);
    const claimDelayMs: number[] = [];
    const decideAs = (reviewId: string, action: string, subject: Ref) =>
      human(decide, { reviewId }, fay, {
        subjectRevisionId: subject.revisionId,
        action,
      });
    const [noise, worked] = await Promise.all([
      Promise.all(
        agents.flatMap((agent) =>
          Array.from({ length: SUBMISSIONS_PER_AGENT }, () => agentAsk(agent)),
        ),
      ),
      Promise.all(
        [...humanSubjects].map(async ([reviewId, subject]) => {
          const started = performance.now();
          const seen = await human(reviewDetail, { reviewId }, fay);
          const begun = await decideAs(reviewId, "begin", subject);
          claimDelayMs.push(performance.now() - started);
          const done = await decideAs(reviewId, "accept", subject);
          return [seen.status, begun.status, done.status, done.body?.state];
        }),
      ),
    ]);
    // Every reviewer action went through, whatever the agents were doing.
    expect(worked).toEqual(
      Array(HUMAN_REQUESTS).fill([200, 200, 200, "approved"]),
    );
    // Agents got an answer every time: in, or told when to come back.
    for (const reply of noise) {
      expect([201, 503]).toContain(reply.status);
    }

    // Backpressure lets go once the queue has room again.
    const pending = await sql<{ id: string; revisionId: string }[]>`
      select id, subject_revision_id as "revisionId" from reviews
      where project_id = ${busy} and state in ('requested', 'in-progress')
      limit ${Math.max(0, (await unresolved()) - BACKLOG_CAP) + 3}`;
    for (const { id, revisionId } of pending) {
      const subject = { originId: "", recordId: "", revisionId };
      expect((await decideAs(id, "begin", subject)).status).toBe(200);
      expect((await decideAs(id, "reject", subject)).status).toBe(200);
    }
    expect(await unresolved()).toBeLessThan(BACKLOG_CAP);
    const retried = await agentAsk(worker);
    expect(retried.status, retried.text).toBe(201);

    const agentMs = [...flood, ...noise].map(({ ms }) => ms);
    const throttledMs = [...flood, ...noise]
      .filter(({ status }) => status === 503)
      .map(({ ms }) => ms);
    metrics.reviewQueue = {
      backlogCap: BACKLOG_CAP,
      retryAfterSeconds: RETRY_AFTER_SECONDS,
      agentSubmissionsPerHumanRequest: agentAttempts / HUMAN_REQUESTS,
      agentAttempts: flood.length + noise.length,
      agentAccepted: [...flood, ...noise].filter(({ status }) => status === 201)
        .length,
      agentThrottled: throttledMs.length,
      agentRequestP95Ms: p95(agentMs),
      throttledP95Ms: p95(throttledMs),
      humanRequests: HUMAN_REQUESTS,
      humanRequestsRefused: 0,
      humanActions: humanMs.length,
      humanReviewP95Ms: p95(humanMs),
      humanReviewMaxMs: max(humanMs),
      reviewClaimDelayP95Ms: p95(claimDelayMs),
    };
    expect(p95(humanMs)).toBeLessThan(LIMITS.humanReviewP95Ms);
    expect(p95(claimDelayMs)).toBeLessThan(LIMITS.queueClaimDelayP95Ms);
    expect(p95(throttledMs)).toBeLessThan(LIMITS.throttledP95Ms);
  }, 180_000);

  test("a simultaneous burst from below the cap never passes it", async () => {
    const { people } = w;
    const [alice] = people;
    if (!alice) throw new Error("no people");
    const cap = 5;
    const burst = await newProject(alice, "Review burst");
    await setProjectAutomationControls(sql, {
      actorId: alice.actorId,
      projectId: burst,
      maxUnresolvedReviews: cap,
      retryAfterSeconds: RETRY_AFTER_SECONDS,
    });
    const agents: Agent[] = [];
    for (let index = 0; index < NOISY_AGENTS; index += 1) {
      agents.push(await newAgent(alice, burst));
    }
    const attempts = NOISY_AGENTS * 5;
    const subjects: Ref[] = [];
    for (let index = 0; index < attempts; index += 1) {
      subjects.push(await newRecord(alice, burst, `Burst subject ${index}`));
    }
    // The queue is empty, and twenty-five submissions arrive in the same instant.
    const replies = await Promise.all(
      subjects.map((subjectRef, index) =>
        send(
          v1RequestReview,
          { id: burst },
          agents[index % NOISY_AGENTS] ?? ANONYMOUS,
          { subjectRef },
        ),
      ),
    );
    const accepted = replies.filter(({ status }) => status === 201).length;
    const [row] = await sql<{ n: number }[]>`
      select count(*)::int as n from reviews
      where project_id = ${burst} and state in ('requested', 'in-progress')`;
    metrics.reviewBurst = {
      backlogCap: cap,
      simultaneousAgentSubmissions: attempts,
      accepted,
      unresolvedAfterBurst: row?.n ?? 0,
      acceptedOverCap: Math.max(0, accepted - cap),
    };
    for (const reply of replies) {
      expect([201, 503]).toContain(reply.status);
    }
    expect(accepted).toBeGreaterThan(0);
    expect(row?.n).toBeLessThanOrEqual(cap);
    expect(accepted).toBeLessThanOrEqual(cap);
  }, 60_000);
});

describe("19.07 recovery and growth stay inside their limits", () => {
  test("a job whose worker died is picked up again once its lease ends", async () => {
    const kind = "load.recovery";
    const jobs = 20;
    const leaseSeconds = 1;
    for (let index = 0; index < jobs; index += 1) {
      await enqueueJob(sql, { kind, payload: { index } });
    }
    // Twenty workers each take a job, then die without finishing it.
    const first = await Promise.all(
      Array.from({ length: jobs }, () =>
        claimJob(sql, { kinds: [kind], leaseSeconds }),
      ),
    );
    const firstIds = first.map((job) => job?.id ?? "");
    expect(new Set(firstIds).size).toBe(jobs);
    expect(firstIds).not.toContain("");
    // While the leases hold, nobody else is handed the same job.
    expect(await claimJob(sql, { kinds: [kind], leaseSeconds })).toBeNull();
    const diedAt = performance.now();

    const recovered = new Set<string>();
    let doubleClaims = 0;
    while (recovered.size < jobs) {
      if (performance.now() - diedAt > LIMITS.workerRecoveryMs * 2) break;
      const batch = await Promise.all(
        Array.from({ length: jobs }, () =>
          claimJob(sql, { kinds: [kind], leaseSeconds: 60 }),
        ),
      );
      for (const job of batch) {
        if (!job) continue;
        if (recovered.has(job.id)) doubleClaims += 1;
        recovered.add(job.id);
        expect(job.attemptCount).toBe(2);
        await completeJobWithEffect(sql, job, async () => {});
      }
      if (recovered.size < jobs) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    const recoveryMs = performance.now() - diedAt;
    expect(recovered.size).toBe(jobs);
    expect(doubleClaims).toBe(0);
    // The dead workers' claims no longer count for anything.
    const [dead] = first;
    if (!dead) throw new Error("no job");
    await expect(
      completeJobWithEffect(sql, dead, async () => {}),
    ).rejects.toThrow();
    const [left] = await sql<{ n: number }[]>`
      select count(*)::int as n from jobs
      where kind = ${kind} and state <> 'done'`;
    expect(left?.n).toBe(0);

    metrics.worker = {
      jobs,
      leaseSeconds,
      jobsRecovered: recovered.size,
      doubleClaims,
      workerRecoveryMs: Math.round(recoveryMs),
    };
    expect(recoveryMs).toBeGreaterThanOrEqual(leaseSeconds * 1000 - 100);
    expect(recoveryMs).toBeLessThan(LIMITS.workerRecoveryMs);
  }, 60_000);

  test("storage growth for the whole run is bounded", async () => {
    const database = await databaseBytes();
    const files = await directoryBytes(fileRoot);
    const [rows] = await sql<{ revisions: number; changes: number }[]>`
      select (select count(*)::int from record_revisions) as revisions,
        (select count(*)::int from project_changes) as changes`;
    metrics.storage = {
      databaseBytes: database,
      fileBytes: files,
      totalBytes: database + files,
      recordRevisions: rows?.revisions ?? 0,
      projectChanges: rows?.changes ?? 0,
    };
    expect(metrics.work).toBeDefined();
    expect(metrics.reviewQueue).toBeDefined();
    expect(metrics.worker).toBeDefined();
    expect(database + files).toBeLessThan(LIMITS.storageGrowthBytes);
  });
});
