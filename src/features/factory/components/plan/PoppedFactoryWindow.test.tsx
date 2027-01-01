import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { PoppedFactoryWindow } from "./PoppedFactoryWindow";

const active = vi.hoisted(() => ({ hasFactory: true }));

vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: () => ({ setTitle: () => Promise.resolve() }),
}));
vi.mock("@/features/playthrough/hooks/usePlaythroughs", () => ({
  useCurrentPlaythrough: () => ({ data: { id: active.hasFactory ? "original" : "other" } }),
}));
vi.mock("../../hooks/useFactories", () => ({
  useFactoryList: () => ({ data: active.hasFactory ? [{ id: "factory", name: "Iron Works" }] : [] }),
}));
vi.mock("./PlanDesignerView", () => ({
  PlanDesignerView: ({ onFloorDirtyChange }: { onFloorDirtyChange: (dirty: boolean) => void }) => (
    <>
      <input aria-label="Floor draft" onChange={() => onFloorDirtyChange(true)} />
      <button onClick={() => onFloorDirtyChange(false)}>Discard floor draft</button>
    </>
  ),
}));

it("keeps a dirty pop-out mounted while another playthrough is active", async () => {
  const user = userEvent.setup();
  const view = render(<PoppedFactoryWindow factoryId="factory" />);
  try {
    const draft = screen.getByRole("textbox", { name: "Floor draft" });
    await user.type(draft, "moved machine");
    active.hasFactory = false;
    view.rerender(<PoppedFactoryWindow factoryId="factory" />);
    expect(screen.getByRole("textbox", { name: "Floor draft" })).toBe(draft);
    expect(draft).toHaveValue("moved machine");
    await user.click(screen.getByRole("button", { name: "Discard floor draft" }));
    expect(screen.getByRole("heading", { name: "Factory unavailable" })).toBeVisible();
  } finally {
    active.hasFactory = true;
  }
});
