import type { BeltTier, PipeTier } from "@/features/library/types";
import type { PlanGraph, PlanNode, RecipeFlow } from "@/features/planner/types";
import { FOUNDATION_M } from "./placement";

export type FloorSide = "north" | "east" | "south" | "west";
export interface FloorPoint {
  x: number;
  y: number;
  floor: number;
  elevationM?: number;
}

export interface FloorPort {
  itemId: string;
  direction: "in" | "out";
  x: number;
  y: number;
  side: FloorSide;
}

export interface FloorMachine extends FloorPoint {
  id: string;
  nodeKey: string;
  width: number;
  depth: number;
  ports: readonly FloorPort[];
}

export interface FloorLift {
  id: string;
  x: number;
  y: number;
  fromFloor: number;
  toFloor: number;
}

export interface FloorSegment {
  id: string;
  /** A capacity-checked line. Its straight runs, bends, and branches share this ID. */
  laneId: string;
  role?: "trunk" | "branch";
  itemId: string;
  itemName: string;
  mark: number;
  kind: "belt" | "pipe" | "lift";
  ipm: number;
  from: FloorPoint;
  to: FloorPoint;
  /** An intermediate pole/support is required where the original straight run exceeded one span. */
  toSupport?: true;
}

export interface FloorDevice {
  id: string;
  itemId: string;
  kind: "splitter" | "merger" | "junction" | "entry" | "exit" | "riser";
  /** A merger feeding an already-used trunk after a downstream branch creates headroom. */
  role?: "top-up";
  direction?: FloorSide;
  baseElevationM?: number;
  point: FloorPoint;
}

export interface FloorRoutingIssue {
  itemId: string;
  itemName: string;
  message: string;
}

export type FloorRoutingStrategy = "manifold" | "balanced";

type ManifoldSide = "west" | "east";

export interface FloorRoutingGroup {
  machineIds: readonly string[];
  inletSide?: ManifoldSide;
  outletSide?: ManifoldSide;
}

export interface FloorRoutingInput {
  strategy?: FloorRoutingStrategy;
  graph: PlanGraph;
  machines: readonly FloorMachine[];
  currentTier: number;
  beltTiers: readonly BeltTier[];
  pipeTiers: readonly PipeTier[];
  fluidItemIds: ReadonlySet<string>;
  floorGroups?: readonly FloorRoutingGroup[];
  lifts?: readonly FloorLift[];
  busWaypoints?: Readonly<Record<string, readonly FloorPoint[]>>;
  floorHeightM?: number;
}

export interface FloorRoutingResult {
  segments: FloorSegment[];
  devices: FloorDevice[];
  issues: FloorRoutingIssue[];
}

interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}
interface Obstacle extends Rect {
  id: string;
  floor: number;
  elevationM?: number;
  throughElevationM?: number;
}
interface Carrier {
  mark: number;
  capacity: number;
}
interface PortSite {
  point: FloorPoint;
  side: FloorSide;
  owner: string;
}
interface FlowPort {
  rate: number;
  site: PortSite | null;
  preferredFloor: number;
  bankKey?: string;
  bankOrdinal?: number;
}
interface ItemNetwork {
  itemId: string;
  itemName: string;
  from: FlowPort[];
  to: FlowPort[];
}
interface ItemComponent {
  itemId: string;
  itemName: string;
  nodeKeys: Set<string>;
}

class FloorClearanceError extends Error {}

interface FlowConnection {
  from: PortSite;
  to: PortSite;
  rate: number;
  backbone?: boolean;
  approach?: readonly FloorPoint[];
  shortSocketLeads?: boolean;
  role?: FloorSegment["role"];
  mayRaise?: boolean;
  transferSide?: ManifoldSide;
  outerTransferRail?: boolean;
  receivingRailX?: number;
  allowOppositeAisle?: boolean;
}

const RATE_EPS = 0.001;
const GEOMETRY_EPS = 0.00001;
const GRID = 4;
const DEVICE_HALF_WIDTH = 2;
export const TERMINAL_HALF_WIDTH = 0.5;
export const FLOOR_LIFT_HALF_WIDTH_M = 2;
const MANIFOLD_SETBACK = DEVICE_HALF_WIDTH + GRID;
const LANE_CLEARANCE = 1;
const MAX_PORTS_PER_LANE = 64;
const MAX_SPLITTER_LEAVES = 18;
const MAX_ROUTE_SEARCH_STEPS = 2500;
const directions: Record<FloorSide, readonly [number, number]> = {
  north: [0, -1], east: [1, 0], south: [0, 1], west: [-1, 0],
};
const opposite: Record<FloorSide, FloorSide> = {
  north: "south", south: "north", east: "west", west: "east",
};

const sumRates = (ports: readonly FlowPort[]) => ports.reduce((total, port) => total + port.rate, 0);
const isRecipe = (node: PlanNode | undefined): node is Extract<PlanNode, { kind: "recipe" }> =>
  node?.kind === "recipe";

function samePoint(a: FloorPoint, b: FloorPoint): boolean {
  return a.floor === b.floor && Math.abs(a.x - b.x) < GEOMETRY_EPS && Math.abs(a.y - b.y) < GEOMETRY_EPS;
}

function pointOnSide(point: FloorPoint, side: FloorSide, distance: number): FloorPoint {
  const [x, y] = directions[side];
  return { ...point, x: point.x + x * distance, y: point.y + y * distance };
}

function rectAround(point: FloorPoint, margin: number): Rect {
  return { left: point.x - margin, right: point.x + margin, top: point.y - margin, bottom: point.y + margin };
}

function segmentBox(from: FloorPoint, to: FloorPoint, margin = 0): Rect {
  return {
    left: Math.min(from.x, to.x) - margin,
    right: Math.max(from.x, to.x) + margin,
    top: Math.min(from.y, to.y) - margin,
    bottom: Math.max(from.y, to.y) + margin,
  };
}

function overlaps(a: Rect, b: Rect): boolean {
  return a.left < b.right - GEOMETRY_EPS && a.right > b.left + GEOMETRY_EPS &&
    a.top < b.bottom - GEOMETRY_EPS && a.bottom > b.top + GEOMETRY_EPS;
}

function machineBox(machine: FloorMachine): Obstacle {
  return {
    id: machine.id, floor: machine.floor, left: machine.x, top: machine.y,
    right: machine.x + machine.width, bottom: machine.y + machine.depth,
  };
}

function validSite(machine: FloorMachine, port: FloorPort): boolean {
  const box = machineBox(machine);
  if (!Number.isFinite(port.x) || !Number.isFinite(port.y)) return false;
  switch (port.side) {
    case "north":
      return Math.abs(port.y - box.top) < GEOMETRY_EPS && port.x >= box.left && port.x <= box.right;
    case "south":
      return Math.abs(port.y - box.bottom) < GEOMETRY_EPS && port.x >= box.left && port.x <= box.right;
    case "west":
      return Math.abs(port.x - box.left) < GEOMETRY_EPS && port.y >= box.top && port.y <= box.bottom;
    case "east":
      return Math.abs(port.x - box.right) < GEOMETRY_EPS && port.y >= box.top && port.y <= box.bottom;
  }
}

function flowRate(flows: readonly RecipeFlow[], itemId: string): number {
  return flows.reduce((rate, flow) => rate + (flow.itemId === itemId ? flow.perMinute : 0), 0);
}

/** A transport network joins only graph nodes already connected for this
 * item. Separate lines for the same part never silently trade sources. */
function itemNetworks(graph: PlanGraph): ItemComponent[] {
  const groups = new Map<string, { name: string; neighbors: Map<string, Set<string>> }>();
  function addItem(id: string, name: string, key: string): Set<string> {
    let group = groups.get(id);
    if (!group) {
      group = { name, neighbors: new Map() };
      groups.set(id, group);
    }
    let connected = group.neighbors.get(key);
    if (!connected) {
      connected = new Set();
      group.neighbors.set(key, connected);
    }
    return connected;
  }
  for (const edge of graph.edges) {
    if (edge.ipm <= RATE_EPS) continue;
    addItem(edge.itemId, edge.itemName, edge.fromNode).add(edge.toNode);
    addItem(edge.itemId, edge.itemName, edge.toNode).add(edge.fromNode);
  }
  for (const node of graph.nodes) {
    if (!isRecipe(node)) continue;
    for (const flow of [...node.inputs, ...node.outputs]) {
      if (flow.perMinute > RATE_EPS) addItem(flow.itemId, flow.itemName, node.nodeKey);
    }
  }
  return Array.from(groups).flatMap(([itemId, { name, neighbors }]) => {
    const visited = new Set<string>();
    const components: ItemComponent[] = [];
    for (const key of neighbors.keys()) {
      if (visited.has(key)) continue;
      const nodeKeys = new Set<string>();
      const queue = [key];
      visited.add(key);
      for (const member of queue) {
        nodeKeys.add(member);
        for (const neighbor of neighbors.get(member) ?? []) {
          if (visited.has(neighbor)) continue;
          visited.add(neighbor);
          queue.push(neighbor);
        }
      }
      components.push({ itemId, itemName: name, nodeKeys });
    }
    return components;
  });
}

function makeNetwork(
  itemId: string,
  nodeKeys: Set<string>,
  nodes: Map<string, PlanNode>,
  machines: Map<string, FloorMachine[]>,
): Pick<ItemNetwork, "from" | "to"> {
  const from: FlowPort[] = [];
  const to: FlowPort[] = [];
  const allMachines = Array.from(nodeKeys).flatMap((key) => machines.get(key) ?? []);
  const firstFloor = allMachines.length ? Math.min(...allMachines.map((machine) => machine.floor)) : 0;
  for (const key of nodeKeys) {
    const node = nodes.get(key);
    if (isRecipe(node)) {
      const bank = machines.get(key) ?? [];
      if (bank.length !== node.machineCount) {
        throw Error(`Place all ${node.machineCount} ${node.buildingName} machines in the ${node.recipeName} bank.`);
      }
      for (const [direction, flows, endpoints] of [
        ["in", node.inputs, to],
        ["out", node.outputs, from],
      ] as const) {
        const bankRate = flowRate(flows, itemId);
        if (bankRate <= RATE_EPS) continue;
        for (const [bankOrdinal, machine] of bank.entries()) {
          const matching = machine.ports.filter((p) => p.itemId === itemId && p.direction === direction);
          if (matching.length !== 1 || !validSite(machine, matching[0])) {
            throw Error(`Define an unambiguous ${direction === "in" ? "input" : "output"} port for ${node.recipeName} on the selected machine or blueprint.`);
          }
          const port = matching[0];
          endpoints.push({
            rate: bankRate / node.machineCount,
            bankKey: key,
            bankOrdinal,
            site: { point: { x: port.x, y: port.y, floor: machine.floor }, side: port.side, owner: machine.id },
            preferredFloor: machine.floor,
          });
        }
      }
    } else if (node?.kind === "raw" || node?.kind === "import") {
      from.push({ rate: node.ipm, site: null, preferredFloor: firstFloor });
    } else if (node?.kind === "byproduct") {
      to.push({ rate: node.surplusIpm, site: null, preferredFloor: firstFloor });
    }
  }
  const surplus = sumRates(from) - sumRates(to);
  if (surplus < -RATE_EPS) {
    throw Error(`The planned sources are ${(-surplus).toFixed(3)} per minute short. Increase supply before routing this item.`);
  }
  if (surplus > RATE_EPS) {
    const source = from.find((port) => port.site);
    to.push({ rate: surplus, site: null, preferredFloor: source?.preferredFloor ?? firstFloor });
  }
  return { from, to };
}

function floorCarriers(input: FloorRoutingInput, fluid: boolean): Carrier[] {
  return (fluid
    ? input.pipeTiers.filter((tier) => tier.unlockTier <= input.currentTier)
      .map((tier) => ({ mark: tier.mark, capacity: tier.cubicMetersPerMinute }))
    : input.beltTiers.filter((tier) => tier.unlockTier <= input.currentTier)
      .map((tier) => ({ mark: tier.mark, capacity: tier.itemsPerMinute })))
    .sort((a, b) => a.capacity - b.capacity);
}

type Lane = { from: FlowPort[]; to: FlowPort[] };

function comparePorts(a: FlowPort, b: FlowPort): number {
  return a.preferredFloor - b.preferredFloor ||
    (a.site?.point.y ?? 0) - (b.site?.point.y ?? 0) ||
    (a.site?.point.x ?? 0) - (b.site?.point.x ?? 0);
}

function boundaryLanes(
  from: readonly FlowPort[],
  to: readonly FlowPort[],
  capacity: number,
  independent: boolean,
  groupSize = 3,
  groupsByMachine?: ReadonlyMap<string, FloorRoutingGroup>,
  preferOutlet = false,
): Lane[] | null {
  const isEntry = from.length === 1 && !from[0].site && to.every((port) => port.site);
  const isExit = to.length === 1 && !to[0].site && from.every((port) => port.site);
  if (!isEntry && !isExit) return null;

  const ports = [...(isEntry ? to : from)].sort(comparePorts);
  const groupOf = (port: FlowPort) => port.site && groupsByMachine?.get(port.site.owner);
  const bankPorts = new Map<string, Map<number, FlowPort>>();
  for (const port of ports) {
    if (port.bankKey === undefined || port.bankOrdinal === undefined) continue;
    const bank = bankPorts.get(port.bankKey) ?? new Map<number, FlowPort>();
    bank.set(port.bankOrdinal, port);
    bankPorts.set(port.bankKey, bank);
  }
  const bridgesDetachedMachine = (a: FlowPort, b: FlowPort) => {
    if (!groupsByMachine?.size || !a.bankKey || a.bankKey !== b.bankKey ||
      a.bankOrdinal === undefined || b.bankOrdinal === undefined) return false;
    const bank = bankPorts.get(a.bankKey);
    for (let ordinal = Math.min(a.bankOrdinal, b.bankOrdinal) + 1; ordinal < Math.max(a.bankOrdinal, b.bankOrdinal); ordinal++) {
      const port = bank?.get(ordinal);
      if (port && groupOf(port) !== groupOf(a)) return true;
    }
    return false;
  };
  // A machine detached from its row starts a fresh manifold even if its
  // ports are still aligned with the original bank.
  const rank = new Map<FloorRoutingGroup, number>();
  ports.forEach((port, index) => {
    const group = groupOf(port);
    if (group && !rank.has(group)) rank.set(group, index);
  });
  const sorted = ports
    .map((port, index) => {
      const group = groupOf(port);
      return { port, order: group ? rank.get(group) ?? index : index };
    })
    .sort((a, b) => a.port.preferredFloor - b.port.preferredFloor || a.order - b.order ||
      (preferOutlet && groupOf(a.port)?.outletSide === "east" ? comparePorts(b.port, a.port) : 0));
  const groups: FlowPort[][] = [];
  for (const { port } of sorted) {
    const last = groups.at(-1);
    if (!independent && last && last[0].preferredFloor === port.preferredFloor &&
      groupOf(last[0]) === groupOf(port) && !bridgesDetachedMachine(last[last.length - 1], port) &&
      last[0].site?.side === port.site?.side && last.length < groupSize &&
      sumRates(last) + port.rate <= capacity + RATE_EPS) {
      last.push(port);
    } else {
      groups.push([port]);
    }
  }
  return groups.map((group) => {
    const boundary = { site: null, rate: sumRates(group), preferredFloor: group[0].preferredFloor };
    return isEntry ? { from: [boundary], to: group } : { from: group, to: [boundary] };
  });
}

/** Partition a line without pretending a machine's one port can be attached
 * to two parallel carriers. Edge terminals can stand for multiple ports
 * at the boundary, but recipe machine ports stay intact. */
function partitionLanes(
  from: readonly FlowPort[],
  to: readonly FlowPort[],
  capacity: number,
  independentBoundaries: boolean,
  preferTrunk: boolean,
  stablePairs = false,
): Lane[] {
  const boundary = boundaryLanes(from, to, capacity, independentBoundaries);
  if (boundary) return boundary;
  if (preferTrunk && sumRates(from) <= capacity + RATE_EPS) return [{ from: [...from], to: [...to] }];
  const sortedFrom = [...from].sort(comparePorts);
  const sortedTo = [...to].sort(comparePorts);
  const pairedFrom = stablePairs ? from : sortedFrom;
  const pairedTo = stablePairs ? to : sortedTo;
  if (pairedFrom.length === pairedTo.length && pairedFrom.every((port, i) =>
    port.site && pairedTo[i].site && (!stablePairs || port.preferredFloor === pairedTo[i].preferredFloor) &&
    Math.abs(port.rate - pairedTo[i].rate) <= RATE_EPS)) {
    return pairedFrom.map((port, i) => ({ from: [port], to: [pairedTo[i]] }));
  }
  const sources = sortedFrom.map((port) => ({ ...port }));
  const destinations = sortedTo.map((port) => ({ ...port }));
  const lanes: Array<{ from: FlowPort[]; to: FlowPort[] }> = [];
  let i = 0;
  let j = 0;
  while (i < sources.length && j < destinations.length) {
    let supply = 0;
    let demand = 0;
    const sourceLane: FlowPort[] = [];
    const destinationLane: FlowPort[] = [];
    while (true) {
      if (supply > RATE_EPS && Math.abs(supply - demand) <= RATE_EPS) break;
      const sourceSide = supply <= demand;
      const port = sourceSide ? sources[i] : destinations[j];
      const ownTotal = sourceSide ? supply : demand;
      const otherTotal = sourceSide ? demand : supply;
      if (!port) throw Error("The available carrier tiers cannot balance these ports on separate lanes.");
      const difference = otherTotal - ownTotal;
      const rate = !port.site && difference > RATE_EPS ? Math.min(port.rate, difference) : port.rate;
      if (ownTotal + rate > capacity + RATE_EPS) {
        throw Error("This line needs independent parallel carriers, but a supported grouping of whole machine ports did not fit.");
      }
      if (sourceSide) {
        sourceLane.push({ ...port, rate });
        supply += rate;
      } else {
        destinationLane.push({ ...port, rate });
        demand += rate;
      }
      port.rate -= rate;
      if (port.rate <= RATE_EPS) {
        if (sourceSide) i++;
        else j++;
      }
    }
    lanes.push({ from: sourceLane, to: destinationLane });
  }
  if (i < sources.length || j < destinations.length) {
    throw Error("A remaining machine port could not be allocated to a carrier.");
  }
  return lanes;
}

/** Combine whole-port groups without splitting a machine socket between
 * carriers, crossing a group boundary, or exceeding the routing budget. */
function manifoldLanes(
  from: readonly FlowPort[],
  to: readonly FlowPort[],
  capacity: number,
  groups: ReadonlyMap<string, FloorRoutingGroup>,
): Lane[] {
  const boundary = boundaryLanes(from, to, capacity, false, 4, groups);
  if (boundary) return boundary;

  // Equal-sized recipe banks can retain their existing ordinal pairing
  // when a detached machine moves to a different Y position.
  const stablePairs = groups.size > 0 && from.every(({ bankKey }) => bankKey && bankKey === from[0].bankKey) &&
    to.every(({ bankKey }) => bankKey && bankKey === to[0].bankKey);
  const parts = partitionLanes(from, to, capacity, false, false, stablePairs);
  const lanes: Lane[] = [];
  const sharesGroup = (a: readonly FlowPort[], b: readonly FlowPort[]) => {
    const first = a[0].site;
    const group = first && groups.get(first.owner);
    return [...a, ...b].every(({ site }) => (site && groups.get(site.owner)) === group);
  };
  for (const part of parts) {
    const last = lanes.at(-1);
    if (last && last.from.length + last.to.length + part.from.length + part.to.length <= MAX_PORTS_PER_LANE &&
      sharesGroup(last.from, part.from) && sharesGroup(last.to, part.to) &&
      sumRates(last.from) + sumRates(part.from) <= capacity + RATE_EPS &&
      last.from[0].preferredFloor === part.from[0].preferredFloor &&
      last.to[0].preferredFloor === part.to[0].preferredFloor) {
      last.from.push(...part.from);
      last.to.push(...part.to);
    } else {
      lanes.push(part);
    }
  }
  return lanes;
}

interface ManifoldBoundary {
  point: FloorPoint;
  approachY: number;
}

const BELTS_PER_FOUNDATION = 3;
const TRACK_SPACING = 3;

function trackOffset(index: number, count: number) {
  const strip = Math.floor(index / BELTS_PER_FOUNDATION);
  const tracks = Math.min(BELTS_PER_FOUNDATION, count - strip * BELTS_PER_FOUNDATION);
  return strip * FOUNDATION_M + FOUNDATION_M / 2 + TRACK_SPACING * (index % BELTS_PER_FOUNDATION - (tracks - 1) / 2);
}

function manifoldBoundaries(
  lanes: readonly Lane[],
  groups: ReadonlyMap<string, FloorRoutingGroup>,
  incoming: boolean,
) {
  const banks = new Map<string, Array<{ lane: Lane; ports: PortSite[] }>>();
  for (const lane of lanes) {
    const boundary = incoming ? lane.from : lane.to;
    if (boundary.length !== 1 || boundary[0].site) continue;
    const ports = (incoming ? lane.to : lane.from).flatMap(({ site }) => site ? [site] : []);
    const first = ports[0];
    const outward = incoming ? "south" : "north";
    if (!first || ports.some((port) => port.side !== outward || port.point.floor !== first.point.floor)) continue;
    const group = groups.get(first.owner);
    const side = (incoming ? group?.inletSide : group?.outletSide) ?? "west";
    const key = `${first.point.floor}:${side}`;
    const bank = banks.get(key) ?? [];
    bank.push({ lane, ports });
    banks.set(key, bank);
  }
  const positions = new Map<Lane, ManifoldBoundary>();
  for (const [key, bank] of banks) {
    const sign = key.endsWith(":west") ? 1 : -1;
    const edge = ({ ports }: typeof bank[number]) => Math.min(...ports.map(({ point }) => point.x * sign));
    const ordered = [...bank].sort((a, b) => edge(a) - edge(b));
    // Three belts fit side by side in one foundation. Grow by neighboring
    // foundation columns, and stagger turn depths so the belts can peel off.
    const columns = Math.ceil(bank.length / BELTS_PER_FOUNDATION);
    const start = Math.floor((edge(ordered[0]) - MANIFOLD_SETBACK) / FOUNDATION_M) * FOUNDATION_M - columns * FOUNDATION_M;
    const outward = incoming ? 1 : -1;
    const edgeOutward = Math.max(...bank.flatMap(({ ports }) => ports.map(({ point }) => point.y * outward)));
    const approach = Math.ceil((edgeOutward + MANIFOLD_SETBACK + GRID) / FOUNDATION_M) * FOUNDATION_M;
    const boundaryY = Math.ceil((approach + trackOffset(bank.length - 1, bank.length) + GRID + TERMINAL_HALF_WIDTH) / GRID) * GRID;
    ordered.forEach(({ lane, ports }, index) => {
      const offset = trackOffset(index, bank.length);
      positions.set(lane, {
        point: {
          floor: ports[0].point.floor,
          x: (start + offset) * sign,
          y: boundaryY * outward,
        },
        approachY: (approach + offset) * outward,
      });
    });
  }
  return positions;
}

interface RoutingGeometry {
  blockers: Obstacle[];
  devices: FloorDevice[];
  segments: FloorSegment[];
  usedLifts: Set<string>;
  remainingSearch: number;
  elevationM?: number;
  raisedSetbacks?: { collector: number; distributor: number };
  bankFootprints: readonly Obstacle[];
}

function projectedBeltOverlap(a: FloorPoint, b: FloorPoint, segments: readonly FloorSegment[]) {
  const vertical = Math.abs(a.x - b.x) < GEOMETRY_EPS;
  const axis = vertical ? "x" : "y";
  const distance = vertical ? "y" : "x";
  const low = Math.min(a[distance], b[distance]);
  const high = Math.max(a[distance], b[distance]);
  return segments.some(({ from, to }) => {
    if (Math.abs(to[axis] - from[axis]) >= GEOMETRY_EPS) return false;
    const separation = Math.abs(from[axis] - a[axis]);
    if (separation >= TRACK_SPACING / 2) return false;
    const overlap = Math.min(high, Math.max(from[distance], to[distance])) - Math.max(low, Math.min(from[distance], to[distance]));
    // A short pair of lift or machine leads may pass close together. Long
    // parallel runs need enough separation to read as two belts from above.
    return separation < GEOMETRY_EPS ? overlap > GEOMETRY_EPS : overlap >= GRID - GEOMETRY_EPS;
  });
}

interface StripTrack {
  coordinate: number;
  start: number;
  end: number;
}

function stripTracks(segments: readonly FloorSegment[]) {
  const tracks = new Map<string, StripTrack[]>();
  for (const { from, to } of segments) {
    const axis = Math.abs(from.x - to.x) < GEOMETRY_EPS ? "x" : "y";
    const along = axis === "x" ? "y" : "x";
    const start = Math.min(from[along], to[along]);
    const end = Math.max(from[along], to[along]);
    if (end - start < FOUNDATION_M - GEOMETRY_EPS) continue;
    const coordinate = from[axis];
    const key = `${axis}:${Math.floor(coordinate / FOUNDATION_M)}`;
    const runs = tracks.get(key) ?? [];
    runs.push({ coordinate, start, end });
    tracks.set(key, runs);
  }
  return tracks;
}

function fillsStrip(a: FloorPoint, b: FloorPoint, strips: ReadonlyMap<string, readonly StripTrack[]>) {
  const axis = Math.abs(a.x - b.x) < GEOMETRY_EPS ? "x" : "y";
  const along = axis === "x" ? "y" : "x";
  const start = Math.min(a[along], b[along]);
  const end = Math.max(a[along], b[along]);
  if (end - start < FOUNDATION_M - GEOMETRY_EPS) return false;
  const runs = strips.get(`${axis}:${Math.floor(a[axis] / FOUNDATION_M)}`);
  if (!runs || runs.length < BELTS_PER_FOUNDATION) return false;
  const parallel = runs.filter((run) => run.start < end - GEOMETRY_EPS && run.end > start + GEOMETRY_EPS);
  if (parallel.length < BELTS_PER_FOUNDATION) return false;
  return parallel.some((run) => {
    const at = Math.max(start, run.start);
    const occupied = new Set(parallel.filter(({ start, end }) => start <= at + GEOMETRY_EPS && end > at + GEOMETRY_EPS)
      .map(({ coordinate }) => coordinate));
    return occupied.size >= BELTS_PER_FOUNDATION;
  });
}

function otherLevelBelts(geometry: RoutingGeometry, floor: number, elevationM: number) {
  return geometry.segments.filter(({ kind, from }) => kind === "belt" && from.floor === floor && (from.elevationM ?? 0) !== elevationM);
}

function blocksElevation(obstacle: Obstacle, elevationM: number) {
  if (obstacle.throughElevationM !== undefined) {
    return elevationM >= (obstacle.elevationM ?? 0) && elevationM <= obstacle.throughElevationM;
  }
  return obstacle.elevationM === undefined || obstacle.elevationM === elevationM;
}

function routingBlockers(geometry: RoutingGeometry) {
  return geometry.blockers.filter((obstacle) => blocksElevation(obstacle, geometry.elevationM ?? 0));
}

function bankFootprints(machines: readonly FloorMachine[], groups: readonly FloorRoutingGroup[]): Obstacle[] {
  const byMachine = new Map(groups.flatMap(({ machineIds }, i) => machineIds.map((id) => [id, i] as const)));
  const banks = new Map<string, FloorMachine[]>();
  for (const machine of machines) {
    if (!machine.nodeKey) continue;
    const key = JSON.stringify([machine.floor, machine.nodeKey, machine.y, byMachine.get(machine.id)]);
    const row = banks.get(key) ?? [];
    row.push(machine);
    banks.set(key, row);
  }
  return [...banks].flatMap(([key, row]) => {
    row.sort((a, b) => a.x - b.x);
    const footprints: Obstacle[] = [];
    for (const machine of row) {
      const footprint = machineBox(machine);
      const strip = footprints.at(-1);
      if (!strip || footprint.left - strip.right > 24) {
        footprints.push({ ...footprint, id: `bank:${key}:${footprints.length}` });
      } else {
        strip.right = Math.max(strip.right, footprint.right);
        strip.bottom = Math.max(strip.bottom, footprint.bottom);
      }
    }
    return footprints;
  });
}

function transferAisleBlockers(geometry: RoutingGeometry, from: FloorPoint, to: FloorPoint, side?: ManifoldSide) {
  const north = Math.min(from.y, to.y);
  const south = Math.max(from.y, to.y);
  const sameFloor = geometry.bankFootprints.filter(({ floor }) => floor === from.floor);
  return sameFloor.filter(({ top, bottom }) => top > north && bottom < south).map((footprint) => {
    if (side === "west") return { ...footprint, right: Math.max(from.x, to.x, ...sameFloor.map(({ right }) => right)) + 64 };
    if (side === "east") return { ...footprint, left: Math.min(from.x, to.x, ...sameFloor.map(({ left }) => left)) - 64 };
    return footprint;
  });
}

function outsideFoundationEdge(footprints: readonly Obstacle[], side: ManifoldSide) {
  const edge = side === "west" ? Math.min(...footprints.map(({ left }) => left)) : Math.max(...footprints.map(({ right }) => right));
  const snap = side === "west" ? Math.floor : Math.ceil;
  return snap(edge / FOUNDATION_M) * FOUNDATION_M;
}

function sideFeederCourses(from: PortSite, to: PortSite, side: ManifoldSide, footprints: readonly Obstacle[]) {
  if (!footprints.length || (from.side !== "west" && from.side !== "east") || (to.side !== "north" && to.side !== "south")) return [];
  const sign = side === "west" ? -1 : 1;
  const edge = outsideFoundationEdge(footprints, side);
  const travel = Math.sign(to.point.y - from.point.y);
  const receivingLead = pointOnSide(to.point, to.side, GRID / 2);
  // Peel off the collector in its nearest service aisle. Follow the
  // neighbouring outside rail before turning into the top-up's side socket.
  return [0.5, 1.5].flatMap((strip) => [4, 8].map((step) => {
    const collectorTurn = pointOnSide(from.point, from.side, GRID + (step - GRID) / 2);
    const courseY = collectorTurn.y + travel * step;
    const railX = edge + sign * strip * FOUNDATION_M;
    return [
      collectorTurn, { ...collectorTurn, y: courseY }, { ...collectorTurn, x: railX, y: courseY },
      { ...receivingLead, x: railX },
    ];
  }));
}

function outerTransferCourses(from: PortSite, to: PortSite, side: ManifoldSide, footprints: readonly Obstacle[]) {
  if (from.side !== side || to.side !== side || !footprints.length) return [];
  const boundary = outsideFoundationEdge(footprints, side);
  const direction = side === "west" ? -1 : 1;
  // Use the outer service strip first so a later top-up feeder can reach
  // the side socket through the parallel inner strip without crossing it.
  return [1.5, 1.25, 1.75].map((offset) => {
    const x = boundary + direction * offset * FOUNDATION_M;
    return [{ ...from.point, x }, { ...to.point, x }];
  });
}

function routeFloorBetween(input: {
  from: PortSite;
  to: PortSite;
  floor: number;
  waypoints: readonly FloorPoint[];
  blockers: readonly Obstacle[];
  geometry: RoutingGeometry;
  fluid: boolean;
  shortSocketLeads?: boolean;
}): FloorPoint[] | null {
  const { from, to, floor, waypoints, blockers, geometry, fluid, shortSocketLeads } = input;
  const belts = fluid ? [] : geometry.segments.filter(({ kind, from }) => kind === "belt" && from.floor === floor);
  const projected = belts.filter(({ from }) => (from.elevationM ?? 0) !== (geometry.elevationM ?? 0));
  const strips = stripTracks(belts);
  const fitsProjection = (a: FloorPoint, b: FloorPoint) => !projectedBeltOverlap(a, b, projected) && !fillsStrip(a, b, strips);
  const projectedPathFits = (path: readonly FloorPoint[]) => path.every((point, index) => index === 0 || fitsProjection(path[index - 1], point));
  const socketDistance = shortSocketLeads ? GRID / 2 : GRID;
  const sockets = shortSocketLeads ? { from: from.owner, to: to.owner } : undefined;
  const leadOut = pointOnSide(from.point, from.side, socketDistance);
  const leadIn = pointOnSide(to.point, to.side, socketDistance);
  const clear = (a: FloorPoint, b: FloorPoint, skip?: string): boolean => {
    if (a.floor !== b.floor || Math.abs(a.x - b.x) > GEOMETRY_EPS && Math.abs(a.y - b.y) > GEOMETRY_EPS) return false;
    if (samePoint(a, b)) return true;
    if (!fitsProjection(a, b)) return false;
    const box = segmentBox(a, b, LANE_CLEARANCE);
    return blockers.every((blocker) => blocker.floor !== floor || blocker.id === skip || !overlaps(box, blocker));
  };
  // A short axial feeder between two facing ports needs no bend
  // clearance. It must still leave and enter on the actual socket faces.
  const [dx, dy] = directions[from.side];
  const straightDistance = dx * (to.point.x - from.point.x) + dy * (to.point.y - from.point.y);
  // The game allows a straight conveyor between sockets as short as
  // about 0.5 m. The 4 m search lattice is bend clearance, not belt length.
  const minimumStraight = fluid ? GRID : 0.5;
  if (!waypoints.length && to.side === opposite[from.side] && straightDistance >= minimumStraight - GEOMETRY_EPS &&
    samePoint(pointOnSide(from.point, from.side, straightDistance), to.point) &&
    fitsProjection(from.point, to.point) &&
    blockers.every((blocker) => blocker.id === from.owner || blocker.id === to.owner ||
      !overlaps(segmentBox(from.point, to.point, LANE_CLEARANCE), blocker))) {
    return [from.point, to.point];
  }
  if (!clear(from.point, leadOut, from.owner) || !clear(leadIn, to.point, to.owner)) return null;

  const points = [leadOut, ...waypoints, leadIn];
  const path: FloorPoint[] = [from.point];
  for (let i = 0; i < points.length - 1; i++) {
    const leg = orthogonalPath(points[i], points[i + 1], clear, geometry, !waypoints.length, (candidate) => {
      const course = waypoints.length ? candidate : simplifyPath([from.point, ...candidate, to.point]);
      return projectedPathFits(course) && pathHasClearBends(course, blockers, waypoints.length ? undefined : sockets);
    });
    if (!leg) return null;
    path.push(...leg.slice(0, -1));
  }
  path.push(leadIn, to.point);
  const reduced = simplifyPath(path);
  return projectedPathFits(reduced) && pathHasClearBends(reduced, blockers, sockets) ? reduced : null;
}

function pathHasClearBends(
  path: readonly FloorPoint[],
  blockers: readonly Obstacle[],
  sockets?: { from: string; to: string },
): boolean {
  for (let i = 1; i + 1 < path.length; i++) {
    const a = path[i - 1];
    const b = path[i];
    const c = path[i + 1];
    const inX = b.x - a.x;
    const inY = b.y - a.y;
    const outX = c.x - b.x;
    const outY = c.y - b.y;
    // With a 2 m radius, adjacent bends need 4 m between their
    // centerlines. A reversal does not have a valid one-point bend.
    if (inX * outX + inY * outY < 0) return false;
    const fromSocket = i === 1 ? sockets?.from : undefined;
    const toSocket = i === path.length - 2 ? sockets?.to : undefined;
    // A curve may start or finish at its connected face. It still needs
    // the full distance to the next bend, and clearance from every other object.
    if (Math.abs(inX) + Math.abs(inY) < (fromSocket ? GRID / 2 : GRID) - GEOMETRY_EPS ||
      Math.abs(outX) + Math.abs(outY) < (toSocket ? GRID / 2 : GRID) - GEOMETRY_EPS) return false;
    const insideArc = {
      left: b.x + Math.min(-Math.sign(inX) * 2, Math.sign(outX) * 2, 0) - LANE_CLEARANCE,
      right: b.x + Math.max(-Math.sign(inX) * 2, Math.sign(outX) * 2, 0) + LANE_CLEARANCE,
      top: b.y + Math.min(-Math.sign(inY) * 2, Math.sign(outY) * 2, 0) - LANE_CLEARANCE,
      bottom: b.y + Math.max(-Math.sign(inY) * 2, Math.sign(outY) * 2, 0) + LANE_CLEARANCE,
    };
    if (blockers.some((blocker) => blocker.floor === b.floor && blocker.id !== fromSocket && blocker.id !== toSocket &&
      overlaps(insideArc, blocker))) return false;
  }
  for (let i = 1; i < path.length; i++) {
    for (let j = 1; j < i - 1; j++) {
      if (overlaps(segmentBox(path[i - 1], path[i], LANE_CLEARANCE), segmentBox(path[j - 1], path[j], LANE_CLEARANCE))) {
        return false;
      }
    }
  }
  return true;
}

function simplifyPath(path: readonly FloorPoint[]): FloorPoint[] {
  const reduced: FloorPoint[] = [];
  for (const point of path) {
    const last = reduced.at(-1);
    const previous = reduced.at(-2);
    if (last && samePoint(last, point)) continue;
    if (last && previous &&
      ((previous.x === last.x && last.x === point.x && (last.y - previous.y) * (point.y - last.y) > 0) ||
       (previous.y === last.y && last.y === point.y && (last.x - previous.x) * (point.x - last.x) > 0))) {
      reduced.pop();
    }
    reduced.push(point);
  }
  return reduced;
}

/** Try short rectilinear candidates before a bounded 4 m lattice search.
 * The end coordinates are included in the lattice so line ends don't
 * slide along a machine face to pretend a connector was reached. */
function orthogonalPath(
  from: FloorPoint,
  to: FloorPoint,
  clear: (from: FloorPoint, to: FloorPoint) => boolean,
  geometry: RoutingGeometry,
  allowJog: boolean,
  accepts: (path: FloorPoint[]) => boolean,
): FloorPoint[] | null {
  const floor = from.floor;
  const candidates = [
    [from, to],
    [from, { x: from.x, y: to.y, floor }, to],
    [from, { x: to.x, y: from.y, floor }, to],
  ];
  // An extra shared aisle handles a small port offset without asking a
  // physically impossible 1–2 m sideways segment to take two bends.
  const offsets = [0, GRID, -GRID, 2 * GRID, -2 * GRID, 3 * GRID, -3 * GRID];
  for (const offset of offsets) {
    const x = (from.x + to.x) / 2 + offset;
    const y = (from.y + to.y) / 2 + offset;
    candidates.push([from, { x, y: from.y, floor }, { x, y: to.y, floor }, to]);
    candidates.push([from, { x: from.x, y, floor }, { x: to.x, y, floor }, to]);
  }
  // Facing sockets can be staggered by less than two bend radii. Use a
  // short outward jog between the rows instead of forcing a narrow S-bend.
  const xGap = Math.abs(from.x - to.x);
  const yGap = Math.abs(from.y - to.y);
  if (allowJog && xGap > GEOMETRY_EPS && xGap < GRID && yGap >= GRID) {
    const y1 = (from.y + to.y) / 2 - Math.sign(to.y - from.y) * GRID / 2;
    const y2 = from.y + to.y - y1;
    for (const x of [Math.min(from.x, to.x) - GRID, Math.max(from.x, to.x) + GRID]) {
      candidates.unshift([from, { x: from.x, y: y1, floor }, { x, y: y1, floor },
        { x, y: y2, floor }, { x: to.x, y: y2, floor }, to]);
    }
  }
  if (allowJog && yGap > GEOMETRY_EPS && yGap < GRID && xGap >= GRID) {
    const x1 = (from.x + to.x) / 2 - Math.sign(to.x - from.x) * GRID / 2;
    const x2 = from.x + to.x - x1;
    for (const y of [Math.min(from.y, to.y) - GRID, Math.max(from.y, to.y) + GRID]) {
      candidates.unshift([from, { x: x1, y: from.y, floor }, { x: x1, y, floor },
        { x: x2, y, floor }, { x: x2, y: to.y, floor }, to]);
    }
  }
  for (const candidate of candidates) {
    const path = simplifyPath(candidate);
    if (path.every((point, index) => index === 0 || clear(path[index - 1], point)) && accepts(path)) return path;
  }

  const key = (point: FloorPoint) => `${point.x},${point.y}`;
  const distance = (a: FloorPoint, b: FloorPoint) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
  const margin = 48;
  const left = Math.min(from.x, to.x) - margin;
  const right = Math.max(from.x, to.x) + margin;
  const top = Math.min(from.y, to.y) - margin;
  const bottom = Math.max(from.y, to.y) + margin;
  const open: Array<{ point: FloorPoint; cost: number; estimate: number }> = [{ point: from, cost: 0, estimate: distance(from, to) }];
  const costs = new Map<string, number>([[key(from), 0]]);
  const parents = new Map<string, FloorPoint>();
  for (let iteration = 0; open.length && iteration < MAX_ROUTE_SEARCH_STEPS && geometry.remainingSearch > 0; iteration++) {
    geometry.remainingSearch--;
    open.sort((a, b) => b.estimate - a.estimate || b.cost - a.cost);
    const current = open.pop();
    if (!current) break;
    if (current.cost !== costs.get(key(current.point))) continue;
    if (samePoint(current.point, to)) {
      const path = [to];
      let parent = parents.get(key(to));
      while (parent) {
        path.push(parent);
        parent = parents.get(key(parent));
      }
      const candidate = simplifyPath(path.reverse());
      if (accepts(candidate)) return candidate;
      continue;
    }
    const { x, y } = current.point;
    const west = Math.ceil(x / GRID) * GRID - GRID;
    const east = Math.floor(x / GRID) * GRID + GRID;
    const north = Math.ceil(y / GRID) * GRID - GRID;
    const south = Math.floor(y / GRID) * GRID + GRID;
    const adjacent = [
      { x: west, y, floor }, { x: east, y, floor },
      { x, y: north, floor }, { x, y: south, floor },
      { x: to.x, y, floor }, { x, y: to.y, floor },
    ];
    for (const point of adjacent) {
      if (samePoint(point, current.point) || point.x < left || point.x > right ||
        point.y < top || point.y > bottom || !clear(current.point, point)) continue;
      const cost = current.cost + distance(current.point, point);
      if (cost >= (costs.get(key(point)) ?? Infinity)) continue;
      costs.set(key(point), cost);
      parents.set(key(point), current.point);
      open.push({ point, cost, estimate: cost + distance(point, to) });
    }
  }
  return null;
}

function averagePoint(sites: readonly PortSite[], floor: number): FloorPoint {
  const onFloor = sites.filter((site) => site.point.floor === floor);
  const relevant = onFloor.length ? onFloor : sites;
  return {
    x: relevant.reduce((total, site) => total + site.point.x, 0) / relevant.length,
    y: relevant.reduce((total, site) => total + site.point.y, 0) / relevant.length,
    floor,
  };
}

function devicePoint(preferred: FloorPoint, blockers: readonly Obstacle[], margin: number): FloorPoint {
  const { x, y } = preferred;
  const offsets = [0, 1, -1, 2, -2, 3, -3, 4, -4, 5, -5, 6, -6];
  const points = offsets.flatMap((dy) => offsets.map((dx) => [dx, dy] as const))
    .sort(([ax, ay], [bx, by]) => Math.abs(ax) + Math.abs(ay) - Math.abs(bx) - Math.abs(by));
  for (const [dx, dy] of points) {
    const point = { floor: preferred.floor, x: x + dx * GRID, y: y + dy * GRID };
    const shape = rectAround(point, margin);
    if (blockers.every((blocker) => blocker.floor !== point.floor || !overlaps(shape, blocker))) return point;
  }
  throw Error("There is no clear spot for a transport device beside the affected machines.");
}

interface PlacedDevice {
  point: FloorPoint;
  port(side: FloorSide): PortSite;
}

function deviceAt(
  geometry: RoutingGeometry,
  kind: FloorDevice["kind"],
  itemId: string,
  preferred: FloorPoint,
  nextId: () => string,
  role?: FloorDevice["role"],
  alignedBoundary = false,
): PlacedDevice {
  const halfWidth = kind === "entry" || kind === "exit" ? TERMINAL_HALF_WIDTH : DEVICE_HALF_WIDTH;
  const located = devicePoint(preferred, routingBlockers(geometry), halfWidth + LANE_CLEARANCE);
  const point = geometry.elevationM ? { ...located, elevationM: geometry.elevationM } : located;
  if (alignedBoundary && !samePoint(point, preferred)) {
    throw Error("The requested boundary marker is blocked.");
  }
  const id = nextId();
  const device: FloorDevice = { id, itemId, kind, role, point };
  geometry.devices.push(device);
  geometry.blockers.push({ id, floor: point.floor, elevationM: geometry.elevationM ?? 0, ...rectAround(point, halfWidth) });
  return {
    point,
    port: (side) => {
      if (kind === "entry" || kind === "exit") device.direction = kind === "entry" ? side : opposite[side];
      return { point: pointOnSide(point, side, halfWidth), side, owner: id };
    },
  };
}

function crossFaces(straight: FloorSide) {
  return straight === "east" || straight === "west" ? ["north", "south"] as const : ["west", "east"] as const;
}

function rowPortSides(sites: readonly PortSite[], center: FloorPoint, straight: FloorSide): FloorSide[] {
  const axis = straight === "east" || straight === "west" ? "y" : "x";
  const [first, last] = crossFaces(straight);
  const order = sites.map(({ point }, index) => ({ index, lateral: point[axis] })).sort((a, b) => a.lateral - b.lateral);
  const faces: FloorSide[] = [];
  if (order.length === 3) {
    faces[order[0].index] = first;
    faces[order[1].index] = straight;
    faces[order[2].index] = last;
  } else {
    const [a, b] = order;
    if (Math.abs(a.lateral - center[axis]) <= Math.abs(b.lateral - center[axis])) {
      faces[a.index] = straight;
      faces[b.index] = last;
    } else {
      faces[a.index] = first;
      faces[b.index] = straight;
    }
  }
  return faces;
}

function pointOutsideRow(sites: readonly PortSite[], side: FloorSide, floor: number, clearance = 10): FloorPoint {
  const center = averagePoint(sites, floor);
  const [dx, dy] = directions[side];
  const reach = Math.max(0, ...sites.filter(({ point }) => point.floor === floor).map(({ point }) =>
    dx * (point.x - center.x) + dy * (point.y - center.y)));
  return pointOnSide(center, side, reach + clearance);
}

interface LocatedPort {
  rate: number;
  site: PortSite;
}

function splitRatio(
  destinations: readonly LocatedPort[],
  capacity: number,
): { counts: number[]; returned: number; laneRate: number } {
  const demand = destinations.reduce((total, port) => total + port.rate, 0);
  // Prefer a passive exact split. A returning lane is still real
  // throughput and may need a larger belt ahead of the splitters.
  for (const permitReturn of [false, true]) {
    for (const slots of [2, 3, 4, 6, 8, 9, 12, 16, MAX_SPLITTER_LEAVES]) {
      for (let live = slots; live >= Math.max(2, destinations.length); live--) {
        if (!permitReturn && live !== slots) break;
        const laneRate = demand / live;
        if (laneRate * slots > capacity + RATE_EPS) continue;
        const counts = destinations.map(({ rate }) => Math.round(rate / laneRate));
        if (counts.reduce((sum, count) => sum + count, 0) !== live ||
            counts.some((count, i) => count < 1 || Math.abs(laneRate * count - destinations[i].rate) > RATE_EPS)) continue;
        return { counts, returned: slots - live, laneRate };
      }
    }
  }
  throw Error("A supported splitter ratio did not fit the planned outlets and unlocked belt capacities. Use separately supplied banks or adjust the production ratios.");
}

function materializeLane(
  network: ItemNetwork,
  lane: { from: FlowPort[]; to: FlowPort[] },
  geometry: RoutingGeometry,
  fluid: boolean,
  carrierCapacity: number,
  tier: number,
  nextId: () => string,
): FlowConnection[] {
  const connections: FlowConnection[] = [];
  const placeDevice = (kind: FloorDevice["kind"], point: FloorPoint) =>
    deviceAt(geometry, fluid && (kind === "splitter" || kind === "merger") ? "junction" : kind, network.itemId, point, nextId);
  const locate = (port: FlowPort, entry: boolean): LocatedPort => {
    if (port.site) return { rate: port.rate, site: port.site };
    const oppositePorts = entry ? lane.to : lane.from;
    const sites = oppositePorts.flatMap((other) => (
      other.site?.point.floor === port.preferredFloor ? [other.site] : []
    ));
    if (!sites.length) throw Error("This floor has no known machine port for the transport boundary.");
    const side = sites[0].side;
    const alignedSites = sites.filter((site) => site.side === side);
    const terminalOffset = alignedSites.length === 1 ? 12 : 32;
    const edge = pointOutsideRow(alignedSites, side, port.preferredFloor);
    const terminal = placeDevice(entry ? "entry" : "exit", pointOnSide(edge, side, terminalOffset - 10));
    return { rate: port.rate, site: terminal.port(opposite[side]) };
  };
  // Sort by floor and row before joining neighboring same-item ports.
  const sortSites = (a: LocatedPort, b: LocatedPort) =>
    a.site.point.floor - b.site.point.floor || a.site.point.y - b.site.point.y || a.site.point.x - b.site.point.x;
  let sources = lane.from.map((port) => locate(port, true)).sort(sortSites);
  const destinations = lane.to.map((port) => locate(port, false)).sort(sortSites);
  if (!sources.length || !destinations.length) return [];
  if ((sources.length > 1 || destinations.length > 1) && !fluid && tier < 1) {
    // Ordinary conveyor splitters and mergers are in the Tier 1 Logistics milestone.
    throw Error("This lane needs conveyor splitters or mergers, which unlock in Tier 1.");
  }
  // Larger banks group three ports on the first feeder belts. Subsequent
  // mergers size their trunk from the combined flow, not their inputs' mark.
  while (sources.length > 1) {
    const merged: LocatedPort[] = [];
    for (let index = 0; index < sources.length; index += 3) {
      const ports = sources.slice(index, index + 3);
      if (ports.length === 1) {
        merged.push(ports[0]);
        continue;
      }
      const floor = ports[0].site.point.floor;
      const sites = ports.map((port) => port.site);
      const downstream = sites[0].side;
      const preferred = pointOutsideRow(sites, downstream, floor, 16);
      if (sites.length === 2) {
        if (downstream === "north" || downstream === "south") preferred.x = sites[0].point.x;
        else preferred.y = sites[0].point.y;
      }
      const device = placeDevice("merger", preferred);
      const sides = rowPortSides(sites, device.point, opposite[downstream]);
      ports.forEach((port, i) => connections.push({ from: port.site, to: device.port(sides[i]), rate: port.rate }));
      merged.push({ rate: ports.reduce((total, port) => total + port.rate, 0), site: device.port(downstream) });
    }
    sources = merged;
  }

  if (destinations.length === 1) {
    const demand = destinations[0];
    connections.push({ from: sources[0].site, to: demand.site, rate: demand.rate, backbone: true });
    return connections;
  }

  if (fluid) {
    const joinPipeInputs = (ports: LocatedPort[]): LocatedPort => {
      if (ports.length === 1) return ports[0];
      const junctionRate = ports.reduce((total, port) => total + port.rate, 0);
      const upstream = ports[0].site.side;
      const junction = placeDevice("junction", pointOutsideRow(ports.map((port) => port.site), upstream, ports[0].site.point.floor));
      const sides = [opposite[upstream], ...crossFaces(upstream)];
      const groups = [ports.slice(0, Math.ceil(ports.length / 2)), ports.slice(Math.ceil(ports.length / 2))];
      groups.forEach((group, i) => {
        const next = joinPipeInputs(group);
        connections.push({ from: junction.port(sides[i]), to: next.site, rate: next.rate });
      });
      return { site: junction.port(upstream), rate: junctionRate };
    };
    const sink = joinPipeInputs(destinations);
    connections.push({ from: sources[0].site, to: sink.site, rate: sink.rate, backbone: true });
    return connections;
  }

  const { counts, returned, laneRate } = splitRatio(destinations, carrierCapacity);
  const receivingLanes = (target: PortSite, count: number): PortSite[] => {
    if (count === 1) return [target];
    const merger = placeDevice("merger", pointOnSide(target.point, target.side, 10));
    connections.push({ from: merger.port(opposite[target.side]), to: target, rate: count * laneRate });
    const sides = [target.side, ...crossFaces(target.side)];
    const branches = Math.min(count, 3);
    return Array.from({ length: branches }, (_, index) => {
      const childCount = Math.floor(count / branches) + Number(index < count % branches);
      return receivingLanes(merger.port(sides[index]), childCount);
    }).flat();
  };
  const leaves = destinations.flatMap((port, index) => receivingLanes(port.site, counts[index]));
  let feedback: PlacedDevice | undefined;
  if (returned > 0) {
    const source = sources[0].site;
    feedback = placeDevice("merger", pointOnSide(source.point, source.side, 10));
    leaves.push(...receivingLanes(feedback.port(crossFaces(source.side)[0]), returned));
  }

  const makeSplit = (outputs: PortSite[]): { site: PortSite; rate: number } => {
    if (outputs.length === 1) return { site: outputs[0], rate: laneRate };
    const divisor = outputs.length % 3 === 0 ? 3 : 2;
    const perBranch = outputs.length / divisor;
    const upstream = outputs[0].side;
    const preferred = pointOutsideRow(outputs, upstream, outputs[0].point.floor, 16);
    if (outputs.length === 2) {
      if (upstream === "north" || upstream === "south") preferred.x = outputs[0].point.x;
      else preferred.y = outputs[0].point.y;
    }
    const splitter = placeDevice("splitter", preferred);
    const groups = Array.from({ length: divisor }, (_, index) => outputs.slice(index * perBranch, (index + 1) * perBranch));
    const sides = rowPortSides(groups.map((group) => ({
      point: averagePoint(group, splitter.point.floor), side: "west", owner: "",
    })), splitter.point, opposite[upstream]);
    for (let index = 0; index < groups.length; index++) {
      const branch = makeSplit(groups[index]);
      connections.push({ from: splitter.port(sides[index]), to: branch.site, rate: branch.rate });
    }
    return { site: splitter.port(upstream), rate: outputs.length * laneRate };
  };

  const root = makeSplit(leaves);
  if (feedback) {
    const source = sources[0];
    connections.push({ from: source.site, to: feedback.port(opposite[source.site.side]), rate: source.rate });
    connections.push({ from: feedback.port(source.site.side), to: root.site, rate: root.rate, backbone: true });
  } else {
    connections.push({ from: sources[0].site, to: root.site, rate: root.rate, backbone: true });
  }
  return connections;
}

/** Place one inline device per tapped socket. At steady state the
 * consumer branch backs up to its recipe demand; the unconsumed rate
 * continues down the trunk. The tail uses its single connected outlet. */
function materializeManifold(
  network: ItemNetwork,
  lane: Lane,
  geometry: RoutingGeometry,
  tier: number,
  nextId: () => string,
  groups: ReadonlyMap<string, FloorRoutingGroup>,
  intake?: ManifoldBoundary,
  output?: ManifoldBoundary,
): FlowConnection[] {
  const physical = (ports: readonly FlowPort[]) =>
    ports.flatMap(({ site, rate }) => site ? [{ site, rate }] : []);
  const sources = physical(lane.from);
  const destinations = physical(lane.to);
  const sourceBoundary = lane.from.length === 1 && !lane.from[0].site;
  const destinationBoundary = lane.to.length === 1 && !lane.to[0].site;
  if ((!sources.length && !sourceBoundary) || (!destinations.length && !destinationBoundary) ||
    (!sourceBoundary && sources.length !== lane.from.length) ||
    (!destinationBoundary && destinations.length !== lane.to.length)) {
    throw Error("This manifold needs separate intake, production, or surplus banks with known ports.");
  }
  if (sources.length <= 1 && destinations.length <= 1 && !intake && !output) {
    return materializeLane(network, lane, geometry, false, Infinity, tier, nextId);
  }
  if (tier < 1 && (sources.length > 1 || destinations.length > 1)) {
    throw Error("Manifolds need conveyor splitters and mergers, which unlock in Tier 1.");
  }

  function row(ports: readonly LocatedPort[], incoming: boolean) {
    const anchor = ports[0].site;
    const axis = anchor.side === "east" || anchor.side === "west" ? "y" : "x";
    const normal = axis === "x" ? "y" : "x";
    if (ports.some(({ site }) => site.side !== anchor.side || site.point.floor !== anchor.point.floor ||
      Math.abs(site.point[normal] - anchor.point[normal]) > GEOMETRY_EPS)) {
      throw Error("Align this manifold's machine ports on one floor, on the same side of a straight aisle.");
    }
    const preference = new Set(ports.map(({ site }) => {
      const group = groups.get(site.owner);
      return (incoming ? group?.inletSide : group?.outletSide) ?? "west";
    }));
    if (axis === "x" && preference.size > 1) {
      throw Error("This capacity lane spans rows with different manifold directions. Group its ports with a common inlet or outlet side.");
    }
    const side = preference.values().next().value ?? "west";
    const downstream = axis === "x" ? (incoming ? opposite[side] : side) : incoming && !sourceBoundary ? "north" : "south";
    const order = (downstream === "east" || downstream === "south") ? 1 : -1;
    return {
      sorted: [...ports].sort((a, b) => order * (a.site.point[axis] - b.site.point[axis])),
      downstream,
      axis,
    };
  }

  const sourceRow = sources.length ? row(sources, false) : null;
  const destinationRow = destinations.length ? row(destinations, true) : null;
  if (sourceRow && destinationRow && sourceRow.axis !== destinationRow.axis) {
    throw Error("Align the intake and output rows along parallel aisles for this manifold.");
  }
  const connections: FlowConnection[] = [];
  const place = (port: PortSite, kind: FloorDevice["kind"]) => {
    const setback = kind === "merger" ? geometry.raisedSetbacks?.collector : geometry.raisedSetbacks?.distributor;
    const point = pointOnSide(port.point, port.side, setback ?? MANIFOLD_SETBACK);
    // Offsetting an individual device would break the straight aisle and
    // could cross the next independent group's feeder. Fail the row instead.
    const shape = rectAround(point, DEVICE_HALF_WIDTH + LANE_CLEARANCE);
    if (routingBlockers(geometry).some((blocker) => blocker.floor === point.floor && overlaps(shape, blocker))) {
      throw new FloorClearanceError("Leave a clear, straight aisle for the manifold's inline splitters or mergers.");
    }
    return deviceAt(geometry, kind, network.itemId, point, nextId);
  };

  let supply: LocatedPort | null = null;
  if (sourceRow) {
    for (const source of sourceRow.sorted) {
      if (!supply) {
        supply = source;
        continue;
      }
      const merger = place(source.site, "merger");
      connections.push({
        from: supply.site, to: merger.port(opposite[sourceRow.downstream]), rate: supply.rate, role: "trunk",
      });
      connections.push({ from: source.site, to: merger.port(opposite[source.site.side]), rate: source.rate, role: "branch" });
      const finish = source === sourceRow.sorted.at(-1);
      const outletSide = finish && output ? source.site.side : sourceRow.downstream;
      supply = { site: merger.port(outletSide), rate: supply.rate + source.rate };
    }
  }

  if (!destinationRow && supply && sourceRow) {
    const outward = sourceRow.sorted[0].site.side;
    const outlet = deviceAt(geometry, "exit", network.itemId, output?.point ??
      pointOnSide(pointOnSide(supply.site.point, sourceRow.downstream, 6), outward, 12), nextId, undefined, Boolean(output));
    const approach = output ? [
      { ...supply.site.point, y: output.approachY },
      { ...outlet.point, y: output.approachY },
    ] : undefined;
    connections.push({
      from: supply.site, to: outlet.port(opposite[outward]), rate: supply.rate, backbone: true, role: "trunk", approach,
    });
    return connections;
  }

  if (!destinationRow) throw Error("The manifold has no downstream ports.");
  const downstream = destinationRow.downstream;
  const destinationsInFlowOrder = destinationRow.sorted;
  let remaining = sumRates(lane.to);
  for (const destination of destinationsInFlowOrder) {
    const tail = destination === destinationsInFlowOrder.at(-1);
    const splitter = tail ? null : place(destination.site, "splitter");
    let approach: FloorPoint[] | undefined;
    const target = splitter?.port(opposite[downstream]) ?? destination.site;
    const backbone = destination === destinationsInFlowOrder[0];
    if (!supply) {
      const outward = destination.site.side;
      const localEntry = splitter
        ? pointOnSide(splitter.point, opposite[downstream], 12)
        : pointOnSide(destination.site.point, outward, 12);
      const inlet = deviceAt(geometry, "entry", network.itemId, intake?.point ?? localEntry,
        nextId, undefined, Boolean(intake));
      supply = { site: inlet.port(intake || !splitter ? opposite[outward] : downstream), rate: remaining };
      if (intake) {
        const turn = splitter ? pointOnSide(target.point, target.side, GRID / 2) : target.point;
        approach = [
          { ...inlet.point, y: intake.approachY },
          { ...turn, y: intake.approachY },
          ...(splitter ? [turn] : []),
        ];
      }
    }
    if (!splitter) {
      connections.push({
        from: supply.site, to: destination.site, rate: destination.rate, role: "trunk",
        backbone, approach, mayRaise: Boolean(sourceRow),
      });
      break;
    }
    connections.push({
      from: supply.site, to: target, rate: supply.rate,
      backbone, role: "trunk", approach, shortSocketLeads: Boolean(approach), mayRaise: backbone && Boolean(sourceRow),
    });
    connections.push({
      from: splitter.port(opposite[destination.site.side]), to: destination.site, rate: destination.rate, role: "branch",
    });
    remaining -= destination.rate;
    supply = { site: splitter.port(downstream), rate: remaining };
  }
  return connections;
}

/** Some recipes cannot be divided into equal whole-port banks at the
 * unlocked tier. Across two opposing rows, an aisle can instead add
 * product after an earlier tap. Prove the rate at every event before
 * drawing the path. This never transfers between unrelated networks. */
function materializeTopUp(
  network: ItemNetwork,
  geometry: RoutingGeometry,
  tier: number,
  capacity: number,
  nextId: () => string,
  groups: ReadonlyMap<string, FloorRoutingGroup>,
): FlowConnection[][] {
  type Event = { site: PortSite; rate: number; supply: boolean };
  const events: Event[] = ([["from", true], ["to", false]] as const).flatMap(([key, supply]) =>
    network[key].map(({ site, rate }) => {
      if (!site) throw Error("Inline top-up needs known machine ports on both sides of the aisle.");
      return { site, rate, supply };
    }));
  if (tier < 1 || events.length > MAX_PORTS_PER_LANE) {
    throw Error("Inline top-up requires unlocked splitters and a bounded machine bank.");
  }
  const inlet = events.find((event) => event.supply)?.site;
  const outlet = events.find((event) => !event.supply)?.site;
  if (!inlet || !outlet) throw Error("Inline top-up needs both sources and consumers.");
  const axis = inlet.side === "north" || inlet.side === "south" ? "x" : "y";
  const normal = axis === "x" ? "y" : "x";
  const floor = inlet.point.floor;
  const normalDirection = directions[inlet.side][normal === "x" ? 0 : 1];
  if ((outlet.point[normal] - inlet.point[normal]) * normalDirection < 12 - GEOMETRY_EPS ||
    events.some(({ site, supply }) => site.point.floor !== floor ||
      site.side !== (supply ? inlet.side : opposite[inlet.side]) ||
      Math.abs(site.point[normal] - (supply ? inlet.point[normal] : outlet.point[normal])) > GEOMETRY_EPS)) {
    throw Error("Inline top-up needs opposite, aligned ports on one floor with a 12 m clear aisle.");
  }

  const sorted = [...events].sort((a, b) => a.site.point[axis] - b.site.point[axis]);
  if (sorted.some(({ site }, index) =>
    index > 0 && site.point[axis] - sorted[index - 1].site.point[axis] < 6 - GEOMETRY_EPS)) {
    throw Error("Stagger source and consumer ports by at least 6 m along the aisle for the inline devices.");
  }

  function splitIntoIndependentTrunks(order: readonly Event[]): Event[][] | null {
    let rate = 0;
    let current: Event[] = [];
    const groups: Event[][] = [];
    for (const event of order) {
      rate += event.supply ? event.rate : -event.rate;
      if (rate < -RATE_EPS || rate > capacity + RATE_EPS) return null;
      current.push(event);
      if (Math.abs(rate) <= RATE_EPS) {
        groups.push(current);
        current = [];
        rate = 0;
      }
    }
    return current.length ? null : groups;
  }

  const positive = axis === "x" ? "east" : "south";
  const inlets = new Set(events.flatMap(({ site, supply }) => {
    const inletSide = groups.get(site.owner)?.inletSide;
    return !supply && axis === "x" && inletSide ? [inletSide] : [];
  }));
  if (inlets.size > 1) throw Error("An inline top-up trunk needs a shared inlet side.");
  const forward = inlets.has("east") ? null : splitIntoIndependentTrunks(sorted);
  const rows = forward ?? (inlets.has("west") ? null : splitIntoIndependentTrunks([...sorted].reverse()));
  if (!rows) {
    throw Error("No inline top-up order maintains supply at every tap without exceeding the unlocked carrier.");
  }
  const downstream = forward ? positive : opposite[positive];
  const trunkCenter = (inlet.point[normal] + outlet.point[normal]) / 2;
  return rows.map((order) => {
    const connections: FlowConnection[] = [];
    let trunk: LocatedPort = order[0];
    let hadTap = false;
    for (let index = 1; index < order.length - 1; index++) {
      const event = order[index];
      const point = { ...event.site.point, [normal]: trunkCenter };
      const shape = rectAround(point, DEVICE_HALF_WIDTH + LANE_CLEARANCE);
      if (routingBlockers(geometry).some((blocker) => blocker.floor === floor && overlaps(shape, blocker))) {
        throw new FloorClearanceError("An inline top-up device overlaps another machine or route.");
      }
      const device = deviceAt(geometry, event.supply ? "merger" : "splitter", network.itemId,
        point, nextId, event.supply && hadTap ? "top-up" : undefined);
      connections.push({
        from: trunk.site, to: device.port(opposite[downstream]), rate: trunk.rate, role: "trunk",
      });
      const branch = device.port(opposite[event.site.side]);
      connections.push(event.supply
        ? { from: event.site, to: branch, rate: event.rate, role: "branch" }
        : { from: branch, to: event.site, rate: event.rate, role: "branch" });
      if (!event.supply) hadTap = true;
      trunk = { site: device.port(downstream), rate: trunk.rate + (event.supply ? event.rate : -event.rate) };
    }
    connections.push({
      from: trunk.site, to: order[order.length - 1].site, rate: trunk.rate, role: "trunk",
    });
    return connections;
  });
}

/** Keep a live remainder on the main belt when a whole-port partition is
 * impossible. A new feeder gets a side socket only once a previous tap has
 * left enough headroom for its entire rate. */
function materializeTransferManifold(
  network: ItemNetwork,
  geometry: RoutingGeometry,
  tier: number,
  capacity: number,
  nextId: () => string,
  groups: ReadonlyMap<string, FloorRoutingGroup>,
): FlowConnection[][] {
  const ports = [...network.from, ...network.to];
  const floor = ports[0]?.site?.point.floor;
  if (tier < 1 || ports.length > MAX_PORTS_PER_LANE || floor === undefined || ports.some(({ site }) =>
    !site || site.point.floor !== floor || (site.side !== "north" && site.side !== "south"))) {
    throw Error("Transfer manifolds need known north or south belt sockets on one floor.");
  }
  const locate = ({ site, rate }: FlowPort): LocatedPort => ({ site: site!, rate });
  const place = (kind: "splitter" | "merger", point: FloorPoint, topUp = false) => {
    const shape = rectAround(point, DEVICE_HALF_WIDTH + LANE_CLEARANCE);
    if (routingBlockers(geometry).some((blocker) => blocker.floor === floor && overlaps(shape, blocker))) {
      throw new FloorClearanceError("A transfer manifold device needs a clear aisle beside the machines.");
    }
    return deviceAt(geometry, kind, network.itemId, point, nextId, topUp ? "top-up" : undefined);
  };
  const receivers = [...network.to].map(locate).sort((a, b) =>
    a.site.point.y - b.site.point.y || a.site.point.x - b.site.point.x);
  const incoming = ({ site }: LocatedPort) => groups.get(site.owner)?.inletSide ?? "west";
  const receiverBanks = new Map<FloorRoutingGroup | number, LocatedPort[]>();
  for (const receiver of receivers) {
    const key = groups.get(receiver.site.owner) ?? receiver.site.point.y;
    const row = receiverBanks.get(key) ?? [];
    row.push(receiver);
    receiverBanks.set(key, row);
  }
  const taps = [...receiverBanks.values()].flatMap((row) => incoming(row[0]) === "east" ? row.reverse() : row);
  const groupsOfSources = boundaryLanes(network.from, [{ site: null, rate: sumRates(network.from), preferredFloor: floor }],
    capacity, false, MAX_PORTS_PER_LANE, groups, true);
  if (!groupsOfSources) throw Error("The source ports could not be grouped into feasible feeders.");
  const lines: FlowConnection[][] = [];
  const feeders = groupsOfSources.map(({ from }) => {
    const side = groups.get(from[0].site!.owner)?.outletSide ?? "west";
    const row = from.map(locate).sort((a, b) => (side === "west" ? -1 : 1) * (a.site.point.x - b.site.point.x));
    const connections: FlowConnection[] = [];
    let current = row[0];
    for (const source of row.slice(1)) {
      const point = pointOnSide(source.site.point, source.site.side, geometry.raisedSetbacks?.collector ?? MANIFOLD_SETBACK);
      const merger = place("merger", point);
      connections.push({ from: current.site, to: merger.port(opposite[side]), rate: current.rate, role: "trunk" });
      connections.push({ from: source.site, to: merger.port(opposite[source.site.side]), rate: source.rate, role: "branch" });
      current = { site: merger.port(side), rate: current.rate + source.rate };
    }
    lines.push(connections);
    return current;
  });
  const trunk: FlowConnection[] = [];
  let supply = feeders.shift()!;
  const spansRows = receiverBanks.size > 1;
  for (const [i, destination] of taps.entries()) {
    const downstream = opposite[incoming(destination)];
    const point = pointOnSide(destination.site.point, destination.site.side, geometry.raisedSetbacks?.distributor ?? MANIFOLD_SETBACK);
    const hasRemainder = i > 0 && supply.rate > RATE_EPS;
    if (supply.rate <= RATE_EPS) {
      const next = feeders.shift();
      if (!next) throw Error("The transfer manifold ran out of feeder supply.");
      supply = next;
    }
    while (supply.rate + RATE_EPS < destination.rate) {
      const next = feeders.shift();
      if (!next || supply.rate + next.rate > capacity + RATE_EPS) {
        throw Error("The next feeder exceeds the headroom left after the previous tap.");
      }
      const previous = taps[i - 1]?.site.point;
      const sign = downstream === "east" ? -1 : 1;
      const sameRow = previous && incoming(taps[i - 1]) === incoming(destination) &&
        Math.abs(previous.y - destination.site.point.y) < GEOMETRY_EPS;
      const mergerX = sameRow ? (previous.x + point.x) / 2 : point.x + sign * (MANIFOLD_SETBACK + 2);
      const merger = place("merger", { ...point, x: mergerX }, hasRemainder);
      const feederSide = hasRemainder ? destination.site.side : opposite[destination.site.side];
      trunk.push({
        from: supply.site, to: merger.port(opposite[downstream]), rate: supply.rate,
        role: "trunk", backbone: true, mayRaise: true,
      }, {
        from: next.site, to: merger.port(feederSide), rate: next.rate,
        role: "branch", backbone: true, mayRaise: true, transferSide: hasRemainder ? incoming(destination) : undefined,
        allowOppositeAisle: !spansRows && (next.site.side !== incoming(destination)),
      });
      supply = { site: merger.port(downstream), rate: supply.rate + next.rate };
    }
    const remainder = supply.rate - destination.rate;
    if (remainder <= RATE_EPS) {
      trunk.push({
        from: supply.site, to: destination.site, rate: destination.rate,
        role: "trunk", backbone: true, mayRaise: true,
      });
      supply = { ...supply, rate: 0 };
      continue;
    }
    const splitter = place("splitter", point);
    const inlet = splitter.port(opposite[downstream]);
    const naturalSide = inlet.side;
    let approach: FloorPoint[] | undefined;
    let receivingRailX: number | undefined;
    const previous = taps[i - 1];
    if (spansRows && previous && Math.abs(previous.site.point.y - destination.site.point.y) > FOUNDATION_M) {
      const side = incoming(destination);
      const footprint = geometry.blockers.find(({ id }) => id === destination.site.owner);
      if (footprint) receivingRailX = outsideFoundationEdge([footprint], side) + (side === "west" ? -1 : 1);
    }
    if (i === 0 && spansRows && supply.site.side === naturalSide && Math.abs(supply.site.point.y - inlet.point.y) > 24) {
      const equipment = geometry.blockers.filter((obstacle) => obstacle.floor === floor && obstacle.elevationM === undefined);
      const side = incoming(destination);
      const boundary = outsideFoundationEdge(equipment, side);
      const sign = side === "west" ? -1 : 1;
      const end = boundary + sign * (FOUNDATION_M - trackOffset(0, BELTS_PER_FOUNDATION));
      approach = [{ ...supply.site.point, x: end }, { ...inlet.point, x: end }];
    }
    const outerTransferRail = !approach && i === 0 && Math.abs(supply.site.point.y - inlet.point.y) > 24 &&
      supply.site.side === naturalSide;
    trunk.push({
      from: supply.site, to: inlet, rate: supply.rate,
      role: "trunk", backbone: true, mayRaise: true, approach, outerTransferRail, receivingRailX,
      transferSide: outerTransferRail ? incoming(destination) : undefined,
    }, {
      from: splitter.port(opposite[destination.site.side]), to: destination.site, rate: destination.rate, role: "branch",
    });
    supply = { site: splitter.port(downstream), rate: remainder };
  }
  if (feeders.length || supply.rate > RATE_EPS) throw Error("The transfer manifold has unallocated material.");
  return [...lines, trunk];
}

function recordConnection(
  connection: FlowConnection,
  network: ItemNetwork,
  carrier: Carrier,
  laneId: string,
  fluid: boolean,
  geometry: RoutingGeometry,
  input: FloorRoutingInput,
  nextId: () => string,
): void {
  const from = connection.from;
  const to = connection.to;
  const manual = connection.backbone ? input.busWaypoints?.[network.itemId] : undefined;
  const through = manual?.length ? manual : connection.approach ?? [];
  const allowedFloors = new Set([from.point.floor, to.point.floor]);
  if (through.some((point) => !allowedFloors.has(point.floor))) {
    throw Error("Assign the belt bus waypoints to a floor this lane actually visits.");
  }
  const emitSegment = (start: FloorPoint, end: FloorPoint, kind: FloorSegment["kind"], toSupport?: true) => {
    const id = nextId();
    geometry.segments.push({
      id, laneId, role: connection.role, itemId: network.itemId, itemName: network.itemName, mark: carrier.mark, kind,
      ipm: connection.rate, from: start, to: end, toSupport,
    });
    if (kind !== "lift") {
      geometry.blockers.push({ id, floor: start.floor, elevationM: start.elevationM ?? 0, ...segmentBox(start, end, LANE_CLEARANCE) });
    }
  };
  const recordPath = (a: PortSite, b: PortSite, waypoints: readonly FloorPoint[]) => {
    const floor = a.point.floor;
    if (geometry.elevationM && samePoint(a.point, b.point) && a.side === opposite[b.side] && !waypoints.length) return;
    const side = !fluid && !manual?.length ? connection.transferSide : undefined;
    const availableSides = side && connection.allowOppositeAisle ? [side, opposite[side] as ManifoldSide] : [side];
    const fixedBlockers = routingBlockers(geometry).filter((obstacle) => obstacle.floor === floor);
    const compactManifold = !fluid && input.strategy !== "balanced" && (connection.backbone || geometry.elevationM) && !waypoints.length;
    let path: FloorPoint[] | null = null;
    let crossesBank = false;
    for (const trySide of availableSides) {
      const aisle = trySide ? transferAisleBlockers(geometry, a.point, b.point, trySide) : [];
      crossesBank ||= aisle.length > 0;
      const routingInput = {
        from: a, to: b, floor, waypoints, fluid,
        blockers: [...fixedBlockers, ...aisle], geometry,
        shortSocketLeads: connection.shortSocketLeads && !manual?.length,
      };
      const courses = trySide && !waypoints.length ? connection.outerTransferRail
        ? outerTransferCourses(a, b, trySide, aisle) : sideFeederCourses(a, b, trySide, aisle) : [];
      if (!waypoints.length && connection.receivingRailX != null) {
        const x = connection.receivingRailX;
        courses.unshift([{ ...b.point, x, y: b.point.y + Math.sign(a.point.y - b.point.y) * FOUNDATION_M }, { ...b.point, x }]);
      }
      for (const course of courses) {
        path = routeFloorBetween({ ...routingInput, waypoints: course, shortSocketLeads: true });
        if (path) break;
      }
      path ??= routeFloorBetween(routingInput) ??
        (compactManifold ? routeFloorBetween({ ...routingInput, shortSocketLeads: true }) : null);
      if (path) break;
    }
    if (!path) {
      if (side && crossesBank) throw new FloorClearanceError(`The ${side} logistics strip needs a clear route past the machine rows. Clear an aisle or allow space for a raised conveyor.`);
      throw new FloorClearanceError("No clear route was found through these machine aisles or bus points. Move the machines, open an aisle, or reposition the bus.");
    }
    for (let index = 1; index < path.length; index++) {
      const a = path[index - 1];
      const b = path[index];
      const length = Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
      const spans = Math.ceil(length / 56);
      let previous = a;
      for (let span = 1; span <= spans; span++) {
        const next = span === spans ? b : {
          x: a.x + (b.x - a.x) * span / spans,
          y: a.y + (b.y - a.y) * span / spans,
          floor: a.floor,
        };
        const atHeight = (point: FloorPoint) => geometry.elevationM ? { ...point, elevationM: geometry.elevationM } : point;
        emitSegment(atHeight(previous), atHeight(next), fluid ? "pipe" : "belt", span < spans ? true : undefined);
        previous = next;
      }
    }
  };
  const elevateSocket = (site: PortSite, sending: boolean, elevationM: number): PortSite => {
    if (site.point.elevationM === elevationM) return site;
    const floor = site.point.floor;
    const baseElevationM = site.point.elevationM ?? 0;
    const projected = otherLevelBelts(geometry, floor, baseElevationM);
    for (const distance of [1, 2, 3, 4, 5, 6, 8, 10]) {
      const base = pointOnSide(site.point, site.side, distance);
      const lower = pointOnSide(base, opposite[site.side], 1);
      const upper = { ...pointOnSide(base, site.side, 1), elevationM };
      if (projectedBeltOverlap(site.point, lower, projected)) continue;
      const shaft = rectAround(base, 1.3);
      const stub = segmentBox(site.point, lower, LANE_CLEARANCE);
      const blocked = geometry.blockers.some((obstacle) => {
        if (obstacle.floor !== floor || obstacle.id === site.owner) return false;
        const low = obstacle.elevationM ?? 0;
        const high = obstacle.throughElevationM ?? obstacle.elevationM ?? Infinity;
        return (low <= elevationM && high >= baseElevationM && overlaps(shaft, obstacle)) ||
          (blocksElevation(obstacle, baseElevationM) && overlaps(stub, obstacle));
      });
      if (blocked) continue;
      const id = nextId();
      geometry.devices.push({ id, kind: "riser", itemId: network.itemId, baseElevationM, point: { ...base, elevationM } });
      geometry.blockers.push({ id, floor, elevationM: baseElevationM, throughElevationM: elevationM, ...rectAround(base, 1) });
      if (sending && !samePoint(site.point, lower)) emitSegment(site.point, lower, "belt");
      emitSegment(sending ? lower : upper, sending ? upper : lower, "lift");
      if (!sending && !samePoint(site.point, lower)) emitSegment(lower, site.point, "belt");
      return { point: upper, owner: id, side: site.side };
    }
    throw new FloorClearanceError("A raised belt needs space for its conveyor lift and ground connector.");
  };
  if (from.point.floor === to.point.floor) {
    const elevationM = geometry.elevationM;
    const a = elevationM ? elevateSocket(from, true, elevationM) : from;
    const b = elevationM ? elevateSocket(to, false, elevationM) : to;
    try {
      recordPath(a, b, through);
    } catch (error) {
      if (!connection.mayRaise || fluid || input.currentTier < 1 || through.length) throw error;
      const { blockers, devices, segments } = geometry;
      const counts = [blockers.length, devices.length, segments.length];
      for (const height of [4, 8, 12].filter((value) =>
        value > (elevationM ?? 0) && value + 4 <= (input.floorHeightM ?? 16))) {
        try {
          geometry.elevationM = height;
          recordPath(elevateSocket(a, true, height), elevateSocket(b, false, height), []);
          return;
        } catch {
          [blockers.length, devices.length, segments.length] = counts;
        } finally {
          geometry.elevationM = elevationM;
        }
      }
      throw error;
    }
    return;
  }
  if (fluid) throw Error("This pipe needs a riser between floors. Pipe risers are not supported by the belt lift planner.");
  if (input.currentTier < 1) throw Error("A conveyor lift is needed here. Conveyor lifts require Tier 1.");
  if (!Number.isFinite(input.floorHeightM ?? 16) || (input.floorHeightM ?? 16) < 4 || (input.floorHeightM ?? 16) > 48) {
    throw Error("Configure a supported height from 4 to 48 m for this floor-to-floor link.");
  }
  const sourceFloor = from.point.floor;
  const destinationFloor = to.point.floor;
  const lift = input.lifts?.find(({ id, fromFloor, toFloor }) => !geometry.usedLifts.has(id) && (
    (fromFloor === sourceFloor && toFloor === destinationFloor) ||
    (fromFloor === destinationFloor && toFloor === sourceFloor)
  ));
  if (!lift || Math.abs(destinationFloor - sourceFloor) !== 1) {
    throw Error("Place an available conveyor lift between these adjacent floors.");
  }
  let visitedDestination = false;
  for (const point of through) {
    if (point.floor === destinationFloor) visitedDestination = true;
    if (point.floor === sourceFloor && visitedDestination) {
      throw Error("Put bus waypoints in the order the belt travels between floors.");
    }
  }
  const entry = { x: lift.x, y: lift.y, floor: sourceFloor };
  const exit = { x: lift.x, y: lift.y, floor: destinationFloor };
  recordPath(from, { point: entry, side: "west", owner: `lift:${lift.id}` }, through.filter((point) => point.floor === sourceFloor));
  emitSegment(entry, exit, "lift");
  recordPath({ point: exit, side: "east", owner: `lift:${lift.id}` }, to, through.filter((point) => point.floor === destinationFloor));
  geometry.usedLifts.add(lift.id);
}

function initialGeometry(input: FloorRoutingInput): RoutingGeometry {
  const geometry: RoutingGeometry = {
    blockers: input.machines.map(machineBox), devices: [], segments: [],
    usedLifts: new Set(), remainingSearch: 45_000, bankFootprints: bankFootprints(input.machines, input.floorGroups ?? []),
  };
  for (const lift of input.lifts ?? []) {
    for (const floor of [lift.fromFloor, lift.toFloor]) {
      geometry.blockers.push({
        id: `lift:${lift.id}`, floor,
        ...rectAround({ x: lift.x, y: lift.y, floor }, FLOOR_LIFT_HALF_WIDTH_M),
      });
    }
  }
  return geometry;
}

/** Route the supported steady-state layouts. An item network commits its
 * entire physical route or reports a finding. No dangling partial network
 * is shown as routed. A failed item's path doesn't reserve space for the
 * other items. */
export function routeFloor(input: FloorRoutingInput): FloorRoutingResult {
  const networks = itemNetworks(input.graph);
  const { result, clearanceFailure } = routeFloorInOrder(input, networks);
  if (!clearanceFailure || input.strategy === "balanced") return result;

  // Reserve boundary mouths before retrying either short transfers or the
  // finished-product inputs. Those inputs often have fewer places to reach
  // their slots than a supply trunk spanning several banks.
  const nodes = new Map(input.graph.nodes.map((node) => [node.nodeKey, node]));
  const rates = new Map<string, number>();
  for (const { itemId, ipm } of input.graph.edges) rates.set(itemId, (rates.get(itemId) ?? 0) + ipm);
  const jobs = networks.map((network) => {
    const members = [...network.nodeKeys].map((key) => nodes.get(key));
    const recipes = members.filter(isRecipe);
    const boundary = members.some((node) => node?.kind === "raw" || node?.kind === "import");
    const feedsTarget = recipes.length > 1 && recipes.some(({ isTarget }) => isTarget);
    return { network, boundary, feedsTarget, priority: recipes.length === 2 ? 0 : recipes.length > 2 ? 1 : 2,
      rate: rates.get(network.itemId) ?? 0 };
  });
  const boundariesFirst = (a: typeof jobs[number], b: typeof jobs[number]) => Number(b.boundary) - Number(a.boundary);
  const localFirst = [...jobs].sort((a, b) => boundariesFirst(a, b) || a.priority - b.priority).map(({ network }) => network);
  const targetFirst = [...jobs].sort((a, b) => boundariesFirst(a, b) || Number(b.feedsTarget) - Number(a.feedsTarget) || b.rate - a.rate)
    .map(({ network }) => network);
  const lowerCapacity = floorCarriers(input, false).at(-2)?.capacity;
  const alternatives = [{ order: localFirst }, { order: targetFirst },
    ...(lowerCapacity && jobs.some(({ rate }) => rate > lowerCapacity) ? [{ order: targetFirst, preferredCapacity: lowerCapacity }] : [])];
  const tried: { order: ItemComponent[]; preferredCapacity?: number }[] = [{ order: networks }];
  let best = result;
  for (const alternative of alternatives) {
    const { order, preferredCapacity } = alternative;
    if (tried.some((earlier) => earlier.preferredCapacity === preferredCapacity &&
      earlier.order.every((network, index) => network === order[index]))) continue;
    tried.push(alternative);
    const retry = routeFloorInOrder(input, order, preferredCapacity).result;
    if (retry.issues.length === 0) return retry;
    if (retry.issues.length >= best.issues.length) continue;
    const remaining = [...result.issues];
    const improves = retry.issues.every((issue) => {
      const existing = remaining.findIndex(({ itemId, message }) => itemId === issue.itemId && message === issue.message);
      if (existing < 0) return false;
      remaining.splice(existing, 1);
      return true;
    });
    if (improves) best = retry;
  }
  return best;
}

function routeFloorInOrder(input: FloorRoutingInput, networks: readonly ItemComponent[], preferredCapacity?: number) {
  const geometry = initialGeometry(input);
  const issues: FloorRoutingIssue[] = [];
  let clearanceFailure = false;
  const nodes = new Map(input.graph.nodes.map((node) => [node.nodeKey, node]));
  const machines = new Map<string, FloorMachine[]>();
  const groups = new Map(input.floorGroups?.flatMap((group) => group.machineIds.map((id) => [id, group] as const)));
  for (const machine of input.machines) {
    const bank = machines.get(machine.nodeKey) ?? [];
    bank.push(machine);
    machines.set(machine.nodeKey, bank);
  }
  let sequence = 0;
  const nextId = () => `floor-route-${sequence++}`;
  const checkpoint = () => ({
    blockers: geometry.blockers.length, devices: geometry.devices.length, segments: geometry.segments.length,
    lifts: new Set(geometry.usedLifts),
  });
  const rollback = (saved: ReturnType<typeof checkpoint>) => {
    geometry.blockers.length = saved.blockers;
    geometry.devices.length = saved.devices;
    geometry.segments.length = saved.segments;
    geometry.usedLifts = new Set(saved.lifts);
  };

  for (const { itemId, itemName, nodeKeys } of networks) {
    const issue = (message: string) => issues.push({ itemId, itemName, message });
    const undo = checkpoint();
    const fluid = input.fluidItemIds.has(itemId);
    const manifold = !fluid && input.strategy !== "balanced";
    const carriers = floorCarriers(input, fluid);
    const fastestCapacity = carriers.at(-1)?.capacity;
    try {
      const network = { itemId, itemName, ...makeNetwork(itemId, nodeKeys, nodes, machines) };
      if (![...network.from, ...network.to].some((port) => port.site)) {
        if ([...nodeKeys].some((key) => isRecipe(nodes.get(key)))) {
          throw Error("This item has no usable machine ports on the floor. Choose a blueprint with confirmed connection faces.");
        }
        continue;
      }
      if (!network.from.length || !network.to.length) continue;
      if (!fastestCapacity) throw Error(fluid ? "No pipe tier is unlocked." : "No belt tier is unlocked.");
      const physicalPorts = [...network.from, ...network.to].filter(({ site }) => site);
      if (physicalPorts.some(({ rate }) => rate > fastestCapacity + RATE_EPS)) {
        throw Error(`One machine port needs more than the fastest unlocked ${fluid ? "pipe" : "belt"} carries. Add machines or lower the clock.`);
      }
      // A faster tier can combine too many ports into one run. A retry may
      // partition the same throughput into smaller carriers when each socket fits.
      const capacity = manifold && preferredCapacity && physicalPorts.every(({ rate }) => rate <= preferredCapacity + RATE_EPS)
        ? preferredCapacity : fastestCapacity;
      const record = (laneId: string, connections: FlowConnection[]) => {
        for (const connection of connections) {
          const carrier = carriers.find(({ capacity: limit }) => connection.rate <= limit + RATE_EPS);
          if (!carrier) throw Error("A combined trunk exceeds the fastest available carrier.");
          recordConnection(connection, network, carrier, laneId, fluid, geometry, input, nextId);
        }
      };
      const routeLane = (lane: Lane, intake?: ManifoldBoundary, output?: ManifoldBoundary) => {
        if (lane.from.length + lane.to.length > MAX_PORTS_PER_LANE) {
          throw Error("This line has too many machine ports for automatic aisle routing. Use smaller, independent banks.");
        }
        const laneId = nextId();
        record(laneId, manifold
          ? materializeManifold(network, lane, geometry, input.currentTier, nextId, groups, intake, output)
          : materializeLane(network, lane, geometry, fluid, capacity, input.currentTier, nextId));
      };
      const tryLane = (lane: Lane) => {
        const saved = checkpoint();
        try {
          routeLane(lane);
          return true;
        } catch {
          rollback(saved);
          return false;
        }
      };
      let lanes: Lane[] = [];
      let sharedBoundary = false;
      try {
        lanes = manifold
          ? manifoldLanes(network.from, network.to, capacity, groups)
          : partitionLanes(network.from, network.to, capacity, !fluid && input.currentTier === 0,
            (input.busWaypoints?.[itemId]?.length ?? 0) > 0);
        const intakes = manifold ? manifoldBoundaries(lanes, groups, true) : undefined;
        const outputs = manifold ? manifoldBoundaries(lanes, groups, false) : undefined;
        sharedBoundary = Boolean(intakes?.size || outputs?.size);
        const ordered = new Set([...(intakes?.keys() ?? []), ...(outputs?.keys() ?? []), ...lanes]);
        for (const lane of ordered) routeLane(lane, intakes?.get(lane), outputs?.get(lane));
      } catch (error) {
        // A user-defined bus has a specific shared course. Don't silently
        // replace it with a different aisle or independent entrance belts.
        if (input.busWaypoints?.[itemId]?.length) throw error;
        if (manifold) {
          rollback(undo);
          if (sharedBoundary) {
            let missing = 0;
            for (const lane of lanes) {
              if (tryLane(lane)) continue;
              const separate = boundaryLanes(lane.from, lane.to, capacity, true) ?? [];
              if (separate.length < 2) {
                missing += sumRates(lane.from);
                continue;
              }
              for (const feeder of separate) {
                if (!tryLane(feeder)) missing += sumRates(feeder.from);
              }
            }
            issue("The shared floor edge has insufficient clearance. The lanes use separate boundary ports.");
            if (missing > RATE_EPS) {
              clearanceFailure = true;
              issue(`${Number(missing.toFixed(3))}/min still needs a clear route at the floor boundary.`);
            }
          } else {
            if (network.from.length < 2 || network.to.length < 2 ||
              [...network.from, ...network.to].some(({ site }) => !site)) throw error;
            try {
              const trunks = materializeTopUp(network, geometry, input.currentTier, capacity, nextId, groups);
              for (const connections of trunks) record(nextId(), connections);
            } catch (topUpError) {
              rollback(undo);
              try {
                const trunks = materializeTransferManifold(network, geometry, input.currentTier, capacity, nextId, groups);
                for (const connections of trunks) record(nextId(), connections);
              } catch (transferError) {
                const floors = new Set([...network.from, ...network.to].map(({ preferredFloor }) => preferredFloor));
                const failures = [error, topUpError, transferError];
                let raised = false;
                if (input.currentTier >= 1 && floors.size === 1) {
                  // Test parallel track positions before adding another level.
                  // The collector and distributor move as complete rows so
                  // their inline devices and branches stay on their sockets.
                  const tracks = [[6, 6], [12, 10], [12, 9], [6, 9], [9, 9], [5, 5], [6, 8], [5, 8], [4, 8], [9, 6], [8, 8]];
                  const courses = [4, 8].filter((height) => height + 4 <= (input.floorHeightM ?? 16))
                    .flatMap((height) => tracks.map(([collector, distributor]) => ({ height, collector, distributor })));
                  for (const { height, collector, distributor } of courses) {
                    rollback(undo);
                    geometry.elevationM = height;
                    geometry.raisedSetbacks = { collector, distributor };
                    try {
                      if (lanes.length) {
                        for (const lane of lanes) routeLane(lane);
                      } else {
                        const trunks = materializeTransferManifold(network, geometry, input.currentTier, capacity, nextId, groups);
                        for (const connections of trunks) record(nextId(), connections);
                      }
                      raised = true;
                      break;
                    } catch (elevationError) {
                      failures.push(elevationError);
                    } finally {
                      geometry.elevationM = undefined;
                      geometry.raisedSetbacks = undefined;
                    }
                  }
                }
                if (!raised) {
                  const findings = failures.flatMap((cause) => cause instanceof Error ? [cause.message] : []);
                  const failure = failures.some((cause) => cause instanceof FloorClearanceError) ? FloorClearanceError : Error;
                  throw new failure([...new Set(findings)].join(" "));
                }
              }
            }
          }
        } else {
          const independent = boundaryLanes(network.from, network.to, capacity, true);
          if (!independent || independent.length <= lanes.length) throw error;
          rollback(undo);
          lanes = independent;
          for (const lane of lanes) routeLane(lane);
        }
      }
      const short = Array.from(nodeKeys).map((key) => nodes.get(key)).find((node) =>
        node?.kind === "raw" ? node.ipm > node.claimedSupplyIpm + RATE_EPS :
          node?.kind === "import" && node.unassignedIpm > RATE_EPS);
      if (short) issue("The route is sized for the planned input. Part of that input still needs a resource claim or supplier.");
      if (input.currentTier === 0 && lanes.length > 1 &&
          [...network.from, ...network.to].some((port) => !port.site)) {
        issue("Provide a separate feeder or storage lane at each boundary marker. Splitters and mergers unlock in Tier 1.");
      }
      if (fluid && geometry.segments.length > undo.segments) {
        issue("Pipe marks cover the planned rate. Verify head lift, pump locations and fluid balance on the floor.");
      }
    } catch (error) {
      rollback(undo);
      clearanceFailure ||= error instanceof FloorClearanceError;
      issue(error instanceof Error ? error.message : "A physical route could not be verified.");
    }
  }
  return { result: { segments: geometry.segments, devices: geometry.devices, issues }, clearanceFailure };
}
