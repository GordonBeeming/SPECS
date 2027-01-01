import { expect, it } from "vitest";
import palette from "./material-colors.json";
import { MATERIAL_CANVAS, MATERIAL_FLOOR } from "./materialPalette";

// Machado, Oliveira & Fernandes (2009), severity 100 supplementary matrices.
// https://github.com/njsmith/colorspacious/blob/master/colorspacious/cvd.py
const simulations = {
  protan: [[.152286, 1.052583, -.204868], [.114503, .786281, .099216], [-.003882, -.048116, 1.051998]],
  deutan: [[.367322, .860646, -.227968], [.280085, .672501, .047413], [-.011820, .042940, .968881]],
  tritan: [[1.255528, -.076749, -.178779], [-.078411, .930809, .147602], [.004733, .691367, .303900]],
};

function luminance(hex: string, matrix: number[][]): number {
  const rgb = [1, 3, 5].map((start) => Number.parseInt(hex.slice(start, start + 2), 16) / 255)
    .map((channel) => channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4);
  const transformed = matrix.map((row) =>
    Math.max(0, Math.min(1, row.reduce((total, weight, index) => total + weight * rgb[index], 0))));
  return .2126 * transformed[0] + .7152 * transformed[1] + .0722 * transformed[2];
}

it("keeps every material stroke visible on both planning surfaces in color-vision simulations", () => {
  for (const [simulation, matrix] of Object.entries(simulations)) {
    for (const surface of [MATERIAL_CANVAS, MATERIAL_FLOOR]) {
      const background = luminance(surface, matrix);
      for (const [material, { ink }] of Object.entries(palette)) {
        const value = luminance(ink, matrix);
        const contrast = (Math.max(value, background) + .05) / (Math.min(value, background) + .05);
        expect(contrast, `${simulation} · ${material} on ${surface}`).toBeGreaterThanOrEqual(3);
      }
    }
  }
});
