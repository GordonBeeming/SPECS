import { describe, expect, it } from "vitest";
import type { PlanGraph } from "@/features/planner/types";
import { configureFloorGroup, moveFloorSelection, resolveFloorGroups } from "./groups";
import { arrangeMachines, overlapsFloorMachine } from "./placement";
import type { FactoryFloorLayout } from "./types";

const graph: PlanGraph = {
  nodes: [{
    kind: "recipe", nodeKey: "plate", itemId: "plate", itemName: "Iron Plate",
    recipeId: "plate", recipeName: "Iron Plate", buildingId: "Build_ConstructorMk1_C",
    buildingName: "Constructor", machineCount: 2, clockPct: 100, powerMw: 8,
    outputIpm: 40, freeOutputIpm: 40, targetIpm: 40, isTarget: true, isAlt: false,
    inputs: [{ itemId: "ingot", itemName: "Iron Ingot", perMinute: 30 }], outputs: [{ itemId: "plate", itemName: "Iron Plate", perMinute: 20 }],
  }],
  edges: [], totalMachines: 2, totalPowerMw: 8, warnings: [], rawDemand: {},
  extractorCount: 0, extractorPowerMw: 0, samForced: false, uncollectedAlts: [], existingProducers: [],
};
const layout: FactoryFloorLayout = {
  floors: [{ id: "ground", name: "Ground" }, { id: "loft", name: "Loft" }],
  placements: { "plate#1": { x: 8, y: 8, floorId: "loft", blueprintId: "custom" } },
};

describe("floor geometry placement", () => {
  it("places a shared supplier below both its direct and indirect recipe consumers", () => {
    const template = graph.nodes[0];
    if (template.kind !== "recipe") throw new Error("Requires a recipe fixture");
    const production: PlanGraph = {
      ...graph,
      nodes: ["smelter", "rod", "screw", "plate"].map((nodeKey) => ({
        ...template, nodeKey, isTarget: nodeKey === "plate", machineCount: 1,
      })),
      edges: [["smelter", "plate"], ["smelter", "rod"], ["rod", "screw"], ["screw", "plate"]]
        .map(([fromNode, toNode]) => ({ id: `${fromNode}:${toNode}`, fromNode, toNode,
          itemId: fromNode, itemName: fromNode, ipm: 20, isReuse: false })),
    };
    const floor = { ...layout, placements: {} };
    const { machines } = arrangeMachines(production, floor, [], new Set());
    expect(machines.map(({ nodeKey }) => nodeKey)).toEqual(["plate", "screw", "rod", "smelter"]);
    expect(machines.every(({ y }, index) => index === 0 || y > machines[index - 1].y)).toBe(true);

    production.edges.push({
      id: "returned", fromNode: "screw", toNode: "rod", itemId: "returned", itemName: "Returned", ipm: 1, isReuse: true,
    });
    expect(arrangeMachines(production, floor, [], new Set()).machines.map(({ nodeKey }) => nodeKey))
      .toEqual(["plate", "smelter", "screw", "rod"]);
  });

  it("expands a bank into stable individual machines and applies blueprint ports on the chosen floor", () => {
    const { machines } = arrangeMachines(graph, layout, [{
      id: "custom", name: "Constructor module", buildingId: "Build_ConstructorMk1_C",
      widthM: 8, depthM: 8, inputSide: "west", outputSide: "east",
    }], new Set());
    expect(machines).toHaveLength(2);
    expect(machines[0]).toMatchObject({ id: "plate#0", floor: 0, width: 8, depth: 10 });
    expect(machines[1]).toMatchObject({ id: "plate#1", floor: 1, width: 8, depth: 8 });
    expect(machines[1].ports).toEqual([
      { itemId: "ingot", direction: "in", side: "west", x: 8, y: 12 },
      { itemId: "plate", direction: "out", side: "east", x: 16, y: 12 },
    ]);
    expect(overlapsFloorMachine(machines[1], machines)).toBe(false);
    expect(overlapsFloorMachine({ ...machines[1], floor: 0 }, machines)).toBe(true);
  });

  it("keeps a compact contiguous smelter row when another building or unused blueprint is wider", () => {
    const template = graph.nodes[0];
    if (template.kind !== "recipe") throw new Error("Requires a recipe fixture");
    const works: PlanGraph = { ...graph, nodes: [
      { ...template, nodeKey: "iron", buildingId: "Build_SmelterMk1_C", machineCount: 12 },
      { ...template, nodeKey: "parts", buildingId: "Build_ManufacturerMk1_C", machineCount: 2 },
    ] };
    const empty = { ...layout, placements: {} };
    const { machines } = arrangeMachines(works, empty, [{
      id: "unused", name: "Wide smelter envelope", buildingId: "Build_SmelterMk1_C", widthM: 32, depthM: 20,
    }], new Set());
    expect(machines.filter(({ nodeKey }) => nodeKey === "iron").map(({ x }) => x)).toEqual(
      Array.from({ length: 12 }, (_, index) => 12 + index * 12),
    );
    expect(resolveFloorGroups(empty, machines).map(({ machineIds }) => machineIds.length)).toEqual([12, 2]);
  });

  it("appends additional smelters to a custom-spaced row without moving saved machines", () => {
    const template = graph.nodes[0];
    if (template.kind !== "recipe") throw new Error("Requires a recipe fixture");
    const smelter = { ...template, nodeKey: "iron", buildingId: "Build_SmelterMk1_C", machineCount: 4 };
    const empty = { ...layout, placements: {} };
    const original = arrangeMachines({ ...graph, nodes: [smelter] }, empty, [], new Set()).machines;
    const [row] = resolveFloorGroups(empty, original);
    const { layout: edited } = configureFloorGroup(empty, original, row.id, { spacing: 20, inputSide: "east" })!;
    const expanded = { ...graph, nodes: [{ ...smelter, machineCount: 6 }] };
    const { machines } = arrangeMachines(expanded, edited, [], new Set());
    expect(machines.map(({ x }) => x)).toEqual([12, 37, 62, 87, 112, 137]);
    expect(resolveFloorGroups(edited, machines)).toEqual([expect.objectContaining({
      id: row.id, spacing: 20, inputSide: "east", machineIds: machines.map(({ id }) => id),
    })]);

    const obstructed = { ...edited, placements: {
      ...edited.placements, "other-recipe#3": { x: 110, y: 8, floorId: "ground" },
    } };
    const grown = arrangeMachines(expanded, obstructed, [], new Set()).machines;
    expect(grown).toHaveLength(6);
    expect(grown.slice(0, 4).map(({ x }) => x)).toEqual([12, 37, 62, 87]);
    expect(grown.slice(4).every(({ x, width }) => x + width <= 110 || x >= 146)).toBe(true);
    expect(grown.every((candidate) => !overlapsFloorMachine(candidate, grown))).toBe(true);
    expect(resolveFloorGroups(obstructed, grown)[0].machineIds).toEqual(original.map(({ id }) => id));
  });

  it("centres the generated row envelope in its foundation footprint without rounding dimensions", () => {
    const [first] = arrangeMachines(graph, { ...layout, placements: {} }, [], new Set()).machines;
    expect(first).toMatchObject({ x: 10, y: 11, width: 8, depth: 10 });
    const [wide] = arrangeMachines({
      ...graph, nodes: graph.nodes.map((node) => node.kind === "recipe"
        ? { ...node, buildingId: "Build_WaterPump_C", machineCount: 1 } : node),
    }, { ...layout, placements: {} }, [], new Set()).machines;
    expect(wide).toMatchObject({ x: 10, y: 10, width: 20, depth: 19.5 });
  });

  it("gives compact iron rows 20 metres of clear transfer aisle without rounding up the pitch", () => {
    const template = graph.nodes[0];
    if (template.kind !== "recipe") throw new Error("Requires a recipe fixture");
    const ironWorks: PlanGraph = { ...graph, nodes: [template, {
      ...template, nodeKey: "iron", buildingId: "Build_SmelterMk1_C", machineCount: 2,
    }] };
    const empty = { ...layout, placements: {} };
    const gap = (floor: FactoryFloorLayout) => {
      const [upper, , lower] = arrangeMachines(ironWorks, floor, [], new Set()).machines;
      return lower.y - (upper.y + upper.depth);
    };

    expect(gap(empty)).toBe(20);
    expect(gap({ ...empty, placementDensity: "roomy" })).toBe(30);
  });

  it("keeps derived machine slots when editing a manifold after it grows", () => {
    const template = graph.nodes[0];
    if (template.kind !== "recipe") throw new Error("Requires a recipe fixture");
    const smelter = { ...template, nodeKey: "iron", buildingId: "Build_SmelterMk1_C", machineCount: 4 };
    const empty = { ...layout, placements: {} };
    const initial = arrangeMachines({ ...graph, nodes: [smelter] }, empty, [], new Set()).machines;
    const [row] = resolveFloorGroups(empty, initial);
    const moved = moveFloorSelection(empty, initial, row.machineIds, { x: 0, y: 32 }, 0)!.layout;
    const movedMachines = arrangeMachines({ ...graph, nodes: [smelter] }, moved, [], new Set()).machines;
    const spaced = configureFloorGroup(moved, movedMachines, row.id, { spacing: 20 })!.layout;
    const expanded = { ...graph, nodes: [{ ...smelter, machineCount: 6 }] };
    const read = (floor: FactoryFloorLayout) => arrangeMachines(expanded, floor, [], new Set()).machines;
    const grown = read(spaced);
    const settings = configureFloorGroup(spaced, grown, row.id, { outputSide: "east" })!.layout;
    expect(read(settings).map(({ x, y }) => [x, y])).toEqual(grown.map(({ x, y }) => [x, y]));
    const detached = moveFloorSelection(spaced, grown, ["iron#5"], { x: 0, y: 8 }, 0)!.layout;
    expect(read(detached).slice(0, 5).map(({ x, y }) => [x, y])).toEqual(grown.slice(0, 5).map(({ x, y }) => [x, y]));
  });

  it("keeps neighbouring slots when applying a wider blueprint that fits", () => {
    const empty = { ...layout, placements: {} };
    const [first, second] = arrangeMachines(graph, empty, [], new Set()).machines;
    const adjusted = { ...empty, placements: {
      [first.id]: { x: first.x, y: first.y, floorId: "ground", blueprintId: "wide" },
    } };
    const result = arrangeMachines(graph, adjusted, [{
      id: "wide", name: "Wide Constructor", buildingId: "Build_ConstructorMk1_C", widthM: 10, depthM: 10,
    }], new Set()).machines;
    expect(result[0].width).toBe(10);
    expect(result[1]).toMatchObject({ x: second.x, y: second.y });
    expect(resolveFloorGroups(adjusted, result)[0].machineIds).toEqual([first.id, second.id]);
  });
});
