import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `App` renders the whole shell (routing, every feature view) — mocked
// out so importing `main.tsx` for its splash-bootstrap side effect
// doesn't also try to mount the real app in a Node/jsdom environment.
vi.mock("./App", () => ({ default: () => null }));

describe("main.tsx splash bootstrap", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    document.body.innerHTML = '<div id="root"></div><div id="splash">Loading…</div>';
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  it("clears the splash from a fallback timeout when requestAnimationFrame never fires, and logs it", async () => {
    // Simulates the bug directly: a frame callback that's scheduled but
    // never invoked, because the window was never composited.
    vi.stubGlobal("requestAnimationFrame", vi.fn());
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await import("./main");
    const splash = document.getElementById("splash");
    expect(splash).not.toBeNull();
    expect(splash).not.toHaveClass("splash-done");
    expect(warn).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1500);
    expect(splash).toHaveClass("splash-done");
    // The fallback firing is the only witness this condition occurred —
    // it must log exactly once, not once per every later timer tick.
    expect(warn).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(300);
    expect(document.getElementById("splash")).toBeNull();
  });

  it("still clears normally when requestAnimationFrame does fire, without logging", async () => {
    // Positive control: the frame path this replaces must still work
    // when a frame genuinely does arrive, well before the fallback —
    // and that expected path must stay silent.
    const raf = vi.fn();
    vi.stubGlobal("requestAnimationFrame", raf);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await import("./main");
    expect(raf).toHaveBeenCalledTimes(1);
    const frameCallback = raf.mock.calls[0][0] as FrameRequestCallback;
    frameCallback(0);

    const splash = document.getElementById("splash");
    expect(splash).toHaveClass("splash-done");

    await vi.advanceTimersByTimeAsync(300);
    expect(document.getElementById("splash")).toBeNull();
    // The fallback timeout still fires later (fake timers don't cancel
    // it), so this proves the winning rAF path suppresses the log too,
    // not just that the DOM cleared correctly.
    await vi.advanceTimersByTimeAsync(1500);
    expect(warn).not.toHaveBeenCalled();
  });
});
