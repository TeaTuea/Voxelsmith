import type { VoxelGrid, Vec3 } from './VoxelGrid';

/**
 * Procedural tools: each returns the voxels to change as [x, y, z, colour]
 * (colour 0 removes). The caller applies them as one undo step.
 */
export type Change = [number, number, number, number];
export type Region = ((x: number, y: number, z: number) => boolean) | null;

const N6: Vec3[] = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];

export function rng(seed: number) {
  let a = seed >>> 0 || 1;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Smooth 2D value noise in 0..1 with a few octaves. */
export function noise2(seed: number) {
  const hash = (x: number, y: number) => {
    let h = (x * 374761393 + y * 668265263 + seed * 2147483647) | 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
  };
  const smooth = (t: number) => t * t * (3 - 2 * t);
  const one = (x: number, y: number) => {
    const xi = Math.floor(x), yi = Math.floor(y), xf = smooth(x - xi), yf = smooth(y - yi);
    const a = hash(xi, yi), b = hash(xi + 1, yi), c = hash(xi, yi + 1), d = hash(xi + 1, yi + 1);
    return a + (b - a) * xf + (c - a) * yf + (a - b - c + d) * xf * yf;
  };
  return (x: number, y: number, octaves = 4) => {
    let sum = 0, amp = 1, norm = 0, f = 1;
    for (let o = 0; o < octaves; o++) { sum += one(x * f, y * f) * amp; norm += amp; amp *= 0.5; f *= 2; }
    return sum / norm;
  };
}

function cells(g: VoxelGrid, region: Region) {
  const out: Change[] = [];
  g.forEach((x, y, z, v) => { if (!region || region(x, y, z)) out.push([x, y, z, v]); });
  return out;
}

/** Hilly ground: `top` on the surface, `mid` a few layers down, `bottom` below. */
export function terrain(o: { origin: Vec3; w: number; d: number; h: number; scale: number; seed: number; top: number; mid: number; bottom: number }): Change[] {
  const n = noise2(o.seed), out: Change[] = [];
  for (let x = 0; x < o.w; x++) for (let z = 0; z < o.d; z++) {
    const hgt = Math.max(1, Math.round(n(x / o.scale, z / o.scale) * o.h));
    for (let y = 0; y < hgt; y++) {
      const depth = hgt - 1 - y;
      out.push([o.origin[0] + x, o.origin[1] + y, o.origin[2] + z, depth === 0 ? o.top : depth < 3 ? o.mid : o.bottom]);
    }
  }
  return out;
}

/** Random voxels in a box. */
export function scatter(o: { min: Vec3; max: Vec3; density: number; color: number; seed: number }): Change[] {
  const r = rng(o.seed), out: Change[] = [];
  for (let x = o.min[0]; x <= o.max[0]; x++) for (let y = o.min[1]; y <= o.max[1]; y++) for (let z = o.min[2]; z <= o.max[2]; z++) {
    if (r() < o.density) out.push([x, y, z, o.color]);
  }
  return out;
}

/** Majority filter: fills small dents and knocks off lone bumps. */
export function smooth(g: VoxelGrid, region: Region, passes = 1): Change[] {
  const result = new Map<string, Change>();
  let get = (x: number, y: number, z: number) => g.get(x, y, z);
  for (let p = 0; p < passes; p++) {
    const b = g.bounds();
    if (!b) break;
    const changes: Change[] = [];
    for (let x = b.min[0] - 1; x <= b.max[0] + 1; x++) for (let y = b.min[1] - 1; y <= b.max[1] + 1; y++) for (let z = b.min[2] - 1; z <= b.max[2] + 1; z++) {
      if (region && !region(x, y, z)) continue;
      let solid = 0;
      const counts = new Map<number, number>();
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
        const v = get(x + dx, y + dy, z + dz);
        if (v) { solid++; counts.set(v, (counts.get(v) ?? 0) + 1); }
      }
      const cur = get(x, y, z);
      if (cur && solid <= 9) changes.push([x, y, z, 0]);
      else if (!cur && solid >= 18) {
        let best = 0, bc = 0;
        for (const [c, n] of counts) if (n > bc) { bc = n; best = c; }
        changes.push([x, y, z, best]);
      }
    }
    const over = new Map(changes.map((c) => [c[0] + ',' + c[1] + ',' + c[2], c[3]]));
    const prev = get;
    get = (x, y, z) => { const k = x + ',' + y + ',' + z; return over.has(k) ? over.get(k)! : prev(x, y, z); };
    for (const c of changes) result.set(c[0] + ',' + c[1] + ',' + c[2], c);
  }
  return [...result.values()];
}

/** Add a layer around the surface: in `color`, or in the colour of the voxel it grows from. */
export function grow(g: VoxelGrid, region: Region, color = 0): Change[] {
  const out = new Map<string, Change>();
  for (const [x, y, z, v] of cells(g, region)) for (const d of N6) {
    const q: Vec3 = [x + d[0], y + d[1], z + d[2]];
    if (g.get(...q)) continue;
    const k = q.join(',');
    if (!out.has(k)) out.set(k, [q[0], q[1], q[2], color || v]);
  }
  return [...out.values()];
}

/** Peel one layer off the surface. */
export function shrink(g: VoxelGrid, region: Region): Change[] {
  return cells(g, region).filter(([x, y, z]) => N6.some((d) => !g.get(x + d[0], y + d[1], z + d[2]))).map(([x, y, z]) => [x, y, z, 0]);
}

/** Remove the inside, keep a shell `thick` voxels thick. */
export function hollow(g: VoxelGrid, region: Region, thick = 1): Change[] {
  const out: Change[] = [];
  for (const [x, y, z] of cells(g, region)) {
    let inside = true;
    for (let t = 1; t <= thick && inside; t++) for (const d of N6) if (!g.get(x + d[0] * t, y + d[1] * t, z + d[2] * t)) { inside = false; break; }
    if (inside) out.push([x, y, z, 0]);
  }
  return out;
}

/** Fill empty space fully enclosed by the model. */
export function fillInside(g: VoxelGrid, color: number): Change[] {
  const b = g.bounds();
  if (!b) return [];
  const lo = [b.min[0] - 1, b.min[1] - 1, b.min[2] - 1], hi = [b.max[0] + 1, b.max[1] + 1, b.max[2] + 1];
  const sx = hi[0] - lo[0] + 1, sy = hi[1] - lo[1] + 1, sz = hi[2] - lo[2] + 1;
  if (sx * sy * sz > 40_000_000) return [];
  const seen = new Uint8Array(sx * sy * sz);
  const idx = (x: number, y: number, z: number) => (x - lo[0]) + sx * ((y - lo[1]) + sy * (z - lo[2]));
  const stack: number[] = [lo[0], lo[1], lo[2]];
  seen[idx(lo[0], lo[1], lo[2])] = 1;
  while (stack.length) {
    const z = stack.pop()!, y = stack.pop()!, x = stack.pop()!;
    for (const d of N6) {
      const nx = x + d[0], ny = y + d[1], nz = z + d[2];
      if (nx < lo[0] || ny < lo[1] || nz < lo[2] || nx > hi[0] || ny > hi[1] || nz > hi[2]) continue;
      const i = idx(nx, ny, nz);
      if (seen[i] || g.get(nx, ny, nz)) continue;
      seen[i] = 1;
      stack.push(nx, ny, nz);
    }
  }
  const out: Change[] = [];
  for (let x = b.min[0]; x <= b.max[0]; x++) for (let y = b.min[1]; y <= b.max[1]; y++) for (let z = b.min[2]; z <= b.max[2]; z++) {
    if (!g.get(x, y, z) && !seen[idx(x, y, z)]) out.push([x, y, z, color]);
  }
  return out;
}

/** Randomly shift colours to neighbouring swatches in the same row of 8 (adds texture). */
export function colorNoise(g: VoxelGrid, region: Region, amount: number, range: number, seed: number): Change[] {
  const r = rng(seed), out: Change[] = [];
  for (const [x, y, z, v] of cells(g, region)) {
    if (r() >= amount) continue;
    const row = Math.floor((v - 1) / 8), lo = row * 8 + 1, hi = Math.min(255, row * 8 + 8);
    const nv = Math.max(lo, Math.min(hi, v + Math.round((r() * 2 - 1) * range)));
    if (nv !== v) out.push([x, y, z, nv]);
  }
  return out;
}

/** Knock random voxels off the surface (worn, damaged look). */
export function weather(g: VoxelGrid, region: Region, amount: number, seed: number): Change[] {
  const r = rng(seed);
  return shrink(g, region).filter(() => r() < amount);
}
