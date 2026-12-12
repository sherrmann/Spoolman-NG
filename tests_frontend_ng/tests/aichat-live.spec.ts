import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import {
  expect,
  test,
  type APIRequestContext,
  type Page,
} from "@playwright/test";
import { unique } from "./helpers";

test.skip(
  process.env.SPOOLMAN_LOCAL_PROVIDER_TEST !== "1",
  "Requires a disposable Spoolman backend that can reach a provider on the test runner's loopback",
);

test.use({ serviceWorkers: "block" });

async function setting(
  request: APIRequestContext,
  key: string,
  value: unknown,
) {
  const response = await request.post(`/api/v1/setting/${key}`, {
    headers: { "Content-Type": "application/json" },
    data: JSON.stringify(JSON.stringify(value)),
  });
  expect(response.ok(), await response.text()).toBe(true);
}

async function post(request: APIRequestContext, path: string, data: object) {
  const response = await request.post(`/api/v1/${path}`, { data });
  expect(response.ok(), await response.text()).toBe(true);
  return response.json();
}

async function ask(page: Page, question: string) {
  await page.getByRole("button", { name: "Ask the assistant" }).click();
  const drawer = page.getByRole("dialog", { name: "Assistant" });
  await drawer.getByRole("textbox").fill(question);
  await drawer.getByRole("button", { name: "Send" }).click();
  return drawer;
}

for (const client of ["react", "svelte"]) {
  test(`${client} preserves chat search results and cancels without writing`, async ({
    page,
    context,
    request,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    const label = unique("Chat PETG");
    const vendor = await post(request, "vendor", {
      name: `${label} Manufacturer`,
    });
    async function spool(name: string, color_hex: string, overrides = {}) {
      const filament = await post(request, "filament", {
        name: `${label} ${name}`,
        vendor_id: vendor.id,
        material: "PETG",
        article_number: `${label} catalogue`,
        density: 1.24,
        diameter: 1.75,
        weight: 1000,
        spool_weight: 200,
        color_hex,
      });
      return post(request, "spool", {
        filament_id: filament.id,
        location: "Shelf South",
        lot_nr: "Batch-123",
        ...overrides,
      });
    }
    const black = await spool("Black", "000000");
    const red = await spool("Red", "ff0000");
    const archived = await spool("Archived black", "000000", {
      archived: true,
    });
    await spool("Different lot", "000000", { lot_nr: "Unrelated" });

    const calls: Array<{
      messages: Array<{
        role: string;
        content?: string;
        tool_call_id?: string;
      }>;
    }> = [];
    const provider = createServer(async (req, res) => {
      try {
        if (req.url !== "/v1/chat/completions" || req.method !== "POST") {
          res.writeHead(404).end();
          return;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(
          Buffer.concat(chunks).toString(),
        ) as (typeof calls)[number];
        calls.push(body);
        const last = body.messages.at(-1)?.content ?? "";
        let message: object = { role: "assistant", content: "Done." };
        if (last === "Show black PETG") {
          message = {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "find",
                type: "function",
                function: {
                  name: "find_spools",
                  arguments: JSON.stringify({
                    material: "pet",
                    vendor: label,
                    location: "shelf",
                    lot_nr: '"Batch-123"',
                    color_hex: "#000000",
                    query: `"${label} catalogue"`,
                    include_archived: true,
                  }),
                },
              },
            ],
          };
        } else if (body.messages.at(-1)?.tool_call_id === "find") {
          const matches = JSON.parse(last) as {
            spools: Array<{ id: number; remaining_weight_g: number }>;
          };
          message = {
            role: "assistant",
            content: matches.spools
              .map(
                (row) => `Spool ${row.id}: ${row.remaining_weight_g} g left.`,
              )
              .join(" "),
          };
        } else if (last === "Delete the black spool") {
          message = {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "delete",
                type: "function",
                function: {
                  name: "delete_spool",
                  arguments: JSON.stringify({ spool_id: black.id }),
                },
              },
            ],
          };
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message }] }));
      } catch {
        res.writeHead(500).end();
      }
    });
    await new Promise<void>((resolve) =>
      provider.listen(0, "127.0.0.1", resolve),
    );
    try {
      await setting(
        request,
        "ai_base_url",
        `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`,
      );
      await setting(request, "ai_model", "mock-chat-model");
      await setting(request, "ai_feature_chat", true);
      await context.addCookies([
        { name: "spoolman_ui", value: client, url: baseURL! },
      ]);
      const secret = "synthetic-privacy-probe";
      const viewParams = new URLSearchParams({ api_token: secret });
      if (client === "react") {
        viewParams.set(
          "chatFilters",
          JSON.stringify({
            material: "PETG",
            color_hex: "000000",
            location: "Shelf South",
            query: secret,
            unknown: secret,
          }),
        );
      } else {
        for (const [field, value] of [
          ["material", "PETG"],
          ["color", "000000:20"],
          ["location", "Shelf South"],
          ["search", secret],
          ["unrecognized", secret],
        ]) {
          viewParams.append("f", `${field}:${encodeURIComponent(value)}`);
        }
      }
      await page.goto(
        `${client === "react" ? "/spool" : "/"}?${viewParams}#${secret}`,
        {
          waitUntil: "networkidle",
        },
      );
      const drawer = await ask(page, "Show black PETG");
      const link = drawer.getByRole("link", { name: "View in Spools list" });
      await expect(link).toBeVisible();
      await expect(drawer).toContainText(`Spool ${black.id}: 1000 g left.`);
      await expect(drawer).toContainText(`Spool ${archived.id}: 1000 g left.`);

      const results = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
          url.pathname === "/api/v1/spool" &&
          url.searchParams.get("color_hex") === "000000"
        );
      });
      await link.click();
      const response = await results;
      const params = new URL(response.url()).searchParams;
      expect(params.get("color_similarity_threshold")).toBe("20");
      expect(params.get("filament.material")).toBe("pet");
      expect(params.get("filament.vendor.name")).toBe(label);
      expect(params.get("location")).toBe("shelf");
      expect(params.get("lot_nr")).toBe('"Batch-123"');
      expect(params.get("search")).toBe(`"${label} catalogue"`);
      expect(params.get("allow_archived")).toBe("true");
      expect(params.has("archived")).toBe(false);
      expect(response.ok(), await response.text()).toBe(true);
      const rows = (await response.json()) as Array<{ id: number }>;
      expect(rows.map(({ id }) => id).sort()).toEqual(
        [black.id, archived.id].sort(),
      );
      await expect(page.getByText(`${label} Black`).first()).toBeVisible();
      await expect(page.getByText(`${label} Red`)).toHaveCount(0);

      const before = await request.get(`/api/v1/spool/${black.id}`);
      expect(before.ok()).toBe(true);
      const snapshot = await before.json();
      const confirmation = await ask(page, "Delete the black spool");
      const cancel = confirmation.getByRole("button", {
        name: "Cancel",
        exact: true,
      });
      await expect(cancel).toBeVisible();
      const turn = page.waitForResponse(
        (response) =>
          response.url().endsWith("/api/v1/ai/chat") &&
          response.request().postDataJSON().decision === "cancel",
      );
      await cancel.click();
      const cancelled = await turn;
      expect(cancelled.ok()).toBe(true);
      expect(await cancelled.text()).toContain("event: cancelled");
      const after = await request.get(`/api/v1/spool/${black.id}`);
      expect(after.ok()).toBe(true);
      expect(await after.json()).toEqual(snapshot);
      expect((await request.get(`/api/v1/spool/${red.id}`)).ok()).toBe(true);
      const searchCalls = calls.filter(
        ({ messages }) => messages.at(-1)?.content === "Show black PETG",
      );
      expect(searchCalls).toHaveLength(1);
      const providerContext = searchCalls[0].messages.find(
        ({ role }) => role === "system",
      )?.content;
      expect(providerContext).toContain("Spools list");
      expect(providerContext).toContain("Archive scope: active");
      expect(providerContext).toContain("Material: PETG");
      expect(providerContext).toContain("Color: #000000 (similarity threshold 20)");
      expect(providerContext).toContain("Location: Shelf South");
      expect(providerContext).toContain("Free-text filter active");
      expect(JSON.stringify(calls)).not.toContain(secret);
      const deleteCalls = calls.filter(
        ({ messages }) => messages.at(-1)?.content === "Delete the black spool",
      );
      expect(deleteCalls).toHaveLength(1);
      const linkedContext = deleteCalls[0].messages.find(
        ({ role }) => role === "system",
      )?.content;
      expect(linkedContext).toContain("Archive scope: both");
      expect(linkedContext).toContain("Material: pet");
      expect(linkedContext).toContain(`Manufacturer: ${label}`);
      expect(linkedContext).toContain("Batch-123");
      expect(providerContext).toContain("locale: en");
      expect(providerContext).toContain("Do not use any emoji.");
    } finally {
      try {
        await setting(request, "ai_feature_chat", false);
        await setting(request, "ai_base_url", "");
        await setting(request, "ai_model", "");
      } finally {
        provider.closeAllConnections();
        await new Promise<void>((resolve) => provider.close(() => resolve()));
      }
    }
  });
}
