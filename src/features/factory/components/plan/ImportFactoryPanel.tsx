import { useMemo, useState } from "react";
import { Download, Factory, Loader2, SlidersHorizontal, X } from "lucide-react";
import type { LogisticsLink } from "@/features/logistics/types";
import type { ExportOfferProduct, RaiseExportTargetResult } from "@/features/planner/types";
import { FLOW_EPS, isReportable, rate } from "@/shared/format/rates";
import { Icon } from "@/shared/ui/Icon";
import { useExportOffers } from "../../hooks/useExportOffers";
import { useRaiseExportTarget } from "../../hooks/useRaiseExportTarget";
import { sourceAvailability } from "./sourceRowMetrics";

interface ImportFactoryPanelProps {
  factoryId: string;
  itemId: string;
  itemName: string;
  requestedIpm: number | null;
  previewPending: boolean;
  previewFailed: boolean;
  onRetryPreview: () => void;
  factories: Array<{ id: string; name: string }>;
  links: LogisticsLink[];
  onRequest: (sourceFactoryId: string) => Promise<number | null>;
  onComplete: () => void;
  onRaised: (result: RaiseExportTargetResult) => void;
  onManageSources: () => void;
  onClose: () => void;
}

export function ImportFactoryPanel({
  factoryId,
  itemId,
  itemName,
  requestedIpm,
  previewPending,
  previewFailed,
  onRetryPreview,
  factories,
  links,
  onRequest,
  onComplete,
  onRaised,
  onManageSources,
  onClose,
}: ImportFactoryPanelProps) {
  const offers = useExportOffers();
  const raise = useRaiseExportTarget(factoryId);
  const [search, setSearch] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pendingFactoryId, setPendingFactoryId] = useState<string | null>(null);
  const pending = pendingFactoryId !== null;
  const need = requestedIpm ?? 0;
  const savedRequests = useMemo(() => {
    const rates = new Map<string, number>();
    for (const link of links) {
      if (link.toFactoryId === factoryId && link.itemId === itemId) {
        rates.set(link.fromFactoryId, (rates.get(link.fromFactoryId) ?? 0) + link.itemsPerMinute);
      }
    }
    return rates;
  }, [links, factoryId, itemId]);
  const visible = factories.flatMap((factory) => {
    if (factory.id === factoryId || !factory.name.toLowerCase().includes(search.trim().toLowerCase())) {
      return [];
    }
    const offer = offers.data?.find((entry) => entry.factoryId === factory.id);
    const product = offer?.products.find((entry) => entry.itemId === itemId);
    const availability = product
      ? sourceAvailability(product, savedRequests.get(factory.id) ?? 0)
      : { spareIpm: 0, exportIpm: 0 };
    return [{ ...factory, product, ...availability }];
  }).sort((a, b) => b.spareIpm - a.spareIpm || a.name.localeCompare(b.name));

  const importFrom = async (producer: {
    id: string;
    product?: ExportOfferProduct;
  }) => {
    setError(null);
    setPendingFactoryId(producer.id);
    let requestSaved = false;
    try {
      const savedIpm = await onRequest(producer.id);
      if (savedIpm === null) {
        setError("Couldn't save the import request. Select the factory to retry.");
        return;
      }
      requestSaved = true;
      // Reservations can change while saving the request. Let the backend
      // check the current offer and widen it only from spare production.
      if (producer.product?.hasTarget) {
        const result = await raise.mutateAsync({
          exporterFactoryId: producer.id,
          itemId,
          neededIpm: savedIpm,
          spareOnly: true,
        });
        if (result.newExportIpm > result.previousExportIpm + FLOW_EPS) onRaised(result);
      }
      onComplete();
    } catch (cause) {
      const message = typeof cause === "object" && cause !== null && "message" in cause &&
        typeof cause.message === "string" ? ` ${cause.message}` : "";
      setError(requestSaved
        ? `Request saved. Couldn't reserve the export. Select the factory to retry.${message}`
        : `Couldn't save the import request.${message}`);
    } finally {
      setPendingFactoryId(null);
    }
  };

  return (
    <section
      role="dialog"
      aria-label={`Import ${itemName}`}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !pending) onClose();
      }}
      className="flex max-h-full w-[360px] flex-col overflow-hidden rounded-lg border border-border bg-bg-raised shadow-xl"
    >
      <header className="flex items-center gap-2 border-b border-border px-3 py-2">
        <Icon itemId={itemId} alt="" className="h-5 w-5 shrink-0" />
        <h2 className="min-w-0 flex-1 truncate text-sm font-semibold text-fg">Import {itemName}</h2>
        <button
          type="button"
          aria-label="Close import picker"
          disabled={pending}
          onClick={onClose}
          className="rounded p-1 text-fg-muted hover:bg-border hover:text-fg disabled:opacity-40"
        >
          <X className="h-4 w-4" />
        </button>
      </header>
      <div className="space-y-3 overflow-y-auto p-3 text-xs">
        {need > 0 && <p className="text-fg-muted">Choose a factory to supply all {rate(need)}.</p>}
        {previewPending && <p role="status" className="text-fg-muted">Calculating demand with this import…</p>}
        {previewFailed && !previewPending && (
          <div role="alert" className="flex items-center justify-between gap-2 text-danger">
            <span>Couldn't calculate demand with this import.</span>
            <button type="button" className="font-medium text-primary hover:underline" onClick={onRetryPreview}>Retry</button>
          </div>
        )}
        {requestedIpm === 0 && <p className="text-fg-muted">The plan doesn't need this item after switching to an import.</p>}
        <input
          aria-label="Search producing factories"
          placeholder="Search factories…"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          autoFocus
          className="h-8 w-full rounded-md border border-border bg-bg px-2 text-fg outline-none focus:border-primary"
        />
        {offers.isPending && <p role="status" className="text-fg-muted">Checking production…</p>}
        {offers.isError && <p role="alert" className="text-danger">Couldn't load factory production.</p>}
        {error && <p role="alert" className="text-danger">{error}</p>}
        {offers.isSuccess && visible.length === 0 && (
          <p className="text-fg-muted">
            {factories.some((factory) => factory.id !== factoryId)
              ? "No factories match your search."
              : "Create another factory to supply this item."}
          </p>
        )}
        <ul className="space-y-1.5">
          {visible.map((producer) => {
            const covered = Math.min(need, producer.spareIpm);
            const short = need - covered;
            const opening = covered > producer.exportIpm + FLOW_EPS;
            return (
              <li key={producer.id}>
                <button
                  type="button"
                  disabled={pending || previewPending || previewFailed || need <= 0 || !offers.isSuccess}
                  onClick={() => void importFrom(producer)}
                  className="flex min-h-11 w-full items-center gap-2 rounded-md border border-border bg-bg px-2 py-1.5 text-left hover:border-primary disabled:opacity-60"
                >
                  <Factory className="h-4 w-4 shrink-0 text-fg-muted" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-semibold text-fg">{producer.name}</span>
                    {need > 0 && (
                      <span className="text-fg-muted">
                        {rate(covered)} {opening ? "available to reserve" : "export available"}
                      </span>
                    )}
                    {isReportable(short) && (
                      <span className="block font-medium text-warning">Needs {rate(short)} more production</span>
                    )}
                  </span>
                  {pendingFactoryId === producer.id ? <Loader2 className="h-4 w-4 shrink-0 animate-spin" /> : <Download className="h-4 w-4 shrink-0 text-primary" />}
                </button>
              </li>
            );
          })}
        </ul>
        <button
          type="button"
          disabled={pending}
          onClick={onManageSources}
          className="flex items-center gap-1.5 font-medium text-fg-muted hover:text-fg disabled:opacity-40"
        >
          <SlidersHorizontal className="h-3.5 w-3.5" />
          Manage mixed sources
        </button>
      </div>
    </section>
  );
}
