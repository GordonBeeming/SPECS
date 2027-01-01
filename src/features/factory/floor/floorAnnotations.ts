import type { FloorCoordinate } from "./selection";

export interface FloorLabelBox extends FloorCoordinate {
  width: number;
  height: number;
}

export interface FloorLabelCandidate {
  id: string;
  text: string;
  anchor: FloorCoordinate;
  width: number;
  height: number;
  options: readonly FloorLabelBox[];
}

const CELL_SIZE = 32;
const MAX_BOX_CELLS = 64;

function valid(box: FloorLabelBox): boolean {
  return box.width > 0 && box.height > 0 &&
    [box.x, box.y, box.x + box.width, box.y + box.height].every(Number.isFinite);
}

function overlaps(a: FloorLabelBox, b: FloorLabelBox): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width &&
    a.y < b.y + b.height && b.y < a.y + a.height;
}

function contains(outer: FloorLabelBox, inner: FloorLabelBox): boolean {
  return inner.x >= outer.x && inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width && inner.y + inner.height <= outer.y + outer.height;
}

function cellsFor(box: FloorLabelBox): string[] | null {
  const left = Math.floor(box.x / CELL_SIZE);
  const top = Math.floor(box.y / CELL_SIZE);
  const right = Math.floor((box.x + box.width) / CELL_SIZE);
  const bottom = Math.floor((box.y + box.height) / CELL_SIZE);
  if (![left, top, right, bottom].every(Number.isSafeInteger) ||
    (right - left + 1) * (bottom - top + 1) > MAX_BOX_CELLS) return null;

  const cells: string[] = [];
  for (let y = top; y <= bottom; y++) {
    for (let x = left; x <= right; x++) cells.push(`${x},${y}`);
  }
  return cells;
}

/** Use the first unobstructed option for each label, in caller priority order. */
export function placeFloorLabels<Candidate extends FloorLabelCandidate>(
  candidates: readonly Candidate[],
  obstacles: readonly FloorLabelBox[],
  bounds: FloorLabelBox,
): Array<{ candidate: Candidate; box: FloorLabelBox }> {
  if (!valid(bounds) || !candidates.length) return [];

  const occupied: FloorLabelBox[] = [];
  const largeBoxes: FloorLabelBox[] = [];
  const byCell = new Map<string, FloorLabelBox[]>();
  const reserve = (box: FloorLabelBox) => {
    occupied.push(box);
    const cells = cellsFor(box);
    if (!cells) {
      largeBoxes.push(box);
      return;
    }
    for (const cell of cells) {
      const boxes = byCell.get(cell);
      if (boxes) boxes.push(box);
      else byCell.set(cell, [box]);
    }
  };
  const isClear = (box: FloorLabelBox) => {
    const collision = (other: FloorLabelBox) => overlaps(box, other);
    const cells = cellsFor(box);
    if (!cells) return !occupied.some(collision);
    return !largeBoxes.some(collision) && cells.every((cell) => !byCell.get(cell)?.some(collision));
  };

  for (const obstacle of obstacles) {
    if (valid(obstacle) && overlaps(bounds, obstacle)) reserve(obstacle);
  }

  const placed: Array<{ candidate: Candidate; box: FloorLabelBox }> = [];
  for (const candidate of candidates) {
    const box = candidate.options.find((option) => valid(option) && contains(bounds, option) && isClear(option));
    if (!box) continue;
    reserve(box);
    placed.push({ candidate, box });
  }
  return placed;
}
