// Regenerate with: bun scripts/build-material-palette.ts
// Both channels use the bundled item icon; only the route ink is adjusted for contrast.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";
import gameData from "../src-tauri/game-data/v1.2.json";

type Rgb = readonly [number, number, number];
type Lab = { light: number; a: number; b: number };
type Sample = { hex: string; rgb: Rgb; lab: Lab; weight: number };

const root = new URL("../", import.meta.url);
const icons = new URL("src/assets/icons/satisfactory/", root);
const output = fileURLToPath(new URL("src/shared/theme/material-colors.json", root));
const darkSurfaces = ["#111925", "#152233", "#182334"];
const priorityPixel: Record<string, string> = {
  // Use the lit metal rather than shadows or brown ore crevices.
  Desc_OreIron_C: "#838892",
  Desc_IronIngot_C: "#9da2a6",
  Desc_IronPlate_C: "#b3b7bc",
  Desc_IronRod_C: "#757b80",
  Desc_IronPlateReinforced_C: "#8e99ae",
  // Screws take the visible tray color; quartz uses the crystal rather than its tray.
  Desc_IronScrew_C: "#276bc1",
  Desc_RawQuartz_C: "#bd79c1",
  Desc_QuartzCrystal_C: "#d578c8",
  Desc_Silica_C: "#e9eef3",
};

function paeth(left: number, above: number, diagonal: number): number {
  const estimate = left + above - diagonal;
  const a = Math.abs(estimate - left);
  const b = Math.abs(estimate - above);
  const c = Math.abs(estimate - diagonal);
  return a <= b && a <= c ? left : b <= c ? above : diagonal;
}

function readIcon(itemId: string): Uint8Array {
  const source = readFileSync(new URL(`${itemId}.png`, icons));
  const width = source.readUInt32BE(16);
  const height = source.readUInt32BE(20);
  if (source.toString("hex", 0, 8) !== "89504e470d0a1a0a" ||
    source[24] !== 8 || source[25] !== 6 || source[28] !== 0) {
    throw new Error(`${itemId} must be a non-interlaced RGBA PNG with 8-bit channels.`);
  }

  const chunks: Buffer[] = [];
  for (let start = 8; start + 12 <= source.length;) {
    const length = source.readUInt32BE(start);
    const type = source.toString("ascii", start + 4, start + 8);
    if (type === "IDAT") chunks.push(source.subarray(start + 8, start + 8 + length));
    if (type === "IEND") break;
    start += 12 + length;
  }

  const stride = width * 4;
  const filtered = inflateSync(Buffer.concat(chunks));
  if (filtered.length !== height * (stride + 1)) throw new Error(`Invalid PNG rows in ${itemId}.`);
  const pixels = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = filtered[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const position = y * stride + x;
      const left = x >= 4 ? pixels[position - 4] : 0;
      const above = y > 0 ? pixels[position - stride] : 0;
      const diagonal = y > 0 && x >= 4 ? pixels[position - stride - 4] : 0;
      let predictor: number;
      switch (filter) {
        case 0: predictor = 0; break;
        case 1: predictor = left; break;
        case 2: predictor = above; break;
        case 3: predictor = Math.floor((left + above) / 2); break;
        case 4: predictor = paeth(left, above, diagonal); break;
        default: throw new Error(`Unknown PNG filter in ${itemId}.`);
      }
      pixels[position] = (filtered[y * (stride + 1) + x + 1] + predictor) & 255;
    }
  }
  return pixels;
}

function hex(rgb: Rgb): string {
  return "#" + rgb.map((channel) => Math.round(channel).toString(16).padStart(2, "0")).join("");
}

function unhex(color: string): Rgb {
  const at = (start: number) => Number.parseInt(color.slice(start, start + 2), 16);
  return [at(1), at(3), at(5)];
}

function linear(channel: number): number {
  const s = channel / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + .055) / 1.055) ** 2.4;
}

function luminance([r, g, b]: Rgb): number {
  return .2126 * linear(r) + .7152 * linear(g) + .0722 * linear(b);
}

function toLab([red, green, blue]: Rgb): Lab {
  const r = linear(red);
  const g = linear(green);
  const b = linear(blue);
  const l = Math.cbrt(.4122214708 * r + .5363325363 * g + .0514459929 * b);
  const m = Math.cbrt(.2119034982 * r + .6806995451 * g + .1073969566 * b);
  const s = Math.cbrt(.0883024619 * r + .2817188376 * g + .6299787005 * b);
  return {
    light: .2104542553 * l + .793617785 * m - .0040720468 * s,
    a: 1.9779984951 * l - 2.428592205 * m + .4505937099 * s,
    b: .0259040371 * l + .7827717662 * m - .808675766 * s,
  };
}

function fromLab({ light, a, b }: Lab): Rgb | null {
  const l = (light + .3963377774 * a + .2158037573 * b) ** 3;
  const m = (light - .1055613458 * a - .0638541728 * b) ** 3;
  const s = (light - .0894841775 * a - 1.291485548 * b) ** 3;
  const r = 4.0767416621 * l - 3.3077115913 * m + .2309699292 * s;
  const g = -1.2684380046 * l + 2.6097574011 * m - .3413193965 * s;
  const v = -.0041960863 * l - .7034186147 * m + 1.707614701 * s;
  if ([r, g, v].some((c) => c < 0 || c > 1)) return null;
  const encode = (c: number) => Math.round(255 * (c <= .0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - .055));
  return [encode(r), encode(g), encode(v)];
}

function distance(a: Lab, b: Lab): number {
  return Math.hypot(a.light - b.light, a.a - b.a, a.b - b.b);
}

function samplesFor(itemId: string): Sample[] {
  const pixels = readIcon(itemId);
  const samples = new Map<string, Sample>();
  for (let i = 0; i < pixels.length; i += 4) {
    const alpha = pixels[i + 3] / 255;
    if (alpha < .70) continue;
    const rgb: Rgb = [pixels[i], pixels[i + 1], pixels[i + 2]];
    const color = hex(rgb);
    const old = samples.get(color);
    if (old) old.weight += alpha;
    else samples.set(color, { hex: color, rgb, lab: toLab(rgb), weight: alpha });
  }
  if (!samples.size) throw new Error(`No opaque pixels in ${itemId}.`);
  return [...samples.values()];
}

function chooseSwatch(itemId: string, used: ReadonlySet<string>): Sample {
  const samples = samplesFor(itemId);
  const preferred = priorityPixel[itemId];
  // Group nearby pixels in OKLab. Favour the painted material over
  // transparent edges and very dark shadows without discarding neutral icons.
  const buckets = new Map<string, { weight: number; light: number; a: number; b: number }>();
  for (const { lab, weight } of samples) {
    const chroma = Math.hypot(lab.a, lab.b);
    const signal = weight * (.38 + .62 * lab.light) * (1 + Math.min(chroma, .16) * 3);
    const key = `${Math.round(lab.light / .18)}:${Math.round(lab.a / .055)}:${Math.round(lab.b / .055)}`;
    const bucket = buckets.get(key) ?? { weight: 0, light: 0, a: 0, b: 0 };
    bucket.weight += signal;
    bucket.light += lab.light * signal;
    bucket.a += lab.a * signal;
    bucket.b += lab.b * signal;
    buckets.set(key, bucket);
  }

  const dominant = [...buckets.values()].reduce((best, next) => next.weight > best.weight ? next : best);
  const target = preferred ? toLab(unhex(preferred)) : {
    light: dominant.light / dominant.weight, a: dominant.a / dominant.weight, b: dominant.b / dominant.weight,
  };
  const ordered = samples.sort((a, b) => distance(a.lab, target) - distance(b.lab, target));
  const available = ordered.find((sample) => !used.has(sample.hex));
  if (!available) throw new Error(`No unused sampled colour in ${itemId}.`);
  return available;
}

const minInkLuminance = Math.max(...darkSurfaces.map((surface) => (luminance(unhex(surface)) + .05) * 4.6 - .05));

function chooseInk(swatch: Sample, used: ReadonlySet<string>): string {
  if (luminance(swatch.rgb) >= minInkLuminance && !used.has(swatch.hex)) return swatch.hex;

  for (let light = swatch.lab.light; light <= .995; light += .003) {
    for (const saturation of [1, .96, .90, .82, .70, .55, .38, .2, 0]) {
      const rgb = fromLab({ light, a: swatch.lab.a * saturation, b: swatch.lab.b * saturation });
      if (!rgb || luminance(rgb) < minInkLuminance) continue;
      const ink = hex(rgb);
      if (!used.has(ink)) return ink;
    }
  }
  throw new Error(`No contrasting route ink for ${swatch.hex}.`);
}

const swatches = new Set<string>();
const inks = new Set<string>();
const palette: Record<string, { swatch: string; ink: string }> = {};
const items = [...gameData.items].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
for (const { id } of items) {
  const swatch = chooseSwatch(id, swatches);
  const ink = chooseInk(swatch, inks);
  palette[id] = { swatch: swatch.hex, ink };
  swatches.add(swatch.hex);
  inks.add(ink);
}
writeFileSync(output, JSON.stringify(palette, null, 2) + "\n");
console.log(`Wrote icon swatches and route ink for ${items.length} materials.`);
