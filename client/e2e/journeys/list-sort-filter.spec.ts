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
    dropdown.locator(".ant-dropdown-menu-item").filter({ hasText: filaments[index].name });
  const checked = (index: number) => option(index).locator(".ant-checkbox-checked");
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

  await openMenu("Filament");
  await option(0).click();
  await expect(checked(0)).toBeVisible();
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
