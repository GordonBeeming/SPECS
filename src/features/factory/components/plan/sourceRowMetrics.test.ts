import { describe, expect, it } from "vitest";
import type { ExportOfferProduct } from "@/features/planner/types";
import { deriveSourceRowMetrics } from "./sourceRowMetrics";

function product(over: Partial<ExportOfferProduct> = {}): ExportOfferProduct {
  return {
    itemId: "Desc_CopperIngot_C",
    itemName: "Copper Ingot",
    producedIpm: 60,
    exportIpm: 60,
    drawnIpm: 0,
    remainingIpm: 60,
    spareIpm: 60,
    hasTarget: true,
    ...over,
  };
}

describe("deriveSourceRowMetrics", () => {
  describe("outside capOverSupply", () => {
    it("asks for what it sends now plus everything nobody covers", () => {
      // Steel Mill's shape: supplying 29 of a 49/min need, no cap set,
      // and the offer has plenty of room — the ordinary "topping up"
      // case with nothing to distrust about the graph's own figure.
      const resolvedBySource = new Map([["f-exporter", 29]]);
      const metrics = deriveSourceRowMetrics({
        sourceId: "f-exporter",
        ipmCap: null,
        resolvedBySource,
        product: product({ remainingIpm: 0, spareIpm: 0, drawnIpm: 29 }),
        unassignedIpm: 20,
      });
      expect(metrics.capOverSupply).toBe(false);
      expect(metrics.supplying).toBe(29);
      expect(metrics.needed).toBe(49);
      expect(metrics.gapIpm).toBe(20);
      expect(metrics.shortHere).toBe(true);
      expect(metrics.bindingCap).toBe(false);
    });

    it("is not short when nothing is unassigned, even with no cap", () => {
      const metrics = deriveSourceRowMetrics({
        sourceId: "f-exporter",
        ipmCap: null,
        resolvedBySource: new Map([["f-exporter", 60]]),
        product: product({ remainingIpm: 60, spareIpm: 60 }),
        unassignedIpm: 0,
      });
      expect(metrics.capOverSupply).toBe(false);
      expect(metrics.shortHere).toBe(false);
    });

    it("offers to open the export slice when spare plus supplying covers the ask", () => {
      const metrics = deriveSourceRowMetrics({
        sourceId: "f-exporter",
        ipmCap: null,
        resolvedBySource: new Map([["f-exporter", 29]]),
        product: product({ remainingIpm: 0, spareIpm: 20, drawnIpm: 29 }),
        unassignedIpm: 20,
      });
      // spare (20) + supplying (29) = 49 >= needed (49).
      expect(metrics.canOpenViaExport).toBe(true);
    });

    it("has no target to raise on an intermediate with none", () => {
      const metrics = deriveSourceRowMetrics({
        sourceId: "f-exporter",
        ipmCap: null,
        resolvedBySource: new Map(),
        product: product({ hasTarget: false, remainingIpm: 0, spareIpm: 0 }),
        unassignedIpm: 20,
      });
      expect(metrics.hasTarget).toBe(false);
      expect(metrics.canOpenViaExport).toBe(false);
    });

    it("flags an explicit cap as binding once it refuses to take as much as is needed", () => {
      // 20/min cap, but topping up this source up to what's unassigned
      // asks for 49 — the raise alone can't move this row past its own
      // ceiling.
      const metrics = deriveSourceRowMetrics({
        sourceId: "f-exporter",
        ipmCap: 20,
        resolvedBySource: new Map([["f-exporter", 20]]),
        product: product({ remainingIpm: 20, spareIpm: 20 }),
        unassignedIpm: 29,
      });
      expect(metrics.capOverSupply).toBe(false);
      expect(metrics.needed).toBe(49);
      expect(metrics.bindingCap).toBe(true);
    });
  });

  describe("inside capOverSupply", () => {
    it("discounts the destination's own saved draw while preserving other requests", () => {
      const metrics = deriveSourceRowMetrics({
        sourceId: "f-exporter",
        ipmCap: 5,
        resolvedBySource: new Map([["f-exporter", 5]]),
        product: product({ producedIpm: 8, exportIpm: 8, drawnIpm: 8, remainingIpm: 0, spareIpm: 0 }),
        unassignedIpm: 0,
        savedRequestIpm: 5,
      });
      expect(metrics.remainingFromOffer).toBe(5);
      expect(metrics.shortHere).toBe(false);
    });

    // The solver "assigns" a raised-past-supply cap in full even
    // though the exporter can't actually deliver it — these fixtures
    // match the SourcesPanel "raised cap the exporter can't actually
    // cover" scenario: a 30/min cap, nothing genuinely left on offer.
    function underfedProduct() {
      return product({ producedIpm: 10, exportIpm: 10, drawnIpm: 10, remainingIpm: 0, spareIpm: 0 });
    }

    it("reads the cap itself as the ask, not what the graph resolved against it", () => {
      // supplying (15) deliberately differs from the cap (30) here —
      // `supplying` (15) and the cap (30) are deliberately different.
      // Equal values make `needed = supplying + unassignedIpm` and
      // `needed = cap` agree by coincidence, so a fixture that lets them
      // coincide cannot tell a correct formula from a wrong one.
      const metrics = deriveSourceRowMetrics({
        sourceId: "f-exporter",
        ipmCap: 30,
        resolvedBySource: new Map([["f-exporter", 15]]),
        product: underfedProduct(),
        unassignedIpm: 0,
      });
      expect(metrics.capOverSupply).toBe(true);
      expect(metrics.needed).toBe(30);
      expect(metrics.gapIpm).toBe(30);
      expect(metrics.shortHere).toBe(true);
    });

    it("never fires while unassignedIpm already reports the gap on its own", () => {
      // The "topping up" scenario has this right already — a second,
      // independent read here would just talk past it.
      const metrics = deriveSourceRowMetrics({
        sourceId: "f-exporter",
        ipmCap: 30,
        resolvedBySource: new Map([["f-exporter", 10]]),
        product: underfedProduct(),
        unassignedIpm: 20,
      });
      expect(metrics.capOverSupply).toBe(false);
    });

    it("never reads its own cap as binding against itself", () => {
      // needed = the cap here, by construction — bindingCap comparing
      // the cap against `needed` can never fire in this branch, unlike
      // outside it where a cap can genuinely fall short of the ask.
      const metrics = deriveSourceRowMetrics({
        sourceId: "f-exporter",
        ipmCap: 30,
        resolvedBySource: new Map([["f-exporter", 30]]),
        product: underfedProduct(),
        unassignedIpm: 0,
      });
      expect(metrics.bindingCap).toBe(false);
    });

    it("compares spare straight against the cap, not spare plus supplying", () => {
      const metrics = deriveSourceRowMetrics({
        sourceId: "f-exporter",
        ipmCap: 30,
        resolvedBySource: new Map([["f-exporter", 30]]),
        product: product({ producedIpm: 30, exportIpm: 20, drawnIpm: 0, remainingIpm: 20, spareIpm: 20 }),
        unassignedIpm: 0,
      });
      // spare (20) < needed (30) — spare + supplying (20 + 30 = 50)
      // would wrongly say yes if supplying were added back in here.
      expect(metrics.canOpenViaExport).toBe(false);
    });
  });
});
