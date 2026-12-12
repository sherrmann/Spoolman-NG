import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { seedSpool, unique } from "./helpers";

/**
 * The extra-field capabilities this fork's backend has and upstream's client did not expose:
 * the `location` and `printer` entities, the `link` field type with its base-URL template
 * (#129), and the spool-only `copy_from_filament` flag (#118).
 *
 * Field DEFINITIONS are instance-wide -- one row in a server setting, not per test -- so every
 * definition made here is deleted in a `finally`. A leftover one would change what every later
 * spec in this suite and in the vendored one sees on a settings page, an inspector and an entity
 * form.
 *
 * The link field's expanded anchor takes two shapes. Read-only (the spool inspector mirrors its
 * parent filament's fields that way) the value itself is the link. Editable (the inspector edits a
 * spool's own fields in place) the box keeps the short value and an "open" icon beside it carries
 * the expanded URL, so the field stays clickable without an anchor doubling as a caret target.
 * Both are covered below.
 */

/** A field key that cannot collide with another run's, and is a legal key. */
const fieldKey = (prefix: string) => `${prefix}_${Date.now().toString(36)}`;

async function openFieldsManager(page: Page) {
  await page.goto("/settings", { waitUntil: "networkidle" });
  await expect(page.locator("#extra-fields")).toBeVisible();
}

/** The manager's entity tab strip, which is the only `.tabs` on the settings page. */
const entityTab = (page: Page, name: string) =>
  page.locator(".tabs").getByRole("button", { name, exact: true });

/** Definitions straight from the API, which is what the manager wrote to. */
async function definitions(api: APIRequestContext, entity: string) {
  const res = await api.get(`/api/v1/field/${entity}`);
  if (!res.ok()) throw new Error(`GET /field/${entity} -> ${res.status()} ${await res.text()}`);
  return (await res.json()) as {
    key: string;
    name: string;
    field_type: string;
    choices?: string[];
    link_template?: string;
    copy_from_filament?: boolean;
  }[];
}

/**
 * The editor has saved and closed. Waiting only for "Save field" to go is not enough: while the
 * request is in flight the same button reads "Saving...", so that wait ends as the save starts,
 * and a read-back straight after it can beat the write to the server.
 */
async function expectEditorClosed(page: Page) {
  await expect(page.getByRole("button", { name: /^(Save field|Saving)/ })).toHaveCount(0);
}

async function deleteField(api: APIRequestContext, entity: string, key: string) {
  await api.delete(`/api/v1/field/${entity}/${key}`);
}

for (const width of [1440, 1024, 320]) {
  test(`long filament fields leave Edit and Delete reachable at ${width}px`, async ({ page, request }) => {
    await page.setViewportSize({ width, height: 800 });
    const key = fieldKey("manufacturer_recommended_storage_relative_humidity");
    const name = "ManufacturerRecommendedStorageRelativeHumidityBeforePrinting";
    const created = await request.post(`/api/v1/field/filament/${key}`, {
      data: {
        name,
        field_type: "link",
        link_template: "https://example.invalid/catalog/technical-specifications/storage-conditions/{}",
      },
    });
    expect(created.ok()).toBeTruthy();
    try {
      await page.goto("/settings?fields=filament#extra-fields");
      const row = page.locator(".row").filter({ has: page.getByText(key, { exact: true }) });
      await expect(row).toBeVisible();
      // Clicking can scroll even an overflow:hidden ancestor. Check the initially visible
      // table before interacting so that an off-card action cannot pass via automation.
      const actionsFit = await row.evaluate((el) => {
        const card = el.closest(".card")!.getBoundingClientRect();
        const left = Math.max(0, card.left);
        const right = Math.min(document.documentElement.clientWidth, card.right);
        return Array.from(el.querySelectorAll("button")).every((button) => {
          const bounds = button.getBoundingClientRect();
          return bounds.left >= left && bounds.right <= right;
        });
      });
      expect(actionsFit).toBe(true);
      await row.getByRole("button", { name: "Edit", exact: true }).click();
      await expect(page.getByPlaceholder("Display name")).toHaveValue(name);
      await page.getByRole("button", { name: "Cancel", exact: true }).click();
      page.once("dialog", (dialog) => dialog.accept());
      await row.getByRole("button", { name: "Delete", exact: true }).click();
      await expect(row).toHaveCount(0);
      expect((await definitions(request, "filament")).map((field) => field.key)).not.toContain(key);
    } finally {
      await deleteField(request, "filament", key);
    }
  });
}

test("a location field can be defined from the manager's own tab", async ({ page, request }) => {
  const key = fieldKey("loc_bin");
  const name = unique("Aisle");

  try {
    await openFieldsManager(page);
    await entityTab(page, "Location").click();

    await page.getByRole("button", { name: "Add Location field" }).click();
    await page.getByPlaceholder("lower_snake_case").fill(key);
    await page.getByPlaceholder("Display name").fill(name);
    await page.getByRole("button", { name: "Save field" }).click();

    // The editor closes and the definition joins the table on this tab.
    await expectEditorClosed(page);
    await expect(page.getByText(key, { exact: true })).toBeVisible();

    // And it really went to the location registry, not to the spool one the page opens on.
    expect((await definitions(request, "location")).map((f) => f.key)).toContain(key);
    expect((await definitions(request, "spool")).map((f) => f.key)).not.toContain(key);
  } finally {
    await deleteField(request, "location", key);
  }
});

test("a keyboard user can validate and cancel a filament field without saving", async ({
  page,
}) => {
  await openFieldsManager(page);
  await entityTab(page, "Filament").press("Enter");
  const opener = page.getByRole("button", { name: "Add Filament field" });
  await opener.focus();
  await page.keyboard.press("Enter");
  const key = page.getByPlaceholder("lower_snake_case");
  await expect(key).toBeFocused();
  await page.getByRole("button", { name: "Save field" }).press("Enter");
  await expect(key).toBeFocused();
  await expect(key).toHaveAttribute("aria-invalid", "true");
  await key.press("Escape");
  await expect(key).toBeHidden();
  await expect(opener).toBeFocused();
});

test("a printer field can be defined from the manager's own tab", async ({ page, request }) => {
  const key = fieldKey("nozzle");
  const name = unique("Nozzle");

  try {
    await openFieldsManager(page);
    await entityTab(page, "Printer").click();

    await page.getByRole("button", { name: "Add Printer field" }).click();
    await page.getByPlaceholder("lower_snake_case").fill(key);
    await page.getByPlaceholder("Display name").fill(name);
    await page.getByRole("button", { name: "Save field" }).click();

    await expectEditorClosed(page);
    await expect(page.getByText(key, { exact: true })).toBeVisible();

    expect((await definitions(request, "printer")).map((f) => f.key)).toContain(key);
    expect((await definitions(request, "spool")).map((f) => f.key)).not.toContain(key);
  } finally {
    await deleteField(request, "printer", key);
  }
});

test("a link field renders its value as the expanded template", async ({ page, request }) => {
  const key = fieldKey("product_page");
  const name = unique("Product page");
  const { spoolId, filamentId } = await seedSpool(request, "LinkFld", "Shelf L");

  try {
    await openFieldsManager(page);
    await entityTab(page, "Filament").click();
    await page.getByRole("button", { name: "Add Filament field" }).click();

    // The template box belongs to the link type alone, so it is not offered until the type is.
    await expect(page.getByLabel("Link URL")).toHaveCount(0);

    await page.getByPlaceholder("lower_snake_case").fill(key);
    await page.getByPlaceholder("Display name").fill(name);
    await page.getByRole("combobox", { name: "Type" }).selectOption("link");
    await page.getByLabel("Link URL").fill("https://example.invalid/dp/{}");
    await page.getByRole("button", { name: "Save field" }).click();
    await expectEditorClosed(page);

    const saved = (await definitions(request, "filament")).find((f) => f.key === key);
    expect(saved?.field_type).toBe("link");
    expect(saved?.link_template).toBe("https://example.invalid/dp/{}");

    // Give the filament a value for it. Only the short code is stored; the URL is the
    // definition's business.
    const res = await request.patch(`/api/v1/filament/${filamentId}`, {
      headers: { "Content-Type": "application/json" },
      data: JSON.stringify({ extra: { [key]: JSON.stringify("B0ABC") } }),
    });
    expect(res.ok()).toBeTruthy();

    // The spool inspector mirrors its filament's fields read-only, which is where a link field
    // is a link rather than an editable value.
    await page.goto(`/?sel=spool:${spoolId}`, { waitUntil: "networkidle" });
    const link = page.getByRole("link", { name: "B0ABC", exact: true });
    await expect(link).toBeVisible();
    await expect(link).toHaveAttribute("href", "https://example.invalid/dp/B0ABC");
    await expect(link).toHaveAttribute("target", "_blank");
  } finally {
    await deleteField(request, "filament", key);
  }
});

test("an editable spool link field offers its expanded URL beside the box", async ({ page, request }) => {
  const key = fieldKey("listing");
  const { spoolId } = await seedSpool(request, "LinkSpool", "Shelf S");

  try {
    // Defined straight through the API: the manager's own link flow is covered above, and this
    // case is about how the value renders where it is edited.
    const def = await request.post(`/api/v1/field/spool/${key}`, {
      headers: { "Content-Type": "application/json" },
      data: JSON.stringify({
        name: unique("Listing"),
        order: 0,
        field_type: "link",
        link_template: "https://example.invalid/item/{}",
      }),
    });
    expect(def.ok()).toBeTruthy();

    const res = await request.patch(`/api/v1/spool/${spoolId}`, {
      headers: { "Content-Type": "application/json" },
      data: JSON.stringify({ extra: { [key]: JSON.stringify("X 1/2&3") } }),
    });
    expect(res.ok()).toBeTruthy();

    await page.goto(`/?sel=spool:${spoolId}`, { waitUntil: "networkidle" });
    // The value stays editable text, so it is a textbox and not a link ...
    await expect(page.getByRole("textbox", { name: /^Listing/ })).toHaveValue("X 1/2&3");
    // ... and the expanded, URL-encoded template rides beside it as the open icon.
    const open = page.getByRole("link", { name: /^Open https:\/\/example\.invalid\/item\// });
    await expect(open).toBeVisible();
    await expect(open).toHaveAttribute("href", "https://example.invalid/item/X%201%2F2%263");
    await expect(open).toHaveAttribute("target", "_blank");
  } finally {
    await deleteField(request, "spool", key);
  }
});

test("copy from filament is offered for spool fields only", async ({ page }) => {
  await openFieldsManager(page);

  // Spools are the tab the page opens on, and the only entity that has a parent filament to
  // inherit from.
  await page.getByRole("button", { name: "Add Spool field" }).click();
  await expect(page.getByLabel("Copy from Filament")).toBeVisible();

  // Switching tabs puts the editor away; the filament editor has no such control.
  await entityTab(page, "Filament").click();
  await page.getByRole("button", { name: "Add Filament field" }).click();
  await expect(page.getByRole("button", { name: "Save field" })).toBeVisible();
  await expect(page.getByLabel("Copy from Filament")).toHaveCount(0);
});

test("saved choices can be removed unless an item still uses them", async ({
  page,
  request,
}) => {
  const key = fieldKey("finish");
  const created = await request.post("/api/v1/field/filament/" + key, {
    data: {
      name: unique("Finish"),
      field_type: "choice",
      multi_choice: false,
      choices: ["Gloss", "Matte", "Obsolete"],
    },
  });
  expect(created.ok()).toBeTruthy();
  let id: number | undefined;
  try {
    const filament = await request.post("/api/v1/filament", {
      data: {
        name: unique("PETG"),
        density: 1.27,
        diameter: 1.75,
        extra: { [key]: JSON.stringify("Gloss") },
      },
    });
    expect(filament.ok()).toBeTruthy();
    id = (await filament.json()).id;
    await page.goto("/settings?fields=filament#extra-fields");
    const row = page
      .locator(".row")
      .filter({ has: page.getByText(key, { exact: true }) });
    const edit = row.getByRole("button", { name: "Edit", exact: true });
    const remove = (choice: string) =>
      page
        .getByRole("group", { name: choice, exact: true })
        .getByRole("button", { name: "Remove", exact: true });
    const save = page.getByRole("button", { name: "Save field" });
    await edit.click();
    await remove("Obsolete").click();
    await save.click();
    await expectEditorClosed(page);
    await edit.click();
    await remove("Gloss").click();
    await save.click();
    await expect(page.getByRole("alert")).toContainText(
      "still used by 1 filament",
    );
    expect(
      (await definitions(request, "filament")).find((f) => f.key === key)
        ?.choices,
    ).toEqual(["Gloss", "Matte"]);
  } finally {
    if (id !== undefined) await request.delete("/api/v1/filament/" + id);
    await deleteField(request, "filament", key);
  }
});
