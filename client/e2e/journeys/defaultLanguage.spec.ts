import type { Page } from "@playwright/test";
import { APP_BASE_URL } from "../constants";
import { expect, test } from "../fixtures";

// UK English is the default when neither the browser nor the user picks a supported
// language: fallbackLng ["en-GB", "en"]. A Vietnamese browser (unsupported locale)
// must land on British strings; an American browser keeps US English via `en`.

test.describe("default language resolution", () => {
  for (const [locale, documentLanguage, colour] of [
    ["fa-IR", "fa-IR", "رنگ"],
    ["de-CH", "de-DE", "Farbe"],
    ["zh-TW", "zh-TW", "顏色"],
    ["pt-Latn", "pt-PT", "Cor"],
    ["nb", "nb-NO", "Farge"],
    ["en-AU", "en-GB", "Colour"],
  ]) {
    test.describe(`regional browser preference ${locale}`, () => {
      test.use({ locale });

      test("loads the matching spool catalogue", async ({ page }) => {
        await page.goto(`${APP_BASE_URL}/spool`);
        await expect(page.locator("html")).toHaveAttribute("lang", documentLanguage);
        await expect(page.getByRole("button", { name: colour })).toBeVisible();
      });
    });
  }

  test.describe("undetermined language with a known region", () => {
    test.use({ locale: "de-DE" });

    test("continues to the supported browser language", async ({ page }) => {
      await page.goto(`${APP_BASE_URL}/spool?lng=und-IR`);
      await expect(page.locator("html")).toHaveAttribute("lang", "de-DE");
      await expect(page.getByRole("button", { name: "Farbe" })).toBeVisible();
    });
  });

  test.describe("language picker on a narrow phone", () => {
    test.use({ locale: "de", viewport: { width: 320, height: 700 }, hasTouch: true });

    test("switches language by touch with both clients enabled", async ({ page, request }) => {
      const response = await request.get(`${APP_BASE_URL}/api/v1/info`);
      expect(response.ok()).toBe(true);
      const info = { ...(await response.json()), client_switch_enabled: true, clients_available: ["react", "svelte"] };
      await page.route("**/api/v1/info", (route) => route.fulfill({ json: info }));
      await page.goto(`${APP_BASE_URL}/settings`);
      await expect(page.locator("header .ant-segmented")).toHaveCount(2);
      const picker = page.getByRole("button", { name: /Deutsch/ });
      const support = page.getByRole("link", { name: /Ko-fi/i });
      for (const control of [picker, support]) {
        await expect(control).toBeVisible();
        const reachable = await control.evaluate((element) => {
          const { x, y, width, height } = element.getBoundingClientRect();
          return x >= 0 && element.contains(document.elementFromPoint(x + width / 2, y + height / 2));
        });
        expect(reachable).toBe(true);
      }
      await picker.tap();
      await page.getByRole("menuitem", { name: "فارسی", exact: true }).tap();
      await expect(page.locator("html")).toHaveAttribute("lang", "fa-IR");
      await page.unroute("**/api/v1/info");
      await page.reload();
      await expect(page.getByRole("button", { name: /فارسی/ })).toBeVisible();
    });
  });

  test.describe("language picker with a keyboard", () => {
    test.use({ locale: "de-DE", viewport: { width: 1440, height: 900 } });

    async function deferGermanComponents(page: Page) {
      let releaseLocale!: () => void;
      const pendingLocale = new Promise<void>((resolve) => {
        releaseLocale = resolve;
      });
      await page.route("**/assets/de_DE-*.js", async (route) => {
        await pendingLocale;
        await route.continue();
      });
      await page.route("**/api/v1/field/printer", (route) => route.fulfill({ json: [] }));
      return releaseLocale;
    }

    test("keeps the menu open as the UI locale loads and returns focus on Escape", async ({ page }) => {
      const releaseLocale = await deferGermanComponents(page);
      try {
        await page.goto(`${APP_BASE_URL}/settings/extra/printer`, { waitUntil: "domcontentloaded" });
        const picker = page.getByRole("button", { name: /Deutsch/ });
        await picker.press("Enter");
        const language = page.getByRole("menuitem", { name: "فارسی", exact: true });
        await expect(language).toBeVisible();
        releaseLocale();
        await expect(page.getByRole("img", { name: "Keine Daten", exact: true })).toBeVisible();
        await expect(language).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(language).toBeHidden();
        await expect(picker).toBeFocused();
      } finally {
        releaseLocale();
      }
    });

    test("keeps the selected language when an earlier component translation arrives late", async ({ page }) => {
      const releaseLocale = await deferGermanComponents(page);
      try {
        await page.goto(`${APP_BASE_URL}/settings/extra/printer`, { waitUntil: "domcontentloaded" });
        await page.getByRole("button", { name: /Deutsch/ }).press("Enter");
        await page.getByRole("menuitem", { name: "فارسی", exact: true }).click();
        const emptyTable = page.getByRole("img", { name: "داده‌ای موجود نیست", exact: true });
        await expect(emptyTable).toBeVisible();
        const lateResponse = page.waitForResponse("**/assets/de_DE-*.js");
        releaseLocale();
        await (await lateResponse).finished();
        await page.waitForLoadState("networkidle");
        await expect(page.locator("html")).toHaveAttribute("lang", "fa-IR");
        await expect(emptyTable).toBeVisible();
      } finally {
        releaseLocale();
      }
    });
  });

  test.describe("unsupported browser locale falls back to UK English", () => {
    test.use({ locale: "vi-VN" });

    test("spool list shows British spellings", async ({ page }) => {
      await page.goto(`${APP_BASE_URL}/spool`);
      await expect(page.getByRole("button", { name: "Colour" })).toBeVisible();
    });
  });

  test.describe("American browser locale keeps US English", () => {
    test.use({ locale: "en-US" });

    test("spool list shows US spellings", async ({ page }) => {
      await page.goto(`${APP_BASE_URL}/spool`);
      // Substring match: the icon contributes "bg-colors" to the accessible name, and
      // "Color" is not a substring of "Colour", so this cannot false-positive on UK.
      await expect(page.getByRole("button", { name: "Color" })).toBeVisible();
    });
  });
});
