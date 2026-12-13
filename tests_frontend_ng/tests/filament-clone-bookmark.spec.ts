import { expect, test, type Request } from "@playwright/test";
import { post, unique } from "./helpers";

const FILAMENTS = "/api/v1/filament";
const VENDORS = "/api/v1/vendor";
const SPOOLS = "/api/v1/spool";

test("a filament clone bookmark preserves the original manufacturer and saves only a filament", async ({
  page,
  request,
}) => {
  const extraKey = unique("clone_formula").replaceAll("-", "_");
  const extraName = unique("Clone formula");
  const fieldUrl = `/api/v1/field/filament/${extraKey}`;
  await expect(
    await request.post(fieldUrl, {
      data: { name: extraName, field_type: "text", default_value: JSON.stringify("New draft default") },
    }),
  ).toBeOK();

  const vendorIds: number[] = [];
  const filamentIds: number[] = [];
  try {
    const vendorName = unique("Clone manufacturer");
    const otherVendor = await post(request, "/vendor", { name: vendorName, empty_spool_weight: 180 });
    vendorIds.push(otherVendor.id);
    const vendor = await post(request, "/vendor", { name: vendorName });
    vendorIds.push(vendor.id);
    const recipe = "Source filament recipe";
    const specs = {
      material: "PETG",
      density: 1.27,
      diameter: 1.75,
      weight: 750,
      price: 0,
      article_number: "SKU-0047",
      comment: "Keep this note",
      settings_extruder_temp: 213,
      settings_extruder_temp_min: 205,
      settings_extruder_temp_max: 225,
      settings_bed_temp: 0,
      settings_bed_temp_min: 0,
      settings_bed_temp_max: 55,
      low_stock_threshold: 125,
      multi_color_hexes: "A1B2C380,FA4A19",
      multi_color_direction: "longitudinal",
      extra: { [extraKey]: JSON.stringify(recipe) },
    };
    const source = await post(request, "/filament", {
      ...specs,
      name: unique("Clone source"),
      vendor_id: vendor.id,
      reserve_count: 2,
      external_id: unique("clone-external"),
    });
    filamentIds.push(source.id);
    const sourceUrl = `${FILAMENTS}/${source.id}`;
    const snapshot = await (await request.get(sourceUrl)).json();
    const bookmark = `/filament/clone/${source.id}`;

    const writes: Request[] = [];
    page.on("request", (req) => {
      const path = new URL(req.url()).pathname;
      if (
        [FILAMENTS, VENDORS, SPOOLS].some((base) => path === base || path.startsWith(`${base}/`)) &&
        !path.endsWith("/similar") &&
        ["POST", "PUT", "PATCH", "DELETE"].includes(req.method())
      ) {
        writes.push(req);
      }
    });
    const dialog = page.getByRole("dialog", { name: "Clone Filament", exact: true });
    const input = (field: string) => dialog.locator(`[data-field="${field}"] input`);

    await page.goto(bookmark);
    await expect(input("name")).toHaveValue(source.name);
    await expect.poll(() => {
      const query = new URL(page.url()).searchParams;
      return [query.get("view"), query.has("create"), query.has("clone")];
    }).toEqual(["filaments", false, false]);
    await input("name").fill(unique("Discarded clone"));
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(dialog).toBeHidden();
    await page.reload();
    await expect(page.getByRole("button", { name: "New filament", exact: true })).toBeVisible();
    await expect(dialog).toBeHidden();
    expect(writes).toHaveLength(0);

    await page.evaluate((href) => {
      const link = document.createElement("a");
      link.href = href;
      link.textContent = "Saved filament clone link";
      document.body.append(link);
    }, bookmark);
    await page.getByRole("link", { name: "Saved filament clone link" }).click();
    await expect(input("name")).toHaveValue(source.name);
    await expect(input("vendor")).toHaveValue(vendorName);
    for (const [field, value] of Object.entries({
      material: "PETG",
      netWeight: "750",
      spoolWeight: "",
      price: "0",
      nozzleTemp: "213",
      bedTemp: "0",
      lowStockThreshold: "125",
      reserveCount: "",
    })) {
      await expect(input(field)).toHaveValue(value);
    }
    for (const [group, min, max] of [
      ["Extruder Temp Range", "205", "225"],
      ["Bed Temp Range", "0", "55"],
    ]) {
      const range = dialog.getByRole("group", { name: group, exact: true });
      await expect(range.getByRole("textbox", { name: "Minimum", exact: true })).toHaveValue(min);
      await expect(range.getByRole("textbox", { name: "Maximum", exact: true })).toHaveValue(max);
    }
    const colors = dialog.getByPlaceholder("hex", { exact: true });
    await expect(colors).toHaveCount(2);
    await expect(colors.nth(0)).toHaveValue("A1B2C380");
    await expect(colors.nth(1)).toHaveValue("FA4A19");
    await expect(dialog.getByRole("textbox", { name: "Article Number", exact: true })).toHaveValue(specs.article_number);
    await expect(dialog.getByRole("textbox", { name: extraName, exact: true })).toHaveValue(recipe);

    const copyName = unique("Renamed clone");
    await input("name").fill(copyName);
    const [response] = await Promise.all([
      page.waitForResponse(
        (res) => res.request().method() === "POST" && new URL(res.url()).pathname === FILAMENTS,
      ),
      dialog.getByRole("button", { name: "Save", exact: true }).click(),
    ]);
    expect(response.ok()).toBe(true);
    const copy = await response.json();
    if (copy.id !== source.id) filamentIds.push(copy.id);
    const payload = response.request().postDataJSON();
    expect(copy.id).not.toBe(source.id);
    expect(String(payload.vendor_id)).toBe(String(vendor.id));
    expect(copy.vendor.id).toBe(vendor.id);
    for (const data of [payload, copy]) {
      expect(data).toMatchObject({ name: copyName, ...specs });
      expect(data).not.toHaveProperty("spool_weight");
      expect(data).not.toHaveProperty("reserve_count");
      expect(data).not.toHaveProperty("external_id");
    }
    await expect(dialog).toBeHidden();
    await expect.poll(() => new URL(page.url()).searchParams.get("sel")).toBe(`filament:${copy.id}`);
    expect(writes.map((req) => [req.method(), new URL(req.url()).pathname])).toEqual([["POST", FILAMENTS]]);
    const spools = await request.get(SPOOLS, { params: { "filament.id": copy.id } });
    await expect(spools).toBeOK();
    expect(await spools.json()).toEqual([]);
    expect(await (await request.get(sourceUrl)).json()).toEqual(snapshot);
  } finally {
    await page.close();
    for (const id of filamentIds) await expect(await request.delete(`${FILAMENTS}/${id}?cascade=true`)).toBeOK();
    for (const id of vendorIds) await expect(await request.delete(`${VENDORS}/${id}`)).toBeOK();
    await expect(await request.delete(fieldUrl)).toBeOK();
  }
});

test("an unavailable filament clone opens no draft", async ({ page }) => {
  const id = "9223372036854775807";
  const fetched: string[] = [];
  await page.route(/\/api\/v1\/filament\/\d+$/, (route) => {
    fetched.push(new URL(route.request().url()).pathname);
    return route.fulfill({ status: 404, json: { message: "No such filament" } });
  });
  await page.goto(`/filament/clone/${id}`);
  await expect(page.getByText("Could not load the filament to copy.", { exact: true })).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(fetched).toEqual([`${FILAMENTS}/${id}`]);
});

test("a legacy filament with missing values opens with blank inputs", async ({ page, request }) => {
  const source = await post(request, "/filament", { material: "PLA", density: 1.24, diameter: 1.75 });
  try {
    await page.goto(`/filament/clone/${source.id}`);
    const dialog = page.getByRole("dialog", { name: "Clone Filament", exact: true });
    await expect(dialog).toBeVisible();
    for (const field of ["name", "vendor", "netWeight", "spoolWeight", "price"]) {
      await expect(dialog.locator(`[data-field="${field}"] input`)).toHaveValue("");
    }
  } finally {
    await page.close();
    await expect(await request.delete(`${FILAMENTS}/${source.id}`)).toBeOK();
  }
});
