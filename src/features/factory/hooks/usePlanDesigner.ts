import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import { plannerApi } from "@/features/planner/api";
import type {
  ComputePlanResult,
  FactoryPlan,
  PlanImportSpec,
  PlanGraph,
  PlanTargetSpec,
  PlannerError,
  SavePlanResult,
} from "@/features/planner/types";
import { queryKeys } from "@/shared/query/keys";
import { useCurrentPlaythrough } from "@/features/playthrough/hooks/usePlaythroughs";
import { FLOW_EPS } from "@/shared/format/rates";

/** Compute is debounced so slider scrubs / fast typing don't queue a
 * Tauri round-trip per keystroke. 250 ms keeps the graph feeling live. */
const COMPUTE_DEBOUNCE_MS = 250;

function waitForPreviewDraft(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => {
      window.clearTimeout(timeout);
      reject(signal.reason);
    };
    const timeout = window.setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, COMPUTE_DEBOUNCE_MS);
    signal.addEventListener("abort", abort, { once: true });
  });
}

/** Global optimizer guard. localStorage-tunable until a settings
 * surface exists; overruns fall back to the greedy chain server-side. */
const SOLVER_BUDGET_STORAGE = "specs:solver:budget-ms";
const DEFAULT_SOLVER_BUDGET_MS = 2000;

function solverBudgetMs(): number {
  try {
    const v = Number(localStorage.getItem(SOLVER_BUDGET_STORAGE));
    return Number.isFinite(v) && v > 0 ? v : DEFAULT_SOLVER_BUDGET_MS;
  } catch {
    return DEFAULT_SOLVER_BUDGET_MS;
  }
}

export interface PlanWorkingState {
  targets: PlanTargetSpec[];
  imports: PlanImportSpec[];
  recipeOverrides: Record<string, string>;
  /** Per-plan SAM gate (solver candidate filter). */
  includeSam: boolean;
}

function workingFromPlan(plan: FactoryPlan): PlanWorkingState {
  return {
    targets: plan.targets.map((t) => ({ ...t })),
    imports: plan.imports.map((i) => ({
      itemId: i.itemId,
      sourceFactoryId: i.sourceFactoryId,
      ipmCap: i.ipmCap,
    })),
    recipeOverrides: { ...plan.recipeOverrides },
    includeSam: plan.includeSam ?? false,
  };
}

function statesEqual(a: PlanWorkingState, b: PlanWorkingState): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function importNode(graph: PlanGraph, itemId: string) {
  return graph.nodes.find((node) => node.kind === "import" && node.itemId === itemId);
}

/**
 * The designer's brain: loads the saved plan, holds the working copy,
 * recomputes the graph (debounced) on every edit, and saves with a
 * grouped undo (reverse = re-save the previously persisted inputs).
 */
export function usePlanDesigner(factoryId: string, fullImportItemId: string | null = null) {
  const playthrough = useCurrentPlaythrough();
  const queryClient = useQueryClient();
  const playthroughId = playthrough.data?.id ?? null;
  const planKey = useMemo(() => [...queryKeys.factory.plan(factoryId), playthroughId] as const, [factoryId, playthroughId]);

  const planQuery = useQuery({
    queryKey: planKey,
    queryFn: () => plannerApi.getPlan(factoryId),
    enabled: !!playthrough.data,
  });

  const [working, setWorking] = useState<PlanWorkingState | null>(null);
  // Bumped to re-solve when nothing in the working copy changed but the
  // world it's solved against did — raising another factory's export
  // target moves this plan's import capacity without touching a single
  // one of its own inputs, and a stale graph there means the panel
  // still says "needs 20/min more" right after you supplied it.
  const [computeNonce, setComputeNonce] = useState(0);
  const [compute, setCompute] = useState<ComputePlanResult | null>(null);
  const [computing, setComputing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  // Seed the working copy from the persisted plan on first load. On a later
  // refetch (another window saved this same factory's plan via the
  // cross-window `data:changed` broadcast) we *adopt* the new persisted plan
  // — but only when this window has no unsaved local edits, so an open
  // designer reflects the other window's save instead of overwriting it with
  // a stale copy. If local edits are in flight we keep them (last-writer-wins
  // on the next save). `lastSeeded` is the snapshot we seeded from, so "has
  // local edits" = working differs from it (not from the just-refetched data).
  const seededFor = useRef<string | null>(null);
  const lastSeeded = useRef<PlanWorkingState | null>(null);
  type AcknowledgedWrite = { key: typeof planKey; queryUpdateCount: number | undefined; working: PlanWorkingState };
  const [acknowledgedWrite, setAcknowledgedWrite] = useState<AcknowledgedWrite | null>(null);
  const acknowledgedWriteRef = useRef<AcknowledgedWrite | null>(null);
  const activePlanKey = useRef(planKey);
  activePlanKey.current = planKey;
  const workingRef = useRef<PlanWorkingState | null>(null);
  workingRef.current = working;
  const previewPicker = useMemo(() => ({ playthroughId, factoryId, fullImportItemId }), [playthroughId, factoryId, fullImportItemId]);
  const requestedPicker = useRef<typeof previewPicker | null>(null);
  const fullImportPreview = useQuery({
    queryKey: ["factory", "full-import-preview", playthroughId, factoryId, fullImportItemId, working, computeNonce],
    enabled: !!playthrough.data && !!working && !!fullImportItemId,
    gcTime: 0,
    retry: false,
    queryFn: async ({ signal }) => {
      if (!working || !fullImportItemId) throw new Error("The import preview is no longer active.");
      // The first preview is immediate. Subsequent draft queries are cancelled
      // while waiting if another edit replaces them, before any solver IPC.
      if (requestedPicker.current === previewPicker) await waitForPreviewDraft(signal);
      else requestedPicker.current = previewPicker;
      signal.throwIfAborted();
      if (working.targets.some((target) => target.itemId === fullImportItemId)) return 0;

      // Cutting the local recipe can also remove recycling and byproducts.
      // Measure the new graph's demand before assigning any supplier or cap.
      const preview = await plannerApi.computePlan({
        factoryId,
        targets: working.targets,
        imports: [
          ...working.imports.filter((source) => source.itemId !== fullImportItemId),
          { itemId: fullImportItemId, sourceFactoryId: null, ipmCap: null },
        ],
        recipeOverrides: working.recipeOverrides,
        options: { includeSam: working.includeSam, solverBudgetMs: solverBudgetMs() },
      });
      if (preview.kind !== "ok") throw new Error("Couldn't calculate demand after switching to an import.");
      const node = importNode(preview.graph, fullImportItemId);
      return node?.kind === "import" ? node.ipm : 0;
    },
  });
  useEffect(() => {
    if (!planQuery.data) return;
    const incoming = workingFromPlan(planQuery.data);
    if (seededFor.current !== factoryId) {
      seededFor.current = factoryId;
      lastSeeded.current = incoming;
      setWorking(incoming);
      return;
    }
    const w = workingRef.current;
    const hasLocalEdits =
      w != null && lastSeeded.current != null && !statesEqual(w, lastSeeded.current);
    if (!hasLocalEdits && lastSeeded.current && !statesEqual(incoming, lastSeeded.current)) {
      lastSeeded.current = incoming;
      setWorking(incoming);
    }
  }, [planQuery.data, factoryId]);
  useEffect(() => {
    // Switching factories resets the seed gate so the new plan loads.
    if (seededFor.current !== factoryId) {
      seededFor.current = null;
      lastSeeded.current = null;
      setWorking(null);
      setCompute(null);
    }
  }, [factoryId]);

  // Debounced recompute on every working-state change.
  useEffect(() => {
    if (!working) return;
    if (working.targets.length === 0) {
      setCompute({
        kind: "ok",
        graph: {
          nodes: [],
          edges: [],
          totalMachines: 0,
          totalPowerMw: 0,
          extractorCount: 0,
          extractorPowerMw: 0,
          rawDemand: {},
          warnings: [],
          samForced: false,
          uncollectedAlts: [],
          existingProducers: [],
        },
      });
      return;
    }
    setComputing(true);
    // The cleanup cancels both the pending timeout AND any in-flight
    // response — switching factories mid-compute must not paint the
    // previous factory's graph over the new one.
    let cancelled = false;
    const handle = window.setTimeout(() => {
      plannerApi
        .computePlan({
          factoryId,
          targets: working.targets,
          imports: working.imports,
          recipeOverrides: working.recipeOverrides,
          options: { includeSam: working.includeSam, solverBudgetMs: solverBudgetMs() },
        })
        .then((r) => {
          if (!cancelled) setCompute(r);
        })
        .catch((err: unknown) => {
          if (cancelled) return;
          // Transport-level failure (not a PlannerError) — surface it
          // like a structural error so the banner shows something.
          console.error("plan compute failed:", err);
          setCompute({
            kind: "err",
            error: { kind: "unknownTarget", itemId: String(err) } as PlannerError,
          });
        })
        .finally(() => {
          if (!cancelled) setComputing(false);
        });
    }, COMPUTE_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(handle);
    };
  }, [working, factoryId, computeNonce]);

  /** Re-solve against the current world without editing the plan. */
  const recompute = useCallback(() => setComputeNonce((n) => n + 1), []);

  const persistedWorking = useCallback((write = acknowledgedWriteRef.current) => {
    const query = queryClient.getQueryState<FactoryPlan>(planKey);
    // The mutation response can arrive before its invalidation refetch. Until
    // the query advances, the acknowledged write is newer than its cached read.
    if (write?.key === planKey && write.queryUpdateCount === query?.dataUpdateCount) return write.working;
    return query?.data ? workingFromPlan(query.data) : null;
  }, [planKey, queryClient]);
  const { data: persisted, dataUpdatedAt } = planQuery;
  const dirty = useMemo(() => {
    const saved = persistedWorking(acknowledgedWrite);
    return Boolean(working && saved && !statesEqual(working, saved));
  }, [working, persisted, dataUpdatedAt, persistedWorking, acknowledgedWrite]);

  const update = useCallback((fn: (prev: PlanWorkingState) => PlanWorkingState) => {
    setWorking((prev) => (prev ? fn(prev) : prev));
  }, []);

  const addTarget = useCallback(
    (itemId: string, ipm = 60) =>
      update((prev) =>
        prev.targets.some((t) => t.itemId === itemId)
          ? prev
          : { ...prev, targets: [...prev.targets, { itemId, ipm, exportIpm: null }] },
      ),
    [update],
  );

  const removeTarget = useCallback(
    (itemId: string) =>
      update((prev) => ({
        ...prev,
        targets: prev.targets.filter((t) => t.itemId !== itemId),
      })),
    [update],
  );

  const setTargetIpm = useCallback(
    (itemId: string, ipm: number) =>
      update((prev) => ({
        ...prev,
        targets: prev.targets.map((t) => (t.itemId === itemId ? { ...t, ipm } : t)),
      })),
    [update],
  );

  /** Set / clear how much of a target is offered for export. */
  const setTargetExport = useCallback(
    (itemId: string, exportIpm: number | null) =>
      update((prev) => ({
        ...prev,
        targets: prev.targets.map((t) =>
          t.itemId === itemId ? { ...t, exportIpm } : t,
        ),
      })),
    [update],
  );

  /**
   * Add an external source for an item. The first external also adds
   * the self row ("build it here") so local production continues —
   * external caps reduce what the local line builds.
   */
  const addExternalSource = useCallback(
    (itemId: string, sourceFactoryId: string | null, ipmCap: number | null) =>
      update((prev) => {
        // A concrete factory can only source an item once — re-adding the
        // same (item, factory) pair used to push a second identical row,
        // which then materialized as a second logistics link on save.
        // "Future factory" placeholders (`sourceFactoryId === null`) have
        // no identity to dedup against, so those still stack freely.
        if (
          sourceFactoryId !== null &&
          prev.imports.some(
            (i) => i.itemId === itemId && i.sourceFactoryId === sourceFactoryId,
          )
        ) {
          return prev;
        }
        const hasAny = prev.imports.some((i) => i.itemId === itemId);
        const selfRow = { itemId, sourceFactoryId: factoryId, ipmCap: null };
        const next = [...prev.imports];
        if (!hasAny) next.push(selfRow);
        next.push({ itemId, sourceFactoryId, ipmCap });
        return { ...prev, imports: next };
      }),
    [update, factoryId],
  );

  /** Remove the local line — everything imports (the full cut). */
  const removeLocalSource = useCallback(
    (itemId: string) =>
      update((prev) => ({
        ...prev,
        imports: prev.imports.filter(
          (i) => !(i.itemId === itemId && i.sourceFactoryId === factoryId),
        ),
      })),
    [update, factoryId],
  );

  /** Bring the local line back ("build it here"). */
  const addLocalSource = useCallback(
    (itemId: string) =>
      update((prev) =>
        prev.imports.some(
          (i) => i.itemId === itemId && i.sourceFactoryId === factoryId,
        )
          ? prev
          : {
              ...prev,
              imports: [
                ...prev.imports,
                { itemId, sourceFactoryId: factoryId, ipmCap: null },
              ],
            },
      ),
    [update, factoryId],
  );

  /** Drop every source row for the item — pure local production. */
  const clearSources = useCallback(
    (itemId: string) =>
      update((prev) => ({
        ...prev,
        imports: prev.imports.filter((i) => i.itemId !== itemId),
      })),
    [update],
  );

  const setImportSource = useCallback(
    (itemId: string, index: number, sourceFactoryId: string | null) =>
      update((prev) => {
        let n = -1;
        return {
          ...prev,
          imports: prev.imports.map((imp) => {
            if (imp.itemId !== itemId) return imp;
            n += 1;
            return n === index ? { ...imp, sourceFactoryId } : imp;
          }),
        };
      }),
    [update],
  );

  const setImportCap = useCallback(
    (itemId: string, index: number, ipmCap: number | null) =>
      update((prev) => {
        let n = -1;
        return {
          ...prev,
          imports: prev.imports.map((imp) => {
            if (imp.itemId !== itemId) return imp;
            n += 1;
            return n === index ? { ...imp, ipmCap } : imp;
          }),
        };
      }),
    [update],
  );

  const removeImportSource = useCallback(
    (itemId: string, index: number) =>
      update((prev) => {
        let n = -1;
        return {
          ...prev,
          imports: prev.imports.filter((imp) => {
            if (imp.itemId !== itemId) return true;
            n += 1;
            return n !== index;
          }),
        };
      }),
    [update],
  );

  const setIncludeSam = useCallback(
    (includeSam: boolean) => update((prev) => ({ ...prev, includeSam })),
    [update],
  );

  const setRecipeOverride = useCallback(
    (itemId: string, recipeId: string) =>
      update((prev) => ({
        ...prev,
        recipeOverrides: { ...prev.recipeOverrides, [itemId]: recipeId },
      })),
    [update],
  );

  /** Replace the whole recipe-pin map. Clearing to {} re-optimizes (the LP
      re-chooses against current unlocked alts); passing a captured map is the
      "undo re-optimize" path. Either way the debounced recompute + autosave run. */
  const setRecipeOverrides = useCallback(
    (recipeOverrides: Record<string, string>) =>
      update((prev) => ({ ...prev, recipeOverrides })),
    [update],
  );

  const invalidateAfterSave = useCallback(() => {
    queryClient.invalidateQueries({ queryKey: queryKeys.factory.plan(factoryId) });
    queryClient.invalidateQueries({ queryKey: queryKeys.factory.detail(factoryId) });
    queryClient.invalidateQueries({ queryKey: queryKeys.factory.list });
    queryClient.invalidateQueries({ queryKey: queryKeys.factory.ledger(factoryId) });
    queryClient.invalidateQueries({ queryKey: queryKeys.factory.unsourcedInputs });
    queryClient.invalidateQueries({ queryKey: queryKeys.factory.exportOffers });
    queryClient.invalidateQueries({ queryKey: queryKeys.logistics.list });
    queryClient.invalidateQueries({ queryKey: ["factory", "machine-layouts", factoryId] });
  }, [queryClient, factoryId]);

  const saveInFlight = useRef<Promise<SavePlanResult | null> | null>(null);
  const persist = useCallback((next: PlanWorkingState) => {
    setSaving(true);
    const previous = saveInFlight.current;
    const pending = (async () => {
      // An explicit import can arrive while an older edit is autosaving.
      // Serialize those complete snapshots so that edit cannot erase the request.
      if (previous) await previous;
      setSaveError(null);
      try {
        const result = await plannerApi.savePlan({
          factoryId,
          targets: next.targets,
          imports: next.imports,
          recipeOverrides: next.recipeOverrides,
          options: { includeSam: next.includeSam, solverBudgetMs: solverBudgetMs() },
        });
        if (activePlanKey.current === planKey) {
          const write = { key: planKey, queryUpdateCount: queryClient.getQueryState(planKey)?.dataUpdateCount, working: next };
          acknowledgedWriteRef.current = write;
          setAcknowledgedWrite(write);
          lastSeeded.current = next;
        }
        invalidateAfterSave();
        return result;
      } catch (err) {
        setSaveError(err instanceof Error ? err.message : String(err));
        return null;
      }
    })();
    saveInFlight.current = pending;
    void pending.then(() => {
      if (saveInFlight.current === pending) {
        saveInFlight.current = null;
        setSaving(false);
      }
    });
    return pending;
  }, [factoryId, invalidateAfterSave, planKey, queryClient]);

  const save = useCallback((): Promise<SavePlanResult | null> => {
    const current = workingRef.current;
    const saved = persistedWorking();
    if (!current || (saved && statesEqual(current, saved))) {
      return saveInFlight.current ?? Promise.resolve(null);
    }
    return persist(current);
  }, [persist, persistedWorking]);

  const importEntireInput = useCallback(async (sourceFactoryId: string): Promise<number | null> => {
    const itemId = fullImportItemId;
    const current = workingRef.current;
    const demand = fullImportPreview.data ?? 0;
    if (!current || current !== working || !itemId || sourceFactoryId === factoryId ||
      !fullImportPreview.isSuccess || fullImportPreview.isFetching || !Number.isFinite(demand) || demand <= 0) {
      return null;
    }
    // Caps are stored to two decimal places. Round up enough to cover demand
    // after reopening, without promoting normal differences from f32 math.
    const requestedIpm = Math.max(0.01, Math.ceil((demand - FLOW_EPS) * 100) / 100);
    const existing = current.imports.filter((source) => source.itemId === itemId);
    const matching = existing.length === 1 && existing[0].sourceFactoryId === sourceFactoryId &&
      existing[0].ipmCap === requestedIpm;
    // An explicit rate persists this request even when the source covers zero.
    const next = matching ? current : {
      ...current,
      imports: [
        ...current.imports.filter((source) => source.itemId !== itemId),
        { itemId, sourceFactoryId, ipmCap: requestedIpm },
      ],
    };
    if (!matching) {
      workingRef.current = next;
      setWorking(next);
    }
    const savedWorking = persistedWorking();
    if (!saveInFlight.current && savedWorking && statesEqual(next, savedWorking)) {
      return demand;
    }
    const saved = await persist(next);
    if (!saved) {
      if (!matching && workingRef.current === next) {
        workingRef.current = current;
        setWorking(current);
      }
      return null;
    }
    const node = importNode(saved.graph, itemId);
    return node?.kind === "import"
      ? node.allocations.find((allocation) => allocation.sourceFactoryId === sourceFactoryId)?.resolvedIpm ?? null
      : null;
  }, [factoryId, fullImportItemId, fullImportPreview.data, fullImportPreview.isFetching, fullImportPreview.isSuccess, persist, persistedWorking, working]);

  // Background autosave: once edits settle (and the graph computed
  // without a structural error), persist — leaving the screen can't
  // lose work. The save itself re-runs compute server-side.
  const saveRef = useRef(save);
  useEffect(() => {
    saveRef.current = save;
  }, [save]);
  useEffect(() => {
    if (!dirty || saving) return;
    if (!compute || compute.kind !== "ok") return;
    const handle = window.setTimeout(() => {
      void saveRef.current();
    }, 1200);
    return () => window.clearTimeout(handle);
  }, [dirty, saving, compute]);

  /** Awaitable flush for navigation (Back). */
  const flush = useCallback(async () => {
    await saveInFlight.current;
    await saveRef.current();
  }, []);

  return {
    planQuery,
    working,
    compute,
    computing,
    recompute,
    dirty,
    saving,
    saveError,
    layout: planQuery.data?.layout ?? [],
    addTarget,
    removeTarget,
    setTargetIpm,
    setTargetExport,
    addExternalSource,
    fullImportPreview,
    importEntireInput,
    removeLocalSource,
    addLocalSource,
    clearSources,
    setImportSource,
    setImportCap,
    removeImportSource,
    setRecipeOverride,
    setRecipeOverrides,
    setIncludeSam,
    save,
    flush,
  };
}
