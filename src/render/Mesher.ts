import { CHUNK, Chunk, VoxelGrid } from '../core/VoxelGrid';

/**
 * Greedy mesher with per-vertex ambient occlusion. Works one chunk at a time
 * using a padded copy (18³) so faces and AO across chunk borders are right.
 */

const P = CHUNK + 2;
const P2 = P * P;

export interface Quad {
  /** 4 corners, CCW seen from outside */
  v: [number, number, number][];
  /** normal axis (0..2) and sign */
  axis: number;
  sign: 1 | -1;
  color: number;
  /** AO level per corner, 0 (dark) .. 3 (open) */
  ao: [number, number, number, number];
  /** use the 1-3 diagonal instead of 0-2 */
  flip: boolean;
  /** width/height in voxels along the quad's u/v axes */
  w: number;
  h: number;
}

const padded = new Uint8Array(P * P * P);

/** Optional split for see-through colours: `remap` rewrites indices (0 = treat as empty), `only` limits which colours emit faces. */
export interface MeshFilter { remap?: Uint8Array; only?: Uint8Array }

function fillPadded(grid: VoxelGrid, c: Chunk, remap?: Uint8Array) {
  padded.fill(0);
  const ox = c.cx * CHUNK, oy = c.cy * CHUNK, oz = c.cz * CHUNK;
  const d = c.data;
  for (let z = 0; z < CHUNK; z++)
    for (let y = 0; y < CHUNK; y++) {
      const src = (y << 4) | (z << 8);
      const dst = 1 + (y + 1) * P + (z + 1) * P2;
      for (let x = 0; x < CHUNK; x++) padded[dst + x] = d[src + x];
    }
  // borders from neighbours
  for (let z = -1; z <= CHUNK; z++)
    for (let y = -1; y <= CHUNK; y++)
      for (let x = -1; x <= CHUNK; x++) {
        if (x >= 0 && x < CHUNK && y >= 0 && y < CHUNK && z >= 0 && z < CHUNK) continue;
        padded[x + 1 + (y + 1) * P + (z + 1) * P2] = grid.get(ox + x, oy + y, oz + z);
      }
  if (remap) for (let i = 0; i < padded.length; i++) padded[i] = remap[padded[i]];
}

const mask = new Int32Array(CHUNK * CHUNK);

/**
 * Emit greedy quads for one chunk in world coordinates.
 * With `ao` false, faces merge on colour only (fewer triangles, for export).
 */
export function meshChunk(grid: VoxelGrid, c: Chunk, ao: boolean, emit: (q: Quad) => void, filter?: MeshFilter) {
  fillPadded(grid, c, filter?.remap);
  const only = filter?.only;
  const ox = c.cx * CHUNK, oy = c.cy * CHUNK, oz = c.cz * CHUNK;
  const stride = [1, P, P2];
  for (let d = 0; d < 3; d++) {
    const u = (d + 1) % 3, v = (d + 2) % 3;
    const sd = stride[d], su = stride[u], sv = stride[v];
    for (const sign of [1, -1] as const) {
      const sn = sign * sd;
      for (let s = 0; s < CHUNK; s++) {
        // build mask
        let n = 0;
        for (let j = 0; j < CHUNK; j++)
          for (let i = 0; i < CHUNK; i++, n++) {
            const p = [0, 0, 0];
            p[d] = s; p[u] = i; p[v] = j;
            const idx = p[0] + 1 + (p[1] + 1) * P + (p[2] + 1) * P2;
            const a = padded[idx];
            if (!a || padded[idx + sn] || (only && !only[a])) { mask[n] = 0; continue; }
            let m = a;
            if (ao) {
              const q = idx + sn;
              const s0 = padded[q - su] ? 1 : 0, s1 = padded[q + su] ? 1 : 0;
              const t0 = padded[q - sv] ? 1 : 0, t1 = padded[q + sv] ? 1 : 0;
              const c00 = padded[q - su - sv] ? 1 : 0, c10 = padded[q + su - sv] ? 1 : 0;
              const c11 = padded[q + su + sv] ? 1 : 0, c01 = padded[q - su + sv] ? 1 : 0;
              const a0 = s0 && t0 ? 0 : 3 - (s0 + t0 + c00);
              const a1 = s1 && t0 ? 0 : 3 - (s1 + t0 + c10);
              const a2 = s1 && t1 ? 0 : 3 - (s1 + t1 + c11);
              const a3 = s0 && t1 ? 0 : 3 - (s0 + t1 + c01);
              m |= (a0 | (a1 << 2) | (a2 << 4) | (a3 << 6)) << 8;
            }
            mask[n] = m;
          }
        // greedy merge
        n = 0;
        for (let j = 0; j < CHUNK; j++)
          for (let i = 0; i < CHUNK; ) {
            const m = mask[n];
            if (!m) { i++; n++; continue; }
            let w = 1;
            while (i + w < CHUNK && mask[n + w] === m) w++;
            let h = 1;
            outer: while (j + h < CHUNK) {
              for (let k = 0; k < w; k++) if (mask[n + k + h * CHUNK] !== m) break outer;
              h++;
            }
            for (let l = 0; l < h; l++) for (let k = 0; k < w; k++) mask[n + k + l * CHUNK] = 0;

            const base = [ox, oy, oz];
            const o = [0, 0, 0];
            o[d] = base[d] + s + (sign > 0 ? 1 : 0);
            o[u] = base[u] + i;
            o[v] = base[v] + j;
            const du = [0, 0, 0], dv = [0, 0, 0];
            du[u] = w; dv[v] = h;
            const c0: [number, number, number] = [o[0], o[1], o[2]];
            const c1: [number, number, number] = [o[0] + du[0], o[1] + du[1], o[2] + du[2]];
            const c2: [number, number, number] = [c1[0] + dv[0], c1[1] + dv[1], c1[2] + dv[2]];
            const c3: [number, number, number] = [o[0] + dv[0], o[1] + dv[1], o[2] + dv[2]];
            const aoBits = m >> 8;
            const aov: [number, number, number, number] = ao
              ? [aoBits & 3, (aoBits >> 2) & 3, (aoBits >> 4) & 3, (aoBits >> 6) & 3]
              : [3, 3, 3, 3];
            const flip = aov[0] + aov[2] < aov[1] + aov[3];
            if (sign > 0) {
              emit({ v: [c0, c1, c2, c3], axis: d, sign, color: m & 255, ao: aov, flip, w, h });
            } else {
              emit({ v: [c0, c3, c2, c1], axis: d, sign, color: m & 255, ao: [aov[0], aov[3], aov[2], aov[1]], flip, w: h, h: w });
            }
            i += w; n += w;
          }
      }
    }
  }
}

export interface MeshArrays {
  positions: Float32Array;
  normals: Float32Array;
  colors: Float32Array;
  indices: Uint32Array;
}

const AO_CURVE = [0.45, 0.65, 0.83, 1.0];

/** Build render arrays for a whole grid (small grids: previews, selection). */
export function buildGridArrays(grid: VoxelGrid, linear: Float32Array, ao: boolean): MeshArrays {
  const pos: number[] = [], nor: number[] = [], col: number[] = [], ind: number[] = [];
  for (const c of grid.chunks.values()) emitArrays(grid, c, linear, ao, pos, nor, col, ind);
  return { positions: new Float32Array(pos), normals: new Float32Array(nor), colors: new Float32Array(col), indices: new Uint32Array(ind) };
}

function emitArrays(grid: VoxelGrid, c: Chunk, linear: Float32Array, ao: boolean, pos: number[], nor: number[], col: number[], ind: number[], filter?: MeshFilter) {
  meshChunk(grid, c, ao, (q) => {
    const base = pos.length / 3;
    const nx = q.axis === 0 ? q.sign : 0, ny = q.axis === 1 ? q.sign : 0, nz = q.axis === 2 ? q.sign : 0;
    for (let k = 0; k < 4; k++) {
      pos.push(q.v[k][0], q.v[k][1], q.v[k][2]);
      nor.push(nx, ny, nz);
      const f = AO_CURVE[q.ao[k]];
      col.push(linear[q.color * 3] * f, linear[q.color * 3 + 1] * f, linear[q.color * 3 + 2] * f);
    }
    if (q.flip) ind.push(base, base + 1, base + 3, base + 1, base + 2, base + 3);
    else ind.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }, filter);
}

/** Build render arrays for a chunk. `linear` maps palette index -> linear RGB triplet. */
export function buildChunkArrays(grid: VoxelGrid, c: Chunk, linear: Float32Array, filter?: MeshFilter, ao = true): MeshArrays {
  const pos: number[] = [], nor: number[] = [], col: number[] = [], ind: number[] = [];
  emitArrays(grid, c, linear, ao, pos, nor, col, ind, filter);
  return {
    positions: new Float32Array(pos),
    normals: new Float32Array(nor),
    colors: new Float32Array(col),
    indices: new Uint32Array(ind),
  };
}

/** Mesh the whole model (no AO) for export. */
export function meshAll(grid: VoxelGrid, emit: (q: Quad) => void) {
  for (const c of grid.chunks.values()) meshChunk(grid, c, false, emit);
}
