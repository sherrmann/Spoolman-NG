import "@ant-design/v5-patch-for-react-19";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactNode, useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ArriveModal } from "./arriveModal";
import { OrdersPage } from "./index";
import type { IOrder } from "./model";

const { fetchApi, invalidate, orderList, review, error } = vi.hoisted(() => ({
  fetchApi: vi.fn<(path: string, options?: RequestInit) => Promise<Response>>(),
  invalidate:
    vi.fn<
      (options: {
        resource: string;
        invalidates: string[];
        invalidationOptions?: { cancelRefetch: boolean };
      }) => Promise<void>
    >(),
  orderList: vi.fn(),
  review: vi.fn(),
  error: vi.fn(),
}));

vi.mock("../../utils/authReloadHandler", () => ({ apiFetch: fetchApi }));
vi.mock("@refinedev/core", () => ({
  useTranslate: () => (key: string) => key,
  useInvalidate: () => invalidate,
  useList: ({ resource }: { resource: string }) =>
    resource === "order" ? orderList() : { result: { data: [] }, query: { isLoading: false } },
}));
vi.mock("@refinedev/antd", () => ({
  List: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("./newOrderModal", () => ({ NewOrderModal: () => null }));
vi.mock("./orderDetailsModal", () => ({
  OrderDetailsModal: ({ order }: { order: IOrder }) => <div>Order details with {order.lines[0].quantity} left</div>,
}));
vi.mock("antd", async (importOriginal) => ({
  ...(await importOriginal<typeof import("antd")>()),
  notification: { warning: review },
  message: { error },
}));

function orderWith(quantity: number) {
  return Response.json({ id: 5, lines: [{ id: 17, filament_id: 2, quantity }] });
}

function Host() {
  const [open, setOpen] = useState(true);
  return open ? (
    <ArriveModal orderId={5} onClose={() => setOpen(false)} />
  ) : (
    <button onClick={() => setOpen(true)}>Reopen receipt</button>
  );
}

describe("order receipt retry", () => {
  beforeEach(() => {
    fetchApi.mockReset();
    invalidate.mockReset().mockResolvedValue(undefined);
    orderList.mockReset();
    review.mockClear();
    error.mockClear();
  });

  it.each([
    ["a lost response", () => Promise.reject(new TypeError("Failed to fetch")), "orders.arrive_unconfirmed"],
    ["a stale response", () => Promise.resolve(new Response(null, { status: 409 })), "orders.arrive_changed"],
  ])("requires reopening after %s", async (_label, respond, notice) => {
    fetchApi.mockResolvedValueOnce(orderWith(3)).mockImplementationOnce(respond).mockResolvedValueOnce(orderWith(2));
    const user = userEvent.setup();
    render(<Host />);

    const quantity = await screen.findByRole("spinbutton");
    await user.click(quantity);
    await user.keyboard("{ArrowDown}{ArrowDown}");
    expect(quantity).toHaveValue("1");
    await user.click(screen.getByRole("button", { name: "orders.mark_arrived" }));

    await user.click(await screen.findByRole("button", { name: "Reopen receipt" }));
    expect(await screen.findByRole("spinbutton")).toHaveValue("2");
    expect(review).toHaveBeenCalledWith(expect.objectContaining({ message: notice, duration: 0 }));
    expect(invalidate.mock.calls.map(([entry]) => entry.resource)).toEqual(["order", "filament", "spool"]);
    expect(fetchApi).toHaveBeenCalledTimes(3);
    expect(JSON.parse(String(fetchApi.mock.calls[1][1]?.body))).toEqual({
      lines: [{ line_id: 17, expected_quantity: 3, quantity: 1 }],
      create_spools: true,
    });
    expect(fetchApi).toHaveBeenLastCalledWith("/api/v1/order/5", expect.objectContaining({ cache: "no-store" }));
  });

  it("leaves a definite validation rejection editable", async () => {
    fetchApi.mockResolvedValueOnce(orderWith(3)).mockResolvedValueOnce(new Response(null, { status: 422 }));
    const user = userEvent.setup();
    render(<Host />);
    const quantity = await screen.findByRole("spinbutton");
    const submit = screen.getByRole("button", { name: "orders.mark_arrived" });
    await user.click(submit);

    expect(error).toHaveBeenCalledWith("orders.arrive_error");
    expect(submit).toBeEnabled();
    await user.click(quantity);
    await user.keyboard("{ArrowDown}");
    expect(quantity).toHaveValue("2");
    expect(review).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
  });

  it("blocks stale order details until the receipt refresh succeeds", async () => {
    const order = {
      id: 5,
      order_number: "Retry order",
      ordered_at: "2026-12-13T10:00:00Z",
      state: "open",
      lines: [{ id: 17, filament_id: 2, quantity: 3 }],
    };
    const refetch = vi.fn();
    const query = { isFetching: false, isError: false, fetchStatus: "idle", refetch };
    orderList.mockReturnValue({ result: { data: [order] }, query });
    const refresh = Promise.withResolvers<void>();
    invalidate.mockImplementation(({ resource }) => (resource === "order" ? refresh.promise : Promise.resolve()));
    fetchApi.mockResolvedValueOnce(orderWith(3)).mockRejectedValueOnce(new TypeError("Response lost"));

    const user = userEvent.setup();
    const { rerender } = render(<OrdersPage />);
    await user.click(screen.getByRole("button", { name: "orders.arrived_action" }));
    await screen.findByRole("spinbutton");
    await user.click(screen.getByRole("button", { name: "orders.mark_arrived" }));
    expect(invalidate).toHaveBeenCalledWith({
      resource: "order",
      invalidates: ["list"],
      invalidationOptions: { cancelRefetch: true },
    });
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Retry order"));
    expect(screen.queryByText(/Order details with/)).not.toBeInTheDocument();

    orderList.mockReturnValue({ result: { data: [order] }, query: { ...query, isError: true } });
    await act(async () => {
      refresh.resolve();
    });
    expect(screen.queryByText("Retry order")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "buttons.refresh" }));
    expect(refetch).toHaveBeenCalledOnce();

    const refreshedOrder = { ...order, lines: [{ ...order.lines[0], quantity: 2 }] };
    orderList.mockReturnValue({ result: { data: [refreshedOrder] }, query });
    rerender(<OrdersPage />);
    await user.click(screen.getByText("Retry order"));
    expect(screen.getByText("Order details with 2 left")).toBeVisible();
  });
});
