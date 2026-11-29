// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { InfoButton, SelectRow, SettingsCard, SwitchRow } from "./settings-card";

window.matchMedia ??= (media: string) => ({ matches: false, media, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false });
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
afterEach(cleanup);

it("opens an explanation behind a named ⓘ button on click and closes it with Escape", async () => {
  render(<InfoButton label="Example setting">The full explanation.</InfoButton>);
  expect(screen.queryByText("The full explanation.")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "About Example setting" }));
  expect(await screen.findByText("The full explanation.")).toBeTruthy();
  fireEvent.keyDown(screen.getByText("The full explanation."), { key: "Escape" });
  await waitFor(() => expect(screen.queryByText("The full explanation.")).toBeNull());
});

it("shows the ⓘ button on a switch, a select and a card only when they have details, and keeps the hint as the description", () => {
  render(<>
    <SettingsCard title="Plain card" description="Short." />
    <SettingsCard title="Detailed card" description="Short." details="Card details." />
    <SwitchRow label="Plain switch" checked disabled={false} onChange={() => {}} hint="Short hint." />
    <SwitchRow label="Detailed switch" checked disabled={false} onChange={() => {}} hint="Short hint." details="Switch details." />
    <SelectRow label="Plain select" value="a" disabled={false} onChange={() => {}} options={[["a", "A"]]} hint="Short hint." />
    <SelectRow label="Detailed select" value="a" disabled={false} onChange={() => {}} options={[["a", "A"]]} hint="Short hint." details="Select details." />
  </>);
  expect(screen.getAllByRole("button", { name: /^About / }).map((node) => node.getAttribute("aria-label"))).toEqual(["About Detailed card", "About Detailed switch", "About Detailed select"]);
  const hints = screen.getAllByText("Short hint.");
  expect(document.getElementById(screen.getByRole("switch", { name: "Detailed switch" }).getAttribute("aria-describedby")!)).toBe(hints[1]);
  // A select's visible hint describes the select, whether or not it has details.
  expect(document.getElementById(screen.getByRole("combobox", { name: "Plain select" }).getAttribute("aria-describedby")!)).toBe(hints[2]);
  expect(document.getElementById(screen.getByRole("combobox", { name: "Detailed select" }).getAttribute("aria-describedby")!)).toBe(hints[3]);
});
