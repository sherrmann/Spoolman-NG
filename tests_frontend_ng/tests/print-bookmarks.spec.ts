import { expect, test, type Page } from "@playwright/test";

const first = "9223372036854775806";
const last = "9223372036854775807";
const kinds = ["spool", "filament", "location"] as const;
type Kind = (typeof kinds)[number];

async function fixture(page: Page, designs: readonly Kind[]) {
  const writes: string[] = [];
  const fetched: string[] = [];
  await page.addInitScript(() => {
    window.print = () => {
      sessionStorage.setItem("printed", "yes");
    };
  });
  await page.route("**/api/v1/setting/label_designs", async (route) => {
    if (route.request().method() !== "GET") {
      writes.push(route.request().postData()!);
      return route.fulfill({ json: {} });
    }
    const value = JSON.stringify(
      designs.map((kind) => ({
        id: kind,
        name: kind + " design",
        kind: kind === "spool" ? undefined : kind,
        label: { w: 50, h: 25 },
        elements: [],
      })),
    );
    return route.fulfill({ json: { value, is_set: true, type: "array" } });
  });
  await page.route(
    /\/api\/v1\/(spool|filament|locations)(\/\d+)?(\?.*)?$/,
    (route) => {
      const path = new URL(route.request().url()).pathname;
      const [, , , collection, id] = path.split("/");
      const json = (body: string) =>
        route.fulfill({ contentType: "application/json", body });
      if (collection === "locations") {
        return json(
          '[{"id":' +
            first +
            ',"name":"Shelf A"},{"id":' +
            last +
            ',"name":"Shelf B"}]',
        );
      }
      // Simulate a first page containing neither requested record. The detail
      // responses carry raw large integer literals, as the real API does.
      if (!id) return json("[]");
      fetched.push(path);
      if (id !== first && id !== last)
        return route.fulfill({ status: 404, json: { message: "Missing" } });
      return json(
        '{"id":' + id + ',"name":"Blue","filament":{"id":5,"name":"Blue"}}',
      );
    },
  );
  return { writes, fetched };
}

for (const kind of kinds) {
  test(
    "Classic " +
      kind +
      " print bookmarks preserve both exact IDs without printing",
    async ({ page }) => {
      const { writes, fetched } = await fixture(page, [
        ...kinds.filter((k) => k !== kind),
        kind,
      ]);
      const key = kind + "s";
      await page.goto(
        "/" +
          kind +
          "/print?" +
          key +
          "=" +
          first +
          "&" +
          key +
          "=" +
          last +
          "&return=%2Fhome",
      );
      await expect(page).toHaveURL(/\/labels\?/);
      expect(new URL(page.url()).searchParams.has("return")).toBe(false);
      await expect(
        page.getByRole("combobox", { name: "Select label design" }),
      ).toHaveValue(kind);
      await expect(
        page.getByRole("button", { name: "Print 2 labels" }),
      ).toBeEnabled();
      await expect(page.locator(".preview")).toContainText("#" + first);
      await page.getByText("Review selected records", { exact: false }).click();
      await expect(page.locator(".requested li")).toHaveText([
        "#" + first,
        "#" + last,
      ]);
      if (kind !== "location")
        expect(fetched.sort()).toEqual(
          [first, last].map((id) => "/api/v1/" + kind + "/" + id),
        );
      expect(writes).toEqual([]);
      expect(
        await page.evaluate(() => sessionStorage.getItem("printed")),
      ).toBeNull();
    },
  );
}

test("a missing subject blocks the whole print and file export batch", async ({
  page,
}) => {
  await fixture(page, ["spool"]);
  await page.goto("/spool/print?spools=" + first + "&spools=999");
  await expect(page.getByRole("alert")).toContainText("could not be loaded");
  await expect(page.locator(".preview button")).toBeDisabled();
  await page
    .locator(".seg button")
    .filter({ hasText: /image|file/i })
    .first()
    .click();
  await expect(page.locator(".preview button")).toBeDisabled();
});

test("malformed and mixed bookmarks never fall through to the first design", async ({
  page,
}) => {
  const { writes } = await fixture(page, kinds);
  await page.goto("/location/print?locations=2&filaments=1");
  await expect(page.getByRole("alert")).toContainText("invalid or mixed");
  await expect(page.locator(".print-panel")).toHaveCount(0);
  expect(writes).toEqual([]);
});

test("a missing design requires an explicit creation of the requested kind", async ({
  page,
}) => {
  const { writes } = await fixture(page, ["spool"]);
  await page.goto("/filament/print?filaments=" + last);
  await expect(
    page.getByText("No saved design matches this label type."),
  ).toBeVisible();
  await expect(page.locator(".print-panel")).toHaveCount(0);
  expect(writes).toEqual([]);
  await page.getByRole("button", { name: "New · Filament" }).click();
  await expect.poll(() => writes.length).toBe(1);
  const saved = JSON.parse(JSON.parse(writes[0]).value);
  expect(saved.map((d: { kind?: string }) => d.kind ?? "spool")).toEqual([
    "spool",
    "filament",
  ]);
  await page.getByRole("button", { name: "Print", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Print 1 label" }),
  ).toBeEnabled();
});

test("a bare print link on a new installation asks for a design without writing", async ({
  page,
}) => {
  const { writes } = await fixture(page, []);
  await page.goto("/location/print");
  await expect(
    page.getByRole("button", { name: "New · Location" }),
  ).toBeVisible();
  await expect(page.locator(".print-panel")).toHaveCount(0);
  expect(writes).toEqual([]);
});

test("unreadable designs cannot be replaced by a bookmark", async ({
  page,
}) => {
  const { writes } = await fixture(page, ["filament"]);
  await page.route("**/api/v1/setting/label_designs", (route) =>
    route.request().method() === "GET"
      ? route.fulfill({ status: 403 })
      : route.fallback(),
  );
  await page.goto("/filament/print?filaments=" + first);
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(page.locator(".print-panel")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "New", exact: true }),
  ).toHaveCount(0);
  expect(writes).toEqual([]);
});
