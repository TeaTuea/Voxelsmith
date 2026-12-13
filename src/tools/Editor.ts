import * as THREE from 'three';
import type { VoxDocument } from '../core/Document';
import type { Vec3 } from '../core/VoxelGrid';
import type { GhostVoxel, Hit, Viewport } from '../render/Viewport';

export type Action = 'add' | 'erase' | 'paint';
export type Brush = 'voxel' | 'box' | 'line' | 'face' | 'fill' | 'circle' | 'sphere' | 'pattern';
export type Tool = 'brush' | 'select' | 'pick' | 'object';

export interface ClipVoxel { x: number; y: number; z: number; c: number; rgb: number }
export interface Clip { voxels: ClipVoxel[]; size: Vec3; origin: Vec3 }

interface Floating {
  voxels: ClipVoxel[];
  size: Vec3;
  offset: Vec3;
  /** ghost follows the mouse until the user nudges it with keys */
  follow: boolean;
  label: string;
  /** true when the doc has an open edit (Move lifts voxels out first) */
  lifted: boolean;
  /** ghost mesh needs rebuilding (new clip, rotate, flip) */
  shapeDirty?: boolean;
}

type Op =
  | { kind: 'stroke'; axis: number; layer: number; visited: Set<string>; last: Vec3 | null; downX: number; downY: number; t0: number; dragging: boolean }
  | { kind: 'box'; phase: 'rect' | 'height'; a: Vec3; b: Vec3; axis: number; dir: number; height: number; origin: THREE.Vector3; clickMode?: boolean; downX: number; downY: number; select?: 'replace' | 'add' | 'sub' }
  | { kind: 'round'; sphere: boolean; phase: 'radius' | 'height'; c: Vec3; r: number; axis: number; dir: number; height: number; origin: THREE.Vector3; downX: number; downY: number }
  | { kind: 'line'; a: Vec3; b: Vec3; axis: number; layer: number; clickMode?: boolean; downX: number; downY: number }
  | { kind: 'face'; cells: Vec3[]; axis: number; dir: number; height: number; origin: THREE.Vector3 }
  | { kind: 'select'; x0: number; y0: number; x1: number; y1: number; mode: 'replace' | 'add' | 'sub' }
  | { kind: 'floatDrag'; axis: number; value: number; start: THREE.Vector3; startOffset: Vec3; moved: boolean }
  | { kind: 'objDrag'; axis: number; value: number; start: THREE.Vector3; ids: number[]; d: Vec3; moved: boolean }
  | { kind: 'objBox'; x0: number; y0: number; x1: number; y1: number; add: boolean };

const key = (x: number, y: number, z: number) => x + ',' + y + ',' + z;
const ACTION_COLOR: Record<Action, number> = { add: 0x7dffa0, erase: 0xff6b6b, paint: 0xffd166 };
const MAX_FLOOD = 2_000_000;

/** All interactive editing: brushes, selection, clipboard and the floating paste layer. */
export class Editor {
  action: Action = 'add';
  brush: Brush = 'voxel';
  /** keep brush strokes, boxes and lines on one plane across this axis (null: follow the surface) */
  axisLock: number | null = null;
  /** object mode: clicking a surface places a linked copy of the active object there */
  stampMode = false;
  /** X held: a click moves the orbit point there */
  holdFocus = false;
  private marquee: HTMLDivElement | null = null;
  /** in an animation, moving objects changes only this frame and later ones */
  animMove = false;
  /** box brush grows out from the first click in both directions */
  fromCenter = false;
  /** circle/sphere brushes make shells instead of solids */
  hollow = false;
  tool: Tool = 'brush';
  color = 24;
  mirror: [boolean, boolean, boolean] = [false, false, false];
  mirrorPivot: Vec3 = [0, 0, 0];
  xraySelect = true;
  clipboard: Clip | null = null;
  floating: Floating | null = null;
  hover: Hit | null = null;
  /** colours that can't be painted over or erased */
  lockedColors = new Set<number>();
  /** shape stamped by the pattern brush */
  pattern: Clip | null = null;
  private patternAt: Vec3 | null = null;
  /** objects picked in world mode / the Objects panel (ids) */
  objSelection = new Set<number>();
  private op: Op | null = null;
  private lastClient = { x: 0, y: 0 };
  private faceCache: { k: string; cells: Vec3[] } | null = null;
  onChange: () => void = () => {};
  onHint: (s: string) => void = () => {};
  onToast: (s: string) => void = () => {};
  selRect: HTMLElement;

  constructor(public doc: VoxDocument, public vp: Viewport) {
    const c = vp.canvas;
    c.addEventListener('pointerdown', (e) => this.down(e));
    window.addEventListener('pointermove', (e) => this.move(e));
    window.addEventListener('pointerup', (e) => this.up(e));
    c.addEventListener('pointerleave', () => { if (!this.op) this.clearHover(); });
    doc.on((k) => { if (k === 'voxels') this.faceCache = null; });
    this.selRect = document.createElement('div');
    this.selRect.className = 'sel-rect';
    c.parentElement!.appendChild(this.selRect);
  }

  // ------------------------------------------------------------ state
  setAction(a: Action) { this.action = a; this.tool = 'brush'; this.changed(); }
  toggleHollow() { this.hollow = !this.hollow; if (this.op?.kind === 'round') this.previewOp(); this.changed(); }
  setBrush(b: Brush) {
    if (b === 'pattern' && !this.pattern) {
      if (!this.clipboard) { this.onToast('Copy something first: the pattern brush stamps the clipboard'); return; }
      this.pattern = structuredClone(this.clipboard);
    }
    this.brush = b; this.tool = 'brush'; this.changed();
  }
  /** Use the clipboard (or a given clip) as the pattern. */
  setPattern(c: Clip | null = this.clipboard) {
    if (!c) { this.onToast('Clipboard is empty'); return; }
    this.pattern = structuredClone(c);
    this.brush = 'pattern'; this.tool = 'brush';
    this.changed();
  }
  rotatePattern() {
    const p = this.pattern;
    if (!p) return;
    for (const v of p.voxels) { const nx = v.z, nz = p.size[0] - 1 - v.x; v.x = nx; v.z = nz; }
    p.size = [p.size[2], p.size[1], p.size[0]];
    this.refreshHover();
  }
  toggleColorLock(i: number) {
    if (this.lockedColors.has(i)) this.lockedColors.delete(i); else this.lockedColors.add(i);
    this.onChange();
  }
  setTool(t: Tool) { this.tool = t; this.changed(); }
  setColor(i: number) { this.color = Math.max(1, Math.min(255, i)); this.changed(); }
  toggleMirror(a: number) {
    this.mirror[a] = !this.mirror[a];
    this.vp.setMirror(this.mirror, this.mirrorPivot);
    this.changed();
  }
  centerMirror() {
    const b = this.doc.grid.bounds();
    this.mirrorPivot = b ? [(b.min[0] + b.max[0] + 1) / 2, (b.min[1] + b.max[1] + 1) / 2, (b.min[2] + b.max[2] + 1) / 2] : [0, 0, 0];
    this.vp.setMirror(this.mirror, this.mirrorPivot);
    this.changed();
  }

  private changed() {
    this.patternAt = null;
    (this as unknown as { _pk?: string })._pk = undefined;
    if (this.tool !== 'object') this.vp.setPreviewBox(null);
    this.cancelOp();
    this.onChange();
    this.updateHint();
    this.refreshHover();
  }

  updateHint() {
    if (this.floating) {
      this.onHint(this.floating.follow
        ? 'Click: place · Arrows/PgUp/PgDn: nudge · R: rotate · Esc: cancel'
        : 'Drag: move · Arrows/PgUp/PgDn: nudge · R: rotate · Enter: place · Esc: cancel');
      return;
    }
    if (this.op?.kind === 'round') {
      const o = this.op;
      this.onHint(o.phase === 'height' ? `Radius ${o.r} · height ${o.height} · move to raise · click to place · Esc: cancel` : `Radius ${o.r}`);
      return;
    }
    if (this.op?.kind === 'box' && this.op.phase === 'height') {
      this.onHint(`Height ${this.op.height} · move to raise · click to place · Esc: cancel`);
      return;
    }
    if (this.tool === 'select') { this.onHint('Drag a box · pull for depth · click · Shift: add · Alt+Shift: remove'); return; }
    if (this.tool === 'pick') { this.onHint('Click a voxel to pick its colour'); return; }
    if (this.tool === 'object') { this.onHint(this.stampMode ? 'Click a surface to place a linked copy of the active object · P: stop stamping' : 'Click an object to edit it · drag to move or drag a box · Shift/Ctrl+click: pick several · arrows/PgUp/PgDn: nudge · P: stamp · Tab: back'); return; }
    const verb = { add: 'attach', erase: 'erase', paint: 'paint' }[this.action];
    const hints: Record<Brush, string> = {
      voxel: `Click or drag to ${verb}`,
      box: `Drag a rectangle to ${verb} · hold Shift on release to pull up a height`,
      line: `Drag or click two points`,
      face: this.action === 'paint' ? 'Click a face to paint it' : `Click a face · drag for more layers`,
      circle: `Drag out the radius, then move up and click · Shift: flat · H: hollow`,
      sphere: `Drag out the radius from the centre · H: hollow`,
      fill: this.action === 'add' ? 'Click to fill an enclosed area' : `Click to ${verb} connected same-colour voxels`,
      pattern: `Click to stamp the pattern · R: turn it`,
    };
    this.onHint(hints[this.brush]);
  }

  // ------------------------------------------------------------ helpers
  /** Mirrored copies of a cell (including itself). */
  private mirrored(p: Vec3): Vec3[] {
    let out: Vec3[] = [p];
    for (let a = 0; a < 3; a++) {
      if (!this.mirror[a]) continue;
      const add: Vec3[] = [];
      for (const q of out) {
        const m = [...q] as Vec3;
        m[a] = Math.round(2 * this.mirrorPivot[a] - q[a] - 1);
        if (m[a] !== q[a]) add.push(m);
      }
      out = out.concat(add);
    }
    return out;
  }

  /** Apply the current action to one cell (and its mirrors). */
  private apply(p: Vec3, action = this.action) {
    for (const q of this.mirrored(p)) {
      const cur = this.doc.grid.get(q[0], q[1], q[2]);
      if (cur && this.lockedColors.has(cur)) continue;
      if (action === 'add') { if (!cur) this.doc.set(q[0], q[1], q[2], this.color); }
      else if (action === 'erase') { if (cur) this.doc.set(q[0], q[1], q[2], 0); }
      else if (cur) this.doc.set(q[0], q[1], q[2], this.color);
    }
  }

  private target(h: Hit): Vec3 | null {
    if (this.action === 'add') return h.place;
    return h.voxel ? h.pos : null;
  }

  private axisOf(n: Vec3) {
    return n[0] ? 0 : n[1] ? 1 : 2;
  }

  /** Cell on a layer under the mouse. */
  private cellOnLayer(e: { clientX: number; clientY: number }, axis: number, layer: number): Vec3 | null {
    const p = this.vp.rayPlane(e.clientX, e.clientY, axis, layer + 0.5);
    if (!p) return null;
    const c: Vec3 = [Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)];
    c[axis] = layer;
    return c;
  }

  private static line(a: Vec3, b: Vec3): Vec3[] {
    const n = Math.max(Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1]), Math.abs(b[2] - a[2]));
    const out: Vec3[] = [];
    for (let i = 0; i <= n; i++) {
      const t = n === 0 ? 0 : i / n;
      out.push([Math.round(a[0] + (b[0] - a[0]) * t), Math.round(a[1] + (b[1] - a[1]) * t), Math.round(a[2] + (b[2] - a[2]) * t)]);
    }
    return out;
  }

  private boxCells(op: Extract<Op, { kind: 'box' }>): [Vec3, Vec3] {
    const lo = [Math.min(op.a[0], op.b[0]), Math.min(op.a[1], op.b[1]), Math.min(op.a[2], op.b[2])] as Vec3;
    const hi = [Math.max(op.a[0], op.b[0]), Math.max(op.a[1], op.b[1]), Math.max(op.a[2], op.b[2])] as Vec3;
    if (this.fromCenter && !op.select) {
      for (let a = 0; a < 3; a++) {
        if (a === op.axis) continue;
        const r = Math.abs(op.b[a] - op.a[a]);
        lo[a] = op.a[a] - r; hi[a] = op.a[a] + r;
      }
    }
    const ext = (op.height - 1) * op.dir;
    if (ext > 0) hi[op.axis] += ext; else lo[op.axis] += ext;
    return [lo, hi];
  }

  /** Connected exposed faces on one layer (the Face brush region). */
  private faceRegion(h: Hit): Vec3[] {
    const axis = this.axisOf(h.normal);
    const n = h.normal;
    const k = key(...h.pos) + '|' + n.join(',');
    if (this.faceCache?.k === k) return this.faceCache.cells;
    const g = this.doc.grid;
    const u = (axis + 1) % 3, v = (axis + 2) % 3;
    const seen = new Set<string>([key(...h.pos)]);
    const stack: Vec3[] = [h.pos];
    const cells: Vec3[] = [];
    while (stack.length && cells.length < 500_000) {
      const p = stack.pop()!;
      cells.push(p);
      for (const [da, db] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const q = [...p] as Vec3;
        q[u] += da; q[v] += db;
        const kk = key(...q);
        if (seen.has(kk)) continue;
        seen.add(kk);
        if (!g.get(q[0], q[1], q[2])) continue;
        if (g.get(q[0] + n[0], q[1] + n[1], q[2] + n[2])) continue;
        stack.push(q);
      }
    }
    this.faceCache = { k, cells };
    return cells;
  }

  /** Connected voxels of the same colour (6-neighbour). */
  floodSameColor(start: Vec3): Vec3[] {
    const g = this.doc.grid;
    const c = g.get(...start);
    if (!c) return [];
    const seen = new Set<string>([key(...start)]);
    const stack: Vec3[] = [start];
    const out: Vec3[] = [];
    while (stack.length && out.length < MAX_FLOOD) {
      const p = stack.pop()!;
      out.push(p);
      for (const d of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
        const q: Vec3 = [p[0] + d[0], p[1] + d[1], p[2] + d[2]];
        const kk = key(...q);
        if (seen.has(kk)) continue;
        seen.add(kk);
        if (g.get(...q) === c) stack.push(q);
      }
    }
    return out;
  }

  /** 2D fill of empty cells on a layer, bounded by the model size box. */
  private floodEmpty2D(start: Vec3, axis: number): Vec3[] | null {
    const b = this.doc.bounds.box();
    if (!b) return null;
    const g = this.doc.grid;
    const u = (axis + 1) % 3, v = (axis + 2) % 3;
    if (start[axis] < b.min[axis] || start[axis] > b.max[axis]) return null;
    const seen = new Set<string>([key(...start)]);
    const stack: Vec3[] = [start];
    const out: Vec3[] = [];
    while (stack.length) {
      const p = stack.pop()!;
      if (p[u] < b.min[u] || p[u] > b.max[u] || p[v] < b.min[v] || p[v] > b.max[v]) return null; // leaked out
      out.push(p);
      if (out.length > MAX_FLOOD) return null;
      for (const [da, db] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const q = [...p] as Vec3;
        q[u] += da; q[v] += db;
        const kk = key(...q);
        if (seen.has(kk)) continue;
        seen.add(kk);
        if (!g.get(...q)) stack.push(q);
      }
    }
    return out;
  }

  private ghostOf(cells: Vec3[], color: number): GhostVoxel[] {
    const out: GhostVoxel[] = [];
    for (const c of cells) for (const q of this.mirrored(c)) out.push({ x: q[0], y: q[1], z: q[2], color });
    return out;
  }

  private colorHex() {
    return this.doc.palette.get(this.color);
  }

  // ------------------------------------------------------------ pointer
  /** false while the render view is showing */
  enabled = true;

  private isToolButton(e: PointerEvent) {
    if (!this.enabled) return false;
    if (e.button !== 0) return false;
    if (this.vp.cam.spaceHeld) return false;
    // Alt+Shift+left pans the camera (default preset); Alt+left orbits in Blender preset
    if (e.altKey && e.shiftKey) return false;
    if (e.altKey && this.vp.cam.preset === 'blender') return false;
    return true;
  }

  private down(e: PointerEvent) {
    if (!this.isToolButton(e)) return;
    try { this.vp.canvas.setPointerCapture(e.pointerId); } catch { /* synthetic events */ }
    this.lastClient = { x: e.clientX, y: e.clientY };

    if (this.holdFocus) {
      const h = this.vp.pick(e.clientX, e.clientY, false);
      if (h) this.vp.cam.focusOn(new THREE.Vector3(h.pos[0] + 0.5, h.pos[1] + 0.5, h.pos[2] + 0.5));
      return;
    }
    if (this.floating) return this.floatDown(e);
    if (this.tool === 'object') return this.objectDown(e);
    const act = this.doc.activeObject;
    if (act && this.tool !== 'pick' && !e.altKey) {
      if (this.doc.isLocked(act)) { this.onToast(`"${act.name}" is on a locked layer`); return; }
      if (!this.doc.isShown(act)) { this.onToast(`"${act.name}" is hidden`); return; }
    }

    // box height phase: click confirms
    if (this.op?.kind === 'box' && this.op.phase === 'height') { this.commitBox(); return; }
    if (this.op?.kind === 'round' && this.op.phase === 'height') { this.commitRound(); return; }
    // click-click mode: second click finishes the shape
    if (this.op?.kind === 'box' && this.op.clickMode) { this.finishRect(e.shiftKey); return; }
    if (this.op?.kind === 'line' && this.op.clickMode) { this.commitLine(); return; }

    if ((e.altKey && !(this.tool === 'select' && e.shiftKey)) || this.tool === 'pick') {
      const h = this.vp.pick(e.clientX, e.clientY, false);
      if (h?.voxel) { this.setColor(h.voxel); this.onToast(`Picked colour ${h.voxel}`); }
      return;
    }

    if (this.tool === 'select') {
      if (e.detail === 2) {
        const h = this.vp.pick(e.clientX, e.clientY, false);
        if (h?.voxel) this.applySelection(this.floodSameColor(h.pos).map((p) => key(...p)), this.selMode(e));
        return;
      }
      // box select: drag a rectangle on a surface, pull it for depth, click
      const hs = this.vp.pick(e.clientX, e.clientY);
      if (!hs) return;
      const ts: Vec3 = hs.voxel ? [hs.pos[0], hs.pos[1], hs.pos[2]] : this.target(hs) ?? hs.pos;
      const ax = this.axisOf(hs.normal);
      this.op = {
        kind: 'box', phase: 'rect', a: ts, b: ts, axis: ax, height: 1,
        dir: hs.voxel ? -hs.normal[ax] : hs.normal[ax],
        origin: new THREE.Vector3(), downX: e.clientX, downY: e.clientY, select: this.selMode(e),
      };
      this.previewOp();
      return;
    }

    const h = this.vp.pick(e.clientX, e.clientY);
    if (!h) return;
    const t = this.target(h);
    if (!t) return;
    const axis = this.axisLock ?? this.axisOf(h.normal);
    if (this.axisLock !== null && !h.normal[axis]) h.normal = h.normal.map((_, a) => (a === axis ? 1 : 0)) as Vec3;
    const label = { add: 'Add', erase: 'Erase', paint: 'Paint' }[this.action];

    switch (this.brush) {
      case 'voxel':
        this.doc.begin(`${label} voxels`);
        this.op = { kind: 'stroke', axis, layer: t[axis], visited: new Set([key(...t)]), last: t, downX: e.clientX, downY: e.clientY, t0: performance.now(), dragging: false };
        this.apply(t);
        break;
      case 'box':
        this.op = {
          kind: 'box', phase: 'rect', a: t, b: t, axis, height: 1,
          dir: this.action === 'add' ? h.normal[axis] : -h.normal[axis],
          origin: new THREE.Vector3(), downX: e.clientX, downY: e.clientY,
        };
        this.previewOp();
        break;
      case 'circle': case 'sphere': {
        const sphere = this.brush === 'sphere';
        // a sphere sits on the surface: its centre is pushed out by the radius as it grows
        this.op = {
          kind: 'round', sphere, phase: 'radius', c: t, r: 0, axis,
          dir: this.action === 'add' ? h.normal[axis] : -h.normal[axis], height: 1,
          origin: new THREE.Vector3(t[0] + 0.5, t[1] + 0.5, t[2] + 0.5), downX: e.clientX, downY: e.clientY,
        };
        this.previewOp();
        break;
      }
      case 'line':
        this.op = { kind: 'line', a: t, b: t, axis, layer: t[axis], downX: e.clientX, downY: e.clientY };
        this.previewOp();
        break;
      case 'face': {
        if (!h.voxel) return;
        const cells = this.faceRegion(h);
        const o = new THREE.Vector3(h.pos[0] + 0.5, h.pos[1] + 0.5, h.pos[2] + 0.5);
        this.op = { kind: 'face', cells, axis, dir: this.action === 'add' ? h.normal[axis] : -h.normal[axis], height: 1, origin: o };
        this.previewOp();
        break;
      }
      case 'fill':
        this.fill(h);
        break;
      case 'pattern':
        this.stamp(h);
        break;
    }
  }

  // ------------------------------------------------------------ pattern brush
  /** Where the pattern goes for a hit: resting on the face like a paste. */
  private patternOffset(h: Hit): Vec3 | null {
    const p = this.pattern;
    if (!p) return null;
    const axis = this.axisOf(h.normal), n = h.normal[axis];
    if (this.action === 'add') {
      // rests on the face, like a paste
      const anchor: Vec3 = [Math.floor(p.size[0] / 2), Math.floor(p.size[1] / 2), Math.floor(p.size[2] / 2)];
      anchor[axis] = n > 0 ? 0 : p.size[axis] - 1;
      return [h.place[0] - anchor[0], h.place[1] - anchor[1], h.place[2] - anchor[2]];
    }
    // erase/paint: reaches into the surface from the clicked voxel
    const o: Vec3 = [h.pos[0] - Math.floor(p.size[0] / 2), h.pos[1] - Math.floor(p.size[1] / 2), h.pos[2] - Math.floor(p.size[2] / 2)];
    o[axis] = n > 0 ? h.pos[axis] - p.size[axis] + 1 : h.pos[axis];
    return o;
  }
  private stamp(h: Hit) {
    const p = this.pattern, o = this.patternOffset(h);
    if (!p || !o) return;
    const pal = this.doc.palette;
    this.doc.begin('Stamp pattern');
    for (const v of p.voxels) {
      const c = pal.get(v.c) === v.rgb ? v.c : pal.nearest(v.rgb);
      for (const q of this.mirrored([v.x + o[0], v.y + o[1], v.z + o[2]])) {
        const cur = this.doc.grid.get(q[0], q[1], q[2]);
        if (cur && this.lockedColors.has(cur)) continue;
        if (this.action === 'add') { if (!cur) this.doc.set(q[0], q[1], q[2], c); }
        else if (this.action === 'erase') { if (cur) this.doc.set(q[0], q[1], q[2], 0); }
        else if (cur) this.doc.set(q[0], q[1], q[2], c);
      }
    }
    this.doc.end();
  }

  // ------------------------------------------------------------ world mode (whole objects)
  private objectDown(e: PointerEvent) {
    if (this.stampMode) {
      const h = this.vp.pick(e.clientX, e.clientY);
      const src = this.doc.activeObject;
      const b = src.grid.bounds();
      if (!h || !b) return;
      const t = h.voxel ? [h.pos[0] + h.normal[0], h.pos[1] + h.normal[1], h.pos[2] + h.normal[2]] : h.pos;
      // the copy's bottom centre lands on the clicked cell (or hangs below a ceiling, beside a wall)
      const c = [Math.floor((b.min[0] + b.max[0]) / 2), b.min[1], Math.floor((b.min[2] + b.max[2]) / 2)];
      if (h.normal[1] < 0) c[1] = b.max[1];
      if (h.normal[0]) c[0] = h.normal[0] > 0 ? b.min[0] : b.max[0];
      if (h.normal[2]) c[2] = h.normal[2] > 0 ? b.min[2] : b.max[2];
      const o = this.doc.stampInstance(src.id, [t[0] - c[0], t[1] - c[1], t[2] - c[2]]);
      if (o) { this.objSelection = new Set([o.id]); this.onChange(); }
      return;
    }
    const i = this.vp.pickObject(e.clientX, e.clientY);
    if (i < 0) {
      // drag a box over empty space to pick several objects
      this.op = { kind: 'objBox', x0: e.clientX, y0: e.clientY, x1: e.clientX, y1: e.clientY, add: e.shiftKey || e.ctrlKey || e.metaKey };
      return;
    }
    const o = this.doc.objects[i];
    if (e.shiftKey || e.ctrlKey || e.metaKey) {
      // add to / remove from the picked objects (the active one counts as picked)
      if (!this.objSelection.size) this.objSelection.add(this.doc.activeObject.id);
      if (this.objSelection.has(o.id) && this.objSelection.size > 1) this.objSelection.delete(o.id); else this.objSelection.add(o.id);
    } else if (!this.objSelection.has(o.id)) {
      this.objSelection = new Set([o.id]);
      this.doc.setActive(i);
    } else this.doc.setActive(i);
    // drag on the ground plane (or an upright plane when looking from the side)
    const dir = new THREE.Vector3();
    this.vp.cam.camera.getWorldDirection(dir);
    let axis = 1;
    if (Math.abs(dir.y) < 0.35) axis = Math.abs(dir.x) > Math.abs(dir.z) ? 0 : 2;
    const h = this.vp.castRay(this.vp.ray(e.clientX, e.clientY), o.grid);
    const value = h ? h.pos[axis] + 0.5 : 0;
    const start = this.vp.rayPlane(e.clientX, e.clientY, axis, value);
    if (start) this.op = { kind: 'objDrag', axis, value, start, ids: [...this.objSelection], d: [0, 0, 0], moved: false };
    this.doc.emit('objects');
    this.onChange();
  }
  /** Nudge the picked objects (world mode). */
  nudgeObjects(d: Vec3) {
    const ids = this.objSelection.size ? [...this.objSelection] : [this.doc.activeObject.id];
    const locked = this.doc.objects.filter((o) => ids.includes(o.id) && this.doc.isLocked(o));
    if (locked.length) { this.onToast('Locked layer'); return; }
    this.doc.moveObjects(ids, d, 'Move object', this.animMove);
  }
  /** Picked objects, or the active one. */
  pickedIds() { return this.objSelection.size ? [...this.objSelection] : [this.doc.activeObject.id]; }

  private selMode(e: PointerEvent | KeyboardEvent): 'replace' | 'add' | 'sub' {
    // Shift adds, Alt+Shift removes (Ctrl also removes)
    if (e.shiftKey && e.altKey) return 'sub';
    return e.shiftKey ? 'add' : e.ctrlKey || e.metaKey ? 'sub' : 'replace';
  }

  private move(e: PointerEvent) {
    if (!this.enabled) return;
    if (e.target !== this.vp.canvas && !this.op) return;
    this.lastClient = { x: e.clientX, y: e.clientY };
    if (this.vp.cam.dragging) return;
    const op = this.op;

    if (this.floating) { this.floatMove(e); return; }

    if (!op) { this.updateHover(e); return; }

    switch (op.kind) {
      case 'stroke': {
        // a click with a little hand jitter must not paint a second cell:
        // only continue the stroke once the mouse has really moved
        if (!op.dragging) {
          const moved = Math.hypot(e.clientX - op.downX, e.clientY - op.downY);
          if (moved < 7 || performance.now() - op.t0 < 90) { this.updateHover(e); break; }
          op.dragging = true;
        }
        if (this.action === 'paint') {
          const h = this.vp.pick(e.clientX, e.clientY, false);
          if (h?.voxel) {
            const k = key(...h.pos);
            if (!op.visited.has(k)) { op.visited.add(k); this.apply(h.pos); }
          }
          // keep the outline on the cell under the mouse while painting
          this.vp.setCursor(h?.voxel ? h.pos : null, ACTION_COLOR.paint);
          break;
        }
        const c = this.cellOnLayer(e, op.axis, op.layer);
        if (!c) break;
        const pts = op.last ? Editor.line(op.last, c) : [c];
        for (const p of pts) {
          const k = key(...p);
          if (op.visited.has(k)) continue;
          op.visited.add(k);
          this.apply(p);
        }
        op.last = c;
        this.vp.setCursor(c, ACTION_COLOR[this.action]);
        break;
      }
      case 'box': {
        if (op.phase === 'rect') {
          const c = this.cellOnLayer(e, op.axis, op.a[op.axis]);
          if (c) op.b = c;
        } else {
          const t = this.vp.rayAxisParam(e.clientX, e.clientY, op.origin, op.axis);
          op.height = Math.max(1, Math.round(op.select ? Math.abs(t) : t * op.dir) + 1);
          this.updateHint();
        }
        this.previewOp();
        break;
      }
      case 'round': {
        if (op.phase === 'radius') {
          const c = this.cellOnLayer(e, op.axis, op.c[op.axis]);
          if (c) op.r = Math.round(Math.hypot(c[0] - op.c[0], c[1] - op.c[1], c[2] - op.c[2]));
        } else {
          const t = this.vp.rayAxisParam(e.clientX, e.clientY, op.origin, op.axis);
          op.height = Math.max(1, Math.round(t * op.dir) + 1);
        }
        this.updateHint();
        this.previewOp();
        break;
      }
      case 'line': {
        const c = this.cellOnLayer(e, op.axis, op.layer);
        if (c) op.b = c;
        this.previewOp();
        break;
      }
      case 'face': {
        if (this.action === 'paint') break;
        const t = this.vp.rayAxisParam(e.clientX, e.clientY, op.origin, op.axis);
        op.height = Math.max(1, Math.round(t * op.dir) + 1);
        this.previewOp();
        this.onHint(`${op.height} layer${op.height > 1 ? 's' : ''}`);
        break;
      }
      case 'select': {
        op.x1 = e.clientX; op.y1 = e.clientY;
        const r = this.vp.canvas.getBoundingClientRect();
        Object.assign(this.selRect.style, {
          display: 'block',
          left: Math.min(op.x0, op.x1) - r.left + 'px',
          top: Math.min(op.y0, op.y1) - r.top + 'px',
          width: Math.abs(op.x1 - op.x0) + 'px',
          height: Math.abs(op.y1 - op.y0) + 'px',
        });
        break;
      }
      case 'floatDrag':
        this.floatMove(e);
        break;
      case 'objBox': {
        op.x1 = e.clientX; op.y1 = e.clientY;
        if (!this.marquee) {
          this.marquee = document.createElement('div');
          this.marquee.className = 'marquee';
          document.body.appendChild(this.marquee);
        }
        const st = this.marquee.style;
        st.display = 'block';
        st.left = `${Math.min(op.x0, op.x1)}px`; st.top = `${Math.min(op.y0, op.y1)}px`;
        st.width = `${Math.abs(op.x1 - op.x0)}px`; st.height = `${Math.abs(op.y1 - op.y0)}px`;
        break;
      }
      case 'objDrag': {
        const p = this.vp.rayPlane(e.clientX, e.clientY, op.axis, op.value);
        if (!p) break;
        const dd = p.sub(op.start);
        const nd: Vec3 = [Math.round(dd.x), Math.round(dd.y), Math.round(dd.z)];
        nd[op.axis] = 0;
        if (nd[0] || nd[1] || nd[2]) op.moved = true;
        op.d = nd;
        this.vp.setObjectOffset(op.ids, nd);
        this.onHint(`Move ${nd.join(', ')}`);
        break;
      }
    }
  }

  private up(e: PointerEvent) {
    if (e.button !== 0) return;
    const op = this.op;
    if (!op) return;
    switch (op.kind) {
      case 'stroke':
        this.doc.end();
        this.op = null;
        break;
      case 'box':
        if (op.phase === 'rect' && !op.clickMode) {
          // a plain click (no drag) starts click-click mode: the next click sets the far corner
          if (Math.hypot(e.clientX - op.downX, e.clientY - op.downY) < 5) {
            if (op.select) { this.commitBox(); break; } // plain click selects one voxel
            op.clickMode = true;
            this.onHint('Click the other corner');
          } else this.finishRect(e.shiftKey);
        }
        break;
      case 'round':
        if (op.phase === 'radius') {
          if (op.sphere || e.shiftKey) this.commitRound();
          else { op.phase = 'height'; this.updateHint(); }
        }
        break;
      case 'line':
        if (!op.clickMode && Math.hypot(e.clientX - op.downX, e.clientY - op.downY) < 5) {
          op.clickMode = true;
          this.onHint('Click the end point');
        } else if (!op.clickMode) this.commitLine();
        break;
      case 'face': {
        const n = [0, 0, 0];
        n[op.axis] = op.dir;
        this.doc.begin(this.action === 'add' ? 'Extrude face' : this.action === 'erase' ? 'Dig face' : 'Paint face');
        if (this.action === 'paint') for (const c of op.cells) this.apply(c);
        else if (this.action === 'add') {
          for (let k = 1; k <= op.height; k++) for (const c of op.cells) this.apply([c[0] + n[0] * k, c[1] + n[1] * k, c[2] + n[2] * k]);
        } else {
          for (let k = 0; k < op.height; k++) for (const c of op.cells) this.apply([c[0] + n[0] * k, c[1] + n[1] * k, c[2] + n[2] * k]);
        }
        this.doc.end();
        this.op = null;
        this.faceCache = null;
        this.vp.setGhost([]);
        this.updateHint();
        break;
      }
      case 'select':
        this.finishSelect(op);
        this.op = null;
        this.selRect.style.display = 'none';
        break;
      case 'floatDrag':
        this.op = null;
        if (!op.moved) this.commitFloat();
        break;
      case 'objBox': {
        this.op = null;
        if (this.marquee) this.marquee.style.display = 'none';
        const x0 = Math.min(op.x0, op.x1), x1 = Math.max(op.x0, op.x1), y0 = Math.min(op.y0, op.y1), y1 = Math.max(op.y0, op.y1);
        if (x1 - x0 < 4 && y1 - y0 < 4) { if (!op.add) { this.objSelection.clear(); this.doc.emit('objects'); this.onChange(); } break; }
        const rect = this.vp.canvas.getBoundingClientRect();
        const out = { x: 0, y: 0 };
        const picked = op.add ? new Set(this.objSelection) : new Set<number>();
        for (const o of this.doc.objects) {
          if (!this.doc.isShown(o) || this.doc.isLocked(o)) continue;
          const b = o.grid.bounds();
          if (!b) continue;
          this.vp.project((b.min[0] + b.max[0] + 1) / 2, (b.min[1] + b.max[1] + 1) / 2, (b.min[2] + b.max[2] + 1) / 2, out, rect);
          if (out.x >= x0 && out.x <= x1 && out.y >= y0 && out.y <= y1) picked.add(o.id);
        }
        this.objSelection = picked;
        if (picked.size) { const i = this.doc.objects.findIndex((o) => picked.has(o.id)); if (i >= 0 && !picked.has(this.doc.activeObject.id)) this.doc.setActive(i); }
        this.doc.emit('objects');
        this.onChange();
        break;
      }
      case 'objDrag':
        this.op = null;
        this.vp.setObjectOffset(null);
        if (op.moved) this.doc.moveObjects(op.ids, op.d, op.ids.length > 1 ? 'Move objects' : 'Move object', this.animMove);
        this.updateHint();
        break;
    }
    this.refreshHover();
  }

  private previewOp() {
    const op = this.op;
    const col = this.action === 'erase' ? 0xff6b6b : this.colorHex();
    if (!op) return;
    if (op.kind === 'box') {
      const [lo, hi] = this.boxCells(op);
      if (op.select) {
        this.vp.setPreviewBox(lo, hi, 0x5b8fd9, 0x8fb8ff, 0.12);
        const d = [hi[0] - lo[0] + 1, hi[1] - lo[1] + 1, hi[2] - lo[2] + 1];
        this.onHint(op.phase === 'rect' ? d.join(' × ') : `${d.join(' × ')} · move for depth · click to select`);
        return;
      }
      this.vp.setPreviewBox(lo, hi, col, ACTION_COLOR[this.action]);
      const d = [hi[0] - lo[0] + 1, hi[1] - lo[1] + 1, hi[2] - lo[2] + 1];
      if (op.phase === 'rect') this.onHint(`${d.join(' × ')}`);
      // mirrored boxes
      const ghosts: GhostVoxel[] = [];
      if (this.mirror.some(Boolean)) {
        const corners = this.mirrored(lo).map((m, i) => [m, this.mirrored(hi)[i]]);
        for (const [a, b] of corners.slice(1)) {
          const l = [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.min(a[2], b[2])];
          const h = [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.max(a[2], b[2])];
          if ((h[0] - l[0] + 1) * (h[1] - l[1] + 1) * (h[2] - l[2] + 1) > 50000) continue;
          for (let x = l[0]; x <= h[0]; x++) for (let y = l[1]; y <= h[1]; y++) for (let z = l[2]; z <= h[2]; z++) ghosts.push({ x, y, z, color: col });
        }
      }
      this.vp.setGhost(ghosts, 0.35);
    } else if (op.kind === 'round') {
      const cells = this.roundCells(op);
      this.vp.setGhost(this.ghostOf(cells.slice(0, 200_000), col), this.action === 'erase' ? 0.6 : 0.45);
    } else if (op.kind === 'line') {
      this.vp.setGhost(this.ghostOf(Editor.line(op.a, op.b), col));
    } else if (op.kind === 'face') {
      const n = [0, 0, 0];
      n[op.axis] = op.dir;
      const cells: Vec3[] = [];
      if (this.action === 'paint') cells.push(...op.cells);
      else {
        const s = this.action === 'add' ? 1 : 0;
        for (let k = s; k < s + op.height; k++) for (const c of op.cells) cells.push([c[0] + n[0] * k, c[1] + n[1] * k, c[2] + n[2] * k]);
      }
      this.vp.setGhost(this.ghostOf(cells.slice(0, 300_000), col), this.action === 'erase' ? 0.6 : 0.5);
    }
  }

  /** Rectangle done: drawing places it flat right away (Shift: pull it up for height, then click).
   *  Box select keeps the pull-for-depth step by default. */
  private finishRect(shift: boolean) {
    const op = this.op;
    if (op?.kind !== 'box') return;
    if (op.select ? shift : !shift) { this.commitBox(); return; }
    op.phase = 'height';
    op.clickMode = false;
    op.origin = new THREE.Vector3((op.a[0] + op.b[0]) / 2 + 0.5, (op.a[1] + op.b[1]) / 2 + 0.5, (op.a[2] + op.b[2]) / 2 + 0.5);
    this.updateHint();
  }

  /** Cells of a disc/cylinder (on the clicked layer, extruded along the face normal) or a sphere. */
  private roundCells(op: Extract<Op, { kind: 'round' }>): Vec3[] {
    const r = op.r, R2 = (r + 0.5) * (r + 0.5), out: Vec3[] = [];
    const n = [0, 0, 0];
    n[op.axis] = op.dir;
    if (op.sphere) {
      // centre lifted off the surface so the ball rests on it
      const c = [op.c[0] + n[0] * r, op.c[1] + n[1] * r, op.c[2] + n[2] * r];
      const inside = (x: number, y: number, z: number) => x * x + y * y + z * z <= R2;
      for (let x = -r; x <= r; x++) for (let y = -r; y <= r; y++) for (let z = -r; z <= r; z++) {
        if (!inside(x, y, z)) continue;
        if (this.hollow && inside(x + 1, y, z) && inside(x - 1, y, z) && inside(x, y + 1, z) && inside(x, y - 1, z) && inside(x, y, z + 1) && inside(x, y, z - 1)) continue;
        out.push([c[0] + x, c[1] + y, c[2] + z]);
      }
      return out;
    }
    const u = (op.axis + 1) % 3, v = (op.axis + 2) % 3;
    const inside = (a: number, b: number) => a * a + b * b <= R2;
    const disc: [number, number][] = [];
    for (let a = -r; a <= r; a++) for (let b = -r; b <= r; b++) {
      if (!inside(a, b)) continue;
      if (this.hollow && r > 0 && inside(a + 1, b) && inside(a - 1, b) && inside(a, b + 1) && inside(a, b - 1)) continue;
      disc.push([a, b]);
    }
    // attach grows outward from the surface; erase/paint go into it
    for (let k = 0; k < op.height; k++) for (const [a, b] of disc) {
      const p: Vec3 = [op.c[0] + n[0] * k, op.c[1] + n[1] * k, op.c[2] + n[2] * k];
      p[u] += a; p[v] += b;
      out.push(p);
    }
    return out;
  }

  private commitRound() {
    const op = this.op;
    if (op?.kind !== 'round') return;
    const cells = this.roundCells(op);
    if (cells.length > 20_000_000) { this.onToast('Shape too big'); this.cancelOp(); return; }
    const what = op.sphere ? 'sphere' : op.height > 1 ? 'cylinder' : 'circle';
    this.doc.begin(`${{ add: 'Add', erase: 'Erase', paint: 'Paint' }[this.action]} ${this.hollow ? 'hollow ' : ''}${what}`);
    for (const p of cells) this.apply(p);
    this.doc.end();
    this.op = null;
    this.vp.setGhost([]);
    this.updateHint();
  }

  private commitLine() {
    const op = this.op;
    if (op?.kind !== 'line') return;
    this.doc.begin('Line');
    for (const p of Editor.line(op.a, op.b)) this.apply(p);
    this.doc.end();
    this.op = null;
    this.vp.setGhost([]);
    this.updateHint();
  }

  private commitBox() {
    const op = this.op;
    if (op?.kind !== 'box') return;
    const [lo, hi] = this.boxCells(op);
    if (op.select) {
      const keys: string[] = [];
      const g = this.doc.grid;
      const vol = (hi[0] - lo[0] + 1) * (hi[1] - lo[1] + 1) * (hi[2] - lo[2] + 1);
      if (vol > g.count * 4) g.forEach((x, y, z) => { if (x >= lo[0] && x <= hi[0] && y >= lo[1] && y <= hi[1] && z >= lo[2] && z <= hi[2]) keys.push(key(x, y, z)); });
      else for (let x = lo[0]; x <= hi[0]; x++) for (let y = lo[1]; y <= hi[1]; y++) for (let z = lo[2]; z <= hi[2]; z++) if (g.get(x, y, z)) keys.push(key(x, y, z));
      this.applySelection(keys, op.select);
      this.op = null;
      this.vp.setPreviewBox(null);
      this.updateHint();
      return;
    }
    const vol = (hi[0] - lo[0] + 1) * (hi[1] - lo[1] + 1) * (hi[2] - lo[2] + 1);
    if (vol > 20_000_000) { this.onToast('Box too big'); this.cancelOp(); return; }
    this.doc.begin({ add: 'Add box', erase: 'Erase box', paint: 'Paint box' }[this.action]);
    for (let x = lo[0]; x <= hi[0]; x++) for (let y = lo[1]; y <= hi[1]; y++) for (let z = lo[2]; z <= hi[2]; z++) this.apply([x, y, z]);
    this.doc.end();
    this.op = null;
    this.vp.setPreviewBox(null);
    this.vp.setGhost([]);
    this.updateHint();
  }

  private fill(h: Hit) {
    if (this.action === 'add') {
      const cells = this.floodEmpty2D(h.place, this.axisOf(h.normal));
      if (!cells) { this.onToast('Area isn\'t enclosed'); return; }
      this.doc.begin('Fill');
      for (const c of cells) this.apply(c);
      this.doc.end();
      return;
    }
    if (!h.voxel) return;
    const cells = this.floodSameColor(h.pos);
    this.doc.begin(this.action === 'erase' ? 'Erase connected' : 'Paint connected');
    for (const c of cells) this.apply(c);
    this.doc.end();
  }

  cancelOp() {
    const op = this.op;
    this.op = null;
    if (op?.kind === 'stroke') this.doc.end();
    if (op?.kind === 'select') this.selRect.style.display = 'none';
    if (op?.kind === 'objDrag') this.vp.setObjectOffset(null);
    this.vp.setPreviewBox(null);
    if (!this.floating) this.vp.setGhost([]);
  }

  // ------------------------------------------------------------ hover
  private clearHover() {
    this.hover = null;
    this.vp.setCursor(null);
    if (!this.floating && !this.op) this.vp.setGhost([]);
    this.onChange();
  }

  refreshHover() {
    this.updateHover({ clientX: this.lastClient.x, clientY: this.lastClient.y });
  }

  private updateHover(e: { clientX: number; clientY: number }) {
    if (this.floating || this.op) return;
    const h = this.vp.pick(e.clientX, e.clientY, this.tool === 'brush' && this.action === 'add');
    this.hover = h;
    if (!h) { this.vp.setCursor(null); this.vp.setGhost([]); this.onChange(); return; }
    if (this.tool === 'object') {
      const i = this.vp.pickObject(e.clientX, e.clientY);
      const b = i >= 0 ? this.doc.objects[i].grid.bounds() : null;
      this.vp.setCursor(null);
      this.vp.setGhost([]);
      if (b) this.vp.setPreviewBox(b.min, b.max, 0x4da3ff, 0x9fd0ff, 0.06); else this.vp.setPreviewBox(null);
      this.onChange();
      return;
    }
    if (this.tool === 'brush' && this.brush === 'pattern' && this.pattern) {
      const o = this.patternOffset(h);
      this.vp.setCursor(null);
      if (o) {
        const key2 = this.pattern.voxels.length + ':' + this.pattern.size.join(',') + ':' + this.action;
        if (this.patternAt === null || (this as unknown as { _pk?: string })._pk !== key2) {
          const pal = this.doc.palette;
          this.vp.setGhost(this.pattern.voxels.map((v) => ({ x: v.x, y: v.y, z: v.z, color: this.action === 'erase' ? 0xff6b6b : pal.get(v.c) === v.rgb ? v.rgb : pal.get(pal.nearest(v.rgb)) })), 0.55);
          (this as unknown as { _pk?: string })._pk = key2;
        }
        this.patternAt = o;
        this.vp.moveGhost(o);
      }
      this.onChange();
      return;
    }
    if (this.tool === 'select' || this.tool === 'pick') {
      this.vp.setCursor(h.voxel ? h.pos : null, this.tool === 'select' ? 0x4da3ff : 0xffffff);
      this.vp.setGhost([]);
    } else if (this.brush === 'face' && h.voxel) {
      const cells = this.faceRegion(h);
      this.vp.setCursor(null);
      const n = h.normal;
      const shown = this.action === 'add' ? cells.map((c) => [c[0] + n[0], c[1] + n[1], c[2] + n[2]] as Vec3) : cells;
      this.vp.setGhost(this.ghostOf(shown.slice(0, 200_000), this.action === 'erase' ? 0xff6b6b : this.colorHex()), 0.35);
    } else {
      const t = this.target(h);
      this.vp.setCursor(t, ACTION_COLOR[this.action]);
      if (t && this.mirror.some(Boolean)) {
        this.vp.setGhost(this.ghostOf([t], this.action === 'erase' ? 0xff6b6b : this.colorHex()).slice(1), 0.4);
      } else this.vp.setGhost([]);
    }
    this.onChange();
  }

  // ------------------------------------------------------------ selection
  private applySelection(keys: string[], mode: 'replace' | 'add' | 'sub') {
    let sel: Set<string>;
    if (mode === 'replace') sel = new Set(keys);
    else {
      sel = new Set(this.doc.selection);
      for (const k of keys) mode === 'add' ? sel.add(k) : sel.delete(k);
    }
    this.doc.setSelection(sel);
  }

  private finishSelect(op: Extract<Op, { kind: 'select' }>) {
    const w = Math.abs(op.x1 - op.x0), h = Math.abs(op.y1 - op.y0);
    if (w < 4 && h < 4) {
      const hit = this.vp.pick(op.x0, op.y0, false);
      if (hit?.voxel) this.applySelection([key(...hit.pos)], op.mode === 'replace' ? 'replace' : op.mode);
      else if (op.mode === 'replace') this.doc.setSelection([]);
      return;
    }
    const x0 = Math.min(op.x0, op.x1), x1 = Math.max(op.x0, op.x1);
    const y0 = Math.min(op.y0, op.y1), y1 = Math.max(op.y0, op.y1);
    const rect = this.vp.canvas.getBoundingClientRect();
    const out = { x: 0, y: 0 };
    const keys: string[] = [];
    const cam = this.vp.cam.camera.position;
    this.doc.grid.forEach((x, y, z) => {
      if (!this.vp.project(x + 0.5, y + 0.5, z + 0.5, out, rect)) return;
      if (out.x < x0 || out.x > x1 || out.y < y0 || out.y > y1) return;
      if (!this.xraySelect && !this.visibleFrom(x, y, z, cam)) return; // optional: visible only
      keys.push(key(x, y, z));
    });
    this.applySelection(keys, op.mode);
  }

  /** True if the voxel has an exposed face looking roughly toward the camera and no voxel blocks it. */
  private visibleFrom(x: number, y: number, z: number, cam: THREE.Vector3) {
    // aim at the centre of each open face that looks toward the camera
    const g = this.doc.grid;
    const N: Vec3[] = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
    for (const n of N) {
      if (g.get(x + n[0], y + n[1], z + n[2])) continue;
      const p = new THREE.Vector3(x + 0.5 + n[0] * 0.499, y + 0.5 + n[1] * 0.499, z + 0.5 + n[2] * 0.499);
      const d = p.clone().sub(cam);
      if (d.x * n[0] + d.y * n[1] + d.z * n[2] >= 0) continue; // face points away
      const h = this.vp.castRay(new THREE.Ray(cam.clone(), d.normalize()));
      if (h && h.pos[0] === x && h.pos[1] === y && h.pos[2] === z) return true;
    }
    return false;
  }

  selectAll() {
    const keys: string[] = [];
    this.doc.grid.forEach((x, y, z) => keys.push(key(x, y, z)));
    this.doc.setSelection(keys);
  }
  selectNone() { this.doc.setSelection([]); }
  invertSelection() {
    const keys: string[] = [];
    this.doc.grid.forEach((x, y, z) => { const k = key(x, y, z); if (!this.doc.selection.has(k)) keys.push(k); });
    this.doc.setSelection(keys);
  }
  selectColor(idx: number) {
    const keys: string[] = [];
    this.doc.grid.forEach((x, y, z, v) => { if (v === idx) keys.push(key(x, y, z)); });
    this.doc.setSelection(keys);
  }

  deleteSelection() {
    const coords = this.doc.selectedCoords();
    if (!coords.length) return;
    this.doc.begin('Delete');
    for (const [x, y, z] of coords) if (!this.lockedColors.has(this.doc.grid.get(x, y, z))) this.doc.set(x, y, z, 0);
    this.doc.end();
    this.doc.setSelection([]);
  }

  paintSelection() {
    const coords = this.doc.selectedCoords();
    if (!coords.length) return;
    this.doc.begin('Paint selection');
    for (const [x, y, z] of coords) if (!this.lockedColors.has(this.doc.grid.get(x, y, z))) this.doc.set(x, y, z, this.color);
    this.doc.end();
  }

  // ------------------------------------------------------------ clipboard
  copy(): boolean {
    const coords = this.doc.selectedCoords();
    if (!coords.length) { this.onToast('Nothing selected'); return false; }
    const min: Vec3 = [Infinity, Infinity, Infinity], max: Vec3 = [-Infinity, -Infinity, -Infinity];
    for (const p of coords) for (let a = 0; a < 3; a++) { min[a] = Math.min(min[a], p[a]); max[a] = Math.max(max[a], p[a]); }
    this.clipboard = {
      origin: min,
      size: [max[0] - min[0] + 1, max[1] - min[1] + 1, max[2] - min[2] + 1],
      voxels: coords.map(([x, y, z]) => {
        const c = this.doc.grid.get(x, y, z);
        return { x: x - min[0], y: y - min[1], z: z - min[2], c, rgb: this.doc.palette.get(c) };
      }),
    };
    this.onToast(`Copied ${coords.length}`);
    return true;
  }

  cut() {
    if (!this.copy()) return;
    this.doc.begin('Cut');
    for (const [x, y, z] of this.doc.selectedCoords()) this.doc.set(x, y, z, 0);
    this.doc.end();
    this.doc.setSelection([]);
  }

  /** Paste attached to the mouse (inPlace: at the copied position, nudge with keys). */
  paste(inPlace = false) {
    if (!this.clipboard) { this.onToast('Clipboard is empty'); return; }
    this.cancelFloat();
    const clip = this.clipboard;
    // map colours into this palette (exact index if it still has the same colour)
    const pal = this.doc.palette;
    const voxels = clip.voxels.map((v) => ({ ...v, c: pal.get(v.c) === v.rgb ? v.c : pal.nearest(v.rgb) }));
    this.floating = { voxels, size: [...clip.size] as Vec3, offset: [...clip.origin] as Vec3, follow: !inPlace, label: 'Paste', lifted: false };
    this.doc.setSelection([]);
    this.floatMove({ clientX: this.lastClient.x, clientY: this.lastClient.y });
    this.renderFloat();
    this.onChange();
    this.updateHint();
  }

  duplicate() {
    if (!this.copy()) return;
    this.paste(true);
    if (this.floating) { this.floating.label = 'Duplicate'; this.nudge([1, 0, 0]); }
  }

  /** Lift the selection into a floating layer that can be moved. */
  moveSelection() {
    const coords = this.doc.selectedCoords();
    if (!coords.length) { this.onToast('Nothing selected'); return; }
    this.cancelFloat();
    this.cancelOp();
    const min: Vec3 = [Infinity, Infinity, Infinity], max: Vec3 = [-Infinity, -Infinity, -Infinity];
    for (const p of coords) for (let a = 0; a < 3; a++) { min[a] = Math.min(min[a], p[a]); max[a] = Math.max(max[a], p[a]); }
    const voxels = coords.map(([x, y, z]) => {
      const c = this.doc.grid.get(x, y, z);
      return { x: x - min[0], y: y - min[1], z: z - min[2], c, rgb: this.doc.palette.get(c) };
    });
    this.doc.begin('Move');
    for (const [x, y, z] of coords) this.doc.set(x, y, z, 0, true);
    this.floating = { voxels, size: [max[0] - min[0] + 1, max[1] - min[1] + 1, max[2] - min[2] + 1], offset: min, follow: false, label: 'Move', lifted: true };
    this.doc.setSelection([]);
    this.renderFloat();
    this.onChange();
    this.updateHint();
  }

  private renderFloat() {
    const f = this.floating;
    if (!f) { this.vp.setGhost([]); this.vp.setPreviewBox(null); return; }
    const pal = this.doc.palette;
    if (f.shapeDirty !== false) {
      this.vp.setGhost(f.voxels.map((v) => ({ x: v.x, y: v.y, z: v.z, color: pal.get(v.c) })), 0.75);
      f.shapeDirty = false;
    }
    this.vp.moveGhost(f.offset);
    this.vp.setPreviewBox(f.offset, [f.offset[0] + f.size[0] - 1, f.offset[1] + f.size[1] - 1, f.offset[2] + f.size[2] - 1], 0x4da3ff, 0x4da3ff, 0);
    this.vp.setCursor(null);
  }

  private floatDown(e: PointerEvent) {
    const f = this.floating!;
    if (f.follow) { this.commitFloat(); return; }
    // drag on a plane: horizontal unless the camera looks from the side
    const dir = new THREE.Vector3();
    this.vp.cam.camera.getWorldDirection(dir);
    let axis = 1;
    if (Math.abs(dir.y) < 0.35) axis = Math.abs(dir.x) > Math.abs(dir.z) ? 0 : 2;
    const value = f.offset[axis] + (axis === 1 ? 0 : f.size[axis] / 2);
    const start = this.vp.rayPlane(e.clientX, e.clientY, axis, value);
    if (!start) { this.commitFloat(); return; }
    this.op = { kind: 'floatDrag', axis, value, start, startOffset: [...f.offset] as Vec3, moved: false };
  }

  private floatMove(e: { clientX: number; clientY: number }) {
    const f = this.floating;
    if (!f) return;
    const op = this.op;
    if (op?.kind === 'floatDrag') {
      const p = this.vp.rayPlane(e.clientX, e.clientY, op.axis, op.value);
      if (!p) return;
      const d = p.sub(op.start);
      const nd: Vec3 = [Math.round(d.x), Math.round(d.y), Math.round(d.z)];
      nd[op.axis] = 0;
      if (nd[0] || nd[1] || nd[2]) op.moved = true;
      f.offset = [op.startOffset[0] + nd[0], op.startOffset[1] + nd[1], op.startOffset[2] + nd[2]];
      this.renderFloat();
      return;
    }
    if (!f.follow) return;
    const h = this.vp.pick(e.clientX, e.clientY);
    if (!h) return;
    const axis = this.axisOf(h.normal);
    const anchor: Vec3 = [Math.floor(f.size[0] / 2), 0, Math.floor(f.size[2] / 2)];
    if (axis === 1 && h.normal[1] < 0) anchor[1] = f.size[1] - 1;
    if (axis !== 1) anchor[axis] = h.normal[axis] > 0 ? 0 : f.size[axis] - 1;
    f.offset = [h.place[0] - anchor[0], h.place[1] - anchor[1], h.place[2] - anchor[2]];
    this.renderFloat();
  }

  nudge(d: Vec3) {
    const f = this.floating;
    if (!f) return;
    f.follow = false;
    f.offset = [f.offset[0] + d[0], f.offset[1] + d[1], f.offset[2] + d[2]];
    this.renderFloat();
    this.updateHint();
  }

  /** Arrow keys relative to the camera: returns the world step for screen right/up. */
  cameraAxes(): { right: Vec3; forward: Vec3 } {
    const dir = new THREE.Vector3();
    this.vp.cam.camera.getWorldDirection(dir);
    const right = new THREE.Vector3().crossVectors(dir, new THREE.Vector3(0, 1, 0));
    const snap = (v: THREE.Vector3): Vec3 =>
      Math.abs(v.x) > Math.abs(v.z) ? [Math.sign(v.x), 0, 0] : [0, 0, Math.sign(v.z) || 1];
    return { right: snap(right), forward: snap(dir) };
  }

  rotateFloat(axis = 1) {
    const f = this.floating;
    if (!f) return;
    // rotate 90° about `axis`, keeping the box centre in place
    const u = (axis + 1) % 3, v = (axis + 2) % 3;
    const su = f.size[u];
    for (const vx of f.voxels) {
      const p = [vx.x, vx.y, vx.z];
      const nu = p[v], nv = su - 1 - p[u];
      p[u] = nu; p[v] = nv;
      [vx.x, vx.y, vx.z] = p;
    }
    const ns = [...f.size] as Vec3;
    ns[u] = f.size[v]; ns[v] = f.size[u];
    f.offset[u] += Math.floor((f.size[u] - ns[u]) / 2);
    f.offset[v] += Math.floor((f.size[v] - ns[v]) / 2);
    f.size = ns;
    f.shapeDirty = true;
    this.renderFloat();
  }

  flipFloat(axis: number) {
    const f = this.floating;
    if (!f) return;
    const n = f.size[axis] - 1;
    for (const vx of f.voxels) {
      if (axis === 0) vx.x = n - vx.x; else if (axis === 1) vx.y = n - vx.y; else vx.z = n - vx.z;
    }
    f.shapeDirty = true;
    this.renderFloat();
  }

  setFollow(on: boolean) {
    if (!this.floating) return;
    this.floating.follow = on;
    this.floatMove({ clientX: this.lastClient.x, clientY: this.lastClient.y });
    this.updateHint();
  }

  commitFloat() {
    const f = this.floating;
    if (!f) return;
    if (!f.lifted) this.doc.begin(f.label);
    const keys: string[] = [];
    let blocked = 0;
    for (const v of f.voxels) {
      const x = v.x + f.offset[0], y = v.y + f.offset[1], z = v.z + f.offset[2];
      if (this.doc.set(x, y, z, v.c)) keys.push(key(x, y, z));
      else blocked++;
    }
    this.doc.end();
    this.floating = null;
    this.op = null;
    this.renderFloat();
    this.doc.setSelection(keys);
    if (blocked) this.onToast(`${blocked} outside size, dropped`);
    this.onChange();
    this.updateHint();
  }

  cancelFloat() {
    const f = this.floating;
    if (!f) return;
    if (f.lifted) {
      this.doc.cancel();
    }
    this.floating = null;
    this.op = null;
    this.renderFloat();
    this.onChange();
    this.updateHint();
  }

  /** Esc: cancel whatever is in progress, else clear the selection. */
  escape() {
    if (this.floating) return this.cancelFloat();
    if (this.op) { this.cancelOp(); this.updateHint(); return; }
    if (this.doc.selection.size) this.selectNone();
  }

  enter() {
    if (this.floating) this.commitFloat();
    else if (this.op?.kind === 'box' && this.op.phase === 'height') this.commitBox();
    else if (this.op?.kind === 'round' && this.op.phase === 'height') this.commitRound();
  }

  get busy() {
    return !!this.floating || !!this.op;
  }
}
