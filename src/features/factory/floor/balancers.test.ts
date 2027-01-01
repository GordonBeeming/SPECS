import { describe, expect, it } from "vitest";

import { BALANCER_PRESETS, getBalancerPreset } from "./balancers";

describe("balancer schematic catalogue", () => {
  it("provides layouts for one through six input and output belts", () => {
    expect(new Set(BALANCER_PRESETS.map((preset) => preset.id)).size).toBe(36);
    expect(getBalancerPreset(0, 3)).toBeUndefined();
    expect(getBalancerPreset(7, 3)).toBeUndefined();
  });

  it.each(BALANCER_PRESETS)("conserves flow and obeys physical port counts for $id", (preset) => {
    for (const device of preset.devices) {
      const entering = preset.segments.filter((segment) => segment.to === device.id);
      const exiting = preset.segments.filter((segment) => segment.from === device.id);
      const input = entering.reduce((sum, segment) => sum + segment.rateFraction, 0);
      const output = exiting.reduce((sum, segment) => sum + segment.rateFraction, 0);
      const activeFaces = [...entering.map((segment) => segment.toFace), ...exiting.map((segment) => segment.fromFace)];
      expect(new Set(activeFaces).size).toBe(activeFaces.length);
      switch (device.kind) {
        case "input":
          expect(entering).toHaveLength(0);
          expect(exiting).toHaveLength(1);
          expect(output).toBeCloseTo(1 / preset.inputCount);
          break;
        case "output":
          expect(entering).toHaveLength(1);
          expect(exiting).toHaveLength(0);
          expect(input).toBeCloseTo(1 / preset.outputCount);
          break;
        case "splitter":
          expect(entering).toHaveLength(1);
          expect([2, 3]).toContain(exiting.length);
          exiting.forEach((branch) => expect(branch.rateFraction).toBeCloseTo(input / exiting.length));
          expect(input).toBeCloseTo(output);
          break;
        case "merger":
          expect(exiting).toHaveLength(1);
          expect([2, 3]).toContain(entering.length);
          expect(input).toBeCloseTo(output);
          break;
      }
    }
    expect(preset.requiredBeltRateFactor).toBeCloseTo(Math.max(...preset.segments.map((segment) => segment.rateFraction)));
    expect(preset.widthM % 8).toBe(0);
    expect(preset.depthM % 8).toBe(0);
    for (const segment of preset.segments) {
      expect(segment.points.length).toBeGreaterThan(1);
      for (let i = 1; i < segment.points.length; i++) {
        const a = segment.points[i - 1];
        const b = segment.points[i];
        expect(a.x === b.x || a.y === b.y).toBe(true);
      }
    }
  });

  it("sizes a 5 to 3 pattern for the full output without joining all five inputs on one belt", () => {
    const preset = getBalancerPreset(5, 3);
    expect(preset?.requiredBeltRateFactor).toBeCloseTo(1 / 3);
    expect(preset?.segments.some((segment) => segment.rateFraction >= 1)).toBe(false);
    expect(preset?.devices.filter((device) => device.kind === "splitter")).toHaveLength(5);
    // Three incoming belts go into one feeder and the other two into a second feeder, per output.
    expect(preset?.devices.filter((device) => device.kind === "merger")).toHaveLength(9);
  });

  it("sizes the feedback trunk as well as the visible five outputs", () => {
    const preset = getBalancerPreset(2, 5);
    expect(preset?.segments.filter((segment) => segment.feedback)).toHaveLength(2);
    expect(preset?.requiredBeltRateFactor).toBeCloseTo(0.6);
    // A 240/min total feed needs 144/min after each return, not just 120/min.
    expect((preset?.requiredBeltRateFactor ?? 0) * 240).toBeCloseTo(144);
  });
});
