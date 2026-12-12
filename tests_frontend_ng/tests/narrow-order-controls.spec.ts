import { expect, test } from "@playwright/test";
import { post, seedLocation, seedOrder } from "./helpers";

test("catalog navigation and order inputs fit a 320px screen", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto("/orders");
  await page
    .locator("nav.bottom-nav")
    .getByRole("button", { name: "More" })
    .click();
  const sheet = page.getByRole("dialog", { name: "More pages" });
  const label = sheet.getByText("Manufacturers", { exact: true });
  await expect(label).toBeVisible();
  expect(
    await label.evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return range.getClientRects().length;
    }),
  ).toBe(1);
  await sheet.getByRole("button", { name: "Close" }).click();
  await page.getByRole("button", { name: "New order" }).click();
  const order = page.getByRole("dialog", { name: "New order" });
  const shop = order.getByPlaceholder(/Type a shop name/);
  await expect(shop).toBeVisible();
  expect(await shop.evaluate((el) => el.clientWidth)).toBeGreaterThan(190);
  await shop.fill("An example shop");
  await expect(shop).toHaveValue("An example shop");
  expect(await order.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
    true,
  );
});

test("phone touch controls leave room to open the order and edit a location", async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 320, height: 720 });
  const location = await seedLocation(request, "Touch");
  const order = await seedOrder(request, "LongPhoneOrderNumber");
  await post(request, "/spool", {
    filament_id: order.first.id,
    location: location.name,
    used_weight: 990,
  });
  expect(
    (
      await request.patch("/api/v1/filament/" + order.first.id, {
        data: { low_stock_threshold: 50 },
      })
    ).ok(),
  ).toBeTruthy();
  await page.goto("/orders");
  const title = page.getByRole("button", {
    name: order.orderNumber,
    exact: true,
  });
  await title.click({ timeout: 5000 });
  await expect(page.getByRole("dialog")).toContainText(order.orderNumber);
  await page.keyboard.press("Escape");
  await page.goto("/locations");
  const edit = page.getByRole("button", { name: "Edit", exact: true }).first();
  await expect(edit).toBeVisible();
  const size = await edit.boundingBox();
  expect(size!.width).toBeGreaterThanOrEqual(44);
  expect(size!.height).toBeGreaterThanOrEqual(44);
  await page.goto("/lowstock");
  const ordered = page
    .locator('a[href$="highlight=' + order.orderId + '"]')
    .first();
  await expect(ordered).toBeVisible();
  expect((await ordered.boundingBox())!.height).toBeGreaterThanOrEqual(32);
  await ordered.click();
  await expect(page.getByRole("dialog")).toContainText(order.orderNumber);
});
