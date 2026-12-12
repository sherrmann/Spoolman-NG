import { expect, test, type APIRequestContext } from "@playwright/test";
import { unique } from "./helpers";

test.use({ serviceWorkers: "block" });

async function post(request: APIRequestContext, path: string, data: object) {
  const response = await request.post(`/api/v1/${path}`, { data });
  expect(response.ok(), await response.text()).toBe(true);
  return response.json();
}

for (const client of ["react", "svelte"]) {
  test(`${client} applies and edits an exclusive remaining-weight bound`, async ({
    page,
    context,
    baseURL,
    request,
  }) => {
    test.skip(
      client === "react" && process.env.SPOOLMAN_LOCAL_PROVIDER_TEST !== "1",
      "Requires a backend with both production bundles",
    );
    const flag = await request.post("/api/v1/setting/ai_feature_nl_search", {
      headers: { "Content-Type": "application/json" },
      data: JSON.stringify("true"),
    });
    expect(flag.ok()).toBe(true);
    const shelf = unique("Weight shelf");
    const filament = await post(request, "filament", {
      name: shelf,
      material: "PETG",
      density: 1.24,
      diameter: 1.75,
      weight: 1000,
    });
    const spools = await Promise.all(
      [499.5, 500, 501].map((remaining_weight) =>
        post(request, "spool", {
          filament_id: filament.id,
          location: shelf,
          remaining_weight,
        }),
      ),
    );
    await page.route("**/api/v1/ai/nl-search", (route) =>
      route.fulfill({
        json: {
          remaining_weight_range: ":500",
          filters: [{ field: "location", values: [shelf] }],
        },
      }),
    );
    if (process.env.SPOOLMAN_LOCAL_PROVIDER_TEST === "1") {
      await context.addCookies([
        { name: "spoolman_ui", value: client, url: baseURL! },
      ]);
    }
    await page.goto(client === "react" ? "/spool" : "/", {
      waitUntil: "networkidle",
    });

    const fetchRange = (upper: number) =>
      page.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
          url.pathname === "/api/v1/spool" &&
          url.searchParams.get("remaining_weight") === `:${upper}`
        );
      });
    const initial = fetchRange(500);
    if (client === "react") {
      await page.getByTestId("nl-search-button").click();
      const input = page.getByTestId("nl-search-input");
      await input.fill("PETG under 500 g");
      await input.press("Enter");
    } else {
      await page
        .getByRole("button", { name: "Search with natural language" })
        .click();
      const dialog = page.getByRole("dialog", {
        name: "Search with natural language",
      });
      await dialog.getByRole("textbox").fill("PETG under 500 g");
      await dialog.getByRole("button", { name: "Search" }).click();
    }
    const first = await initial;
    expect(first.ok(), await first.text()).toBe(true);
    expect((await first.json()).map(({ id }: { id: number }) => id)).toEqual([
      spools[0].id,
    ]);

    if (client === "react") {
      await page
        .getByRole("columnheader", { name: /remaining weight/i })
        .locator(".ant-table-filter-trigger")
        .click();
    } else {
      await page.getByRole("button", { name: "Filter", exact: true }).click();
      await page.getByRole("button", { name: /^remaining weight$/i }).click();
    }
    const under = page.getByRole("spinbutton", {
      name: "Remaining weight under (g)",
    });
    await expect(under).toHaveValue(/^500(?:\.0+)?$/);
    await under.fill("501");
    const updated = fetchRange(501);
    await page
      .getByRole("button", { name: client === "react" ? /^ok$/i : /^apply$/i })
      .click();
    const second = await updated;
    expect(second.ok(), await second.text()).toBe(true);
    expect(
      (await second.json()).map(({ id }: { id: number }) => id).sort(),
    ).toEqual([spools[0].id, spools[1].id].sort());
  });
}
