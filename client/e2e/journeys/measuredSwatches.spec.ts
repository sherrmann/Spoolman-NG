import { APP_BASE_URL } from "../constants";
import { expect, test } from "../fixtures";
import { saveButton } from "../helpers";

const lookupRoute = "**/api/v1/external/measured-swatches?*";
const pickerSelector = ".ant-color-picker-trigger .ant-color-picker-color-block-inner";

test("ambiguous measured swatches only change the selected filament color on explicit apply and save", async ({
  page,
  request,
}) => {
  const manufacturer = `Fixture Co ${Date.now()}`;
  const vendor = await request.post(`${APP_BASE_URL}/api/v1/vendor`, { data: { name: manufacturer } });
  expect(vendor.ok()).toBeTruthy();
  const filament = await request.post(`${APP_BASE_URL}/api/v1/filament`, {
    data: {
      vendor_id: (await vendor.json()).id,
      name: "Ocean Blue",
      color_hex: "112233CC",
      density: 1.24,
      diameter: 1.75,
    },
  });
  expect(filament.ok()).toBeTruthy();
  const id = (await filament.json()).id;
  const resource = `${APP_BASE_URL}/api/v1/filament/${id}`;
  const writes: string[] = [];
  page.on("request", (req) => {
    if (req.url() === resource && ["PUT", "PATCH"].includes(req.method())) writes.push(req.method());
  });
  const queries: URL[] = [];
  const candidates = [
    {
      id: 20,
      manufacturer,
      name: "Ocean Blue",
      material: "PLA",
      color_hex: "0088AA",
      url: "https://filamentcolors.xyz/swatch/20/",
    },
    {
      id: 21,
      manufacturer,
      name: "Ocean Blue",
      material: "PETG",
      color_hex: "224466",
      url: "https://filamentcolors.xyz/swatch/21/",
    },
  ];
  await page.route(lookupRoute, (route) => {
    queries.push(new URL(route.request().url()));
    return route.fulfill({ json: { candidates, truncated: false } });
  });

  await page.goto(`${APP_BASE_URL}/filament/edit/${id}`);
  const picker = page.locator(pickerSelector);
  await expect(picker).toHaveCSS("background-color", "rgba(17, 34, 51, 0.8)");
  await page.getByRole("button", { name: "Find measured color" }).click();
  const dialog = page.getByRole("dialog", { name: "Find measured color" });
  await expect(dialog.getByLabel("Manufacturer")).toHaveValue(manufacturer);
  await expect(dialog.getByLabel("Color name")).toHaveValue("Ocean Blue");
  expect(queries).toHaveLength(0);
  await dialog.getByRole("button", { name: "Search" }).click();
  await expect(dialog.getByRole("listitem")).toHaveCount(2);
  expect(queries).toHaveLength(1);
  expect(Object.fromEntries(queries[0].searchParams)).toEqual({ manufacturer, color: "Ocean Blue" });
  await expect(dialog.getByText("Measured colors from FilamentColors.xyz", { exact: false })).toBeVisible();
  await expect(dialog.getByRole("link", { name: "CC BY 4.0" })).toHaveAttribute(
    "href",
    "https://creativecommons.org/licenses/by/4.0/",
  );
  const selected = dialog.getByRole("listitem").filter({ hasText: "PETG" });
  await expect(selected.getByRole("link")).toHaveAttribute("href", candidates[1].url);
  await expect(picker).toHaveCSS("background-color", "rgba(17, 34, 51, 0.8)");
  await selected.getByRole("button", { name: "Use this color" }).click();
  await expect(dialog).toBeHidden();
  await expect(picker).toHaveCSS("background-color", "rgba(34, 68, 102, 0.8)");
  expect(writes).toEqual([]);
  expect((await (await request.get(resource)).json()).color_hex).toBe("112233CC");
  await Promise.all([
    page.waitForResponse((res) => res.url() === resource && res.request().method() === "PATCH" && res.ok()),
    saveButton(page).click(),
  ]);
  expect((await (await request.get(resource)).json()).color_hex).toBe("224466CC");
});

test("an unavailable or empty measured swatch search leaves the create form editable", async ({ page }) => {
  let calls = 0;
  await page.route(lookupRoute, (route) => {
    calls++;
    return calls === 1
      ? route.abort("internetdisconnected")
      : route.fulfill({ json: { candidates: [], truncated: false } });
  });
  await page.goto(`${APP_BASE_URL}/filament/create?color_hex=112233`);
  await page.getByRole("button", { name: "Find measured color" }).click();
  const dialog = page.getByRole("dialog", { name: "Find measured color" });
  await dialog.getByLabel("Manufacturer").fill("Fixture Co");
  await dialog.getByLabel("Color name").fill("Ocean Blue");
  expect(calls).toBe(0);
  await dialog.getByLabel("Color name").press("Enter");
  await expect(dialog.getByText(/FilamentColors.xyz is unavailable/)).toBeVisible();
  await dialog.getByRole("button", { name: "Search" }).click();
  await expect(dialog.getByText("No matching swatches found.")).toBeVisible();
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(page.locator(pickerSelector)).toHaveCSS("background-color", "rgb(17, 34, 51)");
  await page.getByRole("textbox", { name: "Name", exact: true }).fill("My own color");
  await expect(page.getByRole("textbox", { name: "Name", exact: true })).toHaveValue("My own color");
  expect(calls).toBe(2);
});
