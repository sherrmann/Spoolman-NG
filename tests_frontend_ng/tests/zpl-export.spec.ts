import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { seedSpool, unique } from "./helpers";

async function openFiles(page: Page, spoolIds: number[]) {
  const query = new URLSearchParams();
  for (const id of spoolIds) query.append("spools", String(id));
  await page.goto("/spool/print?" + query);
  await expect(page).toHaveURL(/\/labels\?/);
  await page.getByRole("button", { name: "Files", exact: true }).click();
  await page.getByLabel("File format").selectOption("zpl");
}

async function downloadZpl(page: Page) {
  const pending = page.waitForEvent("download");
  await page.getByRole("button", { name: "Save as ZPL", exact: true }).click();
  const download = await pending;
  return {
    name: download.suggestedFilename(),
    bytes: await readFile((await download.path())!),
  };
}

test("ZPL uses the label resolution and packages multiple rendered labels", async ({
  page,
  request,
}) => {
  const { spoolId: first } = await seedSpool(
    request,
    "ZPL first",
    unique("Shelf"),
  );
  const { spoolId: second } = await seedSpool(
    request,
    "ZPL second",
    unique("Shelf"),
  );
  await page.route("**/api/v1/setting/label_designs", (route) =>
    route.fulfill({
      json: {
        value: JSON.stringify([
          {
            id: "zpl-test-design",
            name: "ZPL test design",
            label: { w: 50, h: 25 },
            elements: [
              {
                id: "qr",
                type: "qr",
                x: 2,
                y: 2,
                size: 21,
                ec: "H",
                encoding: "scheme",
                logo: false,
              },
            ],
          },
        ]),
        is_set: true,
        type: "array",
      },
    }),
  );

  await openFiles(page, [first]);
  const resolution = page.getByLabel("Resolution");
  for (const dpi of [203, 300]) {
    await resolution.fill(String(dpi));
    await resolution.press("Tab");
    const { name, bytes } = await downloadZpl(page);
    expect(name).toBe("spoolman-spool-label-" + first + ".zpl");
    const file = bytes.toString("ascii");
    expect(file.startsWith("^XA\n")).toBe(true);
    const graphic = file.match(/\^FO0,0\s*\^GFA,(\d+),(\d+),(\d+),([A-F0-9]+)/);
    expect(graphic).not.toBeNull();
    const [, transferred, total, rowBytes, hex] = graphic!;
    expect(Number(transferred)).toBe(Number(total));
    expect(Number(rowBytes)).toBe(Math.ceil(Math.round((50 * dpi) / 25.4) / 8));
    expect(
      Math.abs(Number(total) / Number(rowBytes) - (25 * dpi) / 25.4),
    ).toBeLessThanOrEqual(1);
    expect(hex).toHaveLength(2 * Number(total));
    expect(hex).toMatch(/[1-9A-F]/);
    expect(file.trimEnd()).toMatch(/\^FS\s*\^XZ$/);
  }

  await openFiles(page, [first, second]);
  const batch = await downloadZpl(page);
  expect(batch.name).toBe("spoolman-labels.zip");
  expect(batch.bytes.readUInt32LE(0)).toBe(0x04034b50);
  const directoryEnd = batch.bytes.lastIndexOf(
    Buffer.from([0x50, 0x4b, 0x05, 0x06]),
  );
  expect(directoryEnd).toBeGreaterThan(0);
  expect(batch.bytes.readUInt16LE(directoryEnd + 10)).toBe(2);
  for (const id of [first, second]) {
    expect(
      batch.bytes.includes(Buffer.from("spoolman-spool-label-" + id + ".zpl")),
    ).toBe(true);
  }
});
