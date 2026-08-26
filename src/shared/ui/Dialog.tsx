import { useEffect, useId, useRef, type ReactNode, type RefObject } from "react";
import { X } from "lucide-react";

import { Card } from "@/shared/ui/Card";

export interface DialogProps {
  open: boolean;
  /** Fires on Escape, backdrop click (when dismissible), and the close control. */
  onClose: () => void;
  /** Rendered as the heading and wired to `aria-labelledby`. */
  title: string;
  children: ReactNode;
  /** Action row. Not where initial focus lands by default — see `initialFocusRef`. */
  footer?: ReactNode;
  /**
   * Focus this element on open instead of the default (first focusable
   * in `children`). For a dialog whose first content control isn't the
   * one to start in — a destructive footer button that shouldn't be
   * the accidental default target, say.
   */
  initialFocusRef?: RefObject<HTMLElement | null>;
  /** Default true. False removes the backdrop-click exit; Escape and the close control still work. */
  dismissible?: boolean;
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * The one modal contract every screen in the app shares: a full-screen
 * backdrop, Escape to leave, focus moved in on open and handed back to
 * the opening control on close. Slices compose their own content and
 * footer around it rather than re-deriving this each time.
 */
export function Dialog({
  open,
  onClose,
  title,
  children,
  footer,
  initialFocusRef,
  dismissible = true,
}: DialogProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const footerRef = useRef<HTMLDivElement | null>(null);
  const titleId = useId();

  // Uniform with every other modal in the app — Escape closes.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  // Traps Tab inside the dialog per the WAI-ARIA APG modal pattern. The
  // scrim covers the whole viewport (`bg-fg/30` and a blur, so it dims
  // rather than hides), but it only stops clicks — the controls behind
  // it stay focusable, so without this a Tab past the last one lands
  // somewhere the user cannot see. Wraps at the edges only: everything
  // between the first and last focusable control still tabs normally.
  // The list is re-read on every press, so a control that disables
  // itself while the dialog is open drops out of the cycle rather than
  // becoming a dead stop.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Tab") return;
      const node = dialogRef.current;
      if (!node) return;
      const focusable = Array.from(node.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      if (e.shiftKey) {
        if (active === first || !node.contains(active)) {
          e.preventDefault();
          last.focus();
        }
      } else if (active === last || !node.contains(active)) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  // The cleanup (not a separate "on close" branch) is what hands focus
  // back to the opener, so it fires whether the parent flips `open` back
  // to false or unmounts the Dialog outright — both are valid ways a
  // caller closes it.
  //
  // Initial-focus order: an explicit `initialFocusRef` first, then the
  // first focusable control in `children`, then in `footer`, then the
  // dialog surface itself. Content before footer because a dialog's job
  // is usually to collect something, and the thing it collects lives in
  // the content, not the action row — a footer-first default meant
  // every content-first consumer had to work around it (one of them by
  // reordering its own buttons defensively). `contentRef` specifically,
  // not "first focusable in the dialog": the close `X` sits in the
  // header and would win otherwise, which is worse than not moving
  // focus at all.
  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const target =
      initialFocusRef?.current ??
      contentRef.current?.querySelector<HTMLElement>(FOCUSABLE_SELECTOR) ??
      footerRef.current?.querySelector<HTMLElement>(FOCUSABLE_SELECTOR) ??
      dialogRef.current;
    target?.focus();
    return () => {
      opener?.focus();
    };
  }, [open, initialFocusRef]);

  if (!open) return null;

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      tabIndex={-1}
      className="fixed inset-0 z-50 flex items-center justify-center bg-fg/30 p-4 outline-none backdrop-blur-sm"
      onClick={dismissible ? onClose : undefined}
    >
      <Card className="w-full max-w-md" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-start justify-between gap-2">
          <h2 id={titleId} className="text-lg font-semibold text-fg">
            {title}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="rounded-md p-1 text-fg-muted hover:bg-border hover:text-fg"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div ref={contentRef} className="mt-4">
          {children}
        </div>
        {footer && (
          <div ref={footerRef} className="mt-4 flex justify-end gap-2">
            {footer}
          </div>
        )}
      </Card>
    </div>
  );
}
