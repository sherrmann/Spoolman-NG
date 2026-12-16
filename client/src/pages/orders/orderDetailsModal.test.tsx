import "@ant-design/v5-patch-for-react-19";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import type { IOrder } from "./model";
import { OrderDetailsModal } from "./orderDetailsModal";

const { invalidate, updateOrder } = vi.hoisted(() => ({
  invalidate: vi.fn(),
  updateOrder: vi.fn(),
}));

vi.mock("@refinedev/core", () => ({
  useDelete: () => ({ mutate: vi.fn(), mutation: { isPending: false } }),
  useInvalidate: () => invalidate,
  useTranslate: () => (key: string) => key,
  useUpdate: () => ({ mutate: updateOrder, mutation: { isPending: false } }),
}));
vi.mock("./useShops", () => ({ useShops: () => ({ shops: [], ensureShop: vi.fn() }) }));

it("keeps a rejected line draft visible and requires reopening the refreshed order", async () => {
  updateOrder.mockImplementationOnce((_input, callbacks) => callbacks.onError({ statusCode: 409 }));
  const original: IOrder = {
    id: 5,
    registered: "2026-07-01T00:00:00Z",
    ordered_at: "2026-07-01T00:00:00Z",
    state: "open",
    lines: [{ id: 17, filament_id: 2, quantity: 3 }],
  };
  const refreshed: IOrder = {
    ...original,
    lines: [
      { ...original.lines[0], quantity: 2 },
      { id: 18, filament_id: 2, quantity: 1, arrived_at: "2026-07-03T00:00:00Z" },
    ],
  };
  const onClose = vi.fn();
  const onSuccess = vi.fn();
  const modal = (order: IOrder) => (
    <OrderDetailsModal open order={order} filamentsById={new Map()} onClose={onClose} onSuccess={onSuccess} />
  );
  const user = userEvent.setup();
  const view = render(modal(original));
  const quantity = await screen.findByRole("spinbutton", { name: "orders.quantity" });
  const comment = screen.getByRole("textbox", { name: "orders.comment" });
  await user.click(quantity);
  await user.keyboard("{ArrowUp}");
  await user.type(comment, "Unsaved comment");
  view.rerender(modal(refreshed));
  const save = screen.getByRole("button", { name: "buttons.save" });
  await user.click(save);

  expect(await screen.findByRole("alert")).toHaveTextContent("orders.edit_lines_changed");
  expect(updateOrder).toHaveBeenCalledWith(
    expect.objectContaining({
      values: expect.objectContaining({
        comment: "Unsaved comment",
        lines: [{ filament_id: 2, quantity: 4 }],
        expected_lines: [{ line_id: 17, quantity: 3, arrived: false }],
      }),
    }),
    expect.anything(),
  );
  expect(invalidate).toHaveBeenCalledWith({
    resource: "order",
    invalidates: ["list"],
    invalidationOptions: { cancelRefetch: true },
  });
  expect(quantity).toHaveValue("4");
  expect(comment).toHaveValue("Unsaved comment");
  expect(save).toBeDisabled();
  await user.click(save);
  expect(updateOrder).toHaveBeenCalledOnce();
  expect(onSuccess).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();

  await user.click(screen.getByRole("button", { name: "buttons.cancel" }));
  expect(onClose).toHaveBeenCalledOnce();
  view.unmount();
  render(modal(refreshed));
  expect(await screen.findByRole("spinbutton", { name: "orders.quantity" })).toHaveValue("2");
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});
