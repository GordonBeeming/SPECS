import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { FactoryLedgerTable } from "./FactoryLedgerTable";
import type { FactoryLedger } from "../types";

function ledgerWith(flows: FactoryLedger["flows"]): FactoryLedger {
  return { factoryId: "f1", flows, powerMw: 0 };
}

describe("<FactoryLedgerTable />", () => {
  it("renders the empty-state hint when there are no flows", () => {
    render(<FactoryLedgerTable ledger={ledgerWith([])} itemNames={new Map()} />);
    expect(screen.getByText(/No flows yet/i)).toBeInTheDocument();
  });

  it("paints surplus rows in success colour and deficits in danger colour", () => {
    const ledger = ledgerWith([
      {
        itemId: "Desc_IronOre_C",
        itemName: "Iron Ore",
        isFluid: false,
        producedPerMinute: 0,
        consumedPerMinute: 30,
        netPerMinute: -30,
      },
      {
        itemId: "Desc_IronPlate_C",
        itemName: "Iron Plate",
        isFluid: false,
        producedPerMinute: 20,
        consumedPerMinute: 0,
        netPerMinute: 20,
      },
    ]);
    render(<FactoryLedgerTable ledger={ledger} itemNames={new Map()} />);
    // Net cell texts include the formatted value with sign and unit.
    const deficit = screen.getByText("-30.0 /min");
    const surplus = screen.getByText("+20.0 /min");
    expect(deficit.className).toMatch(/text-danger/);
    expect(surplus.className).toMatch(/text-success/);
  });

  it("drops a genuinely balanced intermediate, but keeps a real surplus row", () => {
    // The reported bug: "Iron Ingot +0.0/min" listed as though it were
    // a product — it's fully consumed internally, produced and
    // consumed exactly cancel. The Iron Plate row is the positive
    // control: it must still render.
    const ledger = ledgerWith([
      {
        itemId: "Desc_IronIngot_C",
        itemName: "Iron Ingot",
        isFluid: false,
        producedPerMinute: 30,
        consumedPerMinute: 30,
        netPerMinute: 0,
      },
      {
        itemId: "Desc_IronPlate_C",
        itemName: "Iron Plate",
        isFluid: false,
        producedPerMinute: 20,
        consumedPerMinute: 0,
        netPerMinute: 20,
      },
    ]);
    render(<FactoryLedgerTable ledger={ledger} itemNames={new Map()} />);
    expect(screen.queryByText("Iron Ingot")).not.toBeInTheDocument();
    expect(screen.getByText("Iron Plate")).toBeInTheDocument();
    expect(screen.getByText("+20.0 /min")).toBeInTheDocument();
  });

  it("mutes a deficit an incoming link fully covers, keeping danger for one that isn't", () => {
    // A row can net negative from its own machines alone and still be
    // fully covered once an incoming logistics link is counted in —
    // that branch stayed reachable after the zero-net drop above
    // filtered out the fixture this assertion used to read.
    const ledger = ledgerWith([
      {
        itemId: "Desc_IronPlate_C",
        itemName: "Iron Plate",
        isFluid: false,
        producedPerMinute: 0,
        consumedPerMinute: 60,
        netPerMinute: -60,
        fromLinksPerMinute: 60,
      },
      {
        itemId: "Desc_Screw_C",
        itemName: "Screw",
        isFluid: false,
        producedPerMinute: 0,
        consumedPerMinute: 40,
        netPerMinute: -40,
      },
    ]);
    render(<FactoryLedgerTable ledger={ledger} itemNames={new Map()} />);
    expect(screen.getByText("-60.0 /min").className).toMatch(/text-fg-muted/);
    expect(screen.getByText("-40.0 /min").className).toMatch(/text-danger/);
  });

  it("says the factory balances exactly rather than 'no flows yet' when every flow nets to zero", () => {
    const ledger = ledgerWith([
      {
        itemId: "Desc_IronIngot_C",
        itemName: "Iron Ingot",
        isFluid: false,
        producedPerMinute: 30,
        consumedPerMinute: 30,
        netPerMinute: 0,
      },
    ]);
    render(<FactoryLedgerTable ledger={ledger} itemNames={new Map()} />);
    expect(screen.getByText(/balances out exactly/i)).toBeInTheDocument();
    expect(screen.queryByText(/No flows yet/i)).not.toBeInTheDocument();
  });

  it("keeps a node-fed row with no machines yet, while still dropping a balanced intermediate", () => {
    // Water wells bound before any water-using machine exists produce
    // no machine flow at all, so the row nets to zero while carrying
    // 300/min of real supply. Hiding it leaves the player no way to
    // see what the wells deliver. The Iron Ingot row is the control:
    // it nets to zero with no supply behind it, and must stay hidden.
    const ledger = ledgerWith([
      {
        itemId: "Desc_Water_C",
        itemName: "Water",
        isFluid: true,
        producedPerMinute: 0,
        consumedPerMinute: 0,
        netPerMinute: 0,
        fromNodesPerMinute: 300,
      },
      {
        itemId: "Desc_IronIngot_C",
        itemName: "Iron Ingot",
        isFluid: false,
        producedPerMinute: 30,
        consumedPerMinute: 30,
        netPerMinute: 0,
      },
    ]);
    render(<FactoryLedgerTable ledger={ledger} itemNames={new Map()} />);
    expect(screen.getByText("Water")).toBeInTheDocument();
    expect(screen.getByText(/300\.0/)).toBeInTheDocument();
    expect(screen.queryByText("Iron Ingot")).not.toBeInTheDocument();
    expect(screen.queryByText(/balances out exactly/i)).not.toBeInTheDocument();
  });

  it("keeps a link-fed row with no machines yet", () => {
    // Same shape as the node case, through the other supply route: an
    // incoming logistics link lands before anything consumes it.
    const ledger = ledgerWith([
      {
        itemId: "Desc_Coal_C",
        itemName: "Coal",
        isFluid: false,
        producedPerMinute: 0,
        consumedPerMinute: 0,
        netPerMinute: 0,
        fromLinksPerMinute: 120,
      },
    ]);
    render(<FactoryLedgerTable ledger={ledger} itemNames={new Map()} />);
    expect(screen.getByText("Coal")).toBeInTheDocument();
    expect(screen.getByText(/120\.0/)).toBeInTheDocument();
    expect(screen.queryByText(/balances out exactly/i)).not.toBeInTheDocument();
  });

  it("carries a unit on every rate cell, fluid or solid", () => {
    // Regresses #61: "PRODUCED 60.0 / CONSUMED 60.0" carried no unit at
    // all, unlike the plan graph which labels every edge. Two
    // single-direction rows (rather than one balanced one) prove both
    // columns carry units while each keeps a real, non-zero net.
    const ledger = ledgerWith([
      {
        itemId: "Desc_IronOre_C",
        itemName: "Iron Ore",
        isFluid: false,
        producedPerMinute: 60,
        consumedPerMinute: 0,
        netPerMinute: 60,
      },
      {
        itemId: "Desc_CopperOre_C",
        itemName: "Copper Ore",
        isFluid: false,
        producedPerMinute: 0,
        consumedPerMinute: 60,
        netPerMinute: -60,
      },
      {
        itemId: "Desc_Water_C",
        itemName: "Water",
        isFluid: true,
        producedPerMinute: 120,
        consumedPerMinute: 0,
        netPerMinute: 120,
      },
    ]);
    render(<FactoryLedgerTable ledger={ledger} itemNames={new Map()} />);
    expect(screen.getAllByText("60.0 /min")).toHaveLength(2);
    expect(screen.getByText("120.0 m³/min")).toBeInTheDocument();
    expect(screen.getByText("+120.0 m³/min")).toBeInTheDocument();
  });

  it("falls back to the item id when no name is known", () => {
    const ledger = ledgerWith([
      {
        itemId: "Desc_Mystery_C",
        itemName: "",
        isFluid: false,
        producedPerMinute: 1,
        consumedPerMinute: 0,
        netPerMinute: 1,
      },
    ]);
    render(<FactoryLedgerTable ledger={ledger} itemNames={new Map()} />);
    expect(screen.getByText("Desc_Mystery_C")).toBeInTheDocument();
  });
});
