import { describe, expect, it } from 'vitest';
import { VoxDocument } from '../src/core/Document';
import { Palette } from '../src/core/Palette';
import { VoxelGrid } from '../src/core/VoxelGrid';
import { readVox, writeVoxScene } from '../src/io/vox';

function grid(cells: [number, number, number, number][]) {
  const g = new VoxelGrid();
  for (const [x, y, z, v] of cells) g.set(x, y, z, v);
  return g;
}

describe('objects', () => {
  it('keeps named objects separate through a .vox save', () => {
    const head = grid([[0, 10, 0, 3], [1, 10, 0, 3], [0, 11, 0, 4]]);
    const arm = grid([[5, 8, 1, 7], [6, 8, 1, 7]]);
    const leg = grid([[-2, 0, -3, 9]]);
    const bytes = writeVoxScene(
      [{ name: 'head', grid: head, visible: true }, { name: 'arm_L', grid: arm, visible: true }, { name: 'leg', grid: leg, visible: false }],
      new Palette(),
    );
    const r = readVox(bytes);
    expect(r.objects.map((o) => o.name)).toEqual(['head', 'arm_L', 'leg']);
    expect(r.objects.map((o) => o.visible)).toEqual([true, true, false]);
    const cells = (g: VoxelGrid) => { const a: string[] = []; g.forEach((x, y, z, v) => a.push(`${x},${y},${z}:${v}`)); return a.sort(); };
    expect(cells(r.objects[0].grid)).toEqual(cells(head));
    expect(cells(r.objects[1].grid)).toEqual(cells(arm));
    expect(cells(r.objects[2].grid)).toEqual(cells(leg));
    // hidden objects stay out of the merged view
    expect(r.grid.count).toBe(5);
  });

  it('edits only the active object, and undo restores add/delete', () => {
    const d = new VoxDocument();
    d.set(0, 0, 0, 1);
    const second = d.addObject('lid');
    expect(d.objects.length).toBe(2);
    expect(d.activeObject).toBe(second);
    d.set(0, 5, 0, 2);
    expect(d.objects[0].grid.count).toBe(1);
    expect(second.grid.count).toBe(1);
    d.setActive(0);
    d.deleteObject(1);
    expect(d.objects.length).toBe(1);
    d.undo();
    expect(d.objects.length).toBe(2);
    expect(d.objects[1].name).toBe('lid');
    expect(d.merged().count).toBe(2);
  });

  it('keeps groups, instances and animation frames through a .vox save', () => {
    const a = grid([[0, 0, 0, 5], [1, 0, 0, 5], [0, 1, 0, 6]]);
    const inst = grid([[10, 0, 2, 5], [11, 0, 2, 5], [10, 1, 2, 6]]);
    const f0 = grid([[0, 5, 0, 9]]), f1 = grid([[1, 5, 0, 9]]), f2 = grid([[2, 5, 0, 9], [2, 6, 0, 9]]);
    const bytes = writeVoxScene([
      { name: 'wheel', grid: a, visible: true, group: 'car' },
      { name: 'wheel2', grid: inst, visible: true, group: 'car', instanceOf: 0, offset: [10, 0, 2] },
      { name: 'flag', grid: f0, visible: true, frames: [f0, f1, f2] },
    ], new Palette());
    const r = readVox(bytes);
    expect(r.objects.map((o) => [o.name, o.group ?? ''])).toEqual([['wheel', 'car'], ['wheel2', 'car'], ['flag', '']]);
    expect(r.objects[1].instanceOf).toBe(0);
    expect(r.objects[1].offset).toEqual([10, 0, 2]);
    const cells = (g: VoxelGrid) => { const o: string[] = []; g.forEach((x, y, z, v) => o.push(`${x},${y},${z}:${v}`)); return o.sort(); };
    expect(cells(r.objects[1].grid)).toEqual(cells(inst));
    expect(r.objects[2].frames?.length).toBe(3);
    expect(r.objects[2].frames!.map(cells)).toEqual([f0, f1, f2].map(cells));
  });
});
