import { expect, test, type Request } from "@playwright/test";
import { post, unique } from "./helpers";

test.use({ locale: "fa-IR", timezoneId: "UTC" });

test("the Persian calendar picks a local day and preserves the spool's time", async ({
  page,
  request,
}) => {
  const { id: filamentId } = await post(request, "/filament", {
    name: unique("Persian calendar"),
    material: "PLA",
    density: 1.24,
    diameter: 1.75,
    weight: 1000,
  });
  try {
    const firstUsed = "2026-03-21T11:25:00.000Z"; // 1 Farvardin 1405
    const nextDay = "2026-03-22T11:25:00.000Z";
    const lastUsed = "2026-03-24T15:30:00.000Z";
    const spool = await post(request, "/spool", {
      filament_id: filamentId,
      first_used: firstUsed,
      last_used: lastUsed,
    });
    const url = `/api/v1/spool/${spool.id}`;
    const writes: unknown[] = [];
    const isDatePatch = (req: Request) =>
      req.method() === "PATCH" && new URL(req.url()).pathname === url;
    page.on("request", (req) => {
      if (isDatePatch(req)) writes.push(req.postDataJSON());
    });

    await page.addInitScript(() =>
      localStorage.setItem("PARAGLIDE_LOCALE", "fa"),
    );
    await page.goto(`/?sel=spool:${spool.id}`);
    await expect(page.locator("html")).toHaveAttribute("lang", "fa");
    const trigger = page.locator(".insp .dtf > button").first();
    await trigger.click();

    const calendar = page
      .getByRole("dialog")
      .filter({ has: page.locator(".month-label") });
    const month = calendar.locator(".month-label");
    const monthButtons = calendar.locator(".cal-head").getByRole("button");
    const days = calendar.locator(".days");
    const dayOne = days.getByText("۱", { exact: true });
    const dayTwo = days.getByText("۲", { exact: true });
    await expect(month).toContainText("فروردین");
    await expect(month).toContainText("۱۴۰۵");
    await expect(days.getByRole("button")).toHaveCount(31);
    await expect(dayOne).toHaveAttribute("aria-pressed", "true");

    await monthButtons.first().click();
    await expect(month).toContainText("اسفند");
    await expect(month).toContainText("۱۴۰۴");
    await expect(days.getByRole("button")).toHaveCount(29);
    await expect(days.getByRole("button", { pressed: true })).toHaveCount(0);
    await monthButtons.last().click();
    await expect(month).toContainText("فروردین");
    await expect(month).toContainText("۱۴۰۵");
    await expect(dayOne).toHaveAttribute("aria-pressed", "true");
    expect(writes).toEqual([]);

    const [saved] = await Promise.all([
      page.waitForResponse((response) => isDatePatch(response.request())),
      dayTwo.click(),
    ]);
    expect(saved.ok()).toBe(true);
    expect(saved.request().postDataJSON()).toEqual({ first_used: nextDay });
    expect(new Date((await saved.json()).first_used).toISOString()).toBe(
      nextDay,
    );
    await expect(dayTwo).toHaveAttribute("aria-pressed", "true");

    const [cleared] = await Promise.all([
      page.waitForResponse((response) => isDatePatch(response.request())),
      calendar.getByRole("button", { name: "پاک کردن", exact: true }).click(),
    ]);
    expect(cleared.ok()).toBe(true);
    await expect(calendar).toBeHidden();
    await expect(trigger).toHaveText("—");
    expect(writes).toEqual([{ first_used: nextDay }, { first_used: null }]);
    const current = await request.get(url);
    await expect(current).toBeOK();
    const spoolAfter = await current.json();
    expect(spoolAfter).not.toHaveProperty("first_used");
    expect(new Date(spoolAfter.last_used).toISOString()).toBe(lastUsed);
  } finally {
    await page.close();
    await expect(
      await request.delete(`/api/v1/filament/${filamentId}?cascade=true`),
    ).toBeOK();
  }
});

test.describe("Gregorian calendar", () => {
  test.use({ locale: "en-GB", timezoneId: "Europe/Zurich" });

  test("choosing a day across daylight saving keeps its local time", async ({
    page,
    request,
  }) => {
    const filament = await post(request, "/filament", {
      name: unique("Gregorian calendar"),
      material: "PLA",
      density: 1.24,
      diameter: 1.75,
    });
    try {
      const source = await post(request, "/spool", {
        filament_id: filament.id,
        first_used: "2026-03-28T10:25:00Z",
      });
      await page.addInitScript(() =>
        localStorage.setItem("PARAGLIDE_LOCALE", "en"),
      );
      await page.goto(`/?sel=spool:${source.id}`);
      await page.locator(".insp .dtf > button").first().click();
      const calendar = page
        .getByRole("dialog")
        .filter({ has: page.locator(".month-label") });
      await expect(calendar.locator(".month-label")).toHaveText("March 2026");
      await expect(
        calendar.getByRole("button", { name: "28", exact: true }),
      ).toHaveAttribute("aria-pressed", "true");
      const [response] = await Promise.all([
        page.waitForResponse(
          (res) =>
            res.request().method() === "PATCH" &&
            new URL(res.url()).pathname === `/api/v1/spool/${source.id}`,
        ),
        calendar.getByRole("button", { name: "29", exact: true }).click(),
      ]);
      expect(response.ok()).toBe(true);
      expect(response.request().postDataJSON()).toEqual({
        first_used: "2026-03-29T09:25:00.000Z",
      });
    } finally {
      await page.close();
      await expect(
        await request.delete(`/api/v1/filament/${filament.id}?cascade=true`),
      ).toBeOK();
    }
  });
});
