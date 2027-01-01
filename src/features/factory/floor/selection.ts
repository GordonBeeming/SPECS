import type { FloorMachine } from "./routing";

export interface FloorCoordinate { x: number; y: number }

export function selectionBounds(start: FloorCoordinate, end: FloorCoordinate) {
  return {
    x: Math.min(start.x, end.x),
    y: Math.min(start.y, end.y),
    width: Math.abs(start.x - end.x),
    height: Math.abs(start.y - end.y),
  };
}

export function machinesInMarquee(machines: readonly FloorMachine[], start: FloorCoordinate, end: FloorCoordinate) {
  const bounds = selectionBounds(start, end);
  if (!bounds.width || !bounds.height) return [];
  return machines.filter((machine) => intersects(machine, bounds)).map(({ id }) => id);
}

function intersects(a: Pick<FloorMachine, "width" | "depth" | "x" | "y">, b: FloorCoordinate & { width: number; height: number }) {
  return a.x < b.x + b.width && a.x + a.width > b.x &&
    a.y < b.y + b.height && a.y + a.depth > b.y;
}

export function translateSelection<T extends FloorMachine>(
  machines: readonly T[], ids: readonly string[], offset: FloorCoordinate, destination: number,
): T[] | null {
  const selected = new Set(ids);
  const moving = machines.filter(({ id }) => selected.has(id)).map((machine) => ({
    ...machine,
    x: machine.x + Math.round(offset.x),
    y: machine.y + Math.round(offset.y),
    floor: destination,
  }));
  if (moving.some(({ x, y }) => !Number.isSafeInteger(x) || !Number.isSafeInteger(y) ||
    Math.abs(x) > 100_000 || Math.abs(y) > 100_000)) return null;
  const stationary = machines.filter(({ id, floor }) => floor === destination && !selected.has(id));
  if (moving.some((machine) => stationary.some((other) => intersects(machine, { ...other, height: other.depth })))) return null;
  return moving;
}
