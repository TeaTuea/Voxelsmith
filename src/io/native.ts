import type { BoundsState } from '../core/Bounds';
import { Palette } from '../core/Palette';
import { CHUNK, CHUNK_VOL, VoxelGrid } from '../core/VoxelGrid';
import { BinReader, BinWriter, deflate, inflate } from './bin';

/**
 * Native project format (.vsmith):
 *   "VSMITH01" | u32 header length | JSON header | deflated chunk data
 * chunk data = repeated [i32 cx, i32 cy, i32 cz, 4096 bytes].
 */
const MAGIC = 'VSMITH01';

export interface ProjectHeader {
  app: 'voxelsmith';
  version: 1;
  palette: number[];
  bounds: BoundsState;
  extra?: Record<string, unknown>;
}

export interface Project {
  grid: VoxelGrid;
  palette: Palette;
  bounds: BoundsState;
  extra?: Record<string, unknown>;
}

export async function writeProject(p: Project): Promise<Uint8Array> {
  const body = new BinWriter();
  for (const c of p.grid.chunks.values()) {
    if (!c.count) continue;
    body.i32(c.cx); body.i32(c.cy); body.i32(c.cz);
    body.bytes(c.data);
  }
  const packed = await deflate(body.result());
  const header: ProjectHeader = {
    app: 'voxelsmith',
    version: 1,
    palette: p.palette.colors,
    bounds: p.bounds,
    extra: p.extra,
  };
  const hb = new TextEncoder().encode(JSON.stringify(header));
  const w = new BinWriter();
  w.ascii(MAGIC);
  w.u32(hb.length);
  w.bytes(hb);
  w.bytes(packed);
  return w.result();
}

export function isProject(data: Uint8Array) {
  return data.length > 12 && new TextDecoder().decode(data.subarray(0, 8)) === MAGIC;
}

export async function readProject(data: Uint8Array): Promise<Project> {
  const r = new BinReader(data);
  if (r.ascii(8) !== MAGIC) throw new Error('Not a Voxelsmith project');
  const hl = r.u32();
  const header = JSON.parse(new TextDecoder().decode(r.bytes(hl))) as ProjectHeader;
  if (header.version > 1) throw new Error('This project was saved by a newer version');
  const body = await inflate(r.bytes(r.left));
  const br = new BinReader(body);
  const out = new VoxelGrid();
  while (br.left >= 12 + CHUNK_VOL) {
    const ox = br.i32() * CHUNK, oy = br.i32() * CHUNK, oz = br.i32() * CHUNK;
    const d = br.bytes(CHUNK_VOL);
    for (let i = 0; i < CHUNK_VOL; i++) {
      if (d[i]) out.set(ox + (i & 15), oy + ((i >> 4) & 15), oz + (i >> 8), d[i]);
    }
  }
  return { grid: out, palette: new Palette(header.palette), bounds: header.bounds, extra: header.extra };
}
