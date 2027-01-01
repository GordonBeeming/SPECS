export interface BalancerPoint {
  x: number;
  y: number;
}

export type BalancerDeviceKind = "input" | "output" | "splitter" | "merger";
type Face = "west" | "east" | "north" | "south";

export interface BalancerDevice extends BalancerPoint {
  id: string;
  label: string;
  kind: BalancerDeviceKind;
}

export interface BalancerSegment {
  id: string;
  from: string;
  to: string;
  fromFace: Face;
  toFace: Face;
  points: readonly BalancerPoint[];
  /** Steady-state rate as a fraction of the total fresh feed into this balancer. */
  rateFraction: number;
  feedback?: true;
}

export interface BalancerCrossing extends BalancerPoint {
  segmentIds: readonly [string, string];
}

export interface BalancerPreset {
  id: string;
  label: string;
  inputCount: number;
  outputCount: number;
  minimumTier: number;
  widthM: number;
  depthM: number;
  devices: readonly BalancerDevice[];
  segments: readonly BalancerSegment[];
  /** Multiply total fresh feed by this to size the highest-rate segment. */
  requiredBeltRateFactor: number;
  /** Schematic intersections are separate tracks, not joins. */
  crossings: readonly BalancerCrossing[];
  /** Parallel runs in the schematic that need separate aisles or elevations. */
  sharedAisles: readonly BalancerCrossing[];
  notes: readonly string[];
}

export const BALANCER_SOURCES = {
  balancer: "https://satisfactory.wiki.gg/wiki/Balancer",
  manifold: "https://satisfactory.wiki.gg/wiki/Manifold",
  primeSplitters: "https://satisfactory.wiki.gg/wiki/Tutorial:Prime_splitter_arrays",
  communityExamples: "https://satisfactory-calculator.com/en/balancers",
} as const;

interface PortEndpoint {
  at: BalancerDevice;
  face: Face;
}
interface Wire {
  from: PortEndpoint;
  to: PortEndpoint;
  rate: number;
  feedback?: true;
}
type Branches = readonly [Face, Face] | readonly [Face, Face, Face];
const SPLIT_FACES: Branches = ["north", "east", "south"];
const HALF_DEVICE_M = 2;
const LEAD_M = 6;
const ROW_M = 8;
const COLUMN_M = 16;
const FRINGE_M = 8;
const BLUEPRINT_COUNTS = [1, 2, 3, 4, 5, 6] as const;

function branchFaces(length: number): Branches {
  return length === 2 ? ["east", "south"] : SPLIT_FACES;
}

function facePoint(at: BalancerPoint, face: Face, offset: number): BalancerPoint {
  switch (face) {
    case "west": return { x: at.x - offset, y: at.y };
    case "east": return { x: at.x + offset, y: at.y };
    case "north": return { x: at.x, y: at.y - offset };
    case "south": return { x: at.x, y: at.y + offset };
  }
}

function simplify(points: readonly BalancerPoint[]): BalancerPoint[] {
  const result: BalancerPoint[] = [];
  for (const point of points) {
    const last = result.at(-1);
    const before = result.at(-2);
    if (last && last.x === point.x && last.y === point.y) continue;
    if (last && before && (
      (last.x === before.x && point.x === last.x && (point.y - last.y) * (last.y - before.y) > 0) ||
      (last.y === before.y && point.y === last.y && (point.x - last.x) * (last.x - before.x) > 0)
    )) result.pop();
    result.push(point);
  }
  return result;
}

function legBody(a: BalancerPoint, b: BalancerPoint, device: BalancerDevice): boolean {
  const [left, right] = [Math.min(a.x, b.x), Math.max(a.x, b.x)];
  const [top, bottom] = [Math.min(a.y, b.y), Math.max(a.y, b.y)];
  return left < device.x + HALF_DEVICE_M + 1 && right > device.x - HALF_DEVICE_M - 1 &&
    top < device.y + HALF_DEVICE_M + 1 && bottom > device.y - HALF_DEVICE_M - 1;
}

/** Route the diagram around device envelopes on 4 m aisles. Tracks are
 * allowed to cross in plan view. The crossings are surfaced separately
 * so the builder can route them on different belt elevations. */
function parallelOverlap(a: BalancerPoint, b: BalancerPoint, c: BalancerPoint, d: BalancerPoint): BalancerPoint | null {
  if (a.y === b.y && c.y === d.y && Math.abs(a.y - c.y) < 2) {
    const start = Math.max(Math.min(a.x, b.x), Math.min(c.x, d.x));
    const end = Math.min(Math.max(a.x, b.x), Math.max(c.x, d.x));
    if (start < end) return { x: (start + end) / 2, y: (a.y + c.y) / 2 };
  }
  if (a.x === b.x && c.x === d.x && Math.abs(a.x - c.x) < 2) {
    const start = Math.max(Math.min(a.y, b.y), Math.min(c.y, d.y));
    const end = Math.min(Math.max(a.y, b.y), Math.max(c.y, d.y));
    if (start < end) return { x: (a.x + c.x) / 2, y: (start + end) / 2 };
  }
  return null;
}

function trackOverlaps(a: readonly BalancerPoint[], b: readonly BalancerPoint[]): BalancerPoint[] {
  const overlaps: BalancerPoint[] = [];
  for (let i = 1; i < a.length; i++) {
    for (let j = 1; j < b.length; j++) {
      const point = parallelOverlap(a[i - 1], a[i], b[j - 1], b[j]);
      if (point) overlaps.push(point);
    }
  }
  return overlaps;
}

function wirePath(
  wire: Wire,
  devices: readonly BalancerDevice[],
  placedSegments: readonly BalancerSegment[],
  index: number,
): BalancerPoint[] {
  const start = facePoint(wire.from.at, wire.from.face, HALF_DEVICE_M);
  const end = facePoint(wire.to.at, wire.to.face, HALF_DEVICE_M);
  const a = facePoint(start, wire.from.face, LEAD_M);
  const b = facePoint(end, wire.to.face, LEAD_M);
  const midX = Math.round((a.x + b.x) / 8) * 4;
  const midY = Math.round((a.y + b.y) / 8) * 4;
  const lowY = Math.min(...devices.map((device) => device.y)) - FRINGE_M;
  const highY = Math.max(...devices.map((device) => device.y)) + FRINGE_M;
  const offsets = [0, 4, -4, 8, -8, 12, -12, 16, -16, 20, -20];
  const candidates: BalancerPoint[][] = [];
  for (const offset of offsets) {
    const x = midX + offset;
    const y = midY + offset;
    candidates.push([a, { x, y: a.y }, { x, y: b.y }, b]);
    candidates.push([a, { x: a.x, y }, { x: b.x, y }, b]);
  }
  for (const y of [lowY - index * 4, highY + index * 4]) {
    for (const offset of [4, 8, -4, -8, 12, -12]) {
      const xa = a.x + offset;
      const xb = b.x - offset;
      candidates.push([a, { x: xa, y: a.y }, { x: xa, y }, { x: xb, y }, { x: xb, y: b.y }, b]);
    }
  }
  if (wire.feedback) candidates.reverse();
  let fallback: BalancerPoint[] = [];
  let lowestOverlap = Infinity;
  for (const candidate of candidates) {
    if (candidate.some((point, i) => i > 0 && devices.some((device) => legBody(candidate[i - 1], point, device)))) continue;
    const path = simplify([start, ...candidate, end]);
    const viable = path.every((point, i) => {
      if (i === 0) return true;
      const prev = path[i - 1];
      const before = path[i - 2];
      if (Math.abs(point.x - prev.x) + Math.abs(point.y - prev.y) < 4) return false;
      return !before ||
        (prev.x - before.x) * (point.x - prev.x) + (prev.y - before.y) * (point.y - prev.y) >= 0;
    });
    if (!viable) continue;
    const overlapCount = placedSegments.reduce((total, segment) => total + trackOverlaps(path, segment.points).length, 0);
    if (overlapCount === 0) return path;
    if (overlapCount < lowestOverlap) {
      fallback = path;
      lowestOverlap = overlapCount;
    }
  }
  // Keep endpoints in the wiring instructions when every candidate
  // crosses a device. If the only issue is a shared track, display it
  // explicitly as an aisle requiring a separate elevation or detour.
  return fallback;
}

function intersections(segments: readonly BalancerSegment[]): BalancerCrossing[] {
  const horizontals: Array<{ x1: number; x2: number; y: number; id: string; from: string; to: string }> = [];
  const verticals: Array<{ y1: number; y2: number; x: number; id: string; from: string; to: string }> = [];
  for (const segment of segments) {
    for (let i = 1; i < segment.points.length; i++) {
      const a = segment.points[i - 1];
      const b = segment.points[i];
      const wire = { id: segment.id, from: segment.from, to: segment.to };
      if (a.y === b.y) horizontals.push({ x1: Math.min(a.x, b.x), x2: Math.max(a.x, b.x), y: a.y, ...wire });
      else verticals.push({ y1: Math.min(a.y, b.y), y2: Math.max(a.y, b.y), x: a.x, ...wire });
    }
  }
  const found: BalancerCrossing[] = [];
  const seen = new Set<string>();
  for (const horizontal of horizontals) {
    for (const vertical of verticals) {
      if (horizontal.id === vertical.id) continue;
      if (vertical.x > horizontal.x1 && vertical.x < horizontal.x2 &&
          horizontal.y > vertical.y1 && horizontal.y < vertical.y2) {
        const key = `${vertical.x},${horizontal.y},${horizontal.id},${vertical.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        found.push({ x: vertical.x, y: horizontal.y, segmentIds: [horizontal.id, vertical.id] });
      }
    }
  }
  return found;
}

function centerRow(rows: readonly number[]): number {
  return (rows[0] + rows[rows.length - 1]) / 2;
}

function buildPreset(inputCount: number, outputCount: number): BalancerPreset {
  const devices: BalancerDevice[] = [];
  const wires: Wire[] = [];
  const freshRate = 1 / inputCount;
  const laneRate = freshRate / outputCount;
  const fifth = outputCount === 5;
  const physicalOutlets = fifth ? 6 : outputCount;
  const splitLevels = physicalOutlets <= 1 ? 0 : physicalOutlets <= 3 ? 1 : 2;
  const mergeLevels = inputCount <= 1 ? 0 : inputCount <= 3 ? 1 : 2;
  const splitOrigin = fifth ? 2 * COLUMN_M : COLUMN_M;
  const mergeOrigin = splitOrigin + (splitLevels + 2) * COLUMN_M;
  const outputX = mergeOrigin + mergeLevels * COLUMN_M;
  const columns = Array.from({ length: outputCount }, () => [] as PortEndpoint[]);
  const add = (kind: BalancerDeviceKind, x: number, y: number, label?: string): BalancerDevice => {
    const device = { id: `device-${devices.length + 1}`, label: label ?? kind, kind, x, y };
    devices.push(device);
    return device;
  };
  const connect = (from: PortEndpoint, to: PortEndpoint, rate: number, feedback?: true) => {
    wires.push({ from, to, rate, feedback });
  };
  const port = (at: BalancerDevice, face: Face): PortEndpoint => ({ at, face });

  for (let input = 0; input < inputCount; input++) {
    const rows = Array.from({ length: physicalOutlets }, (_, lane) => ROW_M * (input * (physicalOutlets + 1) + lane));
    const inputRow = centerRow(rows);
    const source = add("input", 0, inputRow, `Input ${input + 1}`);
    let feed = port(source, "east");
    let returnPort: PortEndpoint | undefined;
    if (fifth) {
      const merger = add("merger", COLUMN_M, inputRow, "Feedback merger");
      connect(feed, port(merger, "west"), freshRate);
      feed = port(merger, "east");
      returnPort = port(merger, "north");
    }
    const split = (from: PortEndpoint, range: number[], level: number): PortEndpoint[] => {
      if (range.length === 1) return [from];
      const branches = range.length % 2 === 0 ? 2 : 3;
      const size = range.length / branches;
      const fan = add("splitter", splitOrigin + level * COLUMN_M, centerRow(range),
        `${branches}-way split`);
      connect(from, port(fan, "west"), range.length * laneRate);
      return Array.from({ length: branches }, (_, i) =>
        split(port(fan, branchFaces(branches)[i]), range.slice(i * size, (i + 1) * size), level + 1),
      ).flat();
    };
    const outlets = split(feed, rows, 0);
    for (let output = 0; output < outputCount; output++) columns[output].push(outlets[output]);
    if (returnPort) connect(outlets[outputCount], returnPort, laneRate, true);
  }

  for (let output = 0; output < outputCount; output++) {
    const rows = Array.from({ length: inputCount }, (_, lane) => ROW_M * (output * (inputCount + 1) + lane));
    const out = add("output", outputX, centerRow(rows), `Output ${output + 1}`);
    const group = columns[output];
    let merged: PortEndpoint;
    if (group.length === 1) {
      merged = group[0];
    } else if (group.length <= 3) {
      const merger = add("merger", mergeOrigin, centerRow(rows), `${group.length}-way merge`);
      group.forEach((from, i) => connect(from, port(merger, i === 0 ? "west" : i === 1 ? "north" : "south"), laneRate));
      merged = port(merger, "east");
    } else {
      const groups = [group.slice(0, 3), group.slice(3)];
      const final = add("merger", mergeOrigin + COLUMN_M, centerRow(rows), "Final merge");
      groups.forEach((sources, groupIndex) => {
        const face = groupIndex === 0 ? "west" : "south";
        if (sources.length === 1) {
          connect(sources[0], port(final, face), laneRate);
          return;
        }
        const feeder = add("merger", mergeOrigin, centerRow(rows.slice(groupIndex * 3, (groupIndex + 1) * 3)),
          `${sources.length}-way feeder merge`);
        sources.forEach((from, i) =>
          connect(from, port(feeder, i === 0 ? "west" : i === 1 ? "north" : "south"), laneRate));
        connect(port(feeder, "east"), port(final, face), sources.length * laneRate);
      });
      merged = port(final, "east");
    }
    connect(merged, port(out, "west"), 1 / outputCount);
  }

  const segments: BalancerSegment[] = [];
  wires.forEach((wire, index) => segments.push({
    id: `track-${index + 1}`,
    from: wire.from.at.id,
    to: wire.to.at.id,
    fromFace: wire.from.face,
    toFace: wire.to.face,
    points: wirePath(wire, devices, segments, index),
    rateFraction: wire.rate,
    ...(wire.feedback ? { feedback: true } : {}),
  }));
  // Give a blocked aisle another pass once the rest of the wire positions
  // are known. Preserve the prior trace when there is no local improvement.
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index];
    const other = segments.filter((_, i) => i !== index);
    const previous = other.reduce((sum, wire) => sum + trackOverlaps(segment.points, wire.points).length, 0);
    if (segment.points.length && previous === 0) continue;
    const candidate = wirePath(wires[index], devices, other, index);
    if (!candidate.length) continue;
    const current = other.reduce((sum, wire) => sum + trackOverlaps(candidate, wire.points).length, 0);
    if (!segment.points.length || current < previous) segments[index] = { ...segment, points: candidate };
  }
  const corners = [...segments.flatMap((segment) => segment.points), ...devices];
  const minX = Math.min(...corners.map(({ x }) => x)) - FRINGE_M;
  const minY = Math.min(...corners.map(({ y }) => y)) - FRINGE_M;
  const normalize = <P extends BalancerPoint>(point: P): P => ({ ...point, x: point.x - minX, y: point.y - minY });
  const paddedSegments = segments.map((segment) => ({ ...segment, points: segment.points.map(normalize) }));
  const crossings = intersections(paddedSegments);
  const sharedAisles = paddedSegments.flatMap((segment, index) =>
    paddedSegments.slice(index + 1).flatMap((other) =>
      trackOverlaps(segment.points, other.points).map<BalancerCrossing>((point) => ({
        ...point, segmentIds: [segment.id, other.id],
      })),
    ),
  );
  const requiredBeltRateFactor = Math.max(...wires.map((wire) => wire.rate));

  return {
    id: `${inputCount}-to-${outputCount}`,
    label: `${inputCount} → ${outputCount} balancer`,
    inputCount,
    outputCount,
    minimumTier: inputCount === 1 && outputCount === 1 ? 0 : 1,
    widthM: Math.ceil((Math.max(...corners.map(({ x }) => x)) - minX + FRINGE_M) / 8) * 8,
    depthM: Math.ceil((Math.max(...corners.map(({ y }) => y)) - minY + FRINGE_M) / 8) * 8,
    devices: devices.map(normalize),
    segments: paddedSegments,
    requiredBeltRateFactor,
    crossings,
    sharedAisles,
    notes: [
      "Feed the inputs evenly with one item type. Outputs must accept the full planned rate to maintain this split.",
      ...(outputCount > 1 ?
        ["Split each input before merging one branch from every input into each output. This avoids forcing all feeds down one trunk."] :
        ["Merge the feeders into one output. The final belt must carry the sum of all feeds."]),
      ...(fifth ? ["Return the sixth branch from each input to its upstream merger. The feed into that splitter must carry 120% of one input."] : []),
      ...(crossings.length > 0 ? ["Where tracks cross, run one over the other at a separate belt elevation. A crossing is not a merger."] : []),
      ...(sharedAisles.length > 0 ? ["The marked shared aisles need separate elevations or a wider route. Both wires stay independent."] : []),
      ...(segments.some((segment) => segment.points.length === 0) ?
        ["Tracks without drawn paths still list both endpoints. They need an aisle route before construction."] : []),
      "Place belt poles or supports along long runs. This is a wiring schematic, with on-site bend and height checks before building.",
    ],
  };
}

const catalog = BLUEPRINT_COUNTS.flatMap((inputCount) =>
  BLUEPRINT_COUNTS.map((outputCount) => buildPreset(inputCount, outputCount)),
);

export const BALANCER_PRESETS: readonly BalancerPreset[] = catalog;

export function getBalancerPreset(inputCount: number, outputCount: number): BalancerPreset | undefined {
  return catalog.find((preset) => preset.inputCount === inputCount && preset.outputCount === outputCount);
}
