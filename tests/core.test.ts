import { describe, expect, it } from 'vitest';
import { VoxDocument } from '../src/core/Document';
import { Palette } from '../src/core/Palette';
import { VoxelGrid } from '../src/core/VoxelGrid';
import { readVox, writeVox } from '../src/io/vox';
import { readProject, writeProject } from '../src/io/native';
import { exportPalette, importPalette, type PaletteFormat } from '../src/io/palette-io';
import { exportGLB, exportOBJ, exportPLY, DEFAULT_EXPORT } from '../src/io/mesh-export';
import { meshAll } from '../src/render/Mesher';

function sameVoxels(a: VoxelGrid, b: VoxelGrid) {
  expect(b.count).toBe(a.count);
  a.forEach((x, y, z, v) => expect(b.get(x, y, z)).toBe(v));
}

describe('VoxelGrid', () => {
  it('stores voxels across chunk borders and negative coords', () => {
    const g = new VoxelGrid();
    const pts = [[0, 0, 0], [15, 15, 15], [16, 0, 0], [-1, -1, -1], [-17, 5, 300], [1000, -1000, 7]];
    pts.forEach(([x, y, z], i) => g.set(x, y, z, i + 1));
    pts.forEach(([x, y, z], i) => expect(g.get(x, y, z)).toBe(i + 1));
    expect(g.count).toBe(pts.length);
    expect(g.get(1, 0, 0)).toBe(0);
    g.set(-1, -1, -1, 0);
    expect(g.count).toBe(pts.length - 1);
  });

  it('auto bounds grow and shrink with content', () => {
    const doc = new VoxDocument();
    expect(doc.bounds.dims()).toEqual([0, 0, 0]);
    doc.set(0, 0, 0, 1);
    doc.set(41, 91, 16, 1);
    expect(doc.bounds.dims()).toEqual([42, 92, 17]);
    doc.set(41, 91, 16, 0);
    expect(doc.bounds.dims()).toEqual([1, 1, 1]);
  });

  it('manual bounds block edits outside the box', () => {
    const doc = new VoxDocument();
    doc.bounds.mode = 'manual';
    doc.bounds.min = [0, 0, 0];
    doc.bounds.size = [4, 4, 4];
    expect(doc.set(3, 3, 3, 1)).toBe(true);
    expect(doc.set(4, 0, 0, 1)).toBe(false);
    expect(doc.grid.count).toBe(1);
  });
});

describe('History', () => {
  it('undoes and redoes batched edits exactly', () => {
    const doc = new VoxDocument();
    doc.begin('a');
    for (let i = 0; i < 10; i++) doc.set(i, 0, 0, 5);
    doc.end();
    doc.begin('b');
    doc.set(3, 0, 0, 0);
    doc.set(3, 0, 0, 7); // overwrite within same step
    doc.set(20, 0, 0, 2);
    doc.end();
    const snap = doc.grid.clone();
    expect(doc.history.stack.length).toBe(2);
    doc.undo();
    expect(doc.get(3, 0, 0)).toBe(5);
    expect(doc.get(20, 0, 0)).toBe(0);
    doc.undo();
    expect(doc.grid.count).toBe(0);
    doc.gotoHistory(2);
    sameVoxels(snap, doc.grid);
    expect(doc.history.dirty).toBe(true);
    doc.history.markSaved();
    expect(doc.history.dirty).toBe(false);
  });

  it('palette edits merge while picking and are undoable', () => {
    const doc = new VoxDocument();
    const orig = doc.palette.get(5);
    doc.setColor(5, 0x111111);
    doc.setColor(5, 0x222222);
    doc.sealColorEdit();
    doc.setColor(5, 0x333333);
    expect(doc.history.stack.length).toBe(2);
    doc.undo();
    expect(doc.palette.get(5)).toBe(0x222222);
    doc.undo();
    expect(doc.palette.get(5)).toBe(orig);
  });
});

describe('.vox', () => {
  it('round-trips voxels and palette', () => {
    const g = new VoxelGrid();
    for (let i = 0; i < 500; i++) g.set((i * 7) % 40 - 20, (i * 13) % 30, (i * 3) % 25 - 5, 1 + (i % 255));
    const pal = new Palette();
    pal.colors[3] = 0x123456;
    const r = readVox(writeVox(g, pal));
    sameVoxels(g, r.grid);
    expect(r.palette.get(3)).toBe(0x123456);
  });

  it('splits models over 256 into tiles and keeps positions', () => {
    const g = new VoxelGrid();
    g.set(0, 0, 0, 1);
    g.set(600, 300, -10, 2);
    g.set(257, 1, 2, 3);
    const data = writeVox(g, new Palette());
    const r = readVox(data);
    expect(r.models).toBeGreaterThan(1);
    sameVoxels(g, r.grid);
  });
});

describe('native project', () => {
  it('round-trips', async () => {
    const g = new VoxelGrid();
    for (let i = 0; i < 2000; i++) g.set(i % 50, (i / 50) | 0, -(i % 7), (i % 200) + 1);
    const pal = new Palette();
    pal.colors[9] = 0xabcdef;
    const data = await writeProject({ grid: g, palette: pal, bounds: { mode: 'manual', min: [1, 2, 3], size: [4, 5, 6] } });
    const p = await readProject(data);
    sameVoxels(g, p.grid);
    expect(p.palette.get(9)).toBe(0xabcdef);
    expect(p.bounds.size).toEqual([4, 5, 6]);
  });
});

describe('palette formats', () => {
  const pal = new Palette();
  for (const fmt of ['png', 'gpl', 'hex', 'json', 'ase', 'txt'] as PaletteFormat[]) {
    it(`round-trips ${fmt}`, async () => {
      const data = await exportPalette(pal.colors, fmt);
      const back = await importPalette(data, fmt);
      expect(back).toEqual(pal.colors.slice(1, 256));
    });
  }
});

describe('mesher + export', () => {
  it('greedy-meshes a solid box into 6 quads', () => {
    const g = new VoxelGrid();
    for (let x = 0; x < 8; x++) for (let y = 0; y < 8; y++) for (let z = 0; z < 8; z++) g.set(x, y, z, 1);
    let n = 0;
    meshAll(g, () => n++);
    expect(n).toBe(6);
  });

  it('exports valid-looking glb/obj/ply', async () => {
    const g = new VoxelGrid();
    g.set(0, 0, 0, 1); g.set(1, 0, 0, 2); g.set(0, 1, 0, 3);
    const glb = await exportGLB(g, new Palette(), DEFAULT_EXPORT);
    expect(new TextDecoder().decode(glb.subarray(0, 4))).toBe('glTF');
    expect(new DataView(glb.buffer).getUint32(8, true)).toBe(glb.length);
    const obj = await exportOBJ(g, new Palette(), DEFAULT_EXPORT, 'm');
    expect(obj.map((f) => f.name)).toEqual(['m.obj', 'm.mtl', 'm_palette.png']);
    const ply = exportPLY(g, new Palette(), DEFAULT_EXPORT);
    expect(new TextDecoder().decode(ply.subarray(0, 3))).toBe('ply');
  });
});

describe('glTF validity', () => {
  it('passes the Khronos validator (texture + vertex colour modes)', async () => {
    // @ts-expect-error no types shipped
    const validator = await import('gltf-validator');
    const g = new VoxelGrid();
    for (let x = 0; x < 5; x++) for (let y = 0; y < 3; y++) g.set(x, y, x % 2, 1 + x);
    for (const colors of ['texture', 'vertex'] as const) {
      for (const up of ['y', 'z'] as const) {
        const glb = await exportGLB(g, new Palette(), { ...DEFAULT_EXPORT, colors, up });
        const report = await validator.validateBytes(glb);
        expect(report.issues.numErrors, JSON.stringify(report.issues.messages.slice(0, 3))).toBe(0);
      }
    }
  });
});
