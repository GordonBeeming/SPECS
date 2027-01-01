import type { FloorMachine } from "./routing";
import type { PositionedMachine } from "./placement";
import type { FloorCoordinate } from "./selection";
import type { FactoryFloorLayout, FloorManifoldGroup } from "./types";

export const MIN_GROUP_SPACING = 1;
export const MAX_GROUP_SPACING = 32;
const MAX_DEFAULT_ROW_GAP = 12;
const MAX_DROP_ROW_DELTA = 3;
const MAX_GRID_COORDINATE = 100_000;

export interface ResolvedFloorGroup extends FloorManifoldGroup {
  floor: number;
  nodeKey: string;
}

export interface FloorEditResult {
  layout: FactoryFloorLayout;
  groupId?: string;
}

type GroupSettings = Pick<FloorManifoldGroup, "spacing" | "inputSide" | "outputSide">;
type Footprint = Pick<FloorMachine, "id" | "x" | "y" | "width" | "depth" | "floor">;
type GroupMachine = FloorMachine & Pick<PositionedMachine, "autoRow" | "autoGroupId">;

const byPosition = (a: FloorMachine, b: FloorMachine) => a.x - b.x || a.id.localeCompare(b.id);
const defaultSettings: GroupSettings = { spacing: 1, inputSide: "west", outputSide: "west" };

function nextGroupId(machineId: string, taken: Set<string>): string {
  const base = `row:${machineId}`;
  let id = base;
  for (let i = 2; taken.has(id); i++) id = `${base}:${i}`;
  taken.add(id);
  return id;
}

function createGroup(machines: readonly FloorMachine[], taken: Set<string>, settings = defaultSettings): ResolvedFloorGroup {
  return {
    ...settings, id: nextGroupId(machines[0].id, taken), machineIds: machines.map(({ id }) => id),
    floor: machines[0].floor, nodeKey: machines[0].nodeKey,
  };
}

/** Resolve old layouts from actual rows; explicitly assigned machines never get
 * swept up by a nearby default row. Group IDs and order become stable on edit. */
export function resolveFloorGroups(layout: FactoryFloorLayout, machines: readonly GroupMachine[]): ResolvedFloorGroup[] {
  const byId = new Map(machines.map((machine) => [machine.id, machine]));
  const appended = new Map<string, GroupMachine[]>();
  for (const machine of machines) {
    if (!machine.autoGroupId) continue;
    const members = appended.get(machine.autoGroupId);
    if (members) members.push(machine);
    else appended.set(machine.autoGroupId, [machine]);
  }
  const consumed = new Set<string>();
  const taken = new Set(layout.groups?.map(({ id }) => id));
  const result: ResolvedFloorGroup[] = [];

  for (const group of layout.groups ?? []) {
    const savedMembers = group.machineIds.flatMap((id) => {
      const machine = byId.get(id);
      return machine && !consumed.has(id) ? [machine] : [];
    });
    const first = savedMembers[0];
    if (!first) continue;
    const members = [...savedMembers, ...(appended.get(group.id) ?? [])];
    const compatible = members.filter(({ floor, nodeKey }) => floor === first.floor && nodeKey === first.nodeKey);
    for (const { id } of compatible) consumed.add(id);
    result.push({ ...group, machineIds: compatible.map(({ id }) => id), floor: first.floor, nodeKey: first.nodeKey });
  }

  const rows = new Map<string, GroupMachine[]>();
  for (const machine of machines) {
    if (consumed.has(machine.id)) continue;
    const key = JSON.stringify([machine.floor, machine.nodeKey, machine.y]);
    const row = rows.get(key);
    if (row) row.push(machine);
    else rows.set(key, [machine]);
  }
  for (const row of rows.values()) {
    row.sort(byPosition);
    let start = 0;
    let spacing = MAX_GROUP_SPACING;
    for (let i = 1; i <= row.length; i++) {
      const next = row[i];
      const previous = row[i - 1];
      const gap = next ? next.x - previous.x - Math.ceil(previous.width) : Infinity;
      const sameAutoRow = next?.autoRow != null && next.autoRow === previous.autoRow;
      if (gap >= 0 && (gap <= MAX_DEFAULT_ROW_GAP || sameAutoRow)) {
        spacing = Math.min(spacing, Math.max(MIN_GROUP_SPACING, gap));
        continue;
      }
      result.push(createGroup(row.slice(start, i), taken, {
        ...defaultSettings, spacing: i - start === 1 ? MIN_GROUP_SPACING : spacing,
      }));
      start = i;
      spacing = MAX_GROUP_SPACING;
    }
  }
  return result;
}

function getMoving(machines: readonly FloorMachine[], ids: readonly string[], delta: FloorCoordinate, destination: number) {
  const selected = new Set(ids);
  return machines.filter(({ id }) => selected.has(id)).map((machine) => ({
    ...machine, floor: destination, x: machine.x + Math.round(delta.x), y: machine.y + Math.round(delta.y),
  })).sort(byPosition);
}

function groupMembers(group: ResolvedFloorGroup, byId: ReadonlyMap<string, FloorMachine>) {
  return group.machineIds.flatMap((id) => {
    const machine = byId.get(id);
    return machine ? [machine] : [];
  });
}

function findDropTarget(groups: ResolvedFloorGroup[], byId: ReadonlyMap<string, FloorMachine>, moving: readonly FloorMachine[]) {
  if (!moving.length) return undefined;
  const ids = new Set(moving.map(({ id }) => id));
  const source = groups.find(({ machineIds }) => machineIds.includes(moving[0].id));
  if (!source || moving.some(({ id }) => !source.machineIds.includes(id))) return undefined;

  const left = moving[0].x;
  const right = Math.max(...moving.map(({ x, width }) => x + width));
  const centre = (left + right) / 2;
  const candidates: { group: ResolvedFloorGroup; score: number }[] = [];
  for (const group of groups) {
    if (group.floor !== moving[0].floor || group.nodeKey !== source.nodeKey) continue;
    const row = groupMembers(group, byId).filter(({ id }) => !ids.has(id)).sort(byPosition);
    if (!row.length) continue;
    // A partially dragged row is still a candidate, so nudging one
    // machine back towards its old slot restores its membership.
    const deltaY = Math.abs(moving[0].y - row[0].y);
    const rowLeft = row[0].x;
    const rowRight = Math.max(...row.map(({ x, width }) => x + width));
    const margin = Math.max(8, ...moving.map(({ width }) => width + group.spacing));
    const outside = Math.max(0, rowLeft - centre, centre - rowRight);
    if (deltaY <= MAX_DROP_ROW_DELTA && outside <= margin) {
      candidates.push({ group, score: deltaY * (margin + 1) + outside });
    }
  }
  candidates.sort((a, b) => a.score - b.score || a.group.id.localeCompare(b.group.id));
  return candidates[0]?.group;
}

export function findFloorDropGroup(
  layout: FactoryFloorLayout, machines: readonly FloorMachine[], ids: readonly string[],
  delta: FloorCoordinate, destinationFloor: number,
) {
  return findDropTarget(resolveFloorGroups(layout, machines), new Map(machines.map((machine) => [machine.id, machine])),
    getMoving(machines, ids, delta, destinationFloor));
}

function reflow(machines: readonly FloorMachine[], first: FloorCoordinate, spacing: number, floor: number) {
  let x = first.x;
  return machines.map((machine) => {
    const placed = { ...machine, x, y: first.y, floor };
    x += Math.ceil(machine.width) + spacing;
    return placed;
  });
}

function overlaps(a: Footprint, b: Footprint): boolean {
  return a.id !== b.id && a.floor === b.floor && a.x < b.x + b.width && a.x + a.width > b.x
    && a.y < b.y + b.depth && a.y + a.depth > b.y;
}

function commit(
  layout: FactoryFloorLayout, machines: readonly FloorMachine[], groups: ResolvedFloorGroup[],
  updates: readonly FloorMachine[], obstacles: readonly Footprint[], edited: ReadonlySet<string>, groupId?: string,
): FloorEditResult | null {
  const changed = new Set(updates.map(({ id }) => id));
  const stationary = machines.filter(({ id }) => !changed.has(id));
  for (const [index, machine] of updates.entries()) {
    if (!layout.floors[machine.floor] || !Number.isInteger(machine.x) || !Number.isInteger(machine.y)
      || Math.abs(machine.x) > MAX_GRID_COORDINATE || Math.abs(machine.y) > MAX_GRID_COORDINATE
      || stationary.some((other) => overlaps(machine, other))
      || obstacles.some((other) => overlaps(machine, other))
      || updates.slice(0, index).some((other) => overlaps(machine, other))) return null;
  }
  const placements = { ...layout.placements };
  for (const { id, x, y, floor } of updates) {
    placements[id] = { ...placements[id], x, y, floorId: layout.floors[floor].id };
  }

  // A temporary recipe or rate change can hide a machine. Keep its
  // saved row preferences so that restoring the recipe also restores it.
  const visible = new Set(machines.map(({ id }) => id));
  const previousIds = new Set(layout.groups?.map(({ id }) => id));
  const hidden = new Map((layout.groups ?? []).flatMap((group) => {
    const machineIds = group.machineIds.filter((id) => !visible.has(id));
    return machineIds.length ? [[group.id, { ...group, machineIds }] as const] : [];
  }));
  const saved = groups.filter(({ id }) => edited.has(id) || previousIds.has(id))
    .map(({ id, machineIds, spacing, inputSide, outputSide }): FloorManifoldGroup => {
      const previous = hidden.get(id);
      hidden.delete(id);
      return { id, machineIds: [...machineIds, ...(previous?.machineIds ?? [])], spacing, inputSide, outputSide };
    });
  // A grown member gets its rendered position from an existing row until
  // that membership is saved. Persist its slot in the same revision.
  const savedMembers = new Set(saved.flatMap(({ machineIds }) => machineIds));
  for (const { id, x, y, floor } of machines) {
    if (savedMembers.has(id) && !placements[id]) {
      placements[id] = { x, y, floorId: layout.floors[floor].id };
    }
  }
  return { layout: { ...layout, placements, groups: [...saved, ...hidden.values()] }, groupId };
}

export function moveFloorSelection(
  layout: FactoryFloorLayout, machines: readonly FloorMachine[], ids: readonly string[],
  delta: FloorCoordinate, destinationFloor: number, obstacles: readonly Footprint[] = [], snapToRows = true,
): FloorEditResult | null {
  const moving = getMoving(machines, ids, delta, destinationFloor);
  if (!moving.length || !layout.floors[destinationFloor]) return null;

  const byId = new Map(machines.map((machine) => [machine.id, machine]));
  const groups = resolveFloorGroups(layout, machines);
  const target = snapToRows ? findDropTarget(groups, byId, moving) : undefined;
  const movingById = new Map(moving.map((machine) => [machine.id, machine]));
  const taken = new Set([...groups.map(({ id }) => id), ...(layout.groups ?? []).map(({ id }) => id)]);
  const updates: FloorMachine[] = [];
  const result: ResolvedFloorGroup[] = [];
  const edited = new Set<string>();
  let groupId: string | undefined;

  for (const group of groups) {
    const members = groupMembers(group, byId).sort(byPosition);
    const stationary = members.filter(({ id }) => !movingById.has(id));
    const departing = members.flatMap(({ id }) => {
      const moved = movingById.get(id);
      return moved ? [moved] : [];
    });
    if (group.id === target?.id) {
      const merged = [...stationary, ...moving].sort(byPosition);
      updates.push(...reflow(merged, members[0], group.spacing, destinationFloor));
      result.push({ ...group, machineIds: merged.map(({ id }) => id) });
      edited.add(group.id);
      groupId = group.id;
      continue;
    }
    if (!departing.length) {
      result.push(group);
      continue;
    }
    if (stationary.length) {
      // Keep the opening left by the machine. It may be deliberate, and moving
      // neighbours into it can obstruct the detached machine's belt access.
      result.push({ ...group, machineIds: stationary.map(({ id }) => id) });
      edited.add(group.id);
    }
    if (!target) {
      updates.push(...departing);
      const next = stationary.length
        ? createGroup(departing, taken, {
            spacing: group.spacing, inputSide: group.inputSide, outputSide: group.outputSide,
          })
        : { ...group, floor: destinationFloor };
      result.push(next);
      edited.add(next.id);
      groupId = next.id;
    }
  }
  return commit(layout, machines, result, updates, obstacles, edited, groupId);
}

export function configureFloorGroup(
  layout: FactoryFloorLayout, machines: readonly FloorMachine[], groupId: string,
  patch: Partial<GroupSettings>, obstacles: readonly Footprint[] = [],
): FloorEditResult | null {
  const groups = resolveFloorGroups(layout, machines);
  const group = groups.find(({ id }) => id === groupId);
  if (!group) return null;
  const settings = {
    spacing: patch.spacing ?? group.spacing, inputSide: patch.inputSide ?? group.inputSide,
    outputSide: patch.outputSide ?? group.outputSide,
  };
  if (!Number.isInteger(settings.spacing) || settings.spacing < MIN_GROUP_SPACING || settings.spacing > MAX_GROUP_SPACING) return null;

  const byId = new Map(machines.map((machine) => [machine.id, machine]));
  const members = groupMembers(group, byId);
  const first = [...members].sort(byPosition)[0];
  const updated = settings.spacing !== group.spacing ? reflow(members, first, settings.spacing, group.floor) : [];
  return commit(layout, machines, groups.map((candidate) => candidate.id === groupId ? { ...group, ...settings } : candidate),
    updated, obstacles, new Set([groupId]), groupId);
}
