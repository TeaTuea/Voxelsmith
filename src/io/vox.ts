import { Palette } from '../core/Palette';
import { VoxelGrid } from '../core/VoxelGrid';
import { defaultMaterials, materialKey, type Material, type MatType } from '../core/Materials';
import { BinReader, BinWriter } from './bin';

/**
 * Reader/writer for the .vox voxel format (chunked RIFF-style, Z-up).
 * Our space is Y-up: vox (x, y, z) <-> ours (x, z, -y-1).
 * Models larger than 256 on any axis are written as several 256³ tiles placed
 * with transform nodes, so the whole model survives the round trip.
 */

const toOurs = (x: number, y: number, z: number): [number, number, number] => [x, z, -y - 1];
const toVox = (x: number, y: number, z: number): [number, number, number] => [x, -z - 1, y];

interface Model { size: [number, number, number]; xyzi: Uint8Array }
interface Node { layer?: number; type: 'TRN' | 'GRP' | 'SHP'; attrs: Record<string, string>; child?: number; children?: number[]; models?: number[]; frames?: number[]; frame?: Record<string, string>; keys?: Record<string, string>[] }

function readString(r: BinReader) {
  const n = r.i32();
  return new TextDecoder().decode(r.bytes(n));
}
function readDict(r: BinReader) {
  const n = r.i32();
  const d: Record<string, string> = {};
  for (let i = 0; i < n; i++) {
    const k = readString(r);
    d[k] = readString(r);
  }
  return d;
}

/** 3×3 rotation from the packed byte: rows as [index, sign]. */
function decodeRotation(b: number): number[][] {
  const i0 = b & 3, i1 = (b >> 2) & 3, i2 = 3 - i0 - i1;
  const s = [(b >> 4) & 1 ? -1 : 1, (b >> 5) & 1 ? -1 : 1, (b >> 6) & 1 ? -1 : 1];
  const m = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  m[0][i0] = s[0];
  m[1][i1] = s[1];
  m[2][i2] = s[2];
  return m;
}

/** Inverse of decodeRotation (rows are signed axis picks). */
function encodeRotation(m: number[][]): number {
  const idx = (row: number[]) => row.findIndex((v) => v !== 0);
  const i0 = idx(m[0]), i1 = idx(m[1]), i2 = idx(m[2]);
  return i0 | (i1 << 2) | ((m[0][i0] < 0 ? 1 : 0) << 4) | ((m[1][i1] < 0 ? 1 : 0) << 5) | ((m[2][i2] < 0 ? 1 : 0) << 6);
}
const isIdent = (m?: number[][]) => !m || (m[0][0] === 1 && m[1][1] === 1 && m[2][2] === 1);

function mul(a: number[][], b: number[][]) {
  return a.map((row) => [0, 1, 2].map((j) => row[0] * b[0][j] + row[1] * b[1][j] + row[2] * b[2][j]));
}
const IDENT = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];

/** One object (part) of a scene: voxels in world coordinates. */
export interface VoxObject {
  name: string; grid: VoxelGrid; visible: boolean;
  /** layer id from the file (kept so tools that use layers, like Teardown avatars, still work) */
  layer?: number;
  /** hidden because its layer is hidden (not hidden by itself) */
  layerHidden?: boolean;
  /** the part's rotation in the file (vox axes); written back so the part keeps its orientation */
  rot?: number[][];
  /** group path ("arms" or "body/arms") */
  group?: string;
  /** animation: one grid per frame (grid is frame 0) */
  frames?: VoxelGrid[];
  /** linked copy of another object (index in the list) moved by `offset` (our axes) */
  instanceOf?: number;
  offset?: [number, number, number];
}
export interface VoxLayer { id: number; attrs: Record<string, string> }

export interface VoxReadResult {
  /** all objects merged */
  grid: VoxelGrid;
  /** each shape in the scene graph as its own object (names from the file) */
  objects: VoxObject[];
  /** layers (LAYR) from the file, written back on save */
  layers: VoxLayer[];
  palette: Palette;
  models: number;
  materials: Material[];
  /** Voxelsmith's own settings (VSMX chunk; other apps skip it) */
  extra?: Record<string, unknown>;
  /** palette row names (8 colours per row, top row first), e.g. Teardown's material rows */
  notes: string[];
}

export function readVox(data: Uint8Array): VoxReadResult {
  const r = new BinReader(data);
  if (r.ascii(4) !== 'VOX ') throw new Error('Not a .vox file');
  r.i32(); // version
  const models: Model[] = [];
  const nodes = new Map<number, Node>();
  let palette: Palette | null = null;
  let pendingSize: [number, number, number] | null = null;
  const materials = defaultMaterials();
  let extra: Record<string, unknown> | undefined;
  let imap: Uint8Array | null = null;
  let rawNotes: string[] = [];
  const layers: VoxLayer[] = [];

  const readChunk = (end: number) => {
    while (r.pos < end && r.left >= 12) {
      const id = r.ascii(4);
      const contentSize = r.i32();
      const childSize = r.i32();
      const contentEnd = r.pos + contentSize;
      if (id === 'MAIN') {
        r.pos = contentEnd;
        readChunk(r.pos + childSize);
        continue;
      }
      if (id === 'SIZE') {
        pendingSize = [r.i32(), r.i32(), r.i32()];
      } else if (id === 'XYZI') {
        const n = r.i32();
        const xyzi = r.bytes(n * 4).slice();
        models.push({ size: pendingSize ?? [256, 256, 256], xyzi });
        pendingSize = null;
      } else if (id === 'RGBA') {
        const colors = [0];
        for (let i = 0; i < 255; i++) {
          const R = r.u8(), G = r.u8(), B = r.u8();
          r.u8();
          colors.push((R << 16) | (G << 8) | B);
        }
        palette = new Palette(colors);
      } else if (id === 'IMAP' && contentSize >= 256) {
        imap = r.bytes(256).slice();
      } else if (id === 'NOTE') {
        const n = r.i32();
        for (let i = 0; i < n && i < 256; i++) rawNotes.push(readString(r));
      } else if (id === 'VSMX') {
        try { extra = JSON.parse(new TextDecoder().decode(r.bytes(contentSize))); } catch { /* ignore */ }
      } else if (id === 'MATL') {
        const mid = r.i32();
        const d = readDict(r);
        if (mid > 0 && mid < 256) {
          const types: Record<string, MatType> = { _diffuse: 'diffuse', _metal: 'metal', _glass: 'glass', _emit: 'emit', _media: 'cloud', _plastic: 'plastic' };
          const m = materials[mid];
          let t: MatType = types[d._type] ?? 'diffuse';
          // "_metal" with no metalness is plastic
          if (d._type === '_metal' && !(+(d._metal ?? 0) > 0)) t = 'plastic';
          if (d._metal !== undefined && t === 'metal') m.metal = Math.max(0, Math.min(1, +d._metal));
          if (d._sp !== undefined) m.spec = Math.max(0, Math.min(1, (+d._sp - 1)));
          if (d._trans !== undefined) m.trans = Math.max(0, Math.min(1, +d._trans));
          if (d._d !== undefined) m.density = Math.max(0, Math.min(1, +d._d * 10));
          if (t === 'cloud') m.media = d._media_type === '_absorb' ? 'absorb' : d._media_type === '_emit' ? 'emit' : 'scatter';
          if (d._type === '_blend') t = +(d._trans ?? 0) > 0 ? 'glass' : +(d._metal ?? 0) > 0.5 ? 'metal' : 'diffuse';
          m.type = t;
          if (d._rough !== undefined) m.rough = Math.max(0, Math.min(1, +d._rough));
          if (d._ior !== undefined) m.ior = 1 + Math.max(0, +d._ior);
          if (d._emit !== undefined) m.emit = Math.max(0, +d._emit * Math.pow(10, +(d._flux ?? 0)) * 2);
          m.raw = d;
          m.rawKey = materialKey(m);
        }
      } else if (id === 'nTRN') {
        const nid = r.i32();
        const attrs = readDict(r);
        const child = r.i32();
        r.i32(); // reserved
        const layer = r.i32();
        const nf = r.i32();
        let frame: Record<string, string> = {};
        const keys: Record<string, string>[] = [];
        for (let i = 0; i < nf; i++) {
          const f = readDict(r);
          keys.push(f);
          if (i === 0) frame = f;
        }
        nodes.set(nid, { type: 'TRN', attrs, child, frame, layer, keys: nf > 1 ? keys : undefined });
      } else if (id === 'LAYR') {
        const lid = r.i32();
        layers.push({ id: lid, attrs: readDict(r) });
      } else if (id === 'nGRP') {
        const nid = r.i32();
        const attrs = readDict(r);
        const n = r.i32();
        const children: number[] = [];
        for (let i = 0; i < n; i++) children.push(r.i32());
        nodes.set(nid, { type: 'GRP', attrs, children });
      } else if (id === 'nSHP') {
        const nid = r.i32();
        const attrs = readDict(r);
        const n = r.i32();
        // animated shapes list one model per keyframe (_f)
        const list: { m: number; f: number }[] = [];
        for (let i = 0; i < n; i++) {
          const m = r.i32();
          list.push({ m, f: +(readDict(r)._f ?? 0) });
        }
        list.sort((a, b) => a.f - b.f);
        nodes.set(nid, { type: 'SHP', attrs, models: list.map((x) => x.m), frames: list.map((x) => x.f) });
      }
      r.pos = contentEnd + childSize;
    }
  };
  readChunk(data.length);

  let pal = palette ?? new Palette(defaultVoxPalette());
  const grid = new VoxelGrid();
  // A file can show colours in a different order than it stores them (IMAP).
  // Bring everything into display order so our palette looks the same as there.
  const remap = new Uint8Array(256).map((_, i) => i);
  if (imap) {
    const used = new Set<number>();
    for (let s = 0; s < 255; s++) {
      const idx = imap[s];
      if (idx === 0 || used.has(idx)) { imap = null; break; }
      used.add(idx);
    }
  }
  if (imap) {
    const colors = [0];
    const mats = [materials[0]];
    for (let s = 0; s < 255; s++) {
      const idx = imap[s];
      remap[idx] = s + 1;
      colors.push(pal.get(idx));
      mats.push(materials[idx]);
    }
    pal = new Palette(colors);
    materials.splice(0, 256, ...mats);
  }
  // row notes are stored bottom row first
  const notes = rawNotes.slice().reverse();

  const objects: VoxObject[] = [];
  const place = (m: Model, rot: number[][], t: number[], obj?: VoxObject, into?: VoxelGrid) => {
    const px = Math.floor(m.size[0] / 2), py = Math.floor(m.size[1] / 2), pz = Math.floor(m.size[2] / 2);
    const d = m.xyzi;
    for (let i = 0; i < d.length; i += 4) {
      const c = d[i + 3];
      if (!c) continue;
      const lx = d[i] - px, ly = d[i + 1] - py, lz = d[i + 2] - pz;
      const wx = t[0] + rot[0][0] * lx + rot[0][1] * ly + rot[0][2] * lz;
      const wy = t[1] + rot[1][0] * lx + rot[1][1] * ly + rot[1][2] * lz;
      const wz = t[2] + rot[2][0] * lx + rot[2][1] * ly + rot[2][2] * lz;
      const [x, y, z] = toOurs(wx, wy, wz);
      if (into) { into.set(x, y, z, remap[c]); continue; }
      if (!obj || obj.visible) grid.set(x, y, z, remap[c]);
      obj?.grid.set(x, y, z, remap[c]);
    }
  };

  if (nodes.size > 0 && nodes.has(0)) {
    const layerHidden = (l?: number) => l !== undefined && l >= 0 && layers.find((x) => x.id === l)?.attrs._hidden === '1';
    /** shape node -> first object made from it (later uses become instances) */
    const shpFirst = new Map<number, { idx: number; t: number[]; rot: number[][] }>();
    /** position keys from an animated transform: frame -> move (vox axes) from the first key */
    type Keys = { f: number; d: number[] }[];
    const visit = (id: number, rot: number[][], t: number[], depth: number, name = '', hidden = false, layer = -1, group = '', moves?: Keys) => {
      const n = nodes.get(id);
      if (!n || depth > 64) return;
      if (n.type === 'TRN') {
        const childIsGroup = nodes.get(n.child!)?.type === 'GRP';
        // a named transform above a group names the group, not the parts inside
        const nm = childIsGroup ? name : n.attrs['_name'] || name;
        const grp = childIsGroup && n.attrs['_name'] ? (group ? group + '/' : '') + n.attrs['_name'] : group;
        const hid = hidden || n.attrs['_hidden'] === '1';
        const lay = n.layer !== undefined && n.layer >= 0 ? n.layer : layer;
        const f = n.frame ?? {};
        const lt = (f['_t'] ?? '0 0 0').split(/\s+/).map(Number);
        const lr = f['_r'] !== undefined ? decodeRotation(+f['_r']) : IDENT;
        const nt = [
          t[0] + rot[0][0] * lt[0] + rot[0][1] * lt[1] + rot[0][2] * lt[2],
          t[1] + rot[1][0] * lt[0] + rot[1][1] * lt[1] + rot[1][2] * lt[2],
          t[2] + rot[2][0] * lt[0] + rot[2][1] * lt[1] + rot[2][2] * lt[2],
        ];
        let mv = moves;
        if (n.keys && !childIsGroup) {
          const k0 = lt;
          mv = n.keys.map((k) => {
            const kt = (k['_t'] ?? f['_t'] ?? '0 0 0').split(/\s+/).map(Number);
            const dl = [kt[0] - k0[0], kt[1] - k0[1], kt[2] - k0[2]];
            return { f: +(k['_f'] ?? 0), d: [0, 1, 2].map((a) => rot[a][0] * dl[0] + rot[a][1] * dl[1] + rot[a][2] * dl[2]) };
          }).sort((a, b) => a.f - b.f);
          if (mv.every((m) => !m.d[0] && !m.d[1] && !m.d[2])) mv = moves;
        }
        visit(n.child!, mul(rot, lr), nt, depth + 1, nm, hid, lay, grp, mv);
      } else if (n.type === 'GRP') {
        for (const c of n.children!) visit(c, rot, t, depth + 1, name, hidden, layer, group, moves);
      } else {
        const ms = n.models!.filter((mi) => models[mi]);
        if (!ms.length) return;
        const lh = layerHidden(layer);
        const obj: VoxObject = { name: name || `obj ${objects.length + 1}`, grid: new VoxelGrid(), visible: !hidden && !lh, layerHidden: lh && !hidden, rot: isIdent(rot) ? undefined : rot };
        if (layer >= 0) obj.layer = layer;
        if (group) obj.group = group;
        place(models[ms[0]], rot, t, obj);
        if (ms.length > 1) {
          // keyframes: a model holds until the next one
          const fr = n.frames!, last = Math.min(fr[fr.length - 1], 999);
          const keyed = ms.map((mi) => { const g = new VoxelGrid(); place(models[mi], rot, t, undefined, g); return g; });
          obj.frames = [];
          for (let f = 0, k = 0; f <= last; f++) {
            while (k + 1 < fr.length && fr[k + 1] <= f) k++;
            obj.frames.push(f === 0 ? obj.grid : keyed[k].clone());
          }
          if (obj.frames.length < 2) delete obj.frames;
        }
        if (moves && moves.length > 1) {
          // position keys hold until the next one; each frame is the shape moved there
          const last = Math.min(Math.max(moves[moves.length - 1].f, (obj.frames?.length ?? 1) - 1), 999);
          const src = obj.frames ?? [obj.grid];
          const out: VoxelGrid[] = [];
          for (let f = 0, k = 0; f <= last; f++) {
            while (k + 1 < moves.length && moves[k + 1].f <= f) k++;
            const d = moves[k].d, dd = [d[0], d[2], -d[1]];
            const g = src[Math.min(f, src.length - 1)];
            if (!dd[0] && !dd[1] && !dd[2]) { out.push(f === 0 ? g : g.clone()); continue; }
            const ng = new VoxelGrid();
            g.forEach((x, y, z, v) => ng.set(x + dd[0], y + dd[1], z + dd[2], v));
            out.push(ng);
          }
          if (out.length > 1) { obj.frames = out; obj.grid = out[0]; }
        }
        const first = shpFirst.get(id);
        if (first && JSON.stringify(first.rot) === JSON.stringify(rot)) {
          const d = [t[0] - first.t[0], t[1] - first.t[1], t[2] - first.t[2]];
          obj.instanceOf = first.idx;
          obj.offset = [d[0], d[2], -d[1]];
        }
        if (obj.grid.count || obj.frames) {
          if (!first) shpFirst.set(id, { idx: objects.length, t, rot });
          objects.push(obj);
        }
      }
    };
    visit(0, IDENT, [0, 0, 0], 0);
  } else {
    // no scene graph: models sit at the origin with their corner at 0
    for (const m of models) {
      const d = m.xyzi;
      for (let i = 0; i < d.length; i += 4) {
        if (!d[i + 3]) continue;
        const [x, y, z] = toOurs(d[i], d[i + 1], d[i + 2]);
        grid.set(x, y, z, remap[d[i + 3]]);
      }
    }
  }
  if (!objects.length) objects.push({ name: '', grid: grid.clone(), visible: true });
  return { grid, objects, layers, palette: pal, models: models.length, materials, extra, notes };
}

function writeString(w: BinWriter, s: string) {
  const b = new TextEncoder().encode(s);
  w.i32(b.length);
  w.bytes(b);
}
function writeDict(w: BinWriter, d: Record<string, string>) {
  const keys = Object.keys(d);
  w.i32(keys.length);
  for (const k of keys) { writeString(w, k); writeString(w, d[k]); }
}

function chunk(w: BinWriter, id: string, content: (w: BinWriter) => void) {
  w.ascii(id);
  const sizeAt = w.pos;
  w.i32(0);
  w.i32(0);
  const start = w.pos;
  content(w);
  w.setI32(sizeAt, w.pos - start);
}

export const VOX_TILE = 256;

export function writeVox(grid: VoxelGrid, palette: Palette, materials?: Material[], extra?: Record<string, unknown>, notes?: string[]): Uint8Array {
  return writeVoxScene([{ name: '', grid, visible: true }], palette, materials, extra, notes);
}

type Tile = { origin: [number, number, number]; vox: number[]; min: number[]; max: number[] };

/** Voxels of a grid in vox space (rotated parts unrotated into their local axes). */
function voxCells(grid: VoxelGrid, R?: number[][]): number[] {
  const out: number[] = [];
  grid.forEach((x, y, z, c) => {
    const v = toVox(x, y, z);
    if (R) out.push(R[0][0] * v[0] + R[1][0] * v[1] + R[2][0] * v[2], R[0][1] * v[0] + R[1][1] * v[1] + R[2][1] * v[2], R[0][2] * v[0] + R[1][2] * v[1] + R[2][2] * v[2], c);
    else out.push(v[0], v[1], v[2], c);
  });
  return out;
}

/** Bucket cells into 256³ tiles starting at `gmin` (objects bigger than 256 split up). */
function tilesOfCells(cells: number[], gmin: number[]): Tile[] {
  const tiles = new Map<string, Tile>();
  for (let i = 0; i < cells.length; i += 4) {
    const v = [cells[i], cells[i + 1], cells[i + 2]];
    const tx = Math.floor((v[0] - gmin[0]) / VOX_TILE), ty = Math.floor((v[1] - gmin[1]) / VOX_TILE), tz = Math.floor((v[2] - gmin[2]) / VOX_TILE);
    const key = tx + ',' + ty + ',' + tz;
    let t = tiles.get(key);
    if (!t) { t = { origin: [gmin[0] + tx * VOX_TILE, gmin[1] + ty * VOX_TILE, gmin[2] + tz * VOX_TILE], vox: [], min: [255, 255, 255], max: [0, 0, 0] }; tiles.set(key, t); }
    const l = [v[0] - t.origin[0], v[1] - t.origin[1], v[2] - t.origin[2]];
    for (let a = 0; a < 3; a++) { if (l[a] < t.min[a]) t.min[a] = l[a]; if (l[a] > t.max[a]) t.max[a] = l[a]; }
    t.vox.push(l[0], l[1], l[2], cells[i + 3]);
  }
  return [...tiles.values()];
}

function minOf(cells: number[], acc = [Infinity, Infinity, Infinity]) {
  for (let i = 0; i < cells.length; i += 4) for (let a = 0; a < 3; a++) if (cells[i + a] < acc[a]) acc[a] = cells[i + a];
  return acc;
}

/** A shape node to write: one model per frame, all placed at the same centre. */
interface ShapeOut { models: { size: number[]; vox: number[] }[]; center: number[]; rot?: number[][] }
interface EntryOut { shape: number; name: string; hidden: boolean; layer: number; group: string; t: number[]; rot?: number[][]; keys?: { f: number; d: number[] }[] }

/** If every frame is the first frame moved, the move of each frame (our axes); otherwise null. */
function translationsOf(frames: VoxelGrid[]): number[][] | null {
  const b0 = frames[0].bounds();
  if (!b0) return null;
  const n = frames[0].count;
  const out: number[][] = [];
  for (const g of frames) {
    const b = g.bounds();
    if (!b || g.count !== n) return null;
    const d = [b.min[0] - b0.min[0], b.min[1] - b0.min[1], b.min[2] - b0.min[2]];
    let same = true;
    frames[0].forEach((x, y, z, v) => { if (same && g.get(x + d[0], y + d[1], z + d[2]) !== v) same = false; });
    if (!same) return null;
    out.push(d);
  }
  return out.every((d) => !d[0] && !d[1] && !d[2]) ? null : out;
}

/** Write a scene: every object becomes its own named shape, like other voxel editors expect. */
const OUR_MATL_KEYS = new Set(['_type', '_metal', '_rough', '_sp', '_trans', '_d', '_media_type', '_ior', '_emit', '_flux', '_plastic']);

export function writeVoxScene(objects: VoxObject[], palette: Palette, materials?: Material[], extra?: Record<string, unknown>, notes?: string[], layers?: VoxLayer[]): Uint8Array {
  const shapes: ShapeOut[] = [];
  const entries: EntryOut[] = [];
  /** object index -> its single shape (only for objects written as one shape, so instances can point at it) */
  const shapeOf = new Map<number, number>();
  const centreOf = (t: Tile, minL: number[], size: number[], R?: number[][]) => {
    const o = [t.origin[0] + minL[0], t.origin[1] + minL[1], t.origin[2] + minL[2]];
    const c = [o[0] + Math.floor(size[0] / 2), o[1] + Math.floor(size[1] / 2), o[2] + Math.floor(size[2] / 2)];
    return R ? [0, 1, 2].map((i) => R[i][0] * c[0] + R[i][1] * c[1] + R[i][2] * c[2]) : c;
  };
  objects.forEach((o, oi) => {
    const R = isIdent(o.rot) ? undefined : o.rot!;
    const base = { name: o.name, hidden: !o.visible && !o.layerHidden, layer: o.layer ?? 0, group: o.group ?? '', rot: R };
    // linked copy: another transform pointing at the original's shape
    const src = o.instanceOf !== undefined ? shapeOf.get(o.instanceOf) : undefined;
    if (src !== undefined && objects[o.instanceOf!] && JSON.stringify(objects[o.instanceOf!].rot ?? null) === JSON.stringify(o.rot ?? null)) {
      const d = o.offset ?? [0, 0, 0];
      const c = shapes[src].center;
      entries.push({ ...base, shape: src, t: [c[0] + d[0], c[1] - d[2], c[2] + d[1]] });
      return;
    }
    const frames = o.frames && o.frames.length > 1 ? o.frames : [o.grid];
    // frames that only move the first one: write one model with position keys
    const moves = frames.length > 1 ? translationsOf(frames) : null;
    if (moves) {
      const c0 = voxCells(frames[0], R);
      const g0 = minOf(c0, [Infinity, Infinity, Infinity]);
      const tiles = tilesOfCells(c0, g0);
      if (tiles.length === 1) {
        const t = tiles[0];
        const size = [t.max[0] - t.min[0] + 1, t.max[1] - t.min[1] + 1, t.max[2] - t.min[2] + 1];
        const vox = t.vox.map((v, i) => (i % 4 === 3 ? v : v - t.min[i % 4]));
        const center = centreOf(t, t.min, size, R);
        shapeOf.set(oi, shapes.length);
        const keys: { f: number; d: number[] }[] = [];
        moves.forEach((d, f) => {
          const vd = [d[0], -d[2], d[1]];
          const prev = keys[keys.length - 1];
          if (!prev || prev.d.join() !== vd.join()) keys.push({ f, d: vd });
        });
        entries.push({ ...base, shape: shapes.length, t: center, keys });
        shapes.push({ models: [{ size, vox }], center, rot: R });
        return;
      }
    }
    const cells = frames.map((g) => voxCells(g, R));
    const gmin = cells.reduce((acc, c) => minOf(c, acc), [Infinity, Infinity, Infinity]);
    if (!isFinite(gmin[0])) return;
    if (frames.length > 1) {
      // animated: every frame in one shared box (falls back to frame 0 if bigger than a tile)
      const tiles = cells.map((c) => tilesOfCells(c, gmin));
      if (tiles.every((t) => t.length <= 1)) {
        const mn = [255, 255, 255], mx = [0, 0, 0];
        for (const ts of tiles) for (const t of ts) for (let a = 0; a < 3; a++) { mn[a] = Math.min(mn[a], t.min[a]); mx[a] = Math.max(mx[a], t.max[a]); }
        const size = [mx[0] - mn[0] + 1, mx[1] - mn[1] + 1, mx[2] - mn[2] + 1];
        const origin = tiles.find((t) => t.length)![0].origin;
        const models = tiles.map((ts) => ({ size, vox: (ts[0]?.vox ?? []).map((v, i) => (i % 4 === 3 ? v : v - mn[i % 4])) }));
        const center = centreOf({ origin, vox: [], min: mn, max: mx }, mn, size, R);
        shapeOf.set(oi, shapes.length);
        entries.push({ ...base, shape: shapes.length, t: center });
        shapes.push({ models, center, rot: R });
        return;
      }
    }
    const tiles = tilesOfCells(cells[0], gmin);
    for (const t of tiles) {
      const size = [t.max[0] - t.min[0] + 1, t.max[1] - t.min[1] + 1, t.max[2] - t.min[2] + 1];
      const vox = t.vox.map((v, i) => (i % 4 === 3 ? v : v - t.min[i % 4]));
      const center = centreOf(t, t.min, size, R);
      if (tiles.length === 1) shapeOf.set(oi, shapes.length);
      entries.push({ ...base, shape: shapes.length, t: center });
      shapes.push({ models: [{ size, vox }], center, rot: R });
    }
  });
  if (!entries.length) { shapes.push({ models: [{ size: [1, 1, 1], vox: [] }], center: [0, 0, 0] }); entries.push({ shape: 0, name: '', hidden: false, layer: 0, group: '', t: [0, 0, 0] }); }

  const w = new BinWriter();
  w.ascii('VOX ');
  w.i32(150);
  w.ascii('MAIN');
  w.i32(0);
  const childAt = w.pos;
  w.i32(0);
  const childStart = w.pos;

  // models, numbered in shape order
  const firstModel: number[] = [];
  let mcount = 0;
  for (const sh of shapes) {
    firstModel.push(mcount);
    for (const m of sh.models) {
      chunk(w, 'SIZE', (w) => { w.i32(m.size[0]); w.i32(m.size[1]); w.i32(m.size[2]); });
      chunk(w, 'XYZI', (w) => {
        w.i32(m.vox.length / 4);
        for (let i = 0; i < m.vox.length; i++) w.u8(m.vox[i]);
      });
      mcount++;
    }
  }

  // scene graph: root TRN(0) -> GRP(1) -> [TRN -> SHP] per entry, grouped entries under TRN(name) -> GRP
  let nextId = 2;
  const shpNode = new Map<number, number>();
  const nodesOut: ((w: BinWriter) => void)[] = [];
  const writeEntry = (e: EntryOut): number => {
    const tid = nextId++;
    let sid = shpNode.get(e.shape);
    const newShape = sid === undefined;
    if (newShape) { sid = nextId++; shpNode.set(e.shape, sid); }
    nodesOut.push(() => chunk(w, 'nTRN', (w) => {
      const attrs: Record<string, string> = {};
      if (e.name) attrs._name = e.name;
      if (e.hidden) attrs._hidden = '1';
      const keys = e.keys && e.keys.length > 1 ? e.keys : [{ f: -1, d: [0, 0, 0] }];
      w.i32(tid); writeDict(w, attrs); w.i32(sid!); w.i32(-1); w.i32(e.layer); w.i32(keys.length);
      for (const k of keys) {
        const fr: Record<string, string> = {};
        if (e.rot) fr._r = String(encodeRotation(e.rot));
        fr._t = `${e.t[0] + k.d[0]} ${e.t[1] + k.d[1]} ${e.t[2] + k.d[2]}`;
        if (k.f >= 0) fr._f = String(k.f);
        writeDict(w, fr);
      }
    }));
    if (newShape) {
      const sh = shapes[e.shape], s0 = firstModel[e.shape];
      nodesOut.push(() => chunk(w, 'nSHP', (w) => {
        w.i32(sid!); writeDict(w, {}); w.i32(sh.models.length);
        sh.models.forEach((_, k) => { w.i32(s0 + k); writeDict(w, sh.models.length > 1 ? { _f: String(k) } : {}); });
      }));
    }
    return tid;
  };
  const rootChildren: number[] = [];
  const groups = new Map<string, EntryOut[]>();
  for (const e of entries) {
    if (!e.group) { rootChildren.push(writeEntry(e)); continue; }
    if (!groups.has(e.group)) { groups.set(e.group, []); rootChildren.push(-groups.size); }
    groups.get(e.group)!.push(e);
  }
  const groupIds: number[] = [];
  for (const [gname, list] of groups) {
    const tid = nextId++, gid = nextId++;
    groupIds.push(tid);
    const kids = list.map(writeEntry);
    nodesOut.push(() => chunk(w, 'nTRN', (w) => { w.i32(tid); writeDict(w, { _name: gname }); w.i32(gid); w.i32(-1); w.i32(list[0].layer); w.i32(1); writeDict(w, {}); }));
    nodesOut.push(() => chunk(w, 'nGRP', (w) => { w.i32(gid); writeDict(w, {}); w.i32(kids.length); for (const k of kids) w.i32(k); }));
  }
  const rootList = rootChildren.map((c) => (c < 0 ? groupIds[-c - 1] : c));
  chunk(w, 'nTRN', (w) => {
    w.i32(0); writeDict(w, {}); w.i32(1); w.i32(-1); w.i32(-1); w.i32(1); writeDict(w, {});
  });
  chunk(w, 'nGRP', (w) => {
    w.i32(1); writeDict(w, {}); w.i32(rootList.length);
    for (const c of rootList) w.i32(c);
  });
  for (const f of nodesOut) f(w);
  for (const l of layers ?? []) chunk(w, 'LAYR', (w) => { w.i32(l.id); writeDict(w, l.attrs); w.i32(-1); });
  chunk(w, 'RGBA', (w) => {
    for (let i = 1; i <= 256; i++) {
      const c = i < 256 ? palette.get(i) : 0;
      w.u8((c >> 16) & 255); w.u8((c >> 8) & 255); w.u8(c & 255); w.u8(255);
    }
  });
  if (materials) {
    for (let i = 1; i < 256; i++) {
      const m = materials[i];
      // unedited since load: write it back exactly as the file had it (keeps keys other tools rely on)
      if (m.raw && m.rawKey === materialKey(m)) { const raw = m.raw; chunk(w, 'MATL', (w) => { w.i32(i); writeDict(w, raw); }); continue; }
      if (m.type === 'diffuse' && !m.raw) continue;
      // edited: write our keys, but keep any others the file had
      const d: Record<string, string> = {};
      for (const [k, v] of Object.entries(m.raw ?? {})) if (!OUR_MATL_KEYS.has(k)) d[k] = v;
      d._type = '_' + m.type;
      if (m.type === 'metal') { d._metal = String(m.metal); d._rough = String(m.rough); }
      if (m.type === 'plastic') { d._type = '_metal'; d._metal = '0'; d._rough = String(m.rough); d._sp = String(1 + m.spec); }
      if (m.type === 'cloud') {
        d._type = '_media'; d._media_type = m.media === 'absorb' ? '_absorb' : m.media === 'emit' ? '_emit' : '_scatter'; d._d = String(m.density / 10);
        if (m.media === 'emit') { const k = m.emit > 2 ? Math.ceil(Math.log10(m.emit / 2)) : 0; d._emit = String(m.emit / 2 / Math.pow(10, k)); d._flux = String(k); }
      }
      if (m.type === 'glass') { d._trans = String(m.trans); d._rough = String(m.rough); d._ior = String(+(m.ior - 1).toFixed(3)); }
      if (m.type === 'emit') { d._emit = String(Math.min(1, m.emit / 2)); d._flux = m.emit > 2 ? String(Math.ceil(Math.log10(m.emit / 2))) : '0'; }
      chunk(w, 'MATL', (w) => { w.i32(i); writeDict(w, d); });
    }
  }
  if (notes && notes.some((n) => n)) {
    const rows = Array.from({ length: 32 }, (_, i) => notes[i] ?? '').reverse();
    chunk(w, 'NOTE', (w) => { w.i32(rows.length); for (const n of rows) writeString(w, n); });
  }
  if (extra) chunk(w, 'VSMX', (w) => w.bytes(new TextEncoder().encode(JSON.stringify(extra))));
  w.setI32(childAt, w.pos - childStart);
  return w.result();
}

/** Fallback when a file has no RGBA chunk: a simple generated palette. */
function defaultVoxPalette(): number[] {
  const out = [0];
  // 6x6x6 colour cube + greys, close to what files without a palette expect
  for (let r = 5; r >= 0; r--) for (let g = 5; g >= 0; g--) for (let b = 5; b >= 0; b--) out.push(((r * 51) << 16) | ((g * 51) << 8) | (b * 51));
  while (out.length < 256) {
    const v = Math.round(((256 - out.length) / 40) * 255) & 255;
    out.push((v << 16) | (v << 8) | v);
  }
  return out.slice(0, 256);
}
