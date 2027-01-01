import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { plannerApi } from "@/features/planner/api";
import { playthroughApi } from "@/features/playthrough/api";
import type { RaiseExportTargetResult } from "@/features/planner/types";
import { FactoryExportRequests } from "./FactoryExportRequests";
import { ImportFactoryPanel } from "./ImportFactoryPanel";

const itemId = "Desc_ModularFrameHeavy_C";
const itemName = "Heavy Modular Frame";

const raiseResult: RaiseExportTargetResult = {
  factoryId: "frames",
  factoryName: "Frame Works",
  itemId,
  itemName,
  previousTargetIpm: 2,
  newTargetIpm: 2,
  previousExportIpm: 0,
  newExportIpm: 2,
  remainingIpm: 2,
  introducedWarnings: [],
  worsenedWarnings: [],
};

function setup() {
  const onRequest = vi.fn().mockResolvedValue(5);
  const onRaised = vi.fn();
  const onComplete = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const user = userEvent.setup();
  render(
    <QueryClientProvider client={client}>
      <ImportFactoryPanel
        factoryId="adaptive"
        itemId={itemId}
        itemName={itemName}
        requestedIpm={5}
        previewPending={false}
        previewFailed={false}
        onRetryPreview={vi.fn()}
        factories={[
          { id: "adaptive", name: "Adaptive Works" },
          { id: "frames", name: "Frame Works" },
          { id: "unbuilt", name: "Future Works" },
        ]}
        links={[]}
        onRequest={onRequest}
        onRaised={onRaised}
        onComplete={onComplete}
        onManageSources={vi.fn()}
        onClose={vi.fn()}
      />
    </QueryClientProvider>,
  );
  return { user, onRequest, onRaised, onComplete };
}

beforeEach(() => {
  vi.spyOn(playthroughApi, "current").mockResolvedValue({
    id: "p",
    displayName: "Run",
    gameVersion: "1.2",
    createdAt: "2026-05-10T00:00:00Z",
    currentTier: 5,
    currentMilestoneProgress: 0,
  });
  vi.spyOn(plannerApi, "listExportOffers").mockResolvedValue([{
    factoryId: "frames",
    factoryName: "Frame Works",
    products: [{ itemId, itemName, hasTarget: true, producedIpm: 2, drawnIpm: 0, exportIpm: 0, spareIpm: 2, remainingIpm: 0 }],
  }]);
});

it("offers to open existing production without changing the planned target", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onSetExport = vi.fn();
  render(
    <QueryClientProvider client={client}>
      <FactoryExportRequests
        factoryId="frames"
        links={[{
          id: "request",
          fromFactoryId: "frames",
          toFactoryId: "adaptive",
          itemId,
          itemsPerMinute: 5,
          transportKind: "belt",
          transportPlanJson: "null",
          createdAt: "2026-05-10T00:00:00Z",
          updatedAt: "2026-05-10T00:00:00Z",
        }]}
        itemNames={new Map([[itemId, itemName]])}
        factoryNames={new Map([["adaptive", "Adaptive Works"]])}
        targets={[{ itemId, ipm: 5, exportIpm: 2 }]}
        onSetExport={onSetExport}
      />
    </QueryClientProvider>,
  );
  expect(screen.getByText("5/min requested by Adaptive Works")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: `Offer 5/min ${itemName} for export` }));
  expect(onSetExport).toHaveBeenCalledWith(itemId, 5);
});

afterEach(() => vi.restoreAllMocks());

describe("ImportFactoryPanel", () => {
  it("records the whole request when the selected factory doesn't produce the item yet", async () => {
    const raise = vi.spyOn(plannerApi, "raiseExportTarget");
    const { user, onRequest, onComplete } = setup();
    const factory = await screen.findByRole("button", { name: /future works.*needs 5\/min more/i });
    await waitFor(() => expect(factory).toBeEnabled());
    await user.click(factory);
    expect(onRequest).toHaveBeenCalledWith("unbuilt");
    expect(raise).not.toHaveBeenCalled();
    expect(onComplete).toHaveBeenCalledOnce();
  });

  it("saves the request before opening a partial export with existing production", async () => {
    const raise = vi.spyOn(plannerApi, "raiseExportTarget").mockResolvedValue(raiseResult);
    const { user, onRequest, onRaised, onComplete } = setup();
    let finishSave: (value: number) => void = () => {};
    const pendingSave = new Promise<number>((resolve) => { finishSave = resolve; });
    onRequest.mockReturnValue(pendingSave);

    const factory = await screen.findByRole("button", { name: /frame works.*2\/min available.*needs 3\/min more/i });
    await user.click(factory);
    expect(onRequest).toHaveBeenCalledWith("frames");
    expect(raise).not.toHaveBeenCalled();
    finishSave(6);

    await waitFor(() => expect(onComplete).toHaveBeenCalledOnce());
    expect(raise).toHaveBeenCalledWith("frames", itemId, 6, "adaptive", true);
    expect(onRaised).toHaveBeenCalledWith(raiseResult);
  });

  it("rechecks current export capacity even if the offer covers demand before saving", async () => {
    vi.mocked(plannerApi.listExportOffers).mockResolvedValueOnce([{
      factoryId: "frames",
      factoryName: "Frame Works",
      products: [{ itemId, itemName, hasTarget: true, producedIpm: 100, drawnIpm: 0, exportIpm: 50, spareIpm: 100, remainingIpm: 50 }],
    }]);
    const widened = {
      ...raiseResult, previousTargetIpm: 100, newTargetIpm: 100,
      previousExportIpm: 50, newExportIpm: 80, remainingIpm: 50,
    };
    const raise = vi.spyOn(plannerApi, "raiseExportTarget").mockResolvedValue(widened);
    const { user, onRequest, onRaised, onComplete } = setup();
    onRequest.mockResolvedValue(50);

    await user.click(await screen.findByRole("button", { name: /frame works.*5\/min export available/i }));

    await waitFor(() => expect(onComplete).toHaveBeenCalledOnce());
    expect(raise).toHaveBeenCalledWith("frames", itemId, 50, "adaptive", true);
    expect(onRaised).toHaveBeenCalledWith(widened);
  });

  it("keeps a saved request and displays the Tauri reason if reserving export fails", async () => {
    vi.spyOn(plannerApi, "raiseExportTarget").mockRejectedValue({ kind: "invalid", message: "The factory plan changed." });
    const { user, onRequest, onComplete } = setup();
    await user.click(await screen.findByRole("button", { name: /frame works.*needs 3\/min more/i }));
    expect(onRequest).toHaveBeenCalledOnce();
    expect(await screen.findByRole("alert")).toHaveTextContent("Request saved. Couldn't reserve the export. Select the factory to retry. The factory plan changed.");
    expect(onComplete).not.toHaveBeenCalled();
  });
});
