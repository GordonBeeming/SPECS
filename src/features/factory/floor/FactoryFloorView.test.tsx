import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { PlanGraph } from "@/features/planner/types";
import { floorApi } from "./api";
import { FactoryFloorView } from "./FactoryFloorView";
import type { FactoryFloorState } from "./types";

vi.mock("@/features/library/hooks/useLibrary", () => {
  const empty = () => ({ data: [], isError: false, refetch: () => {} });
  return {
    useBeltTiers: empty, useBuildings: empty, useItems: empty,
    usePipeTiers: empty, useRecipes: empty,
  };
});

const emptyGraph: PlanGraph = {
  nodes: [], edges: [], totalMachines: 0, totalPowerMw: 0,
  extractorCount: 0, extractorPowerMw: 0, rawDemand: {}, warnings: [],
  samForced: false, uncollectedAlts: [], existingProducers: [],
};

it("keeps a floor draft bound to its original playthrough even when revisions match", async () => {
  const state: FactoryFloorState = {
    revision: 1, layout: { floors: [{ id: "ground", name: "Ground floor" }], placements: {} },
  };
  const load = vi.spyOn(floorApi, "load").mockResolvedValue(state);
  const list = vi.spyOn(floorApi, "listBlueprints").mockResolvedValue([]);
  const save = vi.spyOn(floorApi, "save").mockResolvedValue(state);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const shell = (playthroughId: string) => (
    <QueryClientProvider client={client}>
      <FactoryFloorView factoryId="factory" playthroughId={playthroughId} currentTier={2}
        graph={emptyGraph} onDirtyChange={() => {}} />
    </QueryClientProvider>
  );
  try {
    const view = render(shell("original"));
    fireEvent.click(await screen.findByRole("button", { name: "Add floor" }));
    view.rerender(shell("copy"));
    expect(await screen.findByText(/draft belongs to the previous playthrough/)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Save floor" })).not.toBeInTheDocument();
    expect(save).not.toHaveBeenCalled();

    view.rerender(shell("original"));
    fireEvent.click(await screen.findByRole("button", { name: "Save floor" }));
    await waitFor(() => expect(save).toHaveBeenCalledWith("factory", 1, expect.objectContaining({
      floors: expect.arrayContaining([expect.objectContaining({ name: "Floor 1" })]),
    }), "original"));
  } finally {
    load.mockRestore();
    list.mockRestore();
    save.mockRestore();
  }
});

it("checks the lift's full footprint on the other floor", async () => {
  const graph: PlanGraph = {
    ...emptyGraph, nodes: [{
      kind: "recipe", nodeKey: "plate", itemId: "plate", itemName: "Iron Plate",
      recipeId: "plate", recipeName: "Iron Plate", buildingId: "Build_ConstructorMk1_C",
      buildingName: "Constructor", machineCount: 1, clockPct: 100, powerMw: 4,
      outputIpm: 20, freeOutputIpm: 20, targetIpm: 20, isTarget: true, isAlt: false,
      inputs: [], outputs: [{ itemId: "plate", itemName: "Iron Plate", perMinute: 20 }],
    }],
  };
  const load = vi.spyOn(floorApi, "load").mockResolvedValue({
    revision: 1, layout: {
      floors: [{ id: "ground", name: "Ground" }, { id: "upper", name: "Upper" }],
      placements: { "plate#0": { floorId: "upper", x: 10, y: 10 } },
    },
  });
  const list = vi.spyOn(floorApi, "listBlueprints").mockResolvedValue([]);
  const onDirtyChange = vi.fn();
  try {
    render(<QueryClientProvider client={new QueryClient()}>
      <FactoryFloorView factoryId="factory" playthroughId="run" currentTier={2}
        graph={graph} onDirtyChange={onDirtyChange} />
    </QueryClientProvider>);
    fireEvent.click(await screen.findByRole("button", { name: "Conveyor lift" }));
    fireEvent.click(screen.getByText("Enter coordinates"));
    const x = screen.getByLabelText("X (m)");
    fireEvent.change(x, { target: { value: "9" } });
    fireEvent.change(screen.getByLabelText("Y (m)"), { target: { value: "15" } });
    fireEvent.submit(x.closest("form")!);
    expect(screen.getByText("Both floors need a clear 4 × 4 m lift footprint.")).toBeVisible();
    expect(onDirtyChange).not.toHaveBeenCalled();
  } finally {
    load.mockRestore();
    list.mockRestore();
  }
});
