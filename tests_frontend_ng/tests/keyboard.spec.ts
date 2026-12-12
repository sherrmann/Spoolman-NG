import { expect, test } from "@playwright/test";

test("global search supports keyboard selection and closes when Tab leaves the suggestions", async ({ page }) => {
  await page.goto("/");
  const search = page.locator("header .search-box input").first();
  await search.focus();
  const panel = page.getByRole("listbox", { name: "Search" });
  await expect(panel).toBeVisible();
  await search.press("ArrowDown");
  await expect(panel.locator("a.active")).toBeVisible();
  const lastSuggestion = panel.getByRole("link").last();
  await lastSuggestion.focus();
  await expect(panel).toBeVisible();
  await lastSuggestion.press("Tab");
  await expect(panel).toBeHidden();
});

test("the new filament form keeps keyboard focus inside Add spools until Escape", async ({
  page,
}) => {
  await page.goto("/");
  const opener = page
    .locator("header")
    .getByRole("button", { name: "Add spools" })
    .filter({ visible: true })
    .first();
  await opener.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Add spools" });
  await dialog
    .getByRole("button", { name: /^Create a new filament/ })
    .press("Enter");
  await expect(
    dialog.getByPlaceholder("e.g. PolyTerra Matte Sage"),
  ).toBeFocused();
  const close = dialog.getByRole("button", { name: "Close", exact: true });
  await close.press("Shift+Tab");
  await expect
    .poll(() =>
      dialog.evaluate((element) => element.contains(document.activeElement)),
    )
    .toBe(true);
  await page.keyboard.press("Tab");
  await expect(close).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(opener).toBeFocused();
});
