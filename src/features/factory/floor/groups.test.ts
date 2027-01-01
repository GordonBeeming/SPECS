import { describe, expect, it } from "vitest";
import { configureFloorGroup, findFloorDropGroup, moveFloorSelection, resolveFloorGroups } from "./groups";
import type { FloorMachine } from "./routing";
import type { FactoryFloorLayout } from "./types";

const layout: FactoryFloorLayout = {
  floors: [{ id: "ground", name: "Ground floor" }, { id: "upper", name: "Upper floor" }],
  placements: { b: { x: 6, y: 16, floorId: "ground", blueprintId: "iron-envelope" } },
};

function machine(id: string, x: number, y = 16, nodeKey = "ingot"): FloorMachine {
  return { id, nodeKey, x, y, width: 5, depth: 9, floor: 0, ports: [] };
}

function afterEdit(machines: FloorMachine[], next: FactoryFloorLayout) {
  return machines.map((record) => {
    const placement = next.placements[record.id];
    return placement ? {
      ...record, x: placement.x, y: placement.y, floor: next.floors.findIndex(({ id }) => id === placement.floorId),
    } : record;
  });
}

describe("manifold rows", () => {
  it("detaches a single machine, inherits settings and magnetically reconnects a near drop", () => {
    const original = [machine("a", 0), machine("b", 6), machine("c", 12)];
    const row = resolveFloorGroups(layout, original)[0];
    const configured = configureFloorGroup(layout, original, row.id, { outputSide: "east" })!;
    const detached = moveFloorSelection(configured.layout, original, ["b"], { x: 3.2, y: 16.2 }, 0)!;
    expect(detached.layout.placements.b).toMatchObject({ x: 9, y: 32, blueprintId: "iron-envelope" });
    expect(detached.layout.placements.c).toMatchObject({ x: 12, y: 16, floorId: "ground" });
    expect(detached.layout.groups).toEqual([
      expect.objectContaining({ id: row.id, machineIds: ["a", "c"], spacing: 1, outputSide: "east" }),
      expect.objectContaining({ id: detached.groupId, machineIds: ["b"], spacing: 1, outputSide: "east" }),
    ]);

    const machines = afterEdit(original, detached.layout);
    const nearDrop = { x: -3, y: -14 };
    expect(findFloorDropGroup(detached.layout, machines, ["b"], nearDrop, 0)?.id).toBe(row.id);
    const reunited = moveFloorSelection(detached.layout, machines, ["b"], nearDrop, 0)!;
    expect(reunited.layout.placements.b).toMatchObject({ x: 6, y: 16, blueprintId: "iron-envelope" });
    expect(reunited.layout.groups).toEqual([expect.objectContaining({ id: row.id, machineIds: ["a", "b", "c"] })]);
  });

  it("moves a whole selected row intact across floors and applies spacing atomically", () => {
    const original = [machine("a", 0), machine("b", 6), machine("c", 12)];
    const row = resolveFloorGroups(layout, original)[0];
    expect(configureFloorGroup(layout, original, row.id, { spacing: 2.5 })).toBeNull();
    const obstacles = [{ ...machine("balancer", 17), floor: 1 }];
    const moved = moveFloorSelection(layout, original, row.machineIds, { x: 0, y: 0 }, 1, obstacles)!;
    expect(moved.groupId).toBe(row.id);
    expect(moved.layout.placements.b).toMatchObject({ x: 6, y: 16, floorId: "upper" });

    const machines = afterEdit(original, moved.layout);
    expect(configureFloorGroup(moved.layout, machines, row.id, { spacing: 4 }, obstacles)).toBeNull();
    const spaced = configureFloorGroup(moved.layout, machines, row.id, { spacing: 4 })!;
    expect(spaced.layout.placements.c.x).toBe(18);
    expect(spaced.layout.groups?.[0].spacing).toBe(4);
    expect(moved.layout.placements.c.x).toBe(12);
  });

  it("honours an exact metre nudge without shifting its neighbours", () => {
    const original = [machine("a", 0), machine("b", 6), machine("c", 12)];
    const moved = moveFloorSelection(layout, original, ["b"], { x: 0, y: 1 }, 0, [], false)!;
    expect(moved.layout.placements.b).toMatchObject({ x: 6, y: 17 });
    expect(moved.layout.placements.c).toMatchObject({ x: 12, y: 16, floorId: "ground" });
    expect(moved.layout.groups?.map(({ machineIds }) => machineIds)).toEqual([["a", "c"], ["b"]]);
  });

  it("keeps physical row order when spacing changes after a hidden machine returns", () => {
    const original = [machine("c", 0), machine("a", 6), machine("b", 12)];
    const empty = { ...layout, placements: {} };
    const [row] = resolveFloorGroups(empty, original);
    const configured = configureFloorGroup(empty, original, row.id, { outputSide: "east" })!.layout;
    const visible = original.filter(({ id }) => id !== "c");
    const hidden = configureFloorGroup(configured, visible, row.id, { inputSide: "east" })!.layout;

    const restored = afterEdit(original, hidden);
    const spaced = configureFloorGroup(hidden, restored, row.id, { spacing: 3 })!.layout;
    expect(afterEdit(restored, spaced).map(({ id, x }) => [id, x])).toEqual([["c", 0], ["a", 8], ["b", 16]]);
  });
});
