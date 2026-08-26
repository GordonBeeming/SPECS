import { describe, expect, it } from "vitest";
import type { PlanEdge, PlanGraph, PlanNode } from "@/features/planner/types";

import { altRawIntroductions, altRawIntroductionsByNode } from "./altRawIntroductions";

function recipeNode(over: Partial<Extract<PlanNode, { kind: "recipe" }>>): Extract<PlanNode, { kind: "recipe" }> {
  return {
    kind: "recipe",
    nodeKey: `recipe:${over.itemId}`,
    itemId: "Desc_X_C",
    itemName: "X",
    recipeId: "Recipe_X_C",
    recipeName: "X",
    buildingId: "Desc_ConstructorMk1_C",
    buildingName: "Constructor",
    machineCount: 1,
    clockPct: 100,
    powerMw: 4,
    outputIpm: 10,
    freeOutputIpm: 10,
    isAlt: false,
    isTarget: false,
    targetIpm: null,
    inputs: [],
    outputs: [],
    ...over,
  };
}

function rawNode(itemId: string, itemName: string, claimedSupplyIpm: number): Extract<PlanNode, { kind: "raw" }> {
  return { kind: "raw", nodeKey: `raw:${itemId}`, itemId, itemName, ipm: 10, claimedSupplyIpm };
}

function edge(fromNode: string, toNode: string): PlanEdge {
  return { id: `${fromNode}->${toNode}`, fromNode, toNode, itemId: "x", itemName: "x", ipm: 10, isReuse: false };
}

function graphOf(nodes: PlanNode[], edges: PlanEdge[]): PlanGraph {
  return {
    nodes,
    edges,
    totalMachines: 0,
    totalPowerMw: 0,
    extractorCount: 0,
    extractorPowerMw: 0,
    rawDemand: {},
    warnings: [],
    samForced: false,
    uncollectedAlts: [],
    existingProducers: [],
  };
}

describe("altRawIntroductions", () => {
  it("names the raw resource an alt's chain reaches that nothing claims", () => {
    // Encased Industrial Beam ← Alternate: Fine Concrete ← Silica ← Raw Quartz (unclaimed).
    // A second, unrelated chain (Steel Beam ← Limestone, claimed) is
    // the positive control: it must not show up in the result.
    const graph = graphOf(
      [
        recipeNode({
          itemId: "Desc_IndustrialBeam_C",
          nodeKey: "recipe:Desc_IndustrialBeam_C",
          isTarget: true,
        }),
        recipeNode({
          itemId: "Desc_SteelBeam_C",
          nodeKey: "recipe:Desc_SteelBeam_C",
        }),
        recipeNode({
          itemId: "Desc_Concrete_C",
          nodeKey: "recipe:Desc_Concrete_C",
          recipeId: "Recipe_Alternate_FineConcrete_C",
          recipeName: "Alternate: Fine Concrete",
          isAlt: true,
        }),
        recipeNode({
          itemId: "Desc_Silica_C",
          nodeKey: "recipe:Desc_Silica_C",
        }),
        rawNode("Desc_Limestone_C", "Limestone", 60),
        rawNode("Desc_RawQuartz_C", "Raw Quartz", 0),
      ],
      [
        edge("recipe:Desc_SteelBeam_C", "recipe:Desc_IndustrialBeam_C"),
        edge("recipe:Desc_Concrete_C", "recipe:Desc_IndustrialBeam_C"),
        edge("raw:Desc_Limestone_C", "recipe:Desc_SteelBeam_C"),
        edge("recipe:Desc_Silica_C", "recipe:Desc_Concrete_C"),
        edge("raw:Desc_RawQuartz_C", "recipe:Desc_Silica_C"),
      ],
    );

    const result = altRawIntroductions(graph);
    expect(result).toEqual([
      { nodeKey: "recipe:Desc_Concrete_C", unclaimedRawNames: ["Raw Quartz"] },
    ]);
  });

  it("stays quiet when every alt's chain only reaches claimed resources", () => {
    // Same alt, same shape, but Raw Quartz is claimed this time —
    // the positive control above proves this isn't quiet by accident.
    const graph = graphOf(
      [
        recipeNode({
          itemId: "Desc_Concrete_C",
          nodeKey: "recipe:Desc_Concrete_C",
          recipeId: "Recipe_Alternate_FineConcrete_C",
          recipeName: "Alternate: Fine Concrete",
          isAlt: true,
          isTarget: true,
        }),
        recipeNode({
          itemId: "Desc_Silica_C",
          nodeKey: "recipe:Desc_Silica_C",
        }),
        rawNode("Desc_RawQuartz_C", "Raw Quartz", 30),
      ],
      [
        edge("recipe:Desc_Silica_C", "recipe:Desc_Concrete_C"),
        edge("raw:Desc_RawQuartz_C", "recipe:Desc_Silica_C"),
      ],
    );

    expect(altRawIntroductions(graph)).toEqual([]);
  });

  it("says nothing about a standard-recipe step even when its chain is unclaimed", () => {
    // The optimizer is free to pick standard recipes that need
    // uncommon resources too — this notice is specifically about the
    // alt trade-off, not raw shortfalls in general (rawShort already
    // covers those).
    const graph = graphOf(
      [
        recipeNode({ itemId: "Desc_Silica_C", nodeKey: "recipe:Desc_Silica_C", isAlt: false }),
        rawNode("Desc_RawQuartz_C", "Raw Quartz", 0),
      ],
      [edge("raw:Desc_RawQuartz_C", "recipe:Desc_Silica_C")],
    );

    expect(altRawIntroductions(graph)).toEqual([]);
  });

  it("sorts two unclaimed raw names alphabetically, not in discovery order", () => {
    // A single alt reaching two unclaimed raws at once, wired so the
    // DFS's LIFO stack meets Sulfur before Bauxite (discovery order
    // ["Sulfur", "Bauxite"], the reverse of alphabetical) — the result
    // has to come out sorted regardless.
    const graph = graphOf(
      [
        recipeNode({
          itemId: "Desc_Concrete_C",
          nodeKey: "recipe:Desc_Concrete_C",
          recipeId: "Recipe_Alternate_FineConcrete_C",
          recipeName: "Alternate: Fine Concrete",
          isAlt: true,
          isTarget: true,
        }),
        rawNode("Desc_Sulfur_C", "Sulfur", 0),
        rawNode("Desc_Bauxite_C", "Bauxite", 0),
      ],
      [
        edge("raw:Desc_Bauxite_C", "recipe:Desc_Concrete_C"),
        edge("raw:Desc_Sulfur_C", "recipe:Desc_Concrete_C"),
      ],
    );

    expect(altRawIntroductions(graph)).toEqual([
      { nodeKey: "recipe:Desc_Concrete_C", unclaimedRawNames: ["Bauxite", "Sulfur"] },
    ]);
  });
});

describe("altRawIntroductionsByNode", () => {
  it("keys each alt node to its own unclaimed set, not a neighbour's", () => {
    // The canvas looks each recipe card up by its own node key — two
    // independent alt chains, each reaching a different unclaimed raw,
    // is the case that would collapse to one shared entry (or the last
    // one written) if the join read the wrong key or overwrote instead
    // of keying per node.
    const graph = graphOf(
      [
        recipeNode({
          itemId: "Desc_Concrete_C",
          nodeKey: "recipe:Desc_Concrete_C",
          recipeId: "Recipe_Alternate_FineConcrete_C",
          recipeName: "Alternate: Fine Concrete",
          isAlt: true,
        }),
        recipeNode({ itemId: "Desc_Silica_C", nodeKey: "recipe:Desc_Silica_C" }),
        recipeNode({
          itemId: "Desc_Rubber_C",
          nodeKey: "recipe:Desc_Rubber_C",
          recipeId: "Recipe_Alternate_RecycledRubber_C",
          recipeName: "Alternate: Recycled Rubber",
          isAlt: true,
        }),
        recipeNode({ itemId: "Desc_Plastic_C", nodeKey: "recipe:Desc_Plastic_C" }),
        rawNode("Desc_RawQuartz_C", "Raw Quartz", 0),
        rawNode("Desc_LiquidOil_C", "Crude Oil", 0),
      ],
      [
        edge("recipe:Desc_Silica_C", "recipe:Desc_Concrete_C"),
        edge("raw:Desc_RawQuartz_C", "recipe:Desc_Silica_C"),
        edge("recipe:Desc_Plastic_C", "recipe:Desc_Rubber_C"),
        edge("raw:Desc_LiquidOil_C", "recipe:Desc_Plastic_C"),
      ],
    );

    const byNode = altRawIntroductionsByNode(graph);
    expect(byNode.get("recipe:Desc_Concrete_C")?.unclaimedRawNames).toEqual(["Raw Quartz"]);
    expect(byNode.get("recipe:Desc_Rubber_C")?.unclaimedRawNames).toEqual(["Crude Oil"]);
    // Neither alt's non-alt upstream step (nor the other alt's own
    // entry) picks up an entry of its own.
    expect(byNode.get("recipe:Desc_Silica_C")).toBeUndefined();
    expect(byNode.size).toBe(2);
  });
});
