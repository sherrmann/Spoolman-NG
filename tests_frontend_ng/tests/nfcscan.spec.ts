import { randomBytes } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { seedSpool, unique } from "./helpers";

const statusPath = "**/api/v1/nfc/status";
const readPath = "**/api/v1/nfc/read";
const createPath = "**/api/v1/nfc/create-from-tag";
const scanner = (page: Page) =>
  page.getByRole("dialog", { name: "QR Code Scanner" });
const serverMode = (page: Page) =>
  scanner(page).getByRole("button", { name: "Server NFC" });
const scanTag = (page: Page) =>
  scanner(page).getByRole("button", { name: "Scan NFC Tag" });
const createSpool = (page: Page) =>
  scanner(page).getByRole("button", { name: "Create Spool from Tag" });

async function openScanner(page: Page) {
  await page.goto("/", { waitUntil: "networkidle" });
  await page.getByRole("button", { name: "QR Code Scanner" }).click();
  await expect(scanner(page)).toBeVisible();
}

async function connectReader(page: Page) {
  await page.route(statusPath, (route) =>
    route.fulfill({ json: { enabled: true, status: "connected" } }),
  );
}

test("a connected USB reader opens a known spool with camera permission denied", async ({
  page,
  request,
}) => {
  const { spoolId } = await seedSpool(
    request,
    "Known USB tag",
    unique("NFC shelf"),
  );
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      throw new DOMException("Camera permission denied", "NotAllowedError");
    };
  });
  await connectReader(page);
  let reads = 0;
  await page.route(readPath, async (route) => {
    reads++;
    expect(route.request().method()).toBe("POST");
    expect(route.request().postData()).toBeNull();
    await route.fulfill({ json: { success: true, spool_id: spoolId } });
  });
  await openScanner(page);
  await serverMode(page).click();
  expect(reads).toBe(0);
  await scanTag(page).click();
  await expect(page).toHaveURL(
    new RegExp("sel=spool(?::|%3A)" + spoolId + "\\b"),
  );
  await expect(scanner(page)).toBeHidden();
  expect(reads).toBe(1);
});

test("a reader timeout leaves the scanner open and retry preserves the exact matched ID", async ({
  page,
}) => {
  await connectReader(page);
  let reads = 0;
  await page.route(readPath, (route) => {
    if (++reads === 1) {
      return route.fulfill({
        json: {
          success: false,
          message: "No tag detected. Please place a tag on the reader.",
        },
      });
    }
    return route.fulfill({
      contentType: "application/json",
      body: '{"success":true,"spool_id":9007199254740993}',
    });
  });
  await openScanner(page);
  await serverMode(page).click();
  await scanTag(page).click();
  await expect(scanner(page)).toContainText(
    "No tag detected. Please place a tag on the reader.",
  );
  await expect(createSpool(page)).toBeHidden();
  const matched = page.waitForURL(/sel=spool(?::|%3A)9007199254740993\b/);
  await scanTag(page).click();
  await matched;
  expect(reads).toBe(2);
});

for (const [label, read, type, preview] of [
  [
    "TigerTag+",
    {
      tag_format: "tigertag+",
      tag_data: {
        id_tigertag: 0xbc0fcb97,
        id_product: 41,
        id_material: 7,
        id_diameter: 56,
        id_brand: 0,
        diameter_mm: 1.75,
        color_hex: "AA7733",
        weight: 1000,
        timestamp: 424242,
      },
    },
    "tigertag",
    "1000",
  ],
  [
    "Qidi",
    {
      tag_format: "qidi",
      qidi_data: {
        manufacturer_code: 1,
        material_code: 1,
        color_code: 4,
        material_name: "PLA",
        material_type: "PLA",
        color_name: "Red",
        color_hex: "FF0000",
      },
    },
    "qidi",
    "PLA",
  ],
] as const) {
  test(
    label +
      " data is previewed and the explicit create submits the scanned UID",
    async ({ page }) => {
      const uid = randomBytes(7).toString("hex");
      await connectReader(page);
      await page.route(readPath, (route) =>
        route.fulfill({
          json: {
            ...read,
            success: true,
            nfc_tag_uid: uid,
            spool_id: null,
            message: "Tag read but no matching spool found.",
          },
        }),
      );
      let creates = 0;
      await page.route(createPath, async (route) => {
        creates++;
        expect(route.request().postDataJSON()).toMatchObject({
          tag_type: type,
          nfc_tag_uid: uid,
        });
        await route.continue();
      });
      await openScanner(page);
      await serverMode(page).click();
      await scanTag(page).click();
      await expect(scanner(page)).toContainText(preview);
      await expect(createSpool(page)).toBeVisible();
      expect(creates).toBe(0);

      const created = page.waitForResponse(createPath);
      await createSpool(page).click();
      const response = await created;
      expect(response.ok()).toBe(true);
      const { success, spool_id: spoolId } = await response.json();
      expect(success).toBe(true);
      expect(spoolId).toBeTruthy();
      expect(creates).toBe(1);
      await expect(page).toHaveURL(
        new RegExp("sel=spool(?::|%3A)" + spoolId + "\\b"),
      );
    },
  );
}

test("an unsupported tag offers no create action", async ({ page }) => {
  await connectReader(page);
  await page.route(readPath, (route) =>
    route.fulfill({
      json: {
        success: true,
        tag_format: "tigertag",
        tag_data: { id_tigertag: 0, id_product: 0 },
        nfc_tag_uid: "deadbeef",
      },
    }),
  );
  await openScanner(page);
  await serverMode(page).click();
  await scanTag(page).click();
  await expect(scanner(page)).toContainText(
    "This tag has no supported filament data.",
  );
  await expect(createSpool(page)).toBeHidden();
  await expect(scanTag(page)).toBeEnabled();
});

test("a recognized tag without a UID cannot create a spool", async ({
  page,
}) => {
  await connectReader(page);
  await page.route(readPath, (route) =>
    route.fulfill({
      json: {
        success: true,
        tag_format: "tigertag",
        tag_data: { id_tigertag: 0x5bf59264, id_material: 7, weight: 1000 },
        nfc_tag_uid: null,
      },
    }),
  );
  await openScanner(page);
  await serverMode(page).click();
  await scanTag(page).click();
  await expect(scanner(page)).toContainText("1000");
  await expect(scanner(page)).toContainText(
    "The tag could not be identified. Scan it again before creating a spool.",
  );
  await expect(createSpool(page)).toBeHidden();
});

test("an uncertain create does not offer another submit for the same read", async ({
  page,
}) => {
  await connectReader(page);
  await page.route(readPath, (route) =>
    route.fulfill({
      json: {
        success: true,
        tag_format: "tigertag",
        tag_data: { id_tigertag: 0x5bf59264, id_material: 7, weight: 1000 },
        nfc_tag_uid: "0b11223344",
      },
    }),
  );
  await page.route(createPath, (route) => route.abort("failed"));
  await openScanner(page);
  await serverMode(page).click();
  await scanTag(page).click();
  await createSpool(page).click();
  await expect(scanner(page)).toContainText(
    "The spool may have been created. Check the Library before scanning the tag again.",
  );
  await expect(createSpool(page)).toBeHidden();
  await expect(scanTag(page)).toBeEnabled();
});

test("a pending read blocks another read, and closing discards its result", async ({
  page,
}) => {
  await connectReader(page);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  let handled!: () => void;
  const finished = new Promise<void>((resolve) => {
    handled = resolve;
  });
  await page.route(readPath, async (route) => {
    try {
      await pending;
      await route.fulfill({ json: { success: true, spool_id: 999999999 } });
    } finally {
      handled();
    }
  });
  await openScanner(page);
  await serverMode(page).click();
  const before = page.url();
  const requested = page.waitForRequest(readPath);
  try {
    await scanTag(page).click();
    await requested;
    await expect(scanTag(page)).toBeDisabled();
    await scanner(page)
      .getByRole("button", { name: "Close", exact: true })
      .click();
    await expect(scanner(page)).toBeHidden();
  } finally {
    release();
  }
  await finished;
  await page.getByRole("button", { name: "QR Code Scanner" }).click();
  await serverMode(page).click();
  await expect(scanTag(page)).toBeEnabled();
  await expect(page).toHaveURL(before);
});

test("a disabled reader leaves the QR scanner available", async ({ page }) => {
  await page.route(statusPath, (route) =>
    route.fulfill({ json: { enabled: false, status: "disabled" } }),
  );
  const inspected = page.waitForResponse(statusPath);
  await openScanner(page);
  await inspected;
  await expect(serverMode(page)).toBeHidden();
  await expect(
    scanner(page).getByRole("button", { name: "Move spool" }),
  ).toBeVisible();
});

test("a read-only user cannot initiate a connected server scan", async ({
  page,
}) => {
  await connectReader(page);
  await page.route("**/api/v1/auth/me", (route) =>
    route.fulfill({ json: { username: "reader", role: "readonly" } }),
  );
  await openScanner(page);
  await expect(serverMode(page)).toBeHidden();
  await expect(scanner(page)).toBeVisible();
});
