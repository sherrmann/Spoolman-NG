import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { post, unique } from "./helpers";
import { expectCleanLayout, expectInViewport } from "./mobile/layout";

test("exports all three slicer profiles from one filament inspector dialog", async ({
  page,
  request,
}, testInfo) => {
  const label = unique("Slicer");
  const name = `青色 & ${label}`;
  const filename = `青色___${label}`;
  const { id } = await post(request, "/filament", {
    name,
    material: "PETG",
    density: 1.27,
    diameter: 1.75,
    color_hex: "1A2B3C",
    settings_extruder_temp: 240,
    settings_bed_temp: 80,
  });

  const formats = [
    { label: "PrusaSlicer / SuperSlicer", extension: "ini" },
    { label: "OrcaSlicer / Bambu Studio", extension: "json" },
    { label: "Cura", extension: "xml.fdm_material" },
  ] as const;
  try {
    await page.goto(`/?sel=filament:${id}`);
    const opener = page.getByRole("button", { name: "Slicer profile", exact: true });
    await opener.click();
    const dialog = page.getByRole("dialog", { name: "Slicer profile", exact: true });
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveJSProperty("open", true);

    async function downloadProfile(format: (typeof formats)[number]) {
      const [download] = await Promise.all([
        page.waitForEvent("download"),
        dialog.getByRole("button", { name: format.label, exact: true }).click(),
      ]);
      try {
        expect(download.suggestedFilename()).toBe(`${filename}.${format.extension}`);
        return await readFile(await download.path(), "utf8");
      } finally {
        await download.delete();
        await expect(dialog).toBeVisible();
      }
    }

    const [prusa, orca, cura] = formats;
    const ini = await downloadProfile(prusa);
    expect(ini).toContain(`filament_settings_id = ${name}\n`);
    expect(ini).toContain("filament_type = PETG\n");
    expect(ini).toContain("\ntemperature = 240\n");
    expect(ini).toContain("\nbed_temperature = 80\n");

    const preset = JSON.parse(await downloadProfile(orca));
    expect(preset).toMatchObject({
      name,
      type: "filament",
      filament_type: ["PETG"],
      filament_diameter: ["1.75"],
      nozzle_temperature: ["240"],
      hot_plate_temp: ["80"],
    });

    const material = await downloadProfile(cura);
    expect(material).toContain('<fdmmaterial xmlns="http://www.ultimaker.com/material"');
    expect(material).toContain(`<color>青色 &amp; ${label}</color>`);
    expect(material).toContain("<material>PETG</material>");
    expect(material).toContain("<diameter>1.75</diameter>");
    expect(material).toContain('<setting key="print temperature">240</setting>');

    // The inspector adapts to a phone drawer without remounting the open download dialog.
    for (const width of [1280, 861, 860, 393, 320]) {
      await page.setViewportSize({ width, height: 720 });
      await expectInViewport(page, "the slicer profile dialog", await dialog.boundingBox());
      for (const format of formats) {
        const button = dialog.getByRole("button", { name: format.label, exact: true });
        await expectInViewport(page, format.label, await button.boundingBox());
      }
      await expectCleanLayout(page, "the slicer profile dialog");
    }
    await testInfo.attach("slicer-profile-320", { body: await page.screenshot(), contentType: "image/png" });

    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(opener).toBeFocused();

    // A refused download must hand focus to Spoolman's credential prompt.
    await page.route(`**/api/v1/export/filament/${id}/slicer?slicer=cura`, (route) =>
      route.fulfill({ status: 401, headers: { "WWW-Authenticate": "Bearer" }, json: { message: "Token expired" } }),
    );
    await opener.click();
    await dialog.getByRole("button", { name: "Cura", exact: true }).click();
    await expect(dialog).toBeHidden();
    const login = page.getByRole("dialog", { name: "API token required" });
    await expect(login).toBeVisible();
    await expect(login.locator("input")).toBeFocused();
  } finally {
    await expect(await request.delete(`/api/v1/filament/${id}`)).toBeOK();
  }
});
