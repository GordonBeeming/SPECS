import { useEffect, useRef, useState } from "react";
import { Droplets, Lock, LockOpen, Plus, Trash2 } from "lucide-react";

import { Button } from "@/shared/ui/Button";
import { Card } from "@/shared/ui/Card";
import { ClockInput } from "@/shared/ui/ClockInput";
import { FilterSelect } from "@/shared/ui/FilterSelect";
import { num } from "@/shared/format/rates";
import { factoryPickerOptions, type FactoryPickerCandidate } from "../transform";
import type { WaterExtractorGroup } from "@/features/resources/types";
// Both live in MapView.tsx, which itself renders WaterExtractorPopover
// — the cycle resolves fine since `defaultClaimFactoryId` is a hoisted
// function declaration only ever called from inside a component body,
// never read at module-evaluation time. One implementation is the
// point: the node claim card and this card rank a fresh binding's
// default on the same shortfall ledgers, and a second copy of the rule
// is a second place for the two to quietly disagree.
import { defaultClaimFactoryId } from "./MapView";

// Mirror of MapView's CLICK_THRESHOLD_PX — mousedown→up under this is
// a click, past it is a drag.
const CLICK_THRESHOLD_PX = 4;

export interface WaterExtractorPinProps {
  group: WaterExtractorGroup;
  x: number;
  y: number;
  selected: boolean;
  /** Click — opens the editor popover, the same gesture a node marker
   * uses. Locking is the editor's own labelled control now; a bare
   * click used to flip the lock silently instead of opening anything,
   * with no tooltip saying that's what it did. */
  onOpenEditor: () => void;
  onDragEnd: (pt: { x: number; y: number }) => void;
  /** Locked groups don't move — dragging starts the bind-to-factory
      gesture instead (handled by the map, same as nodes). */
  onStartBindDrag: (e: React.MouseEvent) => void;
  currentScale: () => number;
  /** `DEFAULT_SCALE / (live zoom)`, precomputed by MapView (which owns
      both constants) so the group's on-screen size holds constant
      across zoom instead of scaling with the map — same mechanism
      #96 gave node markers, extended to pins per #99. Cancels to 1 at
      the default zoom. Read from React state, unlike `currentScale()`
      (an imperative getter used only for drag math), so this actually
      drives a re-render as the map zooms. */
  pinScale: number;
}

/** Droplet marker for a group of water extractors. Click opens the
 * editor, same as a node marker; hold + drag moves it (or binds it to
 * a factory when locked). */
export function WaterExtractorPin({
  group,
  x,
  y,
  selected,
  onOpenEditor,
  onDragEnd,
  onStartBindDrag,
  currentScale,
  pinScale,
}: WaterExtractorPinProps) {
  const startRef = useRef<{ clientX: number; clientY: number; moved: boolean } | null>(null);
  const [hoverPos, setHoverPos] = useState<{ x: number; y: number } | null>(null);
  const totalCount = group.count + (group.count2 ?? 0);

  return (
    <div
      className="absolute"
      style={{
        left: `${hoverPos?.x ?? x}px`,
        top: `${hoverPos?.y ?? y}px`,
        transform: `translate(-50%, -50%) scale(${pinScale})`,
      }}
    >
    <button
      type="button"
      className={`specs-map-pin relative cursor-grab rounded-md border-2 px-1.5 py-0.5 text-[11px] font-medium text-fg shadow-sm active:cursor-grabbing ${
        selected ? "border-accent bg-accent/25" : "border-accent/70 bg-bg-raised/95 hover:bg-bg-raised"
      }`}
      title={`${totalCount}× Water Extractor · ${num(group.outputIpm)} m³/min — click to open · hold and drag to ${
        group.locked ? "bind to a factory" : "move"
      }`}
      onClick={(e) => {
        // Opening happens in the mouseup handler below — stop the
        // synthetic click from bubbling to the map container, which
        // would clear any selection (same trick as node markers).
        e.stopPropagation();
      }}
      onMouseDown={(e) => {
        e.preventDefault();
        e.stopPropagation();
        if (group.locked) {
          // Locked in place — the drag becomes "wire me to a factory";
          // a plain click (under the threshold) opens the editor
          // instead. The map owns the drag; the pin owns the click.
          const sx = e.clientX;
          const sy = e.clientY;
          const onUp = (ev: MouseEvent) => {
            window.removeEventListener("mouseup", onUp);
            if (Math.hypot(ev.clientX - sx, ev.clientY - sy) < CLICK_THRESHOLD_PX) {
              onOpenEditor();
            }
          };
          window.addEventListener("mouseup", onUp);
          onStartBindDrag(e);
          return;
        }
        startRef.current = { clientX: e.clientX, clientY: e.clientY, moved: false };
        const onMove = (ev: MouseEvent) => {
          const s = startRef.current;
          if (!s) return;
          const dx = ev.clientX - s.clientX;
          const dy = ev.clientY - s.clientY;
          if (!s.moved && Math.hypot(dx, dy) >= CLICK_THRESHOLD_PX) s.moved = true;
          if (s.moved) {
            const scale = currentScale();
            setHoverPos({ x: x + dx / scale, y: y + dy / scale });
          }
        };
        const onUp = (ev: MouseEvent) => {
          const s = startRef.current;
          window.removeEventListener("mousemove", onMove);
          window.removeEventListener("mouseup", onUp);
          startRef.current = null;
          if (!s) return;
          if (!s.moved) {
            setHoverPos(null);
            onOpenEditor();
            return;
          }
          const scale = currentScale();
          setHoverPos(null);
          onDragEnd({
            x: x + (ev.clientX - s.clientX) / scale,
            y: y + (ev.clientY - s.clientY) / scale,
          });
        };
        window.addEventListener("mousemove", onMove);
        window.addEventListener("mouseup", onUp);
      }}
    >
      <span className="inline-flex items-center gap-1">
        <Droplets className="h-3.5 w-3.5 text-accent" />
        {totalCount}×
        {group.locked && <Lock className="h-2.5 w-2.5 text-fg-muted" aria-label="Locked in place" />}
      </span>
    </button>
    </div>
  );
}

export interface WaterExtractorPopoverProps {
  group: WaterExtractorGroup;
  factories: FactoryPickerCandidate[];
  /** Factories still short of water — what a fresh (unbound) group's
   * "Feeds factory" default is ranked on before distance, via
   * `defaultClaimFactoryId`. Undefined reads as nobody short. */
  shortOfResource?: ReadonlySet<string>;
  /** True while the ledgers behind `shortOfResource` are still
   * loading. This card is reachable the instant a placement lands —
   * one map click, one query — so the default can't just answer from
   * distance and leave that answer standing once the real ledgers land. */
  shortfallsPending?: boolean;
  /**
   * One Water Extractor's output at 100% clock, from
   * `water_pump_ipm`. Passed in rather than written here so the live
   * preview and the total Rust persists come off the same rate.
   */
  pumpIpm: number;
  pending: boolean;
  onSave: (patch: {
    count: number;
    clockPct: number;
    count2: number | null;
    clock2Pct: number | null;
    factoryId: string | null;
  }) => void;
  /** Lock/unlock applies immediately — it changes what dragging does. */
  onToggleLock: () => void;
  onDelete: () => void;
  onClose: () => void;
}

/** Editor for one water extractor group: bank 1 always, an optional
 * second bank ("40 @ 100% and 2 @ 45%"), the computed total, and the
 * factory the output feeds. */
export function WaterExtractorPopover({
  group,
  factories,
  shortOfResource,
  shortfallsPending = false,
  pumpIpm,
  pending,
  onSave,
  onToggleLock,
  onDelete,
  onClose,
}: WaterExtractorPopoverProps) {
  const [count, setCount] = useState(group.count);
  const [clockPct, setClockPct] = useState(group.clockPct);
  const [bank2, setBank2] = useState<{ count: number; clockPct: number } | null>(
    group.count2 != null && group.clock2Pct != null
      ? { count: group.count2, clockPct: group.clock2Pct }
      : null,
  );
  const [factoryId, setFactoryId] = useState<string | null>(
    group.factoryId ??
      defaultClaimFactoryId(
        { x: group.worldX, y: group.worldY },
        factories,
        null,
        shortOfResource,
        shortfallsPending,
      ),
  );
  // Mirrors NodePopover's own recompute-on-landing effect in
  // MapView.tsx: this card opens the instant a placement lands, which
  // is routinely before the shortfall ledgers have resolved, so the
  // very first default is computed without them. This fills the gap
  // in, once, the moment they land — never for a saved binding or
  // anything the player has already picked here, both of which are
  // instructions rather than guesses.
  const alreadyBound = group.factoryId != null;
  const pickedByPlayer = useRef(false);
  const settled = useRef(false);
  useEffect(() => {
    if (settled.current || shortfallsPending || alreadyBound || pickedByPlayer.current) return;
    settled.current = true;
    setFactoryId(
      defaultClaimFactoryId(
        { x: group.worldX, y: group.worldY },
        factories,
        null,
        shortOfResource,
        false,
      ),
    );
  }, [shortfallsPending, alreadyBound, group, factories, shortOfResource]);

  // Previewed off the rate Rust computes the saved total from, never a
  // literal: a form that shows one number and stores another is the
  // failure this prop exists to make impossible.
  const bankIpm = (c: number, p: number) => c * pumpIpm * (p / 100);
  const totalIpm = bankIpm(count, clockPct) + (bank2 ? bankIpm(bank2.count, bank2.clockPct) : 0);

  return (
    <Card className="w-[340px] p-3">
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2 text-sm font-semibold text-fg">
          <Droplets className="h-4 w-4 text-accent" />
          Water extractors
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={onToggleLock}
            disabled={pending}
            aria-pressed={group.locked}
            aria-label={group.locked ? "Unlock (drag moves the marker)" : "Lock in place (drag binds to a factory)"}
            title={
              group.locked
                ? "Locked — dragging wires it to a factory. Click to unlock and move it."
                : "Unlocked — dragging moves it. Click to lock it in place; then drag onto a factory to bind."
            }
            className={`rounded p-1 ${
              group.locked ? "text-primary" : "text-fg-muted hover:bg-border hover:text-fg"
            }`}
          >
            {group.locked ? <Lock className="h-3.5 w-3.5" /> : <LockOpen className="h-3.5 w-3.5" />}
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="rounded p-1 text-fg-muted hover:bg-border hover:text-fg"
          >
            ×
          </button>
        </div>
      </div>

      <div className="mt-3 flex items-center gap-1.5 text-xs">
        <input
          type="number"
          min={1}
          step={1}
          value={count}
          onChange={(e) => {
            const v = Number(e.target.value);
            if (Number.isInteger(v) && v >= 1) setCount(v);
          }}
          aria-label="Extractor count"
          className="h-7 w-16 shrink-0 rounded-md border border-border bg-bg px-1.5 text-[12px] tabular-nums text-fg outline-none focus:border-primary"
        />
        <span className="shrink-0 whitespace-nowrap text-fg-muted">× @</span>
        <ClockInput value={clockPct} onChange={setClockPct} ariaLabel="Bank 1 clock percent" />
      </div>

      {bank2 ? (
        <div className="mt-2 flex items-center gap-1.5 text-xs">
          <input
            type="number"
            min={1}
            step={1}
            value={bank2.count}
            onChange={(e) => {
              const v = Number(e.target.value);
              if (Number.isInteger(v) && v >= 1) setBank2({ ...bank2, count: v });
            }}
            aria-label="Second bank count"
            className="h-7 w-16 shrink-0 rounded-md border border-border bg-bg px-1.5 text-[12px] tabular-nums text-fg outline-none focus:border-primary"
          />
          <span className="shrink-0 whitespace-nowrap text-fg-muted">× @</span>
          <ClockInput
            value={bank2.clockPct}
            onChange={(v) => setBank2({ ...bank2, clockPct: v })}
            ariaLabel="Second bank clock percent"
          />
          <button
            type="button"
            aria-label="Remove second bank"
            onClick={() => setBank2(null)}
            className="rounded p-1 text-fg-muted hover:bg-border hover:text-danger"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => setBank2({ count: 1, clockPct: 100 })}
          className="mt-2 flex items-center gap-1 rounded px-1 py-0.5 text-[11px] text-fg-muted hover:bg-border hover:text-fg"
        >
          <Plus className="h-3 w-3" />
          Add second bank (different clock)
        </button>
      )}

      <div className="mt-2 rounded-md bg-bg px-2 py-1.5 text-xs tabular-nums">
        <span className="text-fg-muted">Output</span>{" "}
        <span className="font-semibold text-fg">
          {num(totalIpm)} m³/min
        </span>
      </div>

      <label className="mt-2 block text-xs">
        <span className="text-fg-muted">Feeds factory</span>
        <FilterSelect
          compact
          ariaLabel="Feeds factory"
          placeholder="— none —"
          options={factoryPickerOptions({ x: group.worldX, y: group.worldY }, factories)}
          value={factoryId}
          onChange={(next) => {
            pickedByPlayer.current = true;
            setFactoryId(next);
          }}
        />
      </label>

      <div className="mt-3 flex items-center justify-between gap-2">
        <Button variant="ghost" onClick={onDelete} disabled={pending} className="px-2 py-1 text-xs text-danger">
          <Trash2 className="h-3 w-3" />
          Remove
        </Button>
        <Button
          disabled={pending}
          onClick={() =>
            onSave({
              count,
              clockPct,
              count2: bank2?.count ?? null,
              clock2Pct: bank2?.clockPct ?? null,
              factoryId,
            })
          }
          className="px-3 py-1 text-xs"
        >
          {pending ? "Saving…" : "Save"}
        </Button>
      </div>
    </Card>
  );
}
