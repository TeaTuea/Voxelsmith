import type { Palette } from '../core/Palette';
import { VoxelGrid } from '../core/VoxelGrid';
import { BinWriter } from './bin';
import { encodePNG } from './png';

/** Qubicle binary (.qb): one matrix per object, Y up. */
export function writeQB(objects: { name: string; grid: VoxelGrid }[], palette: Palette): Uint8Array {
  const list = objects.filter((o) => o.grid.count);
  const w = new BinWriter();
  w.u8(1); w.u8(1); w.u8(0); w.u8(0); // version 1.1.0.0
  w.i32(0); // colour format RGBA
  w.i32(1); // right-handed z
  w.i32(0); // not compressed
  w.i32(0); // no visibility mask
  w.i32(list.length);
  for (const o of list) {
    const b = o.grid.bounds()!;
    const name = new TextEncoder().encode(o.name || 'obj').slice(0, 255);
    w.u8(name.length); w.bytes(name);
    const sx = b.max[0] - b.min[0] + 1, sy = b.max[1] - b.min[1] + 1, sz = b.max[2] - b.min[2] + 1;
    w.i32(sx); w.i32(sy); w.i32(sz);
    w.i32(b.min[0]); w.i32(b.min[1]); w.i32(b.min[2]);
    for (let z = 0; z < sz; z++) for (let y = 0; y < sy; y++) for (let x = 0; x < sx; x++) {
      const v = o.grid.get(b.min[0] + x, b.min[1] + y, b.min[2] + z);
      const c = v ? palette.get(v) : 0;
      w.u8((c >> 16) & 255); w.u8((c >> 8) & 255); w.u8(c & 255); w.u8(v ? 255 : 0);
    }
  }
  return w.result();
}

/** XRAW: dense index volume + palette (Z up, like .vox). */
export function writeXRAW(grid: VoxelGrid, palette: Palette): Uint8Array {
  const b = grid.bounds();
  const w = new BinWriter();
  w.ascii('XRAW');
  w.u8(0); w.u8(4); w.u8(8); w.u8(8);
  if (!b) { w.i32(0); w.i32(0); w.i32(0); w.i32(256); for (let i = 0; i < 256; i++) w.i32(0); return w.result(); }
  // vox axes: X = x, Y = -z, Z = y
  const W = b.max[0] - b.min[0] + 1, H = b.max[2] - b.min[2] + 1, D = b.max[1] - b.min[1] + 1;
  w.i32(W); w.i32(H); w.i32(D); w.i32(256);
  const data = new Uint8Array(W * H * D);
  grid.forEach((x, y, z, v) => {
    const vx = x - b.min[0], vy = b.max[2] - z, vz = y - b.min[1];
    data[vx + W * (vy + H * vz)] = v;
  });
  w.bytes(data);
  for (let i = 0; i < 256; i++) {
    const c = palette.get(i);
    w.u8((c >> 16) & 255); w.u8((c >> 8) & 255); w.u8(c & 255); w.u8(i ? 255 : 0);
  }
  return w.result();
}

// ---------------------------------------------------------------- Minecraft .schematic
const CONCRETE = [0xcfd5d6, 0xe06100, 0xa9309f, 0x2389c6, 0xf0af15, 0x5ea818, 0xd5658e, 0x36393d, 0x7d7d73, 0x157788, 0x64209c, 0x2c2e8f, 0x603b1f, 0x495b24, 0x8e2020, 0x080a0f];
function nearestConcrete(c: number) {
  let best = 0, bd = Infinity;
  CONCRETE.forEach((k, i) => {
    const dr = ((c >> 16) & 255) - ((k >> 16) & 255), dg = ((c >> 8) & 255) - ((k >> 8) & 255), db = (c & 255) - (k & 255);
    const d = dr * dr * 0.3 + dg * dg * 0.59 + db * db * 0.11;
    if (d < bd) { bd = d; best = i; }
  });
  return best;
}

class NBT {
  parts: number[] = [];
  u8(v: number) { this.parts.push(v & 255); }
  i16(v: number) { this.u8(v >> 8); this.u8(v); }
  i32(v: number) { this.u8(v >>> 24); this.u8(v >>> 16); this.u8(v >>> 8); this.u8(v); }
  str(s: string) { const b = new TextEncoder().encode(s); this.i16(b.length); for (const x of b) this.u8(x); }
  tag(type: number, name: string) { this.u8(type); this.str(name); }
}

async function gzip(data: Uint8Array): Promise<Uint8Array> {
  const cs = new CompressionStream('gzip');
  const out = new Response(new Blob([data as BlobPart]).stream().pipeThrough(cs));
  return new Uint8Array(await out.arrayBuffer());
}

/** MCEdit schematic: every colour becomes the closest concrete block. */
export async function writeSchematic(grid: VoxelGrid, palette: Palette): Promise<Uint8Array> {
  const b = grid.bounds();
  const W = b ? b.max[0] - b.min[0] + 1 : 0, H = b ? b.max[1] - b.min[1] + 1 : 0, L = b ? b.max[2] - b.min[2] + 1 : 0;
  if (W > 32767 || H > 32767 || L > 32767) throw new Error('Too big for a schematic');
  const blocks = new Uint8Array(W * H * L), meta = new Uint8Array(W * H * L);
  const map = new Map<number, number>();
  if (b) grid.forEach((x, y, z, v) => {
    if (!map.has(v)) map.set(v, nearestConcrete(palette.get(v)));
    const i = ((y - b.min[1]) * L + (z - b.min[2])) * W + (x - b.min[0]);
    blocks[i] = 251;
    meta[i] = map.get(v)!;
  });
  const n = new NBT();
  n.tag(10, 'Schematic');
  n.tag(2, 'Width'); n.i16(W);
  n.tag(2, 'Height'); n.i16(H);
  n.tag(2, 'Length'); n.i16(L);
  n.tag(8, 'Materials'); n.str('Alpha');
  n.tag(7, 'Blocks'); n.i32(blocks.length); for (const x of blocks) n.u8(x);
  n.tag(7, 'Data'); n.i32(meta.length); for (const x of meta) n.u8(x);
  n.tag(9, 'Entities'); n.u8(10); n.i32(0);
  n.tag(9, 'TileEntities'); n.u8(10); n.i32(0);
  n.u8(0);
  return gzip(new Uint8Array(n.parts));
}

// ---------------------------------------------------------------- slices
/** Every horizontal layer (bottom first) as tiles in one PNG sheet; x right, z down. */
export async function slicesPNG(grid: VoxelGrid, palette: Palette): Promise<Uint8Array> {
  const b = grid.bounds();
  if (!b) return encodePNG(1, 1, new Uint8Array(4));
  const W = b.max[0] - b.min[0] + 1, D = b.max[2] - b.min[2] + 1, n = b.max[1] - b.min[1] + 1;
  const cols = Math.ceil(Math.sqrt(n)), rows = Math.ceil(n / cols);
  const iw = cols * (W + 1) - 1, ih = rows * (D + 1) - 1;
  const rgba = new Uint8Array(iw * ih * 4);
  grid.forEach((x, y, z, v) => {
    const s = y - b.min[1], tx = (s % cols) * (W + 1), ty = Math.floor(s / cols) * (D + 1);
    const i = ((ty + z - b.min[2]) * iw + tx + x - b.min[0]) * 4;
    const c = palette.get(v);
    rgba[i] = (c >> 16) & 255; rgba[i + 1] = (c >> 8) & 255; rgba[i + 2] = c & 255; rgba[i + 3] = 255;
  });
  return encodePNG(iw, ih, rgba);
}

// ---------------------------------------------------------------- smooth mesh
/** Rounded mesh (surface nets) with vertex colours, as OBJ text. */
export function smoothOBJ(grid: VoxelGrid, palette: Palette, o: { scale: number; up: 'y' | 'z'; smooth: number }): Uint8Array {
  const b = grid.bounds();
  if (!b) return new TextEncoder().encode('# empty\n');
  const lo = [b.min[0] - 1, b.min[1] - 1, b.min[2] - 1];
  const S = [b.max[0] - b.min[0] + 3, b.max[1] - b.min[1] + 3, b.max[2] - b.min[2] + 3];
  if (S[0] * S[1] * S[2] > 30_000_000) throw new Error('Model too big for a smooth mesh');
  const solid = (x: number, y: number, z: number) => grid.get(lo[0] + x, lo[1] + y, lo[2] + z);
  // one vertex per dual cell (between 8 voxel centres) that the surface passes through
  const vid = new Int32Array((S[0] - 1) * (S[1] - 1) * (S[2] - 1)).fill(-1);
  const cid = (x: number, y: number, z: number) => x + (S[0] - 1) * (y + (S[1] - 1) * z);
  const pos: number[] = [], col: number[] = [];
  const corners = [[0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0], [0, 0, 1], [1, 0, 1], [0, 1, 1], [1, 1, 1]];
  const edges = [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]];
  for (let z = 0; z < S[2] - 1; z++) for (let y = 0; y < S[1] - 1; y++) for (let x = 0; x < S[0] - 1; x++) {
    const v = corners.map((c) => solid(x + c[0], y + c[1], z + c[2]));
    const n = v.filter(Boolean).length;
    if (n === 0 || n === 8) continue;
    let px = 0, py = 0, pz = 0, k = 0;
    for (const [a, bb] of edges) {
      if (!v[a] === !v[bb]) continue;
      px += (corners[a][0] + corners[bb][0]) / 2; py += (corners[a][1] + corners[bb][1]) / 2; pz += (corners[a][2] + corners[bb][2]) / 2; k++;
    }
    vid[cid(x, y, z)] = pos.length / 3;
    pos.push(x + 0.5 + px / k, y + 0.5 + py / k, z + 0.5 + pz / k);
    let r = 0, g = 0, bl = 0;
    for (const c of v) if (c) { const h = palette.get(c); r += (h >> 16) & 255; g += (h >> 8) & 255; bl += h & 255; }
    col.push(r / n / 255, g / n / 255, bl / n / 255);
  }
  // a quad for every voxel face between solid and empty
  const faces: number[][] = [];
  for (let z = 1; z < S[2] - 1; z++) for (let y = 1; y < S[1] - 1; y++) for (let x = 1; x < S[0] - 1; x++) {
    const here = !!solid(x, y, z);
    for (let a = 0; a < 3; a++) {
      const nx = x + (a === 0 ? 1 : 0), ny = y + (a === 1 ? 1 : 0), nz = z + (a === 2 ? 1 : 0);
      if (here === !!solid(nx, ny, nz)) continue;
      const u = (a + 1) % 3, w = (a + 2) % 3;
      const c0 = [x, y, z];
      const cell = (du: number, dw: number) => { const c = [...c0]; c[u] -= du; c[w] -= dw; return vid[cid(c[0], c[1], c[2])]; };
      const q = [cell(1, 1), cell(0, 1), cell(0, 0), cell(1, 0)];
      if (q.some((i) => i < 0)) continue;
      faces.push(here ? q : q.slice().reverse());
    }
  }
  // relax vertices toward their neighbours for a smoother look
  if (o.smooth > 0) {
    const nb: Set<number>[] = Array.from({ length: pos.length / 3 }, () => new Set());
    for (const f of faces) for (let i = 0; i < 4; i++) { nb[f[i]].add(f[(i + 1) % 4]); nb[f[(i + 1) % 4]].add(f[i]); }
    for (let it = 0; it < o.smooth; it++) {
      const next = pos.slice();
      nb.forEach((s, i) => {
        if (!s.size) return;
        let x = 0, y = 0, z = 0;
        for (const j of s) { x += pos[j * 3]; y += pos[j * 3 + 1]; z += pos[j * 3 + 2]; }
        next[i * 3] = pos[i * 3] * 0.5 + (x / s.size) * 0.5; next[i * 3 + 1] = pos[i * 3 + 1] * 0.5 + (y / s.size) * 0.5; next[i * 3 + 2] = pos[i * 3 + 2] * 0.5 + (z / s.size) * 0.5;
      });
      pos.splice(0, pos.length, ...next);
    }
  }
  // bottom-centre pivot
  const cx = (b.min[0] + b.max[0] + 1) / 2, cz = (b.min[2] + b.max[2] + 1) / 2, by = b.min[1];
  const lines = ['# Voxelsmith smooth mesh', `# ${pos.length / 3} vertices, ${faces.length} faces`];
  for (let i = 0; i < pos.length; i += 3) {
    const wx = (lo[0] + pos[i] - cx) * o.scale, wy = (lo[1] + pos[i + 1] - by) * o.scale, wz = (lo[2] + pos[i + 2] - cz) * o.scale;
    const p = o.up === 'z' ? [wx, -wz, wy] : [wx, wy, wz];
    lines.push(`v ${p[0].toFixed(4)} ${p[1].toFixed(4)} ${p[2].toFixed(4)} ${col[i].toFixed(3)} ${col[i + 1].toFixed(3)} ${col[i + 2].toFixed(3)}`);
  }
  for (const f of faces) lines.push(`f ${f[0] + 1} ${f[1] + 1} ${f[2] + 1} ${f[3] + 1}`);
  return new TextEncoder().encode(lines.join('\n') + '\n');
}
