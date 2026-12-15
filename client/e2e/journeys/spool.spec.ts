import { APP_BASE_URL } from "../constants";
import { expect, test } from "../fixtures";
import { atPath, saveAndGetId, saveButton } from "../helpers";

// Spool journey. A filament is seeded through the API so the UI test focuses on the
// spool create form (searchable filament Select + weight entry), show, edit, adjust
// and archive.

async function seedFilament(
  request: import("@playwright/test").APIRequestContext,
): Promise<{ id: number; name: string }> {
  const name = `Seed ${Date.now()}`;
  const res = await request.post(`${APP_BASE_URL}/api/v1/filament`, {
    data: { name, density: 1.24, diameter: 1.75, weight: 1000 },
  });
  expect(res.ok()).toBeTruthy();
  return { id: (await res.json()).id, name };
}

test.describe("spool journey", () => {
  test("create (select filament) → show → edit", async ({ page, request }) => {
    const filament = await seedFilament(request);

    await page.goto(`${APP_BASE_URL}/spool/create`);
    await expect(page).toHaveURL(atPath("/spool/create"));

    // Searchable filament Select: open, type the seeded name, pick the antd option.
    const filamentSelect = page.getByLabel("Filament");
    await filamentSelect.click();
    await filamentSelect.pressSequentially(filament.name);
    await page.locator(".ant-select-item-option").filter({ hasText: filament.name }).first().click();

    // used_weight defaults to 0 and initial_weight auto-fills from the filament, so a
    // comment is enough to make an identifiable, editable spool.
    await page.getByLabel("Comment").fill("e2e spool");

    const id = await saveAndGetId(page, "spool");
    await expect(page).toHaveURL(atPath("/spool"));

    // Show — the linked filament name is rendered
    await page.goto(`${APP_BASE_URL}/spool/show/${id}`);
    await expect(page.getByText(filament.name, { exact: false }).first()).toBeVisible();

    // Edit → change the comment
    await page.getByRole("button", { name: "Edit" }).first().click();
    await expect(page).toHaveURL(atPath(`/spool/edit/${id}`));
    await page.getByLabel("Comment").fill("e2e spool edited");
    await saveButton(page).click();
    await expect(page).toHaveURL(atPath("/spool"));
  });

  test("clone preserves spool packaging overrides and clearing restores inheritance", async ({ page, request }) => {
    const filament = await seedFilament(request);
    await request.patch(`${APP_BASE_URL}/api/v1/filament/${filament.id}`, {
      data: { article_number: "DEFAULT-1000", spool_type: "plastic" },
    });
    const api = `${APP_BASE_URL}/api/v1/spool`;
    const seed = await request.post(api, {
      data: { filament_id: filament.id, article_number: "SKU-0250", spool_type: "cardboard" },
    });
    const original = await seed.json();

    await page.goto(`${APP_BASE_URL}/spool/clone/${original.id}`);
    await expect(page.getByLabel("Article Number")).toHaveValue("SKU-0250");
    const id = await saveAndGetId(page, "spool");
    expect(await (await request.get(`${api}/${id}`)).json()).toMatchObject({
      article_number: "SKU-0250",
      spool_type: "cardboard",
    });

    await page.goto(`${APP_BASE_URL}/spool/edit/${id}`);
    await expect(page.getByLabel("Article Number")).toHaveValue("SKU-0250");
    await page.getByLabel("Article Number").fill("");
    const material = page.locator(".ant-select").filter({ has: page.getByRole("combobox", { name: "Spool Type" }) });
    await material.hover();
    await material.locator(".ant-select-clear").click();
    const [patch] = await Promise.all([
      page.waitForResponse((r) => r.url() === `${api}/${id}` && r.request().method() === "PATCH"),
      saveButton(page).click(),
    ]);
    expect(patch.request().postDataJSON()).toMatchObject({ article_number: null, spool_type: null });
    expect(patch.ok()).toBeTruthy();
    await expect(page).toHaveURL(atPath("/spool"));
    const cleared = await (await request.get(`${api}/${id}`)).json();
    expect(cleared).not.toHaveProperty("article_number");
    expect(cleared).not.toHaveProperty("spool_type");

    await page.goto(`${APP_BASE_URL}/spool/clone/${id}`);
    const inheritedId = await saveAndGetId(page, "spool");
    const inherited = await (await request.get(`${api}/${inheritedId}`)).json();
    expect(inherited).not.toHaveProperty("article_number");
    expect(inherited).not.toHaveProperty("spool_type");
  });

  test("create multiple spools via the quantity stepper", async ({ page, request }) => {
    const filament = await seedFilament(request);

    await page.goto(`${APP_BASE_URL}/spool/create`);
    const filamentSelect = page.getByLabel("Filament");
    await filamentSelect.click();
    await filamentSelect.pressSequentially(filament.name);
    await page.locator(".ant-select-item-option").filter({ hasText: filament.name }).first().click();

    // Bump the quantity to 3 with the + stepper (the button right after the
    // quantity input's antd wrapper), then create the batch.
    const plus = page.locator(".ant-input-number:has(#qty-input) + button");
    await plus.click();
    await plus.click();
    await expect(page.locator("#qty-input")).toHaveValue("3");

    let posts = 0;
    page.on("response", (r) => {
      if (/\/api\/v1\/spool$/.test(r.url()) && r.request().method() === "POST") posts += 1;
    });
    await page
      .locator("button")
      .filter({ hasText: /^Save$/ })
      .click();
    await expect(page).toHaveURL(atPath("/spool"));
    // The batch fires one create per unit; they settle just after the redirect.
    await expect.poll(() => posts, { timeout: 10_000 }).toBeGreaterThanOrEqual(3);
  });

  test("editing the tare in Classic corrects an earlier gross measurement", async ({ page, request }) => {
    const filament = await seedFilament(request);
    const seed = await request.post(`${APP_BASE_URL}/api/v1/spool`, {
      data: { filament_id: filament.id, spool_weight: 100 },
    });
    expect(seed.ok()).toBeTruthy();
    const { id } = await seed.json();
    const api = `${APP_BASE_URL}/api/v1/spool/${id}`;
    // Test a spool that inherits its initial weight from the filament.
    expect((await request.patch(api, { data: { initial_weight: null } })).ok()).toBeTruthy();
    expect((await request.put(`${api}/measure`, { data: { weight: 800 } })).ok()).toBeTruthy();

    await page.goto(`${APP_BASE_URL}/spool/edit/${id}`);
    const tare = page.getByRole("spinbutton", { name: "Empty Weight" });
    await expect(tare).toHaveValue(/100/);
    await tare.fill("150");
    const [patch] = await Promise.all([
      page.waitForResponse((r) => r.url() === api && r.request().method() === "PATCH"),
      saveButton(page).click(),
    ]);
    expect(patch.request().postDataJSON()).not.toHaveProperty("used_weight");
    expect(patch.request().postDataJSON()).not.toHaveProperty("initial_weight");
    expect(patch.ok()).toBeTruthy();
    expect(await patch.json()).toMatchObject({ remaining_weight: 650, spool_weight: 150 });
  });

  test("changing the initial weight preserves the displayed remaining weight", async ({ page, request }) => {
    const filament = await seedFilament(request);
    const seed = await request.post(`${APP_BASE_URL}/api/v1/spool`, {
      data: { filament_id: filament.id, initial_weight: 1000, used_weight: 300 },
    });
    expect(seed.ok()).toBeTruthy();
    const { id } = await seed.json();
    const api = `${APP_BASE_URL}/api/v1/spool/${id}`;
    await page.goto(`${APP_BASE_URL}/spool/edit/${id}`);
    await page.locator(".ant-radio-button-wrapper").filter({ hasText: "Remaining Weight" }).click();
    await page.getByRole("spinbutton", { name: "Initial Weight" }).fill("900");
    const [patch] = await Promise.all([
      page.waitForResponse((r) => r.url() === api && r.request().method() === "PATCH"),
      saveButton(page).click(),
    ]);
    expect(patch.ok()).toBeTruthy();
    expect(await patch.json()).toMatchObject({ initial_weight: 900, used_weight: 200, remaining_weight: 700 });
  });

  test("a gross reading survives tare corrections before and after create", async ({ page, request }) => {
    // Filament with a known net + spool weight so Measured mode is enabled and gross is predictable.
    const name = `Meas ${Date.now()}`;
    const res = await request.post(`${APP_BASE_URL}/api/v1/filament`, {
      data: { name, density: 1.24, diameter: 1.75, weight: 1000, spool_weight: 200 },
    });
    expect(res.ok()).toBeTruthy();

    await page.goto(`${APP_BASE_URL}/spool/create`);
    const filamentSelect = page.getByLabel("Filament");
    await filamentSelect.click();
    await filamentSelect.pressSequentially(name);
    await page.locator(".ant-select-item-option").filter({ hasText: name }).first().click();

    // Enter a measured (gross) weight of 800 g. With gross 1200 (1000 + 200) that means used = 400.
    // The weight-mode radios/inputs have no form `name`, so target them structurally.
    await page.locator(".ant-radio-button-wrapper").filter({ hasText: "Measured Weight" }).click();
    const measured = page
      .locator(".ant-form-item")
      .filter({ has: page.locator(".ant-form-item-label", { hasText: "Measured Weight" }) })
      .getByRole("spinbutton");
    await measured.fill("800");

    // Now correct the empty-spool weight to 300. The scale still read 800, so the measured field must
    // STILL show 800 (previously it drifted to 900 because used_weight was held fixed) — #66.
    await page.getByRole("spinbutton", { name: "Empty Weight" }).fill("300");
    await expect(measured).toHaveValue(/800/);

    const [saved] = await Promise.all([
      page.waitForResponse((r) => /\/api\/v1\/spool$/.test(r.url()) && r.request().method() === "POST"),
      saveButton(page).click(),
    ]);
    const payload = saved.request().postDataJSON();
    expect(payload).toMatchObject({ measured_weight: 800, spool_weight: 300 });
    expect(payload).not.toHaveProperty("used_weight");
    expect(payload).not.toHaveProperty("remaining_weight");
    expect(saved.ok()).toBeTruthy();
    const spool = await saved.json();
    expect(spool).toMatchObject({ used_weight: 500, remaining_weight: 500 });
    expect(spool).not.toHaveProperty("first_used");
    expect(spool).not.toHaveProperty("last_used");

    const url = `${APP_BASE_URL}/api/v1/spool/${spool.id}`;
    const events = await request.get(`${url}/events`);
    await expect(events).toBeOK();
    expect(await events.json()).toMatchObject([{ event_type: "measure", measured_weight: 800, delta: 0 }]);

    await page.goto(`${APP_BASE_URL}/spool/edit/${spool.id}`);
    const tare = page.getByRole("spinbutton", { name: "Empty Weight" });
    await expect(tare).toHaveValue(/300/);
    await tare.fill("250");
    const [corrected] = await Promise.all([
      page.waitForResponse((r) => r.url() === url && r.request().method() === "PATCH"),
      saveButton(page).click(),
    ]);
    expect(corrected.request().postDataJSON()).not.toHaveProperty("used_weight");
    expect(corrected.ok()).toBeTruthy();
    expect(await corrected.json()).toMatchObject({ used_weight: 450, remaining_weight: 550 });
  });

  test("shows sibling spools of the same filament on the show page (#100)", async ({ page, request }) => {
    const filament = await seedFilament(request);
    // Two spools of the SAME filament.
    const a = await request.post(`${APP_BASE_URL}/api/v1/spool`, {
      data: { filament_id: filament.id, initial_weight: 1000 },
    });
    const b = await request.post(`${APP_BASE_URL}/api/v1/spool`, {
      data: { filament_id: filament.id, initial_weight: 1000, location: "Shelf Z" },
    });
    const aId = (await a.json()).id;
    const bId = (await b.json()).id;

    await page.goto(`${APP_BASE_URL}/spool/show/${aId}`);

    // The sibling section lists spool b (with its location) and links to it, but not spool a itself.
    await expect(page.getByRole("heading", { name: "Other spools of this filament" })).toBeVisible();
    await expect(page.getByRole("link", { name: `#${bId}` })).toBeVisible();
    await expect(page.getByText("Shelf Z")).toBeVisible();
    await expect(page.getByRole("link", { name: `#${aId}` })).toHaveCount(0);
  });

  test("per-spool diameter override round-trips through the create form (#101)", async ({ page, request }) => {
    const filament = await seedFilament(request);

    await page.goto(`${APP_BASE_URL}/spool/create`);
    const filamentSelect = page.getByLabel("Filament");
    await filamentSelect.click();
    await filamentSelect.pressSequentially(filament.name);
    await page.locator(".ant-select-item-option").filter({ hasText: filament.name }).first().click();

    // Enter a measured diameter that differs from the filament's nominal 1.75 mm.
    await page.getByRole("spinbutton", { name: "Diameter" }).fill("1.73");

    const id = await saveAndGetId(page, "spool");
    const got = await request.get(`${APP_BASE_URL}/api/v1/spool/${id}`);
    expect((await got.json()).diameter).toBe(1.73);
  });

  test("filament dropdown shows a colour swatch per option (#126)", async ({ page, request }) => {
    // Seed a coloured filament so its dropdown option renders a swatch.
    const name = `Swatch ${Date.now()}`;
    const res = await request.post(`${APP_BASE_URL}/api/v1/filament`, {
      data: { name, density: 1.24, diameter: 1.75, weight: 1000, color_hex: "FF0000" },
    });
    expect(res.ok()).toBeTruthy();

    await page.goto(`${APP_BASE_URL}/spool/create`);
    const filamentSelect = page.getByLabel("Filament");
    await filamentSelect.click();
    await filamentSelect.pressSequentially(name);
    // The matching option row renders a SpoolIcon swatch alongside the label (#126).
    const option = page.locator(".ant-select-item-option").filter({ hasText: name }).first();
    await expect(option.locator(".spool-icon")).toBeVisible();
  });

  test("adjust filament usage → archive", async ({ page, request }) => {
    const filament = await seedFilament(request);
    const spoolRes = await request.post(`${APP_BASE_URL}/api/v1/spool`, {
      data: { filament_id: filament.id, initial_weight: 1000, used_weight: 200 },
    });
    const spoolId = (await spoolRes.json()).id;

    await page.goto(`${APP_BASE_URL}/spool/show/${spoolId}`);

    // Adjust: open the modal, consume 100 g by weight, submit → PUT /use.
    await page.getByRole("button", { name: /Adjust Spool Filament/ }).click();
    const modal = page.locator(".ant-modal-content");
    await expect(modal.getByText("Adjust Spool Filament").first()).toBeVisible();
    await modal.getByText("Weight", { exact: true }).click();
    await modal.getByLabel("Consume Amount").fill("100");
    const [useRes] = await Promise.all([
      page.waitForResponse((r) => /\/spool\/\d+\/use$/.test(r.url()) && r.request().method() === "PUT"),
      page.getByRole("button", { name: "OK" }).click(),
    ]);
    expect(useRes.ok()).toBeTruthy();

    // Archive: header button → confirm dialog (remaining > 0) → PATCH archived=true.
    await page
      .locator("button")
      .filter({ hasText: /^Archive$/ })
      .click();
    const [archiveRes] = await Promise.all([
      page.waitForResponse((r) => /\/spool\/\d+$/.test(r.url()) && r.request().method() === "PATCH"),
      page.locator(".ant-modal-confirm .ant-btn-primary").click(),
    ]);
    expect(archiveRes.ok()).toBeTruthy();
    // The header now offers to unarchive.
    await expect(page.locator("button").filter({ hasText: /^Unarchive$/ })).toBeVisible();
  });

  test("sibling-spools button opens the list filtered to the same filament", async ({ page, request }) => {
    // Two spools of one filament, one of another: the button must land on a list that
    // shows exactly the siblings, proving the URL-hash filter handoff works end-to-end.
    const filament = await seedFilament(request);
    const other = await seedFilament(request);
    const mkSpool = async (filamentId: number) => {
      const res = await request.post(`${APP_BASE_URL}/api/v1/spool`, {
        data: { filament_id: filamentId, initial_weight: 1000 },
      });
      expect(res.ok()).toBeTruthy();
      return (await res.json()).id as number;
    };
    const spoolA = await mkSpool(filament.id);
    await mkSpool(filament.id);
    await mkSpool(other.id);

    await page.goto(`${APP_BASE_URL}/spool/show/${spoolA}`);
    await page.getByRole("button", { name: "Sibling spools" }).click();
    await expect(page).toHaveURL(/\/spool#filters=/);

    // Exactly the two spools of the shown spool's filament, and none of the other's.
    await expect(page.locator("tbody tr.ant-table-row")).toHaveCount(2);
    await expect(page.locator("tbody tr.ant-table-row").filter({ hasText: filament.name })).toHaveCount(2);
    await expect(page.locator("tbody tr.ant-table-row").filter({ hasText: other.name })).toHaveCount(0);
  });
});
