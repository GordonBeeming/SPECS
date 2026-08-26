import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

import { ConfirmDeleteButton } from "./ConfirmDeleteButton";

function renderButton(onConfirm = vi.fn()) {
  render(
    <div>
      <ConfirmDeleteButton onConfirm={onConfirm} label="Delete" />
      <button type="button">Elsewhere</button>
    </div>,
  );
  return { onConfirm };
}

describe("<ConfirmDeleteButton />", () => {
  it("arms on the first click, without confirming", () => {
    const { onConfirm } = renderButton();
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));

    expect(screen.getByRole("button", { name: /click to confirm delete/i })).toBeInTheDocument();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("fires onConfirm exactly once on the second click", () => {
    const { onConfirm } = renderButton();
    const button = screen.getByRole("button", { name: "Delete" });
    fireEvent.click(button);
    fireEvent.click(screen.getByRole("button", { name: /click to confirm delete/i }));

    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("stays armed well past 3 seconds — the positive control for the timer removal below", async () => {
    // Confirms arming is not on a clock. Real timers, a real wait past
    // the old 3000ms auto-disarm, and the button must still be armed
    // with `onConfirm` still uncalled.
    const { onConfirm } = renderButton();
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));

    await new Promise((resolve) => setTimeout(resolve, 3200));

    expect(screen.getByRole("button", { name: /click to confirm delete/i })).toBeInTheDocument();
    expect(onConfirm).not.toHaveBeenCalled();
  }, 10000);

  it("disarms on Escape without confirming", () => {
    const { onConfirm } = renderButton();
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    fireEvent.keyDown(window, { key: "Escape" });

    expect(screen.getByRole("button", { name: "Delete" })).toBeInTheDocument();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("disarms on blur without confirming", () => {
    const { onConfirm } = renderButton();
    const button = screen.getByRole("button", { name: "Delete" });
    fireEvent.click(button);
    fireEvent.blur(screen.getByRole("button", { name: /click to confirm delete/i }));

    expect(screen.getByRole("button", { name: "Delete" })).toBeInTheDocument();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("disarms on a click elsewhere without confirming", () => {
    // `fireEvent.click` fires only a `click` event, not the pointerdown
    // that precedes it in a real browser — and the outside-click
    // detection this test exercises listens for `pointerdown`, the same
    // as `PlaythroughSwitcher`'s. `fireEvent.pointerDown` is what a real
    // click would have dispatched first.
    const { onConfirm } = renderButton();
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    fireEvent.pointerDown(screen.getByRole("button", { name: "Elsewhere" }));

    expect(screen.getByRole("button", { name: "Delete" })).toBeInTheDocument();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("announces the armed state for screen readers and shows it visibly", () => {
    renderButton();
    expect(screen.queryByText("Click again to confirm")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));

    const status = screen.getByRole("status");
    expect(status).toHaveTextContent("Click again to confirm");
  });
});
