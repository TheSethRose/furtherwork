import { healthSchema } from "@furtherwork/contracts";
import { expect, test } from "@playwright/test";

test("the application shell loads without errors", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await page.goto("/");
  await expect(page).toHaveTitle("Questions · Furtherwork");
  await expect(page.getByRole("heading", { name: "Questions" })).toBeVisible();
  expect(errors).toEqual([]);
});

test("the health route satisfies the shared contract", async ({ request }) => {
  const response = await request.get("/api/health");
  expect(response.ok()).toBe(true);
  expect(healthSchema.parse(await response.json()).service).toBe("web");
});
