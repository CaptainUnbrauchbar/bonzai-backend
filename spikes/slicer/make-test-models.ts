// Writes three binary STL test models for spike D (AP-05), all with overhangs that need supports:
//
//   node slicer/make-test-models.ts [out dir]
//
//   tee.stl       a column with a bar on top and a small foot: 36 triangles, quick
//   mushroom.stl  a 40 mm ball on a thin stem: about 160,000 triangles
//   bigball.stl   an 80 mm ball with a bumpy surface on a stem: about 800,000 triangles

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { run } from '../lib/cli.ts';

type Vec = [number, number, number];
type Tri = [Vec, Vec, Vec];

function box(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): Tri[] {
  // Corner i: x from bit 0, y from bit 1, z from bit 2
  const corner = (i: number): Vec => [i & 1 ? x1 : x0, i & 2 ? y1 : y0, i & 4 ? z1 : z0];
  const quads: [number, number, number, number][] = [
    [0, 2, 3, 1],
    [4, 5, 7, 6],
    [0, 1, 5, 4],
    [2, 6, 7, 3],
    [0, 4, 6, 2],
    [1, 3, 7, 5],
  ];
  return quads.flatMap(([a, b, c, d]): Tri[] => [
    [corner(a), corner(b), corner(c)],
    [corner(a), corner(c), corner(d)],
  ]);
}

function sphere(centre: Vec, radius: number, rings: number, bumps = 0): Tri[] {
  const point = (th: number, ph: number): Vec => {
    const r = radius * (1 + (bumps ? 0.04 * Math.sin(bumps * th) * Math.sin(bumps * ph) : 0));
    return [
      centre[0] + r * Math.sin(th) * Math.cos(ph),
      centre[1] + r * Math.sin(th) * Math.sin(ph),
      centre[2] + r * Math.cos(th),
    ];
  };
  const tris: Tri[] = [];
  for (let i = 0; i < rings; i++) {
    const th0 = (Math.PI * i) / rings;
    const th1 = (Math.PI * (i + 1)) / rings;
    for (let j = 0; j < 2 * rings; j++) {
      const ph0 = (Math.PI * j) / rings;
      const ph1 = (Math.PI * (j + 1)) / rings;
      const [a, b, c, d] = [point(th0, ph0), point(th1, ph0), point(th1, ph1), point(th0, ph1)];
      if (i > 0) tris.push([a, b, d]);
      if (i < rings - 1) tris.push([b, c, d]);
    }
  }
  return tris;
}

function stl(tris: Tri[]): Buffer {
  const buf = Buffer.alloc(84 + tris.length * 50);
  buf.writeUInt32LE(tris.length, 80);
  tris.forEach((tri, i) => {
    let offset = 84 + i * 50 + 12; // the normal stays zero: slicers compute it from the vertices
    for (const vertex of tri) for (const value of vertex) offset = buf.writeFloatLE(value, offset);
  });
  return buf;
}

async function main(): Promise<void> {
  const dir = process.argv[2] ?? '.';
  mkdirSync(dir, { recursive: true });
  const models: Record<string, Tri[]> = {
    'tee.stl': [...box(-5, -5, 0, 5, 5, 30), ...box(-20, -5, 30, 20, 5, 35), ...box(5, -5, 0, 12, 5, 4)],
    'mushroom.stl': [...box(-4, -4, 0, 4, 4, 25), ...sphere([0, 0, 43], 20, 200)],
    'bigball.stl': [...box(-5, -5, 0, 5, 5, 40), ...sphere([0, 0, 75], 40, 450, 12)],
  };
  for (const [name, tris] of Object.entries(models)) {
    writeFileSync(join(dir, name), stl(tris));
    console.log(`wrote ${join(dir, name)} (${tris.length} triangles)`);
  }
}

run(main);
