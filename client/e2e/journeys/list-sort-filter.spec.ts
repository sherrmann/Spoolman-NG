import type { Route } from "@playwright/test";
import { APP_BASE_URL } from "../constants";
import { expect, test } from "../fixtures";

// Spool-list sort + filter journey (TESTING_STRATEGY "Remaining"). The journey
// suite shares one backend DB, so every assertion is scoped to spools seeded with
// a unique material; sorting asserts relative order of the seeded ids only.

test.describe("spool list sort and filter", () => {
  test("filter by material, then sort by id in both directions", async ({ page, request }) => {
    const material = `E2EMAT${Date.now()}`;
    const fil = await (
      await request.post(`${APP_BASE_URL}/api/v1/filament`, {
        data: { name: `List ${Date.now()}`, material, density: 1.24, diameter: 1.75, weight: 1000 },
      })
    ).json();
    const ids: number[] = [];
    for (let i = 0; i < 3; i++) {
      const spool = await (
        await request.post(`${APP_BASE_URL}/api/v1/spool`, { data: { filament_id: fil.id } })
      ).json();
      ids.push(spool.id as number);
    }

    await page.goto(`${APP_BASE_URL}/spool`);
    await expect(page.getByRole("heading", { name: "Spools" })).toBeVisible();
    await page.getByRole("button", { name: "Clear Filters" }).click();

    // Applying the material filter through antd's dropdown is timing-sensitive: its option list
    // refetches as the dropdown opens (Material is an enumerated checkbox filter), and a checkbox or
    // OK click landing during that re-render can be dropped — leaving an EMPTY filter. That surfaced
    // as two different CI flakes: a lingering pre-filter row, or an OK that never fires the filtered
    // request (waitForResponse then hangs). Retry the whole open→check→OK until the server actually
    // returns the filtered list — its URL carries the unique per-run material value, so a match here
    // proves the filter was applied, not merely that some spool GET happened.
    await expect(async () => {
      await page.locator("th", { hasText: "Material" }).locator(".ant-table-filter-trigger").first().click();
      // antd renders a hidden measure row that duplicates header cells, so take the first visible one.
      const dropdown = page.locator(".ant-table-filter-dropdown:visible");
      const option = dropdown.locator(".ant-dropdown-menu-item").filter({ hasText: material });
      await expect(option).toBeVisible({ timeout: 5000 });
      if ((await option.locator(".ant-checkbox-checked").count()) === 0) {
        await option.click();
      }
      await expect(option.locator(".ant-checkbox-checked")).toBeVisible({ timeout: 2000 });
      await Promise.all([
        page.waitForResponse(
          (r) => r.url().includes("/api/v1/spool") && r.url().includes(material) && r.request().method() === "GET",
          { timeout: 8000 },
        ),
        dropdown.getByRole("button", { name: "OK" }).click(),
      ]);
    }).toPass({ timeout: 30000 });

    // Only the three seeded spools remain, in ascending id order (Clear Filters restored id asc).
    // The ID column is the second cell — the first is the row-selection checkbox column. Poll on the
    // exact seeded id set rather than a bare row count: a slow/duplicate filter refetch could leave a
    // stale row visible for a moment, which a snapshot count raced (observed as a CI flake). Polling
    // waits for the filtered list to settle to exactly these ids.
    const firstCol = page.locator(".ant-table-tbody tr.ant-table-row td:nth-child(2)");
    const rowIds = async () => (await firstCol.allInnerTexts()).map((t) => Number(t));
    await expect.poll(rowIds, { timeout: 15000 }).toEqual([...ids].sort((a, b) => a - b));

    // Sort by ID descending (default restored by Clear Filters is id asc).
    await page.locator("th", { hasText: /^ID/ }).locator(".ant-table-column-sorters").first().click();
    await expect.poll(rowIds, { timeout: 15000 }).toEqual([...ids].sort((a, b) => b - a));
  });
});

test("keeps filament selection in both name menus until changes are confirmed", async ({ page, request }) => {
  const seed = Date.now();
  const filaments = await Promise.all(
    ["First", "Second"].map(async (label) => {
      const name = `E2E ${label} ${seed}`;
      const filament = await request.post(`${APP_BASE_URL}/api/v1/filament`, {
        data: { name, material: "PETG", density: 1.24, diameter: 1.75, weight: 1000 },
      });
      expect(filament.ok()).toBeTruthy();
      const { id } = (await filament.json()) as { id: number };
      const spool = await request.post(`${APP_BASE_URL}/api/v1/spool`, { data: { filament_id: id } });
      expect(spool.ok()).toBeTruthy();
      const { id: spoolId } = (await spool.json()) as { id: number };
      return { id, name, spoolId };
    }),
  );
  await page.goto(`${APP_BASE_URL}/spool`);
  const cells = page.locator(".ant-table-tbody tr.ant-table-row td:nth-child(2)");
  const rowIds = async () => (await cells.allInnerTexts()).map(Number);
  await expect(cells.first()).toBeVisible();
  const initialRows = await rowIds();
  await page.getByRole("button", { name: /Columns/ }).click();
  await page.getByRole("checkbox", { name: "Name", exact: true }).check();
  const search = page.getByPlaceholder("Search", { exact: true });
  await search.click();

  const dropdown = page.locator(".ant-table-filter-dropdown:visible");
  const trigger = (name: "Filament" | "Name") => {
    const heading = page.getByRole("columnheader", { name: new RegExp(`^${name}(?: filter)?$`, "i") });
    return heading.locator(".ant-table-filter-trigger").first();
  };
  const openMenu = async (name: "Filament" | "Name") => {
    // The preceding Ant popup can remain visible while it animates out.
    await expect(dropdown).toHaveCount(0);
    await trigger(name).click();
    await expect(dropdown).toHaveCount(1);
  };
  const option = (index: number) =>
    dropdown.locator(".ant-dropdown-menu-item, [role=menuitemcheckbox]").filter({ hasText: filaments[index].name });
  const checked = (index: number) =>
    option(index)
      .locator(".ant-checkbox-checked")
      .or(option(index).and(page.locator('[aria-checked="true"]')));
  const ok = dropdown.getByRole("button", { name: "OK", exact: true });
  const reset = dropdown.getByRole("button", { name: "Reset", exact: true });
  const confirmIds = async (ids: number[]) => {
    const query = page.waitForResponse((response) => {
      const url = new URL(response.url());
      if (!response.ok() || url.pathname !== "/api/v1/spool") return false;
      const idsParam = url.searchParams.get("filament.id");
      const selected =
        idsParam
          ?.split(",")
          .map(Number)
          .sort((a, b) => a - b) ?? [];
      return selected.join(",") === [...ids].sort((a, b) => a - b).join(",");
    });
    const [response] = await Promise.all([query, ok.click()]);
    const rows = (await response.json()) as { filament: { id: number } }[];
    expect(rows.map((row) => row.filament.id).sort((a, b) => a - b)).toEqual([...ids].sort((a, b) => a - b));
    // Wait for the new rows and for the closed popup to finish animating.
    const shownIds = filaments.filter((filament) => ids.includes(filament.id)).map((filament) => filament.spoolId);
    await expect.poll(rowIds).toEqual(shownIds.sort((a, b) => a - b));
    await expect(dropdown).toHaveCount(0);
  };

  // Open once to populate the options, then hold the next open's refetch while editing.
  await openMenu("Filament");
  await expect(option(0)).toBeVisible();
  await search.click();
  const catalogueResponse = await request.get(`${APP_BASE_URL}/api/v1/filament`);
  expect(catalogueResponse.ok()).toBeTruthy();
  const catalogue = (await catalogueResponse.json()) as { id: number; name?: string }[];
  const addedName = `E2E added catalogue option ${seed}`;
  const releaseCatalogue = Promise.withResolvers<void>();
  const isCatalogue = (url: URL) => url.pathname === "/api/v1/filament" && url.search === "";
  const delayedCatalogue = async (route: Route) => {
    await releaseCatalogue.promise;
    await route.fulfill({ json: [...catalogue, { id: -1, name: addedName }] });
  };
  await page.route(isCatalogue, delayedCatalogue);
  try {
    await Promise.all([page.waitForRequest((read) => isCatalogue(new URL(read.url()))), openMenu("Filament")]);
    await option(0).click();
    await expect(checked(0)).toBeVisible();
    releaseCatalogue.resolve();
    await expect(dropdown.getByText(addedName, { exact: true })).toBeVisible();
    await expect(checked(0)).toBeVisible();
  } finally {
    releaseCatalogue.resolve();
    await page.unroute(isCatalogue, delayedCatalogue);
  }
  await confirmIds([filaments[0].id]);
  await openMenu("Name");
  await expect(checked(0)).toBeVisible();
  await option(1).click();
  await expect(checked(1)).toBeVisible();
  await search.click();
  await expect(dropdown).toHaveCount(0);
  await openMenu("Name");
  await expect(checked(1)).toBeHidden();
  await expect(checked(0)).toBeVisible();
  await option(1).click();
  await expect(checked(1)).toBeVisible();
  await confirmIds(filaments.map(({ id }) => id));
  await openMenu("Filament");
  await expect(checked(0)).toBeVisible();
  await expect(checked(1)).toBeVisible();
  await expect(reset).toBeEnabled();
  await reset.click();
  await search.click();
  await expect(dropdown).toHaveCount(0);
  await openMenu("Filament");
  await expect(checked(0)).toBeVisible();
  await expect(checked(1)).toBeVisible();
  await reset.click();
  await expect(checked(0)).toHaveCount(0);
  await expect(checked(1)).toHaveCount(0);
  await ok.click();
  await expect(trigger("Filament")).not.toHaveClass(/\bactive\b/);
  await expect(trigger("Name")).not.toHaveClass(/\bactive\b/);
  await expect.poll(rowIds).toEqual(initialRows);
});

test("keyboard users can apply and reset a large filament catalogue", async ({ page, request }) => {
  const filament = await request.post(`${APP_BASE_URL}/api/v1/filament`, {
    data: { name: "First", density: 1.24, diameter: 1.75, weight: 1000 },
  });
  expect(filament.ok()).toBeTruthy();
  const { id } = await filament.json();
  const spool = await request.post(`${APP_BASE_URL}/api/v1/spool`, { data: { filament_id: id } });
  expect(spool.ok()).toBeTruthy();

  // Enlarge the catalogue only. Keep the real table, filtered spool response and ID.
  const catalogue = Array.from({ length: 500 }, (_, i) => ({
    id: id + i,
    name: `Option ${String(i).padStart(3, "0")}`,
  }));
  await page.route("**/api/v1/filament", (route) => route.fulfill({ json: catalogue }));
  await page.goto(`${APP_BASE_URL}/spool`);
  const heading = page.getByRole("columnheader", { name: /^Filament(?: filter)?$/i });
  const dropdown = page.locator(".ant-table-filter-dropdown:visible");
  const choices = dropdown.getByRole("menuitemcheckbox");
  const reset = dropdown.getByRole("button", { name: "Reset", exact: true });
  const ok = dropdown.getByRole("button", { name: "OK", exact: true });
  await heading.press("Alt+ArrowDown");
  await expect(choices).toHaveCount(501);
  // Guard the measured render cost without a machine-dependent time limit.
  // The former menu needed 4,014 descendants for these 501 options.
  expect(await dropdown.locator("*").count()).toBeLessThan(2000);
  await expect(choices.first()).toBeFocused();
  await page.keyboard.press("End");
  await expect(choices.last()).toBeFocused();
  await expect(choices.last()).toHaveText("<empty>");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Space");
  await expect(choices.nth(499)).toBeChecked();
  await page.keyboard.press("Tab");
  await expect(reset).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(choices.nth(499)).not.toBeChecked();
  await page.keyboard.press("Home");
  await page.keyboard.press("Enter");
  await expect(choices.first()).toBeChecked();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await expect(ok).toBeFocused();
  const filtered = page.waitForResponse((r) => new URL(r.url()).searchParams.get("filament.id") === String(id));
  await page.keyboard.press("Enter");
  expect((await filtered).ok()).toBeTruthy();
  await expect(dropdown).toHaveCount(0);
  await expect(page.locator(".ant-table-tbody tr.ant-table-row")).toHaveCount(1);
  await heading.press("Alt+ArrowDown");
  await expect(choices.first()).toBeChecked();
  await reset.click();
  await page.keyboard.press("Escape");
  await expect(dropdown).toHaveCount(0);
  await heading.press("Alt+ArrowDown");
  await expect(choices.first()).toBeChecked();
  await reset.click();
  await expect(reset).toBeDisabled();
  await ok.click();
  await expect(heading.locator(".ant-table-filter-trigger")).not.toHaveClass(/\bactive\b/);
});
