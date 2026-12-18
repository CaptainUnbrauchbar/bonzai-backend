// Colour judgement of the pre-flight's filament mapping (AP-23, to-do `preflight-colour-hue-matching`). Pure.
//
// The colour a file asks for is chosen for the look only: it changes nothing about the print. So the mapping does
// not ask whether two colours are equal but how a person would name them. `compareColors` answers in four classes:
//   - `same`: one colour to a person – the slicer's colour of a filament against the one the AMS reports for the
//     spool, two reds of two makers, a black and the AMS's black. Only `same` lets the mapping pick a slot by itself
//     among several;
//   - `similar`: related, but a person tells them apart – a light and a dark green, cream and white, sunflower yellow
//     and orange, dark grey and black. Not a strong deviation (no warning), but never picked among several;
//   - `different`: a strong deviation – blue against white, red against pink, grey against olive. Warned about;
//   - `unknown`: one side has no colour.
// When in doubt the judgement errs away from `same`: a slot picked silently in the wrong colour costs a print, a
// slot left for a person to choose costs a tap.
//
// How: sRGB → OKLab (2020; the matrices below are the colour space's published definition). The lightness is
// OKLab's L with the toe of Okhsl (`L_r`, published with OKLab's Okhsv/Okhsl colour pickers), which follows CIE L*
// near black, where plain L makes the AMS's black `#161616` look far from `#000000`. Distance is Euclidean over
// (L_r, a, b): 0 equal, 1 black against white. Each colour gets a name (`colourName`): a neutral by its lightness
// (black, grey, light grey, white), a colour by its hue, split by lightness and chroma where people use another word
// (a pale or dusty red is pink, a dark or dull orange is brown, a pale dull yellow is cream, a dark lime is green).
// Then:
//   1. An equal RGB is `same` (an alpha counts only when both colours give one: OrcaSlicer drops the alpha when it
//      takes a slot's colour, `#000000` for the AMS's clear `00000000`). Closer than `NEAR_DISTANCE` is `same` too.
//   2. The same name: `same` while closer than `PICK_DISTANCE` and neither chroma is more than `PICK_CHROMA_RATIO`
//      times the other (a dusty rose is not the vivid pink); all blacks are one group and `same` (the AMS reports
//      `#161616` for black, a maker's galaxy black is `#3D3E3C`). Farther: `similar`.
//   3. Two neutrals of two names: `similar` up to `NEUTRAL_SIMILAR_LIGHTNESS` of lightness, else `different`.
//   4. Two neighbouring names (`NEIGHBOURS`: cream and white, orange and yellow, lime and green, teal and blue, …):
//      `similar` up to `NEIGHBOUR_DISTANCE`, else `different`.
//   5. A muted colour against a neutral with a cast of the same hue (a misty blue against a blue grey): `similar`.
//   6. Anything else is `different`.
// Clear filament: Bambu's colour code for it is `00000000` (PETG Translucent Clear, PC Transparent, Support for
// PLA/PETG Nature in Bambu Studio's filament colour table); every alpha up to `CLEAR_ALPHA_MAX` is clear. Two clear
// colours are `same`; against white or light grey clear is `similar`, against anything else `different`. A
// translucent colour with more alpha is judged by its RGB (a translucent red is red). A slot without a colour is
// reported without one (`null`), never as `00000000` (the recordings in test/fixtures/printer: an empty tray has no
// colour field; a tray without a material says nothing). Metallic and silk finishes are not in the value: a silk
// gold given as `#E5B03D` is judged as that yellow.
//
// The constants are set against real filament colours: Bambu Studio's filament colour table and SpoolmanDB's
// colours of Prusament, Polymaker, eSun, Elegoo and Sunlu, against the slicer's defaults (test/preflight/color.test.ts
// names them). No dependency: the conversion is a dozen lines, and the judgement on top is ours either way.

export const COLOR_JUDGEMENTS = ['same', 'similar', 'different', 'unknown'] as const;
export type ColorJudgement = (typeof COLOR_JUDGEMENTS)[number];

export type ColorComparison = {
  judgement: ColorJudgement;
  /** Perceptual distance (OKLab with the toe lightness, 0 = equal, 1 = black against white); `null` if unknown. */
  distance: number | null;
};

/**
 * Closer than this, two colours are the same in any case. In OKLab, 0.02 is about one just noticeable difference
 * (the value CSS Color 4 uses for its gamut mapping); 0.05 is two to three of them: no person names two such
 * colours differently, even when they fall on two sides of a name's border.
 */
export const NEAR_DISTANCE = 0.05;

/**
 * Two colours of one name are `same` up to this distance: Bambu's red `#C12E1F` against Polymaker's `#E72F1D`
 * (0.09) or Prusament's Lipstick Red `#D03036` (0.04), Bambu green against Mistletoe Green `#3F8E43` (0.11). Farther
 * they are `similar`: Bambu green against Pine Green `#034638` (0.29), grey against dark grey (0.23).
 */
export const PICK_DISTANCE = 0.15;

/**
 * Two colours of one name are `same` only while neither chroma is more than this many times the other: a dusty
 * colour is not the vivid one (Rose Gold `#BA9594` against pink `#F55A74`, 4.2; Misty Blue `#688197` against cyan
 * `#0086D6`, 3.5), while Cocoa Brown `#6F5034` and Brown `#9D432C` (2.1) stay one brown.
 */
export const PICK_CHROMA_RATIO = 2.5;

/**
 * Below this chroma a colour has no hue a person names: white, grey and black, and the tinted whites a maker calls
 * white (ivory, natural `#E8E6D0`, Bambu's beige `#F7E6DE` at 0.022, Bone White `#CBC6B8`) or a blue grey `#5B6579`.
 */
export const NEUTRAL_CHROMA = 0.035;

/**
 * Lightness (L_r) borders of the neutral names: black below 0.30 (also a maker's galaxy black `#3D3E3C` at 0.27 and
 * Prusament's Jet Black `#24292A`), grey below 0.75 (dark grey `#545454` 0.36, silver `#A6A9AA` 0.69), light grey below
 * 0.88 (`#D1D3D5` 0.84, Bone White 0.80), white from there.
 */
export const NEUTRAL_BANDS = { black: 0.3, grey: 0.75, lightGrey: 0.88 } as const;

/**
 * Two neutrals of two names are `similar` up to this difference of lightness: black and dark grey `#545454` (0.36),
 * white and silver `#ADB1B2` (0.28); more is `different`: white against grey `#8E9089` (0.41), black against
 * `#757575` (0.49).
 */
export const NEUTRAL_SIMILAR_LIGHTNESS = 0.38;

/** Two neighbouring names are `similar` up to this distance (cream and white 0.11, lime and Bambu green 0.21). */
export const NEIGHBOUR_DISTANCE = 0.22;

/**
 * A neutral with at least this chroma has a cast (Blue Gray `#5B6579` 0.034): against a colour of less than
 * `MUTED_CHROMA` whose hue is within `CAST_HUE` degrees of the cast, it is `similar` (Misty Blue `#688197`).
 */
export const CAST_CHROMA = 0.015;
export const MUTED_CHROMA = 0.08;
export const CAST_HUE = 30;

/**
 * Alpha up to this (of 255, about 12 % opacity): the filament is clear and its RGB says nothing about the look.
 * Bambu's code for clear filament is `00000000`.
 */
export const CLEAR_ALPHA_MAX = 0x20;

type ColourName =
  | 'black'
  | 'grey'
  | 'lightGrey'
  | 'white'
  | 'clear'
  | 'red'
  | 'pink'
  | 'orange'
  | 'brown'
  | 'yellow'
  | 'cream'
  | 'lime'
  | 'green'
  | 'teal'
  | 'blue'
  | 'purple';

const NEUTRALS: ReadonlySet<ColourName> = new Set(['black', 'grey', 'lightGrey', 'white']);

/**
 * Hue sectors on OKLab's hue angle in degrees, each from its start to the next one's; pink runs on past 360° to the
 * start of red. Placed by real filament colours: Maroon Red 18° and Red 30° are red, Orange 44° and Pumpkin Orange
 * 59° orange, Sunflower Yellow 73–88° and Yellow 108° yellow, Bright Green 116° lime, Bambu green 147° and Pine Green
 * 173° green, Turquoise 199° teal, Ice Blue 209° to Reflex Blue 264° blue, Purple 289° to Lilac 302° purple, Hot
 * Pink 343° to Pink 14° pink.
 */
export const HUE_SECTORS: readonly { name: ColourName; from: number }[] = [
  { name: 'red', from: 15 },
  { name: 'orange', from: 36 },
  { name: 'yellow', from: 66 },
  { name: 'lime', from: 112 },
  { name: 'green', from: 135 },
  { name: 'teal', from: 176 },
  { name: 'blue', from: 205 },
  { name: 'purple', from: 280 },
  { name: 'pink', from: 340 },
];

/** Names whose colours blend into each other: `similar` when near enough (`NEIGHBOUR_DISTANCE`). */
const NEIGHBOURS: ReadonlySet<string> = new Set(
  (
    [
      ['white', 'cream'],
      ['lightGrey', 'cream'],
      ['cream', 'yellow'],
      ['cream', 'brown'],
      ['orange', 'yellow'],
      ['yellow', 'lime'],
      ['lime', 'green'],
      ['green', 'teal'],
      ['teal', 'blue'],
      ['clear', 'white'],
      ['clear', 'lightGrey'],
    ] as const
  ).map((pair) => [...pair].sort().join('|')),
);

export type Rgba = { r: number; g: number; b: number; alpha: number };

/** Parses `RRGGBB` or `RRGGBBAA` (`#` optional, any case; alpha 255 when absent). `null` for anything else. */
export function parseColor(hex: string | null | undefined): Rgba | null {
  const clean = cleanHex(hex);
  if (clean === null) return null;
  const byte = (at: number) => Number.parseInt(clean.slice(at, at + 2), 16);
  return { r: byte(0), g: byte(2), b: byte(4), alpha: clean.length === 8 ? byte(6) : 255 };
}

/** `RRGGBB` or `RRGGBBAA` upper case without `#`, or `null`. */
function cleanHex(hex: string | null | undefined): string | null {
  if (typeof hex !== 'string') return null;
  const clean = hex.trim().replace(/^#/, '').toUpperCase();
  return /^[0-9A-F]{6}([0-9A-F]{2})?$/.test(clean) ? clean : null;
}

/**
 * A colour as a person reads it: `#RRGGBB` when opaque (no alpha, or `FF`), `#RRGGBBAA` otherwise, so a clear
 * `#00000000` never reads as black `#000000`. `null` without a valid colour.
 */
export function colorLabel(hex: string | null | undefined): string | null {
  const clean = cleanHex(hex);
  if (clean === null) return null;
  return clean.length === 8 && !clean.endsWith('FF') ? `#${clean}` : `#${clean.slice(0, 6)}`;
}

type Perceptual = { lightness: number; a: number; b: number; chroma: number; hue: number; clear: boolean };

/** Clear filament: no colour of its own, placed at white for the distance. */
const CLEAR: Perceptual = { lightness: 1, a: 0, b: 0, chroma: 0, hue: 0, clear: true };

function linear(channel: number): number {
  const c = channel / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** OKLab of an sRGB colour, with the toe lightness `L_r` in place of L, plus chroma and hue (degrees, 0–360). */
function perceptual(color: Rgba): Perceptual {
  if (color.alpha <= CLEAR_ALPHA_MAX) return CLEAR;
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
  return {
    lightness,
    a: okA,
    b: okB,
    chroma: Math.hypot(okA, okB),
    hue: hue < 0 ? hue + 360 : hue,
    clear: false,
  };
}

function hueSector(hue: number): ColourName {
  let sector: ColourName = 'pink';
  for (const { name, from } of HUE_SECTORS) if (hue >= from) sector = name;
  return sector;
}

/**
 * The word a person uses for a colour. The splits inside a hue sector, by real filament colours:
 *   - pink sector: darker than 0.42 is red (wine, Matte Plum `#950051`);
 *   - red sector: lighter than 0.68 is pink (Silk+ Pink `#F7ADA6`, `#FFC0CB`); with less chroma than 0.10 it is
 *     dusty pink from 0.55 (Rose Gold `#BA9594`) and brown below; a red past 28° darker than 0.55 with less chroma than
 *     0.15 is brown (Bambu's Brown `#9D432C`, while Red `#C12E1F` has 0.19);
 *   - orange and yellow sectors: with less chroma than 0.09 it is cream from 0.75 (Cream `#F9DFB9`, Matte Beige
 *     `#ECC3B2`) and brown below (Cocoa Brown `#6F5034`, Caramel `#AE835B`); darker than 0.55 with less chroma than
 *     0.15 brown too (Peanut Brown `#875718`, saddle brown `#8B4513`);
 *   - lime sector: darker than 0.55 is green (olive, Forest Green `#39541A`, Matte Dark Green `#68724D`).
 */
function colourName(color: Perceptual): ColourName {
  if (color.clear) return 'clear';
  if (color.chroma < NEUTRAL_CHROMA) {
    if (color.lightness < NEUTRAL_BANDS.black) return 'black';
    if (color.lightness < NEUTRAL_BANDS.grey) return 'grey';
    return color.lightness < NEUTRAL_BANDS.lightGrey ? 'lightGrey' : 'white';
  }
  const { lightness, chroma, hue } = color;
  const sector = hueSector(hue);
  switch (sector) {
    case 'pink':
      return lightness < 0.42 ? 'red' : 'pink';
    case 'red':
      if (lightness >= 0.68) return 'pink';
      if (chroma < 0.1) return lightness >= 0.55 ? 'pink' : 'brown';
      return hue >= 28 && lightness < 0.55 && chroma < 0.15 ? 'brown' : 'red';
    case 'orange':
    case 'yellow':
      if (chroma < 0.09) return lightness >= 0.75 ? 'cream' : 'brown';
      return lightness < 0.55 && chroma < 0.15 ? 'brown' : sector;
    case 'lime':
      return lightness < 0.55 ? 'green' : 'lime';
    default:
      return sector;
  }
}

function hueGap(x: number, y: number): number {
  const gap = Math.abs(x - y) % 360;
  return gap > 180 ? 360 - gap : gap;
}

/** Rules 2–6 of the header, for two colours of unequal RGB. */
function judge(x: Perceptual, y: Perceptual, distance: number): Exclude<ColorJudgement, 'unknown'> {
  if (distance <= NEAR_DISTANCE && x.clear === y.clear) return 'same';
  const nx = colourName(x);
  const ny = colourName(y);
  const lightness = Math.abs(x.lightness - y.lightness);
  if (nx === ny) {
    if (nx === 'black' || nx === 'clear') return 'same';
    const chromaOk =
      NEUTRALS.has(nx) || Math.max(x.chroma, y.chroma) <= PICK_CHROMA_RATIO * Math.min(x.chroma, y.chroma);
    return distance <= PICK_DISTANCE && chromaOk ? 'same' : 'similar';
  }
  if (NEUTRALS.has(nx) && NEUTRALS.has(ny)) {
    return lightness <= NEUTRAL_SIMILAR_LIGHTNESS ? 'similar' : 'different';
  }
  if (NEIGHBOURS.has([nx, ny].sort().join('|'))) {
    return distance <= NEIGHBOUR_DISTANCE ? 'similar' : 'different';
  }
  const [neutral, colour] = NEUTRALS.has(nx) ? [x, y] : NEUTRALS.has(ny) ? [y, x] : [null, null];
  const castOfHue =
    neutral !== null &&
    colour !== null &&
    !colour.clear &&
    neutral.chroma >= CAST_CHROMA &&
    colour.chroma < MUTED_CHROMA &&
    hueGap(neutral.hue, colour.hue) <= CAST_HUE &&
    lightness <= NEUTRAL_SIMILAR_LIGHTNESS;
  return castOfHue ? 'similar' : 'different';
}

/** How a person names two colours (`RRGGBB` or `RRGGBBAA`, `#` optional): see the header. Symmetric. */
export function compareColors(x: string | null | undefined, y: string | null | undefined): ColorComparison {
  const hx = cleanHex(x);
  const hy = cleanHex(y);
  const cx = parseColor(hx);
  const cy = parseColor(hy);
  if (hx === null || hy === null || cx === null || cy === null)
    return { judgement: 'unknown', distance: null };
  const px = perceptual(cx);
  const py = perceptual(cy);
  // Rule 1: an equal RGB, unless both give an alpha and only one of them is clear.
  const bothAlpha = hx.length === 8 && hy.length === 8;
  if (hx.slice(0, 6) === hy.slice(0, 6) && (!bothAlpha || px.clear === py.clear)) {
    return { judgement: 'same', distance: 0 };
  }
  const distance = Math.hypot(px.lightness - py.lightness, px.a - py.a, px.b - py.b);
  return { judgement: judge(px, py, distance), distance };
}
