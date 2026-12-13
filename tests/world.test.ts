import { describe, expect, it } from 'vitest';
import { VoxDocument, sceneForSave } from '../src/core/Document';
import { VoxelGrid } from '../src/core/VoxelGrid';
import { Palette } from '../src/core/Palette';
import * as GEN from '../src/core/Generators';
import { readVox, writeVoxScene } from '../src/io/vox';
import { slicesPNG, smoothOBJ, writeQB, writeXRAW } from '../src/io/extra-export';

const cells = (g: VoxelGrid) => { const o: string[] = []; g.forEach((x, y, z, v) => o.push(`${x},${y},${z}:${v}`)); return o.sort(); };

describe('world mode, instances, layers, frames', () => {
  it('moves objects as one undo step', () => {
    const d = new VoxDocument();
    d.set(0, 0, 0, 1); d.set(1, 0, 0, 1);
    const id = d.activeObject.id;
    d.moveObjects([id], [5, 2, 0]);
    expect(cells(d.grid)).toEqual(['5,2,0:1', '6,2,0:1']);
    d.undo();
    expect(cells(d.grid)).toEqual(['0,0,0:1', '1,0,0:1']);
  });

  it('instances follow the original and edits through them land in it', () => {
    const d = new VoxDocument();
    d.set(0, 0, 0, 3);
    d.instanceObject(0);
    const inst = d.objects[1];
    expect(inst.instanceOf).toBe(d.objects[0].id);
    d.syncInstances();
    expect(inst.grid.count).toBe(1);
    // edit through the copy (it's active now)
    const off = inst.offset!;
    d.set(off[0], 1 + off[1], off[2], 4);
    d.syncInstances();
    expect(d.objects[0].grid.get(0, 1, 0)).toBe(4);
    expect(inst.grid.get(off[0], 1 + off[1], off[2])).toBe(4);
    // survives a .vox round trip as a linked copy
    const r = readVox(writeVoxScene(sceneForSave(d), d.palette));
    expect(r.objects[1].instanceOf).toBe(0);
  });

  it('hidden and locked layers', () => {
    const d = new VoxDocument();
    d.set(0, 0, 0, 1);
    d.addObject('b');
    d.set(3, 0, 0, 2);
    d.setObjectsLayer([d.objects[1].id], 2);
    d.setLayerHidden(2, true);
    expect(d.isShown(d.objects[1])).toBe(false);
    expect(d.merged().count).toBe(1);
    d.setLayerLocked(2, true);
    expect(d.isLocked(d.objects[1])).toBe(true);
  });

  it('animation frames: add, edit one, undo', () => {
    const d = new VoxDocument();
    d.set(0, 0, 0, 1);
    d.addFrame();
    expect(d.frameCount).toBe(2);
    expect(d.frame).toBe(1);
    d.set(1, 0, 0, 1);
    d.setFrame(0);
    expect(d.grid.count).toBe(1);
    d.setFrame(1);
    expect(d.grid.count).toBe(2);
    d.undo(); // the edit
    d.undo(); // the frame
    expect(d.frameCount).toBe(1);
    expect(d.grid.count).toBe(1);
  });

  it('groups', () => {
    const d = new VoxDocument();
    d.addObject('a'); d.addObject('b');
    d.setGroup(d.objects.slice(1).map((o) => o.id), 'legs');
    expect(d.objects.map((o) => o.group ?? '')).toEqual(['', 'legs', 'legs']);
    d.undo();
    expect(d.objects.every((o) => !o.group)).toBe(true);
  });
});

describe('generators', () => {
  const cube = (n: number) => { const g = new VoxelGrid(); for (let x = 0; x < n; x++) for (let y = 0; y < n; y++) for (let z = 0; z < n; z++) g.set(x, y, z, 5); return g; };
  it('hollow keeps the shell', () => {
    expect(GEN.hollow(cube(5), null).length).toBe(27);
  });
  it('fill inside fills a closed box', () => {
    const g = cube(5);
    for (const [x, y, z] of GEN.hollow(g, null)) g.set(x, y, z, 0);
    expect(GEN.fillInside(g, 7).length).toBe(27);
  });
  it('grow and shrink', () => {
    expect(GEN.grow(cube(1), null).length).toBe(6);
    expect(GEN.shrink(cube(3), null).length).toBe(26);
  });
  it('terrain is deterministic', () => {
    const a = GEN.terrain({ origin: [0, 0, 0], w: 8, d: 8, h: 6, scale: 4, seed: 3, top: 1, mid: 2, bottom: 3 });
    const b = GEN.terrain({ origin: [0, 0, 0], w: 8, d: 8, h: 6, scale: 4, seed: 3, top: 1, mid: 2, bottom: 3 });
    expect(a).toEqual(b);
    expect(a.length).toBeGreaterThan(64);
  });
});

describe('extra exports', () => {
  const g = new VoxelGrid();
  g.set(0, 0, 0, 1); g.set(1, 0, 0, 2); g.set(0, 1, 0, 3);
  const pal = new Palette();
  it('qb header and size', () => {
    const b = writeQB([{ name: 'a', grid: g }], pal);
    expect([...b.slice(0, 4)]).toEqual([1, 1, 0, 0]);
    expect(b.length).toBe(24 + 1 + 1 + 24 + 2 * 2 * 1 * 4);
  });
  it('xraw', () => {
    const b = writeXRAW(g, pal);
    expect(new TextDecoder().decode(b.slice(0, 4))).toBe('XRAW');
    expect(b.length).toBe(4 + 4 + 16 + 2 * 1 * 2 + 256 * 4);
  });
  it('smooth mesh has faces', () => {
    const t = new TextDecoder().decode(smoothOBJ(g, pal, { scale: 1, up: 'y', smooth: 1 }));
    expect(t.split('\n').filter((l) => l.startsWith('f ')).length).toBeGreaterThan(6);
  });
  it('slices png', async () => {
    const b = await slicesPNG(g, pal);
    expect(b[1]).toBe(0x50); // P of PNG
  });
});
