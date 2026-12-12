import { expect, test, type Locator } from "@playwright/test";
import { openOrdersFor, post, seedLowFilament, unique } from "./helpers";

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

test("administrators can hide store links for everyone and preserve the shipping filter", async ({ page, request }) => {
  const filament = await seedLowFilament(request, "RegionalLinks");
  const setting = async (name: string) => (await request.get("/api/v1/setting/" + name)).json();
  const enabled = "purchase_links_enabled";
  const regions = "purchase_regions";
  const before = await Promise.all([setting(enabled), setting(regions)]);
  const toggle = page.getByRole("switch", { name: "Show store links" });
  const input = page.getByRole("textbox", { name: "Shipping regions" });
  const row = page.getByRole("listitem").filter({ hasText: filament.name });
  const action = row.getByRole("button", { name: "Store links", exact: true });
  try {
    await page.goto("/settings");
    await expect(toggle).toBeChecked();
    await input.fill(" ch, ,DE, ch, eu ");
    await input.blur();
    await expect(input).toHaveValue("CH, DE, EU");
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await page.goto("/lowstock");
    await expect(row).toBeVisible();
    await expect(action).toHaveCount(0);

    await page.goto("/settings");
    await expect(toggle).not.toBeChecked();
    await expect(input).toHaveValue("CH, DE, EU");
    await toggle.click();
    await expect(toggle).toBeChecked();
    await page.goto("/lowstock");
    await action.click();
    await expect(page.getByRole("dialog")).toContainText("Region filter: CH, DE, EU");
  } finally {
    await post(request, "/setting/" + enabled, before[0].is_set ? before[0].value : "null");
    await post(request, "/setting/" + regions, before[1].is_set ? before[1].value : "null");
  }
});

test("readers do not see purchase settings", async ({ page }) => {
  await page.route("**/api/v1/auth/me", (route) => route.fulfill({ json: { username: "visitor", role: "readonly" } }));
  const role = page.waitForResponse("**/api/v1/auth/me");
  const settings = page.waitForResponse("**/api/v1/setting/");
  await page.goto("/settings");
  await Promise.all([role, settings]);
  await expect(page.getByRole("textbox", { name: "Currency" })).toBeVisible();
  await expect(page.getByText("Show store links", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Shipping regions", { exact: true })).toHaveCount(0);
});
