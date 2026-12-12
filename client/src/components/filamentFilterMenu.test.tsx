import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { FilamentFilterMenu } from "./filamentFilterMenu";

it("keeps edits through a table refresh and commits IDs in catalogue order, including the empty option", () => {
  const setSelectedKeys = vi.fn();
  const confirm = vi.fn();
  const props = {
    label: "Filament",
    prefixCls: "test",
    visible: true,
    filters: [
      { value: 9, text: "Blue" },
      { value: 2, text: "Yellow" },
      { value: "", text: "<empty>" },
    ],
    setSelectedKeys,
    confirm,
    close: vi.fn(),
  };
  const { rerender } = render(<FilamentFilterMenu {...props} selectedKeys={["2"]} />);
  const choices = screen.getAllByRole("menuitemcheckbox");
  expect(choices[1]).toBeChecked();
  fireEvent.click(choices[2]);
  rerender(<FilamentFilterMenu {...props} selectedKeys={[2]} />);
  expect(choices[2]).toBeChecked();
  fireEvent.click(choices[0]);
  expect(setSelectedKeys).not.toHaveBeenCalled();
  expect(confirm).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "OK" }));
  expect(setSelectedKeys).toHaveBeenCalledWith([9, 2, ""]);
  expect(confirm).toHaveBeenCalledOnce();
});
