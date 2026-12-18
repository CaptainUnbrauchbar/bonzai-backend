import { describe, expect, it } from 'vitest';
import {
  CLEAR_ALPHA_MAX,
  compareColors,
  parseColor,
  type ColorJudgement,
} from '../../src/services/preflight/color.ts';

// The specification of the colour judgement (to-do `preflight-colour-hue-matching`): how a person sees two filament
// colours. The owner's two examples are fixed points: green on green is `same`, blue against white is `different`.
// Each pair is checked in both orders.
const PAIRS: readonly [string | null, string | null, ColorJudgement, string][] = [
  // The owner's fixed points
  ['#00AE42', '#1F6C3F', 'same', 'green on green (Bambu green, a dark green)'],
  ['#90EE90', '#006400', 'same', 'a light and a dark green'],
  ['#0000FF', '#FFFFFF', 'different', 'sliced blue, the slot is white'],
  ['#0A2CA5', '#FFFFFFFF', 'different', 'a dark blue against white'],

  // Black, white and grey have no hue: judged by lightness
  ['#000000', '#161616FF', 'same', "the slicer's black against the black the AMS reports for a Bambu spool"],
  ['#FFFFFF', '#F5F5F5', 'same', 'two slightly different whites'],
  ['#FFFFFF', '#FAFAFAFF', 'same', 'two slightly different whites, one with alpha'],
  ['#FFFFFF', '#D1D3D5', 'same', 'white and light grey'],
  ['#000000', '#222222', 'same', 'black and charcoal'],
  ['#8E9089', '#A6A9AA', 'same', 'grey and a lighter grey'],
  ['#000000', '#FFFFFF', 'different', 'black against white'],
  ['#FFFFFF', '#C0C0C0', 'different', 'white against silver'],
  ['#000000', '#333333', 'different', 'black against dark grey'],
  ['#808080', '#FFFFFF', 'different', 'grey against white'],
  ['#808080', '#000000', 'different', 'grey against black'],

  // Tinted whites, pale pastels, blackish colours
  ['#FFFFFF', '#FFFFF0', 'same', 'white and ivory'],
  ['#FFFFFF', '#F2EFE6', 'same', 'white and natural'],
  ['#FFFFFF', '#FFFDD0', 'same', 'white and cream'],
  ['#FFFFFF', '#FFE4E1', 'same', 'white and a very pale pink'],
  ['#FFFFFF', '#FFD1DC', 'same', 'white and a pale pastel pink: a shade, no strong deviation'],
  ['#FFFFFF', '#FFC0CB', 'different', 'white against pink'],
  ['#FFFFFF', '#89CFF0', 'different', 'white against baby blue'],
  ['#FFFFFF', '#FFFF00', 'different', 'white against yellow'],
  ['#000000', '#0A1931', 'same', 'black and a navy so dark it reads as black'],
  ['#000000', '#1B2A4A', 'different', 'black against navy'],
  ['#000000', '#000080', 'different', 'black against a bright navy'],
  ['#000000', '#2C1B10', 'same', 'black and a blackish brown'],

  // Transparent and natural filament
  ['#FFFFFF00', '#FFFFFF', 'same', 'clear against white'],
  ['#FFFFFF00', '#F2EFE6', 'same', 'clear against natural'],
  ['#00000010', '#FFFFFF', 'same', 'clear (its RGB says nothing) against white'],
  ['#FFFFFF00', '#000000', 'different', 'clear against black'],
  ['#FFFFFF00', '#0000FF', 'different', 'clear against blue'],
  ['#FF000080', '#FF0000', 'same', 'translucent red against red'],
  ['#0000FF80', '#FFFFFF', 'different', 'translucent blue against white'],

  // Neighbouring hues
  ['#FF6A13', '#FCE300', 'different', 'orange against yellow'],
  ['#FFA500', '#FFD700', 'different', 'orange against gold yellow'],
  ['#FF6A13', '#FFAA00', 'same', 'a red-orange and an amber orange'],
  ['#FFAA00', '#FFB800', 'same', 'two near colours on either side of the orange-yellow border'],
  ['#FFFF00', '#FFD700', 'same', 'yellow and gold yellow'],
  ['#FFFF00', '#FCE300', 'same', 'two yellows'],
  ['#FF0000', '#FF6A13', 'different', 'red against orange'],
  ['#FF0000', '#FF69B4', 'different', 'red against hot pink'],
  ['#FF0000', '#E91E63', 'different', 'red against raspberry pink'],
  ['#FF0000', '#FFC0CB', 'different', 'red against light pink'],
  ['#FF0000', '#8B0000', 'same', 'red and dark red'],
  ['#FF0000', '#DC143C', 'same', 'red and crimson'],
  ['#FF69B4', '#FFC0CB', 'same', 'hot pink and light pink'],
  ['#008080', '#00AE42', 'different', 'teal against green'],
  ['#008080', '#0A2CA5', 'different', 'teal against blue'],
  ['#008080', '#0086D6', 'different', 'teal against cyan blue'],
  ['#008080', '#40E0D0', 'same', 'teal and turquoise'],
  ['#87CEEB', '#000080', 'same', 'sky blue and navy'],
  ['#8E44AD', '#0A2CA5', 'different', 'purple against blue'],
  ['#8E44AD', '#FF69B4', 'different', 'purple against pink'],
  ['#FF00FF', '#800080', 'same', 'magenta and purple'],
  ['#8B4513', '#FF6A13', 'different', 'brown against orange'],
  ['#D2B48C', '#FFA500', 'different', 'tan against orange'],
  ['#C19A6B', '#FFA500', 'different', 'wood colour against orange'],
  ['#8B4513', '#D2B48C', 'same', 'brown and tan'],
  ['#808000', '#FFFF00', 'different', 'olive against yellow'],
  ['#00AE42', '#0000FF', 'different', 'green against blue'],
  ['#FF0000', '#00AE42', 'different', 'red against green'],

  // Metallic and silk variants, given as plain RGB
  ['#C0C0C0', '#D1D3D5', 'same', 'silk silver and light grey'],
  ['#C0C0C0', '#808080', 'different', 'silk silver against grey'],
  ['#D4AF37', '#FCE300', 'same', 'silk gold and yellow'],
  ['#D4AF37', '#FFD700', 'same', 'silk gold and gold'],
  ['#D4AF37', '#FF6A13', 'different', 'silk gold against orange'],
  ['#B87333', '#FF6A13', 'same', 'copper and orange'],

  // No colour on one side
  [null, '#FFFFFF', 'unknown', 'the file asks for no colour'],
  ['#FFFFFF', null, 'unknown', 'the slot reports no colour'],
  ['#FFFFFF', 'white', 'unknown', 'not a hex colour'],
  ['#000000', '#00000000', 'unknown', 'the protocol value for a slot without a colour'],
];

describe('compareColors (the table of pairs is the specification)', () => {
  it.each(PAIRS)('%s against %s is %s: %s', (x, y, judgement) => {
    expect(compareColors(x, y).judgement).toBe(judgement);
    expect(compareColors(y, x).judgement).toBe(judgement);
  });

  it('gives a symmetric distance of 0 for equal colours, 1 for black against white, null when unknown', () => {
    expect(compareColors('#00AE42', '00ae42FF').distance).toBe(0);
    expect(compareColors('#000000', '#FFFFFF').distance).toBeCloseTo(1, 6);
    expect(compareColors('#00AE42', '#1F6C3F').distance).toBeCloseTo(
      compareColors('#1F6C3F', '#00AE42').distance as number,
      12,
    );
    expect(compareColors('#00AE42', null).distance).toBeNull();
  });

  it('ranks a nearer shade of the same colour before a farther one', () => {
    const near = compareColors('#00AE42', '#3CB371').distance as number;
    const far = compareColors('#00AE42', '#1F6C3F').distance as number;
    expect(near).toBeLessThan(far);
  });
});

describe('parseColor', () => {
  it('reads RRGGBB and RRGGBBAA with or without # in any case', () => {
    expect(parseColor('#ff8000')).toEqual({ r: 255, g: 128, b: 0, alpha: 255 });
    expect(parseColor('FF800080')).toEqual({ r: 255, g: 128, b: 0, alpha: 128 });
    expect(parseColor(' #FFFFFF00 ')).toEqual({ r: 255, g: 255, b: 255, alpha: 0 });
  });

  it('refuses anything else and the protocol value for no colour', () => {
    for (const value of [
      null,
      undefined,
      '',
      'white',
      '#FFF',
      '#FFFFFFF',
      '#GGGGGG',
      '00000000',
      '#00000000',
    ]) {
      expect(parseColor(value)).toBeNull();
    }
    // Another fully transparent colour is clear filament, not "no colour".
    expect(parseColor('#00000001')?.alpha).toBe(1);
  });

  it('judges a colour up to CLEAR_ALPHA_MAX as clear and one above it by its RGB', () => {
    const alpha = (a: number) => a.toString(16).toUpperCase().padStart(2, '0');
    expect(compareColors(`#000000${alpha(CLEAR_ALPHA_MAX)}`, '#FFFFFF').judgement).toBe('same');
    expect(compareColors(`#000000${alpha(CLEAR_ALPHA_MAX + 1)}`, '#FFFFFF').judgement).toBe('different');
  });
});
