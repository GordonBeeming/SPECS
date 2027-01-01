import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { playthroughApi } from "@/features/playthrough/api";
import { elevatorApi } from "../api";
import { SpaceElevatorView } from "./SpaceElevatorView";

afterEach(() => vi.restoreAllMocks());

function renderLaunch(availablePerMinute: number) {
  vi.spyOn(playthroughApi, "current").mockResolvedValue({
    id: "run", displayName: "Launch", gameVersion: "1.2",
    createdAt: "2026-12-31T00:00:00Z", currentTier: 9, currentMilestoneProgress: 0,
  });
  vi.spyOn(elevatorApi, "overview").mockResolvedValue({ phases: [{
    phase: 5, name: "Assembly", unlocksTiers: [],
    parts: [200, 1000].map((requiredQuantity, index) => ({
      itemId: String(index), itemName: `Part ${index}`, requiredQuantity, totalProducedPerMinute: 1,
      producers: [{
        factoryId: "works", factoryName: "Works", producedPerMinute: 1,
        consumedInternallyPerMinute: 0, syncedOutPerMinute: 0.5,
        availablePerMinute: index === 0 ? 0.5 : availablePerMinute,
      }],
    })),
  }] });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SpaceElevatorView />
    </QueryClientProvider>,
  );
}

describe("Project Assembly readiness", () => {
  it("uses the slowest required part to estimate time from zero stock", async () => {
    renderLaunch(0.5);
    expect(await screen.findByText("Production ready")).toBeInTheDocument();
    expect(screen.getByText("About 33h 20m from zero stock at current free rates")).toBeInTheDocument();
  });

  it("shows which share of the phase can be supplied without promising a completion time", async () => {
    renderLaunch(0);
    expect(await screen.findByText("1 of 2 parts available")).toBeInTheDocument();
    expect(screen.queryByText(/from zero stock/)).not.toBeInTheDocument();
  });

  it("estimates completion from the unrounded free rate", async () => {
    renderLaunch(0.0006);
    expect(await screen.findByText("About 27777h 47m from zero stock at current free rates")).toBeInTheDocument();
  });
});
