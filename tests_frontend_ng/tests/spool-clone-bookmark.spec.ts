import { randomBytes } from "node:crypto";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { post, unique } from "./helpers";

const SPOOLS = "/api/v1/spool";
const FILAMENTS = "/api/v1/filament";
const VENDORS = "/api/v1/vendor";
const PRINTERS = "/api/v1/printer";

function addSpools(page: Page) {
  return page.getByRole("dialog", { name: "Clone Spool", exact: true });
}

function input(dialog: Locator, field: string) {
  return dialog.locator(`[data-field="${field}"] input`);
}

function saveSpool(page: Page, dialog: Locator) {
  return Promise.all([
    page.waitForResponse(
      (res) =>
        res.request().method() === "POST" &&
        new URL(res.url()).pathname === SPOOLS,
    ),
    dialog.getByRole("button", { name: "Add 1 spool", exact: true }).click(),
  ]);
}

test("a spool clone bookmark creates one full spool from an archived, partly used spool", async ({
  page,
  request,
}) => {
  const fieldKey = unique("clone_note").replaceAll("-", "_");
  const fieldName = unique("Spool clone note");
  const fieldUrl = `/api/v1/field/spool/${fieldKey}`;
  await expect(
    await request.post(fieldUrl, {
      data: {
        name: fieldName,
        field_type: "text",
        default_value: JSON.stringify("New spool default"),
      },
    }),
  ).toBeOK();

  let printerId: number | undefined;
  let filamentId: number | undefined;
  try {
    const printer = await post(request, "/printer", {
      name: unique("Clone Bench Printer"),
    });
    printerId = printer.id;
    const filament = await post(request, "/filament", {
      name: unique("Spool clone filament"),
      material: "PLA",
      density: 1.24,
      diameter: 1.75,
      weight: 1000,
      spool_weight: 180,
      price: 22,
      article_number: "FILAMENT-1000",
      spool_type: "plastic",
    });
    filamentId = filament.id;
    const note = "Kept with this packaging";
    const copied = {
      initial_weight: 750,
      spool_weight: 0,
      price: 0,
      location: unique("Clone Shelf"),
      lot_nr: "0007-A",
      article_number: "PACKAGE-0750",
      spool_type: "metal",
      unmounted_refill: true,
      reusable_spool: false,
      comment: "The note attached to the original spool",
      diameter: 1.73,
      extra: { [fieldKey]: JSON.stringify(note) },
    };
    const source = await post(request, "/spool", {
      ...copied,
      filament_id: filament.id,
      printer_id: printer.id,
    });
    const sourceUrl = `${SPOOLS}/${source.id}`;
    await expect(
      await request.put(`${sourceUrl}/use`, { data: { use_weight: 125 } }),
    ).toBeOK();
    const uid = ("04" + randomBytes(6).toString("hex")).toUpperCase();
    await expect(
      await request.post(`${sourceUrl}/tag`, { data: { uid, format: "ntag" } }),
    ).toBeOK();
    await expect(
      await request.patch(sourceUrl, {
        data: { archived: true, label_printed_at: "2026-01-02T09:00:00Z" },
      }),
    ).toBeOK();
    const original = await request.get(sourceUrl);
    await expect(original).toBeOK();
    const snapshot = await original.json();
    expect(snapshot).toMatchObject({
      ...copied,
      archived: true,
      used_weight: 125,
      remaining_weight: 625,
      printer: { id: printer.id },
      tags: [{ uid }],
      first_used: expect.any(String),
      last_used: expect.any(String),
      label_printed_at: expect.any(String),
    });

    const writes: string[] = [];
    page.on("request", (req) => {
      const path = new URL(req.url()).pathname;
      if (
        /^\/api\/v1\/(spool|filament|vendor|printer|tag)(\/|$)/.test(path) &&
        !path.endsWith("/similar") &&
        ["POST", "PUT", "PATCH", "DELETE"].includes(req.method())
      ) {
        writes.push(`${req.method()} ${path}`);
      }
    });

    const bookmark = `/spool/clone/${source.id}`;
    const dialog = addSpools(page);
    await page.goto(bookmark);
    await expect(dialog).toContainText(filament.name);
    await expect
      .poll(() => {
        const url = new URL(page.url());
        return [
          url.pathname,
          url.searchParams.has("create"),
          url.searchParams.has("clone"),
        ];
      })
      .toEqual(["/", false, false]);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await page.reload();
    await expect(page.getByRole("main")).toBeVisible();
    await expect(dialog).toBeHidden();
    expect(writes).toEqual([]);

    await page.goto("/home");
    await expect(page.getByRole("main")).toBeVisible();
    await page.evaluate((href) => {
      const link = document.createElement("a");
      link.href = href;
      link.textContent = "Clone from home";
      document.querySelector("main")!.prepend(link);
    }, bookmark);
    await page
      .getByRole("link", { name: "Clone from home", exact: true })
      .click();
    await expect(dialog).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(/\/home$/);
    await expect(dialog).toBeHidden();
    await page.goForward();
    await expect(page).toHaveURL(/\?view=spools$/);
    await expect(dialog).toBeHidden();
    expect(writes).toEqual([]);

    await page.evaluate((href) => {
      const link = document.createElement("a");
      link.href = href;
      link.textContent = "Saved spool clone link";
      document.body.append(link);
    }, bookmark);
    await page
      .getByRole("link", { name: "Saved spool clone link", exact: true })
      .click();
    await expect(dialog).toContainText(filament.name);
    await expect(input(dialog, "count")).toBeHidden();
    await expect(input(dialog, "netWeight")).toHaveValue("750");
    await expect(input(dialog, "spoolWeight")).toHaveValue("0");
    await expect(input(dialog, "price")).toHaveValue("0");
    await expect(input(dialog, "spoolDiameter")).toHaveValue("1.73");
    await expect(
      dialog.getByRole("button", { name: "Full", exact: true }),
    ).toBeVisible();
    await expect(input(dialog, "fillWeight")).toHaveCount(0);
    await expect(
      dialog.getByRole("textbox", { name: "Lot Nr", exact: true }),
    ).toHaveValue(copied.lot_nr);
    await expect(dialog.getByPlaceholder("e.g. Shelf A")).toHaveValue(
      copied.location,
    );
    await expect(
      dialog.getByRole("textbox", { name: "Package article number" }),
    ).toHaveValue(copied.article_number);
    await expect(
      dialog.getByRole("combobox", { name: "Spool material", exact: true }),
    ).toHaveValue(copied.spool_type);
    await expect(
      dialog.getByRole("combobox", { name: "Unmounted refill", exact: true }),
    ).toHaveValue("true");
    await expect(
      dialog.getByRole("combobox", { name: "Reusable spool", exact: true }),
    ).toHaveValue("false");
    await expect(
      dialog.getByRole("combobox", { name: /^Printer/ }),
    ).toHaveValue("");
    await expect(
      dialog.getByRole("textbox", { name: "Comment", exact: true }),
    ).toHaveValue(copied.comment);
    await expect(
      dialog.getByRole("textbox", { name: fieldName, exact: true }),
    ).toHaveValue(note);

    const [response] = await saveSpool(page, dialog);
    expect(response.ok()).toBe(true);
    const payload = response.request().postDataJSON();
    expect(payload).toMatchObject(copied);
    expect(String(payload.filament_id)).toBe(String(filament.id));
    for (const field of [
      "id",
      "registered",
      "tags",
      "first_used",
      "last_used",
      "label_printed_at",
      "remaining_weight",
      "used_weight",
      "measured_weight",
    ]) {
      expect(payload).not.toHaveProperty(field);
    }

    const copy = await response.json();
    expect(copy.id).not.toBe(source.id);
    expect(copy).toMatchObject({
      ...copied,
      filament: { id: filament.id },
      archived: false,
      remaining_weight: 750,
      used_weight: 0,
      tags: [],
    });
    for (const field of [
      "first_used",
      "last_used",
      "label_printed_at",
      "printer",
    ]) {
      expect(copy).not.toHaveProperty(field);
    }
    await expect(dialog).toBeHidden();
    expect(writes).toEqual([`POST ${SPOOLS}`]);
    const results = await request.get(SPOOLS, {
      params: { "filament.id": filament.id, allow_archived: true },
    });
    await expect(results).toBeOK();
    expect(
      (await results.json()).map((spool: { id: number }) => spool.id).sort(),
    ).toEqual([source.id, copy.id].sort());
    const unchanged = await request.get(sourceUrl);
    await expect(unchanged).toBeOK();
    expect(await unchanged.json()).toEqual(snapshot);
  } finally {
    await page.close();
    if (filamentId !== undefined) {
      await expect(
        await request.delete(`${FILAMENTS}/${filamentId}?cascade=true`),
      ).toBeOK();
    }
    if (printerId !== undefined)
      await expect(await request.delete(`${PRINTERS}/${printerId}`)).toBeOK();
    await expect(await request.delete(fieldUrl)).toBeOK();
  }
});

for (const initialWeight of [undefined, 0]) {
  test(`a spool clone keeps ${initialWeight === 0 ? "zero" : "blank"} initial weight and other unset values`, async ({
    page,
    request,
  }) => {
    const filament = await post(request, "/filament", {
      name: unique("Spool clone with unset weights"),
      material: "PLA",
      density: 1.24,
      diameter: 1.75,
      price: 22,
    });
    try {
      const source = await post(request, "/spool", {
        filament_id: filament.id,
        initial_weight: initialWeight,
      });
      await page.goto(`/spool/clone/${source.id}`);
      const dialog = addSpools(page);
      await expect(dialog).toContainText(filament.name);
      await expect(input(dialog, "netWeight")).toHaveValue(
        initialWeight?.toString() ?? "",
      );
      for (const field of ["spoolWeight", "price", "spoolDiameter"]) {
        await expect(input(dialog, field)).toHaveValue("");
      }
      const [response] = await saveSpool(page, dialog);
      expect(response.ok()).toBe(true);
      const payload = response.request().postDataJSON();
      const copy = await response.json();
      expect(copy.id).not.toBe(source.id);
      expect(copy.filament.id).toBe(filament.id);
      for (const data of [payload, copy]) {
        if (initialWeight === 0)
          expect(data).toHaveProperty("initial_weight", 0);
        else expect(data).not.toHaveProperty("initial_weight");
        for (const field of [
          "spool_weight",
          "price",
          "diameter",
          "unmounted_refill",
          "reusable_spool",
        ]) {
          expect(data).not.toHaveProperty(field);
        }
      }
      await expect(dialog).toBeHidden();
    } finally {
      await page.close();
      await expect(
        await request.delete(`${FILAMENTS}/${filament.id}?cascade=true`),
      ).toBeOK();
    }
  });
}

test("an unavailable spool bookmark opens no picker", async ({ page }) => {
  const id = "9223372036854775807";
  const paths: string[] = [];
  await page.route(/\/api\/v1\/spool\/\d+$/, (route) => {
    paths.push(new URL(route.request().url()).pathname);
    return route.fulfill({ status: 404, json: { message: "No such spool" } });
  });
  await page.goto(`/spool/clone/${id}`);
  await expect(
    page.getByText("Could not load the spool to copy.", { exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(paths).toEqual([`${SPOOLS}/${id}`]);
});

test("a measured spool copy uses a later manufacturer tare", async ({
  page,
  request,
}) => {
  const vendor = await post(request, "/vendor", {
    name: unique("Clone tare supplier"),
  });
  let filamentId: number | undefined;
  try {
    const filament = await post(request, "/filament", {
      name: unique("Clone with inherited tare"),
      vendor_id: vendor.id,
      material: "PLA",
      density: 1.24,
      diameter: 1.75,
      weight: 1000,
    });
    filamentId = filament.id;
    const source = await post(request, "/spool", { filament_id: filamentId });
    expect(source).not.toHaveProperty("spool_weight");
    expect(source.filament).not.toHaveProperty("spool_weight");
    await expect(
      await request.patch(`${VENDORS}/${vendor.id}`, {
        data: { empty_spool_weight: 200 },
      }),
    ).toBeOK();

    await page.goto(`/spool/clone/${source.id}`);
    const dialog = addSpools(page);
    await expect(input(dialog, "spoolWeight")).toHaveValue("");
    await dialog.getByRole("button", { name: "Used Weight", exact: true }).click();
    await input(dialog, "fillWeight").fill("600");
    await dialog
      .getByRole("button", { name: "Measured Weight", exact: true })
      .click();
    await expect(input(dialog, "fillWeight")).toHaveValue("");
    await input(dialog, "fillWeight").fill("800");
    const [saved] = await saveSpool(page, dialog);
    expect(saved.ok()).toBe(true);
    const payload = saved.request().postDataJSON();
    expect(payload).toMatchObject({ measured_weight: 800 });
    for (const field of ["spool_weight", "used_weight", "remaining_weight"]) {
      expect(payload).not.toHaveProperty(field);
    }
    const copy = await saved.json();
    expect(copy).toMatchObject({
      used_weight: 400,
      remaining_weight: 600,
    });
    const events = await request.get(`${SPOOLS}/${copy.id}/events`);
    await expect(events).toBeOK();
    expect(await events.json()).toMatchObject([
      { event_type: "measure", measured_weight: 800, delta: 0 },
    ]);
    await page.goto(`/spool/edit/${copy.id}`);
    const tare = page.getByRole("textbox", { name: "Spool Weight", exact: true });
    await tare.fill("300");
    const [corrected] = await Promise.all([
      page.waitForResponse(
        (r) => new URL(r.url()).pathname === `${SPOOLS}/${copy.id}` && r.request().method() === "PATCH",
      ),
      tare.press("Tab"),
    ]);
    expect(corrected.request().postDataJSON()).not.toHaveProperty("used_weight");
    expect(corrected.ok()).toBeTruthy();
    expect(await corrected.json()).toMatchObject({ remaining_weight: 500 });
  } finally {
    await page.close();
    if (filamentId !== undefined) {
      await expect(
        await request.delete(`${FILAMENTS}/${filamentId}?cascade=true`),
      ).toBeOK();
    }
    await expect(await request.delete(`${VENDORS}/${vendor.id}`)).toBeOK();
  }
});

test("a lost creation response leaves the spool clone unconfirmed", async ({
  page,
  request,
}) => {
  const filament = await post(request, "/filament", {
    name: unique("Spool with an unconfirmed copy"),
    material: "PLA",
    density: 1.24,
    diameter: 1.75,
  });
  try {
    const source = await post(request, "/spool", {
      filament_id: filament.id,
      initial_weight: 750,
    });
    const other = await post(request, "/spool", {
      filament_id: filament.id,
      initial_weight: 1000,
    });
    await page.goto(`/spool/clone/${source.id}`);
    const dialog = addSpools(page);
    await expect(input(dialog, "netWeight")).toHaveValue("750");
    let attempts = 0;
    await page.route(`**${SPOOLS}`, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      attempts++;
      expect((await route.fetch()).ok()).toBe(true);
      return route.abort();
    });
    const submit = dialog.getByRole("button", {
      name: "Add 1 spool",
      exact: true,
    });
    await submit.click();
    await expect(dialog.getByRole("alert")).toContainText(
      "Could not confirm the copy",
    );
    await expect(submit).toBeDisabled();
    await expect(input(dialog, "netWeight")).toHaveValue("750");
    expect(attempts).toBe(1);
    const rows = await request.get(SPOOLS, {
      params: { "filament.id": filament.id },
    });
    await expect(rows).toBeOK();
    expect(await rows.json()).toHaveLength(3);

    await page.evaluate((href) => {
      const link = document.createElement("a");
      link.href = href;
      link.id = "next-clone-bookmark";
      document.body.append(link);
      link.click();
    }, `/spool/clone/${other.id}`);
    await expect(input(dialog, "netWeight")).toHaveValue("1000");
    await expect(submit).toBeEnabled();
    await expect(dialog.getByRole("alert")).toHaveCount(0);
  } finally {
    await page.close();
    await expect(
      await request.delete(`${FILAMENTS}/${filament.id}?cascade=true`),
    ).toBeOK();
  }
});
