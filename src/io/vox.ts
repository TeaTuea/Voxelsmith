import { Palette } from '../core/Palette';
import { VoxelGrid } from '../core/VoxelGrid';
import { defaultMaterials, type Material, type MatType } from '../core/Materials';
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
interface Node { layer?: number; type: 'TRN' | 'GRP' | 'SHP'; attrs: Record<string, string>; child?: number; children?: number[]; models?: number[]; frame?: Record<string, string> }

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
          const types: Record<string, MatType> = { _diffuse: 'diffuse', _metal: 'metal', _glass: 'glass', _emit: 'emit', _media: 'diffuse' };
          const m = materials[mid];
          let t: MatType = types[d._type] ?? 'diffuse';
          // "_metal" with no metalness means plastic: render it as plain diffuse
          if (d._type === '_metal' && !(+(d._metal ?? 0) > 0)) t = 'diffuse';
          if (d._type === '_blend') t = +(d._trans ?? 0) > 0 ? 'glass' : +(d._metal ?? 0) > 0.5 ? 'metal' : 'diffuse';
          m.type = t;
          if (d._rough !== undefined) m.rough = Math.max(0, Math.min(1, +d._rough));
          if (d._ior !== undefined) m.ior = 1 + Math.max(0, +d._ior);
          if (d._emit !== undefined) m.emit = Math.max(0, +d._emit * Math.pow(10, +(d._flux ?? 0)) * 2);
        }
      } else if (id === 'nTRN') {
        const nid = r.i32();
        const attrs = readDict(r);
        const child = r.i32();
        r.i32(); // reserved
        const layer = r.i32();
        const nf = r.i32();
        let frame: Record<string, string> = {};
        for (let i = 0; i < nf; i++) {
          const f = readDict(r);
          if (i === 0) frame = f;
        }
        nodes.set(nid, { type: 'TRN', attrs, child, frame, layer });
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
        // animated shapes list one model per frame (_f): keep only the first frame
        let first: { m: number; f: number } | null = null;
        for (let i = 0; i < n; i++) {
          const m = r.i32();
          const f = +(readDict(r)._f ?? 0);
          if (!first || f < first.f) first = { m, f };
        }
        nodes.set(nid, { type: 'SHP', attrs, models: first ? [first.m] : [] });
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
  const place = (m: Model, rot: number[][], t: number[], obj?: VoxObject) => {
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
      if (!obj || obj.visible) grid.set(x, y, z, remap[c]);
      obj?.grid.set(x, y, z, remap[c]);
    }
  };

  if (nodes.size > 0 && nodes.has(0)) {
    const layerHidden = (l?: number) => l !== undefined && l >= 0 && layers.find((x) => x.id === l)?.attrs._hidden === '1';
    const visit = (id: number, rot: number[][], t: number[], depth: number, name = '', hidden = false, layer = -1) => {
      const n = nodes.get(id);
      if (!n || depth > 64) return;
      if (n.type === 'TRN') {
        const nm = n.attrs['_name'] || name;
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
        visit(n.child!, mul(rot, lr), nt, depth + 1, nm, hid, lay);
      } else if (n.type === 'GRP') {
        for (const c of n.children!) visit(c, rot, t, depth + 1, name, hidden, layer);
      } else {
        for (const mi of n.models!) if (models[mi]) {
          const lh = layerHidden(layer);
          const obj: VoxObject = { name: name || `obj ${objects.length + 1}`, grid: new VoxelGrid(), visible: !hidden && !lh, layerHidden: lh && !hidden, rot: isIdent(rot) ? undefined : rot };
          if (layer >= 0) obj.layer = layer;
          place(models[mi], rot, t, obj);
          if (obj.grid.count) objects.push(obj);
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

type Tile = { origin: [number, number, number]; vox: number[]; min: number[]; max: number[]; name: string; hidden: boolean; layer: number; rot?: number[][] };

/** One object's voxels in vox space, bucketed into 256³ tiles (objects bigger than 256 split up). */
function tilesOf(grid: VoxelGrid, name: string, hidden: boolean, layer = 0, rot?: number[][]): Tile[] {
  const tiles = new Map<string, Tile>();
  // rotated parts are stored unrotated (local axes), like the file had them
  const R = isIdent(rot) ? undefined : rot!;
  const toVoxL = (x: number, y: number, z: number): number[] => {
    const v = toVox(x, y, z);
    if (!R) return v;
    return [0, 1, 2].map((j) => R[0][j] * v[0] + R[1][j] * v[1] + R[2][j] * v[2]); // Rᵀ·v
  };
  let gmin = [Infinity, Infinity, Infinity];
  grid.forEach((x, y, z) => {
    const v = toVoxL(x, y, z);
    for (let a = 0; a < 3; a++) if (v[a] < gmin[a]) gmin[a] = v[a];
  });
  if (!isFinite(gmin[0])) return [];
  grid.forEach((x, y, z, c) => {
    const v = toVoxL(x, y, z);
    const tx = Math.floor((v[0] - gmin[0]) / VOX_TILE), ty = Math.floor((v[1] - gmin[1]) / VOX_TILE), tz = Math.floor((v[2] - gmin[2]) / VOX_TILE);
    const key = tx + ',' + ty + ',' + tz;
    let t = tiles.get(key);
    if (!t) {
      t = { origin: [gmin[0] + tx * VOX_TILE, gmin[1] + ty * VOX_TILE, gmin[2] + tz * VOX_TILE], vox: [], min: [255, 255, 255], max: [0, 0, 0], name, hidden, layer, rot: R };
      tiles.set(key, t);
    }
    const l = [v[0] - t.origin[0], v[1] - t.origin[1], v[2] - t.origin[2]];
    for (let a = 0; a < 3; a++) {
      if (l[a] < t.min[a]) t.min[a] = l[a];
      if (l[a] > t.max[a]) t.max[a] = l[a];
    }
    t.vox.push(l[0], l[1], l[2], c);
  });
  return [...tiles.values()];
}

/** Write a scene: every object becomes its own named shape, like other voxel editors expect. */
export function writeVoxScene(objects: VoxObject[], palette: Palette, materials?: Material[], extra?: Record<string, unknown>, notes?: string[], layers?: VoxLayer[]): Uint8Array {
  const list: Tile[] = [];
  for (const o of objects) list.push(...tilesOf(o.grid, o.name, !o.visible && !o.layerHidden, o.layer ?? 0, o.rot));
  if (list.length === 0) list.push({ origin: [0, 0, 0], vox: [], min: [0, 0, 0], max: [0, 0, 0], name: '', hidden: false, layer: 0 });

  const w = new BinWriter();
  w.ascii('VOX ');
  w.i32(150);
  w.ascii('MAIN');
  w.i32(0);
  const childAt = w.pos;
  w.i32(0);
  const childStart = w.pos;

  const placements: [number, number, number][] = [];
  for (const t of list) {
    // shrink each model to its content so we don't waste space
    const size: [number, number, number] = [t.max[0] - t.min[0] + 1, t.max[1] - t.min[1] + 1, t.max[2] - t.min[2] + 1];
    chunk(w, 'SIZE', (w) => { w.i32(size[0]); w.i32(size[1]); w.i32(size[2]); });
    chunk(w, 'XYZI', (w) => {
      w.i32(t.vox.length / 4);
      for (let i = 0; i < t.vox.length; i += 4) {
        w.u8(t.vox[i] - t.min[0]); w.u8(t.vox[i + 1] - t.min[1]); w.u8(t.vox[i + 2] - t.min[2]); w.u8(t.vox[i + 3]);
      }
    });
    const o = [t.origin[0] + t.min[0], t.origin[1] + t.min[1], t.origin[2] + t.min[2]];
    const c = [o[0] + Math.floor(size[0] / 2), o[1] + Math.floor(size[1] / 2), o[2] + Math.floor(size[2] / 2)];
    // world position of the model centre (rotated parts: R·c)
    const R = t.rot;
    placements.push(R ? [0, 1, 2].map((i) => R[i][0] * c[0] + R[i][1] * c[1] + R[i][2] * c[2]) as [number, number, number] : c as [number, number, number]);
  }

  // scene graph: root TRN(0) -> GRP(1) -> [TRN -> SHP] per model
  chunk(w, 'nTRN', (w) => {
    w.i32(0); writeDict(w, {}); w.i32(1); w.i32(-1); w.i32(-1); w.i32(1); writeDict(w, {});
  });
  chunk(w, 'nGRP', (w) => {
    w.i32(1); writeDict(w, {}); w.i32(list.length);
    for (let i = 0; i < list.length; i++) w.i32(2 + i * 2);
  });
  for (let i = 0; i < list.length; i++) {
    const p = placements[i];
    chunk(w, 'nTRN', (w) => {
      const attrs: Record<string, string> = {};
      if (list[i].name) attrs._name = list[i].name;
      if (list[i].hidden) attrs._hidden = '1';
      w.i32(2 + i * 2); writeDict(w, attrs); w.i32(3 + i * 2); w.i32(-1); w.i32(list[i].layer); w.i32(1);
      const fr: Record<string, string> = {};
      if (list[i].rot) fr._r = String(encodeRotation(list[i].rot!));
      fr._t = `${p[0]} ${p[1]} ${p[2]}`;
      writeDict(w, fr);
    });
    chunk(w, 'nSHP', (w) => {
      w.i32(3 + i * 2); writeDict(w, {}); w.i32(1); w.i32(i); writeDict(w, {});
    });
  }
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
      if (m.type === 'diffuse') continue;
      const d: Record<string, string> = { _type: '_' + m.type };
      if (m.type === 'metal') { d._metal = '1'; d._rough = String(m.rough); }
      if (m.type === 'glass') { d._trans = '1'; d._rough = String(m.rough); d._ior = String(+(m.ior - 1).toFixed(3)); }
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
