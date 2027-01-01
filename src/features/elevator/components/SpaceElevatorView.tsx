import { useMemo, useState } from "react";
import { AlertTriangle, Clock, ChevronDown, ChevronRight, Loader2, Rocket } from "lucide-react";
import { Card } from "@/shared/ui/Card";
import { Badge } from "@/shared/ui/Badge";
import { Icon } from "@/shared/ui/Icon";
import { openPlanDesigner } from "@/shared/nav-store";
import { useCurrentPlaythrough } from "@/features/playthrough/hooks/usePlaythroughs";
import { useElevatorOverview } from "../hooks/useElevatorOverview";
import type { ElevatorPartProgress, ElevatorPhase, ElevatorProducer } from "../types";

/**
 * A phase's delivery is what unlocks the tiers it lists, so reaching the
 * lowest of those tiers means the phase is already delivered. The final
 * phase unlocks no tier (it launches the project) and never counts as done.
 */
function phaseDone(phase: ElevatorPhase, currentTier: number): boolean {
  if (phase.unlocksTiers.length === 0) return false;
  return currentTier >= Math.min(...phase.unlocksTiers);
}

const num = new Intl.NumberFormat();
// Rates use the app's convention (see FilterSelect): up to 3 decimals, trailing
// zeros dropped. `r3` rounds to a number so colour/visibility decisions are made
// on the *displayed* value — f32 noise like 0.0004 must never render as a green
// "0/min free" or a stray "0 used here".
const r3 = (n: number) => Number(n.toFixed(3));
const rate = (n: number) => r3(n).toString();

export function SpaceElevatorView() {
  const playthrough = useCurrentPlaythrough();
  const overview = useElevatorOverview();
  const currentTier = playthrough.data?.currentTier ?? 0;

  // The "next" phase is the first one not yet delivered — everything after it
  // is greyed out as future work.
  const phases = overview.data?.phases ?? [];
  const nextPhaseIdx = phases.findIndex((p) => !phaseDone(p, currentTier));

  // `availablePerMinute` is a live production-rate surplus, not a
  // per-phase allocation — the same Smart Plating line shows the same
  // free rate under every phase that happens to need Smart Plating,
  // because it genuinely is the same supply, not two separate pools.
  // Phase cards render independently, so without this a phase further
  // down the list reads as having its own untouched capacity when
  // delivering to an earlier phase first would draw down the same
  // number shown here.
  const phaseNumbersByItem = useMemo(() => {
    const m = new Map<string, number[]>();
    for (const phase of phases) {
      for (const part of phase.parts) {
        const arr = m.get(part.itemId) ?? [];
        arr.push(phase.phase);
        m.set(part.itemId, arr);
      }
    }
    return m;
  }, [phases]);

  if (!playthrough.data) {
    return (
      <Card>
        <h1 className="text-xl font-semibold text-primary">Space Elevator</h1>
        <p className="mt-2 text-sm text-fg-muted">
          Open a playthrough from the header to see Project Assembly requirements
          against your production.
        </p>
      </Card>
    );
  }

  const nextPhase = phases[nextPhaseIdx];
  const plannedParts = nextPhase?.parts.filter((part) => freeRate(part) > 0).length ?? 0;
  const supplied = nextPhase && nextPhase.parts.length > 0 && plannedParts === nextPhase.parts.length;
  const minutes = supplied ? Math.max(...nextPhase.parts.map((part) => part.requiredQuantity / freeRate(part))) : null;
  const displayOrder = phases.map((_, index) => index).sort((a, b) => Number(b === nextPhaseIdx) - Number(a === nextPhaseIdx));

  return (
    <div className="flex h-full flex-col gap-4 overflow-y-auto">
      <section className="rounded-2xl border border-primary/25 bg-gradient-to-br from-primary/15 via-bg-raised to-bg-raised p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex items-center gap-4">
            <div className="rounded-xl bg-primary/15 p-3 text-primary"><Rocket className="h-6 w-6" /></div>
            <div>
              <h1 className="text-2xl font-bold tracking-tight text-fg">Space Elevator</h1>
              <p className="text-sm text-fg-muted">{nextPhase ? `Phase ${nextPhase.phase} · ${nextPhase.name}` : "Project Assembly"}</p>
            </div>
          </div>
          <Badge tone="neutral">Tier {currentTier}</Badge>
        </div>
        {nextPhase && (
          <div className="mt-5 flex flex-wrap items-center gap-x-5 gap-y-2 border-t border-border pt-4 text-sm">
            <Badge tone={supplied ? "success" : "warning"}>
              {supplied ? "Production ready" : `${plannedParts} of ${nextPhase.parts.length} parts available`}
            </Badge>
            {minutes !== null && (
              <span className="inline-flex items-center gap-2 text-fg-muted">
                <Clock className="h-4 w-4" /> About {duration(minutes)} from zero stock at current free rates
              </span>
            )}
          </div>
        )}
      </section>

      {overview.isError ? (
        <Card>
          <div role="alert" className="flex items-center gap-2 text-sm text-danger">
            <AlertTriangle className="h-4 w-4" />
            Couldn't load the Space Elevator overview
            {overview.error instanceof Error ? `: ${overview.error.message}` : null}
          </div>
        </Card>
      ) : overview.isPending ? (
        <Card>
          <div className="flex items-center gap-2 text-sm text-fg-muted">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading production…
          </div>
        </Card>
      ) : (
        displayOrder.map((idx) => {
          const phase = phases[idx];
          const done = phaseDone(phase, currentTier);
          const isFuture = nextPhaseIdx !== -1 && idx > nextPhaseIdx;
          const isNext = idx === nextPhaseIdx;
          return (
            <PhaseCard
              key={phase.phase}
              phase={phase}
              state={done ? "done" : isNext ? "active" : isFuture ? "future" : "active"}
              phaseNumbersByItem={phaseNumbersByItem}
            />
          );
        })
      )}
    </div>
  );
}

type PhaseState = "done" | "active" | "future";

function PhaseCard({
  phase,
  state,
  phaseNumbersByItem,
}: {
  phase: ElevatorPhase;
  state: PhaseState;
  phaseNumbersByItem: Map<string, number[]>;
}) {
  return (
    <Card className={state === "active" ? "border-primary/35" : undefined}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold text-fg">
          Phase {phase.phase} — {phase.name}
        </h2>
        <div className="flex items-center gap-2">
          {phase.unlocksTiers.length > 0 ? (
            <Badge tone="neutral">
              Unlocks Tier {phase.unlocksTiers.join(" & ")}
            </Badge>
          ) : (
            <Badge tone="neutral">Project launch</Badge>
          )}
          {state === "done" ? (
            <Badge tone="success">Delivered</Badge>
          ) : state === "active" ? (
            <Badge tone="warning">In progress</Badge>
          ) : (
            <Badge tone="neutral">Upcoming</Badge>
          )}
        </div>
      </div>
      <ul className="mt-3 flex flex-col divide-y divide-border">
        {phase.parts.map((part) => (
          <PartRow
            key={part.itemId}
            part={part}
            sharedWithPhases={(phaseNumbersByItem.get(part.itemId) ?? []).filter(
              (p) => p !== phase.phase,
            )}
          />
        ))}
      </ul>
    </Card>
  );
}

function freeRate(part: ElevatorPartProgress): number {
  return r3(part.producers.reduce((sum, producer) => sum + Math.max(0, producer.availablePerMinute), 0));
}

function duration(minutes: number): string {
  const total = Math.ceil(minutes);
  const hours = Math.floor(total / 60);
  return hours > 0 ? `${hours}h ${total % 60}m` : `${total}m`;
}

function partStatus(part: ElevatorPartProgress): { tone: "success" | "warning" | "danger"; label: string } {
  if (part.producers.length === 0) return { tone: "danger", label: "No producer" };
  // Round before branching so a sub-rounding sliver (f32 noise) doesn't read as a
  // green "0/min free" — that rounds to zero and belongs in "All committed".
  const free = freeRate(part);
  if (free <= 0) return { tone: "warning", label: "All committed" };
  return { tone: "success", label: `${rate(free)}/min free` };
}

function PartRow({
  part,
  sharedWithPhases,
}: {
  part: ElevatorPartProgress;
  /** Other phase numbers that also list this same item. */
  sharedWithPhases: number[];
}) {
  const [open, setOpen] = useState(false);
  const status = partStatus(part);
  const hasProducers = part.producers.length > 0;
  return (
    <li className="py-2">
      <button
        type="button"
        onClick={() => hasProducers && setOpen((v) => !v)}
        className="flex w-full flex-wrap items-center gap-x-3 gap-y-2 rounded-lg px-2 py-1 text-left enabled:hover:bg-border/30 focus-visible:outline-2 focus-visible:outline-primary"
        aria-expanded={hasProducers ? open : undefined}
        disabled={!hasProducers}
      >
        {hasProducers ? (
          open ? (
            <ChevronDown className="h-4 w-4 shrink-0 text-fg-muted" />
          ) : (
            <ChevronRight className="h-4 w-4 shrink-0 text-fg-muted" />
          )
        ) : (
          <span className="h-4 w-4 shrink-0" />
        )}
        <Icon itemId={part.itemId} alt={part.itemName} className="h-6 w-6" />
        <span className="min-w-36 flex-1 font-medium text-fg">{part.itemName}</span>
        <span className="shrink-0 text-sm text-fg-muted tabular-nums">
          need <span className="font-mono text-fg">{num.format(part.requiredQuantity)}</span>
        </span>
        <span className="shrink-0 whitespace-nowrap text-right text-sm text-fg-muted tabular-nums">
          making <span className="font-mono text-fg">{rate(part.totalProducedPerMinute)}</span>/min
        </span>
        <span className="shrink-0 text-right">
          <Badge tone={status.tone}>{status.label}</Badge>
        </span>
      </button>
      {sharedWithPhases.length > 0 && (
        // `availablePerMinute` is a live surplus rate, not a reservation —
        // the same producers show the same free rate under every phase
        // that needs this item, because it's the same supply counted
        // once, not a separate pool per phase (#72). Without this note,
        // two phases both reading "5/min free" looks like double the
        // real capacity.
        <p className="ml-7 mt-0.5 text-[11px] text-fg-muted">
          Same {part.itemName} supply also shows under Phase{" "}
          {sharedWithPhases.join(", ")} — the free rate above isn't reserved
          for this phase alone.
        </p>
      )}
      {open && hasProducers ? (
        <ul className="mt-2 ml-7 flex flex-col gap-1.5 border-l border-border pl-4">
          {part.producers.map((p) => (
            <ProducerRow key={p.factoryId} producer={p} />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

function ProducerRow({ producer }: { producer: ElevatorProducer }) {
  const openFactory = () => openPlanDesigner(producer.factoryId);
  // Round each value once, up front: the colour and the "show this span at all"
  // checks below must agree with what's printed, or f32 noise leaks through.
  const produced = r3(producer.producedPerMinute);
  const consumed = r3(producer.consumedInternallyPerMinute);
  const synced = r3(producer.syncedOutPerMinute);
  const free = r3(producer.availablePerMinute);
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
      <button
        type="button"
        onClick={openFactory}
        className="font-medium text-primary hover:underline"
      >
        {producer.factoryName}
      </button>
      <span className="text-fg-muted tabular-nums">
        makes <span className="font-mono text-fg">{produced}</span>/min
      </span>
      {consumed > 0 ? (
        <span className="text-fg-muted tabular-nums">· {consumed} used here</span>
      ) : null}
      {synced > 0 ? (
        <span className="text-fg-muted tabular-nums">· {synced} shipped out</span>
      ) : null}
      <span
        className={`tabular-nums ${free > 0 ? "text-success" : free < 0 ? "text-danger" : "text-fg-muted"}`}
      >
        · {free}/min free
      </span>
    </li>
  );
}
