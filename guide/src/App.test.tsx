// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import App from "./App";

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
});

describe("App (jsdom smoke)", () => {
  it("renders the default plan and reacts to a database change", () => {
    render(<App />);
    expect(screen.getByText("Spoolman-NG setup guide")).toBeTruthy();
    // Default: SQLite quick start — no DB env in the compose artifact.
    expect(document.body.textContent).toContain("docker compose up -d");
    expect(document.body.textContent).not.toContain("SPOOLMAN_DB_TYPE=postgres");

    screen.getByLabelText("PostgreSQL").click();
    expect(document.body.textContent).toContain("SPOOLMAN_DB_TYPE=postgres");
    expect(document.body.textContent).toContain("postgres:16-alpine");
  });

  it("shows the #268 warning when Klipper and an API token are combined", () => {
    render(<App />);
    screen.getByLabelText(/Require an API token/).click();
    expect(document.body.textContent).toContain("SPOOLMAN_API_TOKEN");

    screen.getByLabelText(/Klipper printer\(s\) report/).click();
    expect(document.body.textContent).toContain("API token omitted");
    expect(document.body.textContent).not.toContain("SPOOLMAN_API_TOKEN=");
  });

  it("opens on the answers in the link and keeps the link up to date", () => {
    window.history.replaceState(null, "", "/install/?db=postgres#steps");
    render(<App />);
    expect(document.body.textContent).toContain("SPOOLMAN_DB_TYPE=postgres");

    screen.getByLabelText(/Klipper printer\(s\) report/).click();
    expect(window.location.pathname).toBe("/install/");
    expect(window.location.search).toBe("?klipper=1&db=postgres");
    expect(window.location.hash).toBe("#steps");
  });

  it("marks the native updater fix as conditional when the install age is unknown", () => {
    window.history.replaceState(null, "", "/install/?goal=update&platform=native&klipper=1&before=unknown");
    render(<App />);
    expect(screen.getByText(/Skip this step if your install is from 2026-07-19 or later/)).toBeTruthy();

    screen.getByLabelText("No", { exact: true }).click();
    expect(screen.queryByText(/One-time fix for installs/)).toBeNull();
    expect(new URLSearchParams(window.location.search).has("before")).toBe(false);

    screen.getByLabelText("Yes", { exact: true }).click();
    expect(screen.getByText(/One-time fix for installs/)).toBeTruthy();
    expect(screen.queryByText(/Skip this step/)).toBeNull();
    expect(new URLSearchParams(window.location.search).get("before")).toBe("1");

    screen.getByLabelText("Not sure").click();
    expect(new URLSearchParams(window.location.search).get("before")).toBe("unknown");
  });

  it("offers a zip only when the plan contains downloadable files", () => {
    render(<App />);
    expect(screen.getByRole("button", { name: /Download all files/ })).toBeTruthy();

    screen.getByLabelText("Update an existing install").click();
    expect(screen.queryByRole("button", { name: /Download all files/ })).toBeNull();
  });
});
