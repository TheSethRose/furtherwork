import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "@playwright/test";
import { cleanupDockerContainer, startDockerPostgres } from "./test-db";

/**
 * Package 06 (06.08) end-to-end browser verification:
 * empty install -> first question (zero tasks, XSS probe, restricted citation)
 * -> linked assumption, failed attempt with uploaded file, evidence, competing interpretation
 * -> stale-edit conflict comparison + retry -> full server restart -> exact revision permalink
 * & authorized attachment download, with zero AI keys configured.
 */
async function waitHealthy(baseUrl: string): Promise<void> {
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/api/health`);
      if (r.ok) return;
    } catch {
      // retry until server accepts connections
    }
    await Bun.sleep(200);
  }
  throw new Error("web server did not become healthy");
}

function startWebServer(port: number, env: Record<string, string | undefined>) {
  return Bun.spawn(
    ["bunx", "next", "start", "-H", "127.0.0.1", "-p", String(port)],
    {
      cwd: resolve("apps/web"),
      env,
      stdout: "ignore",
      stderr: "pipe",
    },
  );
}

async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "fw-pkg06-e2e-"));
  const sampleFile = join(root, "experiment-log.txt");
  const sampleBytes = "trial=1\nresult=failed\ndelta=0.42\n";
  await writeFile(sampleFile, sampleBytes, "utf8");

  const db = await startDockerPostgres();
  const port = 3194;
  const baseUrl = `http://127.0.0.1:${port}`;
  let server: ReturnType<typeof startWebServer> | undefined;

  // Strip any AI provider keys so we prove the full flow needs no AI key.
  const env: Record<string, string | undefined> = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    NODE_ENV: "production",
    DATABASE_URL: db.admin.toString(),
    PUBLIC_URL: baseUrl,
    ALLOWED_ORIGINS: baseUrl,
    FILE_ROOT: root,
    SESSION_SECRET: "a".repeat(32) + "b".repeat(32),
    MIGRATIONS_DIR: resolve("packages/db/migrations"),
  };

  try {
    const mig = Bun.spawn(["bun", "scripts/migrate.ts"], {
      env,
      stdout: "inherit",
      stderr: "inherit",
    });
    if ((await mig.exited) !== 0) throw new Error("migrate failed");

    const boot = Bun.spawn(["bun", "scripts/bootstrap-admin.ts"], {
      env: {
        ...env,
        ADMIN_USERNAME: "researcher",
        ADMIN_DISPLAY_NAME: "Lead Researcher",
        ADMIN_PASSWORD: "correct horse battery",
      },
      stdout: "pipe",
      stderr: "inherit",
    });
    if ((await boot.exited) !== 0) throw new Error("bootstrap failed");

    server = startWebServer(port, env);
    await waitHealthy(baseUrl);

    const browser = await chromium.launch();
    const context = await browser.newContext();
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (e) => pageErrors.push(e.message));

    // 1. Sign in via /account
    await page.goto(`${baseUrl}/account`, { waitUntil: "networkidle" });
    await page
      .getByLabel(/username/i)
      .first()
      .fill("researcher");
    await page
      .getByLabel(/password/i)
      .first()
      .fill("correct horse battery");
    await page.getByRole("button", { name: /sign in/i }).click();
    await page.getByText("Lead Researcher").waitFor({ timeout: 5_000 });

    // 2. Create a public project
    await page.goto(`${baseUrl}/projects`, { waitUntil: "networkidle" });
    await page.getByLabel(/title/i).fill("Cell Aging Pilot");
    await page.getByLabel(/visibility/i).click();
    await page.getByRole("option", { name: /^public$/i }).click();
    await page
      .getByLabel(/how people can take part/i)
      .fill("Open scientific logs");
    await page.getByLabel(/allowed tools/i).fill("python, r");
    await page
      .getByLabel(/what counts as evidence/i)
      .fill("Reproducible protocol");
    await page.getByRole("button", { name: /create project/i }).click();
    await page.getByRole("link", { name: "Cell Aging Pilot" }).click();
    await page
      .getByRole("heading", { name: "Cell Aging Pilot" })
      .waitFor({ timeout: 5_000 });

    // 3. Start from one question with zero tasks, XSS probe + restricted citation
    await page.getByRole("button", { name: /new question/i }).click();
    await page.getByLabel(/^title$/i).fill("Does protocol X reduce markers?");
    await page
      .getByLabel(/^body$/i)
      .fill(
        "Initial baseline <script>window.__xss=1</script> with **emphasis**.",
      );
    await page.getByLabel(/visibility/i).click();
    await page.getByRole("option", { name: /^public$/i }).click();
    await page
      .getByLabel(/citation/i)
      .first()
      .fill("Clinical Archive Box 4, Table 2 (restricted)");
    await page
      .getByLabel(/^url/i)
      .first()
      .fill("https://restricted.example/box-4");
    await page
      .getByLabel(/restricted source/i)
      .first()
      .check();
    await page.getByRole("button", { name: /create record/i }).click();
    await page
      .getByRole("heading", { name: "Does protocol X reduce markers?" })
      .waitFor({ timeout: 8_000 });

    const questionUrl = page.url();
    const v1Href = await page
      .getByRole("link", { name: /link to this version/i })
      .getAttribute("href");
    if (!v1Href) throw new Error("missing v1 permalink");

    // Verify safe text rendering (no XSS, literal script text, restricted badge)
    const xssFlag = await page.evaluate(
      () => (globalThis as unknown as { __xss?: number }).__xss ?? 0,
    );
    if (xssFlag !== 0) throw new Error("XSS script executed!");
    await page
      .getByText("<script>window.__xss=1</script>")
      .waitFor({ timeout: 5_000 });
    await page.getByText(/restricted, not copied/i).waitFor({ timeout: 5_000 });

    // 4. Add linked assumption, failed attempt with attachment, evidence, competing interpretation
    async function addLinked(opts: {
      option: RegExp;
      title: string;
      body: string;
      outcome?: RegExp;
      attachFile?: string;
      uncertainty?: string;
    }) {
      await page
        .getByRole("button", { name: /^(add work|add linked record)$/i })
        .click();
      await page.getByLabel(/link type/i).click();
      await page.getByRole("option", { name: opts.option }).click();
      if (opts.outcome) {
        await page.getByLabel(/^outcome$/i).click();
        await page.getByRole("option", { name: opts.outcome }).click();
      }
      await page.getByLabel(/^title$/i).fill(opts.title);
      await page.getByLabel(/^body$/i).fill(opts.body);
      await page.getByLabel(/visibility/i).click();
      await page.getByRole("option", { name: /^public$/i }).click();
      if (opts.uncertainty) {
        await page
          .getByLabel(/what is still uncertain/i)
          .fill(opts.uncertainty);
      }
      if (opts.attachFile) {
        await page.locator('input[type="file"]').setInputFiles(opts.attachFile);
        await page.getByText("experiment-log.txt").waitFor({ timeout: 5_000 });
      }
      await page.getByRole("button", { name: /create record/i }).click();
      await page
        .getByRole("heading", { name: opts.title })
        .waitFor({ timeout: 8_000 });
      await page.goto(questionUrl, { waitUntil: "networkidle" });
    }

    await addLinked({
      option: /^assumption/i,
      title: "Linear decay assumption",
      body: "Assumes uniform baseline across cohorts.",
    });
    await addLinked({
      option: /^attempt/i,
      outcome: /^failed$/i,
      title: "First assay run (failed)",
      body: "Observed reagent drift after 4 hours.",
      attachFile: sampleFile,
    });
    await addLinked({
      option: /^evidence/i,
      title: "Control sample baseline",
      body: "Calibration matched reference curve within 2%.",
    });
    await addLinked({
      option: /^other explanation/i,
      title: "Buffer pH confounding hypothesis",
      body: "Signal change may come from buffer pH rather than protocol X.",
      uncertainty: "Needs buffered control replicate.",
    });

    // Grab the failed attempt page's attachment download link
    await page
      .getByRole("link", { name: "First assay run (failed)" })
      .first()
      .click();
    await page
      .getByRole("heading", { name: "First assay run (failed)" })
      .waitFor({ timeout: 5_000 });
    const downloadHref = await page
      .getByRole("link", { name: /experiment-log\.txt/i })
      .getAttribute("href");
    if (!downloadHref) throw new Error("missing attachment download link");

    // 5. Stale-edit conflict preservation & comparison retry
    await page.goto(questionUrl, { waitUntil: "networkidle" });
    const page2 = await context.newPage();
    page2.on("pageerror", (e) => pageErrors.push(e.message));
    await page2.goto(questionUrl, { waitUntil: "networkidle" });

    // Open revise editor in BOTH pages against v1
    await page.getByRole("button", { name: /^edit$/i }).click();
    await page2.getByRole("button", { name: /^edit$/i }).click();

    // Save v2 from page 1
    await page
      .getByLabel(/^body$/i)
      .fill("Version two baseline after calibration.");
    await page.getByRole("button", { name: /save version/i }).click();
    await page
      .getByText("Version two baseline after calibration.")
      .waitFor({ timeout: 5_000 });

    // Attempt stale save from page 2 -> must preserve draft & show comparison
    const preservedDraft = "Version three merged draft from tab two.";
    await page2.getByLabel(/^body$/i).fill(preservedDraft);
    await page2.getByRole("button", { name: /save version/i }).click();
    await page2
      .getByRole("button", { name: /save my draft as the newest version/i })
      .waitFor({ timeout: 5_000 });
    const draftValue = await page2.getByLabel(/^body$/i).inputValue();
    if (draftValue !== preservedDraft) {
      throw new Error(`draft not preserved: ${draftValue}`);
    }
    await page2
      .getByRole("button", { name: /save my draft as the newest version/i })
      .click();
    await page2.getByText(preservedDraft).waitFor({ timeout: 5_000 });

    await browser.close();

    // 6. Full server restart (DB + FILE_ROOT persist)
    server.kill("SIGTERM");
    await server.exited;
    server = startWebServer(port, env);
    await waitHealthy(baseUrl);

    // 7. Fresh anonymous browser lookup after restart (exact v1 permalink, v3 latest, attachment download)
    const browser2 = await chromium.launch();
    const pageAfter = await browser2.newPage();
    pageAfter.on("pageerror", (e) => pageErrors.push(e.message));

    await pageAfter.goto(`${baseUrl}${v1Href}`, { waitUntil: "networkidle" });
    await pageAfter.getByText(/older version/i).waitFor({ timeout: 5_000 });
    await pageAfter
      .getByText("<script>window.__xss=1</script>")
      .waitFor({ timeout: 5_000 });

    await pageAfter.goto(questionUrl, { waitUntil: "networkidle" });
    await pageAfter.getByText(preservedDraft).waitFor({ timeout: 5_000 });
    await pageAfter
      .getByText("Linear decay assumption")
      .first()
      .waitFor({ timeout: 5_000 });
    await pageAfter
      .getByText("First assay run (failed)")
      .first()
      .waitFor({ timeout: 5_000 });
    await pageAfter
      .getByText("Control sample baseline")
      .first()
      .waitFor({ timeout: 5_000 });
    await pageAfter
      .getByText("Buffer pH confounding hypothesis")
      .first()
      .waitFor({ timeout: 5_000 });

    // Verify safe attachment download survived restart
    const dlRes = await fetch(`${baseUrl}${downloadHref}`);
    if (dlRes.status !== 200)
      throw new Error(`download status ${dlRes.status}`);
    const dlText = await dlRes.text();
    if (dlText !== sampleBytes) throw new Error("downloaded bytes mismatch");
    if (dlRes.headers.get("x-content-type-options") !== "nosniff") {
      throw new Error("missing nosniff header");
    }
    if (!dlRes.headers.get("content-disposition")?.includes("attachment")) {
      throw new Error("missing attachment disposition");
    }

    await browser2.close();
    if (pageErrors.length > 0) {
      throw new Error(`page errors: ${pageErrors.join("; ")}`);
    }
    console.log(
      "PASS: 06.08 full browser flow (empty install, question, assumption, failed attempt + file, evidence, competing interpretation, stale-edit conflict + retry, restart, v1 permalink & safe download, zero AI keys)",
    );
  } finally {
    if (server && server.exitCode === null) server.kill("SIGTERM");
    await cleanupDockerContainer(db.containerName);
    await rm(root, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
