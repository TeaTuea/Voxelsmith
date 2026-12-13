import { Palette } from '../core/Palette';
import { VoxelGrid } from '../core/VoxelGrid';

export interface Imported { objects: { name: string; grid: VoxelGrid }[]; palette: Palette }

/** Collects true colours, then makes a 255-colour palette (most used kept, the rest mapped to the nearest). */
class ColorBank {
  counts = new Map<number, number>();
  cells: { o: number; x: number; y: number; z: number; c: number }[] = [];
  add(o: number, x: number, y: number, z: number, c: number) {
    c &= 0xffffff;
    this.counts.set(c, (this.counts.get(c) ?? 0) + 1);
    this.cells.push({ o, x, y, z, c });
  }
  build(names: string[]): Imported {
    const keep = [...this.counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 255).map(([c]) => c);
    const idx = new Map<number, number>();
    keep.forEach((c, i) => idx.set(c, i + 1));
    const near = (c: number) => {
      let best = 1, bd = Infinity;
      keep.forEach((k, i) => {
        const dr = ((c >> 16) & 255) - ((k >> 16) & 255), dg = ((c >> 8) & 255) - ((k >> 8) & 255), db = (c & 255) - (k & 255);
        const d = dr * dr * 0.3 + dg * dg * 0.59 + db * db * 0.11;
        if (d < bd) { bd = d; best = i + 1; }
      });
      idx.set(c, best);
      return best;
    };
    const grids = names.map(() => new VoxelGrid());
    for (const v of this.cells) grids[v.o].set(v.x, v.y, v.z, idx.get(v.c) ?? near(v.c));
    const colors = [0, ...keep];
    while (colors.length < 256) colors.push(0x000000);
    const pal = new Palette(colors);
    return { objects: names.map((name, i) => ({ name, grid: grids[i] })).filter((o) => o.grid.count), palette: pal };
  }
}

/** Qubicle binary (.qb). */
export function readQB(data: Uint8Array): Imported {
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let p = 4;
  const u32 = () => { const v = dv.getUint32(p, true); p += 4; return v; };
  const i32 = () => { const v = dv.getInt32(p, true); p += 4; return v; };
  const bgra = u32() === 1, rightHanded = u32() === 1, compressed = u32() === 1;
  u32(); // visibility mask: alpha 0 still means empty
  const n = u32();
  const bank = new ColorBank();
  const names: string[] = [];
  for (let m = 0; m < n; m++) {
    const len = data[p++];
    names.push(new TextDecoder().decode(data.subarray(p, p + len)));
    p += len;
    const sx = u32(), sy = u32(), sz = u32();
    const px = i32(), py = i32(), pz = i32();
    const put = (x: number, y: number, z: number, raw: number) => {
      const a = raw >>> 24;
      if (!a) return;
      const r = raw & 255, g = (raw >> 8) & 255, b = (raw >> 16) & 255;
      const c = bgra ? (b << 16) | (g << 8) | r : (r << 16) | (g << 8) | b;
      const Z = rightHanded ? pz + z : -(pz + z) - 1;
      bank.add(m, px + x, py + y, Z, c);
    };
    if (!compressed) {
      for (let z = 0; z < sz; z++) for (let y = 0; y < sy; y++) for (let x = 0; x < sx; x++) put(x, y, z, u32());
    } else {
      for (let z = 0; z < sz; z++) {
        let i = 0;
        for (;;) {
          const d = u32();
          if (d === 6) break; // next slice
          if (d === 2) { // run
            const count = u32(), v = u32();
            for (let k = 0; k < count; k++, i++) put(i % sx, Math.floor(i / sx), z, v);
          } else { put(i % sx, Math.floor(i / sx), z, d); i++; }
        }
      }
    }
  }
  return bank.build(names);
}

/** XRAW volume (z up). */
export function readXRAW(data: Uint8Array): Imported {
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (String.fromCharCode(...data.subarray(0, 4)) !== 'XRAW') throw new Error('Not an XRAW file');
  const type = data[4], ch = data[5], bits = data[6], ibits = data[7];
  let p = 8;
  const u32 = () => { const v = dv.getUint32(p, true); p += 4; return v; };
  const W = u32(), H = u32(), D = u32(), np = u32();
  const bpc = bits / 8;
  const chan = (q: number) => {
    if (bits === 8) return data[q];
    if (bits === 16) return dv.getUint16(q, true) >> 8;
    return type === 2 ? Math.round(Math.max(0, Math.min(1, dv.getFloat32(q, true))) * 255) : dv.getUint32(q, true) >>> 24;
  };
  const color = (q: number) => {
    const r = chan(q), g = chan(q + bpc), b = chan(q + 2 * bpc), a = ch > 3 ? chan(q + 3 * bpc) : 255;
    return { c: (r << 16) | (g << 8) | b, a };
  };
  const n = W * H * D;
  const vox = p;
  const stride = ibits ? ibits / 8 : ch * bpc;
  const palAt = vox + n * stride;
  const bank = new ColorBank();
  for (let z = 0; z < D; z++) for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = x + W * (y + H * z);
    let col: { c: number; a: number };
    if (ibits) {
      const k = ibits === 8 ? data[vox + i] : dv.getUint16(vox + i * 2, true);
      if (k >= np) continue;
      col = color(palAt + k * ch * bpc);
      if (ch <= 3 && k === 0) continue;
    } else col = color(vox + i * stride);
    if (!col.a) continue;
    bank.add(0, x, z, -y - 1, col.c);
  }
  return bank.build(['xraw']);
}

// ---------------------------------------------------------------- schematic
async function gunzip(data: Uint8Array): Promise<Uint8Array> {
  if (data[0] !== 0x1f || data[1] !== 0x8b) return data;
  const ds = new DecompressionStream('gzip');
  return new Uint8Array(await new Response(new Blob([data as BlobPart]).stream().pipeThrough(ds)).arrayBuffer());
}
type NbtVal = number | bigint | string | Uint8Array | Int32Array | NbtVal[] | { [k: string]: NbtVal };
function readNBT(d: Uint8Array): { [k: string]: NbtVal } {
  const dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
  let p = 0;
  const str = () => { const n = dv.getUint16(p); p += 2; const s = new TextDecoder().decode(d.subarray(p, p + n)); p += n; return s; };
  const val = (t: number): NbtVal => {
    switch (t) {
      case 1: return dv.getInt8(p++);
      case 2: { const v = dv.getInt16(p); p += 2; return v; }
      case 3: { const v = dv.getInt32(p); p += 4; return v; }
      case 4: { const v = dv.getBigInt64(p); p += 8; return v; }
      case 5: { const v = dv.getFloat32(p); p += 4; return v; }
      case 6: { const v = dv.getFloat64(p); p += 8; return v; }
      case 7: { const n = dv.getInt32(p); p += 4; const v = d.slice(p, p + n); p += n; return v; }
      case 8: return str();
      case 9: { const et = d[p++]; const n = dv.getInt32(p); p += 4; const a: NbtVal[] = []; for (let i = 0; i < n; i++) a.push(val(et)); return a; }
      case 10: { const o: { [k: string]: NbtVal } = {}; for (;;) { const tt = d[p++]; if (!tt) break; const k = str(); o[k] = val(tt); } return o; }
      case 11: { const n = dv.getInt32(p); p += 4; const a = new Int32Array(n); for (let i = 0; i < n; i++) { a[i] = dv.getInt32(p); p += 4; } return a; }
      case 12: { const n = dv.getInt32(p); p += 4; p += n * 8; return []; }
      default: throw new Error('Bad NBT');
    }
  };
  const t = d[p++];
  str();
  return val(t) as { [k: string]: NbtVal };
}

const DYE = [0xe9ecec, 0xf07613, 0xbd44b3, 0x3aafd9, 0xf8c627, 0x70b919, 0xed8dac, 0x3e4447, 0x8e8e86, 0x158991, 0x792aac, 0x35399d, 0x724728, 0x546d1b, 0xa12722, 0x141519];
const CONCRETE = [0xcfd5d6, 0xe06100, 0xa9309f, 0x2389c6, 0xf0af15, 0x5ea818, 0xd5658e, 0x36393d, 0x7d7d73, 0x157788, 0x64209c, 0x2c2e8f, 0x603b1f, 0x495b24, 0x8e2020, 0x080a0f];
const TERRACOTTA = [0xd1b2a1, 0xa15325, 0x95576c, 0x706c8a, 0xba8523, 0x677534, 0xa14e4e, 0x392a23, 0x876b62, 0x575b5b, 0x7a4958, 0x4c3e5c, 0x4c3223, 0x4c522a, 0x8e3c2e, 0x251610];
const BLOCKS: Record<number, number> = {
  1: 0x7d7d7d, 2: 0x5f9f35, 3: 0x866043, 4: 0x7a7a7a, 5: 0x9c7f4e, 7: 0x555555, 8: 0x3f76e4, 9: 0x3f76e4, 10: 0xd96415, 11: 0xd96415,
  12: 0xdbd3a0, 13: 0x857f7e, 14: 0x8f8c7d, 15: 0x88827e, 16: 0x737373, 17: 0x6b5839, 18: 0x3a7a24, 19: 0xc4c44d, 20: 0xc0f5fe, 21: 0x667087,
  22: 0x1f43a6, 24: 0xd8cb9b, 41: 0xf9d849, 42: 0xdcdcdc, 43: 0xa8a8a8, 44: 0xa8a8a8, 45: 0x976253, 46: 0xdb441a, 47: 0x6c583a, 48: 0x677967,
  49: 0x14121e, 53: 0x9c7f4e, 56: 0x818c8f, 57: 0x62ded5, 58: 0x8b6a40, 61: 0x6e6e6e, 67: 0x7a7a7a, 73: 0x845e5e, 79: 0x7dadff, 80: 0xf0fbfb,
  81: 0x0d6418, 82: 0x9fa4b1, 85: 0x9c7f4e, 86: 0xc07615, 87: 0x6f3634, 88: 0x544033, 89: 0xbc9862, 91: 0xc07615, 98: 0x7a7a7a, 99: 0x8d6a53,
  100: 0xb82c2a, 103: 0x9a9b25, 112: 0x2c161a, 121: 0xdddfa5, 133: 0x51d975, 152: 0xab1b09, 155: 0xece6df, 161: 0x3a7a24, 162: 0x6b5839,
  168: 0x63a594, 169: 0xacc7be, 170: 0xa68b0c, 172: 0x965c42, 173: 0x101010, 174: 0xa5c3f5, 179: 0xb5612d, 201: 0xa77ea7, 206: 0xe2e6aa, 213: 0xca4e06, 214: 0x750708, 216: 0xe9e4d6,
};
function blockColor(id: number, meta: number) {
  if (id === 35 || id === 95 || id === 171 || id === 160) return DYE[meta & 15];
  if (id === 251) return CONCRETE[meta & 15];
  if (id === 252) return CONCRETE[meta & 15];
  if (id === 159) return TERRACOTTA[meta & 15];
  if (BLOCKS[id] !== undefined) return BLOCKS[id];
  const g = 90 + ((id * 37) % 100);
  return (g << 16) | (g << 8) | g;
}

/** MCEdit .schematic (block ids + data), or a Sponge .schem with a block palette. */
export async function readSchematic(raw: Uint8Array): Promise<Imported> {
  let root = readNBT(await gunzip(raw));
  if (root.Schematic && typeof root.Schematic === 'object' && !(root.Schematic instanceof Uint8Array)) root = root.Schematic as { [k: string]: NbtVal };
  const W = root.Width as number, H = root.Height as number, L = root.Length as number;
  const bank = new ColorBank();
  if (root.Blocks instanceof Uint8Array) {
    const blocks = root.Blocks, meta = root.Data instanceof Uint8Array ? root.Data : new Uint8Array(blocks.length);
    const add = root.AddBlocks instanceof Uint8Array ? root.AddBlocks : null;
    for (let i = 0; i < blocks.length; i++) {
      let id = blocks[i];
      if (add) id |= ((i & 1 ? add[i >> 1] & 15 : add[i >> 1] >> 4) << 8);
      if (!id) continue;
      const x = i % W, z = Math.floor(i / W) % L, y = Math.floor(i / (W * L));
      if (y >= H) break;
      bank.add(0, x, y, z, blockColor(id, meta[i]));
    }
  } else {
    // Sponge: name palette + varint block data
    const blocksTag = (root.Blocks ?? root) as { [k: string]: NbtVal };
    const pal = (blocksTag.Palette ?? root.Palette) as { [k: string]: number };
    const bd = (blocksTag.Data ?? root.BlockData) as Uint8Array;
    if (!pal || !(bd instanceof Uint8Array)) throw new Error('Unknown schematic layout');
    const names: string[] = [];
    for (const [k, v] of Object.entries(pal)) names[v] = k;
    const colorOf = (name: string) => {
      const n = name.replace(/^minecraft:/, '').replace(/\[.*$/, '');
      if (/air$/.test(n)) return -1;
      const dyes = ['white', 'orange', 'magenta', 'light_blue', 'yellow', 'lime', 'pink', 'gray', 'light_gray', 'cyan', 'purple', 'blue', 'brown', 'green', 'red', 'black'];
      const di = dyes.findIndex((dn) => n.startsWith(dn + '_'));
      if (di >= 0) return n.includes('concrete') ? CONCRETE[di] : n.includes('terracotta') ? TERRACOTTA[di] : DYE[di];
      const named: Record<string, number> = { stone: 0x7d7d7d, grass_block: 0x5f9f35, dirt: 0x866043, cobblestone: 0x7a7a7a, sand: 0xdbd3a0, water: 0x3f76e4, lava: 0xd96415, glass: 0xc0f5fe, bricks: 0x976253, obsidian: 0x14121e, snow_block: 0xf0fbfb, gold_block: 0xf9d849, iron_block: 0xdcdcdc, quartz_block: 0xece6df, netherrack: 0x6f3634 };
      if (named[n] !== undefined) return named[n];
      if (n.includes('planks') || n.includes('log') || n.includes('wood')) return 0x9c7f4e;
      if (n.includes('leaves')) return 0x3a7a24;
      if (n.includes('stone') || n.includes('brick')) return 0x7a7a7a;
      let hsh = 0;
      for (const ch of n) hsh = (hsh * 31 + ch.charCodeAt(0)) | 0;
      const g = 90 + (Math.abs(hsh) % 100);
      return (g << 16) | (g << 8) | g;
    };
    const cols = names.map(colorOf);
    let p = 0, i = 0;
    while (p < bd.length) {
      let v = 0, s = 0, b: number;
      do { b = bd[p++]; v |= (b & 127) << s; s += 7; } while (b & 128);
      const c = cols[v];
      if (c !== undefined && c >= 0) bank.add(0, i % W, Math.floor(i / (W * L)), Math.floor(i / W) % L, c);
      i++;
    }
  }
  return bank.build(['schematic']);
}
