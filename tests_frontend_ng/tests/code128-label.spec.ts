import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { seedSpool, unique } from "./helpers";

test("imports a Classic Code 128 preset and publishes the same symbol in a PNG", async ({
  page,
  request,
}) => {
  const { spoolId } = await seedSpool(request, "Barcode label", unique("Shelf"));
  let designs: string | null = null;
  await page.route("**/api/v1/setting/label_designs", async (route) => {
    if (route.request().method() !== "GET") {
      const body: { value: string } = route.request().postDataJSON();
      designs = body.value;
    }
    await route.fulfill({ json: { value: designs ?? "[]", is_set: designs !== null, type: "array" } });
  });
  await page.route("**/api/v1/setting/print_presets", (route) =>
    route.fulfill({
      json: {
        value: JSON.stringify([
          {
            labelSettings: {
              showQRCodeMode: "simple",
              showContent: false,
              barcode1d: "code128",
              customQrPayload: "AB",
              printSettings: { name: "Classic Code 128" },
            },
          },
        ]),
        is_set: true,
        type: "array",
      },
    }),
  );

  await page.goto("/labels?spools=" + spoolId);
  await expect(page.getByRole("combobox", { name: "Select label design" })).not.toHaveValue("");
  expect(JSON.parse(designs!)[0].elements.map((element: { type: string }) => element.type)).toEqual([
    "barcode",
    "qr",
  ]);
  await page.getByRole("button", { name: "Files", exact: true }).click();
  const resolution = page.getByLabel("Resolution");
  await resolution.fill("203");
  await resolution.press("Tab");

  const save = page.getByRole("button", { name: "Save as PNG", exact: true });
  const downloadReady = page.waitForEvent("download");
  await save.click();
  const download = await downloadReady;
  expect(download.suggestedFilename()).toBe("spoolman-spool-label-" + spoolId + ".png");
  const base64 = await readFile((await download.path())!, "base64");
  const scanline = await page.evaluate(async (data) => {
    const image = new Image();
    image.src = "data:image/png;base64," + data;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(image, 0, 0);
    const y = Math.round(3 * 203 / 25.4);
    const pixels = ctx.getImageData(0, y, image.width, 1).data;
    return Array.from({ length: image.width }, (_, x) => pixels[x * 4] < 128 ? 1 : 0);
  }, base64);
  const first = scanline.indexOf(1);
  const last = scanline.lastIndexOf(1);
  const runs = scanline.slice(first, last + 1).join("").match(/0+|1+/g)!;
  // Start B, A, B, checksum 102, stop. The narrowest run is one complete printer module.
  const narrow = Math.min(...runs.map((run) => run.length));
  expect(runs.map((run) => run.length / narrow).join("")).toBe("2112141113231311234111312331112");
  expect(first).toBeGreaterThanOrEqual(10 * narrow);
  expect(scanline.length - last - 1).toBeGreaterThanOrEqual(10 * narrow);

  await page.getByRole("button", { name: "Design", exact: true }).click();
  await page.getByRole("button", { name: "Code 128", exact: true }).click();
  await expect(page.getByLabel("Barcode link")).toHaveValue("scheme");
  await expect(page.getByRole("status").filter({ hasText: "Move the overlapping codes apart before printing." })).toBeVisible();
  await page.getByRole("button", { name: "Print", exact: true }).click();
  await expect(save).toBeDisabled();
});
