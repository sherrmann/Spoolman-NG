import { expect, test } from "@playwright/test";
import { seedSpool } from "./helpers";

test("usage history shows consumption, notes and corrections without a weigh-in", async ({
  page,
  request,
}) => {
  const { spoolId } = await seedSpool(request, "UsageHistory", "Shelf");
  await page.goto(`/?sel=spool:${spoolId}`);
  const summary = page.locator("summary").filter({ hasText: "Usage history" });
  await summary.click();
  await expect(page.getByText("No usage recorded yet.")).toBeVisible();
  for (const [use_weight, comment] of [
    [12.5, "Print one"],
    [-2, "Correction"],
  ]) {
    const res = await request.put(`/api/v1/spool/${spoolId}/use`, {
      data: { use_weight, comment },
    });
    expect(res.ok()).toBeTruthy();
  }
  const rows = page
    .getByRole("list", { name: "Usage history" })
    .getByRole("listitem");
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText("Correction");
  await expect(rows.first()).toContainText("-2.0 g");
  await expect(rows.last()).toContainText("+12.5 g");
  const other = await seedSpool(request, "NoHistory", "Shelf");
  await page.goto(`/?sel=spool:${other.spoolId}`);
  await summary.click();
  await expect(page.getByText("No usage recorded yet.")).toBeVisible();
  await expect(rows).toHaveCount(0);
});

test("the phone inspector pages long histories and wraps comments", async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const { spoolId } = await seedSpool(request, "ManyEvents", "Shelf");
  await page.route(`**/spool/${spoolId}/events*`, (route) =>
    route.fulfill({
      json: Array.from({ length: 21 }, (_, i) => ({
        id: 21 - i,
        spool_id: spoolId,
        time: "2026-01-01T12:00:00Z",
        event_type: "use",
        delta: 1,
        comment: i === 20 ? "Oldest" : "a".repeat(145),
      })),
    }),
  );
  await page.goto(`/?sel=spool:${spoolId}`);
  await page.locator("summary").filter({ hasText: "Usage history" }).click();
  const list = page.getByRole("list", { name: "Usage history" });
  await expect(list.getByRole("listitem")).toHaveCount(20);
  expect(
    await list.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
  ).toBeTruthy();
  await page
    .getByRole("button", { name: "Next page", exact: true })
    .last()
    .click();
  await expect(list).toContainText("Oldest");
});
