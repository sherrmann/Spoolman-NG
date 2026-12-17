import { APP_BASE_URL } from "../constants";
import { expect, test } from "../fixtures";

// Exercises the spool list's header controls (the biggest list component): archived
// toggle, clear filters, and the columns dropdown.

test.describe("spool list interactions", () => {
  test("keyboard navigation skips the sizing row and the visible headers still work", async ({ page, request }) => {
    const name = `Column sizing ${Date.now()}`;
    const filament = await request.post(`${APP_BASE_URL}/api/v1/filament`, {
      data: { name, material: "PLA", density: 1.24, diameter: 1.75 },
    });
    expect(filament.ok()).toBe(true);
    const { id: filamentId } = await filament.json();
    let spoolId: number | undefined;
    try {
      const spool = await request.post(`${APP_BASE_URL}/api/v1/spool`, { data: { filament_id: filamentId } });
      expect(spool.ok()).toBe(true);
      spoolId = (await spool.json()).id;
      await page.goto(`${APP_BASE_URL}/spool`);
      const search = page.getByPlaceholder(/search/i);
      await search.fill(name);
      await search.press("Enter");
      const rows = page.locator("tbody tr.ant-table-row");
      // The seed can already be visible on the unfiltered page.
      await expect(rows).toHaveCount(1);
      const row = rows.filter({ hasText: name });
      await expect(row).toBeVisible();
      const rowCheckbox = row.getByRole("checkbox");
      for (const width of [1440, 320]) {
        await page.setViewportSize({ width, height: 900 });
        // Tab from the final sortable header to the first real row, past the cloned select-all checkbox.
        await page.locator("thead th[tabindex='0']").last().press("Tab");
        await expect(rowCheckbox).toBeFocused();
        const selectAll = page.getByRole("checkbox", { name: "Select all", exact: true });
        await selectAll.press("Space");
        await expect(rowCheckbox).toBeChecked();
        await selectAll.press("Space");
        await expect(rowCheckbox).not.toBeChecked();

        const idHeader = page.getByRole("columnheader", { name: "ID", exact: true });
        const handle = idHeader.getByRole("separator", { name: "resize-column" });
        await handle.scrollIntoViewIfNeeded();
        const before = await idHeader.evaluate((element) => element.getBoundingClientRect().width);
        const bounds = (await handle.boundingBox())!;
        const x = bounds.x + bounds.width / 2;
        const y = bounds.y + bounds.height / 2;
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x + 40, y);
        await page.mouse.up();
        await expect
          .poll(() => idHeader.evaluate((element) => element.getBoundingClientRect().width))
          .toBeGreaterThan(before + 20);
      }
    } finally {
      if (spoolId !== undefined) await request.delete(`${APP_BASE_URL}/api/v1/spool/${spoolId}`);
      await request.delete(`${APP_BASE_URL}/api/v1/filament/${filamentId}`);
    }
  });

  test("archived toggle, clear filters, columns dropdown", async ({ page, request }) => {
    // Seed one spool so the list (and its selection/totals interplay) has a real row —
    // hermetic, so this spec doesn't depend on rows left behind by other specs.
    const marker = `ListSpec ${Date.now()}`;
    const filRes = await request.post(`${APP_BASE_URL}/api/v1/filament`, {
      data: { name: marker, density: 1.24, diameter: 1.75, weight: 1000 },
    });
    expect(filRes.ok()).toBeTruthy();
    const spoolRes = await request.post(`${APP_BASE_URL}/api/v1/spool`, {
      data: { filament_id: (await filRes.json()).id, initial_weight: 1000 },
    });
    expect(spoolRes.ok()).toBeTruthy();

    await page.goto(`${APP_BASE_URL}/spool`);
    await expect(page.getByRole("heading", { name: "Spools" })).toBeVisible();

    // Toggle to the archived-only view (empty here) and back to the active list.
    await page.getByRole("button", { name: /Archived/ }).click();
    await page.getByRole("button", { name: /Archived/ }).click();

    // Clear filters resets the table state.
    await page.getByRole("button", { name: "Clear Filters" }).click();

    // Column headers carry a drag-to-resize handle (#90).
    await expect(page.locator('th [aria-label="resize-column"]').first()).toBeVisible();

    // Narrow the list to the seeded spool so it is on the visible page regardless of what
    // other specs have created (the list sorts by id ascending, so a fresh row lands last).
    const search = page.getByPlaceholder(/search/i);
    await search.fill(marker);
    await search.press("Enter");
    await expect(page.locator("tbody tr.ant-table-row")).toHaveCount(1);

    // Totals row is always visible and summarises the shown spools (#134). Selecting a row
    // switches it to summarising the selection instead. The row checkbox can sit under antd's
    // sticky-header overlay, so dispatch the click straight to the input (force) — the
    // behaviour under test is the totals switch, not pointer reachability.
    await expect(page.getByText(/spools? shown/)).toBeVisible();
    const markerRowCheckbox = page
      .locator("tbody tr.ant-table-row")
      .filter({ hasText: marker })
      .locator(".ant-checkbox-input");
    await markerRowCheckbox.check({ force: true });
    await expect(markerRowCheckbox).toBeChecked();
    await expect(page.getByText(/spools? selected/)).toBeVisible();
    await markerRowCheckbox.uncheck({ force: true });
    await expect(page.getByText(/spools? shown/)).toBeVisible();

    // The Columns manager popover opens and lists toggleable/reorderable columns (#94).
    await page.getByRole("button", { name: /Columns/ }).click();
    const columnsPopover = page.locator(".ant-popover").first();
    await expect(columnsPopover).toBeVisible();
    await expect(columnsPopover.getByText("Material", { exact: true })).toBeVisible();
    // Each column row carries a drag handle for reordering.
    await expect(columnsPopover.locator('[aria-label="drag-column"]').first()).toBeVisible();
  });
});
