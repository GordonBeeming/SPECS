import { useCallback, useMemo, useState } from "react";
import { Package, Trash2 } from "lucide-react";

import { Button } from "@/shared/ui/Button";
import { Dialog } from "@/shared/ui/Dialog";
import { FilterSelect } from "@/shared/ui/FilterSelect";
import { Icon } from "@/shared/ui/Icon";
import { buildRecipesByOutput, buildTargetOptions } from "@/features/planner/options";
import { useItemTiers } from "@/features/planner/hooks/useItemTiers";
import { useItems, useRecipes } from "@/features/library/hooks/useLibrary";
import { useCurrentPlaythrough } from "@/features/playthrough/hooks/usePlaythroughs";
import { defaultTargetIpm } from "./defaultRate";
import { RateInput } from "./RateInput";

export interface FirstProductModalProps {
  factoryName: string;
  /** Fresh from quick-create — the cancel wording acknowledges the
      factory was just made. */
  firstRun: boolean;
  onConfirm: (itemId: string, ipm: number) => void;
  onDeleteFactory: () => void;
  /** Keeps the factory and closes the dialog without picking a
   * product — the only way out for a factory whose only output is
   * power. A Coal Power Station makes power and no item at all, and
   * neither OK nor Delete used to fit that. */
  onSkip: () => void;
}

/**
 * The getting-started moment: an empty plan (first run OR every
 * product cleared) gets a centered modal instead of a top-left picker
 * the eye never finds. One product + one rate and the graph takes it
 * from there. Built on the shared `Dialog` primitive, so it shares
 * Escape, backdrop click and real modality with every other modal in
 * the app rather than hand-rolling its own.
 */
export function FirstProductModal({
  factoryName,
  firstRun,
  onConfirm,
  onDeleteFactory,
  onSkip,
}: FirstProductModalProps) {
  const items = useItems();
  const recipes = useRecipes();
  const itemTiers = useItemTiers();
  const playthrough = useCurrentPlaythrough();
  const [itemId, setItemId] = useState<string | null>(null);
  const [ipm, setIpm] = useState(60);
  const [rateInvalid, setRateInvalid] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const options = useMemo(
    () => buildTargetOptions(items.data, itemTiers.data, playthrough.data?.currentTier),
    [items.data, itemTiers.data, playthrough.data?.currentTier],
  );
  const recipesByOutput = useMemo(
    () => buildRecipesByOutput(recipes.data, playthrough.data?.currentTier),
    [recipes.data, playthrough.data?.currentTier],
  );
  const itemName = useMemo(
    () => options.find((o) => o.value === itemId)?.label ?? null,
    [options, itemId],
  );

  // Stable identity: `RateInput` reports validity from an effect.
  const handleRateInvalid = useCallback((invalid: boolean) => {
    setRateInvalid(invalid);
    if (!invalid) setError(null);
  }, []);

  const submit = () => {
    if (rateInvalid) {
      setError("Enter a rate greater than 0 — decimals like 2.5 are fine.");
      return;
    }
    if (itemId === null) {
      setError("Pick a product first.");
      return;
    }
    onConfirm(itemId, ipm);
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
          {/* The error sits directly above OK, not centered across the
              card — it explains why *this* click didn't close the
              dialog, so it reads next to the button that produced it. */}
          <div className="flex flex-col items-end gap-1">
            {error && (
              <span role="alert" className="text-xs text-danger">
                {error}
              </span>
            )}
            <Button type="button" onClick={submit} className="px-6 py-2 text-sm">
              OK
            </Button>
          </div>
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
      {/* Enter commits, the way it did when this card was a `<form>`.
          The action buttons live in `Dialog`'s footer, outside this
          subtree, so a form element here could never reach its own
          submit button — this restores the keyboard path without one.
          `defaultPrevented` is what keeps it off the product combobox:
          Headless UI consumes Enter to pick an option, so an Enter that
          selected something never reaches this. */}
      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions */}
      <div
        onKeyDown={(e) => {
          if (e.key !== "Enter" || e.defaultPrevented) return;
          e.preventDefault();
          submit();
        }}
      >
      <p className="text-center text-sm text-fg-muted">
        Pick a product and a rate — the production graph builds itself. Recipes, sources and
        exports can all change later.
      </p>

      <div className="mt-6 flex justify-center">
        <div
          className={`flex h-24 w-24 items-center justify-center rounded-full transition-colors ${
            itemId ? "bg-primary/10 ring-2 ring-primary/40" : "ring-2 ring-dashed ring-border"
          }`}
        >
          {itemId ? (
            <Icon itemId={itemId} alt={itemName ?? ""} className="h-16 w-16" />
          ) : (
            <Package className="h-10 w-10 text-fg-muted" />
          )}
        </div>
      </div>

      <div className="mt-6">
        <FilterSelect
          autoFocus
          ariaLabel="Product"
          options={options}
          value={itemId}
          placeholder="Search products…"
          onChange={(next) => {
            setItemId(next);
            // Item and rate change together — picking a part with a
            // low per-machine output must not leave the field parked
            // on the previous item's number, any more than it should
            // open on a flat 60 regardless of what got picked.
            setIpm(next ? defaultTargetIpm(next, recipesByOutput) : 60);
          }}
        />
      </div>

      <div className="mt-4 flex items-baseline justify-center gap-2">
        <RateInput
          value={ipm}
          onCommit={setIpm}
          revertOnBlur={false}
          onInvalidChange={handleRateInvalid}
          ariaLabel="Items per minute"
          className="h-12 w-32 rounded-lg border border-border bg-bg px-3 text-center text-2xl font-semibold tabular-nums text-fg outline-none focus:border-primary"
        />
        <span className="text-lg text-fg-muted">/min</span>
      </div>
      </div>
    </Dialog>
  );
}
