import { useEffect, useMemo, useState } from "react";
import {
  CircleAlert,
  Factory as FactoryGlyph,
  Pencil,
  TrendingDown,
  TrendingUp,
  TriangleAlert,
  Zap,
} from "lucide-react";
import { Icon } from "@/shared/ui/Icon";
import { useNavStore } from "@/shared/nav-store";
import { ConfirmDeleteButton } from "@/shared/ui/ConfirmDeleteButton";
import { AddPowerGenForm } from "./AddPowerGenForm";
import { EditPowerGenModal } from "./EditPowerGenModal";
import { useAllPowerBalances, useAllPowerGens } from "../hooks/usePower";
import type { FactoryPowerBalance, PowerGen } from "../types";
import type { Factory } from "@/features/factory/types";
import { Button } from "@/shared/ui/Button";
import { Card } from "@/shared/ui/Card";
import { useFactoryList } from "@/features/factory/hooks/useFactories";
import { useGenerators, useItems } from "@/features/library/hooks/useLibrary";
import { useItemTiers } from "@/features/planner/hooks/useItemTiers";
import { obtainableTierById } from "@/features/planner/itemTiers";
import { eligibleGenerators, fuelNameOptions } from "../fuelOptions";
import { useCurrentPlaythrough } from "@/features/playthrough/hooks/usePlaythroughs";
import {
  usePowerBalance,
  usePowerGens,
  useRemovePowerGen,
  useUpdatePowerGen,
} from "../hooks/usePower";
import type { PowerFuelFlow } from "../types";

const DEFICIT_EPSILON = 0.001;

/** The fuel demand card's header used to hardcode "items / min", which
 * reads wrong the moment a fluid fuel (Fuel, Turbofuel, Water for a
 * Nuclear Plant, …) shows up — each row already tags its own unit, so
 * the header should follow suit instead of asserting one for all of
 * them. */
function fuelDemandUnitLabel(flows: PowerFuelFlow[]): string {
  const hasFluid = flows.some((f) => f.isFluid);
  const hasSolid = flows.some((f) => !f.isFluid);
  if (hasFluid && hasSolid) return "items / min or m³ / min";
  return hasFluid ? "m³ / min" : "items / min";
}

/** Rank used to sort the sidebar so a factory that needs attention is
 * never buried below idle ones: unpowered draw first, then any other
 * deficit, then everything else. Matches the severities the backend
 * validation sweep already assigns (`PowerDeficit` = warning per
 * factory, `GridDeficit` = error for the whole playthrough) so the
 * ordering agrees with what Validate would flag — including the sweep's
 * own suppression rule: a factory with no local generators, or one
 * whose own generators fall short of its own draw, is completely normal
 * on a shared grid, since it's just drawing the difference from
 * elsewhere on the grid. The sweep only surfaces either as a per-factory
 * finding once the *grid* overall is short (`gridDeficit`); this must
 * agree; otherwise every grid-supplied consumer reads as urgent even
 * when the grid comfortably covers it. */
function powerUrgencyRank(
  genCount: number,
  balance: FactoryPowerBalance | undefined,
  gridDeficit: boolean,
): number {
  if (!balance || !gridDeficit) return 2;
  if (genCount === 0 && balance.consumedMw > DEFICIT_EPSILON) return 0;
  if (balance.netMw < -DEFICIT_EPSILON) return 1;
  return 2;
}

/** One or more `power_gen` rows sharing the generator, fuel and clock
 * that make them the same physical bank split across DB rows — the
 * Generators table renders each of these as a single line. */
interface PowerGenRowGroup {
  key: string;
  rows: PowerGen[];
}

/**
 * Groups rows that are the same generator bank in every way that
 * matters for display (generator, fuel, clock). Two `Add generator`
 * calls for "8 Biomass Burners on Leaves at 100%" used to render as two
 * identical-looking rows reading "4" each — nothing on screen explained
 * why the same setup appeared twice. Insertion order is preserved so
 * the table doesn't reshuffle as rows load.
 */
function groupPowerGenRows(rows: PowerGen[]): PowerGenRowGroup[] {
  const byKey = new Map<string, PowerGen[]>();
  for (const r of rows) {
    // A separator that can't occur inside any of the three parts: ids
    // are `Build_*_C` / `Desc_*_C` and the clock is a number, so a
    // space can't collide across fields.
    const key = `${r.generatorId} ${r.fuelItemId} ${r.clockPct}`;
    const bucket = byKey.get(key);
    if (bucket) bucket.push(r);
    else byKey.set(key, [r]);
  }
  // Map iteration follows insertion order, so the table doesn't
  // reshuffle as rows load — no parallel key array needed to hold it.
  return [...byKey].map(([key, groupRows]) => ({ key, rows: groupRows }));
}

/** Notes from every row in a group, deduped and joined — a merge must
 * never silently drop a note only the second row had, even though the
 * table itself doesn't render notes today. */
function mergedNotes(rows: PowerGen[]): string | undefined {
  const distinct = [...new Set(rows.map((r) => r.notes?.trim()).filter((n): n is string => !!n))];
  return distinct.length > 0 ? distinct.join("; ") : undefined;
}

export function PowerView() {
  const playthrough = useCurrentPlaythrough();
  const factories = useFactoryList();
  const allGens = useAllPowerGens();
  const balances = useAllPowerBalances();
  const takePendingFactoryId = useNavStore((s) => s.takePendingFactoryId);
  const [selectedFactoryId, setSelectedFactoryId] = useState<string | null>(null);

  // Deep-link: if the Factories tab pushed an "open this factory in
  // Power" intent through the nav store, snap to that selection on
  // first paint.
  useEffect(() => {
    const pending = takePendingFactoryId();
    if (pending) setSelectedFactoryId(pending);
    // takePendingFactoryId is stable (zustand action) — don't depend
    // on it or this fires twice and clears legitimate selections.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Per-factory generator counts — hoisted above the early returns
  // so the hook order stays stable across renders (Rules of Hooks).
  // Sum each row's `count` (physical generators of that type), not
  // the number of rows: one row can represent many machines (e.g. 8
  // Biomass Burners split across two rows for different fuel notes),
  // and the badge is meant to answer "how many generators", not "how
  // many rows".
  const genCountByFactory = useMemo(() => {
    const m = new Map<string, number>();
    for (const g of allGens.data ?? []) {
      m.set(g.factoryId, (m.get(g.factoryId) ?? 0) + g.count);
    }
    return m;
  }, [allGens.data]);
  const balanceByFactory = useMemo(() => {
    const m = new Map<string, FactoryPowerBalance>();
    for (const b of balances.data ?? []) {
      m.set(b.factoryId, b);
    }
    return m;
  }, [balances.data]);
  const gridTotal = useMemo(() => {
    const list = balances.data ?? [];
    const generatedMw = list.reduce((sum, b) => sum + b.generatedMw, 0);
    const consumedMw = list.reduce((sum, b) => sum + b.consumedMw, 0);
    return { generatedMw, consumedMw, netMw: generatedMw - consumedMw };
  }, [balances.data]);
  // Every factory belongs on this screen now — an unpowered factory
  // is exactly what a player comes here to find, so nothing gets
  // filtered out of the list anymore. Sort by urgency instead so the
  // factories that need attention aren't buried below idle ones.
  const gridDeficit = gridTotal.netMw < -DEFICIT_EPSILON;
  const factoryListSorted = useMemo(() => {
    const all = factories.data ?? [];
    return [...all].sort((a, b) => {
      const rankA = powerUrgencyRank(genCountByFactory.get(a.id) ?? 0, balanceByFactory.get(a.id), gridDeficit);
      const rankB = powerUrgencyRank(genCountByFactory.get(b.id) ?? 0, balanceByFactory.get(b.id), gridDeficit);
      return rankA - rankB;
    });
  }, [factories.data, genCountByFactory, balanceByFactory, gridDeficit]);

  if (!playthrough.data) {
    return (
      <Card className="mx-auto max-w-2xl">
        <h1 className="text-xl font-semibold text-primary">Power</h1>
        <p className="mt-2 text-sm text-fg-muted">
          Open or create a playthrough from the header to plan power
          generation per factory.
        </p>
      </Card>
    );
  }

  const factoryList = factoryListSorted;
  const activeId = selectedFactoryId ?? factoryList[0]?.id ?? null;

  if (factoryList.length === 0) {
    return (
      <Card className="mx-auto max-w-2xl">
        <h1 className="text-xl font-semibold text-primary">Power</h1>
        <p className="mt-2 text-sm text-fg-muted">
          No factories in this playthrough yet. Create one in Factories,
          then come back here to plan its power.
        </p>
      </Card>
    );
  }

  return (
    <div className="flex h-full flex-col gap-4">
      <GridTotalBar total={gridTotal} loading={balances.isPending} />
      <div className="grid flex-1 gap-4 overflow-hidden lg:grid-cols-[20rem_1fr]">
        <Card className="flex flex-col gap-3 overflow-hidden">
          <div>
            <h1 className="flex items-center gap-2 text-lg font-semibold text-primary">
              <Zap className="h-4 w-4 text-warning" />
              Power
            </h1>
            <p className="text-xs text-fg-muted">
              {playthrough.data.displayName} · T{playthrough.data.currentTier}
            </p>
          </div>
          <ul className="flex flex-1 flex-col gap-1 overflow-auto">
            {factoryList.map((f) => (
              <PowerFactoryRow
                key={f.id}
                factory={f}
                active={activeId === f.id}
                genCount={genCountByFactory.get(f.id) ?? 0}
                balance={balanceByFactory.get(f.id)}
                gridDeficit={gridDeficit}
                onSelect={() => setSelectedFactoryId(f.id)}
              />
            ))}
          </ul>
        </Card>

        <Card className="flex flex-col overflow-hidden">
          {activeId ? (
            <PowerFactoryPanel factoryId={activeId} />
          ) : (
            <div className="m-auto max-w-md text-center text-sm text-fg-muted">
              Pick a factory on the left to add or edit its power
              generators.
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}

interface GridTotal {
  generatedMw: number;
  consumedMw: number;
  netMw: number;
}

/** Playthrough-wide total — the number Validate already computes for
 * its grid-deficit check, surfaced here too so Power stops being the
 * one screen that can't answer "do I have enough power, overall?".
 * Red (not amber) when the grid itself is short, matching Validate's
 * `GridDeficit` being an error rather than a warning. */
function GridTotalBar({ total, loading }: { total: GridTotal; loading: boolean }) {
  const deficit = total.netMw < -DEFICIT_EPSILON;
  return (
    <Card
      className={`flex flex-wrap items-center gap-x-6 gap-y-2 ${
        deficit ? "border-danger/50 bg-danger/5" : ""
      }`}
    >
      <div className="flex items-center gap-2 text-sm font-semibold text-fg">
        {deficit ? (
          <CircleAlert className="h-4 w-4 shrink-0 text-danger" />
        ) : (
          <Zap className="h-4 w-4 shrink-0 text-warning" />
        )}
        Grid
      </div>
      <div>
        <div className="text-xs text-fg-muted">Generated</div>
        <div className="text-base font-semibold tabular-nums">
          {loading ? "—" : total.generatedMw.toFixed(1)} MW
        </div>
      </div>
      <div>
        <div className="text-xs text-fg-muted">Consumed</div>
        <div className="text-base font-semibold tabular-nums">
          {loading ? "—" : total.consumedMw.toFixed(1)} MW
        </div>
      </div>
      <div>
        <div className="text-xs text-fg-muted">Net</div>
        <div
          className={`text-base font-semibold tabular-nums ${
            deficit ? "text-danger" : "text-success"
          }`}
        >
          {loading ? "—" : total.netMw.toFixed(1)} MW
        </div>
      </div>
      {deficit && !loading && (
        <p className="text-xs text-danger">
          The playthrough draws {Math.abs(total.netMw).toFixed(1)} MW more than
          it generates — add generators to the factories below.
        </p>
      )}
    </Card>
  );
}

interface PowerFactoryRowProps {
  factory: Factory;
  active: boolean;
  genCount: number;
  balance: FactoryPowerBalance | undefined;
  gridDeficit: boolean;
  onSelect: () => void;
}

function PowerFactoryRow({ factory, active, genCount, balance, gridDeficit, onSelect }: PowerFactoryRowProps) {
  const urgency = powerUrgencyRank(genCount, balance, gridDeficit);
  const unpowered = urgency === 0;
  const deficit = urgency === 1;
  return (
    <li
      className={`rounded-md transition-colors ${
        active
          ? "bg-primary/10"
          : unpowered
            ? "bg-danger/10 hover:bg-danger/15"
            : deficit
              ? "bg-warning/10 hover:bg-warning/15"
              : "hover:bg-border/40"
      }`}
    >
      <button
        type="button"
        onClick={onSelect}
        aria-current={active ? "true" : undefined}
        className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-left"
      >
        {factory.iconId ? (
          <Icon itemId={factory.iconId} alt="" className="h-5 w-5 shrink-0" />
        ) : (
          <FactoryGlyph className="h-4 w-4 shrink-0 text-fg-muted" />
        )}
        <span className="flex-1 truncate text-sm font-medium text-fg">{factory.name}</span>
        {/* An unpowered factory that's actually drawing power is what
            this screen exists to surface, so it outranks every other
            badge. A factory with generators that still can't keep up
            is the next-most urgent. Everything else keeps a quieter
            "has generators" chip — in success (not warning) colour, so
            a healthy factory doesn't share the amber deficit badge's
            colour and read as equally concerning at a glance. */}
        {unpowered ? (
          <span
            className="inline-flex items-center gap-1 rounded-full bg-danger/15 px-1.5 text-[10px] font-medium text-danger"
            title={`Draws ${balance?.consumedMw.toFixed(1)} MW with no generators`}
          >
            <CircleAlert className="h-3 w-3" />
            No power
          </span>
        ) : deficit ? (
          <span
            className="inline-flex items-center gap-1 rounded-full bg-warning/15 px-1.5 text-[10px] font-medium text-warning"
            title="Generators here can't cover the draw"
          >
            <TriangleAlert className="h-3 w-3" />
            {balance?.netMw.toFixed(1)} MW
          </span>
        ) : (
          genCount > 0 && (
            <span
              className="inline-flex items-center gap-0.5 rounded-full bg-success/15 px-1.5 text-[10px] font-medium text-success"
              title={`${genCount} generator${genCount === 1 ? "" : "s"}`}
            >
              <Zap className="h-3 w-3" />
              {genCount}
            </span>
          )
        )}
        <span className="ml-1 text-xs text-fg-muted tabular-nums">
          {factory.machineCount}m
        </span>
      </button>
    </li>
  );
}

function PowerFactoryPanel({ factoryId }: { factoryId: string }) {
  const gens = usePowerGens(factoryId);
  const balance = usePowerBalance(factoryId);
  const remove = useRemovePowerGen(factoryId);
  const update = useUpdatePowerGen(factoryId);
  const generators = useGenerators();
  const items = useItems();
  const itemTiers = useItemTiers();
  const playthrough = useCurrentPlaythrough();
  const [showAdd, setShowAdd] = useState(false);
  const [editing, setEditing] = useState<PowerGen | null>(null);
  // Per-group delete/merge failure text. Tauri 2 suppresses
  // window.alert(), so a mutation error surfaced that way is invisible
  // — render it on the row instead. Carries the whole sentence, since
  // delete and merge fail for different reasons.
  const [rowError, setRowError] = useState<{ id: string; message: string } | null>(null);

  // Merges a duplicate group into its first row: raise that row's
  // count to the group's total and fold in every note, then delete the
  // rest. An explicit click rather than an automatic merge on load —
  // two rows might be about to diverge (someone's mid-edit on one of
  // them), so collapsing them without the player asking for it would
  // be a surprise, not a fix.
  // Fully sequential, and the two failure modes say different things
  // because they leave the data in different states.
  //
  // The update has to land first: firing it alongside the deletes loses
  // generators outright if it fails while they succeed — the survivors
  // are gone and the primary never took on their count, so the bank
  // silently shrinks. Nothing is deleted until the primary carries the
  // total, so that failure is a clean no-op.
  //
  // Once it has landed, a failed delete is the opposite problem: the
  // primary already counts the rows that are still sitting there, so the
  // group is double-counted until someone clears the leftovers. Saying
  // "Merge failed" there would be a lie — the merge half succeeded. The
  // deletes run one at a time so the message can name exactly how many
  // are left rather than guessing at a `Promise.all` rejection.
  const mergeDuplicateGroup = async (rows: PowerGen[]) => {
    const [primary, ...rest] = rows;
    const groupId = rows.map((r) => r.id).join(",");
    const totalCount = rows.reduce((sum, r) => sum + r.count, 0);
    const reason = (err: unknown) => (err instanceof Error ? err.message : String(err));
    setRowError(null);

    try {
      await update.mutateAsync({
        id: primary.id,
        count: totalCount,
        clockPct: primary.clockPct,
        fuelItemId: primary.fuelItemId,
        notes: mergedNotes(rows),
      });
    } catch (err: unknown) {
      console.error("merge power_gen group failed on the count update", err);
      setRowError({ id: groupId, message: `Merge failed: ${reason(err)}` });
      return;
    }

    for (const [index, row] of rest.entries()) {
      try {
        await remove.mutateAsync(row.id);
      } catch (err: unknown) {
        console.error("merge power_gen group failed while removing a merged row", err);
        const leftover = rest.length - index;
        setRowError({
          id: groupId,
          message:
            `Counts merged, but ${leftover} duplicate ${leftover === 1 ? "row" : "rows"} ` +
            `couldn't be removed (${reason(err)}) — those generators are counted twice ` +
            `until you delete them.`,
        });
        return;
      }
    }
  };

  const generatorsById = useMemo(
    () => new Map(generators.data?.map((g) => [g.id, g]) ?? []),
    [generators.data],
  );
  const itemsById = useMemo(
    () => new Map(items.data?.map((i) => [i.id, i]) ?? []),
    [items.data],
  );

  const tierCap = playthrough.data?.currentTier ?? 9;
  const unlockedGenerators = eligibleGenerators(generators.data, tierCap);
  // A generator can list fuels from across the whole game (e.g. the Fuel
  // Generator takes Fuel through Ionized Fuel), so its own unlockTier
  // isn't a stand-in for its fuels' tiers — each fuel item needs its own
  // gate. `useItemTiers` walks the whole input chain: a fuel's own
  // recipe stamp isn't enough, because Ionized Fuel is stamped T5 but
  // consumes Rocket Fuel, whose standard recipe doesn't ground out
  // until T7.
  //
  // Obtainable tiers, not the product picker's automated ones. Wood,
  // Leaves and Mycelia have no automated route at any tier — hand
  // feeding a burner is how the game intends them to be burnt — and
  // reading `tier` here left the one Tier 0 generator with nothing to
  // put in it.
  const fuelTierById = useMemo(() => obtainableTierById(itemTiers.data), [itemTiers.data]);

  return (
    <>
      <Card className="flex items-center justify-between">
        <div className="flex items-center gap-4">
          <Zap className="h-5 w-5 text-warning" />
          <div>
            <div className="text-xs text-fg-muted">Generated</div>
            <div className="text-lg font-semibold tabular-nums">
              {balance.data ? balance.data.generatedMw.toFixed(1) : "—"} MW
            </div>
          </div>
          <div>
            <div className="text-xs text-fg-muted">Consumed</div>
            <div className="text-lg font-semibold tabular-nums">
              {balance.data ? balance.data.consumedMw.toFixed(1) : "—"} MW
            </div>
          </div>
          <div>
            <div className="text-xs text-fg-muted">Net</div>
            {/* Same rule as the in-factory panel's copy of this readout:
                red and green alone don't carry the sign, and the sign is
                the whole reading. */}
            <div
              className={`flex items-center gap-1 text-lg font-semibold tabular-nums ${
                balance.data && balance.data.netMw < 0 ? "text-danger" : "text-success"
              }`}
            >
              {balance.data &&
                (balance.data.netMw < 0 ? (
                  <TrendingDown className="h-4 w-4 shrink-0" aria-hidden="true" />
                ) : (
                  <TrendingUp className="h-4 w-4 shrink-0" aria-hidden="true" />
                ))}
              <span>
                {balance.data ? balance.data.netMw.toFixed(1) : "—"} MW
                <span className="sr-only">
                  {balance.data ? (balance.data.netMw < 0 ? " short" : " spare") : ""}
                </span>
              </span>
            </div>
          </div>
        </div>
        <Button onClick={() => setShowAdd((v) => !v)} variant={showAdd ? "ghost" : "primary"}>
          {showAdd ? "Cancel" : "Add generator"}
        </Button>
      </Card>

      {showAdd && (
        <Card>
          <AddPowerGenForm
            factoryId={factoryId}
            unlockedGenerators={unlockedGenerators}
            itemsById={itemsById}
            fuelTierById={fuelTierById}
            tierCap={tierCap}
            optionsLoading={
              generators.isPending ||
              items.isPending ||
              itemTiers.isPending ||
              playthrough.isPending
            }
            onSubmitted={() => setShowAdd(false)}
          />
        </Card>
      )}

      <Card>
        <h2 className="text-sm font-semibold text-fg-muted uppercase tracking-wide">Generators</h2>
        {gens.isPending && <div className="mt-2 text-sm text-fg-muted">Loading…</div>}
        {gens.data && gens.data.length === 0 && (
          <div className="mt-2 rounded-md border border-dashed border-border p-4 text-sm text-fg-muted">
            No generators yet. Click <strong>Add generator</strong> to plan
            your power supply.
          </div>
        )}
        {gens.data && gens.data.length > 0 && (
          <div className="mt-2 overflow-hidden rounded-md border border-border">
            <table className="w-full text-sm">
              <thead className="bg-border/50 text-xs uppercase tracking-wide text-fg-muted">
                <tr>
                  <th className="px-3 py-2 text-left font-medium">Generator</th>
                  <th className="px-3 py-2 text-left font-medium">Fuel</th>
                  <th className="px-3 py-2 text-right font-medium">Count</th>
                  <th className="px-3 py-2 text-right font-medium">Clock</th>
                  <th className="px-3 py-2 text-right font-medium" />
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {groupPowerGenRows(gens.data).map((group) => {
                  const first = group.rows[0];
                  const isDuplicateGroup = group.rows.length > 1;
                  const groupId = group.rows.map((r) => r.id).join(",");
                  const totalCount = group.rows.reduce((sum, r) => sum + r.count, 0);
                  const gen = generatorsById.get(first.generatorId);
                  const fuelName = itemsById.get(first.fuelItemId)?.name ?? first.fuelItemId;
                  return (
                    <tr key={group.key} className="hover:bg-border/30">
                      <td className="px-3 py-2">{gen?.name ?? first.generatorId}</td>
                      <td className="px-3 py-2 text-fg-muted">{fuelName}</td>
                      <td className="px-3 py-2 text-right tabular-nums">
                        {totalCount}
                        {isDuplicateGroup && (
                          <span
                            className="ml-1 text-[10px] text-fg-muted"
                            title={`${group.rows.length} identical rows — same generator, fuel and clock`}
                          >
                            ({group.rows.length}×)
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums">
                        {first.clockPct.toFixed(1)}%
                      </td>
                      <td className="px-3 py-2 text-right">
                        <div className="inline-flex items-center gap-1">
                          {isDuplicateGroup ? (
                            <button
                              type="button"
                              onClick={() => mergeDuplicateGroup(group.rows)}
                              title="Combine these identical rows into one"
                              className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs font-medium text-fg hover:bg-border"
                            >
                              Merge
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setEditing(first)}
                              aria-label="Edit generator"
                              className="rounded-md p-1.5 text-fg-muted hover:bg-border hover:text-fg"
                            >
                              <Pencil className="h-3.5 w-3.5" />
                            </button>
                          )}
                          <ConfirmDeleteButton
                            label="Remove generator"
                            disabled={remove.isPending}
                            onConfirm={() => {
                              setRowError(null);
                              for (const r of group.rows) {
                                remove.mutate(r.id, {
                                  onError: (err) => {
                                    console.error("remove power_gen failed", err);
                                    setRowError({
                                      id: groupId,
                                      message: `Delete failed: ${
                                        err instanceof Error ? err.message : String(err)
                                      }`,
                                    });
                                  },
                                });
                              }
                            }}
                          />
                        </div>
                        {rowError?.id === groupId && (
                          <div
                            role="alert"
                            className="mt-1 text-right text-[11px] text-danger"
                          >
                            {rowError.message}
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {editing && (() => {
        const gen = generatorsById.get(editing.generatorId);
        // `keepFuelItemId` is what stops an edit silently reassigning a
        // choice the player already made, if their tier cap somehow
        // sits below the fuel already on this row.
        const fuelOptions = fuelNameOptions(gen, {
          itemsById,
          fuelTierById,
          tierCap,
          keepFuelItemId: editing.fuelItemId,
        });
        return (
          <EditPowerGenModal
            factoryId={factoryId}
            gen={editing}
            generatorName={gen?.name ?? editing.generatorId}
            fuelOptions={fuelOptions}
            onClose={() => setEditing(null)}
          />
        );
      })()}

      {balance.data && balance.data.fuelFlows.length > 0 && (
        <Card>
          <h2 className="text-sm font-semibold text-fg-muted uppercase tracking-wide">
            Fuel demand ({fuelDemandUnitLabel(balance.data.fuelFlows)})
          </h2>
          <ul className="mt-2 grid gap-1 sm:grid-cols-2">
            {balance.data.fuelFlows.map((f) => (
              <li
                key={f.itemId}
                className="flex items-center justify-between rounded-md border border-border bg-bg px-3 py-2 text-sm"
              >
                <span className="text-fg">{f.itemName}</span>
                <span className="tabular-nums text-fg-muted">
                  {f.perMinute.toFixed(2)} {f.isFluid ? "m³/min" : "/min"}
                </span>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {/* Nuclear waste now has somewhere to go: a generator's byproducts
          (Uranium Waste from a Uranium Fuel Rod, Plutonium Waste from a
          Plutonium Fuel Rod) show alongside what it consumes, the same
          shape as fuel demand — so the waste path is something this
          screen states rather than something a human has to track
          beside it. Empty for every non-nuclear generator. */}
      {balance.data && balance.data.byproductFlows && balance.data.byproductFlows.length > 0 && (
        <Card>
          <h2 className="text-sm font-semibold text-fg-muted uppercase tracking-wide">
            Byproducts ({fuelDemandUnitLabel(balance.data.byproductFlows)})
          </h2>
          <ul className="mt-2 grid gap-1 sm:grid-cols-2">
            {balance.data.byproductFlows.map((f) => (
              <li
                key={f.itemId}
                className="flex items-center justify-between rounded-md border border-border bg-bg px-3 py-2 text-sm"
              >
                <span className="text-fg">{f.itemName}</span>
                <span className="tabular-nums text-fg-muted">
                  {f.perMinute.toFixed(2)} {f.isFluid ? "m³/min" : "/min"}
                </span>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </>
  );
}
