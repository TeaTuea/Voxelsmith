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
  layers: { id: number; attrs: Record<string, string> }[] = [];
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
    this.edit = new VoxelEdit(label, this.grid);
  }

  get editing() {
    return this.edit !== null;
  }

  /** Set a voxel inside the current edit. Returns false if outside a manual size box. */
  set(x: number, y: number, z: number, v: number, ignoreBounds = false): boolean {
    if (!ignoreBounds && v !== 0 && !this.bounds.allows(x, y, z)) return false;
    const auto = !this.edit;
    if (auto) this.begin('Edit');
    const before = this.grid.set(x, y, z, v);
    if (before !== v) this.edit!.record(x, y, z, before, v);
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

  /** every object's voxels in one grid (visible ones only unless `all`) */
  merged(all = false): VoxelGrid {
    if (this.objects.length === 1) return this.objects[0].grid;
    const g = new VoxelGrid();
    for (const o of this.objects) if (all || o.visible) o.grid.forEach((x, y, z, v) => g.set(x, y, z, v));
    return g;
  }
  get totalCount() { return this.objects.reduce((n, o) => n + o.grid.count, 0); }
  markAllDirty() { for (const o of this.objects) o.grid.markAllDirty(); }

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
    const o = newObject(name ?? this.uniqueName('obj'), grid);
    const list = this.objects.slice();
    list.splice(this.active + 1, 0, o);
    this.objectsCmd('Add object', list, o);
    return o;
  }
  duplicateObject(i = this.active) {
    const src = this.objects[i];
    if (!src) return;
    const o: SceneObject = { ...newObject(this.uniqueName(src.name || 'obj'), src.grid.clone(), src.visible), layer: src.layer, rot: src.rot };
    const list = this.objects.slice();
    list.splice(i + 1, 0, o);
    this.objectsCmd('Duplicate object', list, o);
  }
  deleteObject(i = this.active) {
    if (this.objects.length <= 1) { this.history.exec(new VoxelEditClear(this.grid)); this.emit('voxels'); return; }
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
  load(grid: VoxelGrid, palette: Palette, bounds?: BoundsState, materials?: Material[], render?: Partial<RenderSettings>, notes?: string[], objects?: { name: string; grid: VoxelGrid; visible: boolean; layer?: number; layerHidden?: boolean; rot?: number[][] }[], layers?: { id: number; attrs: Record<string, string> }[]) {
    this.layers = layers ?? [];
    this.paletteNotes = notes ? notes.slice() : [];
    this.materials = materials ? materials.map((m) => ({ ...m })) : defaultMaterials();
    this.render = { ...DEFAULT_RENDER, ...(render ?? {}) };
    this.extraDirty = false;
    if (objects && objects.length > 1) {
      this.objects = objects.map((o) => ({ ...newObject(o.name, o.grid, o.visible), layer: o.layer, layerHidden: o.layerHidden, rot: o.rot }));
    } else {
      const g = new VoxelGrid();
      (objects?.[0]?.grid ?? grid).forEach((x, y, z, v) => g.set(x, y, z, v));
      this.objects = [newObject(objects?.[0]?.name ?? '', g)];
    }
    // start on the first part you can see
    this.grid = (this.objects.find((o) => o.visible) ?? this.objects[0]).grid;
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

/** Undoable "clear all voxels" for the last remaining object. */
class VoxelEditClear extends VoxelEdit {
  constructor(grid: VoxelGrid) {
    super('Clear object', grid);
    const all: [number, number, number, number][] = [];
    grid.forEach((x, y, z, v) => all.push([x, y, z, v]));
    for (const [x, y, z, v] of all) this.record(x, y, z, v, 0);
  }
}

