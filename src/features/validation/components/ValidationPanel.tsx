import { CircleAlert, FlaskConical, Info, RefreshCw, ShieldCheck, TriangleAlert, X } from "lucide-react";

import { Button } from "@/shared/ui/Button";
import { openPlanDesigner, useNavStore } from "@/shared/nav-store";
import type { PlanWarning } from "@/features/planner/types";
import { nodeDisplayLabel } from "@/features/resources/display";
import { rate } from "@/shared/format/rates";

import { floorClockPct } from "../clock";
import { useValidation } from "../hooks/useValidation";
import type { Category, Finding, ValidationReport } from "../types";

interface ValidationPanelProps {
  onClose: () => void;
}

const CATEGORY_LABELS: Record<Category, string> = {
  tierGating: "Above your tier",
  lockedAlts: "Alts you haven't collected",
  flow: "Cross-factory flows",
  supplyPower: "Supply & power",
  capacity: "Belt & pipe capacity",
};

const CATEGORY_ORDER: Category[] = [
  "tierGating",
  "capacity",
  "flow",
  "supplyPower",
  "lockedAlts",
];

/**
 * Right-hand slide-over behind the header's Validate button. The sweep
 * runs as a query on mount (Strict Mode dedupes); everything it shows
 * is the server's call — the panel never re-derives a number.
 */
export function ValidationPanel({ onClose }: ValidationPanelProps) {
  const { data, isPending, isError, error, refetch, isFetching } = useValidation();

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Validate playthrough"
      className="fixed inset-0 z-40 bg-black/40"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="absolute inset-y-0 right-0 flex w-full max-w-xl flex-col border-l border-border bg-bg shadow-2xl">
        <div className="flex items-center justify-between border-b border-border px-5 py-3">
          <div className="flex items-center gap-2 text-sm font-semibold text-fg">
            <ShieldCheck className="h-4 w-4 text-primary" />
            Validate playthrough
          </div>
          <div className="flex items-center gap-1">
            <Button
              variant="ghost"
              onClick={() => void refetch()}
              aria-label="Re-run validation"
              className="px-2 py-1"
              disabled={isFetching}
            >
              <RefreshCw className={`h-3.5 w-3.5 ${isFetching ? "animate-spin" : ""}`} />
            </Button>
            <Button variant="ghost" onClick={onClose} aria-label="Close" className="px-2 py-1">
              <X className="h-4 w-4" />
            </Button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4">
          {isPending && (
            <p className="text-sm text-fg-muted">Sweeping every factory, plan, claim and link…</p>
          )}
          {isError && (
            <p role="alert" className="text-sm text-danger">
              Validation failed: {error instanceof Error ? error.message : String(error)}
            </p>
          )}
          {data && <Report report={data} onClose={onClose} />}
        </div>
      </div>
    </div>
  );
}

function Report({ report, onClose }: { report: ValidationReport; onClose: () => void }) {
  const errors = report.findings.filter((f) => f.severity === "error").length;
  const notes = report.findings.filter((f) => f.severity === "info").length;
  const warnings = report.findings.length - errors - notes;

  if (report.findings.length === 0 && report.altShoppingList.length === 0) {
    return (
      <div className="flex flex-col items-center gap-2 py-12 text-center">
        <ShieldCheck className="h-8 w-8 text-success" />
        <p className="text-sm font-medium text-fg">
          No findings — everything checks out at T{report.currentTier}.
        </p>
        <GridLine report={report} />
      </div>
    );
  }

  // Notes aren't problems, so a playthrough carrying nothing else still
  // gets its all-clear — with the notes listed underneath rather than
  // swapped for a count that reads like something went wrong.
  const allClear = errors === 0 && warnings === 0 && report.altShoppingList.length === 0;

  return (
    <div className="flex flex-col gap-5">
      {allClear && (
        <div className="flex flex-col items-center gap-2 pt-6 text-center">
          <ShieldCheck className="h-8 w-8 text-success" />
          <p className="text-sm font-medium text-fg">
            Nothing to fix at T{report.currentTier}.
          </p>
        </div>
      )}
      {/* Each count pill carries colour + icon + label, per DESIGN.md.
          The icon is what separates the notes pill from the plain
          `tier T{n}` chip beside it: without one the two were the same
          neutral pill differing only in font weight, which is not a
          distinction anyone reads. The tier chip stays bare on purpose
          — it's metadata, not a status. */}
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="inline-flex items-center gap-1 rounded-full border border-danger/40 bg-danger/10 px-2.5 py-0.5 font-medium text-danger">
          <CircleAlert className="h-3 w-3 shrink-0" aria-hidden="true" />
          {errors} error{errors === 1 ? "" : "s"}
        </span>
        <span className="inline-flex items-center gap-1 rounded-full border border-warning/40 bg-warning/10 px-2.5 py-0.5 font-medium text-warning">
          <TriangleAlert className="h-3 w-3 shrink-0" aria-hidden="true" />
          {warnings} warning{warnings === 1 ? "" : "s"}
        </span>
        {notes > 0 && (
          <span className="inline-flex items-center gap-1 rounded-full border border-primary/40 bg-primary/10 px-2.5 py-0.5 font-medium text-primary">
            <Info className="h-3 w-3 shrink-0" aria-hidden="true" />
            {notes} note{notes === 1 ? "" : "s"}
          </span>
        )}
        <span className="rounded-full border border-border px-2.5 py-0.5 text-fg-muted">
          tier T{report.currentTier}
        </span>
        <GridLine report={report} />
      </div>

      {report.altShoppingList.length > 0 && (
        <section className="rounded-lg border border-warning/30 bg-warning/5 p-4">
          <h3 className="mb-1 flex items-center gap-2 text-sm font-semibold text-fg">
            <FlaskConical className="h-4 w-4 text-warning" />
            Hard drives to collect
          </h3>
          <p className="mb-2 text-xs text-fg-muted">
            Plans assume these alts — they're reachable at your tier but not collected yet.
          </p>
          <ul className="flex flex-col gap-1.5 text-xs">
            {report.altShoppingList.map((alt) => (
              <li key={alt.recipeId} className="flex flex-wrap items-baseline gap-x-2">
                <span className="font-medium text-fg">{alt.recipeName}</span>
                <span className="text-fg-muted">
                  T{alt.unlockTier} · wanted by{" "}
                  {alt.wantedBy.map((f) => f.factoryName).join(", ")}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {CATEGORY_ORDER.map((cat) => {
        const items = report.findings.filter((f) => f.category === cat);
        if (items.length === 0) return null;
        return (
          <section key={cat}>
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-fg-muted">
              {CATEGORY_LABELS[cat]}
            </h3>
            <ul className="flex flex-col gap-1.5">
              {items.map((f, i) => (
                <FindingRow key={`${f.kind}-${i}`} finding={f} onNavigate={onClose} />
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

function GridLine({ report }: { report: ValidationReport }) {
  const g = report.grid;
  const tone = g.netMw < 0 ? "text-danger" : "text-fg-muted";
  return (
    <span className={`text-xs ${tone}`}>
      Grid: {g.generatedMw.toFixed(0)} MW gen / {g.consumedMw.toFixed(0)} MW draw (
      {g.netMw >= 0 ? "+" : ""}
      {g.netMw.toFixed(0)} MW)
    </span>
  );
}

/** Where a finding's "open" action should land. */
function findingTarget(f: Finding): (() => void) | null {
  const nav = useNavStore.getState();
  switch (f.kind) {
    case "machineRecipeAboveTier":
    case "machineBuildingAboveTier": {
      const id = f.factoryId;
      return () => openPlanDesigner(id);
    }
    case "planRecipeAboveTier":
    case "planDoesNotCompute":
    case "lockedAltInUse":
    case "planIssue": {
      const id = f.factoryId;
      return () => openPlanDesigner(id);
    }
    case "claimExtractorAboveTier":
    case "claimInvalidExtractor":
    case "claimOverPortCapacity":
      return () => nav.goTo("resources");
    case "unlockedAltAboveTier":
      return () => nav.goTo("alts");
    case "linkTransportAboveTier":
    case "linkTransportOverCapacity":
    case "linkOverdraw":
    case "linkSourceMissingProduct":
      return () => nav.goTo("logistics");
    case "powerDeficit":
    case "gridDeficit":
    case "generatorFuelShort":
    case "generatorFuelHandGathered":
      return () => nav.goTo("power");
    case "machineOverPortCapacity":
    case "segmentOverBeltCapacity":
    case "segmentOverPipeCapacity":
    case "exportProductionShort":
    case "exportSplitterTier":
    case "exportSplitNeedsReview":
    case "exportSplitLayout":
    case "fluidSegmentNoPipeAtTier": {
      const id = f.factoryId;
      return () => openPlanDesigner(id);
    }
    case "checkFailed":
      return null;
  }
}

function findingText(f: Finding): string {
  switch (f.kind) {
    case "machineRecipeAboveTier":
      return `${f.factoryName}: machines run ${f.recipeName} (unlocks T${f.unlockTier})`;
    case "machineBuildingAboveTier":
      return `${f.factoryName}: has a ${f.buildingName} (unlocks T${f.unlockTier})`;
    case "planRecipeAboveTier":
      return `${f.factoryName}: plan uses ${f.recipeName} (unlocks T${f.unlockTier})`;
    case "planDoesNotCompute":
      return `${f.factoryName}: saved plan no longer computes — ${f.reason}`;
    case "claimExtractorAboveTier":
      return `${f.resourceItemName} node claimed with ${f.extractorName} (unlocks T${f.unlockTier})`;
    case "claimInvalidExtractor":
      return `${f.resourceItemName} node claimed with ${f.extractorId} — this node takes ${f.allowedNames.join(" / ")}`;
    case "claimOverPortCapacity": {
      const unit = f.isFluid ? " m³/min" : "/min";
      const carrier = f.isFluid ? "pipe" : "belt";
      // Same helper the Resources row labels itself with — the index
      // restarts per purity, so a hand-rolled `#${index + 1}` here named
      // the node differently from the row the finding points at.
      const label = nodeDisplayLabel(
        { x: f.nodeX, y: f.nodeY, purity: f.nodePurity },
        f.nodeIndex,
      );
      return `${f.resourceItemName} node ${label}: ${f.extractorName} outputs ${f.outputIpm.toFixed(1)}${unit} — its port caps at ${f.capacityIpm.toFixed(1)}${unit} (Mk.${f.capacityMark} ${carrier}), clock to ${floorClockPct(f.maxFittingClockPct)}% to fit`;
    }
    case "unlockedAltAboveTier":
      return `${f.recipeName} is ticked unlocked but unlocks at T${f.unlockTier}`;
    case "linkTransportAboveTier":
      return `${f.fromFactoryName} → ${f.toFactoryName} (${f.itemName}) needs T${f.minUnlockTier} ${f.transportKind}`;
    case "lockedAltInUse":
      return `${f.factoryName}: ${f.recipeName} not collected yet (${
        f.inPlan && f.inMachines ? "plan + machines" : f.inPlan ? "plan" : "machines"
      })`;
    case "linkTransportOverCapacity": {
      const unit = f.transportKind === "pipe" ? " m³/min" : "/min";
      return `${f.fromFactoryName} → ${f.toFactoryName}: ${f.itemName} needs ${splitRate(f.requestedIpm, unit)}. The selected ${f.transportKind} plan carries ${splitRate(f.capacityIpm, unit)}.`;
    }
    case "linkOverdraw":
      return `${f.fromFactoryName}: links draw ${f.drawnIpm.toFixed(1)}/min of ${f.itemName}, exports cover ${f.availableIpm.toFixed(1)}`;
    case "exportProductionShort":
      return `${f.factoryName}: produce at least ${splitRate(f.missingIpm)} more ${f.itemName} to cover local use and committed exports.`;
    case "exportSplitterTier":
      return `${f.factoryName}: splitting ${f.itemName} on one belt needs Conveyor Splitters and Mergers from Tier ${f.requiredTier}. Review the layout if routing from separate machine outputs.`;
    case "exportSplitNeedsReview":
      if (f.reliesOnImports) {
        return `${f.factoryName}: ${f.itemName} belt layout needs review. Check that incoming deliveries cover the local demand before those rates can be used in a split.`;
      }
      if (f.suggestedProductionIpm != null) {
        return `${f.factoryName}: ${f.itemName} belt layout needs review. Producing ${splitRate(f.suggestedProductionIpm)} would give a one-trunk split with the planned deliveries. Keep the surplus outlet draining and check the extra machine and input capacity.`;
      }
      return `${f.factoryName}: ${f.itemName} belt layout needs review. Try separate source belts, a different splitter and merger layout, or a production rate that gives the branches simpler ratios.`;
    case "exportSplitLayout": {
      const { beltMark, feedbackLanes, feedbackIpm, outletLanes, splitterStages, trunkIpm } = f.layout;
      const stages = splitterStages.map((outputs) => `${outputs}-way`).join(", then ");
      const outlets = f.outlets.map(
        (outlet, index) => `${outletLanes[index]} to ${outlet.name} (${splitRate(outlet.ipm)})`,
      );
      const feedback = feedbackLanes > 0
        ? ` Merge ${feedbackLanes} lane${feedbackLanes === 1 ? "" : "s"} back into the trunk before the first splitter (${splitRate(feedbackIpm)}).`
        : "";
      return `${f.factoryName}: one ${f.itemName} split uses a Mk.${beltMark} trunk at ${splitRate(trunkIpm)}. Split each incoming lane ${stages}. Merge lanes for each outlet: ${outlets.join(", ")}.${feedback} The split assumes steady supply and clear outlets. Check placement in game.`;
    }
    case "linkSourceMissingProduct":
      return `${f.fromFactoryName} → ${f.toFactoryName}: link carries ${f.itemName}, which the source doesn't plan`;
    case "planIssue":
      return `${f.factoryName}: ${planWarningText(f.warning)}`;
    case "powerDeficit":
      return `${f.factoryName} draws ${(-f.netMw).toFixed(1)} MW more than it generates`;
    case "gridDeficit":
      return `Grid short: ${f.consumedMw.toFixed(0)} MW drawn vs ${f.generatedMw.toFixed(0)} MW generated`;
    case "generatorFuelShort":
      return `${f.factoryName}: generators need ${f.demandIpm.toFixed(1)}/min of ${f.itemName}, claims cover ${f.claimedIpm.toFixed(1)}`;
    // Says where the chore is, not how the fuel gets in. Liquid Biofuel
    // reaches the generator by pipe, so telling the player to hand-feed
    // it described something they cannot physically do.
    case "generatorFuelHandGathered":
      return `${f.factoryName}: generators burn ${f.demandIpm.toFixed(1)}/min of ${f.itemName} — every route to it starts with hand-gathered pickups, so no build removes the gathering`;
    // A machine has one output port per item, exactly as a miner does,
    // so this names the two moves that actually exist — the clock and
    // the machine count. "Needs N belts" is the answer to a different
    // question and there's nowhere to attach the second one.
    case "machineOverPortCapacity": {
      const unit = f.isFluid ? " m³/min" : "/min";
      const carrier = f.isFluid ? "pipe" : "belt";
      return `${f.factoryName}: each ${f.buildingName} on ${f.recipeName} pushes ${f.perMachineIpm.toFixed(1)}${unit} of ${f.itemName} through one output port, over the Mk.${f.capacityMark} ${carrier}'s ${f.capacityIpm.toFixed(1)}${unit} — clock to ${floorClockPct(f.maxFittingClockPct)}% or spread the bank over ${f.machinesNeeded} machine${f.machinesNeeded === 1 ? "" : "s"}`;
    }
    // A layout fact, not a problem to fix: the player lays the belts and
    // the segment still reads the same rate, so wording it as a demand
    // ("or an underclock") asked for something that never lands.
    // The counts arrive as plain numbers off the wire, and the sentence
    // only exists here — so the singular is spelled out here too rather
    // than leaning on the backend only raising these above one carrier.
    case "segmentOverBeltCapacity":
      return `${f.factoryName}: ${f.itemName} segment runs ${f.ipm.toFixed(1)}/min — needs ${f.beltsNeeded} belt${f.beltsNeeded === 1 ? "" : "s"} at Mk.${f.beltMark} (${f.beltCapacityIpm}/min each)`;
    case "segmentOverPipeCapacity":
      return `${f.factoryName}: ${f.itemName} segment runs ${f.ipm.toFixed(1)} m³/min — needs ${f.pipesNeeded} pipe header${f.pipesNeeded === 1 ? "" : "s"} at Mk.${f.pipeMark} (${f.pipeCapacityIpm} m³/min each)`;
    case "fluidSegmentNoPipeAtTier":
      return `${f.factoryName}: ${f.itemName} segment runs ${f.ipm.toFixed(1)} m³/min — no pipe is unlocked yet to move it`;
    case "checkFailed":
      return `${f.factoryName ? `${f.factoryName}: ` : ""}${f.area} check couldn't run — ${f.reason}`;
  }
}

function splitRate(ipm: number, unit = "/min"): string {
  return `${ipm.toLocaleString("en-AU", { maximumFractionDigits: 3 })}${unit}`;
}

function planWarningText(w: PlanWarning): string {
  switch (w.kind) {
    case "rawShort":
      return `claims cover ${w.claimedIpm.toFixed(1)}/min of ${w.itemName}, plan needs ${w.demandIpm.toFixed(1)}`;
    case "importUnsourced":
      return `${w.itemName} import (${w.ipm.toFixed(1)}/min) has no source`;
    case "importShort":
      return `${w.itemName} import short by ${w.gapIpm.toFixed(1)}/min`;
    // Word for word what the plan designer's own banner says. The two
    // surfaces report the same breach, and a player who reads one
    // sentence here and a different one there goes looking for two
    // problems.
    case "localCapExceeded":
      return `${w.itemName} — capped at ${rate(w.capIpm)} here, and this plan needs ${rate(w.neededIpm)}`;
    case "exportOverTarget":
      return `${w.itemName} — export promises ${rate(w.exportIpm)}, the plan only makes ${rate(w.producedIpm)}`;
    case "fluidSurplus":
      return `${w.ipm.toFixed(1)}/min of ${w.itemName} fluid surplus will stall`;
    case "optimizerFellBack":
      return `optimizer fell back: ${w.reason}`;
    case "aboveTier":
      return `needs T${w.requiredTier} — ${w.itemNames.join(", ")} out of reach at T${w.currentTier}`;
    case "targetUnplannable":
      return `${w.itemName} can't be planned — ${w.reason}`;
  }
}

function FindingRow({ finding, onNavigate }: { finding: Finding; onNavigate: () => void }) {
  const target = findingTarget(finding);
  const Icon =
    finding.severity === "error"
      ? CircleAlert
      : finding.severity === "warning"
        ? TriangleAlert
        : Info;
  const tone =
    finding.severity === "error"
      ? "text-danger"
      : finding.severity === "warning"
        ? "text-warning"
        : "text-fg-muted";
  const body = (
    <span className="flex items-start gap-2 text-left text-xs text-fg">
      <Icon className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${tone}`} />
      <span>{findingText(finding)}</span>
    </span>
  );
  if (!target) {
    return <li className="rounded-md border border-border bg-bg-raised px-3 py-2">{body}</li>;
  }
  return (
    <li>
      <button
        type="button"
        onClick={() => {
          target();
          onNavigate();
        }}
        className="w-full rounded-md border border-border bg-bg-raised px-3 py-2 transition-colors hover:border-primary"
      >
        {body}
      </button>
    </li>
  );
}
