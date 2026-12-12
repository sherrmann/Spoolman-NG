import { expect, test, type Page } from "@playwright/test";
import { seedFilament } from "./helpers";

const endpoint = "**/api/v1/external/measured-swatches?*";
const candidates = [
  {
    id: 21,
    manufacturer: "Sample Co",
    name: "Ocean Blue",
    material: "PLA",
    color_hex: "123456",
    url: "https://filamentcolors.xyz/swatch/21/",
  },
  {
    id: 84,
    manufacturer: "Sample Co",
    name: "Ocean Blue",
    material: "PETG",
    color_hex: "2765A0",
    url: "https://filamentcolors.xyz/swatch/84/",
  },
];

function inventoryWrites(page: Page) {
  const writes: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (
      ["PATCH", "POST", "PUT", "DELETE"].includes(request.method()) &&
      /\/api\/v1\/(?:vendor|filament|spool)(?:\/\d+)?\/?$/.test(path)
    ) {
      writes.push(`${request.method()} ${path}`);
    }
  });
  return writes;
}

test("choosing between same-name swatches fills only the new filament's draft color", async ({ page }) => {
  const searches: URLSearchParams[] = [];
  const writes = inventoryWrites(page);
  await page.route(endpoint, async (route) => {
    searches.push(new URL(route.request().url()).searchParams);
    await route.fulfill({ json: { candidates, truncated: true } });
  });
  await page.goto("/");
  await page
    .locator("header")
    .getByRole("button", { name: "Add spools" })
    .filter({ visible: true })
    .first()
    .click();
  const form = page.getByRole("dialog");
  await form.getByRole("button", { name: /^Create a new filament/ }).click();
  const name = form.getByPlaceholder("e.g. PolyTerra Matte Sage");
  await name.fill("Ocean Blue");
  const hex = form.getByPlaceholder("hex", { exact: true });
  await hex.fill("AA332280");
  await form.getByRole("button", { name: "Find measured color" }).click();
  await expect(form.getByRole("textbox", { name: "Color name" })).toHaveValue("Ocean Blue");
  const lookupManufacturer = form.getByRole("textbox", { name: "Manufacturer", exact: true });
  await lookupManufacturer.fill("Sample Co");
  expect(searches).toHaveLength(0);
  await lookupManufacturer.press("Enter");
  const matches = form.getByRole("listitem").filter({ hasText: "Ocean Blue" });
  await expect(matches).toHaveCount(2);
  expect(searches.map((params) => Object.fromEntries(params))).toEqual([
    { manufacturer: "Sample Co", color: "Ocean Blue" },
  ]);
  await expect(form.getByText(/refine your search/i)).toBeVisible();
  await expect(form.getByRole("link", { name: "CC BY 4.0" })).toHaveAttribute(
    "href",
    "https://creativecommons.org/licenses/by/4.0/",
  );
  await expect(hex).toHaveValue("AA332280");
  const petg = matches.filter({ hasText: "PETG" });
  await expect(petg.getByRole("link", { name: /View swatch/ })).toHaveAttribute("href", candidates[1].url);
  await petg.getByRole("button", { name: "Use this color" }).click();
  await expect(hex).toHaveValue("2765A080");
  await expect(name).toHaveValue("Ocean Blue");
  await form.getByRole("button", { name: "Multi", exact: true }).click();
  await expect(form.getByRole("button", { name: "Find measured color" })).toHaveCount(0);
  await expect(hex.first()).toHaveValue("2765A080");
  expect(searches).toHaveLength(1);
  expect(writes).toEqual([]);
});

test("an unavailable provider leaves an inspector editable and a recovered selection awaits Save", async ({
  page,
  request,
}) => {
  const filament = await seedFilament(request, "Measured");
  const writes = inventoryWrites(page);
  let searches = 0;
  await page.route(endpoint, async (route) => {
    searches++;
    if (searches === 1)
      return route.fulfill({ status: 503, json: { detail: "FilamentColors.xyz is unavailable." } });
    await route.fulfill({ json: { candidates, truncated: false } });
  });
  await page.goto(`/?sel=filament:${filament.id}`);
  await page.getByRole("button", { name: "Find measured color" }).click();
  await expect(page.getByRole("textbox", { name: "Color name" })).toHaveValue(filament.name);
  await expect(page.getByRole("textbox", { name: "Manufacturer", exact: true })).toHaveValue(
    filament.vendorName,
  );
  expect(searches).toBe(0);
  const search = page.getByRole("button", { name: "Search", exact: true });
  await search.click();
  await expect(page.getByText(/FilamentColors.xyz is unavailable/)).toBeVisible();
  const hex = page.getByPlaceholder("hex", { exact: true });
  await expect(hex).toBeEditable();
  await expect(hex).toHaveValue(/3a7bd5/i);
  await search.click();
  const usePetg = page
    .getByRole("listitem")
    .filter({ hasText: "PETG" })
    .getByRole("button", { name: "Use this color" });
  await usePetg.press("Enter");
  await expect(page.getByRole("button", { name: "Find measured color" })).toBeFocused();
  await expect(hex).toHaveValue("2765A0");
  expect(writes).toEqual([]);
  const stored = await request.get(`/api/v1/filament/${filament.id}`);
  expect((await stored.json()).color_hex).toBe("3A7BD5");
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(hex).toHaveValue(/3a7bd5/i);
  expect(writes).toEqual([]);

  await page.getByRole("button", { name: "Find measured color" }).click();
  await search.click();
  await usePetg.click();
  await expect(hex).toHaveValue("2765A0");
  expect(writes).toEqual([]);
  const saved = page.waitForResponse(
    (response) =>
      response.request().method() === "PATCH" &&
      new URL(response.url()).pathname === `/api/v1/filament/${filament.id}`,
  );
  await page.getByRole("button", { name: "Save", exact: true }).click();
  expect((await saved).ok()).toBeTruthy();
  const updated = await request.get(`/api/v1/filament/${filament.id}`);
  expect((await updated.json()).color_hex).toBe("2765A0");
});
