import { describe, expect, it } from "vitest";

import type { PlanEdge, PlanGraph, PlanNode } from "@/features/planner/types";
import { configureFloorGroup, moveFloorSelection, resolveFloorGroups } from "./groups";
import { arrangeMachines } from "./placement";
import { routeFloor, type FloorMachine, type FloorRoutingInput, type FloorSegment } from "./routing";

const part = { itemId: "plate", itemName: "Iron Plate" };
const beltTiers = [
  { mark: 1, itemsPerMinute: 60, unlockTier: 0 },
  { mark: 2, itemsPerMinute: 120, unlockTier: 2 },
  { mark: 3, itemsPerMinute: 270, unlockTier: 4 },
  { mark: 4, itemsPerMinute: 480, unlockTier: 6 },
];

function stage(key: string, rate: number, machines: number, direction: "in" | "out"): PlanNode {
  return {
    kind: "recipe", nodeKey: key, itemId: part.itemId, itemName: part.itemName,
    recipeId: "recipe", recipeName: "Wire", buildingId: "constructor",
    buildingName: "Constructor", machineCount: machines, clockPct: 100,
    powerMw: machines * 4, outputIpm: rate, freeOutputIpm: rate, isAlt: false,
    isTarget: false, targetIpm: null,
    inputs: direction === "in" ? [{ ...part, perMinute: rate }] : [],
    outputs: direction === "out" ? [{ ...part, perMinute: rate }] : [],
  };
}

function machine(nodeKey: string, x: number, y: number, direction: "in" | "out", floor = 0): FloorMachine {
  return {
    id: `${nodeKey}-${y}`, nodeKey, width: 8, depth: 8, x, y, floor,
    ports: [{ ...part, direction, x: direction === "out" ? x + 8 : x, y: y + 4, side: direction === "out" ? "east" : "west" }],
  };
}

function edge(fromNode: string, toNode: string, ipm: number): PlanEdge {
  return { id: `${fromNode}-${toNode}`, fromNode, toNode, ...part, ipm, isReuse: false };
}

function expectDistinctProjectedBelts(segments: readonly FloorSegment[]) {
  const belts = segments.filter(({ kind }) => kind === "belt");
  for (const [i, a] of belts.entries()) {
    const axis = a.from.x === a.to.x ? "x" : "y";
    const along = axis === "x" ? "y" : "x";
    for (const b of belts.slice(i + 1)) {
      if (a.from.floor !== b.from.floor || b.from[axis] !== b.to[axis]) continue;
      const gap = Math.abs(a.from[axis] - b.from[axis]);
      if (gap >= 1.5) continue;
      const end = Math.min(Math.max(a.from[along], a.to[along]), Math.max(b.from[along], b.to[along]));
      const start = Math.max(Math.min(a.from[along], a.to[along]), Math.min(b.from[along], b.to[along]));
      const overlap = end - start;
      expect(gap === 0 ? overlap <= 0 : overlap < 4, `${a.itemId} and ${b.itemId} share a projected belt run`).toBe(true);
    }
  }
}

function graph(nodes: PlanNode[], edges: PlanEdge[]): PlanGraph {
  return {
    nodes, edges,
    totalMachines: 0, totalPowerMw: 0, extractorCount: 0, extractorPowerMw: 0,
    rawDemand: {}, warnings: [], samForced: false, uncollectedAlts: [], existingProducers: [],
  };
}

function input(nodes: PlanNode[], edges: PlanEdge[], machines: FloorMachine[]): FloorRoutingInput {
  return { graph: graph(nodes, edges), machines, currentTier: 6, beltTiers, pipeTiers: [], fluidItemIds: new Set(), strategy: "balanced" };
}

function reinforcedIronPlan() {
  const ore = { itemId: "ore", itemName: "Iron Ore" };
  const ingot = { itemId: "ingot", itemName: "Iron Ingot" };
  const plate = part;
  const rod = { itemId: "rod", itemName: "Iron Rod" };
  const screws = { itemId: "screws", itemName: "Screws" };
  const reinforced = { itemId: "reinforced", itemName: "Reinforced Iron Plate" };
  const quantity = (item: typeof ore, perMinute: number) => ({ ...item, perMinute });
  const recipe = (
    key: string, buildingId: string, machines: number, output: ReturnType<typeof quantity>,
    inputs: ReturnType<typeof quantity>[], isTarget = false,
  ): PlanNode => ({
    ...(stage(key, output.perMinute, machines, "out") as Extract<PlanNode, { kind: "recipe" }>),
    ...output, buildingId, inputs, outputs: [output], isTarget,
  });
  const smelter = "Build_SmelterMk1_C";
  const constructor = "Build_ConstructorMk1_C";
  return graph([
    recipe("ingot", smelter, 6, quantity(ingot, 180), [quantity(ore, 180)]),
    recipe("plate", constructor, 5, quantity(plate, 90), [quantity(ingot, 135)]),
    recipe("rod", constructor, 3, quantity(rod, 45), [quantity(ingot, 45)]),
    recipe("screws", constructor, 5, quantity(screws, 180), [quantity(rod, 45)]),
    recipe("reinforced", "Build_AssemblerMk1_C", 3, quantity(reinforced, 15), [quantity(plate, 90), quantity(screws, 180)], true),
    { kind: "raw", nodeKey: "ore", ...ore, ipm: 180, claimedSupplyIpm: 180 },
  ], [
    { ...edge("ingot", "plate", 135), ...ingot },
    { ...edge("ingot", "rod", 45), ...ingot },
    { ...edge("plate", "reinforced", 90), ...plate },
    { ...edge("rod", "screws", 45), ...rod },
    { ...edge("screws", "reinforced", 180), ...screws },
    { ...edge("ore", "ingot", 180), ...ore },
  ]);
}

describe("physical floor routing", () => {
  it("chooses the smallest unlocked grade for a port-to-port lane", () => {
    const result = routeFloor(input(
      [stage("a", 60, 1, "out"), stage("z", 60, 1, "in")],
      [edge("a", "z", 60)],
      [machine("a", 0, 0, "out"), machine("z", 48, 0, "in")],
    ));
    expect(result.issues).toEqual([]);
    expect(result.segments).toEqual([expect.objectContaining({ mark: 1, ipm: 60, kind: "belt", from: { x: 8, y: 4, floor: 0 }, to: { x: 48, y: 4, floor: 0 } })]);
  });

  it("steps up the trunk after merging a three-machine feeder and a smaller branch", () => {
    const result = routeFloor(input(
      [stage("a", 240, 3, "out"), stage("b", 60, 1, "out"), stage("z", 300, 1, "in")],
      [edge("a", "z", 240), edge("b", "z", 60)],
      [
        machine("a", 0, 0, "out"), machine("a", 0, 20, "out"),
        machine("a", 0, 40, "out"), machine("b", 0, 60, "out"),
        machine("z", 108, 20, "in"),
      ],
    ));
    expect(result.issues).toEqual([]);
    expect(result.devices.map(({ kind }) => kind)).toEqual(["merger", "merger"]);
    expect(result.segments).toEqual(expect.arrayContaining([
      expect.objectContaining({ mark: 1, ipm: 60 }),
      expect.objectContaining({ mark: 3, ipm: 240 }),
      expect.objectContaining({ mark: 4, ipm: 300 }),
    ]));
  });

  it("uses an aisle to connect differently centered standard machine ports", () => {
    const smelter: FloorMachine = {
      id: "smelter", nodeKey: "a", x: 0, y: 0, floor: 0, width: 5, depth: 9,
      ports: [{ itemId: part.itemId, direction: "out", x: 2.5, y: 9, side: "south" }],
    };
    const constructor: FloorMachine = {
      id: "constructor", nodeKey: "z", x: 0, y: 25, floor: 0, width: 8, depth: 10,
      ports: [{ itemId: part.itemId, direction: "in", x: 4, y: 25, side: "north" }],
    };
    const result = routeFloor(input(
      [stage("a", 30, 1, "out"), stage("z", 30, 1, "in")], [edge("a", "z", 30)],
      [smelter, constructor],
    ));
    expect(result.issues).toEqual([]);
    expect(result.segments[0].from).toEqual({ x: 2.5, y: 9, floor: 0 });
    expect(result.segments.at(-1)?.to).toEqual({ x: 4, y: 25, floor: 0 });
    expect(result.segments.length).toBeGreaterThan(3);
  });

  it("places finished products above raw inputs and routes the default starter chain", () => {
    const ore = { itemId: "ore", itemName: "Iron Ore" };
    const plate = { itemId: "output", itemName: "Iron Plate" };
    const starter = graph([
      { kind: "raw", nodeKey: "ore", ...ore, ipm: 30, claimedSupplyIpm: 30 },
      { ...stage("a", 30, 1, "out"), buildingId: "Build_SmelterMk1_C", inputs: [{ ...ore, perMinute: 30 }] } as PlanNode,
      { ...stage("z", 30, 1, "in"), buildingId: "Build_ConstructorMk1_C", outputs: [{ ...plate, perMinute: 20 }] } as PlanNode,
    ], [
      { ...edge("ore", "a", 30), ...ore },
      edge("a", "z", 30),
    ]);
    const { machines } = arrangeMachines(starter, { floors: [{ id: "ground", name: "Ground" }], placements: {} }, [], new Set());
    const result = routeFloor({ graph: starter, machines, beltTiers, pipeTiers: [], currentTier: 0, fluidItemIds: new Set(), strategy: "balanced" });
    expect(machines.find(({ nodeKey }) => nodeKey === "z")?.y)
      .toBeLessThan(machines.find(({ nodeKey }) => nodeKey === "a")?.y ?? 0);
    expect(result.devices.find(({ kind }) => kind === "exit")?.point.y)
      .toBeLessThan(result.devices.find(({ kind }) => kind === "entry")?.point.y ?? 0);
    expect(result.issues).toEqual([]);
    expect(result.devices.map(({ kind }) => kind)).toEqual(["entry", "exit"]);
    expect(new Set(result.segments.map(({ itemId }) => itemId))).toEqual(new Set(["ore", part.itemId, "output"]));
    const manifold = routeFloor({ graph: starter, machines, beltTiers, pipeTiers: [], currentTier: 0, fluidItemIds: new Set() });
    expect(manifold.issues).toEqual([]);
    expect(manifold.devices.filter(({ kind }) => kind === "entry" || kind === "exit")
      .map(({ point }) => point.x - 8 * Math.floor(point.x / 8))).toEqual([4, 4]);
  });

  it("routes balanced and same-side manifold belts on the 24-machine iron floor", () => {
    const ore = { itemId: "ore", itemName: "Iron Ore" };
    const ingot = { itemId: "ingot", itemName: "Iron Ingot" };
    const starter = graph([
      { kind: "raw", nodeKey: "ore", ...ore, ipm: 360, claimedSupplyIpm: 360 },
      {
        ...stage("smelter", 360, 12, "out"), ...ingot, buildingId: "Build_SmelterMk1_C",
        inputs: [{ ...ore, perMinute: 360 }], outputs: [{ ...ingot, perMinute: 360 }],
      } as PlanNode,
      {
        ...stage("plate", 360, 12, "in"), outputIpm: 240, freeOutputIpm: 240, isTarget: true,
        buildingId: "Build_ConstructorMk1_C", inputs: [{ ...ingot, perMinute: 360 }],
        outputs: [{ ...part, perMinute: 240 }],
      } as PlanNode,
    ], [
      { ...edge("ore", "smelter", 360), ...ore },
      { ...edge("smelter", "plate", 360), ...ingot },
    ]);
    const layout = { floors: [{ id: "ground", name: "Ground" }], placements: {} };
    const { machines } = arrangeMachines(starter, layout, [], new Set());
    const result = routeFloor({ graph: starter, machines, beltTiers, pipeTiers: [], currentTier: 2, fluidItemIds: new Set(), strategy: "balanced" });

    expect(machines).toHaveLength(24);
    expect(result.issues).toEqual([]);
    expect(result.devices.filter(({ kind }) => kind === "splitter")).toHaveLength(4);
    expect(result.devices.filter(({ kind }) => kind === "merger")).toHaveLength(4);
    const routedLanes = (itemId: string, ipm: number) => new Set(
      result.segments.filter((segment) => segment.itemId === itemId && segment.ipm === ipm).map(({ laneId }) => laneId),
    );
    expect(routedLanes("ore", 90).size).toBe(4);
    expect(routedLanes("ingot", 30).size).toBe(12);
    expect(routedLanes("plate", 60).size).toBe(4);

    const manifold = routeFloor({ graph: starter, machines, beltTiers, pipeTiers: [], currentTier: 2, fluidItemIds: new Set() });
    expect(manifold.issues).toEqual([]);
    const intake = manifold.devices.filter(({ kind, itemId }) => kind === "entry" && itemId === "ore");
    expect(intake).toHaveLength(3);
    expect(new Set(intake.map(({ point }) => point.y)).size).toBe(1);
    expect(intake.every(({ point }) =>
      point.x < Math.min(...machines.filter(({ nodeKey }) => nodeKey === "smelter").map(({ x }) => x)))).toBe(true);
    expect(new Set(intake.map(({ point }) => Math.floor(point.x / 8))).size).toBe(1);
    expect(intake.map(({ point }) => point.x - 8 * Math.floor(point.x / 8))).toEqual([1, 4, 7]);
    expect(intake.every(({ direction, point }) => direction === "north" && point.y % 4 === 0)).toBe(true);
    const feeders = intake.map(({ point }) => manifold.segments.find(({ from, itemId }) =>
      itemId === "ore" && from.x === point.x && from.y === point.y - 0.5));
    expect(feeders.every((segment) =>
      segment?.mark === 2 && segment.ipm === 120 && segment.from.x === segment.to.x && segment.from.y > segment.to.y)).toBe(true);
    expect(new Set(feeders.map((segment) => segment?.laneId)).size).toBe(3);
    const outlets = manifold.devices.filter(({ kind, itemId }) => kind === "exit" && itemId === "plate");
    expect(outlets).toHaveLength(3);
    expect(new Set(outlets.map(({ point }) => point.y)).size).toBe(1);
    expect(Math.max(...outlets.map(({ point }) => point.y))).toBeLessThan(Math.min(...machines.map(({ y }) => y)));
    expect(new Set(outlets.map(({ point }) => Math.floor(point.x / 8))).size).toBe(1);
    expect(outlets.map(({ point }) => point.x - 8 * Math.floor(point.x / 8))).toEqual([1, 4, 7]);
    expect(outlets.every(({ direction, point }) => direction === "north" && point.y % 4 === 0)).toBe(true);
    const finishers = outlets.map(({ point }) => manifold.segments.find(({ to, itemId }) =>
      itemId === "plate" && to.x === point.x && to.y === point.y + 0.5));
    expect(finishers.every((segment) =>
      segment?.mark === 2 && segment.ipm === 80 && segment.from.x === segment.to.x && segment.from.y > segment.to.y)).toBe(true);
    expect(new Set(finishers.map((segment) => segment?.laneId)).size).toBe(3);
    for (const [item, rate] of [["ore", 120], ["plate", 80]] as const) {
      const horizontal = manifold.segments.filter(({ itemId, ipm, from, to }) =>
        itemId === item && ipm === rate && from.y === to.y && Math.abs(from.x - to.x) > 4);
      const rows = [...new Set(horizontal.map(({ from }) => from.y))];
      expect(new Set(rows.map((y) => Math.floor(y / 8))).size).toBe(1);
      expect(rows.map((y) => y - 8 * Math.floor(y / 8)).sort((a, b) => a - b)).toEqual([1, 4, 7]);
      const outerRail = item === "ore" ? Math.max(...rows) : Math.min(...rows);
      const terminals = item === "ore" ? intake : outlets;
      expect(Math.abs(terminals[0].point.y - outerRail)).toBeLessThanOrEqual(8);
    }
    const splitters = manifold.devices.filter(({ itemId, kind }) => itemId === "ore" && kind === "splitter");
    for (const feeder of feeders) {
      expect(manifold.segments.some(({ laneId, ipm, from, to }) => laneId === feeder?.laneId && ipm === 120 &&
        splitters.some(({ point }) => to.y === point.y && to.x === point.x - 2 && from.x < to.x))).toBe(true);
    }
    const ingotTrunks = manifold.segments.filter(({ itemId, role }) => itemId === "ingot" && role === "trunk");
    const manifoldLanes = new Set(ingotTrunks.map(({ laneId }) => laneId));
    expect(manifoldLanes.size).toBe(3);
    for (const laneId of manifoldLanes) {
      const trunk = ingotTrunks.filter((segment) => segment.laneId === laneId);
      expect([...new Set(trunk.map(({ ipm }) => ipm))].sort((a, b) => a - b)).toEqual([30, 60, 90, 120]);
      expect(trunk.filter(({ ipm }) => ipm > 60).every(({ mark }) => mark === 2)).toBe(true);
    }
    expect(manifold.devices.filter(({ kind, itemId }) => kind === "splitter" && itemId === "ingot")).toHaveLength(9);
    expect(manifold.devices.filter(({ kind, itemId }) => kind === "merger" && itemId === "ingot")).toHaveLength(9);
    const checkReturn = (result: typeof manifold, direction: "west" | "east") => {
      const trunks = result.segments.filter(({ itemId, ipm }) => itemId === "ingot" && ipm === 120);
      const mergers = result.devices.filter(({ itemId, kind }) => itemId === "ingot" && kind === "merger");
      const splitters = result.devices.filter(({ itemId, kind }) => itemId === "ingot" && kind === "splitter");
      const sign = direction === "west" ? -1 : 1;
      // The fully loaded legs physically leave the collector and reach the distributor on its selected face.
      expect(trunks.filter(({ from, to }) => mergers.some(({ point }) =>
        from.x === point.x + 2 * sign && from.y === point.y && (to.x - from.x) * sign > 0))).toHaveLength(3);
      expect(trunks.filter(({ from, to }) => splitters.some(({ point }) =>
        to.x === point.x + 2 * sign && to.y === point.y && (from.x - to.x) * sign > 0))).toHaveLength(3);
    };
    checkReturn(manifold, "west");

    const mirrored = routeFloor({
      graph: starter, machines, beltTiers, pipeTiers: [], currentTier: 2, fluidItemIds: new Set(),
      floorGroups: ["smelter", "plate"].map((nodeKey) => ({
        machineIds: machines.filter((machine) => machine.nodeKey === nodeKey).map(({ id }) => id),
        inletSide: "east", outletSide: "east",
      })),
    });
    expect(mirrored.issues).toEqual([]);
    checkReturn(mirrored, "east");
    const mirroredIntake = mirrored.devices.filter(({ kind, itemId }) => kind === "entry" && itemId === "ore");
    expect(mirroredIntake).toHaveLength(3);
    expect(Math.min(...mirroredIntake.map(({ point }) => point.x)))
      .toBeGreaterThan(Math.max(...machines.map(({ x, width }) => x + width)));

    const smelterIds = machines.filter(({ nodeKey }) => nodeKey === "smelter").map(({ id }) => id);
    const detached = routeFloor({
      graph: starter, machines, beltTiers, pipeTiers: [], currentTier: 2, fluidItemIds: new Set(),
      floorGroups: [{ machineIds: smelterIds.slice(0, -1) }, { machineIds: smelterIds.slice(-1) }],
    });
    expect(detached.issues).toEqual([]);
    const detachedIntake = detached.devices.filter(({ kind, itemId }) => kind === "entry" && itemId === "ore");
    expect(detachedIntake).toHaveLength(4);
    expect(detachedIntake.map(({ point }) => point.x - 8 * Math.floor(point.x / 8))).toEqual([1, 4, 7, 4]);
    expect(new Set(detachedIntake.map(({ point }) => Math.floor(point.x / 8))).size).toBe(2);
    expect(detachedIntake.map(({ point }) => detached.segments.find(({ from, itemId }) =>
      itemId === "ore" && from.x === point.x && from.y === point.y - 0.5)?.ipm).sort((a, b) => (a ?? 0) - (b ?? 0)))
      .toEqual([30, 90, 120, 120]);

    const tight = machines.map((machine) => {
      const travel = Number(machine.id.split("#").at(-1)) * (Math.ceil(machine.width) + 1 - 12);
      const aisle = machine.nodeKey === "smelter" ? 4 : 0;
      return {
        ...machine, x: machine.x + travel, y: machine.y + aisle,
        ports: machine.ports.map((port) => ({ ...port, x: port.x + travel, y: port.y + aisle })),
      };
    });
    expect(routeFloor({
      graph: starter, machines: tight, beltTiers, pipeTiers: [], currentTier: 2, fluidItemIds: new Set(),
    }).issues).toEqual([]);

    const smelterRow = resolveFloorGroups(layout, machines).find(({ nodeKey }) => nodeKey === "smelter")!;
    expect(smelterRow.spacing).toBe(7);
    const change = configureFloorGroup(layout, machines, smelterRow.id, { spacing: 6 })!;
    const narrowed = arrangeMachines(starter, change.layout, [], new Set()).machines;
    const floorGroups = resolveFloorGroups(change.layout, narrowed).map(({ machineIds, inputSide, outputSide }) =>
      ({ machineIds, inletSide: inputSide, outletSide: outputSide }));
    expect(routeFloor({
      graph: starter, machines: narrowed, beltTiers, pipeTiers: [], currentTier: 2, fluidItemIds: new Set(), floorGroups,
    }).issues).toEqual([]);

    const withGroups = (changed: typeof layout, changedGraph: PlanGraph = starter) => {
      const arranged = arrangeMachines(changedGraph, changed, [], new Set());
      return routeFloor({
        graph: changedGraph, machines: arranged.machines, beltTiers, pipeTiers: [], currentTier: 2, fluidItemIds: new Set(),
        floorGroups: resolveFloorGroups(changed, arranged.machines).map(({ machineIds, inputSide, outputSide }) =>
          ({ machineIds, inletSide: inputSide, outletSide: outputSide })),
      });
    };
    const expanded = {
      ...starter,
      nodes: starter.nodes.map((node): PlanNode => {
        if (node.kind === "raw") return { ...node, ipm: 720, claimedSupplyIpm: 720 };
        if (node.kind !== "recipe") return node;
        return {
          ...node, machineCount: 24, outputIpm: node.outputIpm * 2, freeOutputIpm: node.freeOutputIpm * 2,
          inputs: node.inputs.map((flow) => ({ ...flow, perMinute: flow.perMinute * 2 })),
          outputs: node.outputs.map((flow) => ({ ...flow, perMinute: flow.perMinute * 2 })),
        };
      }),
      edges: starter.edges.map((edge) => ({ ...edge, ipm: edge.ipm * 2 })),
    };
    expect(withGroups(layout, expanded).devices.filter(({ itemId, kind }) => itemId === "ore" && kind === "entry")).toHaveLength(6);

    const twoSmelterBanks = graph([
      { kind: "raw", nodeKey: "ore", ...ore, ipm: 480, claimedSupplyIpm: 480 },
      ...["first", "second"].map((nodeKey) => ({
        ...stage(nodeKey, 240, 8, "out"), ...ingot, buildingId: "Build_SmelterMk1_C",
        inputs: [{ ...ore, perMinute: 240 }], outputs: [{ ...ingot, perMinute: 240 }],
      } as PlanNode)),
    ], ["first", "second"].map((nodeKey) => ({ ...edge("ore", nodeKey, 240), ...ore })));
    const separated = withGroups(layout, twoSmelterBanks);
    const separateEntries = separated.devices.filter(({ itemId, kind }) => itemId === "ore" && kind === "entry");
    expect(separateEntries).toHaveLength(4);
    expect(separated.issues.filter(({ itemId }) => itemId === "ore")).toEqual([
      expect.objectContaining({ message: expect.stringContaining("separate boundary ports") }),
    ]);

    for (const ordinal of [1, 2, 6]) {
      for (const y of [16, 24, 40]) {
        const machine = machines.find(({ nodeKey, ordinal: index }) => nodeKey === "smelter" && index === ordinal)!;
        const moved = moveFloorSelection(layout, machines, [machine.id], { x: 0, y }, 0)!;
        const routed = withGroups(moved.layout);
        const placed = arrangeMachines(starter, moved.layout, [], new Set()).machines;
        const ports = placed.flatMap((machine) => machine.ports);
        expect(ports.every((port) => routed.segments.some(({ itemId, from, to }) =>
          itemId === port.itemId && [from, to].some((socket) => socket.x === port.x && socket.y === port.y))),
        `Detached smelter ${ordinal} by ${y}m. ${JSON.stringify(routed.issues)}`).toBe(true);
      }
    }
  });

  it("routes uneven starter-recipe Reinforced Iron Plates within Mk.2 capacity", () => {
    const works = reinforcedIronPlan();
    const layout = { floors: [{ id: "ground", name: "Ground" }], placements: {} };
    const { machines } = arrangeMachines(works, layout, [], new Set());
    const floorGroups = resolveFloorGroups(layout, machines).map(({ machineIds, inputSide, outputSide }) =>
      ({ machineIds, inletSide: inputSide, outletSide: outputSide }));
    const route = routeFloor({ graph: works, machines, floorGroups, beltTiers, pipeTiers: [], currentTier: 2, fluidItemIds: new Set() });
    expect(machines).toHaveLength(22);
    expect(route.issues).toEqual([]);
    expect(route.devices.some(({ itemId, role }) => itemId === "screws" && role === "top-up")).toBe(true);
    const oreEntries = route.devices.filter(({ itemId, kind }) => itemId === "ore" && kind === "entry");
    expect(oreEntries.map(({ point }) => point.x - 8 * Math.floor(point.x / 8))).toEqual([2.5, 5.5]);
    const screwRates = route.segments.filter(({ itemId }) => itemId === "screws").map(({ ipm }) => ipm);
    expect(screwRates).toEqual(expect.arrayContaining([36, 48, 60, 72, 108, 120]));
    const screwBank = machines.filter(({ nodeKey }) => nodeKey === "screws");
    const screwTop = Math.min(...screwBank.map(({ y }) => y));
    const screwBottom = Math.max(...screwBank.map(({ y, depth }) => y + depth));
    const screwWest = Math.min(...screwBank.map(({ x }) => x));
    const plateBank = machines.filter(({ nodeKey }) => nodeKey === "plate");
    const plateTop = Math.min(...plateBank.map(({ y }) => y));
    const plateBottom = Math.max(...plateBank.map(({ y, depth }) => y + depth));
    const plateWest = Math.min(...plateBank.map(({ x }) => x));
    const screwTransfer = route.segments.filter(({ itemId, kind, from, to }) =>
      itemId === "screws" && kind === "belt" && from.x === to.x &&
      Math.min(from.y, to.y) <= plateTop && Math.max(from.y, to.y) >= plateBottom);
    expect(screwTransfer.map(({ ipm, from }) => [ipm, plateWest - from.x])).toEqual([[108, 12], [72, 4]]);
    expect(route.segments.some(({ itemId, ipm, from, to }) => itemId === "screws" && ipm === 72 &&
      from.y === to.y && from.x > to.x && screwTop - from.y > 8 && screwTop - from.y <= 16)).toBe(true);
    const assemblerSouth = Math.max(...machines.filter(({ nodeKey }) => nodeKey === "reinforced").map(({ y, depth }) => y + depth));
    const receivesAt = (rate: number, offset: number) => route.segments.some(({ itemId, ipm, from, to }) =>
      itemId === "screws" && ipm === rate && from.y === to.y && from.x < to.x &&
      from.y === assemblerSouth + offset && from.x < plateWest);
    expect(receivesAt(108, 10)).toBe(true);
    expect(receivesAt(72, 14)).toBe(true);
    const feeder = route.segments.filter(({ itemId, kind, ipm, from, to }) =>
      itemId === "ingot" && kind === "belt" && ipm === 60 && from.x === to.x &&
      Math.max(from.y, to.y) > screwTop && Math.min(from.y, to.y) < screwBottom);
    expect(feeder.length).toBeGreaterThan(0);
    expect(feeder.every(({ from }) => from.x < screwWest)).toBe(true);
    const ingotTracks = route.segments.filter(({ itemId, kind, from, to }) => itemId === "ingot" && kind === "belt" &&
      from.x === to.x && from.x < screwWest && Math.abs(from.y - to.y) >= 8);
    expect([...new Set(ingotTracks.map(({ from }) => from.x))].sort((a, b) => a - b)).toEqual([1, 4, 7]);
    expectDistinctProjectedBelts(route.segments);
    expect(route.segments.every(({ ipm, mark }) => ipm <= beltTiers[mark - 1].itemsPerMinute)).toBe(true);
    for (const machine of machines) {
      for (const port of machine.ports) {
        expect(route.segments.some(({ itemId, from, to }) =>
          itemId === port.itemId && [from, to].some(({ x, y }) => x === port.x && y === port.y)), machine.id).toBe(true);
      }
    }
    const blocked = routeFloor({ graph: works, beltTiers, pipeTiers: [], currentTier: 2, fluidItemIds: new Set<string>(), floorGroups, machines: [...machines, {
      id: "clearance-obstacle", nodeKey: "", floor: 0, x: plateWest - 224, y: plateBottom + 1,
      width: 224, depth: 7, ports: [],
    }] });
    expect(blocked.issues).toContainEqual(expect.objectContaining({
      itemId: "screws", message: expect.stringContaining("west logistics strip"),
    }));
    expect(blocked.segments.some(({ itemId }) => itemId === "screws")).toBe(false);
  });

  it.each(["all", "plate", "rod", "reinforced"])("routes the reinforced plate floor with east inlets on %s", (row) => {
    const graph = reinforcedIronPlan();
    const layout = { floors: [{ id: "ground", name: "Ground" }], placements: {} };
    const { machines } = arrangeMachines(graph, layout, [], new Set());
    const floorGroups = resolveFloorGroups(layout, machines).map(({ nodeKey, machineIds }) => ({
      machineIds,
      inletSide: row === "all" || nodeKey === row ? "east" as const : "west" as const,
      outletSide: row === "all" ? "east" as const : "west" as const,
    }));
    expect(routeFloor({ graph, machines, floorGroups, beltTiers, pipeTiers: [], currentTier: 2, fluidItemIds: new Set() }).issues).toEqual([]);
  });

  it.each([
    ["compact", "ingot"], ["roomy", "plate"], ["roomy", "ingot"],
  ] as const)("routes the %s reinforced plate floor with rod and %s facing east", (placementDensity, extraEast) => {
    const graph = reinforcedIronPlan();
    const layout = { floors: [{ id: "ground", name: "Ground" }], placements: {}, placementDensity };
    const { machines } = arrangeMachines(graph, layout, [], new Set());
    const floorGroups = resolveFloorGroups(layout, machines).map(({ nodeKey, machineIds }) => ({
      machineIds,
      inletSide: nodeKey === "rod" || (nodeKey === "plate" && extraEast === "plate") ? "east" as const : "west" as const,
      outletSide: nodeKey === "ingot" && extraEast === "ingot" ? "east" as const : "west" as const,
    }));
    const route = routeFloor({ graph, machines, floorGroups, beltTiers, pipeTiers: [], currentTier: 2, fluidItemIds: new Set() });
    expect(route.issues).toEqual([]);
    const oreEntries = route.devices.filter(({ itemId, kind }) => itemId === "ore" && kind === "entry");
    expect(oreEntries).toHaveLength(2);
    const ingotWest = Math.min(...machines.filter(({ nodeKey }) => nodeKey === "ingot").map(({ x }) => x));
    expect(oreEntries.every(({ point }) => point.x < ingotWest)).toBe(true);
    expect(route.segments.every(({ ipm, mark }) => ipm <= beltTiers[mark - 1].itemsPerMinute)).toBe(true);
    expectDistinctProjectedBelts(route.segments);
  });

  it.each([2, 4])("keeps compact east-in/west-out reinforced iron plates connected in Tier %i", (currentTier) => {
    const graph = reinforcedIronPlan();
    const layout = { floors: [{ id: "ground", name: "Ground" }], placements: {} };
    const { machines } = arrangeMachines(graph, layout, [], new Set());
    const floorGroups = resolveFloorGroups(layout, machines).map(({ machineIds }) => ({
      machineIds, inletSide: "east" as const, outletSide: "west" as const,
    }));
    const route = routeFloor({ graph, machines, floorGroups, beltTiers, pipeTiers: [], currentTier, fluidItemIds: new Set() });
    expect(route.issues).toEqual([]);
    const missing = machines.flatMap((machine) => machine.ports.filter((port) => !route.segments.some(({ itemId, from, to }) =>
      itemId === port.itemId && [from, to].some(({ x, y, floor }) => x === port.x && y === port.y && floor === machine.floor))));
    expect(missing).toEqual([]);
    expectDistinctProjectedBelts(route.segments);
  }, 15_000);

  it("reserves the transfer aisle when a whole bank uses a deeper blueprint", () => {
    const ingot = { itemId: "ingot", itemName: "Iron Ingot" };
    const works = graph([
      {
        ...stage("smelter", 180, 6, "out"), ...ingot, buildingId: "Build_SmelterMk1_C",
        outputs: [{ ...ingot, perMinute: 180 }],
      } as PlanNode,
      {
        ...stage("plate", 180, 6, "in"), isTarget: true, buildingId: "Build_ConstructorMk1_C",
        inputs: [{ ...ingot, perMinute: 180 }], outputs: [{ ...part, perMinute: 120 }],
      } as PlanNode,
    ], [{ ...edge("smelter", "plate", 180), ...ingot }]);
    const empty = { floors: [{ id: "ground", name: "Ground" }], placements: {} };
    const original = arrangeMachines(works, empty, [], new Set()).machines;
    const layout = { ...empty, placements: Object.fromEntries(original.filter(({ nodeKey }) => nodeKey === "plate")
      .map(({ id, x, y }) => [id, { x, y, floorId: "ground", blueprintId: "deep" }])) };
    const blueprint = { id: "deep", name: "Deep Constructor", buildingId: "Build_ConstructorMk1_C", widthM: 8, depthM: 16 };
    const { machines } = arrangeMachines(works, layout, [blueprint], new Set());
    const result = routeFloor({ graph: works, machines, beltTiers, pipeTiers: [], currentTier: 2, fluidItemIds: new Set() });
    expect(result.issues).toEqual([]);
    expect(result.segments.some(({ itemId }) => itemId === "ingot")).toBe(true);
  });

  it("tops up unequal iron demand along the aisle without overflowing its Mk.2 trunk", () => {
    const ore = { itemId: "ore", itemName: "Iron Ore" };
    const ingot = { itemId: "ingot", itemName: "Iron Ingot" };
    const rod = { itemId: "rod", itemName: "Iron Rod" };
    const works = graph([
      { kind: "raw", nodeKey: "ore", ...ore, ipm: 270, claimedSupplyIpm: 270 },
      {
        ...stage("smelter", 270, 9, "out"), ...ingot,
        buildingId: "Build_SmelterMk1_C", inputs: [{ ...ore, perMinute: 270 }], outputs: [{ ...ingot, perMinute: 270 }],
      } as PlanNode,
      {
        ...stage("plate", 195, 3, "in"), ...part, clockPct: 650 / 3, outputIpm: 130, freeOutputIpm: 130,
        isTarget: true, targetIpm: 130, buildingId: "Build_ConstructorMk1_C",
        inputs: [{ ...ingot, perMinute: 195 }], outputs: [{ ...part, perMinute: 130 }],
      } as PlanNode,
      {
        ...stage("rod", 75, 2, "in"), ...rod, clockPct: 250, isTarget: true, targetIpm: 75,
        buildingId: "Build_ConstructorMk1_C", inputs: [{ ...ingot, perMinute: 75 }], outputs: [{ ...rod, perMinute: 75 }],
      } as PlanNode,
    ], [
      { ...edge("ore", "smelter", 270), ...ore },
      { ...edge("smelter", "plate", 195), ...ingot },
      { ...edge("smelter", "rod", 75), ...ingot },
    ]);
    // The machine rows face each other. The intentionally interleaved
    // sockets let the manifold add output only after a consumer creates headroom.
    const positions = (bank: string, x: number[], y: number) =>
      x.map((position, index) => [`${bank}#${index}`, { floorId: "ground", x: position + 8, y }] as const);
    const placements = Object.fromEntries([
      ...positions("smelter", [0, 12, 24, 36, 60, 96, 108, 132, 144], 38),
      ...positions("plate", [84, 120, 156], 8),
      ...positions("rod", [48, 72], 8),
    ]);
    const { machines } = arrangeMachines(works, { floors: [{ id: "ground", name: "Ground" }], placements }, [], new Set());
    const result = routeFloor({ graph: works, machines, beltTiers, pipeTiers: [], currentTier: 2, fluidItemIds: new Set() });

    expect(result.issues).toEqual([]);
    const oreTrunks = result.segments.filter(({ itemId }) => itemId === "ore");
    const oreLanes = new Map<string, number>();
    for (const segment of oreTrunks) {
      oreLanes.set(segment.laneId, Math.max(oreLanes.get(segment.laneId) ?? 0, segment.ipm));
    }
    expect([...oreLanes.values()].sort((a, b) => a - b)).toEqual([30, 120, 120]);
    const ingotTrunks = result.segments.filter(({ itemId, role }) => itemId === "ingot" && role === "trunk");
    expect(new Set(ingotTrunks.map(({ laneId }) => laneId)).size).toBe(1);
    expect(Math.max(...ingotTrunks.map(({ ipm }) => ipm))).toBe(120);
    expect(ingotTrunks.some(({ ipm, mark }) => ipm === 112.5 && mark === 2)).toBe(true);
    expect(result.devices.filter(({ role }) => role === "top-up")).toHaveLength(5);
    expect(new Set(result.segments.filter(({ itemId, role }) => itemId === "ingot" && role === "branch")
      .map(({ ipm }) => ipm))).toEqual(new Set([30, 37.5, 65]));

    const doubled: PlanGraph = {
      ...works,
      nodes: works.nodes.map((node) => {
        if (node.kind === "raw") return { ...node, ipm: node.ipm * 2, claimedSupplyIpm: node.claimedSupplyIpm * 2 };
        if (node.kind !== "recipe") return node;
        return {
          ...node, machineCount: node.machineCount * 2,
          inputs: node.inputs.map((flow) => ({ ...flow, perMinute: flow.perMinute * 2 })),
          outputs: node.outputs.map((flow) => ({ ...flow, perMinute: flow.perMinute * 2 })),
        };
      }),
      edges: works.edges.map((edge) => ({ ...edge, ipm: edge.ipm * 2 })),
    };
    const nextBank = machines.map((machine) => ({
      ...machine, id: `second:${machine.id}`, x: machine.x + 192,
      ports: machine.ports.map((port) => ({ ...port, x: port.x + 192 })),
    }));
    const parallel = routeFloor({
      graph: doubled, machines: [...machines, ...nextBank], beltTiers, pipeTiers: [], currentTier: 2, fluidItemIds: new Set(),
    });
    expect(parallel.issues.filter(({ itemId }) => itemId === "ingot")).toEqual([]);
    const trunks = parallel.segments.filter(({ itemId, role }) => itemId === "ingot" && role === "trunk");
    expect(new Set(trunks.map(({ laneId }) => laneId)).size).toBe(2);
    expect(Math.max(...trunks.map(({ ipm }) => ipm))).toBe(120);
    expect(parallel.devices.filter(({ role }) => role === "top-up")).toHaveLength(10);
  });

  it("reports a misaligned manifold without drawing independent belts in its place", () => {
    const scenario = input(
      [stage("a", 60, 2, "out"), stage("z", 60, 2, "in")],
      [edge("a", "z", 60)],
      [machine("a", 0, 0, "out"), machine("a", 8, 20, "out"), machine("z", 60, 0, "in"), machine("z", 60, 20, "in")],
    );

    const result = routeFloor({ ...scenario, strategy: "manifold" });
    expect(result.issues).toEqual([expect.objectContaining({ message: expect.stringMatching(/straight aisle/i) })]);
    expect(result.segments).toEqual([]);
    expect(result.devices).toEqual([]);
  });

  it("routes separate feeders, splitters and collection belts for a 30-machine iron works", () => {
    const ore = { itemId: "ore", itemName: "Iron Ore" };
    const ingot = { itemId: "ingot", itemName: "Iron Ingot" };
    const rod = { itemId: "rod", itemName: "Iron Rod" };
    const smelters = {
      ...stage("smelter", 360, 12, "out"), ...ingot,
      buildingId: "Build_SmelterMk1_C", inputs: [{ ...ore, perMinute: 360 }], outputs: [{ ...ingot, perMinute: 360 }],
    } as PlanNode;
    const plates = {
      ...stage("plate", 180, 6, "in"), ...part, outputIpm: 120, freeOutputIpm: 120,
      isTarget: true, targetIpm: 120, buildingId: "Build_ConstructorMk1_C",
      inputs: [{ ...ingot, perMinute: 180 }], outputs: [{ ...part, perMinute: 120 }],
    } as PlanNode;
    const rods = {
      ...stage("rod", 180, 12, "in"), ...rod, isTarget: true, targetIpm: 180,
      buildingId: "Build_ConstructorMk1_C", inputs: [{ ...ingot, perMinute: 180 }], outputs: [{ ...rod, perMinute: 180 }],
    } as PlanNode;
    const foundry = graph([
      { kind: "raw", nodeKey: "ore", ...ore, ipm: 360, claimedSupplyIpm: 360 }, smelters, plates, rods,
    ], [
      { ...edge("ore", "smelter", 360), ...ore },
      { ...edge("smelter", "plate", 180), ...ingot },
      { ...edge("smelter", "rod", 180), ...ingot },
    ]);

    const placements = Object.fromEntries([
      ...Array.from({ length: 12 }, (_, i) => [`smelter#${i}`, { floorId: "ground", x: 8 + i * 40, y: 72 }] as const),
      ...Array.from({ length: 6 }, (_, i) => [`plate#${i}`, { floorId: "ground", x: 12 + i * 40, y: 8 }] as const),
      ...Array.from({ length: 12 }, (_, i) => [
        `rod#${i}`, { floorId: "ground", x: 8 + (6 + Math.floor(i / 2)) * 40 + (i % 2 ? 9 : -12), y: 8 },
      ] as const),
    ]);
    const { machines } = arrangeMachines(foundry, { floors: [{ id: "ground", name: "Ground" }], placements }, [], new Set());
    const result = routeFloor({ graph: foundry, machines, beltTiers, pipeTiers: [], currentTier: 2, fluidItemIds: new Set(), strategy: "balanced" });

    expect(machines).toHaveLength(30);
    expect(result.issues).toEqual([]);
    const count = (kind: string) => result.devices.filter((device) => device.kind === kind).length;
    expect({ entry: count("entry"), splitter: count("splitter"), merger: count("merger"), exit: count("exit") })
      .toEqual({ entry: 4, splitter: 10, merger: 6, exit: 6 });

    const oreTrunks = result.segments.filter(({ itemId, ipm }) => itemId === "ore" && ipm === 90);
    expect(new Set(oreTrunks.map(({ laneId }) => laneId)).size).toBe(4);
    expect(oreTrunks.every(({ mark }) => mark === 2)).toBe(true);
    const ingotTrunks = result.segments.filter(({ itemId, ipm }) => itemId === "ingot" && ipm === 30);
    expect(new Set(ingotTrunks.map(({ laneId }) => laneId)).size).toBe(12);
    expect(result.segments.filter(({ itemId, ipm }) => itemId === "ingot" && ipm === 15).length).toBeGreaterThanOrEqual(12);
    for (const { mark, ipm } of result.segments) {
      const belt = beltTiers.find((tier) => tier.mark === mark);
      expect(belt).toBeDefined();
      expect(ipm).toBeLessThanOrEqual(belt!.itemsPerMinute);
    }
  });

  it("keeps machine connectors without a verified physical position unresolved", () => {
    const source = machine("a", 0, 0, "out");
    const target = machine("z", 48, 0, "in");
    const result = routeFloor(input(
      [stage("a", 30, 1, "out"), stage("z", 30, 1, "in")], [edge("a", "z", 30)],
      [{ ...source, ports: [] }, { ...target, ports: [] }],
    ));
    expect(result.issues[0].message).toMatch(/port/);
    expect(result.segments).toEqual([]);
  });

  it("splits long straight runs at actual support points", () => {
    const result = routeFloor(input(
      [stage("a", 30, 1, "out"), stage("z", 30, 1, "in")], [edge("a", "z", 30)],
      [machine("a", 0, 0, "out"), machine("z", 144, 0, "in")],
    ));
    expect(result.issues).toEqual([]);
    expect(result.segments.map((segment) => segment.toSupport)).toEqual([true, true, undefined]);
    expect(result.segments.every((segment) => segment.to.x - segment.from.x <= 56)).toBe(true);
  });

  it.each([0, 1])("routes material from floor %i through lifts stored in either floor order", (sourceFloor) => {
    const destinationFloor = 1 - sourceFloor;
    const scenario = input(
      [stage("a", 40, 1, "out"), stage("z", 40, 1, "in")],
      [edge("a", "z", 40)],
      [machine("a", 0, 0, "out", sourceFloor), machine("z", 52, 0, "in", destinationFloor)],
    );
    expect(routeFloor(scenario).issues[0].message).toMatch(/place an available conveyor lift/i);
    for (const fromFloor of [0, 1]) {
      const result = routeFloor({ ...scenario, lifts: [{ id: "lift", x: 28, y: 4, fromFloor, toFloor: 1 - fromFloor }] });
      expect(result.issues).toEqual([]);
      expect(result.segments.filter(({ kind }) => kind === "lift")).toEqual([expect.objectContaining({
        from: { x: 28, y: 4, floor: sourceFloor }, to: { x: 28, y: 4, floor: destinationFloor },
      })]);
    }
  });

  it("reserves one lift only once across opposing material flows", () => {
    const scenario = input(
      [stage("a", 40, 1, "out"), stage("z", 40, 1, "in"), stage("b", 40, 1, "out"), stage("y", 40, 1, "in")],
      [edge("a", "z", 40), edge("b", "y", 40)],
      [machine("a", 0, 0, "out"), machine("z", 52, 0, "in", 1), machine("b", 0, 24, "out", 1), machine("y", 52, 24, "in")],
    );
    const result = routeFloor({ ...scenario, lifts: [{ id: "lift", x: 28, y: 4, fromFloor: 1, toFloor: 0 }] });
    expect(result.segments.filter(({ kind }) => kind === "lift")).toEqual([expect.objectContaining({
      from: { x: 28, y: 4, floor: 0 }, to: { x: 28, y: 4, floor: 1 },
    })]);
    expect(result.issues).toEqual([expect.objectContaining({ message: expect.stringMatching(/place an available conveyor lift/i) })]);
  });

  it("leaves an over-capacity machine port unresolved rather than splitting before the port", () => {
    const scenario = input(
      [stage("a", 270.1, 1, "out"), stage("z", 270.1, 1, "in")],
      [edge("a", "z", 270.1)],
      [machine("a", 0, 0, "out"), machine("z", 48, 0, "in")],
    );
    const result = routeFloor({ ...scenario, currentTier: 4 });
    expect(result.issues[0].message).toMatch(/one machine port/i);
    expect(result.segments).toEqual([]);
    expect(result.devices).toEqual([]);
  });

  it("sends equal-rate ports through one capacity-checked trunk at a bus waypoint", () => {
    const scenario = input(
      [stage("a", 120, 2, "out"), stage("z", 120, 2, "in")], [edge("a", "z", 120)],
      [machine("a", 0, 0, "out"), machine("a", 0, 24, "out"), machine("z", 80, 0, "in"), machine("z", 80, 24, "in")],
    );
    const waypoint = { x: 40, y: 4, floor: 0 };
    const busWaypoints = { [part.itemId]: [waypoint] };
    const result = routeFloor({ ...scenario, currentTier: 2, busWaypoints });
    expect(result.issues).toEqual([]);
    expect(result.devices.map(({ kind }) => kind)).toEqual(["merger", "splitter"]);
    expect(new Set(result.segments.map(({ laneId }) => laneId)).size).toBe(1);
    expect(result.segments.some(({ ipm, mark, from, to }) => ipm === 120 && mark === 2 &&
      from.y === waypoint.y && to.y === waypoint.y && from.x <= waypoint.x && waypoint.x <= to.x)).toBe(true);
    expect(routeFloor({ ...scenario, currentTier: 1, busWaypoints }).segments).toEqual([]);
  });
});
