import { Compass, FlaskConical, TrendingUp, TriangleAlert } from "lucide-react";

import type { PlanWarning, PlannerError } from "@/features/planner/types";
import { focusMapOnResource } from "@/shared/nav-store";
import { rate } from "@/shared/format/rates";

export function warningLine(w: PlanWarning): string {
  switch (w.kind) {
    case "rawShort":
      return `${w.itemName} — needs ${rate(w.demandIpm)}, claimed nodes supply ${rate(w.claimedIpm)}`;
    case "importUnsourced":
      return `${w.itemName} — ${rate(w.ipm)} unsourced (a future factory will supply this)`;
    case "importShort":
      return `${w.itemName} — sources are ${rate(w.gapIpm)} short of demand (raise a cap or add a source)`;
    // Word for word what the Validate panel's own sentence says — see
    // that file's comment on why they're kept identical.
    case "localCapExceeded":
      return `${w.itemName} — capped at ${rate(w.capIpm)} here, and this plan needs ${rate(w.neededIpm)}`;
    case "exportOverTarget":
      return `${w.itemName} — export promises ${rate(w.exportIpm)}, the plan only makes ${rate(w.producedIpm)} (raise the rate to match)`;
    case "fluidSurplus":
      return `${w.itemName} — ${rate(w.ipm)} of liquid has no consumer and will stall the line (use it in a recipe or export it)`;
    case "optimizerFellBack":
      return `Showing the standard-recipe chain — the optimizer couldn't finish (${w.reason})`;
    case "aboveTier": {
      // Naming every step is the point — "something is above tier" sends
      // you hunting the graph for which node it was.
      const shown = w.itemNames.slice(0, 4).join(", ");
      const rest = w.itemNames.length - 4;
      const steps = rest > 0 ? `${shown} and ${rest} more` : shown;
      return `Needs Tier ${w.requiredTier} — you're on Tier ${w.currentTier}. Out of reach: ${steps} (plan it now, build it once you get there)`;
    }
    case "targetUnplannable":
      return `${w.itemName} can't be planned — ${w.reason} (remove it or pick a different product)`;
  }
}

export function errorLine(e: PlannerError): string {
  switch (e.kind) {
    case "unknownTarget":
      return `Unknown item: ${e.itemId}`;
    case "noRecipeForTarget":
      return `No recipe produces ${e.itemId} — raw resources come from claimed nodes, not plans`;
    case "cycleDetected":
      return `Recipe cycle involving ${e.itemId} — please report this`;
  }
}

export interface PlanWarningsBannerProps {
  warnings: PlanWarning[];
  /** Set a target's rate directly — the fix for `exportOverTarget`.
   * The declared export slice is a wish until the rate backing it
   * actually makes that much; the existing exporter-raise command
   * can't express "set to exactly N", so this is the plan's own draft
   * edit, the same one the rate field above the graph makes. */
  onRaiseRate: (itemId: string, ipm: number) => void;
}

/** Amber, never red: these are gaps to close, not blockers. The plan
 * renders and saves regardless. */
export function PlanWarningsBanner({ warnings, onRaiseRate }: PlanWarningsBannerProps) {
  if (warnings.length === 0) return null;
  const headline = warnings.every(
    (w) => w.kind === "rawShort" || w.kind === "importUnsourced" || w.kind === "importShort",
  )
    ? "Heads up — this plan isn't fully supplied yet"
    : "Heads up — this plan needs a look";
  return (
    <div className="rounded-md border border-warning/50 bg-warning/10 px-3 py-2 text-xs text-fg">
      <div className="flex items-center gap-1.5 font-semibold text-warning">
        <TriangleAlert className="h-3.5 w-3.5" />
        {headline}
      </div>
      {/* Text-only mirror of the visible list below, and the only
          thing carrying `role="status"`. A warning row's action button
          is a sibling of this region rather than a descendant of it,
          so a warning changing anywhere re-announces the text without
          re-announcing every button's label along with it. */}
      <span role="status" className="sr-only">
        {headline}. {warnings.map((w) => warningLine(w)).join(". ")}
      </span>
      <ul className="mt-1 flex flex-col gap-0.5 pl-5 text-fg-muted">
        {warnings.map((w, i) => (
          <li
            key={`${w.kind}-${"itemId" in w ? w.itemId : "general"}-${i}`}
            className="list-disc"
          >
            {warningLine(w)}
            {w.kind === "rawShort" && (
              <>
                {" "}
                <button
                  type="button"
                  onClick={() => focusMapOnResource(w.itemId)}
                  className="inline-flex items-center gap-1 font-medium text-warning underline decoration-dotted underline-offset-2 hover:text-fg"
                >
                  <Compass className="h-3 w-3" />
                  Claim more nodes
                </button>
              </>
            )}
            {w.kind === "exportOverTarget" && (
              <>
                {" "}
                <button
                  type="button"
                  onClick={() => onRaiseRate(w.itemId, w.exportIpm)}
                  className="inline-flex items-center gap-1 font-medium text-warning underline decoration-dotted underline-offset-2 hover:text-fg"
                >
                  <TrendingUp className="h-3 w-3" />
                  Raise rate to {rate(w.exportIpm)}
                </button>
              </>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * Alt recipes this solve leans on that the playthrough hasn't scanned
 * yet. Deliberately not a `PlanWarning`: the chain is sound and
 * buildable in principle — "unlocked at its tier" and "collected" are
 * different questions, and this only answers the second. A hard drive
 * closes it, not a plan edit, which is why it reads calmer than the
 * amber warning block above rather than sharing it.
 */
export function UncollectedAltsBanner({ names }: { names: string[] }) {
  if (names.length === 0) return null;
  return (
    <div
      role="status"
      className="rounded-md border border-accent/40 bg-accent/10 px-3 py-2 text-xs text-fg"
    >
      <div className="flex items-center gap-1.5 font-semibold text-accent">
        <FlaskConical className="h-3.5 w-3.5" />
        Leans on {names.length} uncollected {names.length === 1 ? "alt" : "alts"}
      </div>
      <p className="mt-1 text-fg-muted">
        {names.join(", ")} — unlocked at their tier, not scanned into your Alts list yet.
      </p>
    </div>
  );
}
