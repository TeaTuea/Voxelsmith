import { Bounds, type BoundsState } from './Bounds';
import { FnCommand, History, VoxelEdit } from './History';
import { Palette } from './Palette';
import { DEFAULT_RENDER, defaultMaterials, sameMaterial, type Material, type RenderSettings } from './Materials';
import { VoxelGrid, type Vec3 } from './VoxelGrid';

export type ChangeKind = 'voxels' | 'palette' | 'bounds' | 'history' | 'selection' | 'file' | 'materials' | 'render' | 'objects';

/** One part of the model (a limb, a door…). Voxels are in world coordinates. */
export interface SceneObject {
  id: number; name: string; grid: VoxelGrid; visible: boolean;
  /** kept from the opened file and written back */
  layer?: number; layerHidden?: boolean; rot?: number[][];
  /** group path shown as a folder in the Objects panel */
  group?: string;
  /** animation frames (grid is the frame being shown) */
  frames?: VoxelGrid[];
  /** linked copy: shows object `instanceOf` (an id) moved by `offset`; edits go to the original */
  instanceOf?: number;
  offset?: Vec3;
  srcRev?: number;
  srcGrid?: VoxelGrid;
}
export interface Layer { id: number; attrs: Record<string, string> }
export interface CamState { yaw: number; pitch: number; dist: number; target: Vec3; ortho: boolean }
const LAYER_COLORS = ['255 204 153', '255 80 80', '246 129 143', '177 83 200', '86 135 210', '80 85 200', '60 165 163', '144 180 75'];
export function defaultLayers(): Layer[] {
  return LAYER_COLORS.map((c, i) => ({ id: i, attrs: { _name: String(i), _color: c } }));
}
let nextObjId = 1;
export function newObject(name: string, grid = new VoxelGrid(), visible = true): SceneObject {
  return { id: nextObjId++, name, grid, visible };
}

/** One open model: voxels, palette, size box, undo history and selection. */
export class VoxDocument {
  /** the object being edited (all editing tools work on this grid) */
  grid = new VoxelGrid();
  /** file layers (names, colours, hidden), written back on save */
  layers: Layer[] = defaultLayers();
  /** layer new objects go on */
  currentLayer = 0;
  /** animation frame being shown */
  frame = 0;
  /** saved camera views (slots 1-9) */
  cameras: (CamState | null)[] = [];
  objects: SceneObject[] = [newObject('', this.grid)];
  palette = new Palette();
  bounds = new Bounds(this.grid);
  history = new History();
  selection = new Set<string>();
  materials: Material[] = defaultMaterials();
  /** names for palette rows of 8 (row 0 = colours 1-8), e.g. Teardown materials */
  paletteNotes: string[] = [];
  render: RenderSettings = { ...DEFAULT_RENDER };
  /** render settings changed since the last save (they're not in the undo history) */
  extraDirty = false;
  filePath: string | null = null;
  /** native-format path used for Ctrl+S (null if the file was imported, e.g. .vox) */
  savePath: string | null = null;
  private listeners = new Set<(k: ChangeKind) => void>();
  private edit: VoxelEdit | null = null;

  constructor() {
    this.history.onChange = () => this.emit('history');
  }

  on(fn: (k: ChangeKind) => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  emit(k: ChangeKind) {
    for (const l of this.listeners) l(k);
  }

  // ---- voxel editing (batched into one undo step) ----
  begin(label: string) {
    if (this.edit) this.end();
    this.edit = new VoxelEdit(label, this.editTarget().grid);
  }

  /** where edits really go: an instance's edits land in its original */
  private editTarget(): { grid: VoxelGrid; off: Vec3 } {
    const o = this.activeObject;
    if (o?.instanceOf !== undefined) {
      const src = this.objects.find((x) => x.id === o.instanceOf);
      if (src) return { grid: src.grid, off: o.offset ?? [0, 0, 0] };
    }
    return { grid: this.grid, off: [0, 0, 0] };
  }

  get editing() {
    return this.edit !== null;
  }

  /** Set a voxel inside the current edit. Returns false if outside a manual size box. */
  set(x: number, y: number, z: number, v: number, ignoreBounds = false): boolean {
    if (!ignoreBounds && v !== 0 && !this.bounds.allows(x, y, z)) return false;
    const auto = !this.edit;
    if (auto) this.begin('Edit');
    const t = this.editTarget();
    const lx = x - t.off[0], ly = y - t.off[1], lz = z - t.off[2];
    const before = t.grid.set(lx, ly, lz, v);
    if (before !== v) this.edit!.record(lx, ly, lz, before, v);
    if (auto) this.end();
    else this.emit('voxels');
    return true;
  }

  get(x: number, y: number, z: number) {
    return this.grid.get(x, y, z);
  }

  end() {
    const e = this.edit;
    this.edit = null;
    if (!e) return;
    e.compact();
    if (e.size > 0) {
      this.history.push(e);
      this.emit('voxels');
    }
  }

  /** Abort the current edit and restore what it changed. */
  cancel() {
    const e = this.edit;
    this.edit = null;
    if (!e) return;
    e.undo();
    this.emit('voxels');
  }

  undo() {
    this.end();
    this.colorMergeOpen = false;
    if (this.history.undo()) this.emitAll();
  }
  redo() {
    this.end();
    this.colorMergeOpen = false;
    if (this.history.redo()) this.emitAll();
  }
  gotoHistory(n: number) {
    this.end();
    this.history.goto(n);
    this.emitAll();
  }

  emitAll() {
    this.emit('voxels');
    this.emit('palette');
    this.emit('bounds');
    this.emit('selection');
  }

  // ---- palette ----
  /** while true, further edits of the same swatch merge into the last undo step */
  private colorMergeOpen = false;
  /** call when the user finishes picking a colour (picker closed / change event) */
  sealColorEdit() {
    this.colorMergeOpen = false;
  }

  setColor(i: number, c: number, label = 'Change colour') {
    const before = this.palette.colors[i];
    if (before === c) return;
    const last = this.history.stack[this.history.index - 1] as FnCommand & { _palIdx?: number; _after?: number };
    // merge rapid edits to the same swatch (dragging a colour picker) into one step
    if (last && last._palIdx === i && this.history.index === this.history.stack.length && this.colorMergeOpen) {
      last._after = c;
      this.palette.colors[i] = c;
      this.markAllDirty();
      this.emit('palette');
      return;
    }
    const cmd = new FnCommand(
      label,
      () => { this.palette.colors[i] = cmd._after!; this.markAllDirty(); },
      () => { this.palette.colors[i] = before; this.markAllDirty(); },
    ) as FnCommand & { _palIdx?: number; _after?: number };
    cmd._palIdx = i;
    cmd._after = c;
    this.history.exec(cmd);
    this.colorMergeOpen = true;
    this.emit('palette');
  }

  /** Swap/replace whole palette (and optionally remap voxels) as one undo step. */
  replacePalette(colors: number[], label: string, remap?: Uint8Array, mats?: Material[], notes?: string[]) {
    const notesBefore = this.paletteNotes.slice();
    const notesAfter = notes ? notes.slice() : notesBefore;
    const before = this.palette.colors.slice();
    const after = colors.slice();
    const matsBefore = this.materials.map((m) => ({ ...m }));
    const matsAfter = mats ? mats.map((m) => ({ ...m })) : null;
    const edits: VoxelEdit[] = [];
    if (remap) for (const o of this.objects) {
      const edit = new VoxelEdit(label, o.grid);
      const ch: [number, number, number, number][] = [];
      o.grid.forEach((x, y, z, v) => { if (remap[v] !== v) ch.push([x, y, z, v]); });
      for (const [x, y, z, v] of ch) { o.grid.set(x, y, z, remap[v]); edit.record(x, y, z, v, remap[v]); }
      edits.push(edit);
    }
    const e = edits.length ? { redo: () => edits.forEach((x) => x.redo()), undo: () => edits.forEach((x) => x.undo()) } : null;
    const cmd = new FnCommand(
      label,
      () => { this.paletteNotes = notesAfter.slice(); this.palette.colors = after.slice(); if (matsAfter) { this.materials = matsAfter.map((m) => ({ ...m })); this.emit('materials'); } if (e) e.redo(); this.markAllDirty(); },
      () => { this.paletteNotes = notesBefore.slice(); this.palette.colors = before.slice(); if (matsAfter) { this.materials = matsBefore.map((m) => ({ ...m })); this.emit('materials'); } if (e) e.undo(); this.markAllDirty(); },
    );
    this.palette.colors = after.slice();
    this.paletteNotes = notesAfter.slice();
    if (matsAfter) { this.materials = matsAfter.map((m) => ({ ...m })); this.emit('materials'); }
    this.markAllDirty();
    this.history.push(cmd);
    this.emit('palette');
    this.emit('voxels');
  }

  // ---- materials (undoable; slider drags merge into one step) ----
  private matMergeOpen = -1;
  setMaterial(i: number, m: Material) {
    const before = this.materials[i];
    if (sameMaterial(before, m)) return;
    const last = this.history.stack[this.history.index - 1] as FnCommand & { _matIdx?: number; _after?: Material };
    if (last && last._matIdx === i && this.matMergeOpen === i && this.history.index === this.history.stack.length) {
      last._after = { ...m };
      this.materials[i] = { ...m };
      this.emit('materials');
      return;
    }
    const cmd = new FnCommand(
      'Change material',
      () => { this.materials[i] = { ...cmd._after! }; this.emit('materials'); },
      () => { this.materials[i] = { ...before }; this.emit('materials'); },
    ) as FnCommand & { _matIdx?: number; _after?: Material };
    cmd._matIdx = i;
    cmd._after = { ...m };
    this.history.exec(cmd);
    this.matMergeOpen = i;
  }
  sealMaterialEdit() {
    this.matMergeOpen = -1;
  }

  setRender(patch: Partial<RenderSettings>) {
    this.render = { ...this.render, ...patch };
    this.extraDirty = true;
    this.emit('render');
    this.emit('history');
  }

  get dirty() {
    return this.history.dirty || this.extraDirty;
  }

  // ---- objects ----
  get active() { return Math.max(0, this.objects.findIndex((o) => o.grid === this.grid)); }
  get activeObject() { return this.objects[this.active]; }

  /** Edit another object. */
  setActive(i: number) {
    const o = this.objects[i];
    if (!o || o.grid === this.grid) return;
    this.end();
    this.grid = o.grid;
    this.bounds.grid = o.grid;
    this.bounds.mode = 'auto';
    this.selection.clear();
    this.emit('objects'); this.emit('selection'); this.emit('bounds'); this.emit('voxels');
  }

  /** every object's voxels in one grid (shown ones only unless `all`) */
  merged(all = false): VoxelGrid {
    this.syncInstances();
    if (this.objects.length === 1) return this.objects[0].grid;
    const g = new VoxelGrid();
    for (const o of this.objects) if (all || this.isShown(o)) o.grid.forEach((x, y, z, v) => g.set(x, y, z, v));
    return g;
  }

  // ---- layers ----
  layer(id?: number) { return this.layers.find((l) => l.id === (id ?? 0)); }
  layerHidden(id?: number) { return this.layer(id)?.attrs._hidden === '1'; }
  layerLocked(id?: number) { return this.layer(id)?.attrs._lock === '1'; }
  /** drawn and exported: its own eye is on and its layer isn't hidden */
  isShown(o: SceneObject) { return o.visible && !this.layerHidden(o.layer); }
  isLocked(o: SceneObject) { return this.layerLocked(o.layer); }
  private layerAttr(id: number, k: string, v: string | null) {
    const l = this.layer(id);
    if (!l) return;
    if (v === null) delete l.attrs[k]; else l.attrs[k] = v;
    this.extraDirty = true;
    this.markAllDirty();
    this.emit('objects'); this.emit('voxels'); this.emit('history');
  }
  setLayerHidden(id: number, on: boolean) { this.layerAttr(id, '_hidden', on ? '1' : null); }
  setLayerLocked(id: number, on: boolean) { this.layerAttr(id, '_lock', on ? '1' : null); }
  renameLayer(id: number, name: string) { this.layerAttr(id, '_name', name); }
  addLayer() {
    const id = Math.max(-1, ...this.layers.map((l) => l.id)) + 1;
    this.layers.push({ id, attrs: { _name: String(id), _color: LAYER_COLORS[id % 8] } });
    this.extraDirty = true;
    this.emit('objects'); this.emit('history');
    return id;
  }
  setObjectsLayer(ids: number[], layer: number) {
    const objs = this.objects.filter((o) => ids.includes(o.id));
    const before = objs.map((o) => o.layer);
    this.history.exec(new FnCommand('Move to layer',
      () => { objs.forEach((o) => { o.layer = layer; o.grid.markAllDirty(); }); this.emit('objects'); this.emit('voxels'); },
      () => { objs.forEach((o, i) => { o.layer = before[i]; o.grid.markAllDirty(); }); this.emit('objects'); this.emit('voxels'); }));
  }

  // ---- groups ----
  setGroup(ids: number[], group: string | undefined) {
    const objs = this.objects.filter((o) => ids.includes(o.id));
    const before = objs.map((o) => o.group);
    this.history.exec(new FnCommand(group ? 'Group' : 'Ungroup',
      () => { objs.forEach((o) => { if (group) o.group = group; else delete o.group; }); this.emit('objects'); },
      () => { objs.forEach((o, i) => { if (before[i]) o.group = before[i]; else delete o.group; }); this.emit('objects'); }));
  }

  // ---- instances ----
  /** Refresh linked copies whose original changed. */
  syncInstances() {
    for (const o of this.objects) {
      if (o.instanceOf === undefined) continue;
      const src = this.objects.find((x) => x.id === o.instanceOf);
      if (!src) { delete o.instanceOf; delete o.offset; continue; }
      if (o.srcGrid === src.grid && o.srcRev === src.grid.rev) continue;
      const d = o.offset ?? [0, 0, 0];
      const old: Vec3[] = [];
      o.grid.forEach((x, y, z) => old.push([x, y, z]));
      for (const [x, y, z] of old) o.grid.set(x, y, z, 0);
      src.grid.forEach((x, y, z, v) => o.grid.set(x + d[0], y + d[1], z + d[2], v));
      o.srcGrid = src.grid; o.srcRev = src.grid.rev;
    }
  }
  /** New linked copy of an object, placed beside it. */
  instanceObject(i = this.active) {
    let src = this.objects[i];
    if (!src) return;
    if (src.instanceOf !== undefined) src = this.objects.find((x) => x.id === src.instanceOf) ?? src;
    const b = src.grid.bounds();
    const w = b ? b.max[0] - b.min[0] + 2 : 1;
    const base = this.objects[i];
    const off: Vec3 = [(base.offset?.[0] ?? 0) + w, base.offset?.[1] ?? 0, base.offset?.[2] ?? 0];
    const o: SceneObject = { ...newObject(this.uniqueName(src.name || 'obj'), new VoxelGrid(), true), instanceOf: src.id, offset: off, layer: src.layer, group: src.group, rot: src.rot };
    const list = this.objects.slice();
    list.splice(i + 1, 0, o);
    this.objectsCmd('Instance object', list, o);
    this.syncInstances();
  }
  /** Turn a linked copy into a normal object. */
  unlinkObject(i = this.active) {
    const o = this.objects[i];
    if (o?.instanceOf === undefined) return;
    const src = o.instanceOf, off = o.offset;
    this.history.exec(new FnCommand('Unlink instance',
      () => { this.syncInstances(); delete o.instanceOf; delete o.offset; this.emit('objects'); },
      () => { o.instanceOf = src; o.offset = off; o.srcGrid = undefined; this.syncInstances(); this.emit('objects'); this.emit('voxels'); }));
  }

  // ---- moving whole objects ----
  /** Shift objects by `d` (instances just change their offset). One undo step. */
  /** perFrame: in an animation, move only this frame and the ones after it */
  moveObjects(ids: number[], d: Vec3, label = 'Move object', perFrame = false) {
    if (!d[0] && !d[1] && !d[2]) return;
    const from = perFrame && this.frameCount > 1 ? this.frame : 0;
    const objs = this.objects.filter((o) => ids.includes(o.id));
    const shiftGrid = (g: VoxelGrid, s: number) => {
      const cells: [number, number, number, number][] = [];
      g.forEach((x, y, z, v) => cells.push([x, y, z, v]));
      for (const [x, y, z] of cells) g.set(x, y, z, 0);
      for (const [x, y, z, v] of cells) g.set(x + d[0] * s, y + d[1] * s, z + d[2] * s, v);
    };
    const apply = (s: number) => {
      this.end();
      const moved = new Set(objs.filter((o) => o.instanceOf === undefined).map((o) => o.id));
      for (const o of objs) {
        if (o.instanceOf !== undefined) {
          const off = o.offset ?? [0, 0, 0];
          o.offset = [off[0] + d[0] * s, off[1] + d[1] * s, off[2] + d[2] * s];
          o.srcGrid = undefined;
        } else for (const g of (o.frames ?? [o.grid]).slice(from)) shiftGrid(g, s);
      }
      // copies of a moved original stay where they are
      for (const o of this.objects) if (o.instanceOf !== undefined && moved.has(o.instanceOf) && !ids.includes(o.id)) {
        const off = o.offset ?? [0, 0, 0];
        o.offset = [off[0] - d[0] * s, off[1] - d[1] * s, off[2] - d[2] * s];
        o.srcGrid = undefined;
      }
      this.syncInstances();
      this.selection.clear();
      this.emit('voxels'); this.emit('selection'); this.emit('bounds'); this.emit('objects');
    };
    this.history.exec(new FnCommand(label, () => apply(1), () => apply(-1)));
  }

  /** Turn objects 90° about their own centre (axis 0 x, 1 y, 2 z; dir ±1), all frames. */
  rotateObjects(ids: number[], axis: number, dir: 1 | -1) {
    const objs = this.objects.filter((o) => ids.includes(o.id) && o.instanceOf === undefined);
    if (!objs.length) return;
    const u = (axis + 1) % 3, v = (axis + 2) % 3;
    const turn = (g: VoxelGrid, sgn: number) => {
      const b = g.bounds();
      if (!b) return;
      const c = [0, 1, 2].map((a) => (b.min[a] + b.max[a]) / 2);
      const cells: [number, number, number, number][] = [];
      g.forEach((x, y, z, val) => cells.push([x, y, z, val]));
      for (const [x, y, z] of cells) g.set(x, y, z, 0);
      // centre may sit on a half cell; keep the floor where it was
      const out: [number[], number][] = cells.map(([x, y, z, val]) => {
        const p = [x - c[0], y - c[1], z - c[2]];
        const q = [...p];
        if (sgn > 0) { q[u] = -p[v]; q[v] = p[u]; } else { q[u] = p[v]; q[v] = -p[u]; }
        return [q.map((k, a) => Math.floor(k + c[a])), val];
      });
      let minY = Infinity;
      for (const [q] of out) minY = Math.min(minY, q[1]);
      const dy = b.min[1] - minY;
      for (const [q, val] of out) g.set(q[0], q[1] + dy, q[2], val);
    };
    const apply = (sgn: number) => {
      this.end();
      for (const o of objs) for (const g of o.frames ?? [o.grid]) turn(g, sgn);
      this.syncInstances();
      this.selection.clear();
      this.emit('voxels'); this.emit('selection'); this.emit('bounds'); this.emit('objects');
    };
    // turning back exactly undoes it only for even sizes, so keep copies
    const before = objs.map((o) => (o.frames ?? [o.grid]).map((g) => g.clone()));
    let after: VoxelGrid[][] | null = null;
    const restore = (src: VoxelGrid[][]) => {
      this.end();
      objs.forEach((o, i) => (o.frames ?? [o.grid]).forEach((g, k) => {
        const cells: [number, number, number][] = [];
        g.forEach((x, y, z) => cells.push([x, y, z]));
        for (const [x, y, z] of cells) g.set(x, y, z, 0);
        src[i][k].forEach((x, y, z, val) => g.set(x, y, z, val));
      }));
      this.syncInstances();
      this.emit('voxels'); this.emit('bounds'); this.emit('objects');
    };
    this.history.exec(new FnCommand(`Rotate ${'XYZ'[axis]}`, () => {
      if (after) restore(after);
      else { apply(dir); after = objs.map((o) => (o.frames ?? [o.grid]).map((g) => g.clone())); }
    }, () => restore(before)));
  }

  // ---- animation ----
  get frameCount() { return Math.max(1, ...this.objects.map((o) => o.frames?.length ?? 1)); }
  /** Show frame `f` (not undoable: it's a view change). */
  setFrame(f: number) {
    f = Math.max(0, Math.min(this.frameCount - 1, f));
    const act = this.activeObject;
    this.end();
    this.frame = f;
    for (const o of this.objects) if (o.frames) o.grid = o.frames[Math.min(f, o.frames.length - 1)];
    this.grid = act.grid; this.bounds.grid = act.grid;
    this.selection.clear();
    this.syncInstances();
    this.emit('voxels'); this.emit('selection'); this.emit('bounds'); this.emit('objects');
  }
  private framesCmd(label: string, after: Map<SceneObject, VoxelGrid[] | undefined>, frameAfter: number) {
    const before = new Map<SceneObject, VoxelGrid[] | undefined>();
    for (const o of after.keys()) before.set(o, o.frames);
    const frameBefore = this.frame;
    const apply = (m: Map<SceneObject, VoxelGrid[] | undefined>, f: number) => {
      for (const [o, fr] of m) { if (fr && fr.length > 1) o.frames = fr; else { if (fr?.[0]) o.grid = fr[0]; delete o.frames; } }
      this.frame = -1;
      this.setFrame(f);
    };
    this.history.exec(new FnCommand(label, () => apply(after, frameAfter), () => apply(before, frameBefore)));
  }
  /** Copy the current frame into a new one right after it (every object). */
  addFrame() {
    const f = this.frame, m = new Map<SceneObject, VoxelGrid[] | undefined>();
    for (const o of this.objects) {
      if (o.instanceOf !== undefined) continue;
      const fr = (o.frames ?? [o.grid]).slice();
      while (fr.length < this.frameCount) fr.push(fr[fr.length - 1].clone());
      fr.splice(f + 1, 0, fr[f].clone());
      m.set(o, fr);
    }
    this.framesCmd('Add frame', m, f + 1);
  }
  deleteFrame() {
    if (this.frameCount < 2) return;
    const f = this.frame, m = new Map<SceneObject, VoxelGrid[] | undefined>();
    for (const o of this.objects) {
      if (!o.frames) continue;
      const fr = o.frames.slice();
      if (f < fr.length) fr.splice(f, 1);
      m.set(o, fr);
    }
    this.framesCmd('Delete frame', m, Math.max(0, f - 1));
  }
  moveFrame(from: number, to: number) {
    const n = this.frameCount;
    if (from === to || to < 0 || to >= n) return;
    const m = new Map<SceneObject, VoxelGrid[] | undefined>();
    for (const o of this.objects) {
      if (!o.frames) continue;
      const fr = o.frames.slice();
      while (fr.length < n) fr.push(fr[fr.length - 1].clone());
      const [g] = fr.splice(from, 1);
      fr.splice(to, 0, g);
      m.set(o, fr);
    }
    this.framesCmd('Move frame', m, to);
  }
  get totalCount() { return this.objects.reduce((n, o) => n + o.grid.count, 0); }
  markAllDirty() { for (const o of this.objects) for (const g of o.frames ?? [o.grid]) g.markAllDirty(); }

  private objectsCmd(label: string, after: SceneObject[], activeAfter: SceneObject) {
    const before = this.objects.slice(), activeBefore = this.activeObject;
    const apply = (list: SceneObject[], act: SceneObject) => {
      this.end();
      this.objects = list.slice();
      if (!this.objects.includes(act)) act = this.objects[0];
      this.grid = act.grid; this.bounds.grid = act.grid;
      this.selection.clear();
      this.markAllDirty();
      this.emit('objects'); this.emit('selection'); this.emit('voxels'); this.emit('bounds');
    };
    this.history.exec(new FnCommand(label, () => apply(after, activeAfter), () => apply(before, activeBefore)));
  }
  addObject(name?: string, grid?: VoxelGrid) {
    const o: SceneObject = { ...newObject(name ?? this.uniqueName('obj'), grid), layer: this.currentLayer, group: this.activeObject?.group };
    const list = this.objects.slice();
    list.splice(this.active + 1, 0, o);
    this.objectsCmd('Add object', list, o);
    return o;
  }
  duplicateObject(i = this.active) {
    const src = this.objects[i];
    if (!src) return;
    this.syncInstances();
    const o: SceneObject = { ...newObject(this.uniqueName(src.name || 'obj'), src.grid.clone(), src.visible), layer: src.layer, rot: src.rot, group: src.group };
    if (src.frames) { o.frames = src.frames.map((g) => (g === src.grid ? o.grid : g.clone())); }
    const list = this.objects.slice();
    list.splice(i + 1, 0, o);
    this.objectsCmd('Duplicate object', list, o);
  }
  /** Copies of objects for the object clipboard. */
  copyObjects(ids: number[]): SceneObject[] {
    this.syncInstances();
    return this.objects.filter((o) => ids.includes(o.id)).map((o) => ({
      ...o, grid: o.grid.clone(), frames: o.frames?.map((g) => g.clone()), srcGrid: undefined, srcRev: undefined,
    }));
  }
  /** Add clipboard objects; asInstances links them to the originals (when those still exist). */
  pasteObjects(items: SceneObject[], asInstances = false) {
    if (!items.length) return [];
    const list = this.objects.slice();
    const made: SceneObject[] = [];
    for (const it of items) {
      const src = asInstances ? this.objects.find((o) => o.id === it.id && o.instanceOf === undefined) : undefined;
      const o: SceneObject = {
        ...newObject(this.uniqueName(it.name || 'obj'), it.grid.clone(), true),
        layer: it.layer, rot: it.rot, group: it.group,
        frames: it.frames ? it.frames.map((g) => g.clone()) : undefined,
      };
      if (o.frames) o.grid = o.frames[Math.min(this.frame, o.frames.length - 1)];
      if (src) { o.instanceOf = src.id; o.offset = [0, 0, 0]; o.frames = undefined; }
      list.push(o);
      made.push(o);
    }
    this.objectsCmd(made.length > 1 ? 'Paste objects' : 'Paste object', list, made[made.length - 1]);
    if (asInstances) this.syncInstances();
    return made;
  }
  /** Place a linked copy of an object, shifted by d. */
  stampInstance(srcId: number, d: Vec3) {
    let src = this.objects.find((o) => o.id === srcId);
    if (!src) return null;
    let off: Vec3 = [...d];
    if (src.instanceOf !== undefined) {
      const so = src.offset ?? [0, 0, 0];
      off = [d[0] + so[0], d[1] + so[1], d[2] + so[2]];
      src = this.objects.find((o) => o.id === src!.instanceOf) ?? src;
    }
    const o: SceneObject = { ...newObject(this.uniqueName(src.name || 'obj'), new VoxelGrid(), true), layer: src.layer, rot: src.rot, group: src.group, instanceOf: src.id, offset: off };
    const list = this.objects.slice();
    list.push(o);
    this.objectsCmd('Stamp object', list, this.activeObject);
    this.syncInstances();
    return o;
  }
  /** Delete several objects in one step. */
  deleteObjects(ids: number[]) {
    const list = this.objects.filter((o) => !ids.includes(o.id));
    if (!list.length) { this.deleteObject(); return; }
    this.syncInstances();
    this.objectsCmd(ids.length > 1 ? 'Delete objects' : 'Delete object', list, list[0]);
  }
  deleteObject(i = this.active) {
    if (this.objects.length <= 1) { this.history.exec(new VoxelEditClear(this.grid)); this.emit('voxels'); return; }
    this.syncInstances();
    const list = this.objects.filter((_, k) => k !== i);
    this.objectsCmd('Delete object', list, list[Math.min(i, list.length - 1)]);
  }
  /** Merge every visible object into one. */
  mergeObjects() {
    if (this.objects.length <= 1) return;
    const o = newObject(this.objects[0].name || 'merged', this.merged(true));
    this.objectsCmd('Merge objects', [o], o);
  }
  renameObject(i: number, name: string) {
    const o = this.objects[i];
    if (!o || o.name === name) return;
    const before = o.name;
    this.history.exec(new FnCommand('Rename object', () => { o.name = name; this.emit('objects'); }, () => { o.name = before; this.emit('objects'); }));
  }
  setVisible(i: number, v: boolean) {
    const o = this.objects[i];
    if (!o || o.visible === v) return;
    o.visible = v;
    o.grid.markAllDirty();
    this.extraDirty = true;
    this.emit('objects'); this.emit('voxels'); this.emit('history');
  }
  moveObject(from: number, to: number) {
    if (from === to || !this.objects[from] || to < 0 || to >= this.objects.length) return;
    const list = this.objects.slice();
    const [o] = list.splice(from, 1);
    list.splice(to, 0, o);
    this.objectsCmd('Reorder objects', list, this.activeObject);
  }
  uniqueName(base: string) {
    const stem = base.replace(/\s*\d+$/, '') || 'obj';
    const names = new Set(this.objects.map((o) => o.name));
    for (let n = 1; ; n++) if (!names.has(`${stem} ${n}`)) return `${stem} ${n}`;
  }

  // ---- bounds ----
  setBounds(apply: () => void, label: string) {
    const before = this.bounds.state();
    apply();
    const after = this.bounds.state();
    if (JSON.stringify(before) === JSON.stringify(after)) return;
    this.history.push(
      new FnCommand(label, () => this.bounds.setState(after), () => this.bounds.setState(before)),
    );
    this.emit('bounds');
  }

  // ---- selection ----
  setSelection(keys: Iterable<string>) {
    this.selection = new Set(keys);
    this.emit('selection');
  }

  selectedCoords(): Vec3[] {
    const out: Vec3[] = [];
    for (const k of this.selection) {
      const p = k.split(',');
      const x = +p[0], y = +p[1], z = +p[2];
      if (this.grid.get(x, y, z)) out.push([x, y, z]);
    }
    return out;
  }

  /** Replace everything (used by open/new). */
  load(grid: VoxelGrid, palette: Palette, bounds?: BoundsState, materials?: Material[], render?: Partial<RenderSettings>, notes?: string[], objects?: LoadObject[], layers?: Layer[], cameras?: (CamState | null)[]) {
    this.layers = layers && layers.length ? layers.map((l) => ({ id: l.id, attrs: { ...l.attrs } })) : defaultLayers();
    this.currentLayer = this.layers[0].id;
    this.cameras = cameras ? cameras.slice() : [];
    this.frame = 0;
    this.paletteNotes = notes ? notes.slice() : [];
    this.materials = materials ? materials.map((m) => ({ ...m })) : defaultMaterials();
    this.render = { ...DEFAULT_RENDER, ...(render ?? {}) };
    this.extraDirty = false;
    if (objects && (objects.length > 1 || objects[0].frames)) {
      // an object hidden only because its layer is hidden keeps its own eye on
      this.objects = objects.map((o) => ({ ...newObject(o.name, o.grid, o.visible || !!o.layerHidden), layer: o.layer, rot: o.rot, group: o.group, frames: o.frames && o.frames.length > 1 ? o.frames : undefined, offset: o.offset }));
      objects.forEach((o, i) => { if (o.instanceOf !== undefined && this.objects[o.instanceOf]) this.objects[i].instanceOf = this.objects[o.instanceOf].id; });
      for (const o of this.objects) if (o.instanceOf !== undefined) { o.srcGrid = this.objects.find((x) => x.id === o.instanceOf)!.grid; o.srcRev = o.srcGrid.rev; }
    } else {
      const g = new VoxelGrid();
      (objects?.[0]?.grid ?? grid).forEach((x, y, z, v) => g.set(x, y, z, v));
      this.objects = [{ ...newObject(objects?.[0]?.name ?? '', g), layer: objects?.[0]?.layer, rot: objects?.[0]?.rot }];
    }
    // start on the first part you can see
    this.grid = (this.objects.find((o) => this.isShown(o)) ?? this.objects[0]).grid;
    this.bounds.grid = this.grid;
    this.palette = palette;
    if (bounds) this.bounds.setState(bounds);
    else this.bounds.mode = 'auto';
    this.selection.clear();
    this.history.clear();
    this.markAllDirty();
    this.emitAll();
    this.emit('materials');
    this.emit('render');
    this.emit('objects');
    this.emit('file');
  }
}

export interface LoadObject {
  name: string; grid: VoxelGrid; visible: boolean; layer?: number; layerHidden?: boolean; rot?: number[][];
  group?: string; frames?: VoxelGrid[]; instanceOf?: number; offset?: Vec3;
}

/** Objects in the form the file writers take (instance links as list indices). */
export function sceneForSave(doc: VoxDocument): LoadObject[] {
  doc.syncInstances();
  const idx = new Map(doc.objects.map((o, i) => [o.id, i]));
  return doc.objects.map((o) => ({
    name: o.name, grid: o.frames ? o.frames[0] : o.grid, visible: o.visible, layer: o.layer, rot: o.rot, group: o.group,
    frames: o.frames, instanceOf: o.instanceOf !== undefined ? idx.get(o.instanceOf) : undefined, offset: o.offset,
  }));
}

/** Undoable "clear all voxels" for the last remaining object. */
class VoxelEditClear extends VoxelEdit {
  constructor(grid: VoxelGrid) {
    super('Clear object', grid);
    const all: [number, number, number, number][] = [];
    grid.forEach((x, y, z, v) => all.push([x, y, z, v]));
    for (const [x, y, z, v] of all) this.record(x, y, z, v, 0);
  }
}

