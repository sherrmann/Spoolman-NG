import { expect, test } from "@playwright/test";
import { seedFilament, seedOrder } from "../helpers";

test.use({ locale: "de-DE", viewport: { width: 320, height: 700 } });

test("translated order actions fit inside the dialog before focus or scrolling", async ({ page, request }) => {
  const order = await seedOrder(request, "LocaleOrder");
  await page.goto(`/orders?highlight=${order.orderId}`);
  const dialog = page.getByRole("dialog", { name: `Bestellung ${order.orderNumber}` });
  await expect(dialog).toBeVisible();
  const frame = (await dialog.boundingBox())!;
  for (const name of ["Löschen", "Abbrechen", "Speichern"]) {
    const button = dialog.getByRole("button", { name, exact: true });
    const bounds = (await button.boundingBox())!;
    expect(bounds.x, name).toBeGreaterThanOrEqual(frame.x);
    expect(bounds.x + bounds.width, name).toBeLessThanOrEqual(frame.x + frame.width);
  }
  await dialog.getByRole("button", { name: "Abbrechen" }).click();
  await expect(dialog).toBeHidden();
});

test("the narrow filament inspector keeps the native color controls in its vertical scroller", async ({ page, request }) => {
  const filament = await seedFilament(request, "LocaleColor");
  await page.goto(`/?sel=filament:${filament.id}`);
  const sheet = page.locator(".pane.open .sheet-body");
  await expect(sheet.locator('input[type="color"]')).toBeVisible();
  await expect(sheet.locator("input.hex")).toHaveValue(/\S/);
  const overflow = await sheet.evaluate((el) => el.scrollWidth - el.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);
});
