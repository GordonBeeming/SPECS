import { useEffect, useRef, useState } from "react";
import { Trash2 } from "lucide-react";

interface ConfirmDeleteButtonProps {
  /** Called when the user clicks the armed (red) confirm button. */
  onConfirm: () => void;
  /** Short label shown on the armed state. Default: 'Confirm'. */
  confirmLabel?: string;
  /** Idle-state aria/title text. */
  label?: string;
  /** Disabled while a related mutation is in flight, etc. */
  disabled?: boolean;
}

/**
 * Tauri 2's webview suppresses `window.confirm()` so the dialog never
 * appears and the click silently no-ops. Replace every
 * `confirm() ? delete : noop` site with this two-click pattern: first
 * click arms (button turns red, label flips to `confirmLabel`), second
 * click fires the delete. Arming clears on blur, on Escape, or on a
 * click anywhere else — not on a clock. A timed auto-disarm needs the
 * person to notice, read, and click again inside one window, which is
 * a shorter budget than the pause it takes to notice the button
 * changed at all.
 */
export function ConfirmDeleteButton({
  onConfirm,
  confirmLabel = "Confirm",
  label = "Delete",
  disabled,
}: ConfirmDeleteButtonProps) {
  const [armed, setArmed] = useState(false);
  const buttonRef = useRef<HTMLButtonElement | null>(null);

  // Matches the modal Escape-to-close convention: arming is a pending
  // action, and Escape is how a keyboard user backs out of one anywhere
  // in this app.
  useEffect(() => {
    if (!armed) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setArmed(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [armed]);

  // Catches a click that lands on a non-focusable part of the page,
  // which a blur handler alone would miss — blur only fires when focus
  // itself moves, and a plain `<div>` or background click doesn't move
  // it.
  useEffect(() => {
    if (!armed) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!buttonRef.current || !target) return;
      if (!buttonRef.current.contains(target)) setArmed(false);
    };
    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener("pointerdown", onPointerDown);
  }, [armed]);

  const handleClick = () => {
    if (armed) {
      onConfirm();
      setArmed(false);
      return;
    }
    setArmed(true);
  };

  return (
    <span className="inline-flex items-center gap-1.5">
      <button
        ref={buttonRef}
        type="button"
        onClick={handleClick}
        onBlur={() => setArmed(false)}
        disabled={disabled}
        aria-label={armed ? `Click to confirm ${label.toLowerCase()}` : label}
        title={armed ? undefined : `${label} — click again to confirm`}
        className={
          armed
            ? "inline-flex items-center gap-1 rounded-md bg-danger px-2 py-1 text-xs font-medium text-white hover:opacity-90 disabled:opacity-50"
            : "rounded-md p-1.5 text-fg-muted hover:bg-danger/20 hover:text-danger disabled:opacity-50"
        }
      >
        <Trash2 className="h-3.5 w-3.5" />
        {armed && confirmLabel}
      </button>
      {/* Doubles as the visible cue and the screen-reader announcement:
          empty and invisible while idle, so it costs nothing in the
          common case, and its own text change is what `aria-live`
          reports once armed — a trackpad user with no hover gets the
          same information a screen reader user does. */}
      <span
        role="status"
        aria-live="polite"
        className={armed ? "text-xs font-medium text-danger" : "sr-only"}
      >
        {armed ? "Click again to confirm" : ""}
      </span>
    </span>
  );
}
