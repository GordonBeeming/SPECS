import type { PlanGraph, PlanNode } from "@/features/planner/types";
import { getBalancerPreset } from "./balancers";
import { standardMachineGeometry } from "./geometry";
import type { FactoryFloorLayout, FloorBlueprint, FloorSide } from "./types";
import type { FloorMachine, FloorPort } from "./routing";

export const FOUNDATION_M = 8;
const SIDE_CLEARANCE_M = 4;
const MACHINES_PER_ROW = 12;
const MAX_COORDINATE_M = 100_000;
// A saved recipe may no longer occur in the graph. Reserve an envelope as large
// as the widest and deepest standard machines until that recipe returns.
const UNKNOWN_SAVED_ENVELOPE = { widthM: 36, depthM: 50 };
export const MAX_FLOOR_MACHINES = 3000;
type Bank = Extract<PlanNode, { kind: "recipe" }>;
type Footprint = Pick<FloorMachine, "id" | "x" | "y" | "floor" | "width" | "depth">;

const foundationSpan = (metres: number) => Math.ceil(metres / FOUNDATION_M) * FOUNDATION_M;

export interface PositionedMachine extends FloorMachine {
  bank: Bank;
  ordinal: number;
  blueprintId?: string;
  autoRow?: number;
  autoGroupId?: string;
}

function portOnFace(x: number, y: number, width: number, depth: number, face: FloorSide, offset: number) {
  switch (face) {
    case "west": return { x, y: y + offset };
    case "east": return { x: x + width, y: y + offset };
    case "north": return { x: x + offset, y };
    case "south": return { x: x + offset, y: y + depth };
  }
}

function knownPorts(
  bank: Bank, x: number, y: number, width: number, depth: number,
  blueprint: FloorBlueprint | undefined, fluidItems: ReadonlySet<string>,
): FloorPort[] {
  const geometry = standardMachineGeometry(bank.buildingId);
  return (["in", "out"] as const).flatMap((direction) => {
    const flows = direction === "in" ? bank.inputs : bank.outputs;
    if (blueprint) {
      const side = (direction === "in" ? blueprint.inputSide : blueprint.outputSide) ?? (direction === "in" ? "south" : "north");
      const span = side === "north" || side === "south" ? width : depth;
      return flows.map(({ itemId }, index) => ({
        ...portOnFace(x, y, width, depth, side, (index + 1) * span / (flows.length + 1)),
        side, itemId, direction,
      }));
    }
    return (["belt", "pipe"] as const).flatMap((medium) => {
      const items = flows.filter(({ itemId }) => fluidItems.has(itemId) === (medium === "pipe"));
      const ports = geometry?.ports.filter((port) =>
        port.direction === (direction === "in" ? "input" : "output") && port.medium === medium,
      ) ?? [];
      return items.flatMap(({ itemId }, index) => {
        const port = ports[index];
        if (!port?.face || port.offsetM == null) return [];
        // The geometry catalog is north-in. Rotate the standard envelope
        // half a turn so it feeds toward finished products at the top.
        const opposite = { north: "south", south: "north", east: "west", west: "east" } as const;
        const side = opposite[port.face];
        const span = side === "north" || side === "south" ? width : depth;
        return [{ ...portOnFace(x, y, width, depth, side, span / 2 - port.offsetM), side, itemId, direction }];
      });
    });
  });
}

function productionRows(graph: PlanGraph): Bank[] {
  const banks = graph.nodes.filter((node): node is Bank => node.kind === "recipe");
  const consumersLeft = new Map(banks.map(({ nodeKey }) => [nodeKey, 0]));
  const suppliers = new Map<string, string[]>();
  for (const { fromNode, toNode } of graph.edges) {
    const count = consumersLeft.get(fromNode);
    if (count == null || !consumersLeft.has(toNode)) continue;
    const incoming = suppliers.get(toNode);
    if (incoming) incoming.push(fromNode);
    else suppliers.set(toNode, [fromNode]);
    consumersLeft.set(fromNode, count + 1);
  }

  const finished = banks.filter(({ nodeKey }) => consumersLeft.get(nodeKey) === 0).map(({ nodeKey }) => nodeKey);
  const queue = [...finished];
  const depth = new Map(finished.map((key) => [key, 0]));
  // Rank a supplier only after every consumer has been ranked. A direct
  // shortcut to a target cannot pull a supplier above another row it feeds.
  for (let index = 0; index < queue.length; index++) {
    const key = queue[index];
    const nextDepth = (depth.get(key) ?? 0) + 1;
    for (const supplier of suppliers.get(key) ?? []) {
      depth.set(supplier, Math.max(depth.get(supplier) ?? 0, nextDepth));
      const waiting = (consumersLeft.get(supplier) ?? 0) - 1;
      consumersLeft.set(supplier, waiting);
      if (waiting === 0) queue.push(supplier);
    }
  }

  if (queue.length < banks.length) {
    // A feedback loop has no topological rank. Use the first visit from a
    // finished product or target for the remaining banks without recirculating.
    const fallback = [...new Set([...finished, ...banks.filter(({ isTarget }) => isTarget).map(({ nodeKey }) => nodeKey)])];
    const shortest = new Map(fallback.map((key) => [key, 0]));
    for (let index = 0; index < fallback.length; index++) {
      const key = fallback[index];
      for (const supplier of suppliers.get(key) ?? []) {
        if (shortest.has(supplier)) continue;
        shortest.set(supplier, (shortest.get(key) ?? 0) + 1);
        fallback.push(supplier);
      }
    }
    for (const [key, waiting] of consumersLeft) {
      if (waiting > 0) depth.set(key, shortest.get(key) ?? Number.MAX_SAFE_INTEGER);
    }
  }

  const rank = (key: string) => depth.get(key) ?? Number.MAX_SAFE_INTEGER;
  return banks.sort((a, b) => rank(a.nodeKey) - rank(b.nodeKey) || Number(b.isTarget) - Number(a.isTarget));
}

function clearPosition(candidate: Footprint, occupied: readonly Footprint[]): Footprint | undefined {
  let position = candidate;
  while (position.x <= MAX_COORDINATE_M && position.y <= MAX_COORDINATE_M) {
    let nextX = position.x;
    for (const other of occupied) {
      if (footprintsOverlap(position, other)) nextX = Math.max(nextX, Math.ceil(other.x + other.width) + SIDE_CLEARANCE_M);
    }
    if (nextX === position.x) return position;
    position = { ...position, x: nextX };
  }
  return undefined;
}

export function arrangeMachines(
  graph: PlanGraph,
  layout: FactoryFloorLayout,
  blueprints: readonly FloorBlueprint[],
  fluidItems: ReadonlySet<string>,
) {
  const machines: PositionedMachine[] = [];
  const unplaced: { bank: Bank; count: number }[] = [];
  const blueprintById = new Map(blueprints.map((blueprint) => [blueprint.id, blueprint]));
  const floorIndex = new Map(layout.floors.map((floor, index) => [floor.id, index]));
  let nextY = FOUNDATION_M;
  let remaining = MAX_FLOOR_MACHINES;
  const banks = productionRows(graph);
  const bankByKey = new Map(banks.map((bank) => [bank.nodeKey, bank]));
  const groupById = new Map(layout.groups?.map((group) => [group.id, group]));
  const groupByMember = new Map((layout.groups ?? []).flatMap((group) => group.machineIds.map((id) => [id, group] as const)));
  const positionedById = new Map<string, PositionedMachine>();
  const occupied: Footprint[] = [];
  for (const [id, placement] of Object.entries(layout.placements)) {
    const floor = floorIndex.get(placement.floorId);
    if (floor == null) continue;
    const bank = bankByKey.get(id.slice(0, id.lastIndexOf("#")));
    const blueprint = placement.blueprintId ? blueprintById.get(placement.blueprintId) : undefined;
    const size = blueprint && (!bank || bank.buildingId === blueprint.buildingId)
      ? blueprint : (bank && standardMachineGeometry(bank.buildingId)) ?? UNKNOWN_SAVED_ENVELOPE;
    occupied.push({ id, x: placement.x, y: placement.y, floor, width: size.widthM, depth: size.depthM });
  }
  for (const placement of layout.balancers ?? []) {
    const preset = getBalancerPreset(placement.inputCount, placement.outputCount);
    const floor = floorIndex.get(placement.floorId);
    if (preset && floor != null) occupied.push({ ...placement, floor, width: preset.widthM, depth: preset.depthM });
  }
  const roomy = layout.placementDensity === "roomy";
  const aisle = roomy ? 24 : 20;
  for (const bank of banks) {
    const geometry = standardMachineGeometry(bank.buildingId);
    const count = Math.min(bank.machineCount, remaining);
    remaining -= count;
    const variants = Array.from({ length: count }, (_, ordinal) => {
      const id = `${bank.nodeKey}#${ordinal}`;
      const placement = layout.placements[id];
      const blueprint = placement?.blueprintId ? blueprintById.get(placement.blueprintId) : undefined;
      const matching = blueprint?.buildingId === bank.buildingId ? blueprint : undefined;
      return { id, placement, blueprint: matching, size: matching ?? geometry, ordinal };
    });
    if (variants.length === 0) {
      unplaced.push({ bank, count: bank.machineCount });
      continue;
    }
    // A blueprint has an explicit position and reserves its own footprint.
    // The standard envelope still sets the nominal grid for its neighbours.
    const deepest = Math.max(0, ...variants.map(({ size }) => size?.depthM ?? 0));
    // Two opposed manifold trunks need their socket setbacks and enough room
    // between them to make a same-side return. Compact rows spend that space
    // at metre precision instead of rounding the pitch up to a foundation.
    const cellDepth = roomy ? foundationSpan(deepest + aisle) : Math.ceil(deepest + aisle);
    const standardDepth = geometry?.depthM ?? deepest;
    const widest = geometry?.widthM ?? Math.max(0, ...variants.map(({ size }) => size?.widthM ?? 0));
    const pitch = Math.max(roomy ? 16 : 12, Math.ceil((widest + SIDE_CLEARANCE_M) / 4) * 4);
    let missing = bank.machineCount - count;
    let preceding: PositionedMachine | undefined;
    for (const { id, placement, blueprint, size, ordinal } of variants) {
      if (!size) { missing++; continue; }
      const column = ordinal % MACHINES_PER_ROW;
      const rowNumber = Math.floor(ordinal / MACHINES_PER_ROW);
      const rowLength = Math.min(MACHINES_PER_ROW, count - rowNumber * MACHINES_PER_ROW);
      const rowWidth = (rowLength - 1) * pitch + widest;
      // Centre an automatically packed row in its foundation footprint. The
      // real machine dimensions remain fractional; only placement is rounded.
      const nominal = {
        id, x: FOUNDATION_M + column * pitch + Math.round((foundationSpan(rowWidth) - rowWidth + widest - size.widthM) / 2),
        y: nextY + rowNumber * cellDepth + Math.round((foundationSpan(standardDepth) - size.depthM) / 2),
        floor: 0, width: size.widthM, depth: size.depthM,
      };
      const manualFloor = placement && floorIndex.get(placement.floorId);
      let position = placement && manualFloor != null
        ? { ...nominal, x: placement.x, y: placement.y, floor: manualFloor } : undefined;
      let autoGroupId: string | undefined;
      if (!position && !groupByMember.has(id) && column > 0 && preceding?.ordinal === ordinal - 1) {
        const previousGroup = preceding.autoGroupId ? groupById.get(preceding.autoGroupId) : groupByMember.get(preceding.id);
        // Grow a row only after its last assigned machine. A separate manual
        // row or a future saved slot keeps its own place in the layout.
        const rowVariants = variants.slice(rowNumber * MACHINES_PER_ROW, (rowNumber + 1) * MACHINES_PER_ROW);
        if (previousGroup && rowVariants.every((variant) => {
          const savedGroup = groupByMember.get(variant.id);
          if (variant.ordinal >= ordinal) return !savedGroup && !variant.placement;
          return (savedGroup?.id ?? positionedById.get(variant.id)?.autoGroupId) === previousGroup.id;
        })) {
          const groupMachines = machines.filter((machine) =>
            machine.autoGroupId === previousGroup.id || groupByMember.get(machine.id)?.id === previousGroup.id);
          const right = Math.max(...groupMachines.map(({ x, width }) => x + width));
          const candidate = { ...nominal, x: Math.ceil(right) + previousGroup.spacing, y: preceding.y, floor: preceding.floor };
          if (candidate.x <= MAX_COORDINATE_M && !occupied.some((other) => footprintsOverlap(candidate, other))) {
            position = candidate;
            autoGroupId = previousGroup.id;
          }
        }
      }
      const auto = position ?? clearPosition(nominal, occupied);
      if (!auto) { missing++; continue; }
      const { x, y, width, depth } = auto;
      preceding = {
        ...auto, bank, ordinal, nodeKey: bank.nodeKey, blueprintId: blueprint?.id,
        autoGroupId, autoRow: !position && x === nominal.x ? rowNumber : undefined,
        ports: knownPorts(bank, x, y, width, depth, blueprint, fluidItems),
      };
      machines.push(preceding);
      positionedById.set(id, preceding);
      if (manualFloor == null) occupied.push(auto);
    }
    if (missing > 0) unplaced.push({ bank, count: missing });
    if (missing < bank.machineCount) nextY += Math.ceil(count / MACHINES_PER_ROW) * cellDepth;
  }
  return { machines, unplaced };
}

export function overlapsFloorMachine(candidate: FloorMachine, machines: readonly FloorMachine[]): boolean {
  return machines.some((other) => footprintsOverlap(candidate, other));
}

function footprintsOverlap(candidate: Footprint, other: Footprint): boolean {
  return other.id !== candidate.id && other.floor === candidate.floor &&
    candidate.x < other.x + other.width && candidate.x + candidate.width > other.x &&
    candidate.y < other.y + other.depth && candidate.y + candidate.depth > other.y;
}
