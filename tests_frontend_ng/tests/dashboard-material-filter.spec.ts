import { expect, test, type APIRequestContext } from "@playwright/test";
import { post, unique } from "./helpers";
import { expectInViewport } from "./mobile/layout";

test.use({ trace: "retain-on-failure-and-retries" });

const groupsPath = "/api/v1/setting/dashboard_groups";
const ordersPath = "/api/v1/setting/dashboard_spoolorders";

async function readSetting(request: APIRequestContext, path: string) {
  const response = await request.get(path);
  await expect(response).toBeOK();
  return (await response.json()) as { value: string; is_set: boolean };
}

async function writeSetting(
  request: APIRequestContext,
  path: string,
  value: string,
) {
  await expect(
    await request.post(path, {
      headers: { "Content-Type": "application/json" },
      data: JSON.stringify(value),
    }),
  ).toBeOK();
}

test("dashboard material filtering finds later spools and preserves the saved board order", async ({
  page,
  request,
}) => {
  const name = unique("Material board");
  const material = unique("PETG");
  const crowded = `${name} Z`;
  const matching = `${name} Y`;
  const other = `${name} A`;
  const previousGroups = await readSetting(request, groupsPath);
  const previousOrders = await readSetting(request, ordersPath);
  const filamentIds: number[] = [];
  const writtenSettings: string[] = [];

  async function seedFilament(value: string) {
    const filament = await post(request, "/filament", {
      name: `${name} ${value}`,
      material: value,
      density: 1.24,
      diameter: 1.75,
      weight: 1000,
    });
    filamentIds.push(filament.id);
    return filament.id;
  }

  const seedSpool = (filamentId: number, location: string) =>
    post(request, "/spool", { filament_id: filamentId, location });

  try {
    const pla = await seedFilament("PLA");
    const petg = await seedFilament(material);
    const firstPage: number[] = [];
    for (let i = 0; i < 31; i++)
      firstPage.push((await seedSpool(pla, crowded)).id);
    await seedSpool(pla, other);
    const later = await seedSpool(petg, crowded);
    const last = await seedSpool(petg, crowded);
    const moving = await seedSpool(petg, matching);

    // Keep unrelated cards from triggering a first-load save on the shared test database.
    const allGroups = await request.get("/api/v1/spool/group", {
      params: { group_by: "location", limit: 1000 },
    });
    await expect(allGroups).toBeOK();
    const existing = ((await allGroups.json()) as { key?: string }[]).map(
      (group) => group.key ?? "",
    );
    const order = [crowded, matching, other];
    const savedGroups = { location: [...new Set([...order, ...existing])] };
    const savedOrders = {
      location: { [crowded]: [last.id, later.id, firstPage[1], firstPage[0]] },
    };
    await writeSetting(request, groupsPath, JSON.stringify(savedGroups));
    writtenSettings.push(groupsPath);
    await writeSetting(request, ordersPath, JSON.stringify(savedOrders));
    writtenSettings.push(ordersPath);

    await page.goto("/dashboard?by=location");
    const cards = page.locator(".grid .card-name").filter({ hasText: name });
    const card = (location: string) =>
      page
        .locator(".card")
        .filter({ has: page.getByText(location, { exact: true }) });
    const chips = (location: string) => card(location).locator(".chip-id");
    const firstTwo = [firstPage[1], firstPage[0]].map((id) => `#${id}`);
    const materialFilter = page.getByRole("combobox", {
      name: "Material",
      exact: true,
    });
    await expect(materialFilter).toHaveValue("");
    await expect(cards).toHaveText(order);
    await expect(chips(crowded)).toHaveCount(30);
    await expect(chips(crowded).nth(0)).toHaveText(firstTwo[0]);
    await expect(chips(crowded).nth(1)).toHaveText(firstTwo[1]);
    await expect(
      chips(crowded).filter({ hasText: new RegExp(`^#${later.id}$`) }),
    ).toHaveCount(0);

    const layoutWrites: string[] = [];
    page.on("request", (req) => {
      const path = new URL(req.url()).pathname;
      if (req.method() === "POST" && [groupsPath, ordersPath].includes(path))
        layoutWrites.push(path);
    });

    await materialFilter.selectOption(material);
    await expect(cards).toHaveText([crowded, matching]);
    await expect(chips(crowded)).toHaveText([`#${last.id}`, `#${later.id}`]);
    await expect(card(crowded).locator(".card-meta")).toHaveText("2 spools");
    await expect(chips(matching)).toHaveText([`#${moving.id}`]);
    await expect(card(other)).toHaveCount(0);

    const crowdedPage = (url: URL) =>
      url.pathname === "/api/v1/spool" &&
      url.searchParams.get("location") === JSON.stringify(crowded);
    // Keep interception active while the other visible cards fetch their pages.
    let abortNextCrowdedPage = true;
    await page.route(crowdedPage, (route) => {
      if (!abortNextCrowdedPage) return route.continue();
      abortNextCrowdedPage = false;
      return route.abort();
    });
    const missedRefresh = page.waitForEvent("requestfailed", (failed) =>
      crowdedPage(new URL(failed.url())),
    );
    await expect(
      await request.patch(`/api/v1/spool/${later.id}`, {
        data: { location: other },
      }),
    ).toBeOK();
    await missedRefresh;
    await expect(cards).toHaveText([crowded, matching, other]);
    // Group counts create the card before its viewport-triggered spool page is loaded.
    const destination = card(other);
    await destination.scrollIntoViewIfNeeded();
    await expect(destination).toBeInViewport();
    await expect(chips(other)).toHaveText([`#${later.id}`]);
    await expect(destination.locator(".card-meta")).toHaveText("1 spool");
    await expect(
      await request.patch(`/api/v1/spool/${later.id}`, {
        data: { comment: "This event retries the missed refresh" },
      }),
    ).toBeOK();
    await expect(chips(crowded)).toHaveText([`#${last.id}`]);

    await expect(
      await request.patch(`/api/v1/filament/${petg}`, {
        data: { material: "PLA" },
      }),
    ).toBeOK();
    await expect(
      page.getByText("No spools match the current filters.", { exact: true }),
    ).toBeVisible();
    await expect(cards).toHaveCount(0);
    await expect(materialFilter).toHaveValue(material);
    for (const width of [320, 393, 639, 641, 859, 861, 1280]) {
      await page.setViewportSize({ width, height: 720 });
      await expectInViewport(
        page,
        "dashboard material filter",
        await materialFilter.boundingBox(),
      );
    }

    await materialFilter.selectOption("");
    await expect(cards).toHaveText(order);
    await expect(chips(crowded)).toHaveCount(30);
    await expect(chips(crowded).nth(0)).toHaveText(firstTwo[0]);
    await expect(chips(crowded).nth(1)).toHaveText(firstTwo[1]);
    expect(JSON.parse((await readSetting(request, groupsPath)).value)).toEqual(
      savedGroups,
    );
    expect(JSON.parse((await readSetting(request, ordersPath)).value)).toEqual(
      savedOrders,
    );
    expect(layoutWrites).toEqual([]);
  } finally {
    await page.close();
    if (writtenSettings.includes(groupsPath)) {
      await writeSetting(
        request,
        groupsPath,
        previousGroups.is_set ? previousGroups.value : "",
      );
    }
    if (writtenSettings.includes(ordersPath)) {
      await writeSetting(
        request,
        ordersPath,
        previousOrders.is_set ? previousOrders.value : "",
      );
    }
    for (const id of filamentIds) {
      await expect(
        await request.delete(`/api/v1/filament/${id}?cascade=true`),
      ).toBeOK();
    }
  }
});

test("a card scrolled into view during a filtered refresh loads after the counts arrive", async ({
  page,
  request,
}) => {
  const name = unique("Paged board");
  const filament = await post(request, "/filament", {
    name,
    material: name,
    density: 1.24,
    diameter: 1.75,
    weight: 1000,
  });
  let unblock: () => void = () => {};
  try {
    const shelves = Array.from({ length: 9 }, (_, index) => `${name} ${index}`);
    const spools = [];
    for (const location of shelves) {
      spools.push(
        await post(request, "/spool", { filament_id: filament.id, location }),
      );
    }
    await page.setViewportSize({ width: 320, height: 568 });
    await page.route(`**${groupsPath}`, (route) =>
      route.request().method() === "POST"
        ? route.fulfill({ json: {} })
        : route.continue(),
    );
    await page.goto("/dashboard?by=location");
    await page
      .getByRole("combobox", { name: "Material", exact: true })
      .selectOption(name);
    const lastCard = page.locator(".card").filter({
      has: page.getByText(shelves.at(-1)!, { exact: true }),
    });
    await expect(lastCard).toBeAttached();
    await expect(lastCard.locator(".chip")).toHaveCount(0);
    // Confirm the initial page loaded before triggering a real websocket update.
    await expect(
      page.locator(".chip-id").getByText(`#${spools[0].id}`, { exact: true }),
    ).toBeVisible();

    const held = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const groupQuery = (url: URL) =>
      url.pathname === "/api/v1/spool/group" &&
      url.searchParams.has("filament.material");
    await page.route(
      groupQuery,
      async (route) => {
        await held;
        await route.continue();
      },
      { times: 1 },
    );
    const started = page.waitForRequest((req) =>
      groupQuery(new URL(req.url())),
    );
    await expect(
      await request.patch(`/api/v1/spool/${spools[0].id}`, {
        data: { comment: "Refresh the filtered board" },
      }),
    ).toBeOK();
    await started;
    await lastCard.scrollIntoViewIfNeeded();
    await expect(lastCard).toBeInViewport();
    unblock();
    await expect(lastCard.locator(".chip-id")).toHaveText(
      `#${spools.at(-1)!.id}`,
    );
  } finally {
    unblock();
    await page.close();
    await expect(
      await request.delete(`/api/v1/filament/${filament.id}?cascade=true`),
    ).toBeOK();
  }
});
