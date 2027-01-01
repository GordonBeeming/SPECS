import colors from "./material-colors.json";

export const MATERIAL_CANVAS = "#111925";
export const MATERIAL_FLOOR = "#152233";

const bundledPalette = new Map(Object.entries(colors));
const fallbackPalette = ["#dcebf3", "#ffbb91", "#80dbe3", "#ead38c", "#9fdfad", "#d8abff"];

/** Accessible route and label ink for the dark planning surfaces. */
export function materialColor(itemId: string): string {
  return bundledPalette.get(itemId)?.ink ?? fallbackColor(itemId);
}

/** Icon-hued, decorative accent. Edit material-colors.json to tune the
 * swatch and route ink separately. Swatches need an ink outline or label
 * when they carry information against a planning surface. */
export function materialSwatch(itemId: string): string {
  return bundledPalette.get(itemId)?.swatch ?? fallbackColor(itemId);
}

function fallbackColor(itemId: string): string {
  let hash = 2166136261;
  for (let index = 0; index < itemId.length; index++) {
    hash = Math.imul(hash ^ itemId.charCodeAt(index), 16777619);
  }
  return fallbackPalette[(hash >>> 0) % fallbackPalette.length];
}
