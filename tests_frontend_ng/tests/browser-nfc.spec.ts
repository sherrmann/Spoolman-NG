import { randomBytes } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { seedSpool, unique } from "./helpers";

type RecordBytes = { type: string; bytes: number[] };
interface NfcTestWindow extends Window {
  nfcTest: { readers: Set<EventTarget>; tagRequests: number };
}

async function installReader(page: Page, autoNavigate = false) {
  await page.addInitScript((autoNavigate) => {
    if (autoNavigate)
      localStorage.setItem("spoolman-v2-scanner-auto-navigate", "true");
    const state = { readers: new Set<EventTarget>(), tagRequests: 0 };
    (window as unknown as NfcTestWindow).nfcTest = state;
    const fetch = window.fetch;
    window.fetch = (input, init) => {
      const target = input instanceof Request ? input.url : String(input);
      if (new URL(target, location.href).searchParams.has("tag"))
        state.tagRequests++;
      return fetch(input, init);
    };
    class SimulatedReader extends EventTarget {
      async scan(options?: { signal?: AbortSignal }) {
        state.readers.add(this);
        options?.signal?.addEventListener(
          "abort",
          () => state.readers.delete(this),
          { once: true },
        );
      }
    }
    Object.defineProperty(window, "NDEFReader", {
      value: SimulatedReader,
      configurable: true,
    });
  }, autoNavigate);
}

function textRecord(text: string, type = "text"): RecordBytes {
  return { type, bytes: Array.from(new TextEncoder().encode(text)) };
}

function tigerTagRecord(): RecordBytes {
  const bytes = new Uint8Array(144);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 0x5bf59264);
  view.setUint32(4, 41);
  view.setUint16(8, 7);
  view.setUint8(13, 1);
  return { type: "tigertag.io:maker", bytes: Array.from(bytes) };
}

async function tapTag(
  page: Page,
  serialNumber: string,
  records: RecordBytes[] = [],
) {
  const recipients = await page.evaluate(
    ({ serialNumber, records }) => {
      const message = {
        records: records.map(({ type, bytes }) => {
          const buffer = new Uint8Array(bytes.length + 4);
          buffer.set(bytes, 2);
          return {
            recordType: type,
            data: new DataView(buffer.buffer, 2, bytes.length),
          };
        }),
      };
      const { readers } = (window as unknown as NfcTestWindow).nfcTest;
      const active = [...readers];
      for (const reader of active) {
        reader.dispatchEvent(
          Object.assign(new Event("reading"), { serialNumber, message }),
        );
      }
      return active.length;
    },
    { serialNumber, records },
  );
  expect(recipients).toBe(1);
}

const panel = (page: Page) =>
  page.getByRole("dialog", { name: "QR Code Scanner" });
const scan = (page: Page) =>
  panel(page).getByRole("button", { name: "Scan NFC Tag" });
const create = (page: Page) =>
  panel(page).getByRole("button", { name: "Create Spool from Tag" });
const readerCount = (page: Page) =>
  page.evaluate(
    () => (window as unknown as NfcTestWindow).nfcTest.readers.size,
  );

async function openBrowserNfc(page: Page) {
  await page.getByRole("button", { name: "QR Code Scanner" }).click();
  await panel(page).getByRole("button", { name: "Browser NFC" }).click();
}

for (const [id, record] of [
  ["42", textRecord("WEB+SPOOLMAN:S-42")],
  [
    "9007199254740993",
    textRecord(
      "https://other.invalid/spoolman/spool/show/9007199254740993",
      "url",
    ),
  ],
] as const) {
  test(
    "a phone NFC record opens local spool " + id + " without a UID lookup",
    async ({ page }) => {
      await installReader(page);
      await page.goto("/", { waitUntil: "networkidle" });
      const origin = new URL(page.url()).origin;
      await openBrowserNfc(page);
      await scan(page).click();
      const opened = page.waitForURL(
        new RegExp("sel=spool(?::|%3A)" + id + "\\b"),
      );
      await tapTag(page, "07:aa:ff:12:11:01:02", [record]);
      await opened;
      expect(new URL(page.url()).origin).toBe(origin);
      const tagRequests = await page.evaluate(
        () => (window as unknown as NfcTestWindow).nfcTest.tagRequests,
      );
      expect(tagRequests).toBe(0);
      await expect.poll(() => readerCount(page)).toBe(0);
    },
  );
}

test("a read-only user opens a known UID once with background navigation enabled", async ({
  page,
  request,
}) => {
  const { spoolId } = await seedSpool(
    request,
    "Phone NFC",
    unique("Shelf NFC"),
  );
  const serial = ["04", ...Array.from(randomBytes(6), (byte) => byte.toString(16).padStart(2, "0"))].join(":");
  const uid = serial.replace(/:/g, "").toUpperCase();
  const bound = await request.post("/api/v1/spool/" + spoolId + "/tag", {
    data: { uid },
  });
  expect(bound.status()).toBe(201);
  await installReader(page, true);
  await page.route("**/api/v1/auth/me", (route) =>
    route.fulfill({ json: { username: "reader", role: "readonly" } }),
  );
  await page.goto("/", { waitUntil: "networkidle" });
  await expect.poll(() => readerCount(page)).toBe(1);
  await openBrowserNfc(page);
  await expect.poll(() => readerCount(page)).toBe(0);
  await scan(page).click();
  await tapTag(page, serial);
  await expect(page).toHaveURL(
    new RegExp("sel=spool(?::|%3A)" + spoolId + "\\b"),
  );
  await expect.poll(() => readerCount(page)).toBe(1);
  await tapTag(page, serial);
  const tagRequests = await page.evaluate(
    () => (window as unknown as NfcTestWindow).nfcTest.tagRequests,
  );
  expect(tagRequests).toBe(2);
});

test("a phone TigerTag previews without writing and sends its canonical UID on explicit create", async ({
  page,
}) => {
  await installReader(page);
  const serial =
    "07-AA-" +
    Array.from(crypto.getRandomValues(new Uint8Array(5)), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("-");
  const uid = serial.replace(/-/g, "").toUpperCase();
  let writes = 0;
  await page.route("**/api/v1/nfc/create-from-tag", async (route) => {
    writes++;
    expect(route.request().postDataJSON()).toMatchObject({
      tag_type: "tigertag",
      nfc_tag_uid: uid,
    });
    await route.continue();
  });
  await page.goto("/", { waitUntil: "networkidle" });
  await openBrowserNfc(page);
  await scan(page).click();
  await tapTag(page, serial, [tigerTagRecord()]);
  await expect(panel(page)).toContainText(uid);
  await expect(panel(page)).toContainText("1.75 mm");
  expect(writes).toBe(0);
  const created = page.waitForResponse("**/api/v1/nfc/create-from-tag");
  await create(page).click();
  const result = await (await created).json();
  expect(result.success).toBe(true);
  await expect(page).toHaveURL(
    new RegExp("sel=spool(?::|%3A)" + result.spool_id + "\\b"),
  );
  expect(writes).toBe(1);
});

test("a read-only phone user can preview TigerTag data without a create action", async ({
  page,
}) => {
  await installReader(page);
  await page.route("**/api/v1/auth/me", (route) =>
    route.fulfill({ json: { username: "reader", role: "readonly" } }),
  );
  await page.goto("/", { waitUntil: "networkidle" });
  await openBrowserNfc(page);
  await scan(page).click();
  await tapTag(page, "08:aa:ff:22:11:01:02", [tigerTagRecord()]);
  await expect(panel(page)).toContainText("1.75 mm");
  await expect(panel(page)).toContainText("No matching spool found for this tag.");
  await expect(create(page)).toBeHidden();
});

test("conflicting phone records do not navigate, and closing cancels the next scan", async ({
  page,
}) => {
  await installReader(page);
  await page.goto("/", { waitUntil: "networkidle" });
  const before = page.url();
  await openBrowserNfc(page);
  await scan(page).click();
  await tapTag(page, "", [
    textRecord("WEB+SPOOLMAN:S-1"),
    textRecord("WEB+SPOOLMAN:S-2"),
  ]);
  await expect(panel(page).getByRole("alert")).toContainText(
    "This tag contains conflicting NFC records.",
  );
  await expect(page).toHaveURL(before);
  await scan(page).click();
  await expect.poll(() => readerCount(page)).toBe(1);
  await page.keyboard.press("Escape");
  await expect(panel(page)).toBeHidden();
  await expect.poll(() => readerCount(page)).toBe(0);
});
