import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { UsersSettings } from "./usersSettings";

const account = vi.fn();
const logout = vi.fn();
vi.mock("@refinedev/core", () => ({ useTranslate: () => (key: string) => key }));
vi.mock("../../utils/auth", () => ({
  useCurrentUser: () => ({ data: account() }),
  logout: () => logout(),
}));
vi.mock("./passkeySettings", () => ({ PasskeySettings: () => <section aria-label="My passkeys" /> }));

describe("personal settings for a read-only account", () => {
  it("offers reauthentication and logout to an upgraded session", async () => {
    account.mockReturnValue({ role: "readonly", built_in: false, passkey_reauth_required: true });
    render(<UsersSettings />);
    expect(screen.getByRole("status")).toHaveTextContent("auth.passkeys.reauth");
    expect(screen.queryByRole("region", { name: "My passkeys" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "auth.logout" }));
    expect(logout).toHaveBeenCalledOnce();
  });

  it("shows passkey management after a fresh sign-in", () => {
    account.mockReturnValue({ role: "readonly", built_in: true, passkey_reauth_required: false });
    render(<UsersSettings />);
    expect(screen.getByRole("region", { name: "My passkeys" })).toBeVisible();
    expect(screen.queryByRole("status")).toBeNull();
  });
});
