import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Browser, BrowserContext, Locator, Page } from "@playwright/test";
import { cleanupDockerContainer, startDockerPostgres } from "../test-db";

/**
 * Package 16 browser verification (16.07 and 16.08). Run after `bun run build`:
 *   bun scripts/verify/full-cycle.ts
 * The report helpers and permissions matrix are shared with
 * `tests/fixtures/full-cycle.test.ts`, so both suites check the same rules and
 * write to the same file.
 */

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
export const REPORT_PATH = join(
  REPO_ROOT,
  "test-results/full-cycle-report.json",
);
const FIXTURE_PATH = join(REPO_ROOT, "fixtures/handoff/scenario.json");

// Permissions matrix (16.08)

export type MatrixViewer = "anonymous" | "non-member" | "member" | "owner";
export interface MatrixRow {
  viewer: MatrixViewer;
  visibility: "public" | "private";
  readStatus: 200 | 404;
}

export const PERMISSIONS_MATRIX: readonly MatrixRow[] = [
  { viewer: "anonymous", visibility: "public", readStatus: 200 },
  { viewer: "non-member", visibility: "public", readStatus: 200 },
  { viewer: "member", visibility: "public", readStatus: 200 },
  { viewer: "owner", visibility: "public", readStatus: 200 },
  { viewer: "anonymous", visibility: "private", readStatus: 404 },
  { viewer: "non-member", visibility: "private", readStatus: 404 },
  { viewer: "member", visibility: "private", readStatus: 200 },
  { viewer: "owner", visibility: "private", readStatus: 200 },
];

// Report (16.09)

export const REQUIREMENTS = {
  "16.01": "Two isolated installations, owners, reviewers, and MCP clients",
  "16.02": "Question to accepted conclusion, without and with an agent",
  "16.03": "Agent contributes with zero assigned tasks",
  "16.04": "Second client transfers a method and records a rejected analogy",
  "16.05": "Third person reproduces, objects, and corrects from an export",
  "16.06":
    "Receiving installation flags and re-reviews while the source is off",
  "16.07":
    "Keyboard, labels, small display, interruption, empty states, errors",
  "16.08": "Shared permissions matrix and human-only flow without the network",
  "16.09": "Local report with revision, fixture version, and failures",
} as const;
export type RequirementId = keyof typeof REQUIREMENTS;
export type ReportSource = "integration" | "browser";
type Status = "pass" | "fail" | "not_run";

const REQUIRED_SOURCES: Record<RequirementId, readonly ReportSource[]> = {
  "16.01": ["integration"],
  "16.02": ["integration"],
  "16.03": ["integration"],
  "16.04": ["integration"],
  "16.05": ["integration"],
  "16.06": ["integration"],
  "16.07": ["browser"],
  "16.08": ["integration", "browser"],
  "16.09": ["integration"],
};

interface Check {
  name: string;
  status: "pass" | "fail";
  error?: string;
}
interface Evidence {
  source: ReportSource;
  gitRevision: string;
  fixtureVersion: number;
  recordedAt: string;
  status: Status;
  checks: Check[];
}
export interface FullCycleReport {
  reportKind: "scripted_integration_verification";
  disclaimer: string;
  gitRevision: string;
  workingTreeDirty: boolean;
  fixtureVersion: number;
  timestamp: string;
  overall: Status;
  requirements: Record<
    RequirementId,
    { title: string; status: Status; evidence: Evidence[] }
  >;
}

const DISCLAIMER =
  "Scripted software verification only. The people, agents, reviews, and conclusions are test fixtures. A pass shows that the software behaved as specified. It is not a research outcome, a scientific finding, or evidence that any recorded claim is true.";

function git(...args: string[]): string | null {
  try {
    return execFileSync("git", args, {
      cwd: REPO_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

/** One failure fails the whole; a missing part is never counted as a pass. */
function combine(statuses: Status[]): Status {
  if (statuses.includes("fail")) return "fail";
  return statuses.every((status) => status === "pass") ? "pass" : "not_run";
}

const firstLines = (error: unknown) =>
  (error instanceof Error ? error.message : String(error))
    .split("\n")
    .slice(0, 12)
    .join("\n");

/** Collects checks from one suite and merges them into the shared report. */
export class CycleReporter {
  private readonly checks = new Map<RequirementId, Check[]>();

  constructor(
    private readonly source: ReportSource,
    ids: readonly RequirementId[],
    private readonly path = REPORT_PATH,
  ) {
    for (const id of ids) this.checks.set(id, []);
  }

  /** Records the outcome, then rethrows a failure. */
  async check<Result>(
    id: RequirementId,
    name: string,
    work: () => Promise<Result> | Result,
  ): Promise<Result> {
    const recorded = this.checks.get(id);
    if (!recorded) throw new Error(`${id} is not covered by ${this.source}`);
    try {
      const result = await work();
      recorded.push({ name, status: "pass" });
      return result;
    } catch (error) {
      recorded.push({ name, status: "fail", error: firstLines(error) });
      throw error;
    }
  }

  get failures(): string[] {
    return [...this.checks].flatMap(([id, checks]) =>
      checks
        .filter(({ status }) => status === "fail")
        .map(({ name, error }) => `${id} ${name}: ${error}`),
    );
  }

  /** Replaces this suite's evidence and keeps the other suite's. */
  async write(): Promise<FullCycleReport> {
    const previous = await readFile(this.path, "utf8")
      .then((text) => JSON.parse(text) as FullCycleReport)
      .catch(() => null);
    const { formatVersion: fixtureVersion } = JSON.parse(
      await readFile(FIXTURE_PATH, "utf8"),
    ) as { formatVersion: number };
    const gitRevision =
      git("rev-parse", "--verify", "--quiet", "HEAD") || "uncommitted";
    const timestamp = new Date().toISOString();
    const entry = (id: RequirementId) => {
      const own = this.checks.get(id);
      // Evidence from another revision or fixture says nothing about this one.
      const evidence = (previous?.requirements?.[id]?.evidence ?? []).filter(
        (item) =>
          item.source !== this.source &&
          item.gitRevision === gitRevision &&
          item.fixtureVersion === fixtureVersion,
      );
      if (own)
        evidence.push({
          source: this.source,
          gitRevision,
          fixtureVersion,
          recordedAt: timestamp,
          status:
            own.length === 0
              ? "not_run"
              : combine(own.map(({ status }) => status)),
          checks: own,
        });
      const status = combine(
        REQUIRED_SOURCES[id].map(
          (source) =>
            evidence.find((item) => item.source === source)?.status ??
            "not_run",
        ),
      );
      return { title: REQUIREMENTS[id], status, evidence };
    };
    const requirements = Object.fromEntries(
      (Object.keys(REQUIREMENTS) as RequirementId[]).map((id) => [
        id,
        entry(id),
      ]),
    ) as FullCycleReport["requirements"];
    const report: FullCycleReport = {
      reportKind: "scripted_integration_verification",
      disclaimer: DISCLAIMER,
      gitRevision,
      workingTreeDirty: git("status", "--porcelain") !== "",
      fixtureVersion,
      timestamp,
      overall: combine(Object.values(requirements).map((r) => r.status)),
      requirements,
    };
    await mkdir(dirname(this.path), { recursive: true });
    const partial = `${this.path}.${process.pid}.tmp`;
    await writeFile(partial, `${JSON.stringify(report, null, 2)}\n`);
    await rename(partial, this.path);
    return report;
  }
}

// Browser run

const PORT = 3196;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const PASSWORD = "correct horse battery";
const ROUTES = [
  "/",
  "/account",
  "/projects",
  "/work",
  "/reviews",
  "/search",
  "/agents",
  "/transfer",
  "/inbox",
] as const;
const EMPTY_STATES: Partial<Record<(typeof ROUTES)[number], string>> = {
  "/": "No questions to show.",
  "/projects": "No projects visible.",
  "/work": "No tasks match these filters.",
  "/reviews": "No reviews match these filters.",
  "/search": "Search shows only work you can see.",
  "/agents": "Sign in to manage agents",
  "/transfer": "Sign in to export or import",
  "/inbox": "Sign in to see your inbox",
};
const PHONE = { width: 375, height: 667 };
const WAIT = { timeout: 8_000 };
const isLoopback = (url: string) =>
  ["127.0.0.1", "localhost"].includes(new URL(url).hostname);

/** Loaded into the server, so its own outbound sockets are refused too. */
const SERVER_NETWORK_GUARD = `
const { appendFileSync } = require("node:fs");
const { Socket } = require("node:net");
const log = process.env.NETWORK_GUARD_LOG;
appendFileSync(log, "loaded\\n");
const connect = Socket.prototype.connect;
Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = typeof first === "object" && first !== null
    ? first.path ? null : first.host
    : typeof args[1] === "string" ? args[1] : null;
  if (host && !["127.0.0.1", "localhost", "::1"].includes(host)) {
    appendFileSync(log, "blocked " + host + "\\n");
    throw new Error("External network access is disabled");
  }
  return connect.apply(this, args);
};
`;

function ensure(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function waitHealthy(): Promise<void> {
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    const response = await fetch(`${BASE_URL}/api/health`).catch(() => null);
    if (response?.ok) return;
    await Bun.sleep(200);
  }
  throw new Error("web server did not become healthy");
}

async function open(page: Page, path: string): Promise<void> {
  await page.goto(`${BASE_URL}${path}`, { waitUntil: "networkidle" });
  await page
    .locator("main")
    .getByText("Loading…")
    .first()
    .waitFor({ state: "hidden", ...WAIT });
}

/** Presses Tab until the target has focus, as a keyboard user would. */
async function tabTo(page: Page, target: Locator): Promise<void> {
  const focused = target.and(page.locator(":focus"));
  for (let presses = 0; presses < 80; presses++) {
    if ((await focused.count()) > 0) return;
    await page.keyboard.press("Tab");
  }
  throw new Error(`Tab never reached ${target}`);
}

async function choose(
  page: Page,
  within: Locator,
  label: string,
  item: RegExp,
) {
  await within.getByRole("combobox", { name: label, exact: true }).click();
  await page.getByRole("option", { name: item }).first().click();
}

/** Controls that a screen reader would announce without a name. */
async function unnamedControls(page: Page): Promise<string[]> {
  const tree = await page.locator("body").ariaSnapshot();
  return tree
    .split("\n")
    .filter((line) =>
      /^\s*- (button|checkbox|combobox|link|radio|searchbox|spinbutton|switch|tab|textbox)\b(?! ")/.test(
        line,
      ),
    )
    .map((line) => line.trim());
}

async function overflow(page: Page): Promise<number> {
  return page.evaluate<number>(
    "document.documentElement.scrollWidth - document.documentElement.clientWidth",
  );
}

interface Session {
  context: BrowserContext;
  page: Page;
}

async function main(): Promise<void> {
  ensure(
    existsSync(join(REPO_ROOT, "apps/web/.next/BUILD_ID")),
    "No web build found. Run `bun run build` first.",
  );
  const reporter = new CycleReporter("browser", ["16.07", "16.08"]);
  // Clears this suite's older evidence, so a crash cannot leave a stale pass.
  await reporter.write();

  const root = await mkdtemp(join(tmpdir(), "fw-pkg16-"));
  const guardLog = join(root, "network.log");
  const guard = join(root, "network-guard.cjs");
  const files = join(root, "files");
  await mkdir(files);
  await writeFile(guard, SERVER_NETWORK_GUARD);
  const db = await startDockerPostgres();
  // Explicit, so no AI key or other setting leaks in from the caller.
  const env: Record<string, string | undefined> = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    NODE_ENV: "production",
    NEXT_TELEMETRY_DISABLED: "1",
    DATABASE_URL: db.admin.toString(),
    PUBLIC_URL: BASE_URL,
    ALLOWED_ORIGINS: BASE_URL,
    FILE_ROOT: files,
    SESSION_SECRET: "a".repeat(32) + "b".repeat(32),
    MIGRATIONS_DIR: join(REPO_ROOT, "packages/db/migrations"),
  };
  const runScript = async (script: string, extra: typeof env = {}) => {
    const child = Bun.spawn(["bun", join(REPO_ROOT, script)], {
      cwd: REPO_ROOT,
      env: { ...env, ...extra },
      stdout: "ignore",
      stderr: "inherit",
    });
    ensure((await child.exited) === 0, `${script} failed`);
  };

  let server: ReturnType<typeof Bun.spawn> | undefined;
  let browser: Browser | undefined;
  const blocked: string[] = [];
  const pageErrors: string[] = [];

  async function newSession(): Promise<Session> {
    ensure(browser, "browser is not running");
    const context = await browser.newContext();
    context.setDefaultTimeout(WAIT.timeout);
    const page = await context.newPage();
    await page.route("**/*", async (route) => {
      const url = route.request().url();
      if (isLoopback(url)) return route.fallback();
      blocked.push(url);
      return route.abort("internetdisconnected");
    });
    page.on("pageerror", (error) => pageErrors.push(error.message));
    return { context, page };
  }

  async function post(
    session: Session,
    path: string,
    data: unknown,
    // biome-ignore lint/suspicious/noExplicitAny: setup replies are not under test.
  ): Promise<any> {
    const response = await session.context.request.post(`${BASE_URL}${path}`, {
      data,
      headers: { origin: BASE_URL },
    });
    ensure(response.ok(), `POST ${path} answered ${response.status()}`);
    return response.json();
  }

  /** Independent checks all run, so one defect does not hide the next. */
  const soft = (
    id: RequirementId,
    name: string,
    work: () => Promise<unknown>,
  ) =>
    reporter.check(id, name, work).then(
      () => console.log(`PASS ${id} ${name}`),
      (error: unknown) =>
        console.error(`FAIL ${id} ${name}: ${firstLines(error)}`),
    );
  const hard = async <Result>(
    id: RequirementId,
    name: string,
    work: () => Promise<Result>,
  ) => {
    const result = await reporter.check(id, name, work);
    console.log(`PASS ${id} ${name}`);
    return result;
  };

  try {
    await runScript("scripts/migrate.ts");
    await runScript("scripts/bootstrap-admin.ts", {
      ADMIN_USERNAME: "owner",
      ADMIN_DISPLAY_NAME: "Project Owner",
      ADMIN_PASSWORD: PASSWORD,
    });
    server = Bun.spawn(
      ["bunx", "next", "start", "-H", "127.0.0.1", "-p", String(PORT)],
      {
        cwd: resolve(REPO_ROOT, "apps/web"),
        env: {
          ...env,
          NODE_OPTIONS: `--require ${guard}`,
          NETWORK_GUARD_LOG: guardLog,
        },
        stdout: "ignore",
        stderr: "inherit",
      },
    );
    await waitHealthy();
    // Loaded here so Vitest can import this file without Playwright's globals.
    const { chromium } = await import("@playwright/test");
    browser = await chromium.launch();

    const visitor = await newSession();
    for (const path of ROUTES) {
      await soft(
        "16.07",
        `${path} empty state on a fresh install`,
        async () => {
          await open(visitor.page, path);
          const text = EMPTY_STATES[path];
          await (text
            ? visitor.page.getByText(text).first()
            : visitor.page.getByRole("tab", { name: "Sign in" })
          ).waitFor(WAIT);
        },
      );
    }

    const owner = await newSession();
    await hard(
      "16.07",
      "keyboard-only sign in with Tab and Enter",
      async () => {
        const { page } = owner;
        await open(page, "/account");
        await tabTo(page, page.getByLabel("Username"));
        await page.keyboard.type("owner");
        await tabTo(page, page.getByLabel("Password"));
        await page.keyboard.type(PASSWORD);
        await page.keyboard.press("Enter");
        await page
          .getByRole("heading", { name: "Project Owner" })
          .waitFor(WAIT);
      },
    );
    await hard(
      "16.07",
      "keyboard-only navigation and project creation",
      async () => {
        const { page } = owner;
        const link = page
          .getByRole("navigation", { name: "Primary" })
          .getByRole("link", { name: "Projects" });
        await page.goto(`${BASE_URL}/`, { waitUntil: "networkidle" });
        await tabTo(page, link);
        const outline: unknown = await link.evaluate(
          "(link) => getComputedStyle(link).outlineStyle",
        );
        ensure(outline !== "none", "the focused link has no visible outline");
        await page.keyboard.press("Enter");
        await page.waitForURL("**/projects");
        const form = page.getByRole("region", { name: "New project" });
        await form.getByLabel("Title").waitFor(WAIT);
        for (const [label, value] of [
          ["Title", "Private roster"],
          ["How people can take part", "Members only."],
          ["What counts as evidence", "A worked example."],
        ] as const) {
          await tabTo(page, form.getByLabel(label));
          await page.keyboard.type(value);
        }
        await tabTo(page, form.getByRole("button", { name: "Create project" }));
        await page.keyboard.press("Enter");
        await page.getByText("Project created.").waitFor(WAIT);
        await page.getByRole("link", { name: "Private roster" }).waitFor(WAIT);
      },
    );

    await hard(
      "16.07",
      "interrupted save shows an error and then recovers",
      async () => {
        const { page } = owner;
        await open(page, "/projects");
        let dropped = 0;
        await page.route("**/api/projects", async (route) => {
          if (route.request().method() !== "POST" || dropped > 0)
            return route.fallback();
          dropped++;
          return route.abort("connectionreset");
        });
        const form = page.getByRole("region", { name: "New project" });
        await form.getByLabel("Title").fill("Public intervals");
        await choose(page, form, "Visibility", /^Public$/);
        await form.getByLabel("How people can take part").fill("Cite sources.");
        await form
          .getByLabel("What counts as evidence")
          .fill("A worked example.");
        const submit = form.getByRole("button", { name: "Create project" });
        await submit.click();
        const alert = page.locator("main").getByRole("alert");
        await alert.waitFor(WAIT);
        ensure(dropped === 1, "the request was not interrupted");
        ensure(
          (await form.getByLabel("Title").inputValue()) === "Public intervals",
          "the draft was lost after the interruption",
        );
        await submit.click();
        await page.getByText("Project created.").waitFor(WAIT);
        ensure((await alert.count()) === 0, "the error stayed after recovery");
        ensure(
          (await page
            .getByRole("link", { name: "Public intervals" })
            .count()) === 1,
          "the retry did not create exactly one project",
        );
      },
    );
    await soft(
      "16.07",
      "interrupted page load shows an error and then recovers",
      async () => {
        const { page } = owner;
        let dropped = 0;
        await page.route("**/api/account/me", async (route) => {
          if (dropped > 0) return route.fallback();
          dropped++;
          return route.abort("connectionreset");
        });
        await open(page, "/projects");
        await page.locator("main").getByRole("alert").waitFor(WAIT);
        await open(page, "/projects");
        await page
          .getByRole("link", { name: "Public intervals" })
          .waitFor(WAIT);
        ensure(
          (await page.locator("main").getByRole("alert").count()) === 0,
          "the error stayed after reloading",
        );
      },
    );

    const { projects } = (await (
      await owner.context.request.get(`${BASE_URL}/api/projects`)
    ).json()) as { projects: { id: string; title: string }[] };
    const idOf = (title: string) => {
      const found = projects.find((project) => project.title === title);
      ensure(found, `${title} was not created`);
      return found.id;
    };
    const projectIds = {
      public: idOf("Public intervals"),
      private: idOf("Private roster"),
    };

    async function register(username: string): Promise<Session> {
      const { token } = await post(owner, "/api/admin/invitations", {});
      const session = await newSession();
      const { page } = session;
      await open(page, "/account");
      await page.getByRole("tab", { name: "Register" }).click();
      await page.getByLabel("Invitation token").fill(token);
      await page.getByLabel("Username").fill(username);
      await page.getByLabel("Display name").fill(`Person ${username}`);
      await page.getByLabel("Password").fill(PASSWORD);
      await page.getByRole("button", { name: "Register" }).click();
      await page
        .getByRole("heading", { name: `Person ${username}` })
        .waitFor(WAIT);
      return session;
    }
    const reviewer = await register("reviewer");
    const outsider = await register("outsider");
    for (const projectId of Object.values(projectIds))
      await post(owner, `/api/projects/${projectId}/members`, {
        username: "reviewer",
        role: "reviewer",
      });

    const viewers: Record<MatrixViewer, Session> = {
      anonymous: visitor,
      "non-member": outsider,
      member: reviewer,
      owner,
    };
    for (const { viewer, visibility, readStatus } of PERMISSIONS_MATRIX) {
      const { page, context } = viewers[viewer];
      const id = projectIds[visibility];
      const title =
        visibility === "public" ? "Public intervals" : "Private roster";
      await soft(
        "16.08",
        `matrix: ${viewer} reading a ${visibility} project gets ${readStatus} in the API and browser`,
        async () => {
          for (const path of [
            `/api/projects/${id}`,
            `/api/v1/projects/${id}`,
          ]) {
            const response = await context.request.get(`${BASE_URL}${path}`);
            ensure(
              response.status() === readStatus,
              `${path} answered ${response.status()}`,
            );
          }
          await open(page, `/projects/${id}`);
          const heading = page.getByRole("heading", { name: title });
          if (readStatus === 200) return heading.waitFor(WAIT);
          await page.locator("main").getByRole("alert").waitFor(WAIT);
          ensure(
            !(await page.content()).includes(title),
            "the page leaked a private title",
          );
        },
      );
    }

    await hard(
      "16.08",
      "human-only question to accepted conclusion in the browser",
      async () => {
        const { page } = owner;
        const answer = "Unique occupied time is 20";
        const write = async (title: string, body: string) => {
          await page.getByLabel(/^title$/i).fill(title);
          await page.getByLabel(/^body$/i).fill(body);
          await page.getByLabel(/visibility/i).click();
          await page.getByRole("option", { name: /^public$/i }).click();
          await page.getByRole("button", { name: /create record/i }).click();
          await page.getByRole("heading", { name: title }).waitFor(WAIT);
        };
        await open(page, `/projects/${projectIds.public}`);
        await page.getByRole("button", { name: "New question" }).click();
        await write("How much time is occupied?", "Overlaps count once.");
        await page
          .getByRole("button", { name: /^(add work|add linked record)$/i })
          .click();
        await page.getByLabel(/link type/i).click();
        await page.getByRole("option", { name: /^evidence/i }).click();
        await write(answer, "Merging the intervals gives 15 + 5.");

        const pickProject = async (target: Page) => {
          await open(target, "/reviews");
          await choose(
            target,
            target.getByRole("region", { name: "Project review work" }),
            "Project",
            /Public intervals/,
          );
        };
        await pickProject(page);
        const request = page.getByRole("region", { name: "Request a review" });
        await choose(page, request, "Version under review", new RegExp(answer));
        await request.getByRole("button", { name: "Request review" }).click();
        await page.getByText("Review requested.").waitFor(WAIT);

        const other = reviewer.page;
        await open(other, "/reviews");
        await other.getByRole("link", { name: "Open review" }).first().click();
        const decide = other.getByRole("region", { name: "Decide" });
        await decide.getByRole("button", { name: "Start review" }).click();
        await other
          .getByRole("region", { name: "Decisions" })
          .getByText("1 decision", { exact: true })
          .waitFor(WAIT);
        await decide.getByRole("button", { name: "Accept" }).click();
        await other
          .getByRole("region", { name: "Review summary" })
          .getByText("Approved", { exact: true })
          .first()
          .waitFor(WAIT);

        const draft = page.getByRole("region", { name: "Record a conclusion" });
        await choose(page, draft, "Version it is about", new RegExp(answer));
        await draft.getByRole("button", { name: "Record conclusion" }).click();
        await page.getByText("Conclusion saved as a draft.").waitFor(WAIT);
        const move = async (target: Page, action: RegExp) => {
          const form = target.getByRole("region", {
            name: "Change a conclusion's status",
          });
          await choose(target, form, "Conclusion", new RegExp(answer));
          await choose(target, form, "Action", action);
          return form;
        };
        const submit = await move(page, /^Submit for review$/);
        await submit.getByRole("button", { name: "Apply" }).click();
        await page.getByText("Conclusion updated.").waitFor(WAIT);

        await pickProject(other);
        const accept = await move(other, /^Accept$/);
        await choose(other, accept, "Approved review", /Approved review/);
        await accept.getByRole("button", { name: "Apply" }).click();
        await other.getByText("Conclusion updated.").waitFor(WAIT);
        const { conclusions } = (await (
          await reviewer.context.request.get(
            `${BASE_URL}/api/projects/${projectIds.public}/conclusions`,
          )
        ).json()) as { conclusions: { state: string }[] };
        ensure(
          conclusions.length === 1 && conclusions[0]?.state === "accepted",
          `unexpected conclusions: ${JSON.stringify(conclusions.map((c) => c.state))}`,
        );
      },
    );

    for (const [who, { page }] of [
      ["signed out", visitor],
      ["signed in", owner],
    ] as const) {
      for (const path of ROUTES) {
        await page.setViewportSize({ width: 1280, height: 720 });
        await open(page, path);
        await soft(
          "16.07",
          `${path} landmarks and one main heading, ${who}`,
          async () => {
            for (const role of ["banner", "navigation", "main"] as const)
              ensure(
                (await page.getByRole(role).count()) === 1,
                `expected one ${role} landmark`,
              );
            const headings = await page
              .getByRole("heading", { level: 1 })
              .count();
            ensure(headings === 1, `expected one h1, found ${headings}`);
          },
        );
        await soft(
          "16.07",
          `${path} controls all have accessible names, ${who}`,
          async () => {
            const unnamed = await unnamedControls(page);
            ensure(unnamed.length === 0, `unnamed: ${unnamed.join(" | ")}`);
          },
        );
        await soft(
          "16.07",
          `${path} fits a 375x667 display, ${who}`,
          async () => {
            await page.setViewportSize(PHONE);
            const extra = await overflow(page);
            ensure(extra <= 2, `content is ${extra}px wider than the display`);
          },
        );
      }
    }

    await soft(
      "16.08",
      "browser and server made no external network request",
      async () => {
        const log = (await readFile(guardLog, "utf8")).split("\n");
        ensure(log.includes("loaded"), "the server network guard did not load");
        const outbound = [
          ...blocked,
          ...log.filter((line) => line.startsWith("blocked")),
        ];
        ensure(outbound.length === 0, `attempted: ${outbound.join(", ")}`);
      },
    );
    await soft("16.07", "no uncaught page error", async () =>
      ensure(pageErrors.length === 0, pageErrors.join("; ")),
    );
  } finally {
    await browser?.close().catch(() => undefined);
    if (server && server.exitCode === null) {
      server.kill("SIGTERM");
      await server.exited;
    }
    await cleanupDockerContainer(db.containerName);
    await rm(root, { recursive: true, force: true });
    await reporter.write();
  }
  const { failures } = reporter;
  if (failures.length > 0)
    throw new Error(
      `${failures.length} browser check(s) failed:\n${failures.join("\n")}`,
    );
  console.log(
    `PASS: browser checks for 16.07 and 16.08. Report: ${REPORT_PATH}`,
  );
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
