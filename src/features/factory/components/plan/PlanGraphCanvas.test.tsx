import { describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";

// `useViewport` needs a live ReactFlow store, which a bare render can't
// supply — mocked to a controllable value instead, same pattern
// PlanNodes.test.tsx uses for `Handle`. `zoomRef` is read inside the
// factory (which vitest hoists above this file's own top level), so it
// has to come from `vi.hoisted` rather than a plain module-scope const.
const { zoomRef } = vi.hoisted(() => ({ zoomRef: { current: 1 } }));
vi.mock("@xyflow/react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@xyflow/react")>()),
  useViewport: () => ({ zoom: zoomRef.current }),
}));

import { ImportInsteadHitOverlay } from "./PlanGraphCanvas";

describe("<ImportInsteadHitOverlay />", () => {
  // perf-001: this used to be `RecipeStepNodeCard`'s own `zoom` prop
  // and the formula it drove. Moving `useViewport()` into this small,
  // separate component is what stops every recipe card re-rendering on
  // every pan/zoom frame — see PlanGraphCanvas.tsx's own comment. The
  // formula itself is unchanged, so this is the same coverage that
  // used to live in PlanNodes.test.tsx, re-pointed at its new home.
  it("sizes its own box to reach 24 CSS px after the canvas transform, unclipped, at any zoom", () => {
    // jsdom never lays out real pixels — `getBoundingClientRect` returns
    // all zeros regardless of CSS. What this checks is the formula this
    // component alone computes, before `PlanNodes.tsx`'s offer block
    // clips it: the overlay's own width/height (read from its inline
    // style, which jsdom does track) times `zoom` must clear 24 CSS px,
    // at every zoom, not just one. The clip can still cut the *rendered*
    // size below 24 px at low zoom where the offer block itself is
    // smaller than that — see this component's own comment. That's the
    // accepted trade against reaching a neighbouring control instead,
    // and isn't what this test is about.
    for (const zoom of [0.2, 0.375, 1, 2]) {
      zoomRef.current = zoom;
      const { container, unmount } = render(<ImportInsteadHitOverlay />);
      const overlay = container.querySelector('span[aria-hidden="true"]') as HTMLElement;
      const widthPx = Number.parseFloat(overlay.style.width);
      const heightPx = Number.parseFloat(overlay.style.height);
      expect(widthPx * zoom).toBeGreaterThanOrEqual(24 - 1e-6);
      expect(heightPx * zoom).toBeGreaterThanOrEqual(24 - 1e-6);
      unmount();
    }
  });

  it("renders out of flow, so it can never push or paint over neighbouring content", () => {
    // A counter-scale on the button itself was the earlier approach,
    // and it painted the enlarged text straight over its neighbours at
    // low zoom — `transform` doesn't change the layout box underneath
    // it. Absolute positioning is what removes it from flow entirely.
    zoomRef.current = 0.2;
    const { container } = render(<ImportInsteadHitOverlay />);
    const overlay = container.querySelector('span[aria-hidden="true"]') as HTMLElement;
    expect(overlay.className.split(" ")).toContain("absolute");
  });
});
