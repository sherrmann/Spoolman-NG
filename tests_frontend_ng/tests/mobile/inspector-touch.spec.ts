import { expect, test } from "@playwright/test";
import { seedSpool } from "../helpers";

test("the spool material selector remains touch-sized on landscape tablets", async ({ page, request }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  const spool = await seedSpool(request, "Tablet", "Workbench");
  await page.goto(`/?sel=spool:${spool.spoolId}`);
  const field = page.getByRole("combobox", { name: "Spool material" });
  await expect(field).toBeVisible();
  expect((await field.boundingBox())!.height).toBeGreaterThanOrEqual(36);
});
