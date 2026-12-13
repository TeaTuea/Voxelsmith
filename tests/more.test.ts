import { describe, expect, it } from 'vitest';
import { VoxDocument } from '../src/core/Document';
import { parseShader, BUILTIN_SHADERS } from '../src/core/Shaders';
import { cubesOBJ, image2D, isoPixel, pointsPLY } from '../src/io/extra-export';
import { readVox, writeVoxScene } from '../src/io/vox';
import { sceneForSave } from '../src/core/Document';
import { readHDR } from '../src/io/hdr';

const box = (d: VoxDocument, w: number, h: number, dd: number, c = 5) => {
  d.begin('b');
  for (let x = 0; x < w; x++) for (let y = 0; y < h; y++) for (let z = 0; z < dd; z++) d.set(x, y, z, c);
  d.end();
};

describe('objects', () => {
  it('rotate object 90° and undo', () => {
    const d = new VoxDocument();
    box(d, 4, 2, 1);
    const id = d.activeObject.id;
    d.rotateObjects([id], 1, 1);
    const b = d.grid.bounds()!;
    expect([b.max[0] - b.min[0] + 1, b.max[1] - b.min[1] + 1, b.max[2] - b.min[2] + 1]).toEqual([1, 2, 4]);
    expect(d.grid.count).toBe(8);
    d.undo();
    const b2 = d.grid.bounds()!;
    expect(b2.min).toEqual([0, 0, 0]);
    expect(b2.max).toEqual([3, 1, 0]);
    d.redo();
    expect(d.grid.bounds()!.max[2] - d.grid.bounds()!.min[2]).toBe(3);
  });
  it('copy/paste objects and paste as linked copies', () => {
    const d = new VoxDocument();
    box(d, 2, 2, 2);
    const items = d.copyObjects([d.activeObject.id]);
    const made = d.pasteObjects(items);
    expect(d.objects.length).toBe(2);
    expect(made[0].grid.count).toBe(8);
    const ref = d.pasteObjects(items, true);
    expect(ref[0].instanceOf).toBe(d.objects[0].id);
    d.undo(); d.undo();
    expect(d.objects.length).toBe(1);
  });
  it('per-frame move only shifts this frame onward', () => {
    const d = new VoxDocument();
    box(d, 1, 1, 1);
    d.addFrame(); d.addFrame();
    d.setFrame(1);
    d.moveObjects([d.activeObject.id], [3, 0, 0], 'Move', true);
    const o = d.activeObject;
    expect(o.frames![0].get(0, 0, 0)).toBe(5);
    expect(o.frames![1].get(3, 0, 0)).toBe(5);
    expect(o.frames![2].get(3, 0, 0)).toBe(5);
    d.undo();
    expect(o.frames![1].get(0, 0, 0)).toBe(5);
  });
  it('delete several objects in one step', () => {
    const d = new VoxDocument();
    d.addObject(); d.addObject();
    d.deleteObjects([d.objects[0].id, d.objects[1].id]);
    expect(d.objects.length).toBe(1);
    d.undo();
    expect(d.objects.length).toBe(3);
  });
});

describe('materials', () => {
  it('plastic, cloud, glass amounts survive .vox', () => {
    const d = new VoxDocument();
    box(d, 1, 1, 1, 9);
    d.materials[9] = { ...d.materials[9], type: 'plastic', spec: 0.7, rough: 0.3 };
    d.materials[10] = { ...d.materials[10], type: 'cloud', density: 0.5 };
    d.materials[11] = { ...d.materials[11], type: 'glass', trans: 0.6 };
    const r = readVox(writeVoxScene(sceneForSave(d), d.palette, d.materials));
    expect(r.materials![9].type).toBe('plastic');
    expect(r.materials![9].spec).toBeCloseTo(0.7, 3);
    expect(r.materials![10].type).toBe('cloud');
    expect(r.materials![10].density).toBeCloseTo(0.5, 3);
    expect(r.materials![11].trans).toBeCloseTo(0.6, 3);
  });
});

describe('shaders', () => {
  it('parses arguments', () => {
    const s = parseShader('t', "// xs_begin\n// arg : { var = 'm_r' name = 'Radius' value = '5' range = '0 64' step = '0.1' precision = '1' }\n// xs_end\nfloat map(vec3 v) { return 0.0; }");
    expect(s.args).toEqual([{ v: 'm_r', name: 'Radius', value: 5, min: 0, max: 64, step: 0.1 }]);
    expect(BUILTIN_SHADERS.length).toBeGreaterThan(3);
  });
});

describe('exports', () => {
  it('cubes, points, 2D and iso pixel images', async () => {
    const d = new VoxDocument();
    box(d, 2, 2, 2);
    const files = cubesOBJ(d.grid, d.palette, { scale: 1, up: 'y', margin: 0.1, stem: 'a' });
    const obj = new TextDecoder().decode(files[0].data);
    expect(obj.split('\n').filter((l) => l.startsWith('f ')).length).toBe(8 * 6);
    expect(pointsPLY(d.grid, d.palette, { scale: 1, up: 'y' }).length).toBeGreaterThan(8 * 15);
    const png = await image2D(d.grid, d.palette, { px: 4, view: 'front', outline: true, shadow: true });
    expect([...png.slice(1, 4)]).toEqual([80, 78, 71]);
    const iso = await isoPixel(d.grid, d.palette, { size: 2, outline: true, turn: 0 });
    expect([...iso.slice(1, 4)]).toEqual([80, 78, 71]);
  });
  it('reads RGBE .hdr', () => {
    const head = new TextEncoder().encode('#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 1 +X 2\n');
    const px = new Uint8Array([128, 64, 32, 129, 0, 0, 0, 0]);
    const f = new Uint8Array(head.length + px.length); f.set(head); f.set(px, head.length);
    const r = readHDR(f);
    expect(r.w).toBe(2); expect(r.h).toBe(1);
    expect(r.data[0]).toBeCloseTo(1, 2);
    expect(r.data[4]).toBe(0);
  });
});
