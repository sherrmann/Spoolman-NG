import { expect, test, type Locator } from "@playwright/test";
import { openOrdersFor, post, unique } from "./helpers";

test("looks up plain store links on demand from Home, Low Stock and filament details", async ({
  context,
  page,
  request,
}) => {
  const filament = await post(request, "/filament", {
    name: unique("StoreLinks"),
    material: "PLA",
    density: 1.24,
    diameter: 1.75,
    weight: 1000,
    low_stock_threshold: 150,
  });
  await post(request, "/spool", { filament_id: filament.id, used_weight: 950 });

  const url = "https://shop.example.test/catalog/spools/00123456";
  const lookup = `/api/v1/filament/${filament.id}/purchase-options`;
  const lookups: string[] = [];
  const writes: string[] = [];
  const shopRequests: string[] = [];
  context.on("request", (req) => {
    const { pathname } = new URL(req.url());
    if (pathname.endsWith("/purchase-options")) lookups.push(`${req.method()} ${pathname}`);
    if (pathname.startsWith("/api/v1/") && !["GET", "HEAD"].includes(req.method())) {
      writes.push(`${req.method()} ${pathname}`);
    }
  });
  await context.route("https://shop.example.test/**", (route) => {
    shopRequests.push(route.request().url());
    return route.abort();
  });
  await page.route("**/api/v1/setting/purchase_regions", (route) =>
    route.fulfill({ json: { value: JSON.stringify(["CH", "EU"]), is_set: true, type: "array" } })
  );
  let response: "offer" | "empty" | "error" = "offer";
  await page.route(`**${lookup}`, (route) => {
    if (response === "error") return route.fulfill({ status: 503 });
    const json = response === "offer" ? [{ store: "Fixture Shop", url, ships_to: ["CH"] }] : [];
    return route.fulfill({ json });
  });

  const dialog = page.getByRole("dialog", { name: new RegExp(filament.name) });
  const row = page.getByRole("listitem").filter({ hasText: filament.name });
  const action = { name: "Store links", exact: true };
  const rowButton = row.getByRole("button", action);
  const empty = dialog.getByText("No matching store links were returned for this filament.");
  async function dismiss(opener: Locator) {
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(opener).toBeFocused();
  }

  await page.goto("/home");
  await expect(rowButton).toBeVisible();
  expect(lookups).toHaveLength(0);
  await rowButton.press("Enter");
  await expect(dialog.getByText("Fixture Shop")).toBeVisible();
  await expect(dialog.getByRole("link", { name: url, exact: true })).toHaveAttribute("href", url);
  await expect(dialog.getByText("Ships to CH")).toBeVisible();
  await expect(dialog.getByText("Region filter: CH, EU")).toBeVisible();
  await dismiss(rowButton);

  response = "empty";
  await page.goto("/lowstock");
  await expect(rowButton).toBeVisible();
  expect(lookups).toHaveLength(1);
  await rowButton.click();
  await expect(empty).toBeVisible();
  await expect(dialog.getByRole("link")).toHaveCount(0);
  await dismiss(rowButton);

  response = "error";
  await row.getByRole("link", { name: new RegExp(filament.name) }).click();
  await expect(page).toHaveURL((url) => url.searchParams.get("sel") === `filament:${filament.id}`);
  await expect(rowButton).toHaveCount(0);
  const inspectorButton = page.getByRole("button", action);
  await expect(inspectorButton).toBeVisible();
  expect(lookups).toHaveLength(2);
  await inspectorButton.press("Enter");
  await expect(dialog.getByRole("alert")).toHaveText("Could not load store links.");
  response = "offer";
  await dialog.getByRole("button", { name: /refresh/i }).press("Enter");
  await expect(dialog.getByRole("link", { name: url, exact: true })).toHaveAttribute("href", url);
  await dismiss(inspectorButton);
  expect(lookups).toEqual(Array(4).fill(`GET ${lookup}`));
  expect(writes).toEqual([]);
  expect(shopRequests).toEqual([]);
  expect(await openOrdersFor(request, filament.id)).toEqual([]);
});
