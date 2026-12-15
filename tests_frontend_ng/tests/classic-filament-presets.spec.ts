import { expect, test } from "@playwright/test";

test("imports Classic filament presets once without replacing a concurrent design edit", async ({ page }) => {
  const existing = {
    id: "spool",
    kind: "spool",
    name: "Shared label",
    label: { w: 50, h: 25 },
    elements: [],
  };
  const newer = { ...existing, label: { w: 65, h: 25 } };
  let stored = JSON.stringify([existing]);
  let writes = 0;
  let spoolPresetReads = 0;

  await page.route("**/api/v1/setting/print_presets", (route) => {
    spoolPresetReads++;
    return route.fulfill({ json: { value: "[]", is_set: false, type: "array" } });
  });
  await page.route("**/api/v1/setting/print_presets_filament", (route) =>
    route.fulfill({
      json: {
        value: JSON.stringify([
          {
            template: "{vendor.name} {name} #{id}",
            labelSettings: {
              barcode1d: "code128",
              printSettings: { name: existing.name },
            },
          },
        ]),
        is_set: true,
        type: "array",
      },
    })
  );
  await page.route("**/api/v1/setting/label_designs", async (route) => {
    if (route.request().method() === "GET") {
      return route.fulfill({ json: { value: stored, is_set: true, type: "array" } });
    }
    expect(route.request().method()).toBe("PATCH");
    const { expected, value }: { expected: string; value: string } = route.request().postDataJSON();
    expect(expected).toBe(stored);
    writes++;
    if (writes === 1) {
      stored = JSON.stringify([newer]);
      return route.fulfill({ status: 409, json: { message: "The label designs changed." } });
    }
    stored = value;
    if (writes === 2) return route.abort("failed");
    return route.fulfill({ json: { value: stored, is_set: true, type: "array" } });
  });

  await page.goto("/labels");
  const importButton = page.getByRole("button", { name: "Import Classic filament presets" });
  await importButton.click();
  await expect(page.getByText("Classic filament presets imported (1).")).toBeVisible();
  expect(writes).toBe(2);
  expect(spoolPresetReads).toBe(0);
  await expect(page.locator(".palette .sz input").first()).toHaveValue("65");
  const [spool, imported] = JSON.parse(stored);
  expect(spool).toMatchObject(newer);
  expect(imported).toMatchObject({ kind: "filament", name: newer.name });
  expect(imported.elements).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: "qr", encoding: "scheme" }),
    expect.objectContaining({ type: "barcode", encoding: "scheme" }),
    expect.objectContaining({ template: "{vendor.name} {filament.name} #{filament.id}" }),
  ]));

  await page.getByLabel("Select label design").selectOption(imported.id);
  await page.getByPlaceholder("Design name").fill("Edited filament cards");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("button", { name: "Saved", exact: true })).toBeDisabled();

  await page.reload();
  await importButton.click();
  await expect(page.getByText("No new Classic filament presets to import.")).toBeVisible();
  expect(writes).toBe(3);
  expect(JSON.parse(stored).map((design: { name: string }) => design.name)).toEqual([
    newer.name,
    "Edited filament cards",
  ]);
});

test("a delayed delete preserves the design selected and edited afterward", async ({ page }) => {
  let stored = [
    { id: "first", name: "First", label: { w: 50, h: 25 }, elements: [] },
    { id: "second", name: "Second", label: { w: 50, h: 25 }, elements: [] },
  ];
  let complete!: () => void;
  const delayed = new Promise<void>((resolve) => { complete = resolve; });
  await page.route("**/api/v1/setting/label_designs", async (route) => {
    if (route.request().method() === "GET") {
      return route.fulfill({ json: { value: JSON.stringify(stored), is_set: true, type: "array" } });
    }
    await delayed;
    const { value }: { value: string } = route.request().postDataJSON();
    stored = JSON.parse(value);
    return route.fulfill({ json: { value, is_set: true, type: "array" } });
  });
  await page.goto("/labels");
  const design = page.getByLabel("Select label design");
  const name = page.getByPlaceholder("Design name");
  await expect(name).toHaveValue("First");
  page.once("dialog", (dialog) => dialog.accept());
  const deleting = page.waitForRequest((request) =>
    request.method() === "PATCH" && request.url().endsWith("/setting/label_designs"),
  );
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await deleting;

  try {
    await design.selectOption("second");
    await name.fill("Draft changes");
  } finally {
    complete();
  }
  await expect(design.locator('option[value="first"]')).toHaveCount(0);
  await expect(name).toHaveValue("Draft changes");
  await expect(page.getByRole("button", { name: "Save", exact: true })).toBeEnabled();

  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(name).toHaveCount(0);
  await expect(page.getByText("You don't have any label designs yet.")).toBeVisible();
});
