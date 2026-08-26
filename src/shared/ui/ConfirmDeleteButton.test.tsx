import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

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

afterEach(() => {
  vi.useRealTimers();
});

describe("<ConfirmDeleteButton />", () => {
  it("arms on the first click, without confirming", async () => {
    const user = userEvent.setup();
    const { onConfirm } = renderButton();
    await user.click(screen.getByRole("button", { name: "Delete" }));

    expect(screen.getByRole("status")).toHaveTextContent("Click again to confirm");
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("fires onConfirm exactly once on the second click, even when the pointer lands on the button's own icon", async () => {
    // Both clicks go through `userEvent`, which dispatches a real
    // pointerdown ahead of the click — `fireEvent.click` never fires
    // one, so the outside-click listener the confirming click has to
    // run past never runs in a test built from it. Landing the
    // confirming click on the icon (a descendant of `buttonRef.current`,
    // not the node itself) is what proves `contains()` is doing real
    // work: a mutation to `buttonRef.current !== target` reads this
    // pointerdown as "outside" and disarms the button instead of
    // confirming.
    const user = userEvent.setup();
    const { onConfirm } = renderButton();
    const button = screen.getByRole("button", { name: "Delete" });
    await user.click(button);

    const icon = button.querySelector("svg");
    if (!icon) throw new Error("expected the armed button to render its icon");
    await user.click(icon);

    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("stays armed well past 3 seconds — the positive control for the timer removal below", () => {
    vi.useFakeTimers();
    const { onConfirm } = renderButton();
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));

    act(() => {
      vi.advanceTimersByTime(30_000);
    });

    expect(screen.getByRole("status")).toHaveTextContent("Click again to confirm");
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("disarms on Escape without confirming", () => {
    const { onConfirm } = renderButton();
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(screen.getByRole("status")).toHaveTextContent("Click again to confirm");

    fireEvent.keyDown(window, { key: "Escape" });

    expect(screen.getByRole("status")).toHaveTextContent("");
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("disarms on blur without confirming", () => {
    const { onConfirm } = renderButton();
    const button = screen.getByRole("button", { name: "Delete" });
    fireEvent.click(button);
    expect(screen.getByRole("status")).toHaveTextContent("Click again to confirm");

    fireEvent.blur(button);

    expect(screen.getByRole("status")).toHaveTextContent("");
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("disarms on a pointerdown elsewhere without confirming", () => {
    // `fireEvent.pointerDown` is what a real click on "Elsewhere" would
    // have dispatched first — the outside-click detection this test
    // exercises listens for `pointerdown`, the same as
    // `PlaythroughSwitcher`'s.
    const { onConfirm } = renderButton();
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(screen.getByRole("status")).toHaveTextContent("Click again to confirm");

    fireEvent.pointerDown(screen.getByRole("button", { name: "Elsewhere" }));

    expect(screen.getByRole("status")).toHaveTextContent("");
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("disarms on window blur, without waiting for a pointer or key event", () => {
    // Alt-tab or a space switch: focus never leaves the button and no
    // pointerdown fires anywhere on the page, so only a window-level
    // listener catches this. With the auto-disarm timer gone, this is
    // what keeps an armed delete from outliving the person who armed it.
    const { onConfirm } = renderButton();
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(screen.getByRole("status")).toHaveTextContent("Click again to confirm");

    fireEvent(window, new Event("blur"));

    expect(screen.getByRole("status")).toHaveTextContent("");
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("disarms when the document goes hidden", () => {
    const { onConfirm } = renderButton();
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(screen.getByRole("status")).toHaveTextContent("Click again to confirm");

    fireEvent(document, new Event("visibilitychange"));

    expect(screen.getByRole("status")).toHaveTextContent("");
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("holds a static accessible name across idle and armed states", () => {
    renderButton();
    const button = screen.getByRole("button", { name: "Delete" });
    expect(button).toHaveAttribute("aria-label", "Delete");

    fireEvent.click(button);

    // The live region is the one channel that announces arming; the
    // button's own name must not change alongside it, or the two
    // overlap in different wording for one fact.
    expect(button).toHaveAttribute("aria-label", "Delete");
    expect(screen.getByRole("status")).toHaveTextContent("Click again to confirm");
  });

  it("describes the armed state on the button itself, so focus arriving late still reads it", () => {
    // A live region only reaches someone already listening when it
    // changes. Someone who tabs onto this button after it was armed —
    // by an earlier press, or by reading the row from the top — gets
    // nothing from the region, and would hear only "Delete" on a
    // control where the next press deletes. The description is what
    // covers arriving into the state rather than witnessing it.
    renderButton();
    const button = screen.getByRole("button", { name: "Delete" });
    expect(button).not.toHaveAttribute("aria-describedby");

    fireEvent.click(button);

    const describedBy = button.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy as string)).toHaveTextContent(
      "Click again to confirm",
    );

    // The positive control: disarming takes the description away again,
    // so it can never describe a button that is no longer armed.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(button).not.toHaveAttribute("aria-describedby");
  });
});
