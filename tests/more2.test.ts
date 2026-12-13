import { describe, expect, it } from 'vitest';
import { VoxDocument, sceneForSave } from '../src/core/Document';
import { readVox, writeVoxScene } from '../src/io/vox';
import { writeQB, writeXRAW, writeSchematic } from '../src/io/extra-export';
import { readQB, readXRAW, readSchematic } from '../src/io/import-extra';

const box = (d: VoxDocument, w: number, h: number, dd: number, c = 5) => {
  d.begin('b');
  for (let x = 0; x < w; x++) for (let y = 0; y < h; y++) for (let z = 0; z < dd; z++) d.set(x, y, z, c + ((x + y + z) % 3));
  d.end();
};
const cellsOf = (g: { forEach: (f: (x: number, y: number, z: number, v: number) => void) => void }, pal?: (i: number) => number) => {
  const out: string[] = [];
  g.forEach((x, y, z, v) => out.push(`${x},${y},${z},${pal ? pal(v) : v}`));
  return out.sort();
};

describe('position keys', () => {
  it('moves between frames are written as keys and read back', () => {
    const d = new VoxDocument();
    box(d, 2, 2, 2);
    d.addFrame(); d.addFrame();
    d.setFrame(1);
    d.moveObjects([d.activeObject.id], [4, 0, 0], 'Move', true);
    d.setFrame(2);
    d.moveObjects([d.activeObject.id], [0, 3, 0], 'Move', true);
    const bytes = writeVoxScene(sceneForSave(d), d.palette, d.materials);
    // one model only: the frames are keys on the transform
    const s = new TextDecoder('latin1').decode(bytes);
    expect(s.split('XYZI').length - 1).toBe(1);
    const r = readVox(bytes);
    const o = r.objects![0];
    expect(o.frames!.length).toBe(3);
    const b1 = o.frames![1].bounds()!, b2 = o.frames![2].bounds()!, b0 = o.frames![0].bounds()!;
    expect(b1.min[0] - b0.min[0]).toBe(4);
    expect(b2.min[1] - b0.min[1]).toBe(3);
    expect(b2.min[0] - b0.min[0]).toBe(4);
  });
});

describe('stamp', () => {
  it('places a linked copy', () => {
    const d = new VoxDocument();
    box(d, 2, 2, 2);
    const o = d.stampInstance(d.activeObject.id, [10, 0, 0])!;
    expect(o.instanceOf).toBe(d.objects[0].id);
    expect(o.grid.bounds()!.min[0]).toBe(10);
    d.undo();
    expect(d.objects.length).toBe(1);
  });
});

describe('imports', () => {
  it('qb, xraw and schematic open what we export', async () => {
    const d = new VoxDocument();
    box(d, 3, 4, 5);
    const pal = (i: number) => d.palette.get(i);
    const want = cellsOf(d.grid, pal);
    const q = readQB(writeQB([{ name: 'a', grid: d.grid }], d.palette));
    expect(cellsOf(q.objects[0].grid, (i) => q.palette.get(i))).toEqual(want);
    const x = readXRAW(writeXRAW(d.grid, d.palette));
    const xb = x.objects[0].grid.bounds()!;
    expect(x.objects[0].grid.count).toBe(60);
    expect([xb.max[0] - xb.min[0], xb.max[1] - xb.min[1], xb.max[2] - xb.min[2]]).toEqual([2, 3, 4]);
    const sc = await readSchematic(await writeSchematic(d.grid, d.palette));
    expect(sc.objects[0].grid.count).toBe(60);
  });
});

describe('smoke kinds', () => {
  it('dark smoke and fire survive .vox', () => {
    const d = new VoxDocument();
    box(d, 1, 1, 1);
    d.materials[5] = { ...d.materials[5], type: 'cloud', media: 'absorb' };
    d.materials[6] = { ...d.materials[6], type: 'cloud', media: 'emit', emit: 3 };
    const r = readVox(writeVoxScene(sceneForSave(d), d.palette, d.materials));
    expect(r.materials![5].media).toBe('absorb');
    expect(r.materials![6].media).toBe('emit');
    expect(r.materials![6].emit).toBeCloseTo(3, 3);
  });
});
