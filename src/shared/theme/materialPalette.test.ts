import { describe, expect, it } from "vitest";
import gameData from "../../../src-tauri/game-data/v1.2.json";
import configuredColors from "./material-colors.json";
import { MATERIAL_CANVAS, MATERIAL_FLOOR, materialColor, materialSwatch } from "./materialPalette";

function channels(hex: string): [number, number, number] {
  const channel = (start: number) => Number.parseInt(hex.slice(start, start + 2), 16) / 255;
  return [channel(1), channel(3), channel(5)];
}

function luminance(hex: string): number {
  const [r, g, b] = channels(hex).map((c) => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(foreground: string, background: string): number {
  const a = luminance(foreground);
  const b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

describe("material accents", () => {
  it("gives every bundled item a unique icon swatch and route ink", () => {
    const itemIds = gameData.items.map(({ id }) => id);
    expect(Object.keys(configuredColors).sort()).toEqual([...itemIds].sort());
    expect(new Set(itemIds.map(materialColor)).size).toBe(itemIds.length);
    expect(new Set(itemIds.map(materialSwatch)).size).toBe(itemIds.length);

    for (const [id, { ink, swatch }] of Object.entries(configuredColors)) {
      expect(materialColor(id)).toBe(ink);
      expect(materialSwatch(id)).toBe(swatch);
      expect(ink).toMatch(/^#[0-9a-f]{6}$/i);
      expect(swatch).toMatch(/^#[0-9a-f]{6}$/i);
    }
  });

  it("keeps every route ink readable on the canvas, foundation footprint and dark panels", () => {
    for (const { ink } of Object.values(configuredColors)) {
      expect(contrast(ink, MATERIAL_CANVAS), ink).toBeGreaterThanOrEqual(4.5);
      expect(contrast(ink, MATERIAL_FLOOR), ink).toBeGreaterThanOrEqual(4.5);
      expect(contrast(ink, "#182334"), ink).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("keeps the recognizable shades from the iron, screw, quartz and silica icons", () => {
    for (const id of ["Desc_OreIron_C", "Desc_IronIngot_C", "Desc_IronPlate_C",
      "Desc_IronRod_C", "Desc_IronPlateReinforced_C"]) {
      const rgb = channels(materialSwatch(id));
      expect(Math.max(...rgb) - Math.min(...rgb), id).toBeLessThan(.16);
    }

    const [screwRed, screwGreen, screwBlue] = channels(materialSwatch("Desc_IronScrew_C"));
    expect(screwBlue - screwRed).toBeGreaterThan(.35);
    expect(screwBlue - screwGreen).toBeGreaterThan(.25);

    for (const id of ["Desc_RawQuartz_C", "Desc_QuartzCrystal_C"]) {
      const [red, green, blue] = channels(materialSwatch(id));
      expect(red - green, id).toBeGreaterThan(.20);
      expect(blue - green, id).toBeGreaterThan(.20);
    }

    const silica = materialSwatch("Desc_Silica_C");
    expect(luminance(silica)).toBeGreaterThan(.75);
    expect(luminance(materialColor("Desc_Silica_C"))).toBeGreaterThan(.75);
    expect(luminance(materialColor("Desc_IronRod_C"))).toBeGreaterThan(luminance(materialSwatch("Desc_IronRod_C")));
  });

  it("provides stable, readable fallbacks for unmapped identifiers", () => {
    const ids = Array.from({ length: 50 }, (_, index) => `new-material-${index}`);
    const accents = ids.map(materialColor);
    expect(ids.map(materialColor)).toEqual(accents);
    expect(new Set(accents).size).toBeGreaterThan(1);
    for (const id of [...ids, "__proto__", "constructor", ""]) {
      const color = materialColor(id);
      expect(color).toMatch(/^#[0-9a-f]{6}$/i);
      expect(contrast(color, MATERIAL_CANVAS), id).toBeGreaterThanOrEqual(4.5);
      expect(materialSwatch(id)).toBe(color);
      expect(contrast(color, MATERIAL_FLOOR), id).toBeGreaterThanOrEqual(4.5);
      expect(contrast(color, "#182334"), id).toBeGreaterThanOrEqual(4.5);
    }
  });
});
