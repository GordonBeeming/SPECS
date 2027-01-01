import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";

import { plannerApi } from "@/features/planner/api";
import type { FactoryPlan, PlanGraph } from "@/features/planner/types";
import { playthroughApi } from "@/features/playthrough/api";
import { usePlanDesigner } from "./usePlanDesigner";

function emptyPlan(factoryId: string): FactoryPlan {
  return {
    factoryId,
    targets: [],
    includeSam: false,
    recipeOverrides: {},
    imports: [],
    layout: [],
  };
}

function emptyGraph(): PlanGraph {
  return {
    nodes: [], edges: [], totalMachines: 0, totalPowerMw: 0,
    extractorCount: 0, extractorPowerMw: 0, rawDemand: {}, warnings: [],
    samForced: false, uncollectedAlts: [], existingProducers: [],
  };
}

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

beforeEach(() => {
  vi.spyOn(playthroughApi, "current").mockResolvedValue({
    id: "p",
    displayName: "Run",
    gameVersion: "1.1",
    createdAt: "2026-05-10T00:00:00Z",
    currentTier: 0,
    currentMilestoneProgress: 0,
  });
  vi.spyOn(plannerApi, "getPlan").mockResolvedValue(emptyPlan("fac-dest"));
});

afterEach(() => vi.restoreAllMocks());

describe("usePlanDesigner — addExternalSource dedup", () => {
  it("does not push a second row when the same (item, factory) source is added twice", async () => {
    const { result } = renderHook(() => usePlanDesigner("fac-dest"), { wrapper });
    await waitFor(() => expect(result.current.working).not.toBeNull());

    // Re-adding the same external source used to push a second identical
    // import row, which then materialized as a second logistics link on
    // save — this is the "duplicate Rotor link" bug.
    act(() => result.current.addExternalSource("Desc_Rotor_C", "fac-source", null));
    act(() => result.current.addExternalSource("Desc_Rotor_C", "fac-source", null));

    const rows = result.current.working?.imports.filter(
      (i) => i.itemId === "Desc_Rotor_C" && i.sourceFactoryId === "fac-source",
    );
    expect(rows).toHaveLength(1);
  });

  it("still allows stacking multiple unsourced 'future factory' placeholders for the same item", async () => {
    const { result } = renderHook(() => usePlanDesigner("fac-dest"), { wrapper });
    await waitFor(() => expect(result.current.working).not.toBeNull());

    // `sourceFactoryId === null` ("a future factory") has no identity to
    // dedup against — the player may genuinely want two separate
    // not-yet-built sources for the same item.
    act(() => result.current.addExternalSource("Desc_Rotor_C", null, null));
    act(() => result.current.addExternalSource("Desc_Rotor_C", null, null));

    const rows = result.current.working?.imports.filter(
      (i) => i.itemId === "Desc_Rotor_C" && i.sourceFactoryId === null,
    );
    expect(rows).toHaveLength(2);
  });
});

describe("usePlanDesigner — saved plan baseline", () => {
  const saveResult = { graph: emptyGraph(), machineIds: [], linkIds: [] };

  it.each(["save", "flush"] as const)("persists a reverted draft through %s after another window saves", async (write) => {
    const original = emptyPlan("fac-dest");
    const getPlan = vi.mocked(plannerApi.getPlan).mockResolvedValue(original);
    const save = vi.spyOn(plannerApi, "savePlan").mockImplementation(async () => {
      getPlan.mockResolvedValue(original);
      return saveResult;
    });
    const { result } = renderHook(() => usePlanDesigner("fac-dest"), { wrapper });
    await waitFor(() => expect(result.current.working).not.toBeNull());

    act(() => result.current.setRecipeOverride("iron", "local-recipe"));
    getPlan.mockResolvedValue({ ...original, includeSam: true });
    await act(async () => { await result.current.planQuery.refetch(); });
    await waitFor(() => expect(result.current.planQuery.data?.includeSam).toBe(true));
    expect(result.current.working).toMatchObject({ includeSam: false, recipeOverrides: { iron: "local-recipe" } });

    act(() => result.current.setRecipeOverrides({}));
    expect(result.current.dirty).toBe(true);
    await act(async () => { await result.current[write](); });
    expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      recipeOverrides: {}, options: expect.objectContaining({ includeSam: false }),
    }));
    await waitFor(() => expect(result.current.dirty).toBe(false));
  });

  it("uses an acknowledged write while the saved-plan refetch is pending", async () => {
    const original = emptyPlan("fac-dest");
    const getPlan = vi.mocked(plannerApi.getPlan).mockResolvedValue(original);
    const save = vi.spyOn(plannerApi, "savePlan").mockResolvedValue(saveResult);
    const { result } = renderHook(() => usePlanDesigner("fac-dest"), { wrapper });
    await waitFor(() => expect(result.current.working).not.toBeNull());

    let finishRefetch!: (plan: FactoryPlan) => void;
    getPlan.mockReturnValue(new Promise<FactoryPlan>((resolve) => { finishRefetch = resolve; }));
    act(() => result.current.setIncludeSam(true));
    await act(async () => { await result.current.save(); });
    expect(result.current.planQuery.data?.includeSam).toBe(false);
    expect(result.current.dirty).toBe(false);

    await act(async () => { await result.current.flush(); });
    expect(save).toHaveBeenCalledTimes(1);
    await act(async () => { finishRefetch({ ...original, includeSam: true }); });
  });
});

describe("usePlanDesigner — a factory supplies the entire input", () => {
  const plastic = "Desc_Plastic_C";
  const targets = [
    { itemId: "Desc_CircuitBoard_C", ipm: 10 },
    { itemId: "Desc_Computer_C", ipm: 2.5 },
  ];

  function cutGraph(sourceFactoryId: string | null): PlanGraph {
    return {
      ...emptyGraph(),
      nodes: [{
        kind: "import",
        nodeKey: `import:${plastic}`,
        itemId: plastic,
        itemName: "Plastic",
        ipm: 120,
        allocations: sourceFactoryId ? [{ sourceFactoryId, resolvedIpm: 120 }] : [],
        unassignedIpm: sourceFactoryId ? 0 : 120,
      }],
    };
  }

  beforeEach(() => {
    vi.mocked(plannerApi.getPlan).mockResolvedValue({
      ...emptyPlan("fac-dest"),
      targets,
      imports: [{ id: "old", itemId: plastic, sourceFactoryId: "oil", ipmCap: 1.7 }],
    });
  });

  it("reselects the same supplier and replaces a 1.7/min Plastic request with the full 120/min", async () => {
    const compute = vi.spyOn(plannerApi, "computePlan").mockResolvedValue({ kind: "ok", graph: cutGraph(null) });
    const save = vi.spyOn(plannerApi, "savePlan").mockResolvedValue({
      graph: cutGraph("oil"), machineIds: [], linkIds: ["plastic-link"],
    });
    const { result } = renderHook(() => usePlanDesigner("fac-dest", plastic), { wrapper });

    await waitFor(() => expect(result.current.fullImportPreview.data).toBe(120));
    expect(compute).toHaveBeenCalledWith(expect.objectContaining({
      targets,
      imports: [{ itemId: plastic, sourceFactoryId: null, ipmCap: null }],
    }));
    expect(save).not.toHaveBeenCalled();

    await act(async () => {
      expect(await result.current.importEntireInput("oil")).toBe(120);
    });
    expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      imports: [{ itemId: plastic, sourceFactoryId: "oil", ipmCap: 120 }],
    }));
  });

  it("does not persist an import from a preview of a changed draft", async () => {
    vi.spyOn(plannerApi, "computePlan").mockResolvedValue({ kind: "ok", graph: cutGraph(null) });
    const save = vi.spyOn(plannerApi, "savePlan");
    const { result } = renderHook(() => usePlanDesigner("fac-dest", plastic), { wrapper });
    await waitFor(() => expect(result.current.fullImportPreview.data).toBe(120));
    const oldRequest = result.current.importEntireInput;

    act(() => result.current.setTargetIpm("Desc_Computer_C", 5));
    expect(await oldRequest("oil")).toBeNull();
    expect(save).not.toHaveBeenCalled();
  });

  it("previews on open and sends only the settled target rate to the import solver", async () => {
    const compute = vi.spyOn(plannerApi, "computePlan").mockResolvedValue({ kind: "ok", graph: cutGraph(null) });
    const requests = () => compute.mock.calls.map(([request]) => request).filter(({ imports }) =>
      imports?.some(({ itemId, sourceFactoryId, ipmCap }) => itemId === plastic && sourceFactoryId === null && ipmCap === null));
    const { result, rerender } = renderHook<ReturnType<typeof usePlanDesigner>, { itemId: string | null }>(
      ({ itemId }) => usePlanDesigner("fac-dest", itemId), { wrapper, initialProps: { itemId: null } },
    );
    await waitFor(() => expect(result.current.working).not.toBeNull());

    vi.useFakeTimers();
    try {
      rerender({ itemId: plastic });
      expect(requests()).toHaveLength(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });

      act(() => result.current.setTargetIpm("Desc_Computer_C", 12));
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
      expect(result.current.fullImportPreview.isFetching).toBe(true);
      expect(await result.current.importEntireInput("oil")).toBeNull();

      act(() => result.current.setTargetIpm("Desc_Computer_C", 125));
      await act(async () => { await vi.advanceTimersByTimeAsync(249); });
      expect(requests()).toHaveLength(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(requests()).toHaveLength(2);
      expect(requests().at(-1)?.targets).toContainEqual({ itemId: "Desc_Computer_C", ipm: 125 });

      act(() => result.current.setTargetIpm("Desc_Computer_C", 1250));
      rerender({ itemId: null });
      await act(async () => { await vi.advanceTimersByTimeAsync(250); });
      expect(requests()).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
