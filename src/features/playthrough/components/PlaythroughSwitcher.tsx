import { useEffect, useRef, useState } from "react";
import { ChevronDown, FolderOpen, Plus, Trash2 } from "lucide-react";
import { Button } from "@/shared/ui/Button";
import {
  useCurrentPlaythrough,
  useDeletePlaythrough,
  useOpenPlaythrough,
  usePlaythroughList,
} from "../hooks/usePlaythroughs";
import { CreatePlaythroughModal } from "./CreatePlaythroughModal";

/**
 * Header dropdown — exclusively for switching the active playthrough,
 * creating a new one, or deleting an existing one. Per-playthrough
 * controls (tier, amplifier supply, share/import) live on the Home
 * surface so this menu stays focused.
 */
export function PlaythroughSwitcher({ disabled = false }: { disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const list = usePlaythroughList();
  const current = useCurrentPlaythrough();
  const openMut = useOpenPlaythrough();
  const deleteMut = useDeletePlaythrough();
  const wrapperRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  // Click-outside-to-close: a global pointerdown listener that bails on any
  // event whose target lives outside the wrapper. Registered only while the
  // popover is open so we're not paying for a no-op listener at all times.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!wrapperRef.current || !target) return;
      if (!wrapperRef.current.contains(target)) {
        setOpen(false);
        setConfirmDeleteId(null);
      }
    };
    window.addEventListener("pointerdown", onDown);
    return () => window.removeEventListener("pointerdown", onDown);
  }, [open]);

  // This sits in the header on every screen, which makes it the most
  // reachable menu in the app — Escape has to be able to leave it from
  // anywhere, the same as the map's node card and the plan designer's
  // side panel.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        setConfirmDeleteId(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  // Focus follows the panel: in on open, so Tab reaches its rows instead of
  // leaving `document.activeElement` on `BODY` with no focus ring anywhere;
  // back to the trigger on close (the cleanup below), whether that close is
  // Escape, outside-click, or picking a row. Same contract `Dialog` keeps.
  // The trigger has no ref of its own — `Button` doesn't forward one — so
  // it's found the same way the outside-click check already scopes to this
  // wrapper: it's the only `<button>` that exists before the panel mounts.
  useEffect(() => {
    if (!open) return;
    panelRef.current?.focus();
    return () => {
      wrapperRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
    };
  }, [open]);

  const label = current.data ? current.data.displayName : "No playthrough";

  return (
    <div className="relative" ref={wrapperRef}>
      <Button
        variant="ghost"
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="dialog"
        aria-expanded={open && !disabled}
      >
        <FolderOpen className="h-4 w-4" />
        <span className="max-w-[16rem] truncate">{label}</span>
        <ChevronDown className="h-3 w-3 opacity-60" />
      </Button>

      {open && !disabled && (
        // Plain interactive popover — not a WAI-ARIA `menu` (which would
        // commit us to roving focus / arrow-key nav). `<button>` children
        // are still tab-focusable and announced with their own labels, which
        // is the keyboard story we actually want here. `role="dialog"` and
        // `tabIndex` give it the same focus-container treatment as the
        // map's node card and the plan designer's side panel, so it can
        // actually receive the focus the effect above moves onto it.
        <div
          ref={panelRef}
          role="dialog"
          aria-label="Playthroughs"
          tabIndex={-1}
          className="absolute right-0 z-40 mt-2 w-72 rounded-lg border border-border bg-bg-raised p-1 shadow-lg outline-none"
        >
          <div className="max-h-72 overflow-auto py-1">
            {list.isPending && (
              <div className="px-3 py-2 text-sm text-fg-muted">Loading…</div>
            )}
            {list.isError && (
              <div role="alert" className="px-3 py-2 text-sm text-danger">
                Couldn't load playthroughs.
              </div>
            )}
            {list.data && list.data.length === 0 && (
              <div className="px-3 py-2 text-sm text-fg-muted">
                No playthroughs yet.
              </div>
            )}
            {list.data?.map((p) => {
              const active = current.data?.id === p.id;
              const isConfirming = confirmDeleteId === p.id;
              return (
                <div
                  key={p.id}
                  className={`group flex items-center gap-1 rounded-md transition-colors ${
                    active ? "bg-primary text-on-bright" : "text-fg hover:bg-border"
                  }`}
                >
                  <button
                    type="button"
                    disabled={openMut.isPending}
                    onClick={() => {
                      openMut.mutate(p.id, { onSuccess: () => setOpen(false) });
                    }}
                    className="flex flex-1 items-center justify-between px-3 py-2 text-left text-sm disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <span className="truncate">{p.displayName}</span>
                    {active && <span className="text-xs opacity-80">active</span>}
                  </button>
                  {isConfirming ? (
                    // Two-step confirm: replaces the trash glyph with explicit
                    // "Delete" / "Cancel" so a stray hover-click can't drop a
                    // playthrough silently.
                    <div className="flex items-center gap-1 pr-1">
                      <button
                        type="button"
                        disabled={deleteMut.isPending}
                        onClick={() => {
                          deleteMut.mutate(p.id, {
                            onSuccess: () => {
                              setConfirmDeleteId(null);
                            },
                          });
                        }}
                        className="rounded-md bg-danger px-2 py-1 text-xs font-medium text-on-bright hover:opacity-90 disabled:opacity-50"
                        aria-label={`Confirm delete ${p.displayName}`}
                      >
                        Delete
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(null)}
                        className="rounded-md border border-border px-2 py-1 text-xs text-fg hover:bg-bg"
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setConfirmDeleteId(p.id);
                      }}
                      aria-label={`Delete ${p.displayName}`}
                      className={`mr-1 rounded p-1 opacity-0 transition-opacity hover:bg-danger/20 hover:text-danger group-hover:opacity-100 focus:opacity-100 ${
                        active ? "text-on-bright" : "text-fg-muted"
                      }`}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              );
            })}
            {openMut.isError && (
              // Silent failures here are how a broken playthrough (e.g.
              // refinery checksum divergence after a migration was edited
              // in place) looked like "clicks do nothing" — surface it so
              // the user sees what actually happened.
              <div
                role="alert"
                className="mx-1 mt-1 rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger"
              >
                Couldn't open playthrough:{" "}
                {openMut.error instanceof Error
                  ? openMut.error.message
                  : String(openMut.error)}
              </div>
            )}
            {deleteMut.isError && (
              <div
                role="alert"
                className="mx-1 mt-1 rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger"
              >
                Couldn't delete:{" "}
                {deleteMut.error instanceof Error
                  ? deleteMut.error.message
                  : String(deleteMut.error)}
              </div>
            )}
          </div>
          <div className="border-t border-border pt-1">
            <button
              type="button"
              onClick={() => {
                setShowCreate(true);
                setOpen(false);
              }}
              className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-sm text-primary hover:bg-border"
            >
              <Plus className="h-4 w-4" />
              New playthrough
            </button>
          </div>
        </div>
      )}

      {showCreate && <CreatePlaythroughModal onClose={() => setShowCreate(false)} />}
    </div>
  );
}
