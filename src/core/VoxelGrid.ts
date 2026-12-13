/**
 * Sparse, unbounded voxel storage. Space is split into 16³ chunks that are
 * allocated on demand, so models can be any size and coordinates may be negative.
 * A value of 0 means empty; 1..255 is a palette index.
 */
export const CHUNK = 16;
const SHIFT = 4;
const MASK = CHUNK - 1;
export const CHUNK_VOL = CHUNK * CHUNK * CHUNK;

export type Vec3 = [number, number, number];

export interface Box {
  min: Vec3;
  max: Vec3; // inclusive
}

export function chunkKey(cx: number, cy: number, cz: number): string {
  return cx + ',' + cy + ',' + cz;
}

export function parseChunkKey(k: string): Vec3 {
  const p = k.split(',');
  return [+p[0], +p[1], +p[2]];
}

export class Chunk {
  data = new Uint8Array(CHUNK_VOL);
  count = 0;
  /** cached local bounds, recomputed lazily */
  boundsDirty = true;
  lmin: Vec3 = [0, 0, 0];
  lmax: Vec3 = [0, 0, 0];
  constructor(public cx: number, public cy: number, public cz: number) {}

  localBounds(): Box | null {
    if (this.count === 0) return null;
    if (this.boundsDirty) {
      let x0 = CHUNK, y0 = CHUNK, z0 = CHUNK, x1 = -1, y1 = -1, z1 = -1;
      const d = this.data;
      for (let z = 0; z < CHUNK; z++)
        for (let y = 0; y < CHUNK; y++)
          for (let x = 0; x < CHUNK; x++) {
            if (d[x | (y << SHIFT) | (z << (SHIFT * 2))]) {
              if (x < x0) x0 = x; if (x > x1) x1 = x;
              if (y < y0) y0 = y; if (y > y1) y1 = y;
              if (z < z0) z0 = z; if (z > z1) z1 = z;
            }
          }
      this.lmin = [x0, y0, z0];
      this.lmax = [x1, y1, z1];
      this.boundsDirty = false;
    }
    return { min: this.lmin, max: this.lmax };
  }
}

export class VoxelGrid {
  chunks = new Map<string, Chunk>();
  /** chunk keys whose mesh needs rebuilding */
  dirty = new Set<string>();
  /** bumps on every change (lets copies such as instances know to refresh) */
  rev = 0;
  private _count = 0;
  private boundsCache: Box | null = null;
  private boundsValid = false;

  get count() {
    return this._count;
  }

  static idx(lx: number, ly: number, lz: number) {
    return lx | (ly << SHIFT) | (lz << (SHIFT * 2));
  }

  get(x: number, y: number, z: number): number {
    const c = this.chunks.get(chunkKey(x >> SHIFT, y >> SHIFT, z >> SHIFT));
    if (!c) return 0;
    return c.data[(x & MASK) | ((y & MASK) << SHIFT) | ((z & MASK) << (SHIFT * 2))];
  }

  /** Sets a voxel and returns the previous value. */
  set(x: number, y: number, z: number, v: number): number {
    const cx = x >> SHIFT, cy = y >> SHIFT, cz = z >> SHIFT;
    const key = chunkKey(cx, cy, cz);
    let c = this.chunks.get(key);
    if (!c) {
      if (v === 0) return 0;
      c = new Chunk(cx, cy, cz);
      this.chunks.set(key, c);
    }
    const lx = x & MASK, ly = y & MASK, lz = z & MASK;
    const i = lx | (ly << SHIFT) | (lz << (SHIFT * 2));
    const old = c.data[i];
    if (old === v) return old;
    c.data[i] = v;
    this.rev++;
    if (old === 0) { c.count++; this._count++; }
    else if (v === 0) { c.count--; this._count--; }
    c.boundsDirty = true;
    this.boundsValid = false;
    this.dirty.add(key);
    // neighbours share faces/AO with border voxels
    if (lx === 0) this.markDirty(cx - 1, cy, cz);
    else if (lx === MASK) this.markDirty(cx + 1, cy, cz);
    if (ly === 0) this.markDirty(cx, cy - 1, cz);
    else if (ly === MASK) this.markDirty(cx, cy + 1, cz);
    if (lz === 0) this.markDirty(cx, cy, cz - 1);
    else if (lz === MASK) this.markDirty(cx, cy, cz + 1);
    if (c.count === 0) this.chunks.delete(key);
    return old;
  }

  private markDirty(cx: number, cy: number, cz: number) {
    const k = chunkKey(cx, cy, cz);
    if (this.chunks.has(k)) this.dirty.add(k);
  }

  markAllDirty() {
    for (const k of this.chunks.keys()) this.dirty.add(k);
  }

  clear() {
    for (const k of this.chunks.keys()) this.dirty.add(k);
    this.chunks.clear();
    this._count = 0;
    this.boundsValid = false;
  }

  /** Tight bounding box of all voxels, or null when empty. */
  bounds(): Box | null {
    if (this.boundsValid) return this.boundsCache;
    let b: Box | null = null;
    for (const c of this.chunks.values()) {
      const lb = c.localBounds();
      if (!lb) continue;
      const ox = c.cx * CHUNK, oy = c.cy * CHUNK, oz = c.cz * CHUNK;
      const mn: Vec3 = [ox + lb.min[0], oy + lb.min[1], oz + lb.min[2]];
      const mx: Vec3 = [ox + lb.max[0], oy + lb.max[1], oz + lb.max[2]];
      if (!b) b = { min: mn, max: mx };
      else {
        for (let a = 0; a < 3; a++) {
          if (mn[a] < b.min[a]) b.min[a] = mn[a];
          if (mx[a] > b.max[a]) b.max[a] = mx[a];
        }
      }
    }
    this.boundsCache = b;
    this.boundsValid = true;
    return b;
  }

  forEach(cb: (x: number, y: number, z: number, v: number) => void) {
    for (const c of this.chunks.values()) {
      const ox = c.cx * CHUNK, oy = c.cy * CHUNK, oz = c.cz * CHUNK;
      const d = c.data;
      for (let i = 0; i < CHUNK_VOL; i++) {
        const v = d[i];
        if (v) cb(ox + (i & MASK), oy + ((i >> SHIFT) & MASK), oz + (i >> (SHIFT * 2)), v);
      }
    }
  }

  clone(): VoxelGrid {
    const g = new VoxelGrid();
    for (const [k, c] of this.chunks) {
      const n = new Chunk(c.cx, c.cy, c.cz);
      n.data.set(c.data);
      n.count = c.count;
      g.chunks.set(k, n);
      g._count += c.count;
    }
    return g;
  }
}
