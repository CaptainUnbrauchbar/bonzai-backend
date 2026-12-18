import { describe, expect, it } from 'vitest';
import {
  CLEAR_ALPHA_MAX,
  colorLabel,
  compareColors,
  parseColor,
  type ColorJudgement,
} from '../../src/services/preflight/color.ts';

// The specification of the colour judgement (to-do `preflight-colour-hue-matching`): how a person names two filament
// colours. `same` lets the mapping pick a slot by itself, `similar` is no warning but never picked among several,
// `different` is warned about. Each pair is checked in both orders.
//
// The colours are real ones, cited by maker, line and name:
//   - Bambu Lab: Bambu Studio's filament colour table (resources/profiles/BBL/filament/filaments_color_codes.json in
//     the BambuStudio repository; the hex values as facts, no code). Lines PLA Basic, Matte, Silk, Silk+, Lite,
//     Translucent, PETG HF, PETG Basic, PETG Translucent, PC;
//   - third-party lines: SpoolmanDB (MIT; filaments/prusament.json, polymaker.json, esun.json, elegoo.json,
//     sunlu.json);
//   - the AMS's own reports in test/fixtures/printer (`161616FF`, `FFFFFFFF`, `FFAA00FF`);
//   - the slicer's defaults: OrcaSlicer's default filament colour `#F2754E` (src/libslic3r/PrintConfig.cpp,
//     `filament_colour`), the pure colours a person types (`#FF0000`), and `#000000` for a clear slot, which OrcaSlicer
//     writes when it syncs the AMS: read from its source (src/slic3r/GUI/Plater.cpp writes the colour without its
//     alpha; main branch, 2026-12-18), not yet seen in a sliced file (to-do `threemf-real-fixtures`).
// The review of pull request 77 named the pairs of its first block: each is a fixed point here.
const PAIRS: readonly [string | null, string | null, ColorJudgement, string][] = [
  // The review's pairs (first the colour, then what a person says)
  ['#FF0000', '#F7ADA6', 'different', 'red against PLA Silk+ Pink: a pale red is pink'],
  ['#8B0000', '#F7ADA6', 'different', 'dark red against PLA Silk+ Pink'],
  ['#FF0000', '#FFC0CB', 'different', 'red against pink'],
  ['#D02727', '#BA9594', 'different', 'PLA Silk+ Candy Red against Silk+ Rose Gold, a dusty pink'],
  ['#F9DFB9', '#4D3324', 'different', 'PETG HF Cream against PLA Matte Dark Chocolate: cream is no brown'],
  ['#F9DFB9', '#FFFFFF', 'similar', 'PETG HF Cream against white: an off-white'],
  ['#FFFFFF', '#B9D9EB', 'different', 'white against a baby blue'],
  ['#5B6579', '#6F5034', 'different', 'PLA Basic Blue Gray against Cocoa Brown'],
  ['#9D432C', '#C12E1F', 'different', 'PLA Basic Brown against Red'],
  ['#9D432C', '#6F5034', 'same', 'PLA Basic Brown and Cocoa Brown'],
  ['#FFB549', '#FF671F', 'similar', 'PLA Lite Sunflower Yellow against Orange: neighbours, never picked'],
  ['#FFB549', '#FEC600', 'same', 'the Sunflower Yellows of PLA Lite and PLA Basic'],
  ['#BECF00', '#F4EE2A', 'similar', 'PLA Basic Bright Green, a lime, against Yellow'],
  ['#BECF00', '#00AE42', 'similar', 'PLA Basic Bright Green, a lime, against Bambu Green'],
  ['#000000', '#2B2B2B', 'same', 'black and a near black: the dark neutrals are one group'],
  ['#161616', '#3D3E3D', 'same', "the AMS's black and a galaxy black: one spool"],
  ['#A3D8E1', '#56B7E6', 'same', 'PLA Matte Ice Blue and Sky Blue'],
  ['#034638', '#009639', 'similar', 'PETG Basic Pine Green and Green'],
  ['#8E9089', '#545454', 'similar', 'PLA Basic Gray and Dark Gray'],
  ['#8B4513', '#ECC3B2', 'different', 'saddle brown against PLA Lite Matte Beige'],
  ['#808080', '#68724D', 'different', 'grey against PLA Matte Dark Green, an olive'],

  // The owner's examples: green on green is fine, blue against white is not
  ['#00AE42', '#3F8E43', 'same', 'Bambu Green and PLA Basic Mistletoe Green'],
  [
    '#00AE42',
    '#1F6C3F',
    'similar',
    'Bambu Green and a dark green: no warning, but never picked among several',
  ],
  ['#0000FF', '#FFFFFF', 'different', 'sliced blue, the slot is white'],
  ['#0A2989', '#FFFFFFFF', 'different', 'PLA Basic Blue against Jade White as the AMS reports it'],

  // One name across makers: same, or similar when the shade is far
  ['#000000', '#161616FF', 'same', "PLA Basic Black against the AMS's report for a black spool"],
  ['#000000', '#24292A', 'same', 'Black and Prusament Jet Black'],
  ['#000000', '#3D3E3C', 'same', 'Black and Prusament Prusa Galaxy Black'],
  ['#000000', '#101820', 'same', 'Black and Polymaker PolyLite PETG Black'],
  ['#FFFFFF', '#E2DEDB', 'same', 'Jade White and Polymaker PolyLite White'],
  ['#FFFFFF', '#E6EAED', 'same', 'Jade White and Prusament Pristine White'],
  ['#FFFFFF', '#E8E6D0', 'same', 'Jade White and Polymaker PolyLite Natural'],
  ['#FFFFFF', '#F7E6DE', 'same', 'Jade White and PLA Basic Beige, an off-white'],
  ['#FFFFFF', '#D9D4C4', 'similar', 'Jade White and Prusament Vanilla White, a light grey to the eye'],
  ['#FFFFFF', '#CBC6B8', 'similar', 'Jade White and PLA Matte Bone White'],
  ['#C12E1F', '#E72F1D', 'same', 'PLA Basic Red and Polymaker PolyLite Red'],
  ['#C12E1F', '#D03036', 'same', 'PLA Basic Red and Prusament Lipstick Red'],
  ['#C12E1F', '#EA140E', 'same', 'PLA Basic Red and Elegoo Red'],
  ['#C12E1F', '#8D091E', 'same', 'PLA Basic Red and eSun Fire Engine Red'],
  ['#FF6A13', '#FE6E31', 'same', 'PLA Basic Orange and Prusament Prusa Orange'],
  ['#FF6A13', '#F67405', 'same', 'PLA Basic Orange and Polymaker PolyLite Orange'],
  ['#FF6A13', '#FDA42E', 'similar', 'PLA Basic Orange and eSun Orange, an amber'],
  ['#F4EE2A', '#F6D701', 'same', 'PLA Basic Yellow and Elegoo Yellow'],
  ['#F4EE2A', '#EFD006', 'same', 'PLA Basic Yellow and Prusament Pineapple Yellow'],
  ['#F4EE2A', '#F3B400', 'similar', 'PLA Basic Yellow and Polymaker PolyLite Yellow, an amber yellow'],
  ['#00AE42', '#06924D', 'same', 'Bambu Green and Polymaker PolyLite Green'],
  ['#00AE42', '#1DAA27', 'same', 'Bambu Green and Sunlu PETG Green'],
  ['#00AE42', '#70A640', 'similar', 'Bambu Green and Prusament Simply Green, a lime green'],
  ['#0A2989', '#1729AB', 'same', 'PLA Basic Blue and Sunlu PETG Klein Blue'],
  ['#0A2989', '#003776', 'same', 'PLA Basic Blue and Polymaker PolyLite Blue'],
  ['#0A2989', '#0066D9', 'similar', 'PLA Basic Blue and Polymaker PolyLite Azure Blue'],
  ['#8E9089', '#8C9099', 'same', 'PLA Basic Gray and Polymaker PolyLite Grey'],
  ['#8E9089', '#999A9F', 'same', 'PLA Basic Gray and Prusament Galaxy Silver'],
  ['#5E43B7', '#6C47B2', 'same', 'PLA Basic Purple and Polymaker PolyLite Purple'],
  ['#F55A74', '#F2306E', 'same', 'PLA Basic Pink and Polymaker PolyLite Pink'],
  ['#F55A74', '#F7ADA6', 'similar', 'PLA Basic Pink and Silk+ Pink, a pale pink'],
  ['#6F5034', '#634432', 'same', 'PLA Basic Cocoa Brown and eSun Brown'],
  ['#9D432C', '#55331A', 'similar', 'PLA Basic Brown and Polymaker PolyLite Brown, much darker'],
  ['#F9DFB9', '#E5C8A2', 'same', 'PETG HF Cream and Polymaker PolyLite Cream'],
  ['#00B1B7', '#4CC0C7', 'same', 'PLA Basic Turquoise and Polymaker PolyLite Teal'],
  ['#BA9594', '#F55A74', 'similar', 'Silk+ Rose Gold and PLA Basic Pink: a dusty pink is not the vivid one'],
  ['#688197', '#0086D6', 'similar', 'PETG Basic Misty Blue and PLA Basic Cyan: muted against vivid'],

  // Strong deviations
  ['#000000', '#FFFFFF', 'different', 'black against white'],
  ['#FFFFFF', '#8E9089', 'different', 'white against PLA Basic Gray'],
  ['#000000', '#757575', 'different', 'black against PLA Matte Nardo Gray'],
  ['#C12E1F', '#00AE42', 'different', 'red against green'],
  ['#C12E1F', '#FF6A13', 'different', 'red against orange'],
  ['#F55A74', '#FF6A13', 'different', 'pink against orange'],
  ['#0A2989', '#5E43B7', 'different', 'blue against purple'],
  ['#FFFFFF', '#F9C1BD', 'different', 'white against PETG Translucent Pink'],
  ['#A6A9AA', '#BA9594', 'different', 'PLA Basic Silver against Silk+ Rose Gold'],
  [
    '#8E9089',
    '#536782',
    'different',
    'PLA Basic Gray against eSun Grey, which its maker gives as a blue grey',
  ],
  ['#F7E6DE', '#C6AD74', 'different', 'PLA Basic Beige against Polymaker PolyLite Beige, a khaki'],

  // Neutrals of two names, neighbouring names, a cast
  ['#000000', '#545454', 'similar', 'black and PLA Basic Dark Gray'],
  ['#FFFFFF', '#D1D3D5', 'similar', 'white and PLA Basic Light Gray'],
  ['#FFFFFF', '#ADB1B2', 'similar', 'white and PETG HF Gray, a light grey'],
  ['#5B6579', '#688197', 'similar', 'PLA Basic Blue Gray and PETG Basic Misty Blue: a cast of the same hue'],
  ['#00B1B7', '#0086D6', 'similar', 'PLA Basic Turquoise and Cyan'],
  ['#00B1B7', '#00AE42', 'similar', 'PLA Basic Turquoise and Bambu Green'],
  ['#FF9016', '#FFAA00FF', 'similar', 'PLA Basic Pumpkin Orange and the amber an AMS reports'],
  ['#FF6A13', '#FFAA00FF', 'similar', 'PLA Basic Orange and the amber an AMS reports'],

  // The slicer's defaults and typed colours
  ['#F2754E', '#FF6A13', 'same', "OrcaSlicer's default filament colour is an orange"],
  ['#F2754E', '#C12E1F', 'different', "OrcaSlicer's default against PLA Basic Red"],
  ['#F2754E', '#FFFFFF', 'different', "OrcaSlicer's default against white"],
  ['#FF0000', '#C12E1F', 'same', 'a typed red against PLA Basic Red'],
  ['#0000FF', '#0056B8', 'same', 'a typed blue against PLA Basic Cobalt Blue'],
  ['#0000FF', '#0A2989', 'similar', 'a typed blue against PLA Basic Blue: far more saturated'],
  ['#00FF00', '#00AE42', 'similar', 'a typed green against Bambu Green'],
  ['#FFFF00', '#F4EE2A', 'same', 'a typed yellow against PLA Basic Yellow'],
  ['#808080', '#8E9089', 'same', 'a typed grey against PLA Basic Gray'],

  // Clear and translucent filament
  ['#00000000', '#00000000', 'same', 'two clear: PETG Translucent Clear, PC Transparent'],
  ['#000000', '#00000000', 'same', "OrcaSlicer's colour for a clear slot it synced, against the slot"],
  ['#000000FF', '#00000000', 'different', 'opaque black against clear, both with an alpha'],
  ['#FFFFFF', '#00000000', 'similar', 'white against clear'],
  ['#E9E9E7', '#00000000', 'similar', 'Elegoo Translucent, given as a light grey, against clear'],
  ['#0A2989', '#00000000', 'different', 'blue against clear'],
  ['#FFFFFF10', '#00000000', 'same', 'every alpha up to CLEAR_ALPHA_MAX is clear'],
  ['#FF911A80', '#FF911A', 'same', 'PETG Translucent Orange against its own RGB'],
  ['#FF911A80', '#FF6A13', 'same', 'PETG Translucent Orange against PLA Basic Orange'],
  ['#0047BB80', '#0056B8', 'same', 'PLA Translucent Blue against PLA Basic Cobalt Blue'],

  // No colour
  [null, '#FFFFFF', 'unknown', 'no colour in the file'],
  ['#FFFFFF', null, 'unknown', 'a slot without a colour'],
  ['#FFFFFF', 'white', 'unknown', 'not a colour value'],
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
    const near = compareColors('#00AE42', '#3F8E43').distance as number;
    const far = compareColors('#00AE42', '#1F6C3F').distance as number;
    expect(near).toBeLessThan(far);
  });

  it("keeps the primaries of Bambu's PLA Basic line apart: every pair of them is a strong deviation", () => {
    const basic = ['#FFFFFF', '#000000', '#C12E1F', '#FF6A13', '#F4EE2A', '#00AE42', '#0A2989', '#5E43B7'];
    for (const x of basic) {
      for (const y of basic) {
        if (x !== y) expect(compareColors(x, y).judgement, `${x} ${y}`).toBe('different');
      }
    }
  });
});

describe('parseColor and colorLabel', () => {
  it('reads RRGGBB and RRGGBBAA with or without # in any case', () => {
    expect(parseColor('#ff8000')).toEqual({ r: 255, g: 128, b: 0, alpha: 255 });
    expect(parseColor('FF800080')).toEqual({ r: 255, g: 128, b: 0, alpha: 128 });
    expect(parseColor(' #FFFFFF00 ')).toEqual({ r: 255, g: 255, b: 255, alpha: 0 });
  });

  it("reads 00000000 as Bambu's clear filament, not as no colour", () => {
    expect(parseColor('00000000')).toEqual({ r: 0, g: 0, b: 0, alpha: 0 });
  });

  it('refuses anything else', () => {
    for (const value of [null, undefined, '', 'white', '#FFF', '#FFFFFFF', '#GGGGGG']) {
      expect(parseColor(value)).toBeNull();
    }
  });

  it('judges a colour up to CLEAR_ALPHA_MAX as clear and one above it by its RGB', () => {
    const alpha = (a: number) => a.toString(16).toUpperCase().padStart(2, '0');
    expect(compareColors(`#0000FF${alpha(CLEAR_ALPHA_MAX)}`, '#00000000').judgement).toBe('same');
    expect(compareColors(`#0000FF${alpha(CLEAR_ALPHA_MAX + 1)}`, '#00000000').judgement).toBe('different');
  });

  it('shows the alpha only when a colour is not opaque, so clear never reads as black', () => {
    expect(colorLabel('00000000')).toBe('#00000000');
    expect(colorLabel('#FF911A80')).toBe('#FF911A80');
    expect(colorLabel('161616FF')).toBe('#161616');
    expect(colorLabel('#00ae42')).toBe('#00AE42');
    expect(colorLabel('white')).toBeNull();
  });
});
