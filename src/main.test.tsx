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
    document.body.innerHTML = "";
  });

  it("clears the splash from a fallback timeout when requestAnimationFrame never fires", async () => {
    // Simulates the bug directly: a frame callback that's scheduled but
    // never invoked, because the window was never composited.
    vi.stubGlobal("requestAnimationFrame", vi.fn());

    await import("./main");
    const splash = document.getElementById("splash");
    expect(splash).not.toBeNull();
    expect(splash).not.toHaveClass("splash-done");

    await vi.advanceTimersByTimeAsync(1500);
    expect(splash).toHaveClass("splash-done");

    await vi.advanceTimersByTimeAsync(300);
    expect(document.getElementById("splash")).toBeNull();
  });

  it("still clears normally when requestAnimationFrame does fire", async () => {
    // Positive control: the frame path this replaces must still work
    // when a frame genuinely does arrive, well before the fallback.
    const raf = vi.fn();
    vi.stubGlobal("requestAnimationFrame", raf);

    await import("./main");
    expect(raf).toHaveBeenCalledTimes(1);
    const frameCallback = raf.mock.calls[0][0] as FrameRequestCallback;
    frameCallback(0);

    const splash = document.getElementById("splash");
    expect(splash).toHaveClass("splash-done");

    await vi.advanceTimersByTimeAsync(300);
    expect(document.getElementById("splash")).toBeNull();
  });
});
