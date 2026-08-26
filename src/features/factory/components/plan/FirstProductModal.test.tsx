import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";

import { libraryApi } from "@/features/library/api";
import { plannerApi } from "@/features/planner/api";
import { playthroughApi } from "@/features/playthrough/api";
import { FirstProductModal } from "./FirstProductModal";

const items = [
  { id: "Desc_Cable_C", name: "Cable", category: "part" as const, stackSize: 200, isFluid: false },
  { id: "Desc_Computer_C", name: "Computer", category: "part" as const, stackSize: 50, isFluid: false },
];

// Real per-machine outputs — Computer's own recipe genuinely is
// 2.5/min, which doubles as the default-rate fixture below.
const recipes = [
  {
    id: "Recipe_Cable_C", name: "Cable",
    buildingId: "Desc_ConstructorMk1_C", isAlt: false, unlockTier: 0, cycleSeconds: 2,
    inputs: [{ itemId: "Desc_Wire_C", perMinute: 60 }],
    outputs: [{ itemId: "Desc_Cable_C", perMinute: 30 }],
  },
  {
    id: "Recipe_Computer_C", name: "Computer",
    buildingId: "Desc_ManufacturerMk1_C", isAlt: false, unlockTier: 6, cycleSeconds: 24,
    inputs: [{ itemId: "Desc_CircuitBoard_C", perMinute: 10 }],
    outputs: [{ itemId: "Desc_Computer_C", perMinute: 2.5 }],
  },
];

const itemTiers = [
  { itemId: "Desc_Cable_C", tier: 0, standardTier: 0 },
  { itemId: "Desc_Computer_C", tier: 6, standardTier: 6 },
];

beforeEach(() => {
  vi.spyOn(libraryApi, "items").mockResolvedValue(items);
  vi.spyOn(libraryApi, "recipes").mockResolvedValue(recipes);
  vi.spyOn(plannerApi, "listItemTiers").mockResolvedValue(itemTiers);
  vi.spyOn(playthroughApi, "current").mockResolvedValue({
    id: "pt-1",
    displayName: "Run",
    gameVersion: "1.2",
    createdAt: "2026-07-26T00:00:00Z",
    currentTier: 6,
    currentMilestoneProgress: 0,
  });
});

afterEach(() => vi.restoreAllMocks());

function renderModal() {
  const onConfirm = vi.fn<(itemId: string, ipm: number) => void>();
  const onDeleteFactory = vi.fn<() => void>();
  const onSkip = vi.fn<() => void>();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrap = (node: ReactNode) => (
    <QueryClientProvider client={client}>{node}</QueryClientProvider>
  );
  render(
    wrap(
      <FirstProductModal
        factoryName="Computer Plant"
        firstRun
        onConfirm={onConfirm}
        onDeleteFactory={onDeleteFactory}
        onSkip={onSkip}
      />,
    ),
  );
  return { onConfirm, onDeleteFactory, onSkip };
}

describe("<FirstProductModal />", () => {
  it("commits a fractional rate — 2.5/min Computers is an ordinary target", async () => {
    // The reported bug: `step="1"` failed native constraint validation,
    // so the browser cancelled the submit and OK looked broken.
    const user = userEvent.setup();
    const { onConfirm } = renderModal();
    await user.click(await screen.findByRole("combobox"));
    await user.click(await screen.findByRole("option", { name: /Computer/ }));
    const rate = screen.getByLabelText("Items per minute");
    fireEvent.change(rate, { target: { value: "2.5" } });
    expect(rate).toBeValid();
    await user.click(screen.getByRole("button", { name: "OK" }));
    expect(onConfirm).toHaveBeenCalledWith("Desc_Computer_C", 2.5);
  });

  it("defaults the rate to the picked item's own recipe, not a flat 60", async () => {
    // 60/min Computers is 24 machines nobody asked for.
    const user = userEvent.setup();
    renderModal();
    await user.click(await screen.findByRole("combobox"));
    await user.click(await screen.findByRole("option", { name: /Computer/ }));
    expect(screen.getByLabelText("Items per minute")).toHaveValue(2.5);
  });

  it("explains a refusal instead of silently not closing", async () => {
    const user = userEvent.setup();
    const { onConfirm } = renderModal();
    await user.click(await screen.findByRole("combobox"));
    await user.click(await screen.findByRole("option", { name: /Cable/ }));
    fireEvent.change(screen.getByLabelText("Items per minute"), { target: { value: "0" } });
    await user.click(screen.getByRole("button", { name: "OK" }));
    expect(onConfirm).not.toHaveBeenCalled();
    expect(await screen.findByRole("alert")).toHaveTextContent(/rate greater than 0/i);
  });

  it("says 'Pick a product first' right next to OK, not centered mid-card", async () => {
    // The message used to land between the rate row and the buttons,
    // and OK's own state never changed, so it read as inert. The fix
    // moves the message, not the layout it sat in.
    const user = userEvent.setup();
    const { onConfirm } = renderModal();
    const ok = screen.getByRole("button", { name: "OK" });
    await user.click(ok);
    expect(onConfirm).not.toHaveBeenCalled();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/pick a product first/i);
    // Same immediate container as OK — not a paragraph spanning the
    // card above the button row.
    expect(alert.parentElement).toBe(ok.parentElement);
  });

  it("is a real modal — aria-modal, fixed above the whole app shell, and Escape keeps the factory instead of deleting it", async () => {
    const { onConfirm, onDeleteFactory, onSkip } = renderModal();
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveAttribute("aria-modal", "true");
    // `fixed inset-0`, not the old `absolute inset-0` mounted inside
    // the graph pane — that's what let the header toolbar and the
    // Power panel stay clickable behind the dimmed overlay.
    expect(dialog.className).toContain("fixed");
    expect(dialog.className).toContain("inset-0");

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onSkip).toHaveBeenCalledTimes(1);
    expect(onDeleteFactory).not.toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("commits on Enter from the rate field, the way it did as a form", async () => {
    // The action buttons live in Dialog's footer, outside this card's
    // own subtree, so there is no form element that could reach its
    // submit button. Enter has to be handled directly or the keyboard
    // path is gone: pick a product, type a rate, press Enter.
    const user = userEvent.setup();
    const { onConfirm } = renderModal();
    await user.click(await screen.findByRole("combobox"));
    await user.click(await screen.findByRole("option", { name: /Computer/ }));
    const rate = screen.getByLabelText("Items per minute");
    fireEvent.change(rate, { target: { value: "2.5" } });
    fireEvent.keyDown(rate, { key: "Enter" });
    expect(onConfirm).toHaveBeenCalledWith("Desc_Computer_C", 2.5);
  });

  it("leaves an Enter that something else already handled alone", async () => {
    // The control that makes the naive version wrong. The product
    // picker takes Enter to choose an option and marks it handled, and
    // an Enter that selected a product must not also commit the dialog
    // behind it. Simulated by a descendant that consumes the key during
    // dispatch, which is what Headless UI does — a `defaultPrevented`
    // passed to `fireEvent` would not, since it is read-only.
    const user = userEvent.setup();
    const { onConfirm } = renderModal();
    await user.click(await screen.findByRole("combobox"));
    await user.click(await screen.findByRole("option", { name: /Computer/ }));
    const rate = screen.getByLabelText("Items per minute");
    fireEvent.change(rate, { target: { value: "2.5" } });

    // A product IS selected here, so a commit would succeed — that is
    // what makes the assertion below mean something.
    rate.addEventListener("keydown", (e) => e.preventDefault(), { once: true });
    fireEvent.keyDown(rate, { key: "Enter" });
    expect(onConfirm).not.toHaveBeenCalled();

    // Positive control: the identical event, unconsumed, does commit.
    fireEvent.keyDown(rate, { key: "Enter" });
    expect(onConfirm).toHaveBeenCalledWith("Desc_Computer_C", 2.5);
  });

  it("'Skip for now' keeps the factory and closes without picking a product", async () => {
    const user = userEvent.setup();
    const { onConfirm, onDeleteFactory, onSkip } = renderModal();
    await user.click(screen.getByRole("button", { name: "Skip for now" }));
    expect(onSkip).toHaveBeenCalledTimes(1);
    expect(onDeleteFactory).not.toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
  });
});
