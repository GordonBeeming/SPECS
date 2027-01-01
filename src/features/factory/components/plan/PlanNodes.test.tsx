import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import type { ExistingProducerSource, PlanNode } from "@/features/planner/types";
import {
  ByproductNodeCard,
  ImportNodeCard,
  RawInputNodeCard,
  RecipeStepNodeCard,
} from "./PlanNodes";

// The cards only use xyflow's <Handle> as an edge anchor; it requires a
// live ReactFlow node context, which the card tests don't need.
vi.mock("@xyflow/react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@xyflow/react")>()),
  Handle: () => null,
}));

const recipeNode: Extract<PlanNode, { kind: "recipe" }> = {
  kind: "recipe",
  nodeKey: "recipe:Desc_Cable_C",
  itemId: "Desc_Cable_C",
  itemName: "Cable",
  recipeId: "Recipe_Cable_C",
  recipeName: "Cable",
  buildingId: "Desc_ConstructorMk1_C",
  buildingName: "Constructor",
  machineCount: 2,
  clockPct: 100,
  powerMw: 8,
  outputIpm: 60,
  // No internal consumer in these fixtures — free matches gross unless
  // a test overrides it to exercise the gap.
  freeOutputIpm: 60,
  isAlt: false,
  isTarget: true,
  targetIpm: 60,
  inputs: [{ itemId: "Desc_Wire_C", itemName: "Wire", perMinute: 120 }],
  outputs: [{ itemId: "Desc_Cable_C", itemName: "Cable", perMinute: 60 }],
};

const importNode: Extract<PlanNode, { kind: "import" }> = {
  kind: "import",
  nodeKey: "import:Desc_Wire_C",
  itemId: "Desc_Wire_C",
  itemName: "Wire",
  ipm: 120,
  allocations: [],
  unassignedIpm: 120,
};

// The same producer in the two states the click has to tell apart:
// exporting enough of its spare already, and exporting none of it.
const openSource: ExistingProducerSource = {
  factoryId: "fac-rocket",
  factoryName: "Rocket Works",
  spareIpm: 40,
  remainingIpm: 40,
  hasTarget: true,
};
const shutSource: ExistingProducerSource = { ...openSource, remainingIpm: 0 };

const recipeCardProps = {
  recipeOptions: [],
  exportIpm: null as number | null,
  uncollected: false,
  // Empty = the neutral case: no unclaimed-raw-resource notice,
  // matching how every other test in this file already renders.
  unclaimedRawNames: [] as string[],
  onSwapRecipe: vi.fn(),
  onChooseImport: vi.fn(),
  onStartExport: vi.fn(),
  onSetExport: vi.fn(),
  onImportFromProducer: vi.fn(),
};

describe("RecipeStepNodeCard", () => {
  it("shows the bank summary and a Product badge for target items", () => {
    render(<RecipeStepNodeCard node={recipeNode} {...recipeCardProps} />);
    expect(screen.getByText("Cable")).toBeInTheDocument();
    expect(screen.getByText(/2× Constructor @ 100%/)).toBeInTheDocument();
    expect(screen.getByText("Product")).toBeInTheDocument();
    // Targets are built here by definition — no sources affordance.
    expect(screen.queryByRole("button", { name: /import.*from another factory/i })).not.toBeInTheDocument();
  });

  it("opens the factory picker from an intermediate even when no producer is suggested", async () => {
    const user = userEvent.setup();
    const onChooseImport = vi.fn();
    render(
      <RecipeStepNodeCard
        node={{ ...recipeNode, isTarget: false, targetIpm: null }}
        {...recipeCardProps}
        onChooseImport={onChooseImport}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Import Cable from another factory" }));
    expect(onChooseImport).toHaveBeenCalledWith("Desc_Cable_C");
  });

  it("starts an export on a non-target step at the current rate", async () => {
    const user = userEvent.setup();
    const onStartExport = vi.fn();
    render(
      <RecipeStepNodeCard
        node={{ ...recipeNode, isTarget: false, targetIpm: null }}
        {...recipeCardProps}
        onStartExport={onStartExport}
      />,
    );
    await user.click(screen.getByText("Export"));
    expect(onStartExport).toHaveBeenCalledWith("Desc_Cable_C", 60);
  });

  it("prefills a fractional production rate without rounding it", async () => {
    // A Motor line runs 2.5/min; the prefill used to round to 3 and
    // offer more than the factory makes.
    const user = userEvent.setup();
    const onStartExport = vi.fn();
    render(
      <RecipeStepNodeCard
        node={{ ...recipeNode, isTarget: false, targetIpm: null, outputIpm: 2.5, freeOutputIpm: 2.5 }}
        {...recipeCardProps}
        onStartExport={onStartExport}
      />,
    );
    await user.click(screen.getByText("Export"));
    expect(onStartExport).toHaveBeenCalledWith("Desc_Cable_C", 2.5);
  });

  it("prefills an export from free output, not gross production", async () => {
    // A Screws node offering 519/min gross, almost all of it eaten by
    // other steps here — accepting the old prefill declared an export
    // the factory couldn't honour (#88).
    const user = userEvent.setup();
    const onStartExport = vi.fn();
    render(
      <RecipeStepNodeCard
        node={{
          ...recipeNode,
          isTarget: false,
          targetIpm: null,
          outputIpm: 519,
          freeOutputIpm: 12,
        }}
        {...recipeCardProps}
        onStartExport={onStartExport}
      />,
    );
    await user.click(screen.getByText("Export"));
    expect(onStartExport).toHaveBeenCalledWith("Desc_Cable_C", 12);
  });

  it("shows both gross production and what's actually free", () => {
    render(
      <RecipeStepNodeCard
        node={{ ...recipeNode, outputIpm: 519, freeOutputIpm: 12 }}
        {...recipeCardProps}
      />,
    );
    expect(screen.getByText(/519\/min/)).toBeInTheDocument();
    expect(screen.getByText(/12\/min free/)).toBeInTheDocument();
  });

  it("doesn't repeat the free figure when nothing local consumes it", () => {
    render(<RecipeStepNodeCard node={recipeNode} {...recipeCardProps} />);
    expect(screen.queryByText(/free/)).not.toBeInTheDocument();
  });

  it("badges a recipe that's an uncollected alt", () => {
    render(<RecipeStepNodeCard node={recipeNode} {...recipeCardProps} uncollected />);
    expect(screen.getByText("Not collected")).toBeInTheDocument();
  });

  it("surfaces an existing producer with spare capacity instead of waiting to be asked", async () => {
    // #107: nothing prompted the user toward Rocket Works' spare
    // capacity, so Warp Drive Final quietly rebuilt the same part.
    const user = userEvent.setup();
    const onImportFromProducer = vi.fn();
    render(
      <RecipeStepNodeCard
        node={{ ...recipeNode, isTarget: false, targetIpm: null }}
        {...recipeCardProps}
        onImportFromProducer={onImportFromProducer}
        existingProducer={{
          nodeKey: "recipe:Desc_Cable_C",
          itemId: "Desc_Cable_C",
          itemName: "Cable",
          localIpm: 60,
          sources: [openSource],
        }}
      />,
    );
    expect(screen.getByText(/Rocket Works/)).toBeInTheDocument();
    expect(screen.getByText(/40\/min spare/)).toBeInTheDocument();
    await user.click(screen.getByText("import instead"));
    // The whole source, not just its id: what the click has to do first
    // depends on how much of it the producer already exports.
    expect(onImportFromProducer).toHaveBeenCalledWith("Desc_Cable_C", openSource, 60);
  });

  it("says the producer's export slice will be opened before it's clicked", () => {
    // A producer that makes the item but exports none of it supplies
    // 0/min to an uncapped source row, so the click has to open its
    // slice — a consequence in somebody else's factory, and the offer
    // is the only place it can be read before it happens.
    render(
      <RecipeStepNodeCard
        node={{ ...recipeNode, isTarget: false, targetIpm: null }}
        {...recipeCardProps}
        existingProducer={{
          nodeKey: "recipe:Desc_Cable_C",
          itemId: "Desc_Cable_C",
          itemName: "Cable",
          localIpm: 60,
          sources: [shutSource],
        }}
      />,
    );
    expect(screen.getByText(/opens a 40\/min export slice/)).toBeInTheDocument();
  });

  it("says the slice is being widened when the producer already exports some", () => {
    render(
      <RecipeStepNodeCard
        node={{ ...recipeNode, isTarget: false, targetIpm: null }}
        {...recipeCardProps}
        existingProducer={{
          nodeKey: "recipe:Desc_Cable_C",
          itemId: "Desc_Cable_C",
          itemName: "Cable",
          localIpm: 60,
          sources: [{ ...openSource, remainingIpm: 12 }],
        }}
      />,
    );
    expect(screen.getByText(/Only 12\/min of it is on offer/)).toBeInTheDocument();
  });

  it("stays quiet about the export slice when the producer already offers enough", () => {
    render(
      <RecipeStepNodeCard
        node={{ ...recipeNode, isTarget: false, targetIpm: null }}
        {...recipeCardProps}
        existingProducer={{
          nodeKey: "recipe:Desc_Cable_C",
          itemId: "Desc_Cable_C",
          itemName: "Cable",
          localIpm: 60,
          sources: [openSource],
        }}
      />,
    );
    expect(screen.queryByText(/export slice/)).not.toBeInTheDocument();
  });

  it("disables the offer while the import is being set up", () => {
    render(
      <RecipeStepNodeCard
        node={{ ...recipeNode, isTarget: false, targetIpm: null }}
        {...recipeCardProps}
        importPending
        existingProducer={{
          nodeKey: "recipe:Desc_Cable_C",
          itemId: "Desc_Cable_C",
          itemName: "Cable",
          localIpm: 60,
          sources: [shutSource],
        }}
      />,
    );
    // Opening the slice is a round-trip; a live-looking button through
    // it invites the second click that reads as "still nothing".
    expect(screen.getByText("import instead")).toBeDisabled();
  });

  // The zoom-driven sizing formula lives in `ImportInsteadHitOverlay`
  // in PlanGraphCanvas.tsx, the only component subscribed to the live
  // pan/zoom, and is covered there. What belongs to this card is the
  // clip that keeps that overlay off its neighbours.
  it("clips the hit area to the offer block, so it can never reach the sibling switch-recipe control", () => {
    // Measured in the running app: at fit-view zoom the
    // overlay grows past the offer block and into the "Switch to base
    // recipe" callout beneath it, silently hijacking that click. jsdom
    // never lays out real pixels, so this can't re-measure the gap —
    // it proves the structural guarantee instead: the overlay's own
    // clip container (`overflow-hidden` on the offer block) never
    // contains the sibling control, which holds at every zoom by
    // construction rather than by a pixel budget tuned to one.
    render(
      <RecipeStepNodeCard
        node={{ ...recipeNode, isTarget: false, targetIpm: null, isAlt: true }}
        {...recipeCardProps}
        unclaimedRawNames={["Raw Quartz"]}
        standardRecipeId="Recipe_Concrete_C"
        hitOverlay={<span aria-hidden="true" style={{ width: 120, height: 120 }} />}
        existingProducer={{
          nodeKey: "recipe:Desc_Cable_C",
          itemId: "Desc_Cable_C",
          itemName: "Cable",
          localIpm: 60,
          sources: [openSource],
        }}
      />,
    );
    const overlay = screen
      .getByText("import instead")
      .querySelector('span[aria-hidden="true"]') as HTMLElement;
    const switchButton = screen.getByRole("button", { name: "Switch to base recipe" });
    const clipAncestor = overlay.closest(".overflow-hidden");
    expect(clipAncestor).not.toBeNull();
    expect(clipAncestor?.contains(switchButton)).toBe(false);
  });

  it("renders the hit overlay inside the button without adding any sizing of the button's own", () => {
    // The button never computes or carries a size itself — everything
    // that grows with zoom lives on the supplied overlay, which is
    // positioned absolutely (out of flow) so it can't push or paint
    // over the button's own neighbours regardless of how large it gets.
    render(
      <RecipeStepNodeCard
        node={{ ...recipeNode, isTarget: false, targetIpm: null }}
        {...recipeCardProps}
        hitOverlay={<span aria-hidden="true" className="absolute" style={{ width: 120, height: 120 }} />}
        existingProducer={{
          nodeKey: "recipe:Desc_Cable_C",
          itemId: "Desc_Cable_C",
          itemName: "Cable",
          localIpm: 60,
          sources: [openSource],
        }}
      />,
    );
    const button = screen.getByText("import instead");
    const overlay = button.querySelector('span[aria-hidden="true"]') as HTMLElement;
    // Positive control: the overlay is what carries the oversized,
    // out-of-flow box.
    expect(overlay.style.width).toBe("120px");
    expect(overlay.className.split(" ")).toContain("absolute");
    // The button itself carries none of it.
    expect(button.style.width).toBe("");
    expect(button.style.transform).toBe("");
  });

  it("doesn't offer an existing-producer import for a target — the target is the product", () => {
    render(
      <RecipeStepNodeCard
        node={recipeNode}
        {...recipeCardProps}
        existingProducer={{
          nodeKey: "recipe:Desc_Cable_C",
          itemId: "Desc_Cable_C",
          itemName: "Cable",
          localIpm: 60,
          sources: [openSource],
        }}
      />,
    );
    expect(screen.queryByText("import instead")).not.toBeInTheDocument();
  });

  it("edits the export slice inline on exporting targets", () => {
    const onSetExport = vi.fn();
    render(
      <RecipeStepNodeCard
        node={recipeNode}
        {...recipeCardProps}
        exportIpm={30}
        onSetExport={onSetExport}
      />,
    );
    fireEvent.change(screen.getByLabelText("Export rate for Cable"), {
      target: { value: "45" },
    });
    expect(onSetExport).toHaveBeenCalledWith("Desc_Cable_C", 45);
  });

  it("accepts a fractional export slice", () => {
    // 2.5/min Computers is an ordinary rate in this game; the field
    // used to mark it invalid on a whole-number step.
    const onSetExport = vi.fn();
    render(
      <RecipeStepNodeCard
        node={recipeNode}
        {...recipeCardProps}
        exportIpm={30}
        onSetExport={onSetExport}
      />,
    );
    const field = screen.getByLabelText("Export rate for Cable");
    fireEvent.change(field, { target: { value: "2.5" } });
    expect(field).toBeValid();
    expect(onSetExport).toHaveBeenCalledWith("Desc_Cable_C", 2.5);
  });

  it("swaps the recipe through the picker", async () => {
    const user = userEvent.setup();
    const onSwap = vi.fn();
    render(
      <RecipeStepNodeCard
        node={{ ...recipeNode, isTarget: false, targetIpm: null }}
        {...recipeCardProps}
        recipeOptions={[
          {
            value: "Recipe_Cable_C",
            label: "Cable",
            io: {
              inputs: [{ itemId: "Desc_Wire_C", perMinute: 60 }],
              outputs: [{ itemId: "Desc_Cable_C", perMinute: 30 }],
            },
          },
          {
            value: "Recipe_Alternate_Cable_C",
            label: "Alternate: Insulated Cable",
            group: "Alternate",
            io: {
              inputs: [
                { itemId: "Desc_Wire_C", perMinute: 45 },
                { itemId: "Desc_Rubber_C", perMinute: 30 },
              ],
              outputs: [{ itemId: "Desc_Cable_C", perMinute: 100 }],
            },
          },
        ]}
        onSwapRecipe={onSwap}
      />,
    );
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Change recipe for Cable" }));
    await user.click(screen.getByRole("combobox"));
    await user.click(await screen.findByRole("option", { name: /Insulated Cable/ }));
    expect(onSwap).toHaveBeenCalledWith("Desc_Cable_C", "Recipe_Alternate_Cable_C");
  });

  it("names an unclaimed raw resource an alt's chain reaches, and offers the base recipe", async () => {
    // The reported case: Alternate: Fine Concrete pulled in Raw
    // Quartz for a factory with none claimed, to save a modest
    // amount of Limestone.
    const user = userEvent.setup();
    const onSwap = vi.fn();
    render(
      <RecipeStepNodeCard
        node={{ ...recipeNode, isTarget: false, targetIpm: null, isAlt: true }}
        {...recipeCardProps}
        unclaimedRawNames={["Raw Quartz"]}
        standardRecipeId="Recipe_Concrete_C"
        onSwapRecipe={onSwap}
      />,
    );
    expect(screen.getByText(/needs Raw Quartz, which you don't claim here/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Switch to base recipe" }));
    expect(onSwap).toHaveBeenCalledWith("Desc_Cable_C", "Recipe_Concrete_C");
  });

  it("says nothing when the step's chain stays inside claimed resources", () => {
    // Positive control for the test above: same alt, nothing unclaimed.
    render(
      <RecipeStepNodeCard
        node={{ ...recipeNode, isTarget: false, targetIpm: null, isAlt: true }}
        {...recipeCardProps}
        unclaimedRawNames={[]}
      />,
    );
    expect(screen.queryByText(/which you don't claim here/)).not.toBeInTheDocument();
  });
});

describe("ImportNodeCard", () => {
  const baseProps = {
    factoryNames: new Map([["fac-wire", "Wire farm"]]),
    factoryIcons: new Map([["fac-wire", "Desc_Wire_C"]]),
    hasLocal: false,
    shortIpm: 0,
    unsourcedIpm: 0,
    onOpenSources: vi.fn(),
    onAddLocal: vi.fn(),
  };

  it("flags unsourced demand as a warning state, not an error", () => {
    render(<ImportNodeCard node={importNode} {...baseProps} unsourcedIpm={120} />);
    expect(screen.getByText(/Unsourced/)).toBeInTheDocument();
    expect(screen.getByText(/a future factory will supply this/)).toBeInTheDocument();
  });

  it("shows independent unsourced demand alongside a supplier shortfall", () => {
    const node = {
      ...importNode,
      allocations: [{ sourceFactoryId: "fac-wire", resolvedIpm: 50 }],
      unassignedIpm: 70,
    };
    const { rerender } = render(<ImportNodeCard node={node} {...baseProps} shortIpm={40} unsourcedIpm={70} />);
    expect(screen.getByText("40/min still needed from suppliers")).toBeInTheDocument();
    expect(screen.getByText(/Unsourced · 70\/min/)).toBeInTheDocument();

    // When no unsourced row exists, the backend includes the remainder
    // in the supplier shortfall. It should only appear once.
    rerender(<ImportNodeCard node={node} {...baseProps} shortIpm={110} />);
    expect(screen.getByText("110/min still needed from suppliers")).toBeInTheDocument();
    expect(screen.queryByText(/Unsourced/)).not.toBeInTheDocument();
  });

  it("lists allocations with factory names and offers Build it here", async () => {
    const user = userEvent.setup();
    const onAddLocal = vi.fn();
    render(
      <ImportNodeCard
        node={{
          ...importNode,
          allocations: [{ sourceFactoryId: "fac-wire", resolvedIpm: 50 }],
          unassignedIpm: 0,
        }}
        {...baseProps}
        onAddLocal={onAddLocal}
      />,
    );
    expect(screen.getByText("Wire farm")).toBeInTheDocument();
    await user.click(screen.getByText("Build it here too"));
    expect(onAddLocal).toHaveBeenCalledWith("Desc_Wire_C");
  });

  it("reopens the factory picker for an existing import without changing its sources", async () => {
    const user = userEvent.setup();
    const onChooseImport = vi.fn();
    const onOpenSources = vi.fn();
    const onAddLocal = vi.fn();
    render(
      <ImportNodeCard
        node={{
          ...importNode,
          allocations: [{ sourceFactoryId: "fac-wire", resolvedIpm: 50 }],
          unassignedIpm: 70,
        }}
        {...baseProps}
        onChooseImport={onChooseImport}
        onOpenSources={onOpenSources}
        onAddLocal={onAddLocal}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Choose factory for Wire" }));
    expect(onChooseImport).toHaveBeenCalledWith("Desc_Wire_C");
    expect(onOpenSources).not.toHaveBeenCalled();
    expect(onAddLocal).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Sources" }));
    expect(onOpenSources).toHaveBeenCalledWith("Desc_Wire_C");
  });

  it("labels the imported share when a local line also builds it", () => {
    render(<ImportNodeCard node={importNode} {...baseProps} hasLocal />);
    expect(screen.getByText("Imported share")).toBeInTheDocument();
    expect(screen.queryByText("Build it here too")).not.toBeInTheDocument();
  });
});

describe("RawInputNodeCard", () => {
  it("shows danger styling when demand exceeds claimed supply", () => {
    render(
      <RawInputNodeCard
        onChooseImport={vi.fn()}
        node={{
          kind: "raw",
          nodeKey: "raw:Desc_OreCopper_C",
          itemId: "Desc_OreCopper_C",
          itemName: "Copper Ore",
          ipm: 120,
          claimedSupplyIpm: 60,
        }}
      />,
    );
    expect(screen.getByText("Copper Ore")).toBeInTheDocument();
    expect(screen.getByText(/60\/min claimed/)).toBeInTheDocument();
  });
});

describe("ByproductNodeCard", () => {
  it("marks a stranded fluid as a stall risk", () => {
    render(
      <ByproductNodeCard
        node={{
          kind: "byproduct",
          nodeKey: "byproduct:Desc_HeavyOilResidue_C",
          itemId: "Desc_HeavyOilResidue_C",
          itemName: "Heavy Oil Residue",
          surplusIpm: 20,
          isFluid: true,
        }}
      />,
    );
    expect(screen.getByText("Heavy Oil Residue")).toBeInTheDocument();
    expect(screen.getByText("20/min")).toBeInTheDocument();
    expect(screen.getByText(/will stall/i)).toBeInTheDocument();
  });

  it("labels a solid surplus as sinkable", () => {
    render(
      <ByproductNodeCard
        node={{
          kind: "byproduct",
          nodeKey: "byproduct:Desc_Silica_C",
          itemId: "Desc_Silica_C",
          itemName: "Silica",
          surplusIpm: 25,
          isFluid: false,
        }}
      />,
    );
    expect(screen.getByText(/Byproduct → sink/i)).toBeInTheDocument();
  });

  it("gives the sink node contrast rather than muting it", () => {
    // What's being thrown away is a number the player has to be able
    // to see: the sink node was the dimmest card on the canvas and a
    // refinery sinking 145/min went unnoticed.
    const { container } = render(
      <ByproductNodeCard
        node={{
          kind: "byproduct",
          nodeKey: "byproduct:Desc_PetroleumCoke_C",
          itemId: "Desc_PetroleumCoke_C",
          itemName: "Petroleum Coke",
          surplusIpm: 145.5,
          isFluid: false,
        }}
      />,
    );
    const card = container.firstElementChild;
    expect(card?.className).toContain("border-warning/70");
    expect(card?.className).not.toContain("bg-bg-raised/60");
    expect(screen.getByText("145.5/min")).toBeInTheDocument();
  });
});
