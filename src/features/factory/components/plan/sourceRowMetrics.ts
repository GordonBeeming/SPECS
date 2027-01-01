import type { ExportOfferProduct } from "@/features/planner/types";
import { FLOW_EPS, isReportable } from "@/shared/format/rates";

/** Offers already subtract saved links, including this consumer's own request. */
export function sourceAvailability(product: ExportOfferProduct, savedRequestIpm: number) {
  const otherDrawIpm = Math.max(0, product.drawnIpm - savedRequestIpm);
  return {
    exportIpm: Math.max(0, product.exportIpm - otherDrawIpm),
    spareIpm: Math.max(0, product.producedIpm - otherDrawIpm),
  };
}

/** Everything a Current-sources row derives from its own inputs before
 * it can render — pulled out of the per-row JSX because the branches
 * below (`capOverSupply` on or off) change what several of these mean
 * at once, and that cross-branch coupling is how a sentence built from
 * the wrong pair of them reads as correct in one branch and contradicts
 * itself in the other. */
export interface SourceRowMetrics {
  /** What the last solve actually pulled from this source. */
  supplying: number;
  /** What the exporter's own offer says is left to take right now. */
  remainingFromOffer: number;
  /** A cap raised past what the exporter can actually spare — the
   * solver "assigns" the full cap to its spec even when only part of
   * it is deliverable, so this row's own numbers below read the
   * offer directly instead of trusting the graph's resolved figure. */
  capOverSupply: boolean;
  /** What this source would have to send for nothing to be left over. */
  needed: number;
  /** How much more `needed` asks for than the source can currently give. */
  gapIpm: number;
  /** Whether this row is short at all — the raise/cover affordances
   * below only make sense once this is true. */
  shortHere: boolean;
  /** Whether raising this source can succeed — false for an
   * intermediate with no plan target to raise. */
  hasTarget: boolean;
  /** Its machines already make enough; only the export slice is shut,
   * so opening it costs the exporter nothing. */
  canOpenViaExport: boolean;
  /** An explicit cap the raise would otherwise be powerless against —
   * lifting the exporter's target does nothing while this row refuses
   * to take more than the old number. */
  bindingCap: boolean;
}

/**
 * One Current-sources row's derived numbers, both branches.
 *
 * Outside `capOverSupply`, `needed` is what this source sends now
 * (`supplying`) plus everything nobody else covers (`unassignedIpm`) —
 * raising any one short source closes the whole gap, so each row
 * offers to close all of it rather than a share that only helps if
 * every other row is also raised.
 *
 * Inside `capOverSupply`, the row's own cap is already the ask:
 * `needed` is the cap itself, and `gapIpm` measures it against the
 * offer's real remaining slice rather than `supplying`, which is
 * exactly the figure a bad cap talked the solver into and so can't be
 * trusted to describe the shortfall.
 */
export function deriveSourceRowMetrics(input: {
  sourceId: string | null;
  ipmCap: number | null;
  resolvedBySource: Map<string, number>;
  product: ExportOfferProduct | null;
  unassignedIpm: number;
  savedRequestIpm?: number;
}): SourceRowMetrics {
  const { sourceId, ipmCap, resolvedBySource, product, unassignedIpm, savedRequestIpm } = input;
  const supplying = sourceId ? (resolvedBySource.get(sourceId) ?? 0) : 0;
  const availability = product && savedRequestIpm !== undefined
    ? sourceAvailability(product, savedRequestIpm)
    : null;
  const remainingFromOffer = availability?.exportIpm ?? product?.remainingIpm ?? 0;
  // Skipped once `unassignedIpm` is already reporting a gap on its
  // own: the solver has that case right (the "topping up" scenario),
  // and the maths there trusts its number over a second guess.
  const capOverSupply =
    sourceId !== null &&
    (product !== null || savedRequestIpm !== undefined) &&
    ipmCap !== null &&
    ipmCap > remainingFromOffer + FLOW_EPS &&
    !isReportable(unassignedIpm);
  const needed = capOverSupply ? ipmCap : supplying + unassignedIpm;
  const gapIpm = capOverSupply ? needed - remainingFromOffer : unassignedIpm;
  const shortHere = sourceId !== null && (capOverSupply || isReportable(unassignedIpm));
  const hasTarget = product?.hasTarget ?? true;
  // `spare` has this factory's own draw taken out of it, so it goes
  // back in before comparing against what's being asked for — except
  // in the capOverSupply branch, which compares the offer's own spare
  // straight against `needed`, same as the add-source list does for a
  // source not yet relied on. `supplying` isn't added back in there
  // for the same reason it's dropped from `gapIpm` above.
  const canOpenViaExport =
    product !== null &&
    hasTarget &&
    (availability ? availability.spareIpm >= needed - FLOW_EPS : capOverSupply
      ? product.spareIpm >= needed - FLOW_EPS
      : product.spareIpm + supplying >= needed - FLOW_EPS);
  // Never true in the capOverSupply branch: `needed` there already is
  // the cap.
  const bindingCap = ipmCap !== null && ipmCap < needed - FLOW_EPS;
  return {
    supplying,
    remainingFromOffer,
    capOverSupply,
    needed,
    gapIpm,
    shortHere,
    hasTarget,
    canOpenViaExport,
    bindingCap,
  };
}
