import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type PointerEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowDownUp, ArrowLeft, ArrowRight, ArrowUp, GripHorizontal, Layers3, Minus, MousePointer2, Plus, Route, Save, Split } from "lucide-react";

import { useBeltTiers, useBuildings, useItems, usePipeTiers, useRecipes } from "@/features/library/hooks/useLibrary";
import { planMaterials } from "@/features/factory/planMaterials";
import type { PlanGraph } from "@/features/planner/types";
import { MATERIAL_CANVAS, MATERIAL_FLOOR, materialColor, materialSwatch } from "@/shared/theme/materialPalette";
import { materialRouteDash, shortRouteName } from "@/shared/theme/materialRoutes";
import { Button } from "@/shared/ui/Button";
import { Dialog } from "@/shared/ui/Dialog";
import { Icon } from "@/shared/ui/Icon";
import { DeviceArtwork, MachineArtwork } from "./FloorArtwork";
import { BALANCER_PRESETS, getBalancerPreset, type BalancerPreset } from "./balancers";
import { floorApi } from "./api";
import { placeFloorLabels, type FloorLabelBox, type FloorLabelCandidate } from "./floorAnnotations";
import { MAX_CANVAS_PX, resizeFloorCamera, SCALE_AT_100_PERCENT, type FloorCamera } from "./floorCamera";
import { standardMachineGeometry } from "./geometry";
import {
  configureFloorGroup, findFloorDropGroup, MAX_GROUP_SPACING, MIN_GROUP_SPACING, moveFloorSelection, resolveFloorGroups,
} from "./groups";
import { machinesInMarquee, selectionBounds, type FloorCoordinate } from "./selection";
import { arrangeMachines, FOUNDATION_M, overlapsFloorMachine, type PositionedMachine } from "./placement";
import { FLOOR_LIFT_HALF_WIDTH_M, routeFloor, TERMINAL_HALF_WIDTH, type FloorDevice, type FloorLift, type FloorPoint as RoutedPoint, type FloorSegment } from "./routing";
import type { FactoryFloorLayout, FloorBalancerPlacement, FloorBlueprint, FloorManifoldGroup, FloorSide } from "./types";

const FIELD = "rounded-md border border-border bg-bg px-2 py-1.5 text-sm text-fg";
const DEFAULT_FLOOR_HEIGHT_M = 16;
const LIFT_PREFIX = "lift:";
const COURSE_ANGLE: Record<FloorSide, number> = { east: 0, south: 90, west: 180, north: -90 };
const FLOOR_GRID = "#30455b";
const FLOOR_SELECTION = "#68dff3";
const FLOOR_LABEL = "#1b2b3b";
const LABEL_FONT_PX = 11.5;
type Tool = "select" | "lift" | "bus" | "balancer";
const FLOOR_TOOLS = [
  { id: "select", label: "Select & move", icon: MousePointer2 },
  { id: "lift", label: "Conveyor lift", icon: ArrowDownUp },
  { id: "bus", label: "Bus point", icon: Route },
  { id: "balancer", label: "Belt balancer", icon: Split },
] as const satisfies readonly { id: Tool; label: string; icon: typeof MousePointer2 }[];
type Gesture = { pointerId: number; start: FloorCoordinate; end: FloorCoordinate; inverse: DOMMatrix } & (
  { kind: "move"; ids: string[] } | { kind: "marquee"; previous: string[] }
);
type GestureStart = Omit<Gesture & { kind: "move" }, "inverse"> | Omit<Gesture & { kind: "marquee" }, "inverse">;
interface FloorAnnotation extends FloorLabelCandidate {
  accent: string;
  members?: string[];
  active?: boolean;
  compact?: FloorAnnotation;
}

interface FactoryFloorViewProps {
  factoryId: string;
  playthroughId?: string;
  currentTier: number;
  graph: PlanGraph;
  worldX?: number;
  worldY?: number;
  onDirtyChange: (dirty: boolean) => void;
}

function message(error: unknown): string {
  if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string") {
    return error.message;
  }
  return typeof error === "string" ? error : "Something went wrong. Try again.";
}

export function FactoryFloorView(props: FactoryFloorViewProps) {
  const { factoryId, playthroughId, onDirtyChange } = props;
  const queryClient = useQueryClient();
  const key = ["factory", "floor", playthroughId, factoryId] as const;
  const query = useQuery({
    queryKey: key, queryFn: () => floorApi.load(factoryId, playthroughId), enabled: !!playthroughId,
  });
  const [draft, setDraft] = useState<{
    factoryId: string; playthroughId: string; layout: FactoryFloorLayout; revision: number;
  } | null>(null);
  const save = useMutation({
    mutationFn: (edited: NonNullable<typeof draft>) => floorApi.save(edited.factoryId, edited.revision, edited.layout, edited.playthroughId),
    onSuccess: (result, edited) => {
      queryClient.setQueryData(["factory", "floor", edited.playthroughId, edited.factoryId], result);
      setDraft(null);
      onDirtyChange(false);
    },
  });
  const discard = () => {
    if (save.isPending) return;
    save.reset();
    setDraft(null);
    onDirtyChange(false);
  };

  if (draft && (draft.factoryId !== factoryId || draft.playthroughId !== playthroughId)) {
    return (
      <div role="alert" className="space-y-3 p-6">
        <p>The floor draft belongs to the previous playthrough. Return to it to save the draft, or discard the draft to continue here.</p>
        <Button variant="ghost" disabled={save.isPending} onClick={discard}>Discard draft</Button>
      </div>
    );
  }

  if (query.isError && !query.data) {
    return (
      <div role="alert" className="space-y-3 p-6">
        <p>Couldn’t open the factory floor. {message(query.error)}</p>
        <Button onClick={() => void query.refetch()}>Retry</Button>
      </div>
    );
  }
  if (!query.data) return <p role="status" className="p-6">Loading factory floor…</p>;

  const snapshot = draft ?? query.data;
  return (
    <FloorEditor
      {...props}
      layout={snapshot.layout}
      dirty={draft !== null}
      saving={save.isPending}
      error={save.error ? message(save.error) : null}
      onEdit={(layout) => {
        if (save.isPending || !playthroughId) return;
        save.reset();
        setDraft((previous) => ({ factoryId, playthroughId, layout, revision: previous?.revision ?? snapshot.revision }));
        onDirtyChange(true);
      }}
      onSave={() => { if (draft && !save.isPending) save.mutate(draft); }}
      onDiscard={() => {
        if (save.isPending) return;
        discard();
        void query.refetch();
      }}
    />
  );
}

type EditorProps = FactoryFloorViewProps & {
  layout: FactoryFloorLayout;
  dirty: boolean;
  saving: boolean;
  error: string | null;
  onEdit: (layout: FactoryFloorLayout) => void;
  onSave: () => void;
  onDiscard: () => void;
};

function FloorEditor({ graph, layout, playthroughId, currentTier, worldX, worldY, dirty, saving, error, onEdit, onSave, onDiscard }: EditorProps) {
  const queryClient = useQueryClient();
  const blueprintKey = ["factory", "floor-blueprints", playthroughId] as const;
  const blueprints = useQuery({
    queryKey: blueprintKey, queryFn: () => floorApi.listBlueprints(playthroughId), enabled: !!playthroughId,
  });
  const saveBlueprint = useMutation({
    mutationFn: (blueprint: FloorBlueprint) => floorApi.saveBlueprint(blueprint, playthroughId),
    onSuccess: (blueprint) => {
      queryClient.setQueryData<FloorBlueprint[]>(blueprintKey, (old) => [...(old ?? []).filter((b) => b.id !== blueprint.id), blueprint]);
      setEditingBlueprint(false);
    },
  });
  const beltTiers = useBeltTiers();
  const pipeTiers = usePipeTiers();
  const items = useItems();
  const buildings = useBuildings();
  const recipes = useRecipes();
  const fluids = useMemo(() => new Set(items.data?.filter((item) => item.isFluid).map((item) => item.id)), [items.data]);
  const { machines, unplaced } = useMemo(
    () => arrangeMachines(graph, layout, blueprints.data ?? [], fluids),
    [graph, layout, blueprints.data, fluids],
  );
  const floorIds = useMemo(() => new Map(layout.floors.map(({ id }, index) => [id, index])), [layout.floors]);
  const [activeFloor, setActiveFloor] = useState(layout.floors[0].id);
  const floor = layout.floors.find(({ id }) => id === activeFloor) ?? layout.floors[0];
  const floorIndex = floorIds.get(floor.id) ?? 0;
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [rowSelection, setRowSelection] = useState(false);
  const selectMachines = (ids: string[], fromRow = false) => {
    setSelectedIds(ids);
    setRowSelection(fromRow);
  };
  const [tool, setTool] = useState<Tool>("select");
  const [placementPoint, setPlacementPoint] = useState<FloorCoordinate | null>(null);
  const [placementConfirmation, setPlacementConfirmation] = useState<string | null>(null);
  const [itemId, setItemId] = useState("");
  const [liftTarget, setLiftTarget] = useState("");
  const [presetId, setPresetId] = useState(() => getBalancerPreset(2, 3)?.id ?? "");
  const [presetMark, setPresetMark] = useState<number | null>(null);
  const [editingBlueprint, setEditingBlueprint] = useState(false);
  const designTier = layout.designTier ?? currentTier;
  const strategy = layout.routingStrategy ?? "manifold";
  const floorHeightM = layout.floorHeightM ?? DEFAULT_FLOOR_HEIGHT_M;
  const [camera, setCamera] = useState<FloorCamera | null>(null);
  const canvasViewport = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const element = canvasViewport.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      setViewport({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const lowClearance = machines.filter((machine) => machine.floor + 1 < layout.floors.length &&
    (standardMachineGeometry(machine.bank.buildingId)?.heightM ?? 0) > floorHeightM);
  const [notice, setNotice] = useState<string | null>(null);
  const [gesture, setGesture] = useState<Gesture | null>(null);
  const gestureRef = useRef<Gesture | null>(null);
  const svg = useRef<SVGSVGElement>(null);
  const toolbox = useRef<HTMLElement>(null);
  const clearPlacementFeedback = useCallback(() => {
    setPlacementPoint(null);
    setPlacementConfirmation(null);
    setNotice(null);
  }, []);
  const chooseTool = useCallback((next: Tool) => {
    setTool(next);
    clearPlacementFeedback();
  }, [clearPlacementFeedback]);
  const [viewOffset, setViewOffset] = useState<FloorCoordinate>({ x: 0, y: 0 });
  const [spaceHeld, setSpaceHeld] = useState(false);
  const [panning, setPanning] = useState(false);
  const spaceRef = useRef(false);
  const pointerOnCanvas = useRef(false);
  const panDrag = useRef<{ pointerId: number; x: number; y: number; start: FloorCoordinate; scale: number } | null>(null);
  const endPan = useCallback((pointerId?: number) => {
    const drag = panDrag.current;
    if (!drag || (pointerId !== undefined && drag.pointerId !== pointerId)) return;
    panDrag.current = null;
    setPanning(false);
    if (svg.current?.hasPointerCapture(drag.pointerId)) svg.current.releasePointerCapture(drag.pointerId);
  }, []);
  useEffect(() => {
    const isSpace = (event: KeyboardEvent) => event.code === "Space" || event.key === " ";
    const reset = () => {
      spaceRef.current = false;
      setSpaceHeld(false);
      setPlacementPoint(null);
      endPan();
    };
    const keyDown = (event: KeyboardEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      const inCanvas = !!(target && svg.current?.contains(target));
      const onCanvas = pointerOnCanvas.current;
      if (event.defaultPrevented || editingBlueprint || target?.closest('[role=dialog]')) return;
      if (event.key === "Escape" && tool !== "select" && (onCanvas || inCanvas || (target && toolbox.current?.contains(target)))) {
        event.preventDefault();
        event.stopPropagation();
        reset();
        chooseTool("select");
        return;
      }
      if (!isSpace(event) || event.metaKey || event.ctrlKey || event.altKey || gestureRef.current) return;
      if (!onCanvas && !inCanvas) return;
      if (target?.closest('button, select, input, a[href], summary, [role="button"]')?.matches(":focus-visible")) return;
      if (target?.closest("textarea, input:not([type=number]), [contenteditable], [role=textbox]")) return;
      event.preventDefault();
      event.stopPropagation();
      setPlacementPoint(null);
      spaceRef.current = true;
      setSpaceHeld(true);
    };
    const keyUp = (event: KeyboardEvent) => {
      if (isSpace(event)) reset();
    };
    window.addEventListener("keydown", keyDown, true);
    window.addEventListener("keyup", keyUp, true);
    window.addEventListener("blur", reset);
    return () => {
      window.removeEventListener("keydown", keyDown, true);
      window.removeEventListener("keyup", keyUp, true);
      window.removeEventListener("blur", reset);
    };
  }, [chooseTool, editingBlueprint, endPan, tool]);
  const gridId = useId();
  const metreGridId = useId();
  const { entries: materials, patterns: routePatterns } = useMemo(() => planMaterials(graph), [graph]);
  const waypointData = useMemo(() => {
    const lifts: FloorLift[] = [];
    const busWaypoints: Record<string, RoutedPoint[]> = {};
    for (const [id, points] of Object.entries(layout.waypoints ?? {})) {
      const known = points.flatMap(({ floorId, x, y }) => {
        const level = floorIds.get(floorId);
        return level == null ? [] : [{ floor: level, x, y }];
      });
      if (id.startsWith(LIFT_PREFIX)) {
        const [from, to] = known;
        if (from && to) lifts.push({ id, x: from.x, y: from.y, fromFloor: from.floor, toFloor: to.floor });
      } else {
        busWaypoints[id] = known;
      }
    }
    return { lifts, busWaypoints };
  }, [layout.waypoints, floorIds]);
  const beltData = beltTiers.data;
  const pipeData = pipeTiers.data;
  const beltOptions = [...(beltData ?? [])].filter((belt) => belt.unlockTier <= designTier)
    .sort((a, b) => a.itemsPerMinute - b.itemsPerMinute);
  const moduleBelt = beltOptions.find(({ mark }) => mark === presetMark) ?? beltOptions.at(-1);
  const preset = BALANCER_PRESETS.find(({ id }) => id === presetId);
  const canPlaceBalancer = !!(preset && moduleBelt && designTier >= preset.minimumTier);
  const modules = useMemo(() => (layout.balancers ?? []).flatMap((placement) => {
    const shape = getBalancerPreset(placement.inputCount, placement.outputCount);
    const level = floorIds.get(placement.floorId);
    if (!shape || level == null) return [];
    return [{
      placement, shape,
      bounds: { id: placement.id, nodeKey: "", x: placement.x, y: placement.y, floor: level,
        width: shape.widthM, depth: shape.depthM, ports: [] },
    }];
  }), [layout.balancers, floorIds]);
  const physicalObstacles = useMemo(() => [...machines, ...modules.map(({ bounds }) => bounds)], [machines, modules]);
  const obstacles = useMemo(() => modules.map(({ bounds }) => bounds), [modules]);
  const groups = useMemo(() => resolveFloorGroups(layout, machines), [layout, machines]);
  const routingGroups = useMemo(() => groups.map(({ machineIds, inputSide, outputSide }) => ({
    machineIds, inletSide: inputSide, outletSide: outputSide,
  })), [groups]);
  const placedModules = modules.filter(({ bounds }) => bounds.floor === floorIndex);
  const aboveTier = useMemo(() => {
    const buildingTiers = new Map(buildings.data?.map((building) => [building.id, building.unlockTier]));
    const recipeTiers = new Map(recipes.data?.map((recipe) => [recipe.id, recipe.unlockTier]));
    return graph.nodes.flatMap((node) => {
      if (node.kind !== "recipe") return [];
      const tier = Math.max(buildingTiers.get(node.buildingId) ?? 0, recipeTiers.get(node.recipeId) ?? 0);
      return tier > designTier ? [{ id: node.nodeKey, name: node.recipeName, tier }] : [];
    });
  }, [buildings.data, recipes.data, graph.nodes, designTier]);
  const routingAvailable = !!(items.data && beltData && pipeData && blueprints.isSuccess);
  const routing = useMemo(() => routingAvailable && beltData && pipeData ? routeFloor({
    graph, machines: physicalObstacles, currentTier: designTier, strategy, beltTiers: beltData, pipeTiers: pipeData, fluidItemIds: fluids,
    floorHeightM, floorGroups: routingGroups, ...waypointData,
  }) : null, [routingAvailable, beltData, pipeData, graph, physicalObstacles, designTier, strategy, fluids, waypointData, floorHeightM, routingGroups]);
  const shownMachines = machines.filter((machine) => machine.floor === floorIndex);
  const selectedSet = new Set(selectedIds);
  const selection = shownMachines.filter(({ id }) => selectedSet.has(id));
  const selected = selection.length === 1 ? selection[0] : undefined;
  const selectedGroup = selection.length ? groups.find(({ machineIds }) =>
    machineIds.includes(selection[0].id) && selection.every(({ id }) => machineIds.includes(id))) : undefined;
  const moving = gesture?.kind === "move" ? new Set(gesture.ids) : null;
  const offset = gesture ? {
    x: Math.round(gesture.end.x - gesture.start.x),
    y: Math.round(gesture.end.y - gesture.start.y),
  } : { x: 0, y: 0 };
  const movingIds = gesture?.kind === "move" ? gesture.ids : null;
  const dropPreview = useMemo(() => {
    if (!movingIds || (!offset.x && !offset.y)) return null;
    const delta = { x: offset.x, y: offset.y };
    const group = findFloorDropGroup(layout, machines, movingIds, delta, floorIndex);
    if (!group) return null;
    const result = moveFloorSelection(layout, machines, movingIds, delta, floorIndex, obstacles);
    return result && { group, positions: result.layout.placements };
  }, [layout, machines, movingIds, offset.x, offset.y, floorIndex, obstacles]);
  const floorSegments = useMemo(() => (routing?.segments ?? []).filter(({ from, to }) =>
    from.floor === floorIndex || to.floor === floorIndex).sort((a, b) =>
    (a.from.elevationM ?? 0) - (b.from.elevationM ?? 0)), [routing, floorIndex]);
  const floorDevices = useMemo(() => (routing?.devices ?? []).filter(({ point }) =>
    point.floor === floorIndex), [routing, floorIndex]);
  const liftDirections = useMemo(() => {
    const directions = new Map<string, "up" | "down">();
    for (const { kind, itemId, from, to } of floorSegments) {
      if (kind !== "lift" || from.floor !== to.floor) continue;
      const rising = (to.elevationM ?? 0) > (from.elevationM ?? 0);
      directions.set(liftKey(itemId, (from.x + to.x) / 2, (from.y + to.y) / 2), rising ? "up" : "down");
    }
    return directions;
  }, [floorSegments]);
  const shownSegments = itemId ? floorSegments.filter((segment) => itemId === segment.itemId) : floorSegments;
  const transportLayers = useMemo(() => {
    type Layer = { segments: FloorSegment[]; devices: FloorDevice[] };
    const layers = new Map<number, Layer>();
    const layerAt = (elevation: number): Layer => {
      const existing = layers.get(elevation);
      if (existing) return existing;
      const layer: Layer = { segments: [], devices: [] };
      layers.set(elevation, layer);
      return layer;
    };
    layerAt(0);
    for (const segment of floorSegments) {
      if (!itemId || segment.itemId === itemId) layerAt(trackElevation(segment)).segments.push(segment);
    }
    for (const device of floorDevices) {
      if (!itemId || device.itemId === itemId) layerAt(device.point.elevationM ?? 0).devices.push(device);
    }
    // Draw each level together so higher casings cover fittings below them.
    return [...layers.entries()].sort(([a], [b]) => a - b);
  }, [floorSegments, floorDevices, itemId]);
  const boundaryLabels = useMemo(() => boundaryBeltLabels(floorDevices, floorSegments), [floorDevices, floorSegments]);
  const visibleBoundaryLabels = itemId ? boundaryLabels.filter((label) => label.itemId === itemId) : boundaryLabels;
  const labelledBoundaryLanes = new Set(visibleBoundaryLabels.flatMap(({ laneIds }) => laneIds));
  const issues = (routing?.issues ?? []).filter((issue) => !itemId || itemId === issue.itemId);
  const waypointEntries = Object.entries(layout.waypoints ?? {});
  const targetFloors = layout.floors.filter((_, index) => Math.abs(index - floorIndex) === 1);
  const liftDestination = targetFloors.find(({ id }) => id === liftTarget) ?? targetFloors[0];
  const activeTool = FLOOR_TOOLS.find(({ id }) => id === tool) ?? FLOOR_TOOLS[0];
  const busMaterial = materials.find(([id]) => id === itemId)?.[1];
  const placementRequirement = tool !== "select" && saving ? "Wait for the floor to finish saving."
    : tool === "lift" && !liftDestination ? "Add an adjacent floor to connect a lift."
    : tool === "bus" && !busMaterial ? "Choose a material to guide."
    : tool === "balancer" && !canPlaceBalancer ? "Choose a balancer and belt mark available at this design tier." : null;
  const toolHint = placementRequirement ?? ({
    select: "Drag machines or row labels. Drag across empty space to select several.",
    lift: `Click open floor to connect ${floor.name} to ${liftDestination?.name} at this position.`,
    bus: `Click open floor to guide ${busMaterial} routes through that point.`,
    balancer: "Click open floor to place the module. Connect its belt terminals in your build.",
  })[tool];
  const shownLifts = waypointData.lifts.filter((lift) => lift.fromFloor === floorIndex || lift.toFloor === floorIndex);
  const shownBusPoints = itemId ? (waypointData.busWaypoints[itemId] ?? []).filter((point) => point.floor === floorIndex) : [];
  const originX = Math.round((worldX ?? 0) / 800) * 8;
  const originY = Math.round((worldY ?? 0) / 800) * 8;
  const worldOrigin = worldX || worldY
    ? `World grid origin ${Math.abs(originX)} m ${originX < 0 ? "west" : "east"} · ${Math.abs(originY)} m ${originY < 0 ? "north" : "south"}`
    : "Place the factory on the Map to set its world origin";
  const occupied = foundationBounds([
    ...shownMachines.flatMap(({ x, y, width, depth }) => [{ x, y }, { x: x + width, y: y + depth }]),
    ...floorSegments.flatMap(({ from, to, kind }) => {
      const side = kind === "lift" ? 1 : .75;
      return [from, to].flatMap(({ x, y }) => [{ x: x - side, y: y - side }, { x: x + side, y: y + side }]);
    }),
    ...floorDevices.flatMap(({ point: { x, y }, kind }) => {
      const side = kind === "entry" || kind === "exit" ? TERMINAL_HALF_WIDTH : 2;
      return [{ x: x - side, y: y - side }, { x: x + side, y: y + side }];
    }),
    ...shownLifts,
    ...Object.values(waypointData.busWaypoints).flat().filter((point) => point.floor === floorIndex),
    ...placedModules.flatMap(({ bounds }) => [bounds, { x: bounds.x + bounds.width, y: bounds.y + bounds.depth }]),
  ]);
  const content = overviewBounds(occupied);
  const bands = useMemo(() => {
    const byId = new Map(machines.map((machine) => [machine.id, machine]));
    return groups.filter((group) => group.floor === floorIndex).flatMap((group) => {
      const members = group.machineIds.flatMap((id) => {
        const machine = byId.get(id);
        return machine ? [machine] : [];
      });
      if (!members.length) return [];
      const { bank } = members[0];
      return [{
        group, name: bank.itemName, building: bank.buildingName, isOutput: bank.isTarget,
        x: Math.min(...members.map(({ x }) => x)),
        y: Math.min(...members.map(({ y }) => y)),
        right: Math.max(...members.map(({ x, width }) => x + width)),
        bottom: Math.max(...members.map(({ y, depth }) => y + depth)),
      }];
    });
  }, [groups, machines, floorIndex]);
  const selectedBand = bands.find(({ group }) => group.id === selectedGroup?.id);
  const entireGroupSelected = rowSelection && selectedGroup?.machineIds.length === selection.length;
  const laneIds = new Set(shownSegments.map((segment) => segment.laneId ?? segment.id));
  const traffic = new Map<string, { lanes: Set<string>; peak: number }>();
  for (const segment of routing?.segments ?? []) {
    if (segment.from.floor !== floorIndex && segment.to.floor !== floorIndex) continue;
    const load = traffic.get(segment.itemId) ?? { lanes: new Set<string>(), peak: 0 };
    load.lanes.add(segment.laneId);
    load.peak = Math.max(load.peak, segment.ipm);
    traffic.set(segment.itemId, load);
  }
  const badgeSegments = new Map<string, FloorSegment>();
  const materialBadges = new Map<string, FloorSegment>();
  for (const segment of shownSegments) {
    if (segment.kind === "lift") continue;
    const key = segment.laneId ?? segment.id;
    const last = badgeSegments.get(key);
    if (!last || segment.ipm > last.ipm || (segment.ipm === last.ipm && lineLength(segment) > lineLength(last))) badgeSegments.set(key, segment);
    if (labelledBoundaryLanes.has(key)) continue;
    const material = materialBadges.get(segment.itemId);
    if (!material || lineLength(segment) > lineLength(material)) materialBadges.set(segment.itemId, segment);
  }
  const requestedFit = viewport.width > 0 && viewport.height > 44
    ? Math.max(2, Math.min(SCALE_AT_100_PERCENT, (viewport.width - 16) / content.width, (viewport.height - 42) / content.height))
    : 8;
  const fitScale = Math.min(requestedFit, MAX_CANVAS_PX / Math.max(content.width, content.height));
  const padding = Math.max(0, (viewport.width / fitScale - content.width) / 2);
  const verticalPadding = Math.max(0, ((viewport.height - 32) / fitScale - content.height) / 2);
  const fitted: FloorCamera = {
    x: content.x - padding, y: content.y - verticalPadding,
    width: content.width + 2 * padding, height: content.height + 2 * verticalPadding, scale: fitScale,
  };
  const x = camera ? Math.min(camera.x, content.x) : fitted.x;
  const y = camera ? Math.min(camera.y, content.y) : fitted.y;
  const fit = camera ? {
    ...camera, x, y,
    width: Math.min(MAX_CANVAS_PX / camera.scale, Math.max(camera.x + camera.width, content.x + content.width) - x),
    height: Math.min(MAX_CANVAS_PX / camera.scale, Math.max(camera.y + camera.height, content.y + content.height) - y),
  } : fitted;
  const scale = fit.scale;
  const canvasHeight = fit.height * scale;
  const view = { ...fit, x: fit.x + viewOffset.x, y: fit.y + viewOffset.y };
  const rulerX = Math.ceil((view.x + 1) / FOUNDATION_M) * FOUNDATION_M;
  const rulerY = Math.ceil((view.y + 1) / FOUNDATION_M) * FOUNDATION_M;
  const labelSize = LABEL_FONT_PX / scale;
  const labelGap = Math.max(1.6, 7 / scale);
  const labelCandidates: FloorAnnotation[] = [];
  const layerBoxes: FloorLabelBox[] = [
    ...shownMachines.map((machine) => {
      const position = dropPreview?.positions[machine.id];
      return {
        x: position?.x ?? machine.x + (moving?.has(machine.id) ? offset.x : 0),
        y: position?.y ?? machine.y + (moving?.has(machine.id) ? offset.y : 0),
        width: machine.width, height: machine.depth,
      };
    }),
    ...shownSegments.map(({ from, to }) => {
      const inset = Math.max(.9, 4 / scale);
      return {
        x: Math.min(from.x, to.x) - inset, y: Math.min(from.y, to.y) - inset,
        width: Math.abs(to.x - from.x) + 2 * inset, height: Math.abs(to.y - from.y) + 2 * inset,
      };
    }),
    ...floorDevices.filter(({ itemId: id }) => !itemId || id === itemId).map(({ point, kind }) => {
      const half = kind === "entry" || kind === "exit" ? 1 : 2;
      return { x: point.x - half, y: point.y - half, width: half * 2, height: half * 2 };
    }),
    ...placedModules.map(({ bounds }) => ({ ...bounds, height: bounds.depth })),
    ...shownLifts.map(({ x, y }) => ({ x: x - 2, y: y - 2, width: 4, height: 4 })),
    { x: rulerX - 1, y: rulerY, width: 10, height: 5 },
  ];
  for (const band of bands) {
    const shifted = moving && band.group.machineIds.every((id) => moving.has(id)) && dropPreview?.group.id !== band.group.id;
    const x = band.x + (shifted ? offset.x : 0);
    const right = band.right + (shifted ? offset.x : 0);
    const y = band.y + (shifted ? offset.y : 0);
    const bottom = band.bottom + (shifted ? offset.y : 0);
    const middle = (y + bottom) / 2;
    const snapping = dropPreview?.group.id === band.group.id;
    const description = {
      id: `group:${band.group.id}`,
      anchor: { x, y: middle }, accent: band.isOutput ? FLOOR_SELECTION : "#daba85",
      members: band.group.machineIds, active: snapping || band.group.machineIds.every((id) => selectedSet.has(id)),
    };
    const options = (w: number, h: number) => [
      [x - w - labelGap, middle - h / 2], [right + labelGap, middle - h / 2],
      [x - w - labelGap * 2.5, middle - h / 2], [right + labelGap * 2.5, middle - h / 2],
      [x, y - h - labelGap], [x, bottom + labelGap],
    ];
    const fullText = snapping ? "↳ Drop to join" : `⠿ ${band.name} · ${band.group.machineIds.length} × ${band.building}`;
    labelCandidates.push({
      ...floorLabel({ ...description, text: fullText }, labelSize, options),
      compact: snapping ? undefined : floorLabel({
        ...description, text: `⠿ ${band.group.machineIds.length} × ${band.building}`,
      }, labelSize, options),
    });
  }
  for (const label of visibleBoundaryLabels) {
    labelCandidates.push(floorLabel({
      id: `boundary:${label.id}`, text: label.caption, anchor: label, accent: materialColor(label.itemId),
    }, labelSize, (w, h) => [
      [label.x - w / 2, label.y - h / 2], [label.x + labelGap, label.y - h / 2],
      [label.x - w - labelGap, label.y - h / 2],
      [label.x - w / 2, label.y - labelGap - h], [label.x - w / 2, label.y + labelGap],
    ]));
  }
  const annotatedTracks = new Set(materialBadges.values());
  if (itemId || (scale >= 5 && laneIds.size <= 30)) {
    for (const segment of badgeSegments.values()) {
      if (!labelledBoundaryLanes.has(segment.laneId)) annotatedTracks.add(segment);
    }
  }
  for (const segment of annotatedTracks) {
    const { from, to } = segment;
    const x = (from.x + to.x) / 2;
    const y = (from.y + to.y) / 2;
    const shortName = shortRouteName(segment.itemName);
    const labelText = `${shortName} · ${trackCaption(segment)}`;
    const description = { id: `track:${segment.id}`, anchor: { x, y }, accent: materialColor(segment.itemId) };
    const options = (w: number, h: number) => from.x === to.x
      ? [[x + labelGap, y - h / 2], [x - w - labelGap, y - h / 2],
        [x + labelGap * 2, y - h / 2], [x - w - labelGap * 2, y - h / 2]]
      : [[x - w / 2, y - h - labelGap], [x - w / 2, y + labelGap],
        [x - w / 3, y - h - labelGap * 2], [x - w / 3, y + labelGap * 2]];
    const detailed = floorLabel({ ...description, text: labelText }, labelSize, options);
    const named = floorLabel({ ...description, text: shortName }, labelSize, options);
    labelCandidates.push({ ...detailed, compact: named });
  }
  const detailedLabels = placeFloorLabels(labelCandidates, layerBoxes, view);
  const decorated = new Set(detailedLabels.map(({ candidate }) => candidate.id));
  const compactLabels = labelCandidates.flatMap((candidate) =>
    candidate.compact && !decorated.has(candidate.id) ? [candidate.compact] : []);
  const floorLabels = [
    ...detailedLabels,
    ...placeFloorLabels(compactLabels, [...layerBoxes, ...detailedLabels.map(({ box }) => box)], view),
  ];
  const visibleLabelIds = new Set(floorLabels.map(({ candidate }) => candidate.id));
  const unlabeledRows = bands.filter(({ group }) => !visibleLabelIds.has(`group:${group.id}`));
  const zoomAnchor = useRef<{ clientX: number; clientY: number; point: FloorCoordinate } | null>(null);
  const previousFrame = useRef<{ x: number; y: number; scale: number; floorId: string } | null>(null);
  useLayoutEffect(() => {
    const anchor = zoomAnchor.current;
    const previous = previousFrame.current;
    previousFrame.current = { x, y, scale, floorId: floor.id };
    const viewportElement = canvasViewport.current;
    if (!viewportElement) return;
    if (!anchor) {
      if (camera && previous?.floorId === floor.id && previous.scale === scale) {
        viewportElement.scrollLeft += (previous.x - x) * scale;
        viewportElement.scrollTop += (previous.y - y) * scale;
      }
      return;
    }
    const transform = svg.current?.getScreenCTM();
    if (!transform) return;
    zoomAnchor.current = null;
    const mapped = new DOMPoint(anchor.point.x, anchor.point.y).matrixTransform(transform);
    const dx = mapped.x - anchor.clientX;
    const dy = mapped.y - anchor.clientY;
    const beforeX = viewportElement.scrollLeft;
    const beforeY = viewportElement.scrollTop;
    viewportElement.scrollLeft += dx;
    viewportElement.scrollTop += dy;
    // Native scrolling can stop at an edge. Keep the remaining correction
    // in the same world offset used by Space-drag.
    const remainingX = dx - (viewportElement.scrollLeft - beforeX);
    const remainingY = dy - (viewportElement.scrollTop - beforeY);
    if (Math.abs(remainingX) > .3 || Math.abs(remainingY) > .3) {
      setViewOffset((offset) => ({
        x: offset.x + remainingX / transform.a,
        y: offset.y + remainingY / transform.d,
      }));
    }
  }, [camera, x, y, scale, floor.id]);

  const changeFloor = (id: string) => {
    setActiveFloor(id);
    selectMachines([]);
    setCamera(null);
    setViewOffset({ x: 0, y: 0 });
    endPan();
    setPlacementPoint(null);
    setPlacementConfirmation(null);
    setNotice(null);
  };
  const commitMove = (ids: readonly string[], delta: FloorCoordinate, destination = floorIndex, snap = true) => {
    if (saving || ids.length === 0) return false;
    const moved = moveFloorSelection(layout, machines, ids, delta, destination, obstacles, snap);
    if (!moved) {
      setNotice("That move needs clear space. Try a different position.");
      return false;
    }
    if (destination === floorIndex) setCamera(fit);
    onEdit(moved.layout);
    setNotice(null);
    return true;
  };
  const updateGesture = (next: Gesture | null) => {
    gestureRef.current = next;
    setGesture(next);
  };
  const beginGesture = (event: PointerEvent, next: GestureStart) => {
    const inverse = svg.current?.getScreenCTM()?.inverse();
    if (!inverse) return;
    svg.current?.setPointerCapture(event.pointerId);
    updateGesture({ ...next, inverse });
  };
  const beginGroupMove = (event: PointerEvent<SVGGElement>, ids: string[]) => {
    if (tool !== "select" || saving || event.button !== 0 || gestureRef.current) return;
    const start = pointFromPointer(event);
    if (!start) return;
    event.stopPropagation();
    selectMachines(ids, true);
    beginGesture(event, { kind: "move", ids, pointerId: event.pointerId, start, end: start });
  };
  const pointFromPointer = (event: { clientX: number; clientY: number }, inverse = svg.current?.getScreenCTM()?.inverse()) => {
    if (!inverse) return null;
    const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(inverse);
    return { x: point.x, y: point.y };
  };
  const zoomBy = (direction: number, pointer?: { clientX: number; clientY: number }) => {
    const element = canvasViewport.current;
    if (!element || gestureRef.current || panDrag.current) return;
    const rect = element.getBoundingClientRect();
    const anchor = pointer ?? { clientX: rect.x + rect.width / 2, clientY: rect.y + rect.height / 2 };
    const point = pointFromPointer(anchor);
    const next = resizeFloorCamera(content, { width: viewport.width, height: viewport.height - 32 }, scale, direction);
    if (!point || next.scale === scale) return;
    setPlacementPoint(null);
    // Native wheel coordinates are getters, so a spread drops them.
    zoomAnchor.current = { clientX: anchor.clientX, clientY: anchor.clientY, point };
    setCamera(next);
  };
  const zoomHandler = useRef(zoomBy);
  zoomHandler.current = zoomBy;
  useEffect(() => {
    const element = canvasViewport.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => {
      if ((!event.ctrlKey && !event.metaKey) || !event.deltaY) return;
      event.preventDefault();
      zoomHandler.current(-event.deltaY, event);
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, []);
  const editGroup = (patch: Partial<Pick<FloorManifoldGroup, "spacing" | "inputSide" | "outputSide">>) => {
    if (!selectedGroup || saving) return;
    const edited = configureFloorGroup(layout, machines, selectedGroup.id, patch, obstacles);
    if (!edited) {
      setNotice("That spacing needs clear space at the end of the row.");
      return;
    }
    setCamera(fit);
    onEdit(edited.layout);
    setNotice(null);
  };
  const selectMaterial = (id: string) => {
    setItemId(id);
    if (tool === "bus") clearPlacementFeedback();
  };
  const placementProblem = (point: FloorCoordinate) => {
    if (placementRequirement) return placementRequirement;
    if (tool === "balancer" && preset) {
      const bounds = { ...point, id: "placement-preview", floor: floorIndex, width: preset.widthM, depth: preset.depthM, nodeKey: "", ports: [] };
      return overlapsFloorMachine(bounds, physicalObstacles) ? "The balancer needs a clear footprint." : null;
    }
    const atPoint = ({ x, y }: FloorCoordinate) => x === point.x && y === point.y;
    if (tool === "lift" && liftDestination) {
      const halfWidth = FLOOR_LIFT_HALF_WIDTH_M;
      const destination = floorIds.get(liftDestination.id)!;
      return [floorIndex, destination].some((level) => {
        const footprint = {
          id: "lift-preview", nodeKey: "", x: point.x - halfWidth, y: point.y - halfWidth,
          width: halfWidth * 2, depth: halfWidth * 2, ports: [], floor: level,
        };
        return overlapsFloorMachine(footprint, physicalObstacles) || waypointData.lifts.some((lift) =>
          (lift.fromFloor === level || lift.toFloor === level) &&
          Math.abs(lift.x - point.x) < halfWidth * 2 && Math.abs(lift.y - point.y) < halfWidth * 2);
      }) ? "Both floors need a clear 4 × 4 m lift footprint." : null;
    }
    if (tool === "bus" && shownBusPoints.some(atPoint)) return "This material already has a bus point here.";
    return physicalObstacles.some((machine) => machine.floor === floorIndex && point.x >= machine.x &&
      point.x <= machine.x + machine.width && point.y >= machine.y && point.y <= machine.y + machine.depth)
      ? "Choose a point outside equipment footprints." : null;
  };
  const placementPreviewProblem = placementPoint ? placementProblem(placementPoint) : null;
  const placeWaypoint = (point: { x: number; y: number }) => {
    if (saving || tool === "select") return;
    const blocked = placementProblem(point);
    if (blocked) {
      setPlacementConfirmation(null);
      setNotice(blocked);
      return;
    }
    const from = { ...point, floorId: floor.id };
    setPlacementPoint(null);
    setCamera(fit);
    if (tool === "balancer" && preset && moduleBelt) {
      const id = crypto.randomUUID();
      const placement = { ...from, id, inputCount: preset.inputCount, outputCount: preset.outputCount, mark: moduleBelt.mark };
      onEdit({ ...layout, balancers: [...(layout.balancers ?? []), placement] });
      setPlacementConfirmation(`${preset.label} placed at ${point.x}, ${point.y} m.`);
      setNotice(null);
      return;
    }
    const waypoints = { ...layout.waypoints };
    if (tool === "lift" && liftDestination) {
      waypoints[`${LIFT_PREFIX}${crypto.randomUUID()}`] = [from, { ...point, floorId: liftDestination.id }];
      setPlacementConfirmation(`Lift to ${liftDestination.name} placed at ${point.x}, ${point.y} m.`);
    } else if (tool === "bus" && itemId) {
      waypoints[itemId] = [...(waypoints[itemId] ?? []), from];
      setPlacementConfirmation(`${busMaterial} bus point added at ${point.x}, ${point.y} m.`);
    } else {
      return;
    }
    onEdit({ ...layout, waypoints });
    setNotice(null);
  };
  const handleCanvas = (event: PointerEvent<SVGSVGElement>) => {
    if (event.button !== 0 || saving || gestureRef.current) return;
    const point = pointFromPointer(event);
    if (!point) return;
    if (tool !== "select") {
      placeWaypoint({ x: Math.round(point.x), y: Math.round(point.y) });
      return;
    }
    const previous = event.shiftKey ? selectedIds : [];
    selectMachines(previous);
    beginGesture(event, { kind: "marquee", pointerId: event.pointerId, start: point, end: point, previous });
  };
  const finishGesture = (event: PointerEvent<SVGSVGElement>) => {
    const active = gestureRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    const end = pointFromPointer(event, active.inverse) ?? active.end;
    updateGesture(null);
    if (active.kind === "marquee") {
      selectMachines([...new Set([...active.previous, ...machinesInMarquee(shownMachines, active.start, end)])]);
    } else {
      const delta = { x: Math.round(end.x - active.start.x), y: Math.round(end.y - active.start.y) };
      if (delta.x || delta.y) commitMove(active.ids, delta);
    }
  };
  const placeByCoordinate = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const x = Number(fields.get("x"));
    const y = Number(fields.get("y"));
    if (Number.isInteger(x) && Number.isInteger(y)) placeWaypoint({ x, y });
  };
  const addFloor = () => {
    const id = crypto.randomUUID();
    onEdit({ ...layout, floors: [...layout.floors, { id, name: `Floor ${layout.floors.length}` }] });
    changeFloor(id);
  };
  const setPreset = (machine: PositionedMachine, blueprintId: string, wholeBank: boolean) => {
    const targets = wholeBank ? machines.filter((candidate) => candidate.nodeKey === machine.nodeKey) : [machine];
    const blueprint = blueprints.data?.find(({ id }) => id === blueprintId);
    const standard = standardMachineGeometry(machine.bank.buildingId);
    const size = blueprint ?? standard;
    if (!size) {
      setNotice("This machine has no verified standard footprint. Use a blueprint envelope to place it.");
      return;
    }
    const candidateIds = new Set(targets.map(({ id }) => id));
    const adjusted = machines.map((candidate) => candidateIds.has(candidate.id)
      ? { ...candidate, width: size.widthM, depth: size.depthM } : candidate);
    if (adjusted.some((candidate) => candidateIds.has(candidate.id) && overlapsFloorMachine(candidate, [...adjusted, ...modules.map(({ bounds }) => bounds)]))) {
      setNotice("The blueprint overlaps nearby machines. Move them to make room first.");
      return;
    }
    const placements = { ...layout.placements };
    for (const target of targets) {
      placements[target.id] = {
        ...placements[target.id],
        x: target.x, y: target.y, floorId: layout.floors[target.floor].id, blueprintId: blueprintId || undefined,
      };
    }
    onEdit({ ...layout, placements });
    setNotice(null);
  };
  const removeWaypoint = (key: string, index?: number) => {
    const waypoints = { ...layout.waypoints };
    if (index == null) delete waypoints[key];
    else waypoints[key] = (waypoints[key] ?? []).filter((_, pointIndex) => pointIndex !== index);
    setCamera(fit);
    onEdit({ ...layout, waypoints });
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-bg">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border bg-bg-raised px-4 py-3">
        <div>
          <h2 className="flex items-center gap-2 font-semibold"><Layers3 className="h-4 w-4 text-primary" /> Factory floor</h2>
          <p className="mt-1 text-xs text-fg-muted">8 × 8 m foundations · {floorHeightM} m floor spacing · {machines.length} placed machines</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span role="status" className="text-xs text-fg-muted">{saving ? "Saving…" : dirty ? "Unsaved floor changes" : "Floor saved"}</span>
          {dirty && <Button variant="ghost" disabled={saving} onClick={onDiscard}>Discard edits</Button>}
          <Button onClick={onSave} disabled={!dirty || saving}><Save className="h-4 w-4" /> Save floor</Button>
        </div>
      </header>
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-b border-border bg-bg-raised/70 px-4 py-2.5">
        <label className="flex items-center gap-2 text-sm">Routing
          <select className={FIELD} value={strategy} disabled={saving}
            onChange={(event) => onEdit({ ...layout, routingStrategy: event.target.value === "balanced" ? "balanced" : "manifold" })}>
            <option value="manifold">Manifold</option>
            <option value="balanced">Balanced</option>
          </select>
        </label>
        <label className="flex items-center gap-2 text-sm">Design tier
          <select className={FIELD} value={layout.designTier ?? ""} disabled={saving}
            onChange={(event) => onEdit({ ...layout, designTier: event.target.value === "" ? undefined : Number(event.target.value) })}>
            <option value="">Follow playthrough · Tier {currentTier}</option>
            {Array.from({ length: 10 }, (_, tier) => <option key={tier} value={tier}>Tier {tier}</option>)}
          </select>
        </label>
        <label className="flex items-center gap-2 text-sm">Auto-placement
          <select className={FIELD} value={layout.placementDensity ?? "compact"} disabled={saving}
            onChange={(event) => onEdit({ ...layout, placementDensity: event.target.value === "roomy" ? "roomy" : "compact" })}>
            <option value="compact">Compact</option>
            <option value="roomy">Roomy</option>
          </select>
        </label>
        <p className="text-xs text-fg-muted">
          {strategy === "manifold" ? "Shared trunks · branches fill as the line warms up" : "Balanced supply · dedicated or equal-rate branches"}
          {beltData && (() => {
            const fastest = [...beltData].filter((belt) => belt.unlockTier <= designTier).sort((a, b) => b.itemsPerMinute - a.itemsPerMinute)[0];
            return fastest ? ` · Mk.${fastest.mark} max ${fastest.itemsPerMinute}/min per belt` : "";
          })()}
        </p>
        {designTier > currentTier && <span className="text-xs text-warning">Design tier is ahead of this playthrough.</span>}
      </div>
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2">
        <label className="flex items-center gap-2 text-sm">Floor
          <select className={FIELD} value={floor.id} onChange={(event) => changeFloor(event.target.value)}>
            {layout.floors.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
        </label>
        <Button variant="ghost" disabled={saving || layout.floors.length >= 32} onClick={addFloor}><Plus className="h-4 w-4" /> Add floor</Button>
        <label className="flex items-center gap-2 text-sm">Floor spacing
          <select className={FIELD} value={floorHeightM} disabled={saving}
            onChange={(event) => onEdit({ ...layout, floorHeightM: Number(event.target.value) })}>
            {Array.from(new Set([floorHeightM, 8, 12, 16, 20, 24, 32, 40, 48])).sort((a, b) => a - b)
              .map((height) => <option key={height} value={height}>{height} m</option>)}
          </select>
        </label>
        <div role="group" aria-label="Floor zoom" className="flex items-center gap-0.5 rounded-md border border-border">
          <Button variant="ghost" aria-label="Zoom out" title="Zoom out (−)" onClick={() => zoomBy(-1)}><Minus className="h-4 w-4" /></Button>
          <span className="min-w-11 text-center text-xs tabular-nums" aria-label="Floor zoom level">{Math.round(scale / SCALE_AT_100_PERCENT * 100)}%</span>
          <Button variant="ghost" aria-label="Zoom in" title="Zoom in (+)" onClick={() => zoomBy(1)}><Plus className="h-4 w-4" /></Button>
          <Button variant="ghost" aria-label="Fit floor" onClick={() => {
            zoomAnchor.current = null;
            setCamera(null);
            setViewOffset({ x: 0, y: 0 });
            setPlacementPoint(null);
            canvasViewport.current?.scrollTo(0, 0);
          }}>Fit</Button>
        </div>
        <label className="ml-auto flex items-center gap-2 text-sm">Material
          <select className={FIELD} value={itemId} onChange={(event) => selectMaterial(event.target.value)}>
            <option value="">All routes</option>
            {materials.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select>
        </label>
      </div>
      {error && <p role="alert" className="border-b border-danger/30 bg-danger/10 px-4 py-2 text-sm text-danger">{error}</p>}
      <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_minmax(220px,296px)]">
        <div ref={canvasViewport} className="min-w-0 overflow-auto" style={{ background: MATERIAL_CANVAS }}>
          <div className="sticky top-0 z-10 flex min-w-max flex-wrap items-center gap-x-4 gap-y-1 border-b border-border bg-[#192637] px-4 py-2 text-xs text-fg-muted">
            <span className="font-semibold text-primary">↑ Finished products</span>
            <span>↓ Raw inputs</span>
            <span><svg aria-hidden="true" className="mr-1 inline-block h-2 w-4" viewBox="0 0 16 8">
              <path d="M1 4H15" stroke="currentColor" strokeWidth="4" />
              <path d="M1 4H15" stroke={MATERIAL_CANVAS} strokeWidth="1.5" strokeDasharray="3 2" />
            </svg>Belt</span>
            <span><svg aria-hidden="true" className="mr-1 inline-block h-2 w-4" viewBox="0 0 16 8">
              <path d="M1 2H15M1 6H15" stroke="currentColor" strokeWidth="1.3" />
              <path d="M1 4H15" stroke="currentColor" strokeWidth=".7" strokeDasharray="3 2" />
            </svg>Pipe</span>
            <span className="inline-flex items-center gap-1" title="A lift moves items between belt heights. Hover a lift to see its endpoints.">
              <svg aria-hidden="true" className="h-4 w-4" viewBox="-1.6 -1.6 3.2 3.2"><DeviceArtwork kind="lift" /></svg>
              Conveyor lift
            </span>
            <span title="Chevrons point in the direction items travel">› Flow direction</span>
            <span>Hold Space + drag to pan</span>
            {tool !== "select" && <span className="font-semibold text-primary">{activeTool.label} active</span>}
            {floorSegments.some(({ from, to }) => from.elevationM || to.elevationM) && <span title="The wider casing marks a belt above the floor.">↑ Raised belt</span>}
            <span className="ml-auto font-mono">
              {occupied && <span title={`${occupied.width} × ${occupied.height} m · planned footprint`}>
                {occupied.width / FOUNDATION_M} × {occupied.height / FOUNDATION_M} foundations ·{" "}
              </span>}
              {shownMachines.length} machines · {laneIds.size} routed lanes
            </span>
          </div>
          <svg ref={svg} width={fit.width * scale} height={canvasHeight}
            viewBox={`${view.x} ${view.y} ${view.width} ${canvasHeight / scale}`} onPointerDown={handleCanvas}
            onPointerEnter={() => { pointerOnCanvas.current = true; }}
            onPointerLeave={() => { pointerOnCanvas.current = false; setPlacementPoint(null); }}
            onPointerDownCapture={(event) => {
              if (!spaceRef.current || event.button !== 0 || panDrag.current || gestureRef.current) return;
              const matrix = event.currentTarget.getScreenCTM();
              if (!matrix) return;
              event.preventDefault();
              event.stopPropagation();
              event.currentTarget.setPointerCapture(event.pointerId);
              panDrag.current = {
                pointerId: event.pointerId, x: event.clientX, y: event.clientY,
                start: viewOffset, scale: Math.hypot(matrix.a, matrix.b),
              };
              setPlacementPoint(null);
              setPanning(true);
            }}
            onPointerMove={(event) => {
              const drag = panDrag.current;
              if (drag?.pointerId === event.pointerId) {
                setViewOffset({
                  x: drag.start.x - (event.clientX - drag.x) / drag.scale,
                  y: drag.start.y - (event.clientY - drag.y) / drag.scale,
                });
                return;
              }
              const active = gestureRef.current;
              const end = active?.pointerId === event.pointerId ? pointFromPointer(event, active.inverse) : null;
              if (active && end && (end.x !== active.end.x || end.y !== active.end.y)) updateGesture({ ...active, end });
              if (!active && tool !== "select" && !spaceRef.current && !placementRequirement) {
                const point = pointFromPointer(event);
                if (point) {
                  const x = Math.round(point.x);
                  const y = Math.round(point.y);
                  if (placementPoint?.x !== x || placementPoint.y !== y) {
                    setPlacementPoint({ x, y });
                    if (notice) setNotice(null);
                  }
                }
              }
            }}
            onPointerUp={(event) => { endPan(event.pointerId); finishGesture(event); }}
            onPointerCancel={(event) => { endPan(event.pointerId); updateGesture(null); }}
            onLostPointerCapture={(event) => { endPan(event.pointerId); if (gestureRef.current) updateGesture(null); }}
            onKeyDown={(event) => {
              if (panDrag.current) {
                if (event.key === "Escape") endPan();
                return;
              }
              if (event.key === "Escape") {
                if (tool !== "select") chooseTool("select");
                else { updateGesture(null); selectMachines([]); }
              }
              if (["+", "=", "-"].includes(event.key)) {
                event.preventDefault();
                zoomBy(event.key === "-" ? -1 : 1);
              }
              if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a") {
                event.preventDefault();
                selectMachines(shownMachines.map(({ id }) => id));
              }
              const keys: Record<string, FloorCoordinate> = {
                ArrowLeft: { x: -1, y: 0 }, ArrowRight: { x: 1, y: 0 },
                ArrowUp: { x: 0, y: -1 }, ArrowDown: { x: 0, y: 1 },
              };
              if (tool === "select" && selection.length && keys[event.key]) {
                event.preventDefault();
                const { x, y } = keys[event.key];
                const step = event.shiftKey ? FOUNDATION_M : 1;
                commitMove(selectedIds, { x: x * step, y: y * step }, floorIndex, false);
              }
            }}
            tabIndex={0}
            aria-label={`${floor.name} foundation grid`}
            className={`block select-none touch-none focus-visible:outline-2 focus-visible:outline-inset focus-visible:outline-sky-400 ${panning ? "cursor-grabbing" : spaceHeld ? "cursor-grab" : tool !== "select" ? placementRequirement || placementPreviewProblem ? "cursor-not-allowed" : "cursor-crosshair" : ""}`}>
            <defs>
              <pattern id={metreGridId} width="1" height="1" patternUnits="userSpaceOnUse">
                <path d="M 1 0 H 0 V 1" fill="none" stroke="#233548" strokeWidth=".06" />
              </pattern>
              <pattern id={gridId} width={FOUNDATION_M} height={FOUNDATION_M} patternUnits="userSpaceOnUse">
                <rect width="8" height="8" fill="none" stroke={FLOOR_GRID} strokeWidth=".12" />
                <circle r=".17" fill="#55728a" />
                <path d="M 0 1 V 0 H 1" fill="none" stroke="#55728a" strokeWidth=".14" />
              </pattern>
            </defs>
            {occupied && <rect {...occupied} fill={MATERIAL_FLOOR} pointerEvents="none" />}
            {scale >= 8 && <rect {...view} height={canvasHeight / scale} fill={`url(#${metreGridId})`} />}
            <rect {...view} height={canvasHeight / scale} fill={`url(#${gridId})`} />
            {occupied && <rect {...occupied} fill="none" stroke="#63839b" strokeDasharray="1 .7" strokeWidth=".14" pointerEvents="none" />}
            <g>
              {bands.map(({ group, x, y, right, bottom, name, building, isOutput }) => {
                const allSelected = group.machineIds.every((id) => selectedSet.has(id));
                const allMoving = moving && group.machineIds.every((id) => moving.has(id));
                const snapping = dropPreview?.group.id === group.id;
                return (
                  <g key={group.id} role="button" tabIndex={0} aria-pressed={allSelected}
                    aria-label={`${name} group · ${group.machineIds.length} × ${building}`}
                    transform={allMoving && !snapping ? `translate(${offset.x} ${offset.y})` : undefined}
                    className={`focus-visible:outline-2 focus-visible:outline-primary ${spaceHeld || tool !== "select" ? "cursor-inherit" : "cursor-grab active:cursor-grabbing"}`}
                    onKeyDown={(event) => {
                      if (event.key !== "Enter" && event.key !== " ") return;
                      event.preventDefault();
                      selectMachines(group.machineIds, true);
                    }}
                    onPointerDown={(event) => beginGroupMove(event, group.machineIds)}>
                    <title>{name} · {group.machineIds.length} × {building}. Drag the group or move a machine away to start another group.</title>
                    <rect x={x - 1.2} y={y - 1.3} width={right - x + 2.4} height={bottom - y + 2.6}
                      fill={snapping ? "#21484d" : isOutput ? "#20394e" : "#2a2c32"} fillOpacity=".82"
                      stroke={snapping || allSelected ? FLOOR_SELECTION : isOutput ? "#4d7c99" : "#7b6c56"}
                      strokeWidth={snapping ? ".45" : ".22"} rx=".45" />
                  </g>
                );
              })}
            </g>
            <g pointerEvents="none">
              {transportLayers.map(([elevation, { segments, devices }]) => (
                <g key={elevation} data-elevation-m={elevation}>
                  {segments.map((segment) => <Track key={segment.id} segment={segment}
                    color={materialColor(segment.itemId)}
                    dash={materialRouteDash(segment.itemId, 1, routePatterns)} scale={scale} />)}
                  {elevation === 0 && placedModules.map(({ placement, shape }) => <BalancerModule key={placement.id}
                    placement={placement} shape={shape} tierAvailable={designTier >= shape.minimumTier && beltOptions.some(({ mark }) => mark === placement.mark)} />)}
                  {devices.map((device) => {
                    const terminal = device.kind === "entry" || device.kind === "exit";
                    const vertical = device.kind === "riser"
                      ? liftDirections.get(liftKey(device.itemId, device.point.x, device.point.y)) : undefined;
                    const label = terminal
                      ? `${materials.find(([id]) => id === device.itemId)?.[1] ?? device.itemId} ${device.kind === "entry" ? "input" : "output"}`
                      : device.kind === "riser" ? `Conveyor lift · ${device.baseElevationM ?? 0} m ↔ ${elevation} m · connects to a raised belt`
                        : device.role === "top-up" ? "Top-up merger · restores capacity after earlier taps" : device.kind;
                    const caption = elevation > 0 && device.kind !== "riser" ? `${label} · +${elevation} m` : label;
                    const rotation = device.direction ? COURSE_ANGLE[device.direction] : 0;
                    return (
                      <g key={device.id} role="img" aria-label={caption}
                        pointerEvents="painted"
                        transform={`translate(${device.point.x} ${device.point.y})`}>
                        <title>{caption}</title>
                        <g transform={terminal ? `rotate(${rotation}) scale(.5)` : undefined}>
                          <DeviceArtwork kind={device.kind} vertical={vertical} />
                        </g>
                        {device.role === "top-up" && (
                          <circle cx="1.75" cy="-1.75" r=".54" fill="#0a806f" stroke={MATERIAL_CANVAS} strokeWidth=".2">
                            <title>Top-up feed</title>
                          </circle>
                        )}
                      </g>
                    );
                  })}
                  {elevation === 0 && shownLifts.map((lift) => <g key={lift.id} role="img" pointerEvents="painted"
                    aria-label={`Conveyor lift · ${layout.floors[lift.fromFloor]?.name} ↔ ${layout.floors[lift.toFloor]?.name}`}
                    transform={`translate(${lift.x} ${lift.y})`}>
                    <title>Conveyor lift · {layout.floors[lift.fromFloor]?.name} ↔ {layout.floors[lift.toFloor]?.name}</title>
                    <DeviceArtwork kind="lift" />
                  </g>)}
                  {elevation === 0 && shownBusPoints.map((point, index) => <circle key={index} cx={point.x} cy={point.y} r=".6" className="fill-warning" />)}
                </g>
              ))}
            </g>
            {shownMachines.map((machine) => {
              const isMoving = moving?.has(machine.id);
              const inDropRow = dropPreview?.group.machineIds.includes(machine.id);
              const planned = isMoving || inDropRow ? dropPreview?.positions[machine.id] : undefined;
              const x = planned?.x ?? machine.x + (isMoving ? offset.x : 0);
              const y = planned?.y ?? machine.y + (isMoving ? offset.y : 0);
              const isSelected = selectedSet.has(machine.id);
              return (
                <g key={machine.id} transform={`translate(${x} ${y})`}
                  role="button" tabIndex={0} aria-pressed={isSelected}
                  aria-label={`${machine.bank.buildingName} ${machine.ordinal + 1} · ${machine.bank.itemName}`}
                  className={`focus-visible:outline-2 focus-visible:outline-primary ${spaceHeld || tool !== "select" ? "cursor-inherit" : "cursor-grab active:cursor-grabbing"}`}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter" && event.key !== " ") return;
                    event.preventDefault();
                    selectMachines(event.shiftKey
                      ? isSelected ? selectedIds.filter((id) => id !== machine.id) : [...selectedIds, machine.id]
                      : [machine.id]);
                  }}
                  onPointerDown={(event) => {
                    if (tool !== "select" || saving || event.button !== 0 || gestureRef.current) return;
                    event.stopPropagation();
                    const start = pointFromPointer(event);
                    if (!start) return;
                    const additive = event.shiftKey || event.metaKey || event.ctrlKey;
                    const ids = additive
                      ? isSelected ? selectedIds.filter((id) => id !== machine.id) : [...selectedIds, machine.id]
                      : isSelected && !entireGroupSelected ? selectedIds : [machine.id];
                    selectMachines(ids);
                    if (ids.includes(machine.id)) {
                      beginGesture(event, { kind: "move", ids, pointerId: event.pointerId, start, end: start });
                    }
                  }}>
                  <title>{machine.bank.buildingName} {machine.ordinal + 1} · {machine.bank.recipeName} · {machine.width} × {machine.depth} m</title>
                  <MachineArtwork buildingId={machine.bank.buildingId} width={machine.width} depth={machine.depth} selected={isSelected} />
                  {isSelected && <rect width={machine.width} height={machine.depth} fill="none" stroke={FLOOR_SELECTION}
                    strokeWidth=".26" strokeDasharray="1 .36" pointerEvents="none" />}
                  {machine.ports.map((port, index) =>
                    <circle key={index} cx={port.x - machine.x} cy={port.y - machine.y} r=".32"
                      fill={port.direction === "in" ? "#f2b46b" : "#83e7dc"} stroke={MATERIAL_CANVAS} strokeWidth=".11" />)}
                </g>
              );
            })}
            <g aria-hidden="true" pointerEvents="none" data-floor-annotations>
              {floorLabels.map(({ candidate, box }) => (
                <g key={candidate.id} data-floor-label={candidate.id} transform={`translate(${box.x} ${box.y})`}
                  pointerEvents={candidate.members && tool === "select" ? "all" : "none"}
                  className={candidate.members && tool === "select" && !spaceHeld ? "cursor-grab active:cursor-grabbing" : undefined}
                  onPointerDown={candidate.members ? (event) => beginGroupMove(event, candidate.members!) : undefined}>
                  <rect width={box.width} height={box.height} rx={3 / scale} fill={FLOOR_LABEL}
                    stroke={candidate.active ? FLOOR_SELECTION : "#42596e"} strokeWidth={1 / scale} />
                  <path d={`M ${2.5 / scale} ${3 / scale} V ${box.height - 3 / scale}`}
                    stroke={candidate.accent} strokeWidth={1.5 / scale} strokeLinecap="round" />
                  <text x={6 / scale} y={box.height / 2} dominantBaseline="central"
                    fill="var(--color-fg)" fontSize={labelSize} fontWeight="600">{candidate.text}</text>
                </g>
              ))}
            </g>
            {placementPoint && tool !== "select" && !placementRequirement && !spaceHeld && (
              <g data-placement-preview={placementPreviewProblem ? "blocked" : "ready"} pointerEvents="none"
                transform={`translate(${placementPoint.x} ${placementPoint.y})`}
                color={placementPreviewProblem ? "#ff9a87" : FLOOR_SELECTION}>
                {tool === "balancer" && preset && <rect width={preset.widthM} height={preset.depthM}
                  fill="currentColor" fillOpacity=".12" stroke="currentColor" strokeWidth=".35" strokeDasharray="1 .6" />}
                <circle r="1.35" fill={MATERIAL_CANVAS} stroke="currentColor" strokeWidth=".27" />
                <path d={placementPreviewProblem ? "M-.65-.65L.65.65M-.65.65L.65-.65" : "M-2.1 0H2.1M0-2.1V2.1"}
                  fill="none" stroke="currentColor" strokeWidth=".32" />
              </g>
            )}
            <g pointerEvents="none" aria-label="One 8 metre foundation" transform={`translate(${rulerX} ${rulerY})`}>
              <path d="M 0 0 V 2 M 0 1 H 8 M 8 0 V 2" fill="none" stroke="#a6bbce" strokeWidth=".23" />
              <text x="4" y="4.1" textAnchor="middle" fontSize={Math.max(1, 10 / scale)}
                fill="#a6bbce" stroke={MATERIAL_CANVAS} strokeWidth=".35" paintOrder="stroke">8 m</text>
            </g>
            {gesture?.kind === "marquee" && <rect {...selectionBounds(gesture.start, gesture.end)}
              pointerEvents="none" fill="#207caa" fillOpacity=".16" stroke="#207caa" strokeWidth=".22" strokeDasharray=".7 .4" />}
          </svg>
        </div>
        <aside ref={toolbox} className="space-y-4 overflow-y-auto border-l border-border bg-bg-raised p-3 text-sm" aria-label="Floor controls">
          <section className="space-y-2.5 border-b border-border pb-3" aria-label="Floor tools">
            <h3 className="font-semibold">Floor tools</h3>
            <div className="grid auto-rows-fr grid-cols-2 gap-1.5" aria-label="Choose a floor tool">
              {FLOOR_TOOLS.map(({ id, label, icon: Icon }) => (
                <Button key={id} variant="ghost" aria-pressed={tool === id}
                  className={`min-w-0 justify-start whitespace-normal border px-2 text-left text-xs ${tool === id ? "border-primary/45 bg-primary/10 font-semibold text-primary" : "border-border"}`}
                  onClick={() => chooseTool(id)}>
                  <Icon className="h-3.5 w-3.5 shrink-0" />{label}
                </Button>
              ))}
            </div>
            <div className="space-y-1 rounded-md border border-border bg-bg px-2.5 py-2">
              {tool !== "select" && <div className="flex items-center justify-between gap-2 text-xs">
                <span className={placementRequirement || placementPreviewProblem ? "font-semibold text-warning" : "font-semibold text-primary"}>
                  {saving ? "Saving floor" : placementRequirement ? "Setup needed" : placementPreviewProblem ? "Blocked here" : "Ready to place"}
                </span>
                <Button variant="ghost" className="h-auto px-1 py-0.5 text-xs" title="Return to Select & move (Esc)"
                  onClick={() => chooseTool("select")}>Done</Button>
              </div>}
              <p className="text-xs leading-relaxed text-fg-muted">{toolHint}</p>
            </div>
            {tool === "lift" && liftDestination && (
              <label className="flex flex-wrap items-center gap-2">Lift connects to
                <select className={FIELD} value={liftDestination.id} onChange={(event) => { setLiftTarget(event.target.value); clearPlacementFeedback(); }}>
                  {targetFloors.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
                </select>
              </label>
            )}
            {tool === "bus" && <label className="flex flex-col gap-1 text-xs">Material to route
              <select className={FIELD} value={itemId} onChange={(event) => selectMaterial(event.target.value)}>
                <option value="">Choose material</option>
                {materials.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
              </select>
            </label>}
            {tool === "balancer" && (
              <div className="space-y-2">
                <div className="flex flex-wrap gap-1" aria-label="Common balancers">
                  {([[2, 3], [3, 2], [5, 3]] as const).map(([inputs, outputs]) => {
                    const option = getBalancerPreset(inputs, outputs);
                    return option && <Button key={option.id} variant="ghost" aria-pressed={presetId === option.id}
                      onClick={() => { setPresetId(option.id); clearPlacementFeedback(); }}>{inputs} → {outputs}</Button>;
                  })}
                </div>
                <label className="flex flex-col gap-1 text-xs">Balancer preset
                  <select className={FIELD} value={presetId} onChange={(event) => { setPresetId(event.target.value); clearPlacementFeedback(); }}>
                    {BALANCER_PRESETS.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
                  </select>
                </label>
                <label className="flex items-center justify-between gap-2 text-xs">Belt mark
                  <select className={FIELD} value={moduleBelt?.mark ?? ""} onChange={(event) => { setPresetMark(Number(event.target.value)); clearPlacementFeedback(); }}>
                    {beltOptions.map(({ mark, itemsPerMinute }) => <option key={mark} value={mark}>Mk.{mark} · {itemsPerMinute}/min</option>)}
                  </select>
                </label>
                {preset && moduleBelt && <>
                  <svg aria-label={`${preset.label} layout preview`} viewBox={`-3 -5 ${preset.widthM + 6} ${preset.depthM + 8}`}
                    className="h-28 w-full rounded-md border border-border" style={{ background: MATERIAL_CANVAS }}>
                    <BalancerModule shape={preset} tierAvailable placement={{
                      id: "preview", inputCount: preset.inputCount, outputCount: preset.outputCount,
                      mark: moduleBelt.mark, floorId: floor.id, x: 0, y: 0,
                    }} />
                  </svg>
                  <p className="text-xs text-fg-muted">{preset.widthM} × {preset.depthM} m · up to {feedLimit(preset, moduleBelt.itemsPerMinute)}/min per equal inlet</p>
                  {designTier < preset.minimumTier && <p className="text-xs text-warning">This balancer needs Tier {preset.minimumTier}.</p>}
                  <details className="text-xs text-fg-muted">
                    <summary className="cursor-pointer">Construction notes</summary>
                    {preset.crossings.length > 0 && <p className="mt-1 text-warning">Circles mark crossings that need separate elevations.</p>}
                    {preset.sharedAisles.length > 0 && <p className="mt-1 text-warning">Offset or elevate belts that share an aisle.</p>}
                    <ul className="list-inside list-disc space-y-1 pt-1">{preset.notes.map((note) => <li key={note}>{note}</li>)}</ul>
                  </details>
                </>}
              </div>
            )}
            {tool !== "select" && !placementRequirement && <details className="text-xs">
              <summary className="cursor-pointer font-medium text-fg-muted">Enter coordinates</summary>
              <form className="flex flex-wrap items-end gap-1.5" onSubmit={placeByCoordinate}>
                <label className="flex flex-col gap-1 text-xs">X (m)<input name="x" type="number" required step="1" className={`w-16 ${FIELD}`} /></label>
                <label className="flex flex-col gap-1 text-xs">Y (m)<input name="y" type="number" required step="1" className={`w-16 ${FIELD}`} /></label>
                <Button type="submit" variant="ghost" disabled={saving}>Place</Button>
              </form>
            </details>}
            {placementPreviewProblem && <p className="text-xs text-warning">{placementPreviewProblem}</p>}
            {notice && <p role="status" className="text-warning">{notice}</p>}
            {placementConfirmation && <p role="status" className="text-xs font-medium text-primary">{placementConfirmation}</p>}
          </section>
          {tool === "select" && <><section className="space-y-2 border-b border-border pb-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="font-semibold">Selection</h3>
              {!!shownMachines.length && <Button variant="ghost" className="text-xs"
                onClick={() => selectMachines(shownMachines.map(({ id }) => id))}>Select all machines</Button>}
            </div>
            {selection.length === 0 ? <p className="text-xs text-fg-muted">Select a machine or a row label to see its settings.</p> : <>
              <p role="status" className="font-medium">{selection.length} {selection.length === 1 ? "machine" : "machines"} selected</p>
              <p className="text-xs text-fg-muted">Nudge 1 m</p>
              <div className="flex flex-wrap items-center gap-1" aria-label="Move selection">
                {([
                  ["west", -1, 0, ArrowLeft], ["east", 1, 0, ArrowRight],
                  ["north", 0, -1, ArrowUp], ["south", 0, 1, ArrowDown],
                ] as const).map(([side, x, y, Icon]) => (
                  <Button key={side} variant="ghost" aria-label={`Move selection ${side} one metre`} disabled={saving}
                    onClick={() => commitMove(selectedIds, { x, y }, floorIndex, false)}><Icon className="h-4 w-4" /></Button>
                ))}
                <Button variant="ghost" onClick={() => selectMachines([])}>Clear</Button>
              </div>
              {layout.floors.length > 1 && <label className="flex items-center justify-between gap-1 text-xs">Move to floor
                <select className={FIELD} value={floor.id} disabled={saving}
                  onChange={(event) => {
                    const index = floorIds.get(event.target.value);
                    if (index != null && commitMove(selectedIds, { x: 0, y: 0 }, index, false)) {
                      setCamera(null);
                      setViewOffset({ x: 0, y: 0 });
                      setActiveFloor(event.target.value);
                    }
                  }}>
                  {layout.floors.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
                </select>
              </label>}
            </>}
            {unlabeledRows.length > 0 && (
              <details open className="text-xs">
                <summary className="cursor-pointer font-medium">Machine rows</summary>
                <div className="mt-1 space-y-1">
                  {unlabeledRows.map(({ group, name, building }) => (
                    <button key={group.id} type="button" onClick={() => selectMachines(group.machineIds, true)}
                      className="block w-full rounded border border-border px-2 py-1.5 text-left hover:border-primary">
                      {name} · {group.machineIds.length} × {building}
                    </button>
                  ))}
                </div>
              </details>
            )}
          </section>
          {selectedGroup && (
            <section className="space-y-2 border-b border-border pb-3" aria-label="Manifold group">
              <div className="flex items-center justify-between gap-2">
                <h3 className="flex items-center gap-1.5 font-semibold"><GripHorizontal className="h-4 w-4" /> Manifold group</h3>
                {selection.length < selectedGroup.machineIds.length && <Button variant="ghost"
                  onClick={() => selectMachines(selectedGroup.machineIds, true)}>Select group</Button>}
              </div>
              {selectedBand && <p className="text-xs text-fg-muted">{selectedBand.name} · {selectedGroup.machineIds.length} × {selectedBand.building} · {selectedBand.right - selectedBand.x} × {selectedBand.bottom - selectedBand.y} m</p>}
              <p className="text-xs text-fg-muted">Set the gap between machines and where the trunk belts meet the row.</p>
              <label className="flex items-center justify-between gap-2 text-xs">Machine spacing (m)
                <input className={`w-16 tabular-nums ${FIELD}`} type="number" min={MIN_GROUP_SPACING} max={MAX_GROUP_SPACING} step={1}
                  disabled={saving} value={selectedGroup.spacing} onChange={(event) => {
                    if (event.currentTarget.validity.valid && Number.isInteger(event.currentTarget.valueAsNumber)) {
                      editGroup({ spacing: event.currentTarget.valueAsNumber });
                    }
                  }} />
              </label>
              {(["inputSide", "outputSide"] as const).map((side) => (
                <label key={side} className="flex items-center justify-between gap-2 text-xs">
                  {side === "inputSide" ? "Belt entry" : "Belt exit"}
                  <select className={FIELD} disabled={saving} value={selectedGroup[side]}
                    onChange={(event) => editGroup({ [side]: event.target.value === "east" ? "east" : "west" })}>
                    <option value="west">West · left</option>
                    <option value="east">East · right</option>
                  </select>
                </label>
              ))}
            </section>
          )}
          {selected && (
            <section className="space-y-2 border-b border-border pb-3">
              <div className="flex items-center gap-2">
                <Icon itemId={selected.bank.buildingId} alt="" className="h-8 w-8" />
                <div>
                  <h3 className="font-semibold">{selected.bank.buildingName} {selected.ordinal + 1}</h3>
                  <p className="text-xs text-fg-muted">{selected.bank.recipeName} · {selected.width} × {selected.depth} m</p>
                </div>
              </div>
              <p className="text-xs tabular-nums text-fg-muted">Grid {selected.x}, {selected.y} m</p>
              <details className="space-y-2 text-xs">
                <summary className="cursor-pointer font-medium">Blueprint & footprint</summary>
              <label className="flex flex-col gap-1 text-xs">Building envelope
                <select className={FIELD} value={selected.blueprintId ?? ""} disabled={saving || !blueprints.isSuccess}
                  onChange={(event) => setPreset(selected, event.target.value, false)}>
                  <option value="">Standard machine</option>
                  {(blueprints.data ?? []).filter((blueprint) => blueprint.buildingId === selected.bank.buildingId)
                    .map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
                </select>
              </label>
              <Button variant="ghost" onClick={() => selectMachines(shownMachines
                .filter((machine) => machine.nodeKey === selected.nodeKey).map(({ id }) => id))}>Select machine bank</Button>
              <Button variant="ghost" disabled={saving || !blueprints.isSuccess}
                onClick={() => setPreset(selected, selected.blueprintId ?? "", true)}>Use for this machine bank</Button>
              <Button variant="ghost" disabled={saving || !blueprints.isSuccess}
                onClick={() => { saveBlueprint.reset(); setEditingBlueprint(true); }}>Create blueprint</Button>
              </details>
            </section>
          )}</>}
          {unplaced.length > 0 && (
            <section className="space-y-1 border-b border-border pb-3">
              <h3 className="font-semibold">Unplaced machines</h3>
              <ul className="list-inside list-disc space-y-1 text-xs text-fg-muted">
                {unplaced.map(({ bank, count }) => <li key={bank.nodeKey}>{count} × {bank.buildingName} · {bank.recipeName}</li>)}
              </ul>
            </section>
          )}
          {placedModules.length > 0 && (
            <details className="space-y-2 border-b border-border pb-3">
              <summary className="cursor-pointer font-semibold">Placed balancers ({placedModules.length})</summary>
              {placedModules.map(({ placement, shape }) => (
                <div key={placement.id} className="flex items-center justify-between gap-2 rounded-lg border border-border px-2 py-1.5 text-xs">
                  <div>
                    <span className="font-medium">{shape.label} · Mk.{placement.mark}</span>
                    <p className={designTier >= shape.minimumTier && beltOptions.some(({ mark }) => mark === placement.mark) ? "text-fg-muted" : "text-danger"}>
                      {designTier >= shape.minimumTier && beltOptions.some(({ mark }) => mark === placement.mark) ? "Terminals unconnected" : "Above design tier"}
                    </p>
                  </div>
                  <Button variant="ghost" disabled={saving} onClick={() => {
                    setCamera(fit);
                    onEdit({ ...layout, balancers: layout.balancers?.filter(({ id }) => id !== placement.id) });
                  }}>Remove</Button>
                </div>
              ))}
            </details>
          )}
          {waypointEntries.length > 0 && (
            <details className="space-y-2 border-b border-border pb-3">
              <summary className="cursor-pointer font-semibold">Placed lifts and bus points</summary>
              {waypointEntries.map(([id, points]) => id.startsWith(LIFT_PREFIX)
                ? <div key={id} className="flex items-center justify-between gap-2 text-xs">
                    <span>Lift at {points[0]?.x}, {points[0]?.y} m</span>
                    <Button variant="ghost" disabled={saving} onClick={() => removeWaypoint(id)}>Remove</Button>
                  </div>
                : points.map((point, index) => <div key={`${id}-${index}`} className="flex items-center justify-between gap-2 text-xs">
                    <span>{materials.find(([material]) => material === id)?.[1] ?? id} · {point.x}, {point.y} m</span>
                    <Button variant="ghost" disabled={saving} onClick={() => removeWaypoint(id, index)}>Remove</Button>
                  </div>))}
            </details>
          )}
          {traffic.size > 0 && (
            <section className="space-y-2 border-b border-border pb-3">
              <h3 className="font-semibold">Route visibility</h3>
              <p className="text-xs text-fg-muted">Match the line pattern, or choose a material to isolate its routes.</p>
              {materials.map(([id, name]) => {
                const load = traffic.get(id);
                if (!load) return null;
                return (
                  <button key={id} type="button" aria-pressed={itemId === id}
                    onClick={() => selectMaterial(itemId === id ? "" : id)}
                    className={`flex w-full items-center gap-2 rounded-md border px-2 py-1.5 text-left text-xs focus-visible:outline-2 focus-visible:outline-primary ${itemId === id ? "border-primary bg-primary/10" : "border-border hover:border-primary/60"}`}>
                    <Icon itemId={id} alt="" className="h-6 w-6" />
                    <span className="min-w-0 flex-1">
                      <span className="block font-medium">{name}</span>
                      <span className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-fg-muted">
                        <svg aria-hidden="true" className="h-2.5 w-9 shrink-0" viewBox="0 0 36 10">
                          <rect x="1" y="1" width="34" height="8" rx="2" fill={materialSwatch(id)} stroke={materialColor(id)} />
                          <path d="M3 5H33" stroke={materialColor(id)} strokeWidth="4" strokeLinecap="round" />
                          {fluids.has(id) && <path d="M3 5H33" stroke={MATERIAL_CANVAS} strokeWidth="2.4" />}
                          <path d="M3 5H33" stroke={fluids.has(id) ? materialColor(id) : MATERIAL_CANVAS}
                            strokeWidth={fluids.has(id) ? ".9" : "1.5"} strokeDasharray={materialRouteDash(id, 2.5, routePatterns)} />
                        </svg>
                        {load.lanes.size} {load.lanes.size === 1 ? "lane" : "lanes"} · {Number(load.peak.toFixed(2))}/min peak
                      </span>
                    </span>
                  </button>
                );
              })}
            </section>
          )}
          <section className="space-y-1">
            <h3 className="font-semibold">Routing checks</h3>
            {routing && <p className={`text-xs ${issues.length ? "font-medium text-warning" : "text-fg-muted"}`}>
              {shownSegments.length} segments on this floor · {issues.length ? `${issues.length} routing issue${issues.length === 1 ? "" : "s"}` : "No routing issues"}
              {itemId && busMaterial ? ` for ${busMaterial}` : ""}
            </p>}
            <details className="text-xs">
              <summary className="cursor-pointer font-medium">Floor symbols</summary>
              <div className="mt-1.5 grid grid-cols-2 gap-1.5 text-fg-muted">
                {([["splitter", "Splitter"], ["merger", "Merger"], ["lift", "Conveyor lift"]] as const).map(([kind, label]) => (
                  <span key={kind} className="flex items-center gap-1.5">
                    <svg aria-hidden="true" className="h-5 w-5" viewBox="-2.1 -2.1 4.2 4.2"><DeviceArtwork kind={kind} /></svg>
                    {label}
                  </span>
                ))}
                <span className="flex items-center gap-1.5"><span className="mx-1 h-2 w-2 rounded-full bg-[#0a806f]" />Top-up</span>
                <span className="flex items-center gap-1.5"><span className="mx-1 h-2 w-2 rounded-full bg-[#f2b46b]" />Machine input</span>
                <span className="flex items-center gap-1.5"><span className="mx-1 h-2 w-2 rounded-full bg-[#83e7dc]" />Machine output</span>
              </div>
            </details>
            {(beltTiers.isError || pipeTiers.isError || items.isError || blueprints.isError) && (
              <div role="alert" className="space-y-1 text-xs text-danger">
                <p>Couldn’t load transport or blueprint data.</p>
                <Button variant="ghost" onClick={() => {
                  void beltTiers.refetch(); void pipeTiers.refetch(); void items.refetch(); void blueprints.refetch();
                }}>Retry</Button>
              </div>
            )}
            {aboveTier.length > 0 && (
              <ul className="space-y-1 text-xs text-warning">
                {aboveTier.map(({ id, name, tier }) => <li key={id}>{name} needs Tier {tier}.</li>)}
              </ul>
            )}
            {lowClearance.length > 0 && <p className="text-xs text-warning">
              {lowClearance.length} machines are taller than the floor spacing. Increase the spacing or leave openings above them.
            </p>}
            {shownSegments.length > 0 && <details className="text-xs">
              <summary className="cursor-pointer font-medium">Belt, pipe and lift details</summary>
              <ul className="max-h-32 space-y-1 overflow-auto pt-1 text-fg-muted">
                {shownSegments.slice(0, 80).map((segment) =>
                  <li key={segment.id}>{segment.itemName} · {segment.kind} Mk.{segment.mark} · {segment.ipm.toFixed(2)}/min</li>)}
              </ul>
              {shownSegments.length > 80 && <p className="mt-1 text-fg-muted">Select a material to narrow the list.</p>}
              {floorDevices.some(({ kind }) => kind === "riser") && <p className="mt-1 text-fg-muted">
                Conveyor lifts connect machine ports to raised belts. Hover a lift on the floor to see its two heights.
              </p>}
              <p className="mt-1 text-fg-muted">Check vertical clearances and fluid head in game.</p>
            </details>}
            {issues.length > 0 && <ul className="space-y-2 text-xs text-warning">
              {issues.map((issue, index) => <li key={index}>{issue.itemName}: {issue.message}</li>)}
            </ul>}
          </section>
          <p className="border-t border-border pt-2 text-xs text-fg-muted">{worldOrigin}</p>
        </aside>
      </div>
      {editingBlueprint && selected && <BlueprintDialog
        machine={selected} saving={saveBlueprint.isPending} error={saveBlueprint.error ? message(saveBlueprint.error) : null}
        onClose={() => { if (!saveBlueprint.isPending) setEditingBlueprint(false); }}
        onSave={(blueprint) => saveBlueprint.mutate(blueprint)}
      />}
    </div>
  );
}

function foundationBounds(points: readonly FloorCoordinate[]) {
  if (!points.length) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const { x, y } of points) {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  const x = Math.floor(minX / FOUNDATION_M) * FOUNDATION_M;
  const y = Math.floor(minY / FOUNDATION_M) * FOUNDATION_M;
  const right = Math.max(x + FOUNDATION_M, Math.ceil(maxX / FOUNDATION_M) * FOUNDATION_M);
  const bottom = Math.max(y + FOUNDATION_M, Math.ceil(maxY / FOUNDATION_M) * FOUNDATION_M);
  return { x, y, width: right - x, height: bottom - y };
}

function overviewBounds(occupied: ReturnType<typeof foundationBounds>) {
  if (!occupied) return { x: 0, y: 0, width: 64, height: 48 };
  const x = Math.min(0, occupied.x - FOUNDATION_M);
  const y = Math.min(0, occupied.y - FOUNDATION_M);
  const right = Math.max(64, occupied.x + occupied.width + FOUNDATION_M);
  const bottom = Math.max(48, occupied.y + occupied.height + FOUNDATION_M);
  return { x, y, width: right - x, height: bottom - y };
}

function feedLimit(preset: BalancerPreset, carrierCapacity: number) {
  return Math.floor(carrierCapacity / (preset.requiredBeltRateFactor * preset.inputCount) * 10) / 10;
}

function floorLabel(
  label: Omit<FloorAnnotation, "width" | "height" | "options">,
  fontSize: number,
  positions: (width: number, height: number) => number[][],
): FloorAnnotation {
  const width = (label.text.length * .62 + 1) * fontSize;
  const height = fontSize * 1.55;
  return { ...label, width, height, options: positions(width, height).map(([x, y]) => ({ x, y, width, height })) };
}

function BalancerModule({ placement, shape, tierAvailable }: {
  placement: FloorBalancerPlacement;
  shape: BalancerPreset;
  tierAvailable: boolean;
}) {
  return (
    <g transform={`translate(${placement.x} ${placement.y})`} data-balancer={shape.id}>
      <title>{shape.label} · Mk.{placement.mark} · manual terminals</title>
      <rect width={shape.widthM} height={shape.depthM} rx=".8" fill="#322a46"
        fillOpacity=".85" stroke={tierAvailable ? "#b69adb" : "#ff9a87"} strokeWidth=".3" strokeDasharray="1 .5" />
      {placement.id === "preview" && <text x="2" y="-1" fill="#dcc9f5" fontSize="1.7" fontWeight="650">
        {shape.label} · Mk.{placement.mark}
      </text>}
      {shape.segments.map((segment) => (
        <polyline key={segment.id} points={segment.points.map(({ x, y }) => `${x},${y}`).join(" ")}
          fill="none" stroke={segment.feedback ? "#ffc182" : "#b69adb"} strokeWidth=".47"
          strokeDasharray={segment.feedback ? ".8 .45" : undefined}>
          <title>Shares {(segment.rateFraction * 100).toFixed(1)}% of the incoming flow</title>
        </polyline>
      ))}
      {shape.crossings.map((crossing, index) => (
        <circle key={index} cx={crossing.x} cy={crossing.y} r=".7" fill={MATERIAL_CANVAS} stroke="#ffc182" strokeWidth=".28">
          <title>Belts cross in plan view. Keep them on separate elevations.</title>
        </circle>
      ))}
      {shape.devices.map((device) => (
        <g key={device.id} transform={`translate(${device.x} ${device.y}) scale(.76)`}>
          <title>{device.label}</title>
          <DeviceArtwork kind={device.kind === "input" ? "entry" : device.kind === "output" ? "exit" : device.kind} />
        </g>
      ))}
    </g>
  );
}

function lineLength(segment: FloorSegment) {
  return Math.hypot(segment.to.x - segment.from.x, segment.to.y - segment.from.y);
}

function boundaryBeltLabels(devices: readonly FloorDevice[], segments: readonly FloorSegment[]) {
  const endKey = (kind: "entry" | "exit", itemId: string, { x, y }: FloorCoordinate) => `${kind}:${itemId}:${x}:${y}`;
  const ends = new Map<string, FloorSegment>();
  for (const segment of segments) {
    if (segment.kind !== "belt") continue;
    ends.set(endKey("entry", segment.itemId, segment.from), segment);
    ends.set(endKey("exit", segment.itemId, segment.to), segment);
  }
  type Terminal = { device: FloorDevice; segment: FloorSegment };
  const byRow = new Map<string, Terminal[]>();
  for (const device of devices) {
    const { point, itemId, kind, direction } = device;
    if ((kind !== "entry" && kind !== "exit") || (direction !== "north" && direction !== "south")) continue;
    const dy = direction === "north" ? -TERMINAL_HALF_WIDTH : TERMINAL_HALF_WIDTH;
    const segment = ends.get(endKey(kind, itemId, { x: point.x, y: point.y + (kind === "entry" ? dy : -dy) }));
    if (!segment) continue;
    const key = `${kind}:${itemId}:${point.y}:${segment.mark}:${segment.ipm}`;
    const row = byRow.get(key) ?? [];
    row.push({ device, segment });
    byRow.set(key, row);
  }
  const labels: { id: string; itemId: string; x: number; y: number; laneIds: string[]; caption: string }[] = [];
  for (const row of byRow.values()) {
    row.sort((a, b) => a.device.point.x - b.device.point.x);
    let start = 0;
    for (let end = 1; end <= row.length; end++) {
      if (end < row.length && row[end].device.point.x - row[end - 1].device.point.x <= 4) continue;
      const count = end - start;
      if (count > 1) {
        const { device, segment } = row[start];
        const { point } = device;
        labels.push({
          id: device.id, itemId: device.itemId, x: (point.x + row[end - 1].device.point.x) / 2,
          y: point.y + (device.kind === "entry" ? 3.6 : -2.2),
          laneIds: row.slice(start, end).map(({ segment }) => segment.laneId),
          caption: `${shortRouteName(segment.itemName)} · ${count} × Mk.${segment.mark} · ${Number(segment.ipm.toFixed(2))}/min`,
        });
      }
      start = end;
    }
  }
  return labels;
}

function trackElevation({ from, to }: FloorSegment): number {
  return Math.max(from.elevationM ?? 0, to.elevationM ?? 0);
}

function liftKey(itemId: string, x: number, y: number): string {
  return `${itemId}:${x.toFixed(4)}:${y.toFixed(4)}`;
}

const TRACK_RATE = new Intl.NumberFormat("en", { maximumFractionDigits: 2 });

function trackCaption(segment: FloorSegment) {
  const elevation = trackElevation(segment);
  return `Mk.${segment.mark} · ${TRACK_RATE.format(segment.ipm)}${segment.kind === "pipe" ? " m³/min" : "/min"}${elevation ? ` · +${elevation} m` : ""}`;
}

function Track({ segment, color, dash, scale }: {
  segment: FloorSegment; color: string; dash: string; scale: number;
}) {
  const { from, to } = segment;
  const pipe = segment.kind === "pipe";
  const width = segment.role === "trunk" ? 1.34 : 1;
  const elevation = trackElevation(segment);
  const coordinates = { x1: from.x, x2: to.x, y1: from.y, y2: to.y };
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const pixels = lineLength(segment) * scale;
  const arrows = pixels >= 15 ? Math.max(1, Math.min(12, Math.floor(pixels / 52))) : 0;
  const angle = Math.atan2(dy, dx) * 180 / Math.PI;
  return (
    <g data-carrier={segment.kind} data-mark={segment.mark} data-material={segment.itemId}>
      <title>{segment.itemName} · {trackCaption(segment)}{segment.role === "trunk" ? " · Shared trunk" : ""}</title>
      {segment.kind === "lift" ? (!elevation && <circle cx={from.x} cy={from.y} r="1.25" stroke={color} fill="none" strokeWidth=".24" />)
        : <>
            <line {...coordinates} stroke={elevation ? MATERIAL_FLOOR : "#30445a"}
              strokeWidth={width + (elevation ? 1 : .4)} strokeLinecap="round" />
            <line {...coordinates} stroke={color} strokeWidth={width} strokeLinecap="round" pointerEvents="stroke" />
            {pipe && <line {...coordinates} stroke={MATERIAL_CANVAS} strokeWidth=".64" />}
            <line {...coordinates} stroke={pipe ? color : MATERIAL_CANVAS} strokeWidth={pipe ? ".25" : ".66"}
              strokeDasharray={dash} />
            {Array.from({ length: arrows }, (_, index) => {
              const fraction = (index + 1) / (arrows + 1);
              return (
                <g key={index} data-flow-arrow pointerEvents="none"
                  transform={`translate(${from.x + dx * fraction} ${from.y + dy * fraction}) rotate(${angle}) scale(${1 / scale})`}>
                  <path d="M-2.8 -2.6 L.8 0 L-2.8 2.6" fill="none" stroke={MATERIAL_CANVAS} strokeWidth="3.1"
                    strokeLinecap="round" strokeLinejoin="round" />
                  <path d="M-2.8 -2.6 L.8 0 L-2.8 2.6" fill="none" stroke="#f3f8fc" strokeWidth="1.3"
                    strokeLinecap="round" strokeLinejoin="round" />
                </g>
              );
            })}
          </>}
      {segment.toSupport && <rect x={to.x - .55} y={to.y - .55} width="1.1" height="1.1" fill={color} stroke={MATERIAL_CANVAS} strokeWidth=".14">
        <title>Intermediate support</title>
      </rect>}
    </g>
  );
}

function BlueprintDialog({ machine, saving, error, onSave, onClose }: {
  machine: PositionedMachine; saving: boolean; error: string | null;
  onSave: (blueprint: FloorBlueprint) => void; onClose: () => void;
}) {
  const [invalid, setInvalid] = useState(false);
  const sides: readonly FloorSide[] = ["north", "south", "east", "west"];
  const save = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving) return;
    const fields = new FormData(event.currentTarget);
    const name = String(fields.get("name") ?? "").trim();
    const widthM = Number(fields.get("width"));
    const depthM = Number(fields.get("depth"));
    const inputSide = sides.find((side) => side === fields.get("input"));
    const outputSide = sides.find((side) => side === fields.get("output"));
    if (!name || !inputSide || !outputSide || inputSide === outputSide) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    onSave({ id: crypto.randomUUID(), name, buildingId: machine.bank.buildingId, widthM, depthM, inputSide, outputSide });
  };
  return <Dialog open onClose={onClose} title={`Blueprint for ${machine.bank.buildingName}`}>
    <form className="space-y-3" onSubmit={save}>
      <p className="text-sm text-fg-muted">Reserve the space this build needs. Place its connections evenly along the sides you declare.</p>
      <label className="block text-sm">Blueprint name<input required name="name" maxLength={80} className={`mt-1 w-full ${FIELD}`} /></label>
      <div className="grid grid-cols-2 gap-2">
        <label className="text-sm">Width (m)<input required type="number" name="width" min="1" max="96" step=".5" defaultValue={machine.width} className={`mt-1 w-full ${FIELD}`} /></label>
        <label className="text-sm">Depth (m)<input required type="number" name="depth" min="1" max="96" step=".5" defaultValue={machine.depth} className={`mt-1 w-full ${FIELD}`} /></label>
        <label className="text-sm">Input side<select name="input" defaultValue="south" className={`mt-1 w-full ${FIELD}`}>{sides.map((side) => <option key={side}>{side}</option>)}</select></label>
        <label className="text-sm">Output side<select name="output" defaultValue="north" className={`mt-1 w-full ${FIELD}`}>{sides.map((side) => <option key={side}>{side}</option>)}</select></label>
      </div>
      {invalid && <p role="alert" className="text-sm text-danger">Enter a name and choose different sides for inputs and outputs.</p>}
      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
      <div className="flex justify-end gap-2"><Button type="button" variant="ghost" disabled={saving} onClick={onClose}>Cancel</Button><Button type="submit" disabled={saving}>Save blueprint</Button></div>
    </form>
  </Dialog>;
}
