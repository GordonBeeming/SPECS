import { expect, it } from "vitest";
import { MAX_CANVAS_PX, resizeFloorCamera, SCALE_AT_100_PERCENT } from "./floorCamera";

it("recovers the same maximum zoom after zooming fully out", () => {
  const content = { x: -16, y: 8, width: 120, height: 120 };
  for (const width of [760, 1100, 1600, 2200]) {
    const viewport = { width, height: 900 };
    const zoom = (initial: number, direction: number) => {
      let camera = resizeFloorCamera(content, viewport, initial, direction);
      for (let i = 0; i < 100; i++) camera = resizeFloorCamera(content, viewport, camera.scale, direction);
      return camera;
    };
    const expanded = zoom(SCALE_AT_100_PERCENT, -1);
    expect(expanded.width).toBe(width);
    const direct = zoom(SCALE_AT_100_PERCENT, 1);
    expect(zoom(expanded.scale, 1)).toEqual(direct);
    expect(direct.width).toBe(content.width);
  }
});

it("keeps the canvas pixel bound and holds the content together for very large floors", () => {
  const content = { x: 0, y: -200, width: 2_000, height: 1_000 };
  const camera = resizeFloorCamera(content, { width: 1600, height: 900 }, 7, 1);
  expect(camera.scale * camera.width).toBe(MAX_CANVAS_PX);
  expect(camera).toMatchObject(content);
});
