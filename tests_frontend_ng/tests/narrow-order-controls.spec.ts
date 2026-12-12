import { expect, test } from "@playwright/test";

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
