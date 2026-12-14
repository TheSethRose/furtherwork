import { type ChildProcess, execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(fileURLToPath(new URL("..", import.meta.url)));
const F = "deploy/local/compose.yaml";
const PRE = /^furtherwork-local-test-[0-9a-f]{12}$/;
const IRE = /^furtherwork-local-test-[0-9a-f]{12}:[0-9a-f]{12}$/;
const TRE = /^furtherwork-local-test-[A-Za-z0-9]+$/;
const URE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STE = new RegExp(URE.source.replace(/\$$/, "\\.part$"), "i");
type State = { project: string; image: string; copy: string };
type O = { cwd: string; timeoutMs: number; env?: Record<string, string> };
type Rec = Record<string, unknown>;
const hex = (n: number) => randomBytes(n).toString("hex");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
class Fail extends Error {}
let activeChild: ChildProcess | undefined;
function baseEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of "PATH HOME TMPDIR LANG DOCKER_HOST DOCKER_CONFIG".split(" "))
    if (process.env[k]) env[k] = process.env[k] as string;
  return env;
}
function run(l: string, c: string, a: string[], o: O) {
  return new Promise<string>((ok, bad) => {
    activeChild = execFile(
      c,
      a,
      {
        cwd: o.cwd,
        env: o.env ?? baseEnv(),
        timeout: o.timeoutMs,
        maxBuffer: 1 << 20,
      },
      (e, so) => {
        activeChild = undefined;
        if (e) bad(new Fail(`${l} failed`));
        else ok(so);
      },
    );
  });
}
const attempt = (l: string, c: string, a: string[], o: O) =>
  run(l, c, a, o).catch(() => undefined);
function jsonLine(t: string): Record<string, unknown> {
  let o: unknown = null;
  try {
    o = JSON.parse(t.trim().split("\n").at(-1) ?? "");
  } catch {
    o = null;
  }
  if (!o || typeof o !== "object" || Array.isArray(o))
    throw new Fail("container gave no result");
  return o as Record<string, unknown>;
}
function freePort(): Promise<number> {
  return new Promise((ok, bad) => {
    const s = createServer();
    s.on("error", () => bad(new Fail("could not reserve a loopback port")));
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      const p = typeof a === "object" && a ? a.port : 0;
      s.close(() => (p ? ok(p) : bad(new Fail("no loopback port"))));
    });
  });
}
async function copySource(dest: string): Promise<void> {
  const ga = ["ls-files", "--cached", "--others", "--exclude-standard", "-z"];
  const listed = await run("list files", "git", ga, {
    cwd: REPO,
    timeoutMs: 30_000,
  });
  if (!listed.trim()) throw new Fail("no source files to copy");
  const skip = new Set(["..", ".git", "node_modules"]);
  for (const rel of listed.split("\0")) {
    const p = rel.split("/");
    if (!rel || rel.startsWith("/") || p.some((x) => skip.has(x))) continue;
    if (rel !== ".env.example" && p.some((x) => x.startsWith(".env"))) continue;
    const target = resolve(dest, rel);
    if (!target.startsWith(`${dest}/`)) throw new Fail("unsafe source path");
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await copyFile(join(REPO, rel), target);
  }
}
async function patchCompose(s: State, port: number): Promise<void> {
  const path = join(s.copy, "deploy", "local", "compose.yaml");
  let text = await Bun.file(path)
    .text()
    .catch(() => "");
  const swap = (from: string, to: string) => {
    if (text.split(from).length !== 2)
      throw new Fail("unexpected compose file");
    text = text.replace(from, to);
  };
  swap("name: furtherwork-local", `name: ${s.project}`);
  swap("image: furtherwork-local:latest", `image: ${s.image}`);
  swap('"127.0.0.1:3000:3000"', `"127.0.0.1:${port}:3000"`);
  await Bun.write(path, text);
}
function ownedTmp(p: string): boolean {
  return resolve(dirname(p)) === resolve(tmpdir()) && TRE.test(basename(p));
}
const dc = (s: State) => ["compose", "-p", s.project, "-f", F];
async function cleanup(s: State): Promise<void> {
  if (PRE.test(s.project) && ownedTmp(dirname(s.copy))) {
    const down = dc(s).concat(
      "down -v --timeout 30 --remove-orphans".split(" "),
    );
    await attempt("down", "docker", down, { cwd: s.copy, timeoutMs: 180_000 });
    await rm(s.copy, { recursive: true, force: true }).catch(() => undefined);
  }
  const ia = ["image", "rm", "-f", s.image];
  if (IRE.test(s.image))
    await attempt("image rm", "docker", ia, { cwd: REPO, timeoutMs: 60_000 });
}
const docker = (s: State, l: string, a: string[], m: number) =>
  run(l, "docker", [...dc(s), ...a], { cwd: s.copy, timeoutMs: m });
async function fetchOk(url: string): Promise<boolean> {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), 5_000);
  try {
    const r = await fetch(url, { signal: c.signal, cache: "no-store" });
    if (url.endsWith("/ready"))
      return r.status === 200 && (await r.text()) === "";
    const o = (await r.json().catch(() => null)) as Rec | null;
    const keys = o ? Object.keys(o).length : -1;
    return (
      r.status === 200 &&
      !!o &&
      o.status === "ok" &&
      o.service === "web" &&
      keys === 2
    );
  } catch {
    return false;
  } finally {
    clearTimeout(t);
  }
}
async function waitReady(port: number): Promise<void> {
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 180_000;
  for (;;) {
    const up =
      (await fetchOk(`${base}/api/ready`)) &&
      (await fetchOk(`${base}/api/health`));
    if (up) return;
    if (Date.now() >= deadline) throw new Fail("service did not become ready");
    await sleep(1_000);
  }
}
const SETUP_CODE = `
import { randomUUID } from "node:crypto"; import { mkdir, writeFile, utimes } from "node:fs/promises"; import { join } from "node:path";
import postgres from "postgres"; import { enqueueJob } from "@furtherwork/db/jobs"; import { LocalAttachmentStore } from "@furtherwork/core/storage/local";
const KNOWN_B64 = __KNOWN_B64__; const JOB_ID = randomUUID(); const CLAIM_TOKEN = randomUUID();
const DEDUPE = "storage.cleanup:test-local-" + randomUUID().slice(0, 12);
const url = process.env.DATABASE_URL; const root = process.env.FILE_ROOT; if (!url || !root) throw new Error("missing container env");
const sql = postgres(url, { max: 1, onnotice: () => undefined });
try {
  const store = new LocalAttachmentStore({ rootDir: root }); const bytes = Buffer.from(KNOWN_B64, "base64");
  async function* chunks() { yield bytes; } const ref = await store.put(chunks());
  const stageName = randomUUID() + ".part"; const staging = join(root, "staging"); await mkdir(staging, { recursive: true, mode: 0o700 });
  const stagePath = join(staging, stageName); await writeFile(stagePath, "stale-stage", { flag: "wx", mode: 0o600 });
  const past = new Date(Date.now() - 48 * 3600 * 1000); await utimes(stagePath, past, past);
  const enq = await enqueueJob(sql, { id: JOB_ID, kind: "storage.cleanup", dedupeKey: DEDUPE, payload: {} });
  if (!enq.created || enq.job.id !== JOB_ID) throw new Error("job not created");
  const upd = await sql.unsafe("update jobs set state='processing', attempt_count=1, claim_token=$1, claim_expires_at=now()-interval '1 minute', available_at=now()-interval '1 minute' where id=$2 and state='pending' returning id", [CLAIM_TOKEN, JOB_ID]);
  if (upd.length !== 1) throw new Error("stale claim not applied");
  const inst = await sql.unsafe("select id::text as id from installation"); if (inst.length !== 1) throw new Error("installation missing");
  const hb = await sql.unsafe("select max(heartbeat_at) as latest from worker_heartbeats"); const raw = hb[0] ? hb[0].latest : null;
  console.log(JSON.stringify({ digest: ref.digest, byteLength: ref.byteLength, stageName, jobId: JOB_ID, installationId: String(inst[0].id), heartbeat: raw ? new Date(raw).toISOString() : null }));
} finally { await sql.end({ timeout: 5 }).catch(() => undefined); }`;
const VERIFY_CODE = `
import { createHash } from "node:crypto"; import { stat } from "node:fs/promises"; import { join } from "node:path";
import postgres from "postgres"; import { LocalAttachmentStore } from "@furtherwork/core/storage/local";
const DIGEST = __DIGEST__; const STAGE_NAME = __STAGE_NAME__; const JOB_ID = __JOB_ID__;
const EXPECTED_SHA = __EXPECTED_SHA__; const EXPECTED_LEN = __EXPECTED_LEN__; const EXPECTED_INST = __EXPECTED_INST__; const OLD_HB = __OLD_HB__;
const url = process.env.DATABASE_URL; const root = process.env.FILE_ROOT; if (!url || !root) throw new Error("missing container env");
const sql = postgres(url, { max: 1, onnotice: () => undefined });
try {
  const store = new LocalAttachmentStore({ rootDir: root }); const hash = createHash("sha256"); let byteLength = 0;
  for await (const c of await store.read(DIGEST)) { hash.update(c); byteLength += c.length; }
  let stageExists = true;
  try { await stat(join(root, "staging", STAGE_NAME)); } catch (e) { if (e && e.code === "ENOENT") stageExists = false; else throw e; }
  const jobs = await sql.unsafe("select state, attempt_count, completed_at from jobs where id=$1", [JOB_ID]); if (jobs.length !== 1) throw new Error("job missing");
  const done = await sql.unsafe("select count(*)::int as n from jobs where id=$1 and state='done'", [JOB_ID]);
  const inst = await sql.unsafe("select id::text as id from installation"); if (inst.length !== 1) throw new Error("installation missing");
  const hb = await sql.unsafe("select max(heartbeat_at) as latest, now() as db_now from worker_heartbeats"); const raw = hb[0] ? hb[0].latest : null;
  const fresh = !!raw && !!hb[0].db_now && Date.parse(new Date(hb[0].db_now).toISOString()) - Date.parse(new Date(raw).toISOString()) < 30000;
  const newer = OLD_HB === "" || (!!raw && Date.parse(new Date(raw).toISOString()) > Date.parse(OLD_HB));
  const ok = hash.digest("hex") === EXPECTED_SHA && byteLength === Number(EXPECTED_LEN) && !stageExists && String(jobs[0].state) === "done" && Number(jobs[0].attempt_count) === 2 && jobs[0].completed_at !== null && Number(done[0].n) === 1 && String(inst[0].id) === EXPECTED_INST && fresh && newer;
  console.log(JSON.stringify({ ok }));
} finally { await sql.end({ timeout: 5 }).catch(() => undefined); }`;
function fill(code: string, pairs: Record<string, string>): string {
  let out = code;
  for (const [k, v] of Object.entries(pairs))
    out = out.replaceAll(`__${k}__`, JSON.stringify(v));
  return out;
}
async function main(): Promise<number> {
  const suffix = hex(6);
  const tmp = await mkdtemp(join(tmpdir(), "furtherwork-local-test-"));
  const s: State = {
    project: `furtherwork-local-test-${suffix}`,
    image: `furtherwork-local-test-${suffix}:${hex(6)}`,
    copy: join(tmp, "repo"),
  };
  const D = (l: string, a: string[], m: number) => docker(s, l, a, m);
  try {
    if (!PRE.test(s.project) || !IRE.test(s.image) || !ownedTmp(tmp))
      throw new Fail("unsafe isolated names");
    await mkdir(s.copy, { recursive: true, mode: 0o700 });
    await copySource(s.copy);
    const port = await freePort();
    await patchCompose(s, port);
    const env = { ...baseEnv(), PUBLIC_URL: `http://127.0.0.1:${port}` };
    const seo = { cwd: s.copy, timeoutMs: 120_000, env };
    await run("setup:local", "bun", ["run", "setup:local"], seo);
    await D("build and start", ["up", "-d", "--build"], 900_000);
    await waitReady(port);
    console.log("test:local: stack ready");
    await D("stop worker", ["stop", "worker"], 60_000);
    const known = Buffer.from(`furtherwork-local-04.08-${hex(8)}`, "utf8");
    const sha = createHash("sha256").update(known).digest("hex");
    const sb = fill(SETUP_CODE, { KNOWN_B64: known.toString("base64") });
    const sa = ["run", "--rm", "--no-deps", "worker", "bun", "-e"].concat(sb);
    const so = jsonLine(await D("create fixtures", sa, 120_000));
    const digest = `${so.digest ?? ""}`;
    const stage = `${so.stageName ?? ""}`;
    const inst = `${so.installationId ?? ""}`;
    const jobId = `${so.jobId ?? ""}`;
    const oldHb = typeof so.heartbeat === "string" ? so.heartbeat : "";
    if (
      digest !== sha ||
      Number(so.byteLength) !== known.length ||
      !STE.test(stage) ||
      !URE.test(inst) ||
      !URE.test(jobId)
    )
      throw new Fail("unexpected fixture result");
    console.log("test:local: stale claim planted, worker stopped");
    await D("restart stack", ["down", "--timeout", "30"], 180_000);
    await D("start stack", ["up", "-d"], 300_000);
    await waitReady(port);
    console.log("test:local: stack restarted, awaiting recovery");
    const vp = {
      DIGEST: digest,
      STAGE_NAME: stage,
      JOB_ID: jobId,
      EXPECTED_SHA: sha,
      EXPECTED_LEN: String(known.length),
      EXPECTED_INST: inst,
      OLD_HB: oldHb,
    };
    const va = ["exec", "-T", "worker", "bun", "-e"].concat(
      fill(VERIFY_CODE, vp),
    );
    const deadline = Date.now() + 180_000;
    for (;;) {
      let ok = false;
      try {
        ok = jsonLine(await D("verify recovery", va, 30_000)).ok === true;
      } catch {
        ok = false;
      }
      if (ok) break;
      if (Date.now() >= deadline) throw new Fail("recovery check timed out");
      await sleep(1_000);
    }
    console.log("test:local: PASS persistence, recovery, cleanup");
    return 0;
  } finally {
    await cleanup(s);
  }
}
const kill = () => activeChild?.kill("SIGTERM");
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, kill);
  main()
    .then((c) => process.exit(c))
    .catch((e: unknown) => {
      console.error(
        e instanceof Fail
          ? `test:local failed: ${e.message}`
          : "test:local failed",
      );
      process.exit(1);
    });
}
