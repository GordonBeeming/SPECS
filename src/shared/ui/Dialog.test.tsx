import { useRef, useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { Dialog } from "./Dialog";

function Harness({
  dismissible,
  withFooter = true,
  withContentControl = false,
  useInitialFocusRef = false,
}: {
  dismissible?: boolean;
  withFooter?: boolean;
  /** Adds a focusable control to `children`, ahead of the footer in DOM order. */
  withContentControl?: boolean;
  /** Wires an `initialFocusRef` at a third element, after both the
   * content control and the footer, so a passing test proves the ref
   * wins over both rather than merely being reachable. */
  useInitialFocusRef?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const explicitTargetRef = useRef<HTMLInputElement | null>(null);
  return (
    <div>
      <button type="button" onClick={() => setOpen(true)}>
        Open
      </button>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title="Test dialog"
        dismissible={dismissible}
        initialFocusRef={useInitialFocusRef ? explicitTargetRef : undefined}
        footer={withFooter ? <button type="button">Confirm</button> : undefined}
      >
        <p>Body content</p>
        {withContentControl && <input aria-label="Search" />}
        {useInitialFocusRef && <input aria-label="Explicit target" ref={explicitTargetRef} />}
      </Dialog>
    </div>
  );
}

describe("<Dialog />", () => {
  it("is not in the document while closed, and sets aria-modal once open", () => {
    render(<Harness />);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog).toHaveAccessibleName("Test dialog");
  });

  it("scrims the backdrop with a token colour and a blur, not a raw colour", () => {
    // The one prior regression this guards: a hard-coded `bg-black/40`
    // with no blur, the only raw colour `src/shared/ui/` ever had.
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    const dialog = screen.getByRole("dialog");

    expect(dialog.className).not.toMatch(/bg-black/);
    expect(dialog.className).toMatch(/backdrop-blur/);
  });

  it("closes on Escape", () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("closes on a backdrop click when dismissible (the default)", () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    fireEvent.click(screen.getByRole("dialog"));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("does not close on a backdrop click when dismissible is false", () => {
    // Positive control alongside the negative one below: the same click
    // still reaches the backdrop element, so a silently-broken handler
    // (rather than a deliberately disabled one) would read identically
    // without it.
    render(<Harness dismissible={false} />);
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    fireEvent.click(screen.getByRole("dialog"));
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("does not close when the click lands on the card content and bubbles", () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    fireEvent.click(screen.getByText("Body content"));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("moves focus onto the first focusable control in children, ahead of the footer", () => {
    render(<Harness withContentControl />);
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(screen.getByLabelText("Search")).toHaveFocus();
    expect(screen.getByRole("button", { name: "Confirm" })).not.toHaveFocus();
  });

  it("falls back to the footer's first control when children have nothing focusable", () => {
    // The positive control for the test above: footer-first focus still
    // works on its own, so the previous test failing would mean content
    // is genuinely winning the race, not that focus moved nowhere.
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(screen.getByRole("button", { name: "Confirm" })).toHaveFocus();
  });

  it("moves focus onto the dialog itself when neither children nor footer has anything focusable", () => {
    render(<Harness withFooter={false} />);
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(screen.getByRole("dialog")).toHaveFocus();
  });

  it("prefers an explicit initialFocusRef over both children and the footer", () => {
    render(<Harness withContentControl useInitialFocusRef />);
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(screen.getByLabelText("Explicit target")).toHaveFocus();
    expect(screen.getByLabelText("Search")).not.toHaveFocus();
    expect(screen.getByRole("button", { name: "Confirm" })).not.toHaveFocus();
  });

  it("returns focus to the control that opened it, once closed", async () => {
    // `userEvent`, not `fireEvent`, because focusing the opener is the
    // thing under test — `fireEvent.click` skips the browser's default
    // focus-on-click behaviour, so `document.activeElement` at open time
    // would already be wrong before Dialog ever ran.
    const user = userEvent.setup();
    render(<Harness />);
    const opener = screen.getByRole("button", { name: "Open" });
    await user.click(opener);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(opener).toHaveFocus();
  });

  it("wraps Tab from the last focusable back to the first, and Shift+Tab back the other way", () => {
    render(<Harness withContentControl />);
    fireEvent.click(screen.getByRole("button", { name: "Open" }));

    // DOM order is Close (header) → Search (content) → Confirm (footer).
    const closeButton = screen.getByRole("button", { name: "Close" });
    const confirmButton = screen.getByRole("button", { name: "Confirm" });

    confirmButton.focus();
    fireEvent.keyDown(confirmButton, { key: "Tab" });
    expect(closeButton).toHaveFocus();

    fireEvent.keyDown(closeButton, { key: "Tab", shiftKey: true });
    expect(confirmButton).toHaveFocus();
  });

  it("fires onClose exactly once from the close control", () => {
    const onClose = vi.fn();
    render(
      <Dialog open onClose={onClose} title="Direct">
        <p>Body</p>
      </Dialog>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
