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
  it("starts the graph as soon as a product is selected, at its per-machine rate", async () => {
    const user = userEvent.setup();
    const { onConfirm } = renderModal();
    await user.click(await screen.findByRole("combobox", { name: "Product" }));
    await user.click(await screen.findByRole("option", { name: /Computer/ }));
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith("Desc_Computer_C", 2.5);
  });

  it("lets a player search and choose a product with the keyboard", async () => {
    const user = userEvent.setup();
    const { onConfirm } = renderModal();
    const product = await screen.findByRole("combobox", { name: "Product" });
    await user.type(product, "Cable");
    expect(onConfirm).not.toHaveBeenCalled();
    await screen.findByRole("option", { name: /Cable/ });
    await user.keyboard("{ArrowDown}{Enter}");
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith("Desc_Cable_C", 30);
  });

  it("retries a catalog read before accepting a product", async () => {
    const user = userEvent.setup();
    vi.mocked(libraryApi.recipes).mockRejectedValueOnce(new Error("Catalog unavailable"));
    const { onConfirm } = renderModal();
    expect(await screen.findByRole("alert")).toHaveTextContent(/couldn’t load the product catalog/i);
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Retry" }));
    await user.click(await screen.findByRole("combobox", { name: "Product" }));
    await user.click(await screen.findByRole("option", { name: /Computer/ }));
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith("Desc_Computer_C", 2.5);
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

  it("'Skip for now' keeps the factory and closes without picking a product", async () => {
    const user = userEvent.setup();
    const { onConfirm, onDeleteFactory, onSkip } = renderModal();
    await user.click(screen.getByRole("button", { name: "Skip for now" }));
    expect(onSkip).toHaveBeenCalledTimes(1);
    expect(onDeleteFactory).not.toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
  });
});
