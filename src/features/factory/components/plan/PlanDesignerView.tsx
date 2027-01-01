import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Atom, Check, ExternalLink, Loader2, Pencil, ScrollText, Trash2, Wand2, Wrench, X, Zap } from "lucide-react";

import { Button } from "@/shared/ui/Button";
import { Icon } from "@/shared/ui/Icon";
import { IconPicker } from "@/shared/ui/IconPicker";
import { UndoSnackbar } from "@/shared/ui/UndoSnackbar";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { useNavStore } from "@/shared/nav-store";
import type { ImportAllocation, RaiseExportTargetResult } from "@/features/planner/types";
import { invoke } from "@/shared/tauri/invoke";
import { AddMachineForm } from "../AddMachineForm";
import { FactoryLedgerTable } from "../FactoryLedgerTable";
import { useIconDisplayNames, useItems, useRecipes } from "@/features/library/hooks/useLibrary";
import { useUnlockedAlts } from "@/features/alts/hooks/useAlts";
import { useLogisticsLinks } from "@/features/logistics/hooks/useLogistics";
import { useCurrentPlaythrough } from "@/features/playthrough/hooks/usePlaythroughs";
import { buildRecipesByOutput } from "@/features/planner/options";
import { FactoryPowerPanel } from "@/features/power/components/FactoryPowerPanel";

import {
  useDeleteFactory,
  useFactoryDetail,
  useFactoryList,
  useRenameFactory,
  useSetFactoryIcon,
} from "../../hooks/useFactories";
import { useImportFromProducer } from "../../hooks/useImportFromProducer";
import { useExportOffers } from "../../hooks/useExportOffers";
import { usePlanDesigner } from "../../hooks/usePlanDesigner";
import { FactoryFloorView } from "../../floor/FactoryFloorView";
import { FirstProductModal } from "./FirstProductModal";
import { FactoryExportRequests } from "./FactoryExportRequests";
import { ImportFactoryPanel } from "./ImportFactoryPanel";
import { PlanGraphCanvas } from "./PlanGraphCanvas";
import { PlanSinkSummary } from "./PlanSinkSummary";
import { PlanTotals } from "./PlanTotals";
import { PlanTargetsBar } from "./PlanTargetsBar";
import { errorLine, PlanWarningsBanner, UncollectedAltsBanner } from "./PlanWarningsBanner";
import { SourcesPanel } from "./SourcesPanel";

/** Left-panel modes, and the accessible name each one answers to. */
const LEFT_PANEL_TITLES = {
  ledger: "Ledger",
  machines: "Add machine",
  power: "Power",
} as const;

type LeftPanel = keyof typeof LEFT_PANEL_TITLES;

export interface PlanDesignerViewProps {
  factoryId: string;
  /** Fresh from quick-create: auto-open the product picker and offer
      "Cancel & delete" until the first product lands. */
  firstRun?: boolean;
  /** Rendered as the whole UI of a popped-out window: no Back button (the
      window's own close button is the exit) and no Pop-out button. */
  popped?: boolean;
  onBack: () => void;
  onFloorDirtyChange?: (dirty: boolean) => void;
  /** Used by first-run cancel — delete the factory and leave. */
  onDeleted: () => void;
}

/**
 * The full-screen production-plan designer. Outcome-first: pick what
 * the factory should make, the graph computes itself, and edits
 * auto-save in the background.
 */
export function PlanDesignerView({ factoryId, firstRun, popped, onBack, onDeleted, onFloorDirtyChange }: PlanDesignerViewProps) {
  const detail = useFactoryDetail(factoryId);
  const factories = useFactoryList();
  const items = useItems();
  const recipes = useRecipes();
  const iconNames = useIconDisplayNames();
  const unlockedAlts = useUnlockedAlts();
  const links = useLogisticsLinks();
  const renameFactory = useRenameFactory();
  const setIcon = useSetFactoryIcon();
  const deleteFactory = useDeleteFactory();

  const [showFloor, setShowFloor] = useState(false);
  const [floorVisited, setFloorVisited] = useState(false);
  const [floorDirty, setFloorDirty] = useState(false);
  const floorDirtyRef = useRef(false);
  floorDirtyRef.current = floorDirty;
  const [sourcePanel, setSourcePanel] = useState<{ mode: "import" | "sources"; itemId: string } | null>(null);
  const sourcesFor = sourcePanel?.mode === "sources" ? sourcePanel.itemId : null;
  const importFor = sourcePanel?.mode === "import" ? sourcePanel.itemId : null;
  const designer = usePlanDesigner(factoryId, importFor);
  // "Skip for now" on the first-product dialog — a power-only factory
  // (a Coal Power Station) has nothing to make, so the empty-plan
  // prompt has to be dismissible without adding a target or deleting
  // the factory. Re-armed the moment a target actually lands, so a
  // plan cleared back to empty later still gets the prompt.
  const [firstProductSkipped, setFirstProductSkipped] = useState(false);
  // Every exporter raised while designing this factory, oldest first.
  // Held here rather than in the Sources panel so the running cost of a
  // re-scale survives closing the panel and moving to the next item;
  // per-panel state would give five reports for five raises, each one
  // replacing the last.
  const [raiseLog, setRaiseLog] = useState<RaiseExportTargetResult[]>([]);
  // Left-side overlay panel: the per-item ledger and manual add-machine that
  // used to live in the (now removed) factory detail pane, plus this
  // factory's power generation. Mutually exclusive so they don't stack;
  // independent of the right-hand SourcesPanel.
  const [leftPanel, setLeftPanel] = useState<LeftPanel | null>(null);
  const leftPanelRef = useRef<HTMLDivElement | null>(null);
  // Whatever opened the panel, so closing can hand focus back to it.
  const leftPanelOpenerRef = useRef<HTMLElement | null>(null);
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [editingIcon, setEditingIcon] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmReoptimize, setConfirmReoptimize] = useState(false);
  // Holds the recipe pins dropped by the last re-optimize so the Undo
  // snackbar can put them back. Null = no snackbar showing. The `seq`
  // remounts the snackbar so a second re-optimize gets its own full undo
  // window rather than the remains of the previous one.
  const [reoptimizeUndo, setReoptimizeUndo] = useState<{
    seq: number;
    recipes: Record<string, string>;
  } | null>(null);

  // The graph's "import instead": opens the producer's export slice,
  // then adds the source here. Its raises join the same tally the
  // Sources panel's do — one factory's re-scale reads the same however
  // it was asked for.
  const importFromProducer = useImportFromProducer({
    factoryId,
    addExternalSource: designer.addExternalSource,
    onRaised: (result) => setRaiseLog((prev) => [...prev, result]),
  });

  const itemNames = useMemo(
    () => new Map(items.data?.map((i) => [i.id, i.name]) ?? []),
    [items.data],
  );
  const factoryNames = useMemo(
    () => new Map(factories.data?.map((f) => [f.id, f.name]) ?? []),
    [factories.data],
  );
  const factoryIcons = useMemo(
    () => new Map(factories.data?.map((f) => [f.id, f.iconId ?? null]) ?? []),
    [factories.data],
  );
  const allFactories = useMemo(
    () =>
      (factories.data ?? []).map((f) => ({
        id: f.id,
        name: f.name,
        iconId: f.iconId ?? null,
        worldX: f.worldX,
        worldY: f.worldY,
      })),
    [factories.data],
  );
  const playthrough = useCurrentPlaythrough();
  const recipesByOutput = useMemo(
    () => buildRecipesByOutput(recipes.data, playthrough.data?.currentTier),
    [recipes.data, playthrough.data?.currentTier],
  );

  const working = designer.working;
  const externalSources = working?.imports.filter((source) => source.sourceFactoryId && source.sourceFactoryId !== factoryId) ?? [];
  const exportOffers = useExportOffers(externalSources.length > 0);
  const offersByFactory = new Map(exportOffers.data?.map((offer) => [offer.factoryId, offer.products]));
  const sourceCoverageKey = exportOffers.data && JSON.stringify(externalSources.map((source) => {
    const product = offersByFactory.get(source.sourceFactoryId ?? "")?.find((p) => p.itemId === source.itemId);
    return product ? [product.exportIpm, product.drawnIpm] : null;
  }));
  const recomputePlan = designer.recompute;
  useEffect(() => {
    if (sourceCoverageKey) recomputePlan();
  }, [sourceCoverageKey, recomputePlan]);
  const graph = designer.compute?.kind === "ok" ? designer.compute.graph : null;
  const computeError = designer.compute?.kind === "err" ? designer.compute.error : null;
  const lastFloorGraph = useRef(graph);
  useEffect(() => {
    if (graph) lastFloorGraph.current = graph;
  }, [graph]);
  const floorGraph = graph ?? lastFloorGraph.current;
  // Targets are what makes a plan a plan — a factory with products to
  // build has one to re-solve whether or not any recipe was ever
  // recorded against it. Counting recipes instead reads as "nothing
  // planned here" on a factory whose plan predates those being saved,
  // which is exactly the plan most in need of the button.
  const hasPlan = (working?.targets.length ?? 0) > 0;
  const showFirstProduct = working !== null && !hasPlan && !firstProductSkipped;
  const preparingFirstGraph = designer.computing && graph?.nodes.length === 0;
  const exportRequests = links.data?.some((link) => link.fromFactoryId === factoryId) ? (
    <FactoryExportRequests
      factoryId={factoryId}
      links={links.data}
      itemNames={itemNames}
      factoryNames={factoryNames}
      targets={working?.targets ?? []}
      onSetExport={designer.setTargetExport}
    />
  ) : null;

  useEffect(() => {
    if (hasPlan) setFirstProductSkipped(false);
  }, [hasPlan]);

  const exportByItem = useMemo(() => {
    const m = new Map<string, number | null>();
    for (const t of working?.targets ?? []) m.set(t.itemId, t.exportIpm ?? null);
    return m;
  }, [working]);
  const localItems = useMemo(() => {
    const set = new Set<string>();
    for (const imp of working?.imports ?? []) {
      if (imp.sourceFactoryId === factoryId) set.add(imp.itemId);
    }
    return set;
  }, [working, factoryId]);

  // Per-item local share for the sources panel: the recipe node's
  // output when the item is mixed, the full demand when pure local.
  const localIpmFor = (itemId: string): number => {
    const localNode = graph?.nodes.find(
      (n) => (n.kind === "recipe" || n.kind === "raw") && n.itemId === itemId,
    );
    if (localNode?.kind === "recipe") return localNode.outputIpm;
    if (localNode?.kind === "raw") return localNode.ipm;
    return 0;
  };
  const importNodeFor = (itemId: string) => {
    const node = graph?.nodes.find((n) => n.kind === "import" && n.itemId === itemId);
    return node && node.kind === "import" ? node : null;
  };
  const totalIpmFor = (itemId: string): number =>
    localIpmFor(itemId) + (importNodeFor(itemId)?.ipm ?? 0);
  const allocationsFor = (itemId: string): ImportAllocation[] =>
    importNodeFor(itemId)?.allocations ?? [];
  const unassignedIpmFor = (itemId: string): number =>
    importNodeFor(itemId)?.unassignedIpm ?? 0;
  const savedRequestsFor = (itemId: string) => {
    const requests = new Map<string, number>();
    for (const link of links.data ?? []) {
      if (link.toFactoryId === factoryId && link.itemId === itemId) {
        requests.set(link.fromFactoryId, (requests.get(link.fromFactoryId) ?? 0) + link.itemsPerMinute);
      }
    }
    return requests;
  };

  // Factories that draw from this one — the consequences list for the
  // delete confirmation.
  const dependents = useMemo(() => {
    const ids = new Set(
      (links.data ?? [])
        .filter((l) => l.fromFactoryId === factoryId)
        .map((l) => l.toFactoryId),
    );
    return [...ids].map((id) => factoryNames.get(id) ?? id);
  }, [links.data, factoryId, factoryNames]);

  // First-run: when the first product lands, stamp the factory icon
  // with it (only if no icon yet) so every factory shows up on the
  // map with a face. The user can still change it or pick none.
  const stampedIcon = useRef(false);
  useEffect(() => {
    if (stampedIcon.current) return;
    const first = working?.targets[0];
    if (!first) return;
    if (detail.data && !detail.data.factory.iconId) {
      stampedIcon.current = true;
      setIcon.mutate({ id: factoryId, iconId: first.itemId });
    }
  }, [working, detail.data, factoryId, setIcon]);

  // Focus moves into the panel on open, so the next Tab lands on its own
  // controls rather than continuing through the canvas behind it, and so
  // the panel's Escape handler is reachable from the keyboard at all.
  // Closing hands it back to whatever opened it: the focused element
  // unmounts with the panel, and without a deliberate hand-back focus
  // falls to <body> and the next Tab restarts from the top of the page.
  // Same contract the map's node card keeps for its markers.
  useEffect(() => {
    if (leftPanel) {
      const active = document.activeElement;
      // Skip when focus is already inside the panel — switching modes
      // from a control within it must not record the panel as its own
      // opener, which would strand focus on close.
      if (active instanceof HTMLElement && !leftPanelRef.current?.contains(active)) {
        leftPanelOpenerRef.current = active;
      }
      leftPanelRef.current?.focus();
      return;
    }
    const opener = leftPanelOpenerRef.current;
    leftPanelOpenerRef.current = null;
    opener?.focus();
  }, [leftPanel]);

  const handleBack = () => {
    if (floorDirty) { setShowFloor(true); return; }
    // Leaving never loses work: flush any pending edits first.
    void designer.flush().finally(onBack);
  };

  // In a pop-out window the Back button is hidden, so the OS close button is
  // the only exit — and plan saves are debounced. Intercept the close, flush
  // pending edits, then destroy the window so a quick edit-then-close can't
  // drop the change. `flushRef` keeps the handler pinned to the latest flush
  // without re-registering the listener every render.
  const flushRef = useRef(designer.flush);
  flushRef.current = designer.flush;
  useEffect(() => {
    if (!popped) return;
    const win = getCurrentWebviewWindow();
    let unlisten: (() => void) | undefined;
    void win
      .onCloseRequested(async (event) => {
        event.preventDefault();
        if (floorDirtyRef.current) { setShowFloor(true); return; }
        try {
          await flushRef.current();
        } finally {
          void win.destroy();
        }
      })
      .then((u) => {
        unlisten = u;
      });
    return () => unlisten?.();
  }, [popped]);

  const factoryName = detail.data?.factory.name ?? "…";
  const currentTier = playthrough.data?.currentTier ?? 0;

  const reoptimize = () => {
    setReoptimizeUndo((prev) => ({
      seq: (prev?.seq ?? 0) + 1,
      recipes: working ? { ...working.recipeOverrides } : {},
    }));
    designer.setRecipeOverrides({});
    setConfirmReoptimize(false);
  };

  const planViewControls = (graph?.nodes.length || (floorVisited && floorGraph)) && (
    <div role="group" aria-label="Factory plan view"
      className={showFloor ? "ml-auto flex gap-1 rounded-xl border border-border bg-bg-raised p-1"
        : "flex gap-1 border-b border-border bg-bg-raised px-4 py-1"}>
      <Button type="button" variant="ghost" aria-pressed={!showFloor}
        className={!showFloor ? "bg-primary/15" : ""} onClick={() => setShowFloor(false)}>Flow</Button>
      <Button type="button" variant="ghost" aria-pressed={showFloor}
        className={showFloor ? "bg-primary/15" : ""} onClick={() => {
          setFloorVisited(true);
          setShowFloor(true);
          setSourcePanel(null);
          setLeftPanel(null);
        }}>Factory floor</Button>
    </div>
  );

  return (
    <div className="flex h-full flex-col">
      <header className="flex flex-wrap items-center gap-3 border-b border-border px-4 py-3">
        {!popped && (
          <Button variant="ghost" onClick={handleBack} aria-label="Back">
            <ArrowLeft className="h-4 w-4" />
            Back
          </Button>
        )}

        <button
          type="button"
          onClick={() => setEditingIcon((v) => !v)}
          aria-label="Change factory icon"
          className="flex h-9 w-9 items-center justify-center rounded-lg border border-border bg-bg-raised hover:border-primary"
        >
          {detail.data?.factory.iconId ? (
            <Icon itemId={detail.data.factory.iconId} alt="" className="h-7 w-7" />
          ) : (
            <Pencil className="h-4 w-4 text-fg-muted" />
          )}
        </button>

        {editingName ? (
          <form
            className="flex items-center gap-1"
            onSubmit={(e) => {
              e.preventDefault();
              const name = nameDraft.trim();
              if (name) {
                renameFactory.mutate({ id: factoryId, name });
              }
              setEditingName(false);
            }}
          >
            <input
              autoFocus
              value={nameDraft}
              onChange={(e) => setNameDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") setEditingName(false);
              }}
              aria-label="Factory name"
              className="h-8 w-56 rounded-md border border-border bg-bg px-2 text-sm text-fg outline-none focus:border-primary"
            />
            <button type="submit" aria-label="Save name" className="rounded p-1 text-success hover:bg-border">
              <Check className="h-4 w-4" />
            </button>
          </form>
        ) : (
          <button
            type="button"
            onClick={() => {
              setNameDraft(factoryName);
              setEditingName(true);
            }}
            title="Rename factory"
            className="group flex items-center gap-1.5"
          >
            <h2 className="text-lg font-semibold text-fg">{factoryName}</h2>
            <Pencil className="h-3.5 w-3.5 text-fg-muted opacity-0 group-hover:opacity-100" />
          </button>
        )}
        <span className="text-sm text-fg-muted">{showFloor ? "Layout workspace" : "Production plan"}</span>
        {showFloor && planViewControls}

        <div className={showFloor ? "hidden" : "ml-auto flex items-center gap-3 text-sm tabular-nums text-fg-muted"}>
          {working && (
            <button
              type="button"
              role="switch"
              aria-checked={working.includeSam || (graph?.samForced ?? false)}
              disabled={graph?.samForced ?? false}
              onClick={() => designer.setIncludeSam(!working.includeSam)}
              title={
                graph?.samForced
                  ? "A product in this plan can only be made with SAM"
                  : "Allow recipes whose chain needs SAM in this plan"
              }
              className={`flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium ${
                working.includeSam || graph?.samForced
                  ? "border-primary/60 bg-primary/10 text-primary"
                  : "border-border text-fg-muted hover:border-primary hover:text-fg"
              } disabled:cursor-not-allowed disabled:opacity-70`}
            >
              <Atom className="h-3.5 w-3.5" />
              SAM
            </button>
          )}
          {graph && graph.nodes.length > 0 && <PlanTotals graph={graph} />}
          {designer.computing && <Loader2 className="h-4 w-4 animate-spin" aria-label="Computing" />}
          <span className="text-xs">
            {designer.saving ? "Saving…" : designer.dirty ? "Unsaved" : "Saved"}
          </span>
          {!popped && (
            <Button
              variant="ghost"
              onClick={() => void invoke("pop_out_factory", { factoryId })}
              title="Open this factory in its own window so you can edit several at once"
              className="px-2 py-1 text-xs"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              Pop out
            </Button>
          )}
          <Button
            variant="ghost"
            onClick={() => setLeftPanel((p) => (p === "ledger" ? null : "ledger"))}
            aria-pressed={leftPanel === "ledger"}
            title="Per-item ledger — what this factory's built machines make and use"
            className="px-2 py-1 text-xs"
          >
            <ScrollText className="h-3.5 w-3.5" />
            Ledger
          </Button>
          <Button
            variant="ghost"
            onClick={() => setLeftPanel((p) => (p === "machines" ? null : "machines"))}
            aria-pressed={leftPanel === "machines"}
            title="Add a machine by hand, outside the production plan"
            className="px-2 py-1 text-xs"
          >
            <Wrench className="h-3.5 w-3.5" />
            Add machine
          </Button>
          <Button
            variant="ghost"
            onClick={() => setLeftPanel((p) => (p === "power" ? null : "power"))}
            aria-pressed={leftPanel === "power"}
            title="Plan this factory's generators against the draw in this header"
            className="px-2 py-1 text-xs"
          >
            <Zap className="h-3.5 w-3.5 text-warning" />
            Add power
          </Button>
          <Button
            variant="ghost"
            onClick={() => setConfirmReoptimize(true)}
            disabled={!hasPlan}
            title={
              hasPlan
                ? `Re-solve this factory against every recipe reachable at Tier ${currentTier}`
                : "Nothing planned here yet"
            }
            className="px-2 py-1 text-xs"
          >
            <Wand2 className="h-3.5 w-3.5" />
            Re-optimize
          </Button>
          <Button
            variant="danger"
            onClick={() => setConfirmDelete(true)}
            aria-label="Delete factory"
            className="px-2 py-1 text-xs"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </Button>
        </div>
      </header>

      {editingIcon && detail.data && (
        <div className="border-b border-border px-4 py-3">
          <IconPicker
            value={detail.data.factory.iconId ?? null}
            suggested={(working?.targets ?? []).map((t) => t.itemId)}
            nameById={iconNames}
            onChange={(next) => {
              setIcon.mutate({ id: factoryId, iconId: next });
              setEditingIcon(false);
            }}
          />
        </div>
      )}

      {confirmReoptimize && (
        <div role="alertdialog" className="border-b border-warning/40 bg-warning/10 px-4 py-3 text-sm">
          <div className="font-semibold text-warning">Re-optimize {factoryName}?</div>
          <p className="mt-1 text-fg-muted">
            This drops the recipes {factoryName} is built on and picks fresh ones from everything
            reachable at Tier {currentTier}, alts included. The new choices can change what this
            factory needs, so existing imports or links may end up unsourced or unused, and the
            machine list is rebuilt. You can undo it right after. A link that survives keeps the
            transport you gave it; one the new recipes drop comes back as a plain belt.
          </p>
          <div className="mt-2 flex items-center gap-2">
            <Button variant="ghost" onClick={() => setConfirmReoptimize(false)} className="px-3 py-1 text-xs">
              Cancel
            </Button>
            <Button onClick={reoptimize} className="px-3 py-1 text-xs">
              Re-optimize
            </Button>
          </div>
        </div>
      )}

      {confirmDelete && (
        <div role="alertdialog" className="border-b border-danger/40 bg-danger/10 px-4 py-3 text-sm">
          <div className="font-semibold text-danger">Delete {factoryName}?</div>
          <p className="mt-1 text-fg-muted">
            Machines, the plan and its logistics links go with it.
            {dependents.length > 0 && (
              <>
                {" "}
                These factories currently draw inputs from it and will lose them:{" "}
                <span className="text-fg">{dependents.join(", ")}</span>.
              </>
            )}
          </p>
          <div className="mt-2 flex items-center gap-2">
            <Button variant="ghost" onClick={() => setConfirmDelete(false)} className="px-3 py-1 text-xs">
              Keep it
            </Button>
            <Button
              variant="danger-solid"
              onClick={() => {
                deleteFactory.mutate(factoryId, { onSuccess: onDeleted });
              }}
              className="px-3 py-1 text-xs"
            >
              Delete factory
            </Button>
          </div>
        </div>
      )}

      <div className={showFloor ? "hidden" : "flex flex-col gap-2 border-b border-border px-4 py-3"}>
        {working ? (
          <PlanTargetsBar
            targets={working.targets}
            itemNames={itemNames}
            onAddTarget={designer.addTarget}
            onRemoveTarget={designer.removeTarget}
            onSetTargetIpm={designer.setTargetIpm}
          />
        ) : (
          <div className="text-sm text-fg-muted">Loading plan…</div>
        )}
        {designer.saveError && (
          <div role="alert" className="rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger">
            Couldn't save: {designer.saveError}
          </div>
        )}
        {computeError && (
          <div role="alert" className="rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger">
            {errorLine(computeError)}
          </div>
        )}
        {/* The raise happens in another factory's plan, so a failure has
            no node to attach itself to — without a banner the click is
            silent, which is the state the offer existed to end. */}
        {importFromProducer.error && (
          <div role="alert" className="rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger">
            Couldn't set up that import: {importFromProducer.error.message}
          </div>
        )}
        {graph && <PlanSinkSummary graph={graph} />}
        {graph && <PlanWarningsBanner warnings={graph.warnings} onRaiseRate={designer.setTargetIpm} />}
        {graph && <UncollectedAltsBanner names={graph.uncollectedAlts} />}
        {!showFirstProduct && exportRequests}
      </div>

      {!showFloor && planViewControls}
      <div className="relative min-h-0 flex-1">
        {showFirstProduct ? (
          <FirstProductModal
            factoryName={factoryName}
            exportRequests={exportRequests}
            firstRun={firstRun ?? false}
            onConfirm={(itemId, ipm) => designer.addTarget(itemId, ipm)}
            onDeleteFactory={() => deleteFactory.mutate(factoryId, { onSuccess: onDeleted })}
            onSkip={() => setFirstProductSkipped(true)}
          />
        ) : graph && !preparingFirstGraph ? (
          <div hidden={showFloor} className="h-full">
          <PlanGraphCanvas
            factoryId={factoryId}
            graph={graph}
            layout={designer.layout}
            recipesByOutput={recipesByOutput}
            unlockedAlts={unlockedAlts.data}
            factoryNames={factoryNames}
            factoryIcons={factoryIcons}
            exportByItem={exportByItem}
            localItems={localItems}
            onSwapRecipe={designer.setRecipeOverride}
            onOpenSources={(itemId) => setSourcePanel({ mode: "sources", itemId })}
            onChooseImport={(itemId) => setSourcePanel({ mode: "import", itemId })}
            onStartExport={(itemId, ipm) => {
              designer.addTarget(itemId, ipm);
              designer.setTargetExport(itemId, ipm);
            }}
            onSetExport={designer.setTargetExport}
            onAddLocal={designer.addLocalSource}
            importPendingItemIds={importFromProducer.pendingItemIds}
            onImportFromProducer={importFromProducer.importFromProducer}
          />
          </div>
        ) : (
          <div role="status" className="flex h-full items-center justify-center text-sm text-fg-muted">
            {designer.planQuery.isError
              ? "Couldn't load this factory's plan."
              : computeError
                ? "This plan can't be computed right now — see the message above."
                : "Computing the production graph…"}
          </div>
        )}

        {floorVisited && floorGraph && (
          <div hidden={!showFloor} className={`absolute inset-0 z-20 min-h-0 ${showFloor ? "flex flex-col" : "hidden"}`}>
            {!graph && <p role="status" className="border-b border-border bg-bg-raised px-4 py-2 text-xs text-fg-muted">
              Showing the last computed floor. Open Flow to see the current plan status.
            </p>}
            <div className="min-h-0 flex-1">
              <FactoryFloorView
                key={factoryId}
                factoryId={factoryId}
                playthroughId={playthrough.data?.id}
                currentTier={currentTier}
                graph={floorGraph}
                worldX={detail.data?.factory.worldX}
                worldY={detail.data?.factory.worldY}
                onDirtyChange={(dirty) => {
                  floorDirtyRef.current = dirty;
                  setFloorDirty(dirty);
                  onFloorDirtyChange?.(dirty);
                }}
              />
            </div>
          </div>
        )}

        {leftPanel && !showFloor && (
          <div className="absolute left-3 top-3 bottom-3 z-30">
            {/* A floating panel over the canvas is a dialog in every way
                that matters to a keyboard or screen-reader user, so it
                gets the same treatment the app's modals do: a labelled
                role, Escape to leave, and focus moved in on open so the
                next Tab lands inside rather than back on the canvas.
                Not `aria-modal` — the graph behind it stays usable on
                purpose, which is the point of a side panel. */}
            <div
              ref={leftPanelRef}
              role="dialog"
              aria-label={LEFT_PANEL_TITLES[leftPanel]}
              tabIndex={-1}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.stopPropagation();
                  setLeftPanel(null);
                }
              }}
              className={`flex max-h-full flex-col overflow-hidden rounded-lg border border-border bg-bg-raised shadow-xl outline-none ${
                leftPanel === "ledger" ? "w-[360px]" : "w-[480px]"
              }`}
            >
              <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
                <span className="flex items-center gap-2 text-sm font-semibold text-fg">
                  {leftPanel === "ledger" ? (
                    <>
                      <ScrollText className="h-4 w-4" /> Ledger
                    </>
                  ) : leftPanel === "power" ? (
                    <>
                      <Zap className="h-4 w-4 text-warning" /> Power
                    </>
                  ) : (
                    <>
                      <Wrench className="h-4 w-4" /> Add machine
                    </>
                  )}
                </span>
                <button
                  type="button"
                  onClick={() => setLeftPanel(null)}
                  aria-label="Close panel"
                  className="rounded p-1 text-fg-muted hover:bg-border hover:text-fg"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <div className="flex-1 overflow-y-auto p-3">
                {leftPanel === "ledger" ? (
                  detail.data ? (
                    <FactoryLedgerTable ledger={detail.data.ledger} itemNames={itemNames} />
                  ) : (
                    <div className="text-sm text-fg-muted">Loading ledger…</div>
                  )
                ) : leftPanel === "power" ? (
                  <FactoryPowerPanel
                    factoryId={factoryId}
                    // A popped-out factory window has no app nav to send
                    // the player to, so the grid-wide view is offered
                    // only from the main window.
                    onOpenGridView={
                      popped
                        ? undefined
                        : () => {
                            useNavStore.getState().selectFactory(factoryId);
                            useNavStore.getState().goTo("power");
                          }
                    }
                  />
                ) : (
                  <AddMachineForm factoryId={factoryId} onSubmitted={() => setLeftPanel(null)} />
                )}
              </div>
            </div>
          </div>
        )}

        {importFor && working && (
          <div className="absolute right-3 top-3 bottom-3 z-30">
            <ImportFactoryPanel
              key={importFor}
              factoryId={factoryId}
              itemId={importFor}
              itemName={itemNames.get(importFor) ?? importFor}
              requestedIpm={designer.fullImportPreview.isSuccess ? designer.fullImportPreview.data : null}
              previewPending={designer.fullImportPreview.isFetching}
              previewFailed={designer.fullImportPreview.isError}
              onRetryPreview={() => { void designer.fullImportPreview.refetch(); }}
              factories={allFactories}
              links={links.data ?? []}
              onRequest={designer.importEntireInput}
              onComplete={() => {
                setSourcePanel((current) => current?.mode === "import" && current.itemId === importFor
                  ? { mode: "sources", itemId: importFor }
                  : current);
              }}
              onRaised={(result) => {
                setRaiseLog((prev) => [...prev, result]);
                designer.recompute();
              }}
              onManageSources={() => setSourcePanel({ mode: "sources", itemId: importFor })}
              onClose={() => setSourcePanel(null)}
            />
          </div>
        )}

        {sourcesFor && working && (
          <div className="absolute right-3 top-3 bottom-3 z-30">
            <SourcesPanel
              factoryId={factoryId}
              itemId={sourcesFor}
              itemName={itemNames.get(sourcesFor) ?? sourcesFor}
              sources={working.imports.filter((i) => i.itemId === sourcesFor)}
              localIpm={localIpmFor(sourcesFor)}
              totalIpm={totalIpmFor(sourcesFor)}
              allocations={allocationsFor(sourcesFor)}
              unassignedIpm={unassignedIpmFor(sourcesFor)}
              savedRequests={savedRequestsFor(sourcesFor)}
              factoryNames={factoryNames}
              allFactories={allFactories}
              raiseLog={raiseLog}
              onRaised={(result) => {
                setRaiseLog((prev) => [...prev, result]);
                // The raise moved another factory's export slice, which
                // is an input to this plan's solve but not part of it —
                // nothing here would trigger a re-solve on its own.
                designer.recompute();
              }}
              onClearRaiseLog={() => setRaiseLog([])}
              onAddExternal={designer.addExternalSource}
              onRemoveSource={(itemId, indexWithinItem) => {
                // SourcesPanel indexes within the item's rows.
                designer.removeImportSource(itemId, indexWithinItem);
              }}
              onAddLocal={designer.addLocalSource}
              onRemoveLocal={designer.removeLocalSource}
              onSetCap={designer.setImportCap}
              onSetSource={designer.setImportSource}
              onClose={() => setSourcePanel(null)}
            />
          </div>
        )}

        {reoptimizeUndo && (
          <UndoSnackbar
            key={reoptimizeUndo.seq}
            message="Recipes re-optimized."
            className="absolute bottom-4 left-1/2 z-40 -translate-x-1/2"
            onUndo={() => {
              designer.setRecipeOverrides(reoptimizeUndo.recipes);
              setReoptimizeUndo(null);
            }}
            onDismiss={() => setReoptimizeUndo(null)}
          />
        )}
      </div>
    </div>
  );
}
