import { expect, type Page, test } from "@playwright/test";

/** Public routes, with what a signed-out visitor sees on an empty install. */
const ROUTES = [
  { path: "/", nav: "Questions", empty: "No questions to show." },
  { path: "/projects", nav: "Projects", empty: "No projects visible." },
  { path: "/work", nav: "Work", empty: "No tasks match these filters." },
  {
    path: "/reviews",
    nav: "Reviews",
    empty: "No reviews match these filters.",
  },
  {
    path: "/search",
    nav: "Search",
    empty: "Search shows only work you can see.",
  },
  { path: "/agents", nav: "Agents", empty: "Sign in to manage agents" },
  {
    path: "/transfer",
    nav: "Import and export",
    empty: "Sign in to export or import",
  },
  { path: "/inbox", nav: "Inbox", empty: "Sign in to see your inbox" },
  { path: "/account", nav: "Account", empty: "Sign in" },
] as const;

/** Sidebar order: Research, Workflow, Admin, then Account. */
const NAV_ORDER = [
  "Questions",
  "Projects",
  "Search",
  "Work",
  "Reviews",
  "Inbox",
  "Agents",
  "Import and export",
  "Account",
] as const;

/**
 * This suite's server has no database, so these stand in for an empty one.
 * scripts/verify/full-cycle.ts checks the same pages against a real database.
 */
const EMPTY_REPLIES: Record<string, unknown> = {
  "/api/account/me": { account: null, session: null },
  "/api/projects": { projects: [] },
  "/api/work/queue": { items: [] },
  "/api/reviews/queue": { items: [] },
};

let external: string[];
let pageErrors: string[];

test.beforeEach(async ({ page }) => {
  external = [];
  pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.route("**/*", (route) => {
    const { hostname, pathname } = new URL(route.request().url());
    if (!["127.0.0.1", "localhost"].includes(hostname)) {
      external.push(hostname);
      return route.abort("internetdisconnected");
    }
    const json = EMPTY_REPLIES[pathname];
    return json ? route.fulfill({ json }) : route.fallback();
  });
});

test.afterEach(() => {
  expect(external).toEqual([]);
  expect(pageErrors).toEqual([]);
});

async function open(page: Page, { path, empty }: (typeof ROUTES)[number]) {
  await page.goto(path);
  await expect(
    page.locator("main").getByText(empty, { exact: true }).first(),
  ).toBeVisible();
}

for (const route of ROUTES) {
  test(`${route.path} shows its empty state without an error`, async ({
    page,
  }) => {
    await open(page, route);
    await expect(page.locator("main").getByRole("alert")).toHaveCount(0);
  });

  test(`${route.path} has landmarks and ordered headings`, async ({ page }) => {
    await open(page, route);
    await expect(page.locator("body > header")).toHaveCount(1);
    await expect(
      page.locator("header").getByRole("navigation", { name: "Primary" }),
    ).toHaveCount(1);
    await expect(page.getByRole("main")).toHaveCount(1);
    const levels = await page
      .getByRole("heading")
      .evaluateAll((headings) =>
        headings.map((heading) => Number(heading.nodeName.slice(1))),
      );
    expect(levels[0]).toBe(1);
    expect(levels.filter((level) => level === 1)).toHaveLength(1);
    for (const [index, level] of levels.entries())
      expect(level).toBeLessThanOrEqual((levels[index - 1] ?? 0) + 1);
  });

  test(`${route.path} fits a 375x667 display`, async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 667 });
    await open(page, route);
    const extra = await page.evaluate<number>(
      "document.documentElement.scrollWidth - document.documentElement.clientWidth",
    );
    expect(extra).toBeLessThanOrEqual(2);
  });
}

test("Tab moves through the header in order and Enter follows a link", async ({
  page,
}) => {
  await open(page, ROUTES[0]);
  const header = page.locator("body > header");
  await page.keyboard.press("Tab");
  await expect(
    page.getByRole("link", { name: "Skip to content" }),
  ).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(header.getByRole("link", { name: "Furtherwork" })).toBeFocused();
  for (const nav of NAV_ORDER) {
    await page.keyboard.press("Tab");
    const link = header.getByRole("link", { name: nav, exact: true });
    await expect(link).toBeFocused();
    await expect(link).not.toHaveCSS("outline-style", "none");
  }
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/account$/);
});
