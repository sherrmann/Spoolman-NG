import { APP_BASE_URL } from "../constants";
import { expect, test } from "../fixtures";

// Home dashboard journey. Seed a filament + a low-stock spool through the API so the
// dashboard (KPIs, low-stock, breakdowns) renders instead of the empty-hero state.

test.describe("home dashboard journey", () => {
  test("renders KPI cards and breakdowns when there are spools", async ({ page, request }) => {
    const fil = await (
      await request.post(`${APP_BASE_URL}/api/v1/filament`, {
        data: { name: `Home ${Date.now()}`, material: "PLA", density: 1.24, diameter: 1.75, weight: 1000 },
      })
    ).json();
    const spoolRes = await request.post(`${APP_BASE_URL}/api/v1/spool`, {
      data: { filament_id: fil.id, initial_weight: 1000, used_weight: 950, location: "Shelf Z" },
    });
    expect(spoolRes.ok()).toBeTruthy();

    await page.goto(`${APP_BASE_URL}/`);

    // Dashboard markers prove the KPI/breakdown view rendered (not the empty-hero).
    await expect(page.getByText(/total stock/i).first()).toBeVisible();
    await expect(page.getByRole("heading", { name: "Recently Used" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "By Location" })).toBeVisible();

    // The compact dashboard keeps tab and menu keyboard navigation separate.
    await page.setViewportSize({ width: 320, height: 740 });
    const tabs = page.getByRole("tablist", { name: "Dashboard" });
    await expect(tabs.getByRole("tab")).toHaveCount(5);
    await expect(tabs.getByRole("button")).toHaveCount(0);
    const selected = tabs.getByRole("tab", { selected: true });
    await selected.focus();
    await selected.press("Home");
    await selected.press("Tab");
    const more = page
      .getByRole("button", { name: "More", exact: true, expanded: false })
      .and(page.locator('[aria-haspopup="menu"]'));
    await expect(more).toBeFocused();
    await more.press("Enter");
    await page.getByRole("menuitem", { name: "Usage", exact: true }).click();
    await expect(selected).toHaveAccessibleName("Usage");
    await expect(selected).toBeFocused();
    await expect(page.getByRole("tabpanel", { name: "Usage" })).toBeVisible();
    await selected.press("Home");
    await expect(selected).toHaveAccessibleName("Low Stock");

    // The all-spools swatch grid (#131): the tab shows a clickable swatch that opens the spool.
    await page.getByRole("tab", { name: "All Spools" }).click();
    const swatch = page.locator(".swatch-grid .swatch-grid-item").first();
    await expect(swatch).toBeVisible();
    await swatch.click();
    await expect(page).toHaveURL(/\/spool\/show\/\d+/);
  });
});
