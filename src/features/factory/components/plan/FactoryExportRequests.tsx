import { Upload } from "lucide-react";
import type { LogisticsLink } from "@/features/logistics/types";
import type { PlanTargetSpec } from "@/features/planner/types";
import { FLOW_EPS, isReportable, rate } from "@/shared/format/rates";
import { Icon } from "@/shared/ui/Icon";
import { useExportOffers } from "../../hooks/useExportOffers";

interface FactoryExportRequestsProps {
  factoryId: string;
  links: LogisticsLink[];
  itemNames: Map<string, string>;
  factoryNames: Map<string, string>;
  targets: PlanTargetSpec[];
  onSetExport: (itemId: string, ipm: number) => void;
}

export function FactoryExportRequests({
  factoryId,
  links,
  itemNames,
  factoryNames,
  targets,
  onSetExport,
}: FactoryExportRequestsProps) {
  const requested = new Map<string, { ipm: number; destinations: Set<string> }>();
  for (const link of links) {
    if (link.fromFactoryId !== factoryId) continue;
    const row = requested.get(link.itemId) ?? { ipm: 0, destinations: new Set<string>() };
    row.ipm += link.itemsPerMinute;
    row.destinations.add(factoryNames.get(link.toFactoryId) ?? link.toFactoryId);
    requested.set(link.itemId, row);
  }
  const offers = useExportOffers(requested.size > 0);
  if (requested.size === 0) return null;

  const products = offers.data?.find((offer) => offer.factoryId === factoryId)?.products ?? [];
  return (
    <section aria-label="Export requests" className="space-y-1 rounded-md border border-border bg-bg-raised px-2.5 py-2 text-xs">
      <h2 className="flex items-center gap-1.5 font-semibold text-fg">
        <Upload className="h-3.5 w-3.5 text-accent" /> Export requests
      </h2>
      <ul className="flex flex-wrap gap-x-4 gap-y-1.5">
        {[...requested].map(([itemId, { ipm, destinations }]) => {
          const product = products.find((entry) => entry.itemId === itemId);
          const covered = Math.min(ipm, product?.exportIpm ?? 0);
          const need = ipm - covered;
          const target = targets.find((entry) => entry.itemId === itemId);
          const canOffer = target && target.ipm + FLOW_EPS >= ipm &&
            (target.exportIpm ?? 0) < ipm - FLOW_EPS;
          const itemName = itemNames.get(itemId) ?? itemId;
          return (
            <li key={itemId} className="flex items-start gap-1.5">
              <Icon itemId={itemId} alt="" className="mt-0.5 h-4 w-4 shrink-0" />
              <div>
                <div className="font-medium text-fg">{itemName}</div>
                <div className="text-fg-muted">
                  {rate(ipm)} requested by {[...destinations].join(", ")}
                  {offers.isSuccess && <> · {rate(covered)} covered by export capacity</>}
                </div>
                {offers.isSuccess && isReportable(need) && (
                  <div className="font-medium text-warning">
                    {rate(need)} needs to be made available for export
                  </div>
                )}
                {canOffer && (
                  <button
                    type="button"
                    aria-label={`Offer ${rate(ipm)} ${itemName} for export`}
                    onClick={() => onSetExport(itemId, ipm)}
                    className="mt-1 rounded border border-primary/50 px-1.5 py-0.5 font-medium text-primary hover:bg-primary/10"
                  >
                    Offer {rate(ipm)} for export
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      {offers.isError && <p role="alert" className="text-danger">Couldn't check export coverage.</p>}
    </section>
  );
}
