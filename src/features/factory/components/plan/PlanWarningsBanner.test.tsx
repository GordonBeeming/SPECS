import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { useNavStore } from "@/shared/nav-store";
import { PlanWarningsBanner, UncollectedAltsBanner } from "./PlanWarningsBanner";

describe("<PlanWarningsBanner />", () => {
  beforeEach(() => {
    useNavStore.setState({
      pendingRoute: null,
      pendingFactoryId: null,
      pendingMapResourceFilter: null,
    });
  });

  afterEach(() => {
    useNavStore.setState({
      pendingRoute: null,
      pendingFactoryId: null,
      pendingMapResourceFilter: null,
    });
  });

  it("offers 'Claim more nodes' once per shortfall row, and none for a warning kind that isn't one", async () => {
    // Positive control (rawShort) and negative case (importShort) in
    // the same render — a missing control on the wrong kind is only
    // meaningful next to a present one on the right kind.
    const user = userEvent.setup();
    render(
      <PlanWarningsBanner
        onRaiseRate={vi.fn()}
        warnings={[
          { kind: "rawShort", itemId: "Desc_OreIron_C", itemName: "Iron Ore", demandIpm: 120, claimedIpm: 60 },
          { kind: "importShort", itemId: "Desc_Cable_C", itemName: "Cable", gapIpm: 10 },
        ]}
      />,
    );
    const buttons = screen.getAllByRole("button", { name: /claim more nodes/i });
    expect(buttons).toHaveLength(1);

    // Asserts the nav-store intent, not anything about how the map
    // stores or reads its own filter — that's the map's business, and
    // a test that knew its storage shape would re-create the coupling
    // this control exists to remove.
    await user.click(buttons[0]);
    expect(useNavStore.getState().pendingMapResourceFilter).toBe("Desc_OreIron_C");
    expect(useNavStore.getState().pendingRoute).toBe("map");
  });

  it("carries the right item per row when a plan has more than one shortfall", async () => {
    const user = userEvent.setup();
    render(
      <PlanWarningsBanner
        onRaiseRate={vi.fn()}
        warnings={[
          { kind: "rawShort", itemId: "Desc_OreIron_C", itemName: "Iron Ore", demandIpm: 120, claimedIpm: 60 },
          { kind: "rawShort", itemId: "Desc_OreCopper_C", itemName: "Copper Ore", demandIpm: 40, claimedIpm: 0 },
        ]}
      />,
    );
    const buttons = screen.getAllByRole("button", { name: /claim more nodes/i });
    expect(buttons).toHaveLength(2);

    await user.click(buttons[1]);
    expect(useNavStore.getState().pendingMapResourceFilter).toBe("Desc_OreCopper_C");
  });

  it("offers 'Raise rate to X/min' on an export promise the plan doesn't back, and nothing for a warning kind that isn't one", async () => {
    // Positive control (exportOverTarget) and negative case (rawShort)
    // in the same render, same shape as the map-jump test above.
    const user = userEvent.setup();
    const onRaiseRate = vi.fn();
    render(
      <PlanWarningsBanner
        onRaiseRate={onRaiseRate}
        warnings={[
          {
            kind: "exportOverTarget",
            itemId: "Desc_SteelBeam_C",
            itemName: "Steel Beam",
            exportIpm: 30,
            producedIpm: 10,
          },
          { kind: "rawShort", itemId: "Desc_OreIron_C", itemName: "Iron Ore", demandIpm: 120, claimedIpm: 60 },
        ]}
      />,
    );
    const buttons = screen.getAllByRole("button", { name: /raise rate to/i });
    expect(buttons).toHaveLength(1);

    await user.click(buttons[0]);
    expect(onRaiseRate).toHaveBeenCalledWith("Desc_SteelBeam_C", 30);
  });
});

describe("<UncollectedAltsBanner />", () => {
  it("renders nothing when the solve doesn't lean on any uncollected alt", () => {
    const { container } = render(<UncollectedAltsBanner names={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("names the count and the recipes, singular for one", () => {
    render(<UncollectedAltsBanner names={["Alternate: Fused Quartz Crystal"]} />);
    expect(screen.getByText("Leans on 1 uncollected alt")).toBeInTheDocument();
    expect(screen.getByText(/Alternate: Fused Quartz Crystal/)).toBeInTheDocument();
  });

  it("pluralises and lists every alt for more than one", () => {
    // #91: a Tier 6 plan looked unbuildable and was actually fine — it
    // leaned on three uncollected alts nobody had scanned yet.
    render(
      <UncollectedAltsBanner
        names={[
          "Alternate: Fused Quartz Crystal",
          "Alternate: Insulated Crystal Oscillator",
          "Alternate: Plastic AI Limiter",
        ]}
      />,
    );
    expect(screen.getByText("Leans on 3 uncollected alts")).toBeInTheDocument();
    expect(
      screen.getByText(
        /Fused Quartz Crystal.*Insulated Crystal Oscillator.*Plastic AI Limiter/,
      ),
    ).toBeInTheDocument();
  });
});
