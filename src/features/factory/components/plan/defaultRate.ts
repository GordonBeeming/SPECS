import type { Recipe } from "@/features/library/types";

/** Falls back for an item this playthrough has no recipe data for yet
 * (recipes still loading, or the item is genuinely unproducible) — the
 * field's old constant, kept only so it never renders blank. */
const NEUTRAL_DEFAULT_IPM = 60;

/**
 * One machine's output at 100% clock for the recipe a fresh target
 * would be built on: the standard recipe when the item has one, else
 * its first tier-reachable alt. `recipesByOutput` is already tier-
 * filtered by the caller (`buildRecipesByOutput`), so every candidate
 * here is one the solver could actually pick today.
 *
 * This doesn't run the solver, so it can disagree with what a
 * multi-recipe optimize eventually lands on — it only has to stop the
 * field opening on a flat 60 for every item regardless of what one
 * machine of it actually makes.
 */
export function defaultTargetIpm(
  itemId: string,
  recipesByOutput: Map<string, Recipe[]>,
): number {
  const candidates = recipesByOutput.get(itemId);
  if (!candidates || candidates.length === 0) return NEUTRAL_DEFAULT_IPM;
  const chosen = candidates.find((r) => !r.isAlt) ?? candidates[0];
  const output = chosen.outputs.find((o) => o.itemId === itemId);
  return output ? output.perMinute : NEUTRAL_DEFAULT_IPM;
}
