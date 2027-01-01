import { useMemo, type ReactNode } from "react";
import { Trash2 } from "lucide-react";

import { Button } from "@/shared/ui/Button";
import { Dialog } from "@/shared/ui/Dialog";
import { FilterSelect } from "@/shared/ui/FilterSelect";
import { buildRecipesByOutput, buildTargetOptions } from "@/features/planner/options";
import { useItemTiers } from "@/features/planner/hooks/useItemTiers";
import { useItems, useRecipes } from "@/features/library/hooks/useLibrary";
import { useCurrentPlaythrough } from "@/features/playthrough/hooks/usePlaythroughs";
import { defaultTargetIpm } from "./defaultRate";

export interface FirstProductModalProps {
  factoryName: string;
  exportRequests?: ReactNode;
  /** Fresh from quick-create — the cancel wording acknowledges the
      factory was just made. */
  firstRun: boolean;
  onConfirm: (itemId: string, ipm: number) => void;
  onDeleteFactory: () => void;
  /** Keeps an empty plan, which is valid for factories that only generate power. */
  onSkip: () => void;
}

/** Starts the graph at one machine’s output. The target bar can adjust the rate inline. */
export function FirstProductModal({
  factoryName,
  exportRequests,
  firstRun,
  onConfirm,
  onDeleteFactory,
  onSkip,
}: FirstProductModalProps) {
  const items = useItems();
  const recipes = useRecipes();
  const itemTiers = useItemTiers();
  const playthrough = useCurrentPlaythrough();
  const options = useMemo(
    () => buildTargetOptions(items.data, itemTiers.data, playthrough.data?.currentTier),
    [items.data, itemTiers.data, playthrough.data?.currentTier],
  );
  const recipesByOutput = useMemo(
    () => buildRecipesByOutput(recipes.data, playthrough.data?.currentTier),
    [recipes.data, playthrough.data?.currentTier],
  );
  const catalogQueries = [items, recipes, itemTiers, playthrough];
  const loadFailed = catalogQueries.some((query) => query.isError);
  const loading = catalogQueries.some((query) => query.isPending);
  const retry = () => {
    for (const query of catalogQueries) {
      if (query.isError) void query.refetch();
    }
  };

  return (
    <Dialog
      open
      onClose={onSkip}
      title={`What should ${factoryName} make?`}
      footer={
        <>
          <Button type="button" variant="ghost" onClick={onSkip} className="px-3 py-2 text-sm">
            Skip for now
          </Button>
          <Button
            type="button"
            variant="danger"
            onClick={onDeleteFactory}
            className="px-3 py-2 text-sm"
          >
            <Trash2 className="h-4 w-4" />
            {firstRun ? "Cancel & delete this factory" : "Delete this factory"}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <p className="text-sm text-fg-muted">
          Choose a product to build its production graph. You can change the rate on the plan.
        </p>
        {loadFailed ? (
          <div className="flex items-center justify-between gap-3">
            <p role="alert" className="text-sm text-danger">Couldn’t load the product catalog.</p>
            <Button type="button" variant="ghost" onClick={retry}>Retry</Button>
          </div>
        ) : loading ? (
          <p role="status" className="flex h-10 items-center text-sm text-fg-muted">Loading products…</p>
        ) : options.length === 0 ? (
          <p role="status" className="text-sm text-fg-muted">No products are available to plan.</p>
        ) : (
          <FilterSelect
            autoFocus
            ariaLabel="Product"
            options={options}
            value={null}
            placeholder="Search products…"
            onChange={(itemId) => {
              if (itemId) onConfirm(itemId, defaultTargetIpm(itemId, recipesByOutput));
            }}
          />
        )}
        {exportRequests && <div className="max-h-40 overflow-y-auto">{exportRequests}</div>}
      </div>
    </Dialog>
  );
}
