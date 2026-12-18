// Colour judgement of the pre-flight's filament mapping (AP-23, to-do `preflight-colour-hue-matching`). Pure.
//
// The colour a file asks for is chosen for the look only: it changes nothing about the print. So the mapping does
// not ask whether two colours are equal but whether a person would call them the same colour – a light and a dark
// green are the same, blue against white is not. `compareColors` answers in three classes:
//   - `same`: the same colour family (a light and a dark green, two slightly different whites, the slicer's colour
//     of a filament against the one the AMS reports for the spool);
//   - `different`: a strong deviation (blue against white, red against green, black against white);
//   - `unknown`: one side has no colour.
//
// How: sRGB → OKLab (2020; the matrices below are the colour space's published definition). The lightness is
// OKLab's L with the toe of Okhsl (`L_r`, published with OKLab's Okhsv/Okhsl colour pickers), which follows CIE L*
// near black, where plain L makes the AMS's black `#161616` look far from `#000000`. Then:
//   1. Colours closer than `NEAR_DISTANCE` are the same, whatever else (also across a family border).
//   2. A colour with less chroma than `NEUTRAL_CHROMA` has no hue a person names (white, grey, black, ivory). When
//      one side is neutral, the two are the same while their lightness differs by less than `NEUTRAL_LIGHTNESS`
//      and the other side has no more hue than a tint (`TINT_CHROMA` beyond neutral), weighed together in one
//      ellipse: cream or a pale pastel against white, a blue-black against black.
//   3. Two colours with a hue are the same when they fall into the same hue family (`HUE_FAMILIES` on OKLab's hue
//      angle); lightness and chroma do not count, except that a dark or greyish orange or yellow is brown.
// Transparent filament: a colour that is (almost) fully transparent (alpha up to `CLEAR_ALPHA_MAX`) has no
// colour of its own and is judged as the lightest neutral, i.e. like white; a translucent colour with more alpha
// is judged by its RGB (a translucent red is red). Metallic and silk finishes are not in the value: a silk gold
// given as `#D4AF37` is judged as that yellow.
//
// No dependency: the conversion is a dozen lines, and the judgement on top is ours either way.

export const COLOR_JUDGEMENTS = ['same', 'different', 'unknown'] as const;
export type ColorJudgement = (typeof COLOR_JUDGEMENTS)[number];

export type ColorComparison = {
  judgement: ColorJudgement;
  /** Perceptual distance (OKLab with the toe lightness, 0 = equal, 1 = black against white); `null` if unknown. */
  distance: number | null;
};

/**
 * Closer than this, two colours are the same in any case. In OKLab, 0.02 is about one just noticeable difference
 * (the value CSS Color 4 uses for its gamut mapping); 0.05 is two to three of them: no person names two such
 * colours differently, even when they fall on two sides of a family border.
 */
export const NEAR_DISTANCE = 0.05;

/**
 * Below this chroma a colour has no hue a person names: white, grey and black, and the tinted whites a filament
 * maker calls white (ivory 0.020, natural `#F2EFE6` 0.012, beige 0.033) or the blackest browns and blues.
 */
export const NEUTRAL_CHROMA = 0.035;

/**
 * Two neutrals are the same up to this difference of (toe) lightness, about ΔL* 18: black against the AMS's black
 * `#161616` (0.10) and white against light grey `#D3D3D3` (0.16) are the same; white against silver `#C0C0C0`
 * (0.22), black against dark grey `#333333` (0.22) and grey against black or white are not.
 */
export const NEUTRAL_LIGHTNESS = 0.18;

/**
 * Against a neutral, how much chroma beyond `NEUTRAL_CHROMA` a colour may have and still be a shade of it, at
 * equal lightness (less with a lightness difference: one ellipse with `NEUTRAL_LIGHTNESS`). Cream `#FFFDD0`, a pale
 * pink `#FFD1DC` against white and a blue-black `#0A1931` against black stay inside; pink `#FFC0CB`, baby blue
 * `#89CFF0` and navy `#1B2A4A` are other colours.
 */
export const TINT_CHROMA = 0.035;

/**
 * Alpha up to this (of 255, about 12 % opacity): the filament is clear and its RGB says nothing about the look,
 * so it is judged as colourless (like white). `00000000` is not clear but no colour at all (see `parseColor`).
 */
export const CLEAR_ALPHA_MAX = 0x20;

/** An orange or yellow darker than this toe lightness is brown (sienna 0.45, olive `#808000` 0.51). */
export const BROWN_LIGHTNESS = 0.53;
/** An orange with less chroma than this is brown as well: tan `#D2B48C` 0.064, wood or camel `#C19A6B` 0.078. */
export const BROWN_CHROMA = 0.09;

type HueFamily = 'pink' | 'red' | 'orange' | 'yellow' | 'green' | 'teal' | 'blue' | 'purple' | 'brown';
type Family = HueFamily | 'neutral';

/**
 * Hue families on OKLab's hue angle in degrees, each from its start to the next one's; pink runs on past 360° to
 * the start of red. Placed by named colours: crimson 20° and red 29° are red, `#FF6A13` 44° and `#FFAA00` 73° orange,
 * gold 95° and yellow 110° yellow, greens 140–155°, teal and turquoise 185–200°, sky blue 226° to navy 264° blue,
 * violet 285° to magenta 328° purple, hot pink 352° to raspberry 10° pink.
 */
export const HUE_FAMILIES: readonly { family: HueFamily; from: number }[] = [
  { family: 'red', from: 15 },
  { family: 'orange', from: 38 },
  { family: 'yellow', from: 80 },
  { family: 'green', from: 120 },
  { family: 'teal', from: 165 },
  { family: 'blue', from: 215 },
  { family: 'purple', from: 280 },
  { family: 'pink', from: 340 },
];

export type Rgba = { r: number; g: number; b: number; alpha: number };

/**
 * Parses `RRGGBB` or `RRGGBBAA` (`#` optional, any case; alpha 255 when absent). `null` for anything else and for
 * `00000000`: fully transparent black is the printer protocol's value for a slot without a colour, never a
 * filament's colour.
 */
export function parseColor(hex: string | null | undefined): Rgba | null {
  if (typeof hex !== 'string') return null;
  const clean = hex.trim().replace(/^#/, '').toUpperCase();
  if (!/^[0-9A-F]{6}([0-9A-F]{2})?$/.test(clean) || clean === '00000000') return null;
  const byte = (at: number) => Number.parseInt(clean.slice(at, at + 2), 16);
  return { r: byte(0), g: byte(2), b: byte(4), alpha: clean.length === 8 ? byte(6) : 255 };
}

type Perceptual = { lightness: number; a: number; b: number; chroma: number; hue: number };

const COLOURLESS: Perceptual = { lightness: 1, a: 0, b: 0, chroma: 0, hue: 0 };

function linear(channel: number): number {
  const c = channel / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** OKLab of an sRGB colour, with the toe lightness `L_r` in place of L, plus chroma and hue (degrees, 0–360). */
function perceptual(color: Rgba): Perceptual {
  if (color.alpha <= CLEAR_ALPHA_MAX) return COLOURLESS;
  const r = linear(color.r);
  const g = linear(color.g);
  const b = linear(color.b);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const okA = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const okB = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  // The toe of Okhsl: k1 = 0.206, k2 = 0.03, k3 = (1 + k1) / (1 + k2).
  const k1 = 0.206;
  const k2 = 0.03;
  const k3 = (1 + k1) / (1 + k2);
  const lightness = (k3 * L - k1 + Math.sqrt((k3 * L - k1) ** 2 + 4 * k2 * k3 * L)) / 2;
  const hue = (Math.atan2(okB, okA) * 180) / Math.PI;
  return { lightness, a: okA, b: okB, chroma: Math.hypot(okA, okB), hue: hue < 0 ? hue + 360 : hue };
}

function family(color: Perceptual): Family {
  if (color.chroma < NEUTRAL_CHROMA) return 'neutral';
  let byHue: HueFamily = 'pink';
  for (const { family: name, from } of HUE_FAMILIES) if (color.hue >= from) byHue = name;
  const brown =
    (byHue === 'orange' || byHue === 'yellow') &&
    (color.lightness < BROWN_LIGHTNESS || (byHue === 'orange' && color.chroma < BROWN_CHROMA));
  return brown ? 'brown' : byHue;
}

function judge(x: Perceptual, y: Perceptual, distance: number): 'same' | 'different' {
  if (distance <= NEAR_DISTANCE) return 'same';
  const fx = family(x);
  const fy = family(y);
  if (fx === 'neutral' || fy === 'neutral') {
    const lightness = (x.lightness - y.lightness) / NEUTRAL_LIGHTNESS;
    const tint = Math.max(0, Math.max(x.chroma, y.chroma) - NEUTRAL_CHROMA) / TINT_CHROMA;
    return lightness ** 2 + tint ** 2 <= 1 ? 'same' : 'different';
  }
  return fx === fy ? 'same' : 'different';
}

/** Whether two colours (`RRGGBB` or `RRGGBBAA`, `#` optional) are the same to a person; symmetric. */
export function compareColors(x: string | null | undefined, y: string | null | undefined): ColorComparison {
  const cx = parseColor(x);
  const cy = parseColor(y);
  if (cx === null || cy === null) return { judgement: 'unknown', distance: null };
  const px = perceptual(cx);
  const py = perceptual(cy);
  const distance = Math.hypot(px.lightness - py.lightness, px.a - py.a, px.b - py.b);
  return { judgement: judge(px, py, distance), distance };
}
