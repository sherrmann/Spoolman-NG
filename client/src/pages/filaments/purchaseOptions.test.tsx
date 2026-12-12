import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { apiFetch } from "../../utils/authReloadHandler";
import { PurchaseOptionsButton } from "./purchaseOptions";

vi.mock("@refinedev/core", () => ({
  useTranslate: () => (key: string, params?: Record<string, string>) =>
    [key, params?.regions, params?.filament].filter(Boolean).join(" "),
}));
vi.mock("../../utils/authReloadHandler", () => ({ apiFetch: vi.fn() }));
vi.mock("../../utils/url", () => ({ getAPIURL: () => "/subpath/api/v1" }));

const lookupUrl = "/subpath/api/v1/filament/47/purchase-options";
const visibilityUrl = "/subpath/api/v1/setting/purchase_links_enabled";
const regionUrl = "/subpath/api/v1/setting/purchase_regions";
const shopUrl = "https://store.example/sku/00127";
async function setup(offers: Response, setting: string) {
  vi.mocked(apiFetch).mockImplementation(async (url) => {
    if (url === visibilityUrl) return Response.json({ value: "true" });
    if (url === lookupUrl) return offers;
    if (url === regionUrl) return Response.json({ value: setting });
    throw new Error(`Unexpected request: ${url}`);
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <PurchaseOptionsButton
        filament={{ id: 47, name: "Berry", density: 1, diameter: 1.75, extra: {}, registered: "" }}
      />
    </QueryClientProvider>,
  );
  const button = await screen.findByRole("button", { name: "purchase_options.button" });
  expect(apiFetch).toHaveBeenCalledTimes(1);
  expect(apiFetch).toHaveBeenCalledWith(visibilityUrl);
  fireEvent.click(button);
}

describe("purchase options", () => {
  beforeEach(() => vi.resetAllMocks());

  it("hides the button when links are disabled for the instance", () => {
    const client = new QueryClient();
    client.setQueryData(["settings", "purchase_links_enabled"], { value: "false" });
    render(
      <QueryClientProvider client={client}>
        <PurchaseOptionsButton
          filament={{ id: 47, name: "Berry", density: 1, diameter: 1.75, extra: {}, registered: "" }}
        />
      </QueryClientProvider>,
    );
    expect(screen.queryByRole("button")).toBeNull();
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it("loads only on request and shows the plain destination, shop and shipping regions", async () => {
    await setup(Response.json([{ store: "Example", ships_to: ["CH", "DE"], url: shopUrl }]), '["CH"]');
    expect(await screen.findByRole("link", { name: shopUrl })).toHaveAttribute("href", shopUrl);
    expect(screen.getByText("Example")).toBeInTheDocument();
    expect(screen.getByText("purchase_options.filter CH")).toBeInTheDocument();
    expect(screen.getByText("purchase_options.ships_to CH, DE")).toBeInTheDocument();
    expect(screen.getByText("purchase_options.availability")).toBeInTheDocument();
    expect(
      vi
        .mocked(apiFetch)
        .mock.calls.map(([url]) => url)
        .sort(),
    ).toEqual([lookupUrl, visibilityUrl, regionUrl]);
  });

  it("reports an empty catalog match when no regions are selected", async () => {
    await setup(Response.json([]), "[]");
    expect(await screen.findByText("purchase_options.empty")).toBeInTheDocument();
    expect(screen.getByText("purchase_options.all_regions")).toBeInTheDocument();
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("refreshes the instance filter on each open when the operator changes it elsewhere", async () => {
    await setup(Response.json([]), '["CH"]');
    expect(await screen.findByText("purchase_options.filter CH")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    vi.mocked(apiFetch).mockImplementation(async (url) =>
      url === regionUrl ? Response.json({ value: '["US"]' }) : Response.json([]),
    );
    fireEvent.click(screen.getByRole("button", { name: "purchase_options.button" }));
    expect(await screen.findByText("purchase_options.filter US")).toBeInTheDocument();
    expect(screen.queryByText("purchase_options.filter CH")).toBeNull();
  });

  it("distinguishes a failed lookup from an empty match and lets the operator retry", async () => {
    await setup(new Response(null, { status: 503 }), "invalid");
    expect(await screen.findByRole("alert")).toHaveTextContent("purchase_options.error");
    expect(screen.getByText("purchase_options.filter_unknown")).toBeInTheDocument();
    expect(screen.queryByText("purchase_options.empty")).toBeNull();
    expect(screen.queryByRole("link")).toBeNull();
    vi.mocked(apiFetch).mockImplementation(async (url) =>
      url === regionUrl
        ? Response.json({ value: '["CH"]' })
        : Response.json([{ store: "Example", ships_to: [], url: shopUrl }]),
    );
    fireEvent.click(screen.getByRole("button", { name: "buttons.refresh" }));
    expect(await screen.findByRole("link", { name: shopUrl })).toHaveAttribute("href", shopUrl);
    expect(await screen.findByText("purchase_options.filter CH")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
