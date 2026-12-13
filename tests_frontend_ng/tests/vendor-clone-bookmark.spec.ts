import { expect, test, type Page, type Request } from "@playwright/test";
import { post, unique } from "./helpers";

const VENDORS = "/api/v1/vendor";
const CLONE = "Clone Manufacturer";

async function expectConsumedBookmark(page: Page) {
  await expect
    .poll(() => {
      const query = new URL(page.url()).searchParams;
      return [query.get("view"), query.has("create"), query.has("clone")];
    })
    .toEqual(["manufacturers", false, false]);
}

function watchVendorWrites(page: Page) {
  const writes: Request[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (
      (path === VENDORS || path.startsWith(`${VENDORS}/`)) &&
      path !== `${VENDORS}/similar` &&
      ["POST", "PUT", "PATCH", "DELETE"].includes(request.method())
    ) {
      writes.push(request);
    }
  });
  return writes;
}

for (const tare of [0, undefined]) {
  test(`clones a manufacturer with ${tare === 0 ? "an explicit zero" : "no"} tare`, async ({ page, request }) => {
    const extraKey = unique("clone_note").replaceAll("-", "_");
    const extraName = unique("Clone note");
    const fieldUrl = `/api/v1/field/vendor/${extraKey}`;
    await expect(
      await request.post(fieldUrl, {
        data: { name: extraName, field_type: "text", default_value: JSON.stringify("New manufacturer default") },
      }),
    ).toBeOK();

    const ids: number[] = [];
    try {
      const extra = { [extraKey]: JSON.stringify("Source manufacturer note") };
      const source = await post(request, "/vendor", {
        name: unique("Clone source"),
        comment: "Details from the source",
        extra,
        ...(tare === 0 ? { empty_spool_weight: tare } : {}),
      });
      ids.push(source.id);
      const sourceUrl = `${VENDORS}/${source.id}`;
      const snapshot = await (await request.get(sourceUrl)).json();
      const bookmark = `/vendor/clone/${source.id}`;
      const writes = watchVendorWrites(page);

      const dialog = page.getByRole("dialog", { name: CLONE, exact: true });
      const name = dialog.locator('[data-field="vendor"] input');
      async function openClone(inApp = false) {
        if (inApp) {
          await page.evaluate((href) => {
            const link = document.createElement("a");
            link.href = href;
            link.textContent = "Saved manufacturer clone link";
            document.body.append(link);
          }, bookmark);
          await page.getByRole("link", { name: "Saved manufacturer clone link" }).click();
        } else {
          await page.goto(bookmark);
        }
        await expect(dialog).toBeVisible();
        await expectConsumedBookmark(page);
        await expect(name).toHaveValue(source.name);
        await expect(dialog.locator("textarea")).toHaveValue(snapshot.comment);
        await expect(dialog.locator('[data-field="spoolWeight"] input')).toHaveValue(tare === 0 ? "0" : "");
        await expect(dialog.getByRole("textbox", { name: extraName, exact: true })).toHaveValue(
          "Source manufacturer note",
        );
      }

      await openClone();
      await name.fill(unique("Cancelled copy"));
      await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(dialog).toBeHidden();
      await page.reload();
      await expect(page.getByRole("button", { name: "New manufacturer", exact: true })).toBeVisible();
      await expectConsumedBookmark(page);
      await expect(page.getByRole("dialog")).toHaveCount(0);
      expect(writes).toHaveLength(0);

      await openClone(true);
      const copyName = unique("Renamed copy");
      await name.fill(copyName);
      const [response] = await Promise.all([
        page.waitForResponse(
          (res) => res.request().method() === "POST" && new URL(res.url()).pathname === VENDORS,
        ),
        dialog.getByRole("button", { name: "Save", exact: true }).click(),
      ]);
      expect(response.ok()).toBe(true);
      const copy = await response.json();
      if (copy.id !== source.id) ids.push(copy.id);
      expect(copy.id).not.toBe(source.id);
      for (const data of [response.request().postDataJSON(), copy]) {
        expect(data).toMatchObject({ name: copyName, comment: snapshot.comment, extra });
        if (tare === 0) expect(data).toHaveProperty("empty_spool_weight", 0);
        else expect(data).not.toHaveProperty("empty_spool_weight");
      }
      await expect(dialog).toBeHidden();
      await expect.poll(() => new URL(page.url()).searchParams.get("sel")).toBe(`vendor:${copy.id}`);
      expect(writes.map((write) => write.method())).toEqual(["POST"]);
      expect(await (await request.get(sourceUrl)).json()).toEqual(snapshot);
    } finally {
      await page.close();
      for (const id of ids) await expect(await request.delete(`${VENDORS}/${id}`)).toBeOK();
      await expect(await request.delete(fieldUrl)).toBeOK();
    }
  });
}

test("missing and malformed manufacturer bookmarks show a toast without opening a draft", async ({ page }) => {
  const missing = "123456789";
  const fetched: string[] = [];
  const writes = watchVendorWrites(page);
  await page.route(/\/api\/v1\/vendor\/[^/?]+(?:\?.*)?$/, (route) => {
    const path = new URL(route.request().url()).pathname;
    fetched.push(path);
    return route.fulfill({ status: 404, json: { message: "No such manufacturer" } });
  });
  for (const id of [missing, "not-a-number"]) {
    await page.goto(`/vendor/clone/${id}`);
    await expect(page.getByText("Could not load the manufacturer to copy.", { exact: true })).toBeVisible();
    await expectConsumedBookmark(page);
    await expect(page.getByRole("dialog")).toHaveCount(0);
  }
  expect(fetched).toEqual([`${VENDORS}/${missing}`]);
  expect(writes).toHaveLength(0);
});

test("a 64-bit manufacturer bookmark fetches that exact ID", async ({ page }) => {
  const id = "9223372036854775807";
  const fetched: string[] = [];
  const writes = watchVendorWrites(page);
  await page.route(/\/api\/v1\/vendor\/\d+(?:\?.*)?$/, (route) => {
    const path = new URL(route.request().url()).pathname;
    fetched.push(path);
    if (path !== `${VENDORS}/${id}`) return route.fulfill({ status: 404, json: { message: "Rounded ID" } });
    return route.fulfill({
      contentType: "application/json",
      body: `{"id":${id},"name":"Large ID manufacturer","comment":"Loaded by exact ID","extra":{}}`,
    });
  });
  await page.goto(`/vendor/clone/${id}`);
  const dialog = page.getByRole("dialog", { name: CLONE, exact: true });
  await expect(dialog.locator('[data-field="vendor"] input')).toHaveValue("Large ID manufacturer");
  await expectConsumedBookmark(page);
  expect(fetched).toEqual([`${VENDORS}/${id}`]);
  expect(writes).toHaveLength(0);
});

test("a clone with unavailable extra fields cannot save an incomplete copy", async ({ page }) => {
  const id = "12345";
  const writes = watchVendorWrites(page);
  await page.route(`**${VENDORS}/${id}`, (route) =>
    route.fulfill({ json: { id: 12345, name: "Source with extras", extra: { note: '"Keep this value"' } } }),
  );
  await page.route("**/api/v1/field/vendor", (route) =>
    route.fulfill({ status: 503, json: { message: "Fields unavailable" } }),
  );
  await page.goto(`/vendor/clone/${id}`);
  await expect(page.getByText("Could not load the manufacturer to copy.", { exact: true })).toBeVisible();
  await expectConsumedBookmark(page);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(writes).toHaveLength(0);
});
