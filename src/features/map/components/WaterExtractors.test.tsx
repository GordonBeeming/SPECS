import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { WaterExtractorPin, WaterExtractorPopover } from "./WaterExtractors";
import type { WaterExtractorGroup } from "@/features/resources/types";
import type { FactoryPickerCandidate } from "../transform";

const group: WaterExtractorGroup = {
  id: "wg-1",
  worldX: 0,
  worldY: 0,
  count: 4,
  clockPct: 100,
  count2: null,
  clock2Pct: null,
  factoryId: null,
  notes: null,
  locked: false,
  outputIpm: 480,
  createdAt: "2026-07-01T00:00:00Z",
  updatedAt: "2026-07-01T00:00:00Z",
};

function renderPopover(overrides: Partial<Parameters<typeof WaterExtractorPopover>[0]> = {}) {
  return render(
    <WaterExtractorPopover
      group={group}
      factories={[]}
      pumpIpm={120}
      pending={false}
      onSave={vi.fn()}
      onToggleLock={vi.fn()}
      onDelete={vi.fn()}
      onClose={vi.fn()}
      {...overrides}
    />,
  );
}

describe("<WaterExtractorPin /> — click opens the card, matching a node marker", () => {
  function renderPin(overrides: Partial<Parameters<typeof WaterExtractorPin>[0]> = {}) {
    return render(
      <WaterExtractorPin
        group={group}
        x={100}
        y={100}
        selected={false}
        onOpenEditor={vi.fn()}
        onDragEnd={vi.fn()}
        onStartBindDrag={vi.fn()}
        currentScale={() => 1}
        pinScale={1}
        {...overrides}
      />,
    );
  }

  it("opens the editor on a plain click of an unlocked pin, instead of locking it", () => {
    const onOpenEditor = vi.fn();
    renderPin({ group: { ...group, locked: false }, onOpenEditor });
    const pin = screen.getByRole("button");

    fireEvent.mouseDown(pin, { clientX: 10, clientY: 10 });
    fireEvent.mouseUp(window, { clientX: 10, clientY: 10 });

    expect(onOpenEditor).toHaveBeenCalledTimes(1);
  });

  it("opens the editor on a plain click of a locked pin too, instead of unlocking it", () => {
    // A locked pin's mousedown also arms the map's bind-to-factory drag
    // (onStartBindDrag) — the positive control here is that a real drag
    // still reaches that gesture and doesn't also open the card.
    const onOpenEditor = vi.fn();
    const onStartBindDrag = vi.fn();
    renderPin({ group: { ...group, locked: true }, onOpenEditor, onStartBindDrag });
    const pin = screen.getByRole("button");

    fireEvent.mouseDown(pin, { clientX: 10, clientY: 10 });
    fireEvent.mouseUp(window, { clientX: 10, clientY: 10 });

    expect(onStartBindDrag).toHaveBeenCalledTimes(1);
    expect(onOpenEditor).toHaveBeenCalledTimes(1);
  });

  it("does not open the editor when the mouseup lands past the click threshold", () => {
    const onOpenEditor = vi.fn();
    renderPin({ group: { ...group, locked: true }, onOpenEditor });
    const pin = screen.getByRole("button");

    fireEvent.mouseDown(pin, { clientX: 10, clientY: 10 });
    fireEvent.mouseUp(window, { clientX: 40, clientY: 10 }); // 30px, past CLICK_THRESHOLD_PX

    expect(onOpenEditor).not.toHaveBeenCalled();
  });
});

describe("<WaterExtractorPopover /> — factory binding", () => {
  it("is a combobox, not a native select — every option is reachable through it", async () => {
    const user = userEvent.setup();
    renderPopover({
      factories: [
        { id: "F1", name: "Aluminum Refinery", worldX: 0, worldY: 0 },
        { id: "F2", name: "Nuclear Plant", worldX: 0, worldY: 0 },
      ],
    });
    const combobox = screen.getByRole("combobox", { name: /feeds factory/i });
    expect(combobox.tagName).toBe("INPUT");
    await user.click(combobox);
    expect(await screen.findByRole("option", { name: /Aluminum Refinery/ })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /Nuclear Plant/ })).toBeInTheDocument();
  });

  it("orders the factory picker nearest-first and states the distance", async () => {
    const user = userEvent.setup();
    renderPopover({
      factories: [
        // 3-4-5 triangle scaled into world cm, from the group's own
        // (0, 0) drop point — 500m and 5m respectively.
        { id: "far", name: "Nuclear Plant", worldX: 30000, worldY: 40000 },
        { id: "near", name: "Aluminum Refinery", worldX: 300, worldY: 400 },
      ],
    });
    await user.click(screen.getByRole("combobox", { name: /feeds factory/i }));
    const options = await screen.findAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual([
      expect.stringContaining("Aluminum Refinery"),
      expect.stringContaining("Nuclear Plant"),
    ]);
    expect(options[0].textContent).toContain("5 m");
  });

  it("selecting an option saves that factory id — the whole gesture a native select couldn't be driven through", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    renderPopover({
      factories: [{ id: "F1", name: "Aluminum Refinery", worldX: 300, worldY: 400 }],
      onSave,
    });
    await user.click(screen.getByRole("combobox", { name: /feeds factory/i }));
    await user.click(await screen.findByRole("option", { name: /Aluminum Refinery/ }));
    await user.click(screen.getByRole("button", { name: /save/i }));
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({ factoryId: "F1" }),
    );
  });
});

describe("<WaterExtractorPopover /> — 'Feeds factory' default", () => {
  // Same 3-4-5 triangle as the ordering test above, from the group's
  // own (0, 0) drop point — 5 m and 500 m respectively. "near" would
  // win a plain nearest-first default, which is exactly what proves
  // the assertions below are reading the shortfall and not distance.
  const near: FactoryPickerCandidate = { id: "near", name: "Near Plant", worldX: 300, worldY: 400 };
  const far: FactoryPickerCandidate = { id: "far", name: "Far Plant", worldX: 30000, worldY: 40000 };

  it("defaults to the factory short of water, not the nearer one", () => {
    renderPopover({ factories: [near, far], shortOfResource: new Set(["far"]) });
    expect(screen.getByRole("combobox", { name: /feeds factory/i })).toHaveValue("Far Plant");
  });

  it("positive control: follows the shortfall when it's the other factory that's short", () => {
    renderPopover({ factories: [near, far], shortOfResource: new Set(["near"]) });
    expect(screen.getByRole("combobox", { name: /feeds factory/i })).toHaveValue("Near Plant");
  });

  it("leaves an already-bound group's saved factory alone, even when a different one is short", () => {
    renderPopover({
      group: { ...group, factoryId: "near" },
      factories: [near, far],
      shortOfResource: new Set(["far"]),
    });
    expect(screen.getByRole("combobox", { name: /feeds factory/i })).toHaveValue("Near Plant");
  });
});
