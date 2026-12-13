import { expect, test, type Locator, type Page } from "@playwright/test";
import { apiCounts, post, unique } from "./helpers";

function button(parent: Page | Locator, name: string) {
  return parent.getByRole("button", { name, exact: true });
}

async function describeFilament(dialog: Locator, name: string, vendor: string) {
  await dialog.locator('[data-field="vendor"] input').fill(vendor);
  await dialog.locator('[data-field="name"] input').fill(name);
  await dialog.locator('[data-field="material"] input').fill("Test material");
  // No stored density for this material. An attempted save must disclose the advanced fields.
  await button(dialog, "Save").click();
  const density = dialog.locator('[data-field="density"] input');
  await expect(density).toBeFocused();
  await density.fill("1.23");
}

async function saved(page: Page, dialog: Locator, resource: "vendor" | "filament" | "order") {
  const response = page.waitForResponse(
    (r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/api/v1/" + resource,
  );
  await button(dialog, resource === "order" ? "Create order" : "Save").click();
  const result = await response;
  expect(result.ok()).toBeTruthy();
  return result.json();
}

test("standalone manufacturer and filament open their inspectors without creating a spool", async ({
  page,
  request,
}) => {
  const before = await apiCounts(request);
  const vendor = unique("Manufacturer");
  await page.goto("/?view=manufacturers");
  await button(page, "New manufacturer").click();
  const dialog = page.getByRole("dialog", { name: "New manufacturer" });
  await button(dialog, "Save").click();
  const input = dialog.locator('[data-field="vendor"] input');
  await expect(input).toBeFocused();
  await input.fill("  " + vendor + "  ");
  await dialog.locator('[data-field="spoolWeight"] input').fill("0");
  await dialog.locator("textarea").first().fill("Reusable core");
  const manufacturer = await saved(page, dialog, "vendor");
  expect(manufacturer).toMatchObject({
    name: vendor,
    empty_spool_weight: 0,
    comment: "Reusable core",
  });
  await expect
    .poll(() => new URL(page.url()).searchParams.get("sel"))
    .toBe("vendor:" + manufacturer.id);

  await page.goto("/?view=filaments");
  await button(page, "New filament").click();
  const filament = page.getByRole("dialog", { name: "New filament" });
  const name = unique("PLA");
  await describeFilament(filament, name, vendor.toLowerCase());
  const created = await saved(page, filament, "filament");
  expect(created).toMatchObject({ name, density: 1.23, vendor: { id: manufacturer.id } });
  await expect
    .poll(() => new URL(page.url()).searchParams.get("sel"))
    .toBe("filament:" + created.id);
  expect(await apiCounts(request)).toEqual({
    vendors: before.vendors + 1,
    filaments: before.filaments + 1,
    spools: before.spools,
  });
});

test("saving an existing manufacturer by name offers to use its record and keeps its data", async ({
  page,
  request,
}) => {
  const name = unique("Existing");
  const vendor = await post(request, "/vendor", { name, empty_spool_weight: 152 });
  const before = await apiCounts(request);
  await page.goto("/?view=manufacturers");
  await button(page, "New manufacturer").click();
  const dialog = page.getByRole("dialog", { name: "New manufacturer" });
  await dialog.locator('[data-field="vendor"] input').fill(name.toLowerCase());
  await dialog.locator('[data-field="spoolWeight"] input').fill("45");
  await button(dialog, "Save").click();
  await button(dialog, "Use " + name).click();
  await expect.poll(() => new URL(page.url()).searchParams.get("sel")).toBe("vendor:" + vendor.id);
  expect(await apiCounts(request)).toEqual(before);
  expect(await (await request.get("/api/v1/vendor/" + vendor.id)).json()).toMatchObject({
    empty_spool_weight: 152,
  });
});

test("new order keeps the draft while a missing filament is created on a phone", async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 320, height: 720 });
  const before = await apiCounts(request);
  await page.goto("/orders");
  await button(page, "New order").click();
  const order = page.getByRole("dialog", { name: "New order" });
  const note = unique("Order");
  await order.locator("textarea").fill(note);
  await order.getByLabel("Quantity", { exact: true }).fill("3");
  const open = button(order, "New filament");
  await open.click();
  const dialog = page.getByRole("dialog", { name: "New filament" });
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(open).toBeFocused();
  await open.click();
  await describeFilament(dialog, unique("Blue"), unique("Maker"));
  expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  const created = await saved(page, dialog, "filament");
  await expect(order.locator("textarea")).toHaveValue(note);
  await expect(order.locator("select.filament-select")).toHaveValue(String(created.id));
  const result = await saved(page, order, "order");
  expect(result.comment).toBe(note);
  expect(result.lines).toHaveLength(1);
  expect(result.lines[0]).toMatchObject({ filament_id: created.id, quantity: 3 });
  expect((await apiCounts(request)).spools).toBe(before.spools);
});

test("read-only users see neither catalog creation action", async ({ page }) => {
  await page.route("**/api/v1/auth/me", (route) =>
    route.fulfill({ json: { username: "reader", role: "readonly" } }),
  );
  for (const view of ["manufacturers", "filaments"]) {
    await page.goto("/?view=" + view, { waitUntil: "networkidle" });
    await expect(button(page, "New manufacturer")).toHaveCount(0);
    await expect(button(page, "New filament")).toHaveCount(0);
  }
  await page.goto("/vendor/create", { waitUntil: "networkidle" });
  await expect(page.getByRole("dialog", { name: "New manufacturer" })).toHaveCount(0);
  await page.goto("/orders", { waitUntil: "networkidle" });
  await expect(button(page, "New order")).toHaveCount(0);
});

test("empty Home offers both catalog forms before a spool is registered", async ({ page }) => {
  await page.route("**/api/v1/stats/home-spools", (route) => route.fulfill({ json: [] }));
  for (const title of ["New manufacturer", "New filament"]) {
    await page.goto("/home", { waitUntil: "networkidle" });
    await page.getByRole("link", { name: title }).click();
    await expect(page.getByRole("dialog", { name: title })).toBeVisible();
  }
});

test("Classic create bookmarks open once and keep keyboard focus in the dialog", async ({
  page,
}) => {
  for (const [path, title, view] of [
    ["/vendor/create", "New manufacturer", "manufacturers"],
    ["/filament/create", "New filament", "filaments"],
  ]) {
    await page.goto(path);
    const dialog = page.getByRole("dialog", { name: title });
    await expect(dialog).toBeVisible();
    expect(new URL(page.url()).searchParams.get("view")).toBe(view);
    const save = button(dialog, "Save");
    await expect(save).toBeEnabled();
    await save.focus();
    await page.keyboard.press("Tab");
    await expect(dialog.locator("input").first()).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(save).toBeFocused();
    await button(dialog, "Cancel").click();
    await page.reload({ waitUntil: "networkidle" });
    await expect(dialog).toHaveCount(0);
    await expect(button(page, title)).toBeVisible();
  }
});

test("filament creation includes the defaults of both new records and survives a failed save", async ({
  page,
  request,
}) => {
  const vendor = unique("Creator");
  const name = unique("Variant");
  const key = "catalog_" + Date.now().toString(36);
  const entities = ["vendor", "filament"];
  try {
    for (const entity of entities) {
      const response = await request.post("/api/v1/field/" + entity + "/" + key, {
        data: { name: key, field_type: "text", default_value: JSON.stringify(entity) },
      });
      expect(response.ok()).toBeTruthy();
    }
    await page.goto("/filament/create");
    const dialog = page.getByRole("dialog", { name: "New filament" });
    await describeFilament(dialog, name, vendor);
    await page.route("**/api/v1/filament", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      await route.fulfill({ status: 503, json: { detail: "Unavailable" } });
    });
    await button(dialog, "Save").click();
    await expect(dialog.getByRole("alert")).toBeVisible();
    await expect(dialog.locator('[data-field="name"] input')).toHaveValue(name);
    await page.unroute("**/api/v1/filament");
    const created = await saved(page, dialog, "filament");
    expect(created.extra[key]).toBe(JSON.stringify("filament"));
    expect(created.vendor.extra[key]).toBe(JSON.stringify("vendor"));
  } finally {
    for (const entity of entities) await request.delete("/api/v1/field/" + entity + "/" + key);
  }
});

test("Classic label-photo fields stay editable, get cleared on cancel and never auto-save", async ({
  page,
  request,
}) => {
  const before = await apiCounts(request);
  await page.goto(
    "/filament/create?name=Ocean%20Blue&material=PLA&from_scan=1&weight=750&spool_weight=0&article_number=000700&extruder_temp=210&bed_temp=55&color_hex=%230076FA&return=https%3A%2F%2Fexample.invalid",
  );
  const dialog = page.getByRole("dialog", { name: "New filament" });
  await expect(dialog).toContainText("review the values before saving");
  for (const [field, value] of [
    ["name", "Ocean Blue"],
    ["material", "PLA"],
    ["netWeight", "750"],
    ["spoolWeight", "0"],
    ["nozzleTemp", "210"],
    ["bedTemp", "55"],
  ]) {
    await expect(
      dialog.locator(`[data-field="${field}"] input`).first(),
    ).toHaveValue(value);
  }
  await expect(dialog.getByRole("textbox", { name: "Article Number" })).toHaveValue("000700");
  const url = new URL(page.url());
  expect([...url.searchParams.keys()]).toEqual(["view"]);
  await dialog.locator('[data-field="name"] input').fill("Corrected");
  await button(dialog, "Cancel").click();
  await button(page, "New filament").click();
  await expect(dialog.locator('[data-field="name"] input')).toHaveValue("");
  await expect(dialog).not.toContainText("review the values before saving");
  expect(await apiCounts(request)).toEqual(before);
});
