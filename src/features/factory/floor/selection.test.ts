import { describe, expect, it } from "vitest";
import type { FloorMachine } from "./routing";
import { machinesInMarquee, translateSelection } from "./selection";

const machines: FloorMachine[] = [
  { id: "a", nodeKey: "ingot", x: 8, y: 8, floor: 0, width: 5, depth: 10, ports: [] },
  { id: "b", nodeKey: "plate", x: 26, y: 8, floor: 0, width: 8, depth: 10, ports: [] },
  { id: "c", nodeKey: "plate", x: 48, y: 8, floor: 0, width: 8, depth: 10, ports: [] },
];

describe("floor group selection", () => {
  it("selects intersecting machine envelopes when dragging backwards", () => {
    expect(machinesInMarquee(machines, { x: 30, y: 20 }, { x: 10, y: 7 })).toEqual(["a", "b"]);
    expect(machinesInMarquee(machines, { x: 10, y: 7 }, { x: 10, y: 7 })).toEqual([]);
  });

  it("moves the selection at a single snapped offset and preserves relative positions", () => {
    const moved = translateSelection(machines, ["a", "b"], { x: 3.6, y: 7.7 }, 1);
    expect(moved?.map(({ id, x, y, floor }) => ({ id, x, y, floor }))).toEqual([
      { id: "a", x: 12, y: 16, floor: 1 },
      { id: "b", x: 30, y: 16, floor: 1 },
    ]);
  });

  it("rejects the whole move when just one machine would hit a stationary bank", () => {
    expect(translateSelection(machines, ["a", "b"], { x: 18, y: 0 }, 0)).toBeNull();
    expect(machines.map(({ x }) => x)).toEqual([8, 26, 48]);
  });
});
