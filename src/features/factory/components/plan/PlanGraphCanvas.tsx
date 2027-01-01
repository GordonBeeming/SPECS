import { useEffect, useMemo, useRef, useState } from "react";
import {
  Background,
  Controls,
  type Edge,
  type Node,
  Panel,
  ReactFlow,
  ReactFlowProvider,
  useEdgesState,
  useNodesInitialized,
  useNodesState,
  useReactFlow,
  useViewport,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
// dagre ships as CJS — `import * as` keeps the namespace shape stable
// whether Vite pre-bundles it as default or named exports.
import * as dagreNs from "dagre";

const dagre: typeof import("dagre") =
  (dagreNs as unknown as { default?: typeof import("dagre") }).default ??
  (dagreNs as unknown as typeof import("dagre"));

import { useQueryClient } from "@tanstack/react-query";
import { rate } from "@/shared/format/rates";

import { plannerApi } from "@/features/planner/api";
import { planMaterials } from "@/features/factory/planMaterials";
import { MATERIAL_CANVAS, materialColor } from "@/shared/theme/materialPalette";
import { materialRouteDash } from "@/shared/theme/materialRoutes";
import type {
  ExistingProducerSource,
  PlanGraph,
  PlanLayoutEntry,
  PlanNode,
} from "@/features/planner/types";
import type { FilterOption } from "@/shared/ui/FilterSelect";
import type { Recipe } from "@/features/library/types";

import { altRawIntroductionsByNode, type AltRawIntroduction } from "./altRawIntroductions";
import {
  ByproductNodeCard,
  ImportNodeCard,
  PLAN_NODE_WIDTH,
  planNodeHeight,
  RawInputNodeCard,
  RecipeStepNodeCard,
} from "./PlanNodes";

export interface PlanGraphCanvasProps {
  factoryId: string;
  graph: PlanGraph;
  layout: PlanLayoutEntry[];
  recipesByOutput: Map<string, Recipe[]>;
  /** Collected alt ids — the picker badges tier-reachable alts outside it. */
  unlockedAlts: Set<string> | undefined;
  factoryNames: Map<string, string>;
  factoryIcons: Map<string, string | null>;
  /** itemId → its export slice (targets only). */
  exportByItem: Map<string, number | null>;
  /** Items with a local "build it here" source row. */
  localItems: Set<string>;
  onSwapRecipe: (itemId: string, recipeId: string) => void;
  onOpenSources: (itemId: string) => void;
  onChooseImport: (itemId: string) => void;
  onStartExport: (itemId: string, ipm: number) => void;
  onSetExport: (itemId: string, exportIpm: number | null) => void;
  onAddLocal: (itemId: string) => void;
  onImportFromProducer: (
    itemId: string,
    source: ExistingProducerSource,
    localIpm: number,
  ) => void;
  /** Items whose "import instead" is mid-flight or queued behind one. */
  importPendingItemIds?: ReadonlySet<string>;
}

/** How a node relates to the current selection: the clicked node, a
 * direct neighbour (shares an edge), or unrelated (dimmed). */
type PlanEmphasis = "none" | "selected" | "neighbour" | "dim";

type PlanFlowData = {
  planNode: PlanNode;
  emphasis: PlanEmphasis;
  canvas: PlanGraphCanvasProps;
  /** This node's own entry from `altRawIntroductionsByNode`, looked up
   * once per graph rather than per card — see that function's comment. */
  altIntro: AltRawIntroduction | undefined;
} & Record<string, unknown>;

type PlanFlowNode = Node<PlanFlowData, "plan">;

const EMPHASIS_CLASS: Record<PlanEmphasis, string> = {
  none: "",
  selected: "rounded-md ring-2 ring-primary ring-offset-2 ring-offset-bg",
  neighbour: "rounded-md ring-2 ring-accent/80 ring-offset-2 ring-offset-bg",
  // pointer-events-none: a dimmed card can't eat a click meant for
  // something else (mis-cutting the wrong item).
  dim: "opacity-35 pointer-events-none",
};

function PlanFlowNodeComponent({ data }: { data: PlanFlowData }) {
  // No `useViewport()` here — xyflow re-renders every node component
  // instantiated from a hook that reads live pan/zoom state on every
  // frame of a drag or wheel gesture. Only "import instead"'s hit area
  // needs the live zoom, so that subscription lives in its own tiny
  // child (`ImportInsteadHitOverlay`) instead, keeping the blast
  // radius of a pan/zoom frame to one div per recipe node.
  const card = renderPlanCard(data);
  return (
    <div className={`transition-opacity ${EMPHASIS_CLASS[data.emphasis]}`}>{card}</div>
  );
}

/** The zoom-compensated invisible hit area behind "import instead" —
 * split out from the recipe card so only this leaf re-renders on
 * pan/zoom, not the whole card. See `RecipeStepNodeProps.hitOverlay`. */
export function ImportInsteadHitOverlay() {
  const { zoom } = useViewport();
  // "import instead" is a link's worth of text, and at fit-view zoom
  // that measured 46×9 CSS px — well under WCAG 2.5.8's 24×24 minimum,
  // with a miss reading as silence (nothing moves either way). A
  // counter-scale on the button itself would fix the hit box but
  // paint the enlarged text straight over its neighbours — transform
  // is a paint-time operation, so the layout underneath stays sized
  // to the original box regardless. This instead sizes an invisible,
  // absolutely-positioned overlay to `24px / zoom`: out of flow, so
  // it costs no layout and can't overlap anything on its own, growing
  // toward 24 CSS px on screen as the ambient canvas transform shrinks
  // it back down. `PlanNodes.tsx`'s offer block clips this with
  // `overflow-hidden`, which is what stops it reaching a neighbouring
  // control at low zoom — but also caps it below 24 px there, since
  // the block itself is smaller than that at the zooms where the
  // overlay would otherwise need to grow past it. A target that stays
  // out of a neighbour's way wins over one that always hits 24 px.
  const hitAreaPx = zoom > 0 ? 24 / zoom : 24;
  return (
    <span
      aria-hidden="true"
      className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2"
      style={{ width: hitAreaPx, height: hitAreaPx }}
    />
  );
}

function renderPlanCard(data: PlanFlowData) {
  const { planNode, canvas, altIntro } = data;
  switch (planNode.kind) {
    case "recipe": {
      const recipes = canvas.recipesByOutput.get(planNode.itemId) ?? [];
      const options: FilterOption[] = recipes.map((r) => {
        // Tier-reachable but uncollected alts stay selectable (planning
        // is open by design); the suffix keeps the gap visible and the
        // Validate sweep turns it into a hard-drive shopping list.
        const uncollected =
          r.isAlt && canvas.unlockedAlts !== undefined && !canvas.unlockedAlts.has(r.id);
        return {
          value: r.id,
          label: uncollected ? `${r.name} · not collected` : r.name,
          group: r.isAlt ? "Alternate" : "Standard",
          iconId: r.outputs[0]?.itemId,
          // Inputs → outputs strip in the dropdown, so alternates can be
          // compared by ratio before committing to a swap.
          io: { inputs: r.inputs, outputs: r.outputs },
        };
      });
      // The same "tier-reachable but not scanned" check the picker runs
      // per option, asked instead about the recipe this node is
      // actually built with — the badge is about what's running, not
      // what could be swapped to.
      const activeUncollected =
        planNode.isAlt &&
        canvas.unlockedAlts !== undefined &&
        !canvas.unlockedAlts.has(planNode.recipeId);
      const existingProducer = canvas.graph.existingProducers.find(
        (p) => p.nodeKey === planNode.nodeKey,
      );
      const standardRecipeId = canvas.recipesByOutput
        .get(planNode.itemId)
        ?.find((r) => !r.isAlt)?.id;
      return (
        <RecipeStepNodeCard
          node={planNode}
          recipeOptions={options}
          exportIpm={canvas.exportByItem.get(planNode.itemId) ?? null}
          hitOverlay={<ImportInsteadHitOverlay />}
          uncollected={activeUncollected}
          existingProducer={existingProducer}
          // The optimizer picks recipes on their merits alone — this
          // never feeds back into that choice, it only names the
          // raw-claim trade an alt made so a manual switch is informed
          // rather than a surprise miner.
          unclaimedRawNames={altIntro?.unclaimedRawNames ?? []}
          standardRecipeId={standardRecipeId}
          importPending={canvas.importPendingItemIds?.has(planNode.itemId) ?? false}
          onSwapRecipe={canvas.onSwapRecipe}
          onChooseImport={canvas.onChooseImport}
          onStartExport={canvas.onStartExport}
          onSetExport={canvas.onSetExport}
          onImportFromProducer={canvas.onImportFromProducer}
        />
      );
    }
    case "import":
      const gaps = importGapRates(canvas.graph, planNode.itemId);
      return (
        <ImportNodeCard
          node={planNode}
          factoryNames={canvas.factoryNames}
          factoryIcons={canvas.factoryIcons}
          hasLocal={canvas.localItems.has(planNode.itemId)}
          {...gaps}
          onOpenSources={canvas.onOpenSources}
          onChooseImport={canvas.exportByItem.has(planNode.itemId) ? undefined : canvas.onChooseImport}
          onAddLocal={canvas.onAddLocal}
        />
      );
    case "raw":
      return <RawInputNodeCard node={planNode} onChooseImport={canvas.onChooseImport} />;
    case "byproduct":
      return <ByproductNodeCard node={planNode} />;
  }
}

function importGapRates(graph: PlanGraph, itemId: string) {
  let shortIpm = 0;
  let unsourcedIpm = 0;
  for (const warning of graph.warnings) {
    if (warning.kind === "importShort" && warning.itemId === itemId) shortIpm = warning.gapIpm;
    if (warning.kind === "importUnsourced" && warning.itemId === itemId) unsourcedIpm = warning.ipm;
  }
  return { shortIpm, unsourcedIpm };
}

const nodeTypes = { plan: PlanFlowNodeComponent };

function autoLayout(graph: PlanGraph): Map<string, { x: number; y: number }> {
  try {
    const g = new dagre.graphlib.Graph();
    // ranksep has to clear the edge label (the "Iron Ingot · 60/min"
    // chip is ~120 px wide) with visible line on both sides — at 96
    // the cards sat nearly edge-to-edge and the connection didn't
    // read as a line at all.
    g.setGraph({ rankdir: "LR", nodesep: 72, ranksep: 220 });
    g.setDefaultEdgeLabel(() => ({}));
    for (const n of graph.nodes) {
      const gaps = n.kind === "import" ? Object.values(importGapRates(graph, n.itemId)) : [];
      const height = planNodeHeight(n, gaps.filter((amount) => amount > 0).length);
      g.setNode(n.nodeKey, { width: PLAN_NODE_WIDTH, height });
    }
    for (const e of graph.edges) {
      g.setEdge(e.fromNode, e.toNode);
    }
    dagre.layout(g);
    const out = new Map<string, { x: number; y: number }>();
    for (const n of graph.nodes) {
      const pos = g.node(n.nodeKey);
      if (!pos) continue;
      out.set(n.nodeKey, {
        x: pos.x - PLAN_NODE_WIDTH / 2,
        y: pos.y - pos.height / 2,
      });
    }
    return out;
  } catch (err) {
    console.warn("dagre layout failed, falling back to grid:", err);
    const out = new Map<string, { x: number; y: number }>();
    graph.nodes.forEach((n, i) => {
      out.set(n.nodeKey, {
        x: (i % 4) * (PLAN_NODE_WIDTH + 220),
        y: Math.floor(i / 4) * 220,
      });
    });
    return out;
  }
}

function CanvasInner(props: PlanGraphCanvasProps) {
  const { factoryId, graph, layout } = props;


  // Click a node → its flows light up (incoming accent, outgoing
  // primary), direct neighbours get a ring, everything else dims.
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const neighbours = useMemo(() => {
    if (!selectedKey) return new Set<string>();
    const out = new Set<string>();
    for (const e of graph.edges) {
      if (e.fromNode === selectedKey) out.add(e.toNode);
      if (e.toNode === selectedKey) out.add(e.fromNode);
    }
    return out;
  }, [graph, selectedKey]);
  // A recompute can swap an item's node kind under the selection —
  // adding an external source turns recipe:X into import:X (and vice
  // versa). The user is still mid-thought on that item, so follow it
  // to its new node instead of silently deselecting; only a node
  // that's truly gone clears the selection (a stale key must not dim
  // everything forever).
  useEffect(() => {
    if (!selectedKey || graph.nodes.some((n) => n.nodeKey === selectedKey)) return;
    const m = selectedKey.match(/^(recipe|import):(.+)$/);
    const twin = m ? `${m[1] === "recipe" ? "import" : "recipe"}:${m[2]}` : null;
    setSelectedKey(twin && graph.nodes.some((n) => n.nodeKey === twin) ? twin : null);
  }, [graph, selectedKey]);

  const savedLayout = useMemo(
    () => new Map(layout.map((l) => [l.nodeKey, { x: l.x, y: l.y }] as const)),
    [layout],
  );
  const computedLayout = useMemo(() => autoLayout(graph), [graph]);
  // Walks the whole graph once per solve rather than once per recipe
  // card — see `altRawIntroductionsByNode`'s own comment. Node identity
  // is stable across a pan/zoom frame, so this doesn't recompute on
  // those; only a new graph does.
  const altIntroByNode = useMemo(() => altRawIntroductionsByNode(graph), [graph]);

  // The hook's callbacks are useCallback-stable, so building node data
  // straight from props doesn't churn identities — and source/option
  // edits render immediately instead of waiting for the debounced
  // recompute.
  const initialNodes: PlanFlowNode[] = useMemo(
    () =>
      graph.nodes.map((n) => {
        const emphasis: PlanEmphasis = !selectedKey
          ? "none"
          : n.nodeKey === selectedKey
            ? "selected"
            : neighbours.has(n.nodeKey)
              ? "neighbour"
              : "dim";
        return {
          id: n.nodeKey,
          type: "plan" as const,
          position: savedLayout.get(n.nodeKey) ?? computedLayout.get(n.nodeKey) ?? { x: 0, y: 0 },
          width: PLAN_NODE_WIDTH,
          data: { planNode: n, emphasis, canvas: props, altIntro: altIntroByNode.get(n.nodeKey) },
        };
      }),
    [graph, savedLayout, computedLayout, props, selectedKey, neighbours, altIntroByNode],
  );

  const { patterns: routePatterns } = useMemo(() => planMaterials(graph), [graph]);
  const initialEdges: Edge[] = useMemo(
    () =>
      graph.edges.map((e) => {
        const incoming = selectedKey !== null && e.toNode === selectedKey;
        const outgoing = selectedKey !== null && e.fromNode === selectedKey;
        const connected = incoming || outgoing;
        const stroke = materialColor(e.itemId);
        return {
          id: e.id,
          source: e.fromNode,
          target: e.toNode,
          label: `${e.itemName} · ${rate(e.ipm)}${
            e.isReuse ? " (reuse)" : ""
          }`,
          ariaLabel: `${e.itemName}, ${rate(e.ipm)}${e.isReuse ? ", reuse" : ""}`,
          style: {
            stroke,
            strokeWidth: connected ? 3.5 : 1.9,
            strokeDasharray: materialRouteDash(e.itemId, 3.2, routePatterns),
            filter: e.isReuse
              ? "drop-shadow(0 1px 0 var(--color-warning)) drop-shadow(0 -1px 0 var(--color-warning)) drop-shadow(1px 0 0 var(--color-warning)) drop-shadow(-1px 0 0 var(--color-warning))"
              : undefined,
          },
          labelStyle: {
            fill: "var(--color-fg-muted)",
            fontSize: 10,
          },
          labelBgStyle: {
            fill: e.isReuse ? "color-mix(in srgb, var(--color-warning) 12%, var(--color-bg-raised))" : "var(--color-bg-raised)",
          },
        };
      }),
    [graph, routePatterns, selectedKey],
  );

  const [nodes, setNodes, onNodesChange] = useNodesState(initialNodes);
  const [edges, setEdges, onEdgesChange] = useEdgesState(initialEdges);

  useEffect(() => {
    setNodes(initialNodes);
  }, [initialNodes, setNodes]);
  useEffect(() => {
    setEdges(initialEdges);
  }, [initialEdges, setEdges]);

  // The view NEVER moves on its own — no fit/zoom/pan on recompute or
  // click (it was jarring mid-edit); after the initial fit the user owns
  // the camera, and Auto-arrange below is the explicit opt-in for
  // re-running the layout and refitting.
  //
  // The initial fit deliberately doesn't use the `fitView` boolean prop.
  // That fires on the very first render, before xyflow's ResizeObserver
  // has measured any card's real DOM size, so it computes a bounding box
  // against unmeasured (zero-height) nodes — on one node that reads as
  // "off-canvas", on forty it reads as a wildly wrong scale that leaves
  // the canvas blank. Same race, worse the more there is left to
  // measure. `useNodesInitialized` flips true once every node has
  // actually been measured, so the fit it triggers is against real
  // geometry.
  const { fitView } = useReactFlow();
  const nodesInitialized = useNodesInitialized();
  const queryClient = useQueryClient();
  const initialFitDone = useRef(false);
  useEffect(() => {
    if (!nodesInitialized || initialFitDone.current) return;
    initialFitDone.current = true;
    fitView({ padding: 0.15 });
  }, [nodesInitialized, fitView]);
  const autoArrange = () => {
    const computed = autoLayout(graph);
    setNodes((prev) =>
      prev.map((n) => ({
        ...n,
        position: computed.get(n.id) ?? n.position,
      })),
    );
    // Persist so the arrangement survives reloads, then refit once —
    // this is user-initiated, so moving the camera is expected.
    for (const [key, pos] of computed) {
      void plannerApi.setPlanLayout(factoryId, key, pos.x, pos.y);
    }
    queryClient.invalidateQueries({ queryKey: ["factory", "plan", factoryId] });
    requestAnimationFrame(() => fitView({ duration: 250, padding: 0.15 }));
  };

  return (
    <ReactFlow
      nodes={nodes}
      edges={edges}
      onNodesChange={onNodesChange}
      onEdgesChange={onEdgesChange}
      nodeTypes={nodeTypes}
      colorMode="dark"
      style={{ background: MATERIAL_CANVAS }}
      fitViewOptions={{ padding: 0.15 }}
      minZoom={0.1}
      proOptions={{ hideAttribution: true }}
      onNodeClick={(_, node) => setSelectedKey(node.id)}
      onPaneClick={() => setSelectedKey(null)}
      onNodeDragStop={(_, node) => {
        // Refresh the cached plan after persisting, like auto-arrange
        // does — otherwise the next recompute rebuilds nodes from the
        // stale layout prop and the dragged card snaps back.
        void plannerApi
          .setPlanLayout(factoryId, node.id, node.position.x, node.position.y)
          .then(() =>
            queryClient.invalidateQueries({ queryKey: ["factory", "plan", factoryId] }),
          );
      }}
    >
      <Background bgColor={MATERIAL_CANVAS} color="#30455b" />
      <Controls />
      <Panel position="top-right">
        <button
          type="button"
          onClick={autoArrange}
          title="Re-run the automatic layout (also refits the view)"
          className="rounded-md border border-border bg-bg-raised/95 px-2.5 py-1.5 text-xs font-medium text-fg shadow hover:border-primary"
        >
          Auto-arrange
        </button>
      </Panel>
    </ReactFlow>
  );
}

export function PlanGraphCanvas(props: PlanGraphCanvasProps) {
  return (
    <ReactFlowProvider>
      <CanvasInner {...props} />
    </ReactFlowProvider>
  );
}
