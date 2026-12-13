import { expect, test, type Locator } from "@playwright/test";
import { post, unique } from "./helpers";
import { expectCleanLayout, expectInViewport } from "./mobile/layout";

const FILAMENTS = "/api/v1/filament";
const EXTRUDER = "Extruder Temp Range";
const BED = "Bed Temp Range";

function bound(parent: Locator, group: string, name: "Minimum" | "Maximum") {
  return parent
    .getByRole("group", { name: group, exact: true })
    .getByRole("textbox", { name, exact: true });
}

test("edits temperature bounds independently and duplicates a range-only filament", async ({
  page,
  request,
}) => {
  const vendor = await post(request, "/vendor", { name: unique("Range maker") });
  const ids: number[] = [];
  try {
    const source = await post(request, "/filament", {
      name: unique("Range source"),
      vendor_id: vendor.id,
      material: "PLA",
      density: 1.24,
      diameter: 1.75,
      weight: 1000,
      settings_extruder_temp: 210,
      settings_extruder_temp_min: 200,
      settings_extruder_temp_max: 230,
      settings_bed_temp: 60,
      settings_bed_temp_min: 0,
      settings_bed_temp_max: 65,
    });
    ids.push(source.id);
    const url = `${FILAMENTS}/${source.id}`;
    await page.goto(`/?sel=filament:${source.id}`);
    const inspector = page.locator(".insp");
    await expect(inspector).toBeVisible({ timeout: 15_000 });
    const extruderMin = bound(inspector, EXTRUDER, "Minimum");
    const extruderMax = bound(inspector, EXTRUDER, "Maximum");
    const bedMin = bound(inspector, BED, "Minimum");
    const bedMax = bound(inspector, BED, "Maximum");
    await expect(extruderMin).toHaveValue("200");
    await expect(extruderMax).toHaveValue("230");
    await expect(bedMin).toHaveValue("0");
    await expect(bedMax).toHaveValue("65");
    await bedMax.scrollIntoViewIfNeeded();
    await expectInViewport(page, "the maximum bed temperature", await bedMax.boundingBox());
    await expectCleanLayout(page, "the filament temperature ranges");

    async function edit(input: Locator, value: number | null, field: string) {
      const response = page.waitForResponse(
        (res) => res.request().method() === "PATCH" && new URL(res.url()).pathname === url,
      );
      await input.fill(value === null ? "" : String(value));
      await input.blur();
      const saved = await response;
      expect(saved.ok()).toBe(true);
      expect(saved.request().postDataJSON()).toEqual({ [field]: value });
      return saved.json();
    }

    const warmer = await edit(extruderMin, 205, "settings_extruder_temp_min");
    expect(warmer).toMatchObject({
      settings_extruder_temp: 210,
      settings_extruder_temp_min: 205,
      settings_extruder_temp_max: 230,
    });
    const withoutMax = await edit(extruderMax, null, "settings_extruder_temp_max");
    expect(withoutMax).not.toHaveProperty("settings_extruder_temp_max");
    expect(withoutMax).toMatchObject({ settings_extruder_temp: 210, settings_extruder_temp_min: 205 });
    const withoutMin = await edit(bedMin, null, "settings_bed_temp_min");
    expect(withoutMin).not.toHaveProperty("settings_bed_temp_min");
    expect(withoutMin).toMatchObject({ settings_bed_temp: 60, settings_bed_temp_max: 65 });
    expect(await edit(bedMin, 0, "settings_bed_temp_min")).toHaveProperty("settings_bed_temp_min", 0);
    expect(await edit(bedMax, 70, "settings_bed_temp_max")).toMatchObject({
      settings_bed_temp: 60,
      settings_bed_temp_min: 0,
      settings_bed_temp_max: 70,
    });

    // With only ranges configured, duplicating must leave both preferred temperatures absent.
    const rangeOnly = await request.patch(url, {
      data: { settings_extruder_temp: null, settings_bed_temp: null },
    });
    await expect(rangeOnly).toBeOK();
    await page.reload();
    const dialog = page.getByRole("dialog");
    let releaseSave!: () => void;
    const saveGate = new Promise<void>((resolve) => { releaseSave = resolve; });
    await page.route(`**${url}`, async (route) => {
      if (route.request().method() === "PATCH") await saveGate;
      await route.continue();
    });
    try {
      const patch = page.waitForRequest((req) => req.method() === "PATCH" && new URL(req.url()).pathname === url);
      await extruderMin.fill("207");
      await page.getByRole("button", { name: "Duplicate", exact: true }).click();
      expect((await patch).postDataJSON()).toEqual({ settings_extruder_temp_min: 207 });
      await expect(dialog).toBeHidden();
    } finally {
      releaseSave();
    }
    await expect(bound(dialog, EXTRUDER, "Minimum")).toHaveValue("207");
    await expect(bound(dialog, EXTRUDER, "Maximum")).toHaveValue("");
    await expect(bound(dialog, BED, "Minimum")).toHaveValue("0");
    await expect(bound(dialog, BED, "Maximum")).toHaveValue("70");
    await bound(dialog, EXTRUDER, "Maximum").fill("235");
    await dialog.getByPlaceholder("e.g. PolyTerra Matte Sage").fill(unique("Range copy"));

    const [saved] = await Promise.all([
      page.waitForResponse(
        (res) => res.request().method() === "POST" && new URL(res.url()).pathname === FILAMENTS,
      ),
      dialog.getByRole("button", { name: "Add 1 spool", exact: true }).click(),
    ]);
    expect(saved.ok()).toBe(true);
    const copy = await saved.json();
    ids.push(copy.id);
    const ranges = {
      settings_extruder_temp_min: 207,
      settings_extruder_temp_max: 235,
      settings_bed_temp_min: 0,
      settings_bed_temp_max: 70,
    };
    for (const data of [saved.request().postDataJSON(), copy]) {
      expect(data).toMatchObject(ranges);
      expect(data).not.toHaveProperty("settings_extruder_temp");
      expect(data).not.toHaveProperty("settings_bed_temp");
    }
    await expect(dialog).toBeHidden();
  } finally {
    await page.close();
    for (const id of ids) {
      // Duplicating through Add Spools creates one synthetic spool for the copy.
      await expect(await request.delete(`${FILAMENTS}/${id}?cascade=true`)).toBeOK();
    }
    await expect(await request.delete(`/api/v1/vendor/${vendor.id}`)).toBeOK();
  }
});
