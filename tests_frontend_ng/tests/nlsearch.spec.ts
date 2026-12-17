import {
  expect,
  test,
  type Page,
  type APIRequestContext,
} from "@playwright/test";
import { seedSpool, unique } from "./helpers";

/**
 * Natural-language search (client_v2/src/lib/ng/components/NlSearchButton.svelte).
 *
 * The translation itself is stubbed: it needs a model, and what matters here is not whether the
 * model understood the sentence but whether its answer becomes the Library's own filter state.
 * The mapping is unit-tested in nlSearch.test.ts. The browser tests check the Library's
 * editable filter chips and the parameters it sends to the inventory API.
 */

async function setFlag(request: APIRequestContext, on: boolean) {
  const res = await request.post("/api/v1/setting/ai_feature_nl_search", {
    headers: { "Content-Type": "application/json" },
    data: JSON.stringify(JSON.stringify(on)),
  });
  if (!res.ok()) throw new Error(`flag -> ${res.status()}`);
}

const trigger = (page: Page) =>
  page.getByRole("button", { name: "Search with natural language" });

async function stub(page: Page, body: unknown) {
  await page.route("**/api/v1/ai/nl-search", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(body),
    }),
  );
}

async function ask(page: Page, text: string) {
  await trigger(page).click();
  const box = page.getByRole("dialog", {
    name: "Search with natural language",
  });
  await box.getByRole("textbox").fill(text);
  await box.getByRole("button", { name: "Search" }).click();
}

test("stays invisible until an operator enables it", async ({
  page,
  request,
}) => {
  await setFlag(request, false);
  await page.goto("/", { waitUntil: "networkidle" });
  await expect(trigger(page)).toHaveCount(0);
});

test("cold Library shares settings and a return visit reads the latest search flag", async ({ page, baseURL }) => {
  const base = (baseURL ?? "").replace(/\/+$/, "");
  let reads = 0;
  let flagEnabled = true;
  let releaseStartup!: () => void;
  const heldStartup = new Promise<void>((resolve) => {
    releaseStartup = resolve;
  });
  await page.route((url) => url.pathname.endsWith("/api/v1/setting/") && !url.search, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    if (++reads === 1) await heldStartup;
    await route.fulfill({
      json: { ai_feature_nl_search: { value: JSON.stringify(flagEnabled), is_set: true, type: "boolean" } },
    });
  });

  try {
    await page.goto(`${base}/?size=100`, { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("toolbar").first()).toBeVisible();
    await expect.poll(() => reads).toBeGreaterThan(0);
    await expect(trigger(page)).toHaveCount(0);
  } finally {
    releaseStartup();
  }
  await expect(trigger(page)).toBeVisible();
  await page.waitForLoadState("networkidle");
  expect(reads).toBe(1);

  await page.getByRole("link", { name: "Home", exact: true }).first().click();
  await expect(page).toHaveURL(/\/home$/);
  await expect(trigger(page)).toHaveCount(0);
  flagEnabled = false;
  const refreshed = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname.endsWith("/api/v1/setting/") && !url.search && response.request().method() === "GET";
  });
  await page.getByRole("link", { name: "Library", exact: true }).first().click();
  const response = await refreshed;
  expect(response.ok()).toBe(true);
  await response.finished();
  await expect(page.getByRole("toolbar").first()).toBeVisible();
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(trigger(page)).toHaveCount(0);
  expect(reads).toBe(2);
});

test("a translated search becomes ordinary, editable filter chips", async ({
  page,
  request,
}) => {
  // The whole design: this never becomes a separate "AI search mode" the user has to leave.
  // What comes back is the same chips they could have picked by hand.
  await setFlag(request, true);
  const { spoolId } = await seedSpool(request, "NlSearch", unique("Shelf"));
  expect(spoolId).toBeGreaterThan(0);
  await stub(page, {
    filters: [{ field: "filament.material", values: ["PLA"] }],
  });

  await page.goto("/", { waitUntil: "networkidle" });
  await ask(page, "show me the PLA");

  // The chip is the assertion — it is removable, which a bespoke result list would not be.
  await expect(page.getByRole("button", { name: /PLA/ }).first()).toBeVisible();
  await expect(page).toHaveURL(/[?&]f=/);
});

test("sends the free text and colour to the inventory API", async ({
  page,
  request,
}) => {
  await setFlag(request, true);
  await stub(page, {
    filters: [{ field: "filament.material", values: ["PETG"] }],
    search: "matte",
    color_hex: "000000",
  });

  await page.goto("/", { waitUntil: "networkidle" });
  const results = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === "/api/v1/spool" && url.searchParams.get("search") === "matte";
  });
  await ask(page, "matte black PETG");

  const response = await results;
  expect(response.ok()).toBe(true);
  const params = new URL(response.url()).searchParams;
  expect(params.get("color_hex")).toBe("000000");
  expect(params.get("color_similarity_threshold")).toBe("20");
  expect(params.get("filament.material")).toBe('"PETG"');
  await expect(page.getByRole("button", { name: /matte/ }).first()).toBeVisible();
});

test("passes fallback text through when no categorical filter was grounded", async ({
  page,
  request,
}) => {
  await setFlag(request, true);
  await stub(page, { filters: [], search: "something unmatchable" });

  await page.goto("/", { waitUntil: "networkidle" });
  const result = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === "/api/v1/spool" && url.searchParams.get("search") === "something unmatchable";
  });
  await ask(page, "something unmatchable");

  const response = await result;
  expect(response.ok()).toBe(true);
  expect(await response.json()).toEqual([]);
});

test("keeps the popover open on failure so the typed text is not lost", async ({
  page,
  request,
}) => {
  await setFlag(request, true);
  await page.route("**/api/v1/ai/nl-search", (route) =>
    route.fulfill({ status: 500, body: "{}" }),
  );

  await page.goto("/", { waitUntil: "networkidle" });
  await ask(page, "black PETG");

  const box = page.getByRole("dialog", {
    name: "Search with natural language",
  });
  await expect(box).toBeVisible();
  await expect(box).toContainText("could not be translated");
  await expect(box.getByRole("textbox")).toHaveValue("black PETG");
});
