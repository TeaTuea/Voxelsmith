import type { Palette } from '../core/Palette';
import type { VoxelGrid } from '../core/VoxelGrid';
import { meshAll } from '../render/Mesher';
import { BinWriter } from './bin';
import { encodePNG } from './png';

export interface MeshExportOptions {
  /** world units per voxel */
  scale: number;
  pivot: 'center' | 'bottom' | 'origin';
  up: 'y' | 'z';
  /** glTF only: palette texture (best for game engines) or vertex colours */
  colors: 'texture' | 'vertex';
}

export const DEFAULT_EXPORT: MeshExportOptions = { scale: 1, pivot: 'bottom', up: 'y', colors: 'texture' };

export interface OutFile { name: string; data: Uint8Array }

interface Geo {
  pos: Float32Array;
  nor: Float32Array;
  uv: Float32Array;
  col: Uint8Array; // RGB per vertex (sRGB)
  idx: Uint32Array;
  min: number[];
  max: number[];
}

function buildGeo(grid: VoxelGrid, palette: Palette, o: MeshExportOptions): Geo {
  const pos: number[] = [], nor: number[] = [], uv: number[] = [], col: number[] = [], idx: number[] = [];
  meshAll(grid, (q) => {
    const base = pos.length / 3;
    const n = [0, 0, 0];
    n[q.axis] = q.sign;
    const [r, g, b] = palette.rgb(q.color);
    for (const v of q.v) {
      pos.push(v[0], v[1], v[2]);
      nor.push(n[0], n[1], n[2]);
      uv.push((q.color + 0.5) / 256, 0.5);
      col.push(r, g, b);
    }
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  });
  // pivot
  const b = grid.bounds();
  let off = [0, 0, 0];
  if (b && o.pivot !== 'origin') {
    off = [-(b.min[0] + b.max[0] + 1) / 2, -(b.min[1] + b.max[1] + 1) / 2, -(b.min[2] + b.max[2] + 1) / 2];
    if (o.pivot === 'bottom') off[1] = -b.min[1];
  }
  const P = new Float32Array(pos.length), N = new Float32Array(nor.length);
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < pos.length; i += 3) {
    let x = (pos[i] + off[0]) * o.scale, y = (pos[i + 1] + off[1]) * o.scale, z = (pos[i + 2] + off[2]) * o.scale;
    let nx = nor[i], ny = nor[i + 1], nz = nor[i + 2];
    if (o.up === 'z') { [y, z] = [-z, y]; [ny, nz] = [-nz, ny]; }
    P[i] = x; P[i + 1] = y; P[i + 2] = z;
    N[i] = nx; N[i + 1] = ny; N[i + 2] = nz;
    if (x < min[0]) min[0] = x; if (y < min[1]) min[1] = y; if (z < min[2]) min[2] = z;
    if (x > max[0]) max[0] = x; if (y > max[1]) max[1] = y; if (z > max[2]) max[2] = z;
  }
  if (!isFinite(min[0])) { min.fill(0); max.fill(0); }
  return { pos: P, nor: N, uv: new Float32Array(uv), col: new Uint8Array(col), idx: new Uint32Array(idx), min, max };
}

export async function paletteTexture(palette: Palette): Promise<Uint8Array> {
  const px = new Uint8Array(256 * 4);
  for (let i = 0; i < 256; i++) {
    const [r, g, b] = palette.rgb(i);
    px.set([r, g, b, 255], i * 4);
  }
  return encodePNG(256, 1, px);
}

const srgbToLinear = (c: number) => {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
};

export async function exportGLB(grid: VoxelGrid, palette: Palette, o: MeshExportOptions): Promise<Uint8Array> {
  const g = buildGeo(grid, palette, o);
  const nv = g.pos.length / 3;
  const parts: Uint8Array[] = [];
  let offset = 0;
  const views: object[] = [];
  const addView = (data: Uint8Array, target?: number) => {
    const pad = (4 - (data.length % 4)) % 4;
    const view: Record<string, number> = { buffer: 0, byteOffset: offset, byteLength: data.length };
    if (target) view.target = target;
    views.push(view);
    parts.push(data);
    if (pad) parts.push(new Uint8Array(pad));
    offset += data.length + pad;
    return views.length - 1;
  };
  const bytes = (a: ArrayBufferView) => new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
  const accessors: object[] = [];
  const attrs: Record<string, number> = {};
  attrs.POSITION = accessors.push({ bufferView: addView(bytes(g.pos), 34962), componentType: 5126, count: nv, type: 'VEC3', min: g.min, max: g.max }) - 1;
  attrs.NORMAL = accessors.push({ bufferView: addView(bytes(g.nor), 34962), componentType: 5126, count: nv, type: 'VEC3' }) - 1;
  const material: Record<string, unknown> = { name: 'voxels', pbrMetallicRoughness: { metallicFactor: 0, roughnessFactor: 1 } };
  const json: Record<string, unknown> = { asset: { version: '2.0', generator: 'Voxelsmith' } };
  if (o.colors === 'texture') {
    attrs.TEXCOORD_0 = accessors.push({ bufferView: addView(bytes(g.uv), 34962), componentType: 5126, count: nv, type: 'VEC2' }) - 1;
    const img = await paletteTexture(palette);
    const iv = addView(img);
    json.images = [{ bufferView: iv, mimeType: 'image/png', name: 'palette' }];
    json.samplers = [{ magFilter: 9728, minFilter: 9728, wrapS: 33071, wrapT: 33071 }];
    json.textures = [{ source: 0, sampler: 0 }];
    (material.pbrMetallicRoughness as Record<string, unknown>).baseColorTexture = { index: 0 };
  } else {
    const lin = new Float32Array(nv * 3);
    for (let i = 0; i < nv * 3; i++) lin[i] = srgbToLinear(g.col[i]);
    attrs.COLOR_0 = accessors.push({ bufferView: addView(bytes(lin), 34962), componentType: 5126, count: nv, type: 'VEC3' }) - 1;
  }
  const ia = accessors.push({ bufferView: addView(bytes(g.idx), 34963), componentType: 5125, count: g.idx.length, type: 'SCALAR' }) - 1;
  Object.assign(json, {
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name: 'model' }],
    meshes: [{ name: 'model', primitives: [{ attributes: attrs, indices: ia, material: 0 }] }],
    materials: [material],
    accessors,
    bufferViews: views,
    buffers: [{ byteLength: offset }],
  });
  let jb = new TextEncoder().encode(JSON.stringify(json));
  const jpad = (4 - (jb.length % 4)) % 4;
  if (jpad) { const t = new Uint8Array(jb.length + jpad).fill(0x20); t.set(jb); jb = t; }
  const w = new BinWriter();
  w.ascii('glTF'); w.u32(2); w.u32(12 + 8 + jb.length + 8 + offset);
  w.u32(jb.length); w.ascii('JSON'); w.bytes(jb);
  w.u32(offset); w.ascii('BIN\0');
  for (const p of parts) w.bytes(p);
  return w.result();
}

export async function exportOBJ(grid: VoxelGrid, palette: Palette, o: MeshExportOptions, base: string): Promise<OutFile[]> {
  const g = buildGeo(grid, palette, o);
  const lines: string[] = [`# Voxelsmith export`, `mtllib ${base}.mtl`, `o model`];
  const f = (n: number) => +n.toFixed(5);
  for (let i = 0; i < g.pos.length; i += 3) lines.push(`v ${f(g.pos[i])} ${f(g.pos[i + 1])} ${f(g.pos[i + 2])}`);
  for (let i = 0; i < g.uv.length; i += 2) lines.push(`vt ${f(g.uv[i])} ${f(g.uv[i + 1])}`);
  for (let i = 0; i < g.nor.length; i += 3) lines.push(`vn ${g.nor[i]} ${g.nor[i + 1]} ${g.nor[i + 2]}`);
  lines.push('usemtl palette');
  for (let i = 0; i < g.idx.length; i += 3) {
    const a = g.idx[i] + 1, b = g.idx[i + 1] + 1, c = g.idx[i + 2] + 1;
    lines.push(`f ${a}/${a}/${a} ${b}/${b}/${b} ${c}/${c}/${c}`);
  }
  const mtl = `newmtl palette\nKa 0 0 0\nKd 1 1 1\nKs 0 0 0\nd 1\nillum 1\nmap_Kd ${base}_palette.png\n`;
  const enc = new TextEncoder();
  return [
    { name: `${base}.obj`, data: enc.encode(lines.join('\n') + '\n') },
    { name: `${base}.mtl`, data: enc.encode(mtl) },
    { name: `${base}_palette.png`, data: await paletteTexture(palette) },
  ];
}

export function exportPLY(grid: VoxelGrid, palette: Palette, o: MeshExportOptions): Uint8Array {
  const g = buildGeo(grid, palette, o);
  const nv = g.pos.length / 3, nf = g.idx.length / 3;
  const header = `ply\nformat binary_little_endian 1.0\ncomment Voxelsmith export\nelement vertex ${nv}\nproperty float x\nproperty float y\nproperty float z\nproperty uchar red\nproperty uchar green\nproperty uchar blue\nelement face ${nf}\nproperty list uchar int vertex_indices\nend_header\n`;
  const w = new BinWriter();
  w.ascii(header);
  for (let i = 0; i < nv; i++) {
    w.f32(g.pos[i * 3]); w.f32(g.pos[i * 3 + 1]); w.f32(g.pos[i * 3 + 2]);
    w.u8(g.col[i * 3]); w.u8(g.col[i * 3 + 1]); w.u8(g.col[i * 3 + 2]);
  }
  for (let i = 0; i < nf; i++) { w.u8(3); w.i32(g.idx[i * 3]); w.i32(g.idx[i * 3 + 1]); w.i32(g.idx[i * 3 + 2]); }
  return w.result();
}
