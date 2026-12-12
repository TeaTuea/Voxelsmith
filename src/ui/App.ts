import type { Api } from '../../electron/preload';
import { VoxDocument } from '../core/Document';
import { PALETTE_PRESETS } from '../core/PalettePresets';
import { defaultPalette, luminance, Palette, rgbToHsv, toHex } from '../core/Palette';
import { VoxelGrid, type Vec3 } from '../core/VoxelGrid';
import { DEFAULT_MATERIAL, defaultMaterials, sameMaterial, type Material, type MatType, type RenderSettings } from '../core/Materials';
import { DEFAULT_EXPORT, exportGLB, exportOBJ, exportPLY, type MeshExportOptions } from '../io/mesh-export';
import { isProject, readProject, writeProject } from '../io/native';
import { detectFormat, exportPalette, importPalette, PALETTE_FORMATS, type PaletteFormat } from '../io/palette-io';
import { readVox, writeVox, writeVoxScene, type VoxObject, type VoxLayer } from '../io/vox';
import type { MousePreset } from '../render/OrbitCamera';
import { Viewport } from '../render/Viewport';
import { PathTracer } from '../render/PathTracer';
import { Editor, type Action, type Brush } from '../tools/Editor';
import { ColorPicker } from './ColorPicker';
import { ask, promptText, closeMenus, h, icon, modal, showMenu, toast, type MenuEntry } from './dom';
import { ICONS } from './icons';
import { Dock } from './Dock';
import { NavGizmo } from './NavGizmo';
import { Keymap, KEY_ACTIONS, comboOf, prettyCombo, type KeyOverrides } from './Keymap';

declare global {
  interface Window { api: Api }
}

interface Settings {
  mousePreset: MousePreset;
  autosaveSec: number;
  showGrid: boolean;
  xraySelect: boolean;
  invertY: boolean;
  uiScale: number;
  keys: KeyOverrides;
  seeThroughGlass: boolean;
}
const DEFAULT_SETTINGS: Settings = { mousePreset: 'default', autosaveSec: 60, showGrid: true, xraySelect: true, invertY: false, keys: {}, seeThroughGlass: false, uiScale: window.screen.width >= 2300 ? 1.3 : window.screen.width >= 1800 ? 1.15 : 1 };

const MODEL_FILTERS = [
  { name: 'Voxel models', extensions: ['vox', 'vsmith'] },
  { name: 'Voxelsmith project', extensions: ['vsmith'] },
  { name: 'VOX model', extensions: ['vox'] },
];

const isMac = navigator.platform.toLowerCase().includes('mac');
const MOD = isMac ? '⌘' : 'Ctrl';

export class App {
  doc = new VoxDocument();
  vp: Viewport;
  ed: Editor;
  api = window.api;
  settings: Settings;
  keymap!: Keymap;
  picker = new ColorPicker();
  recent: string[] = [];
  private refreshQueued = new Set<string>();
  private editSerial = 0;
  private autosavedSerial = 0;
  private lastAutosave = Date.now();

  // DOM refs
  private el = {} as Record<string, HTMLElement>;
  dock = new Dock({
    cols: { pal: ['palette', 'colour'], tools: ['tools', 'material'], edit: ['edit', 'light', 'output'], right: ['projects', 'objects', 'history'] },
    collapsed: [],
    widths: { pal: 196, tools: 128, edit: 150, right: 210 },
  });
  projectsDir = localStorage.getItem('projectsDir') || '';

  constructor(root: HTMLElement) {
    this.settings = { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem('settings') || '{}') };
    this.keymap = new Keymap(this.settings.keys);
    if (!localStorage.getItem('selMigrated')) { this.settings.xraySelect = true; localStorage.setItem('selMigrated', '1'); }
    this.buildLayout(root);
    this.vp = new Viewport(this.el.canvas as HTMLCanvasElement, this.doc);
    this.ed = new Editor(this.doc, this.vp);
    const nav = new NavGizmo(this.vp.cam);
    this.el.canvas.parentElement!.append(nav.el);
    this.vp.onCameraChange = () => { nav.draw(); this.pt?.reset(); };
    this.ed.onChange = () => this.queue('editor');
    this.ed.onHint = (s) => (this.el.hint.textContent = s);
    this.ed.onToast = toast;
    this.applySettings();

    this.doc.on((k) => {
      if (k === 'history') this.editSerial++;
      if (k === 'voxels') this.ptVoxDirty = true;
      if (k === 'palette' || k === 'materials') this.ptPalDirty = true;
      this.queue(k);
    });

    this.buildPanels();
    this.bindKeys();
    this.bindPicker();
    this.vp.frameBox(null);
    this.ed.updateHint();
    this.refreshAll();

    this.api.onCloseRequested(() => this.requestClose());
    this.api.onBlur(() => this.autosave(true));
    this.api.onOpenPath((p) => this.openPath(p));
    this.api.onFocus(() => this.refreshProjects());
    this.refreshProjects();
    setInterval(() => this.autosave(false), 5000);
    this.startup();
  }

  // ================================================================ layout
  private buildLayout(root: HTMLElement) {
    const menus: [string, () => MenuEntry[]][] = [
      ['File', () => this.fileMenu()],
      ['Edit', () => this.editMenu()],
      ['Select', () => this.selectMenu()],
      ['View', () => this.viewMenu()],
      ['Help', () => this.helpMenu()],
    ];
    const tb = (svg: string, title: string, fn: () => void) => h('button', { class: 'icon-btn', title, onclick: fn }, icon(svg));
    const menuBtn: HTMLButtonElement = h('button', {
      class: 'icon-btn', title: 'Menu',
      onmousedown: (e: MouseEvent) => {
        e.preventDefault();
        if (menuBtn.classList.contains('open')) { closeMenus(); return; }
        const r = menuBtn.getBoundingClientRect();
        showMenu([...menus.map(([label, items]): MenuEntry => ({ label, submenu: items })), 'sep', { label: 'Settings…', shortcut: this.keymap.label('settings'), action: () => this.settingsDialog() }], r.right - 200, r.bottom + 2, menuBtn);
      },
    }, icon(ICONS.menu));
    this.el.title = h('div', { class: 'doc-title' });
    this.el.undoBtn = tb(ICONS.undo, `Undo (${MOD}+Z)`, () => this.undo());
    this.el.redoBtn = tb(ICONS.redo, `Redo (${MOD}+Shift+Z)`, () => this.redo());
    this.el.tabModel = h('button', { class: 'tab on', onclick: () => this.setMode('model') }, 'Model');
    this.el.tabRender = h('button', { class: 'tab', onclick: () => this.setMode('render') }, 'Render');
    const header = h('header', { class: 'topbar' },
      h('div', { class: 'tabs' }, this.el.tabModel, this.el.tabRender),
      h('div', { class: 'top-mid' }, this.el.title),
      h('div', { class: 'top-right' },
        this.el.undoBtn, this.el.redoBtn, h('span', { class: 'top-gap' }),
        tb(ICONS.open, `Open (${MOD}+O)`, () => this.open()),
        tb(ICONS.save, `Save (${MOD}+S)`, () => this.save()),
        tb(ICONS.export, `Export (${MOD}+E)`, () => this.exportDialog()),
        tb(ICONS.file, `New (${MOD}+N)`, () => this.newDoc()),
        tb(ICONS.dup, `Save as (${MOD}+Shift+S)`, () => this.saveAs()),
        h('span', { class: 'top-gap' }),
        menuBtn,
      ));

    this.el.canvas = h('canvas', { class: 'view-canvas', tabindex: 0 });
    this.el.floatBar = h('div', { class: 'float-bar' });
    this.el.views = this.buildViewButtons();
    const main = h('main', { class: 'viewport' },
      this.buildSizeBar(),
      h('div', { class: 'view-area' }, this.el.canvas, this.el.floatBar),
      this.el.views,
    );

    this.el.hint = h('span', { class: 'st-hint' });
    this.el.hoverInfo = h('span', { class: 'st-hover' });
    this.el.count = h('span', { class: 'st-count' });
    const status = h('footer', { class: 'statusbar' }, this.el.hint, this.el.hoverInfo, this.el.count);
    root.append(header, h('div', { class: 'workspace' }, this.dock.cols.pal, this.dock.splitter('pal', 1), this.dock.cols.tools, this.dock.splitter('tools', 1), main, this.dock.splitter('edit', -1), this.dock.cols.edit, this.dock.splitter('right', -1), this.dock.cols.right), status);
  }

  private buildViewButtons() {
    const views: [string, Parameters<Viewport['cam']['view']>[0], string][] = [
      ['Front', 'front', 'Numpad 1'], ['Back', 'back', `${MOD}+Numpad 1`], ['Left', 'left', `${MOD}+Numpad 3`],
      ['Right', 'right', 'Numpad 3'], ['Top', 'top', 'Numpad 7'],
    ];
    this.el.perspBtn = h('button', { title: 'Perspective (Numpad 5)', onclick: () => this.setOrtho(false) }, 'Pers');
    this.el.orthoBtn = h('button', { title: 'Orthographic (Numpad 5)', onclick: () => this.setOrtho(true) }, 'Orth');
    this.el.gridBtn = h('button', { title: 'Grid (G)', onclick: () => this.toggleGrid() }, 'Grid');
    return h('div', { class: 'vbar bottom' },
      h('button', { title: 'Frame model (F)', onclick: () => this.frame() }, icon(ICONS.center)),
      h('span', { class: 'gap' }),
      ...views.map(([l, v, k]) => h('button', { title: `${l} (${k})`, onclick: () => this.vp.cam.view(v) }, l)),
      h('button', { title: 'Isometric (Numpad 0)', onclick: () => this.vp.cam.view('iso') }, 'Iso'),
      h('span', { class: 'gap' }),
      this.el.perspBtn, this.el.orthoBtn,
      h('span', { class: 'gap' }),
      this.el.gridBtn,
    );
  }

  /** Size readout above the view. Typing a size switches to a fixed size. */
  private buildSizeBar() {
    this.el.lockBtn = h('button', { class: 'lock', onclick: () => this.setBoundsMode(this.doc.bounds.mode === 'auto' ? 'manual' : 'auto') });
    const dimInputs = [0, 1, 2].map((i) => {
      const t = ['Width (X)', 'Height (Y)', 'Depth (Z)'][i];
      const inp = h('input', { type: 'number', min: 1, class: 'dim', 'aria-label': t, title: t });
      inp.addEventListener('change', () => {
        if (this.doc.bounds.mode === 'auto') this.setBoundsMode('manual');
        this.resizeFromInputs();
      });
      inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') inp.blur(); });
      return inp;
    });
    (this.el as unknown as { dimInputs: HTMLInputElement[] }).dimInputs = dimInputs;
    return h('div', { class: 'vbar top' },
      h('span', { class: 'gap' }),
      this.el.lockBtn, ...dimInputs,
      h('span', { class: 'gap' }),
    );
  }

  /** Square icon tiles with a small label; one is active at a time. */
  private tiles<T extends string>(items: [T, string, string, string][], get: () => T | null, set: (v: T) => void, cls = '') {
    const wrap = h('div', { class: 'tiles ' + cls });
    const btns = items.map(([v, label, ico, key]) => {
      const b = h('button', { 'data-v': v, title: `${label}  (${key})`, onclick: () => set(v) }, icon(ico), h('span', null, label));
      wrap.append(b);
      return b;
    });
    const sync = () => { const cur = get(); btns.forEach((b) => b.classList.toggle('on', b.dataset.v === cur)); };
    return { el: wrap, sync };
  }

  private syncers: (() => void)[] = [];

  private buildPanels() {
    const D = this.dock;
    // ---- palette
    this.el.palGrid = h('div', { class: 'pal-grid', role: 'listbox', 'aria-label': 'Palette' });
    for (let i = 1; i < 256; i++) {
      const sw = h('button', { class: 'sw', 'data-i': i, draggable: true, title: '' });
      sw.addEventListener('click', () => this.ed.setColor(i));
      sw.addEventListener('contextmenu', (e) => { e.preventDefault(); this.swatchMenu(i, e.clientX, e.clientY); });
      sw.addEventListener('dragstart', (e) => { e.stopPropagation(); e.dataTransfer!.setData('text/x-swatch', String(i)); });
      sw.addEventListener('dragover', (e) => { if (e.dataTransfer!.types.includes('text/x-swatch')) e.preventDefault(); });
      sw.addEventListener('drop', (e) => {
        const from = +(e.dataTransfer!.getData('text/x-swatch') || 0);
        if (!from) return;
        e.preventDefault();
        e.stopPropagation();
        if (from !== i) this.swapColors(from, i);
      });
      this.el.palGrid.append(sw);
    }
    // index 0 is "empty"; it sits last so rows are 1-8, 9-16…
    this.el.palGrid.append(h('div', { class: 'sw empty', title: 'Empty' }));
    this.el.activeIdx = h('div', { class: 'active-idx' });
    const ib = (ico: string, title: string, fn: (e: MouseEvent) => void) => h('button', { class: 'ibtn', title, onclick: fn }, icon(ico));
    D.add({
      id: 'palette', title: 'Palette', grow: true,
      body: h('div', { class: 'pal' }, this.el.palGrid, this.el.activeIdx,
        h('div', { class: 'pal-tools' },
          ib(ICONS.open, 'Import palette (PNG, GPL, HEX, ASE, JSON, TXT, .vox)', () => this.importPaletteDialog()),
          ib(ICONS.save, 'Save palette (shows up in Presets)', () => this.savePalettePreset()),
          ib(ICONS.swatches, 'Presets', (e) => this.presetMenu(e)),
          ib(ICONS.more, 'More', (e) => this.paletteMenu(e)),
        )),
    });

    // ---- colour
    D.add({ id: 'colour', title: 'Colour', body: this.picker.el });

    // ---- tools (narrow column)
    const brush = this.tiles<Brush>(
      [['voxel', 'Voxel', ICONS.voxel, this.keymap.label('brushVoxel')], ['box', 'Box', ICONS.box, this.keymap.label('brushBox')], ['line', 'Line', ICONS.line, this.keymap.label('brushLine')], ['face', 'Face', ICONS.face, this.keymap.label('brushFace')], ['fill', 'Fill', ICONS.fill, this.keymap.label('brushFill')], ['circle', 'Circle / cylinder', ICONS.circle, this.keymap.label('brushCircle')], ['sphere', 'Sphere', ICONS.sphere, this.keymap.label('brushSphere')]],
      () => (this.ed.tool === 'brush' ? this.ed.brush : null), (v) => this.ed.setBrush(v), 'icons',
    );
    const hollowBtn = h('button', { 'data-v': 'hollow', title: `Hollow circles, cylinders and spheres  (${this.keymap.label('hollow')})`, onclick: () => this.ed.toggleHollow() }, icon(ICONS.hollow), h('span', null, 'Hollow'));
    brush.el.append(hollowBtn);
    const modeBtns = (['add', 'erase', 'paint'] as Action[]).map((a) =>
      h('button', { 'data-v': a, title: `${{ add: 'Attach', erase: 'Erase', paint: 'Paint' }[a]}  (${this.keymap.label({ add: 'attach', erase: 'erase', paint: 'paint' }[a])})`, onclick: () => this.ed.setAction(a) },
        { add: 'Attach', erase: 'Erase', paint: 'Paint' }[a]));
    const other = this.tiles<'select' | 'pick'>(
      [['select', 'Select', ICONS.select, this.keymap.label('select')], ['pick', 'Pick colour', ICONS.pick, 'Alt+click']],
      () => (this.ed.tool === 'brush' ? null : this.ed.tool), (v) => this.ed.setTool(v), 'icons',
    );
    const ib2 = (ico: string, title: string, fn: () => void) => h('button', { title, onclick: fn }, icon(ico));
    other.el.append(
      ib2(ICONS.move, 'Move selection', () => this.ed.moveSelection()),
      ib2(ICONS.copy, `Copy (${MOD}+C)`, () => this.ed.copy()),
      ib2(ICONS.paste, `Paste (${MOD}+V)`, () => this.ed.paste()),
      ib2(ICONS.trash, 'Delete selection (Del)', () => this.ed.deleteSelection()),
    );
    const mirrorBtns = ['X', 'Y', 'Z'].map((a, i) =>
      h('button', { class: 'mirror-' + a.toLowerCase(), title: `Mirror across ${a}`, onclick: () => this.ed.toggleMirror(i) }, a),
    );
    D.add({
      id: 'tools', title: 'Brush', mode: 'model',
      body: h('div', { class: 'tools' },
        brush.el,
        h('div', { class: 'modes' }, ...modeBtns),
        other.el,
        h('div', { class: 'mirror-btns', title: 'Mirror' },
          h('button', { title: 'Put the mirror planes through the centre of the model', onclick: () => this.ed.centerMirror() }, icon(ICONS.mirror)),
          ...mirrorBtns),
      ),
    });
    this.syncers.push(brush.sync, other.sync, () => {
      const on = this.ed.tool === 'brush' ? this.ed.action : null;
      modeBtns.forEach((b) => b.classList.toggle('on', b.dataset.v === on));
      hollowBtn.classList.toggle('on', this.ed.hollow);
      hollowBtn.style.display = this.ed.tool === 'brush' && (this.ed.brush === 'circle' || this.ed.brush === 'sphere') ? '' : 'none';
      mirrorBtns.forEach((b, i) => b.classList.toggle('on', this.ed.mirror[i]));
    });

    // ---- projects
    this.el.projList = h('div', { class: 'proj-list' });
    this.el.projList.addEventListener('contextmenu', (e) => { if (e.target === this.el.projList) { e.preventDefault(); this.projMenu(e, null); } });
    D.add({
      id: 'projects', title: 'Projects', grow: true,
      actions: [
        h('button', { class: 'icon-btn', title: 'New model', onclick: () => this.projNewModel(this.projectsDir) }, icon(ICONS.file)),
        h('button', { class: 'icon-btn', title: 'New folder', onclick: () => this.projNewFolder(this.projectsDir) }, icon(ICONS.folder)),
      ],
      body: h('div', { class: 'proj' }, this.el.projList),
    });

    // ---- edit (collapsible sections)
    const eb = (label: string, title: string, fn: (e: MouseEvent) => void) => h('button', { title, onclick: fn }, label);
    const ebi = (svg: string, title: string, fn: () => void) => h('button', { title, onclick: fn }, icon(svg));
    const openSecs: Record<string, boolean> = JSON.parse(localStorage.getItem('editSecs') || '{"Tool":true,"Rotate 90°":true,"Flip":true}');
    const sec = (name: string, ...kids: HTMLElement[]) => {
      const body = h('div', { class: 'esec-b' }, ...kids);
      const t = h('button', { class: 'esec-h' }, name);
      const el = h('div', { class: 'esec' + (openSecs[name] ? ' open' : '') }, t, body);
      t.onclick = () => { el.classList.toggle('open'); openSecs[name] = el.classList.contains('open'); localStorage.setItem('editSecs', JSON.stringify(openSecs)); };
      return el;
    };
    const xyz = (title: string, fn: (axis: number, e: MouseEvent) => void) =>
      h('div', { class: 'g3' }, ...[0, 1, 2].map((a) => eb('XYZ'[a], title, (e) => fn(a, e))));
    D.add({
      id: 'edit', title: 'Edit', mode: 'model',
      body: h('div', { class: 'edit' },
        sec('Tool',
          h('div', { class: 'g2' },
            eb('Full', 'Fill the whole box with the colour', () => this.opFull()),
            eb('Fill', 'Paint every voxel (or the selection) with the colour', () => this.opPaintAll()),
            eb('Clear', 'Delete every voxel (or the selection)', () => this.opClear()),
            eb('Inv', 'Swap filled and empty inside the box', () => this.opInvert()),
            eb('2X', 'Double the size', () => this.opScale(2)),
            eb('1/2', 'Halve the size', () => this.opScale(0.5)),
          ),
          h('div', { class: 'g3 icons' },
            ebi(ICONS.select, `Select all (${MOD}+A)`, () => this.ed.selectAll()),
            ebi(ICONS.selInv, `Invert selection (${MOD}+I)`, () => this.ed.invertSelection()),
            ebi(ICONS.selNone, 'Deselect (Esc)', () => this.ed.selectNone()),
            ebi(ICONS.copy, `Copy (${MOD}+C)`, () => this.ed.copy()),
            ebi(ICONS.paste, `Paste (${MOD}+V)`, () => this.ed.paste()),
            ebi(ICONS.trash, 'Delete selection (Del)', () => this.ed.deleteSelection()),
          )),
        sec('Rotate 90°', xyz('Rotate (selection or model)', (a) => this.transform('rot', a))),
        sec('Flip', xyz('Flip (selection or model)', (a) => this.transform('flip', a))),
        sec('Loop', xyz('Shift by 1 with wrap-around (Shift: other way)', (a, e) => this.opLoop(a, e.shiftKey ? -1 : 1))),
        sec('Mirror', xyz('Make symmetric: copy each side onto the other', (a) => this.opMirror(a))),
        sec('Model', h('div', { class: 'g2' },
          eb('Fit', 'Fixed size that fits the voxels', () => this.fitToContent()),
          eb('Crop', 'Delete voxels outside the fixed size', () => this.cropToBounds()),
          eb('Center', 'Center the model on the grid', () => this.recenter()),
          eb('Move', 'Move selection (M)', () => this.ed.moveSelection()),
        )),
        this.el.selInfo = h('div', { class: 'sel-info' }),
      ),
    });

    // ---- objects (parts of the model, each edited on its own)
    this.el.objList = h('div', { class: 'obj-list', role: 'list' });
    D.add({
      id: 'objects', title: 'Objects', mode: 'model', body: this.el.objList,
      actions: [
        h('button', { class: 'icon-btn', title: 'New object', onclick: () => this.doc.addObject() }, icon(ICONS.add)),
        h('button', { class: 'icon-btn', title: 'Duplicate object', onclick: () => this.doc.duplicateObject() }, icon(ICONS.dup)),
        h('button', { class: 'icon-btn', title: 'Delete object', onclick: () => this.doc.deleteObject() }, icon(ICONS.trash)),
      ],
    });

    // ---- history
    this.el.history = h('div', { class: 'history', role: 'list' });
    D.add({ id: 'history', title: 'History', grow: true, body: this.el.history });
    this.buildRenderPanels();
    D.place();
    D.setMode('model');
  }

  // ================================================================ render mode
  mode: 'model' | 'render' = 'model';
  pt: PathTracer | null = null;
  private ptVoxDirty = true;
  private ptPalDirty = true;
  private renderSyncers: (() => void)[] = [];

  setMode(m: 'model' | 'render') {
    if (m === this.mode) return;
    if (m === 'render') {
      this.ed.cancelFloat();
      this.ed.cancelOp();
      if (!this.pt) {
        try {
          this.pt = new PathTracer(this.el.canvas.parentElement!);
          this.pt.onProgress = (n) => {
            this.el.samples.textContent = `${n} / ${this.doc.render.maxSamples}`;
          };
        } catch (err) {
          this.error('Render mode is not available', err);
          return;
        }
      }
      this.pt.settings = this.doc.render;
      this.pt.camera = this.vp.cam.camera;
      this.syncTracer();
      this.pt.active = true;
      this.pt.canvas.style.display = 'block';
      this.vp.paused = true;
      this.vp.setCursor(null);
    } else if (this.pt) {
      this.pt.active = false;
      this.pt.canvas.style.display = 'none';
      this.vp.paused = false;
      this.vp.requestRender();
    }
    this.mode = m;
    this.ed.enabled = m === 'model';
    this.el.tabModel.classList.toggle('on', m === 'model');
    this.el.tabRender.classList.toggle('on', m === 'render');
    document.body.classList.toggle('render-mode', m === 'render');
    this.dock.setMode(m);
    this.renderRenderPanels();
    window.dispatchEvent(new Event('resize'));
  }

  /** Push pending model/palette changes to the path tracer. */
  private syncTracer() {
    const pt = this.pt;
    if (!pt) return;
    if (this.ptVoxDirty) { pt.setVoxels(this.doc.merged()); this.ptVoxDirty = false; if (pt.error) toast(pt.error); }
    if (this.ptPalDirty) { pt.setPalette(this.doc.palette, this.doc.materials); this.ptPalDirty = false; }
    pt.camera = this.vp.cam.camera;
    pt.settings = this.doc.render;
    pt.reset();
  }

  private buildRenderPanels() {
    const D = this.dock;
    const R = () => this.doc.render;
    const set = (patch: Partial<RenderSettings>) => this.doc.setRender(patch);
    const slider = (label: string, min: number, max: number, step: number, get: () => number, put: (v: number) => void, fmt = (v: number) => String(v)) => {
      const val = h('span', { class: 'rv' });
      const inp = h('input', { type: 'range', min, max, step });
      inp.addEventListener('input', () => { put(+inp.value); val.textContent = fmt(+inp.value); });
      inp.addEventListener('change', () => this.doc.sealMaterialEdit());
      this.renderSyncers.push(() => { inp.value = String(get()); val.textContent = fmt(get()); });
      return h('label', { class: 'rrow' }, h('span', { class: 'rl' }, label), inp, val);
    };
    const color = (label: string, get: () => number, put: (v: number) => void) => {
      const inp = h('input', { type: 'color' });
      inp.addEventListener('input', () => put(parseInt(inp.value.slice(1), 16)));
      this.renderSyncers.push(() => { inp.value = toHex(get()); });
      return h('label', { class: 'rrow' }, h('span', { class: 'rl' }, label), inp);
    };

    // ---- material of the active colour
    const types: [MatType, string][] = [['diffuse', 'Diffuse'], ['metal', 'Metal'], ['glass', 'Glass'], ['emit', 'Emit']];
    const M = () => this.doc.materials[this.ed.color];
    const putM = (patch: Partial<Material>) => this.doc.setMaterial(this.ed.color, { ...M(), ...patch });
    const typeBtns = types.map(([t, l]) => h('button', { 'data-v': t, onclick: () => { putM({ type: t }); this.doc.sealMaterialEdit(); } }, l));
    const rough = slider('Rough', 0, 1, 0.01, () => M().rough, (v) => putM({ rough: v }), (v) => v.toFixed(2));
    const ior = slider('IOR', 1, 2.5, 0.01, () => M().ior, (v) => putM({ ior: v }), (v) => v.toFixed(2));
    const emit = slider('Power', 0, 20, 0.1, () => M().emit, (v) => putM({ emit: v }), (v) => v.toFixed(1));
    this.el.matIdx = h('div', { class: 'mat-idx' });
    D.add({
      id: 'material', title: 'Material', mode: 'render',
      body: h('div', { class: 'rpanel' }, this.el.matIdx, h('div', { class: 'g2' }, ...typeBtns), rough, ior, emit),
    });
    this.renderSyncers.push(() => {
      const m = M();
      typeBtns.forEach((b) => b.classList.toggle('on', b.dataset.v === m.type));
      rough.style.display = m.type === 'metal' || m.type === 'glass' ? '' : 'none';
      ior.style.display = m.type === 'glass' ? '' : 'none';
      emit.style.display = m.type === 'emit' ? '' : 'none';
      this.el.matIdx.innerHTML = '';
      this.el.matIdx.append(h('span', { class: 'dot', style: { background: toHex(this.doc.palette.get(this.ed.color)) } }), `#${this.ed.color}`);
    });

    // ---- light
    const ground = h('input', { type: 'checkbox', onchange: (e: Event) => set({ ground: (e.target as HTMLInputElement).checked }) });
    this.renderSyncers.push(() => { ground.checked = R().ground; });
    D.add({
      id: 'light', title: 'Light', mode: 'render',
      body: h('div', { class: 'rpanel' },
        h('div', { class: 'esec-t' }, 'Sun'),
        slider('Angle', 0, 360, 1, () => R().sunAzimuth, (v) => set({ sunAzimuth: v }), (v) => `${v}°`),
        slider('Height', 1, 90, 1, () => R().sunElevation, (v) => set({ sunElevation: v }), (v) => `${v}°`),
        slider('Power', 0, 10, 0.1, () => R().sunIntensity, (v) => set({ sunIntensity: v }), (v) => v.toFixed(1)),
        slider('Soft', 0, 20, 0.5, () => R().sunSoftness, (v) => set({ sunSoftness: v }), (v) => `${v}°`),
        color('Colour', () => R().sunColor, (v) => set({ sunColor: v })),
        h('div', { class: 'esec-t' }, 'Sky'),
        slider('Power', 0, 3, 0.05, () => R().skyIntensity, (v) => set({ skyIntensity: v }), (v) => v.toFixed(2)),
        color('Top', () => R().skyTop, (v) => set({ skyTop: v })),
        color('Bottom', () => R().skyBottom, (v) => set({ skyBottom: v })),
        h('div', { class: 'esec-t' }, 'Ground'),
        h('label', { class: 'rrow' }, h('span', { class: 'rl' }, 'Show'), ground),
        color('Colour', () => R().groundColor, (v) => set({ groundColor: v })),
      ),
    });

    // ---- output
    const bg = h('select', { onchange: (e: Event) => set({ background: (e.target as HTMLSelectElement).value as RenderSettings['background'] }) },
      h('option', { value: 'sky' }, 'Sky'), h('option', { value: 'color' }, 'Colour'), h('option', { value: 'transparent' }, 'Transparent'));
    const size = h('select', { onchange: (e: Event) => {
      const [w, hh] = (e.target as HTMLSelectElement).value.split('x').map(Number);
      set({ width: w, height: hh });
    } },
      h('option', { value: '0x0' }, 'View'), h('option', { value: '1280x720' }, '1280×720'), h('option', { value: '1920x1080' }, '1920×1080'),
      h('option', { value: '2560x1440' }, '2560×1440'), h('option', { value: '3840x2160' }, '3840×2160'),
      h('option', { value: '1024x1024' }, '1024²'), h('option', { value: '2048x2048' }, '2048²'));
    const scale = h('select', { onchange: (e: Event) => set({ previewScale: +(e.target as HTMLSelectElement).value }) },
      h('option', { value: '0.5' }, '50%'), h('option', { value: '0.75' }, '75%'), h('option', { value: '1' }, '100%'));
    this.renderSyncers.push(() => {
      bg.value = R().background;
      size.value = `${R().width}x${R().height}`;
      scale.value = String(R().previewScale);
    });
    this.el.samples = h('span', { class: 'rv' });
    D.add({
      id: 'output', title: 'Output', mode: 'render',
      body: h('div', { class: 'rpanel' },
        slider('Exposure', 0.1, 4, 0.05, () => R().exposure, (v) => set({ exposure: v }), (v) => v.toFixed(2)),
        slider('Bounces', 1, 12, 1, () => R().bounces, (v) => set({ bounces: v })),
        h('label', { class: 'rrow' }, h('span', { class: 'rl' }, 'Back'), bg),
        color('Colour', () => R().bgColor, (v) => set({ bgColor: v })),
        h('label', { class: 'rrow' }, h('span', { class: 'rl' }, 'Size'), size),
        h('label', { class: 'rrow' }, h('span', { class: 'rl' }, 'Preview'), scale),
        h('div', { class: 'rrow' }, h('span', { class: 'rl' }, 'Samples'), this.el.samples),
        h('button', { class: 'primary', onclick: () => this.saveRender() }, 'Save image'),
      ),
    });
  }

  private renderRenderPanels() {
    for (const f of this.renderSyncers) f();
  }

  private async saveRender() {
    if (!this.pt) return;
    const stem = this.docName().replace(/\.[^.]+$/, '');
    const p = await this.api.saveDialog(`${stem}-render.png`, [{ name: 'PNG image', extensions: ['png'] }], 'Save image');
    if (!p) return;
    const url = this.pt.png();
    await this.api.writeFile(p, Uint8Array.from(atob(url.split(',')[1]), (c) => c.charCodeAt(0)));
    toast('Saved');
  }

  // ================================================================ projects
  /** folder new files go into by default (last folder clicked in the tree) */
  projCwd = '';
  /** expanded folders in the tree */
  private projOpen = new Set<string>(JSON.parse(localStorage.getItem('projOpen') || '[]'));
  private projRefreshing = 0;

  private parentDir(p: string) {
    const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
    return i > 0 ? p.slice(0, i) : p;
  }
  private join(dir: string, name: string) {
    return `${dir}${dir.includes('\\') && !dir.includes('/') ? '\\' : '/'}${name}`;
  }

  private toggleFolder(dir: string) {
    if (this.projOpen.has(dir)) this.projOpen.delete(dir); else this.projOpen.add(dir);
    localStorage.setItem('projOpen', JSON.stringify([...this.projOpen]));
    this.projCwd = dir;
    this.refreshProjects();
  }

  /** Tree: root folder, expandable sub-folders, model names. */
  private async refreshProjects() {
    if (!this.projectsDir) this.projectsDir = await this.api.projectsDefaultDir();
    this.projectsDir = this.projectsDir.replace(/[\\/]+$/, '');
    if (!this.projCwd || !this.projCwd.startsWith(this.projectsDir)) this.projCwd = this.projectsDir;
    const serial = ++this.projRefreshing;
    const rows: HTMLElement[] = [];
    const rootName = this.projectsDir.split(/[\\/]/).pop() || this.projectsDir;
    const rootOpen = !this.projOpen.has('!' + this.projectsDir);
    const root = h('button', {
      class: 'tree-row root' + (rootOpen ? ' open' : ''), title: this.projectsDir,
      onclick: () => { const k = '!' + this.projectsDir; if (this.projOpen.has(k)) this.projOpen.delete(k); else this.projOpen.add(k); localStorage.setItem('projOpen', JSON.stringify([...this.projOpen])); this.refreshProjects(); },
      oncontextmenu: (e: MouseEvent) => { e.preventDefault(); this.projMenu(e, null, this.projectsDir); },
    }, h('span', { class: 'tw' }), rootName);
    this.dragTarget(root, this.projectsDir);
    rows.push(root);
    const walk = async (dir: string, depth: number) => {
      const list = await this.api.projectsList(dir);
      if (!list) return;
      for (const d of list.dirs) {
        const open = this.projOpen.has(d.path);
        const row = h('button', {
          class: 'tree-row folder' + (open ? ' open' : ''), title: d.name, style: { paddingLeft: `${6 + depth * 14}px` },
          onclick: () => this.toggleFolder(d.path),
          oncontextmenu: (e: MouseEvent) => { e.preventDefault(); this.projMenu(e, { path: d.path, name: d.name, dir: true }, d.path); },
        }, h('span', { class: 'tw' }), d.name);
        this.dragTarget(row, d.path);
        this.projItems.set(row, { path: d.path, name: d.name, dir: true });
        rows.push(row);
        if (open) await walk(d.path, depth + 1);
      }
      for (const f of list.files) {
        const cur = f.path === this.doc.filePath;
        const row = h('button', {
          class: 'tree-row file' + (cur ? ' cur' : ''), draggable: true, style: { paddingLeft: `${6 + depth * 14 + 12}px` },
          title: `${f.name}\n${new Date(f.mtime).toLocaleString()}`,
          onclick: () => { this.projCwd = dir; if (!cur) this.openPath(f.path); },
          oncontextmenu: (e: MouseEvent) => { e.preventDefault(); this.projMenu(e, { path: f.path, name: f.name, dir: false }, dir); },
          ondragstart: (e: DragEvent) => { e.dataTransfer!.setData('text/x-vsmith-path', f.path); },
        }, f.name.replace(/\.(vsmith|vox)$/i, ''));
        this.projItems.set(row, { path: f.path, name: f.name, dir: false });
        if (f.thumb) row.addEventListener('mouseenter', () => this.showThumb(row, f.thumb!), { once: false });
        rows.push(row);
      }
    };
    if (rootOpen) await walk(this.projectsDir, 1);
    if (serial !== this.projRefreshing) return; // a newer refresh started
    this.el.projList.replaceChildren(...rows);
  }

  private projItems = new WeakMap<HTMLElement, { path: string; name: string; dir: boolean }>();

  /** F2 renames, Delete trashes the focused or hovered project row. */
  private projKey(e: KeyboardEvent) {
    if (e.key !== 'F2' && e.key !== 'Delete') return false;
    const row = (document.activeElement?.closest('.tree-row') ?? this.el.projList.querySelector('.tree-row:hover')) as HTMLElement | null;
    const item = row && this.projItems.get(row);
    if (!item) return false;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === 'F2') this.projRename(item); else this.projDelete(item);
    return true;
  }

  private thumbTip: HTMLElement | null = null;
  private showThumb(row: HTMLElement, src: string) {
    this.thumbTip?.remove();
    const r = row.getBoundingClientRect();
    const tip = h('img', { class: 'thumb-tip', src, alt: '' });
    tip.style.top = `${r.top}px`;
    tip.style.left = `${r.left - 132}px`;
    document.body.append(tip);
    this.thumbTip = tip;
    row.addEventListener('mouseleave', () => { tip.remove(); if (this.thumbTip === tip) this.thumbTip = null; }, { once: true });
  }

  /** Dropping a project file on a folder moves it there. */
  private dragTarget(el: HTMLElement, dir: string) {
    el.ondragover = (e) => { if (e.dataTransfer?.types.includes('text/x-vsmith-path')) { e.preventDefault(); el.classList.add('drop'); } };
    el.ondragleave = () => el.classList.remove('drop');
    el.ondrop = async (e) => {
      el.classList.remove('drop');
      const from = e.dataTransfer?.getData('text/x-vsmith-path');
      if (!from) return;
      e.preventDefault();
      const name = from.split(/[\\/]/).pop()!;
      await this.projMove(from, this.join(dir, name));
    };
  }

  private async projMove(from: string, to: string) {
    if (from === to) return;
    try {
      await this.api.rename(from, to);
      if (this.doc.filePath === from) { this.doc.filePath = to; if (this.doc.savePath === from) this.doc.savePath = to; this.doc.emit('file'); }
    } catch (err) { this.error('Could not move', err); }
    this.refreshProjects();
  }

  private projMenu(e: MouseEvent, item: { path: string; name: string; dir: boolean } | null, dir = this.projectsDir) {
    const here: MenuEntry[] = [
      { label: 'New model', action: () => this.projNewModel(dir) },
      { label: 'New folder', action: () => this.projNewFolder(dir) },
      'sep',
      { label: 'Open in file manager', action: () => this.api.openFolder(dir) },
      { label: 'Choose folder…', action: () => this.chooseProjectsDir() },
      { label: 'Refresh', action: () => this.refreshProjects() },
    ];
    if (!item) { showMenu(here, e.clientX, e.clientY); return; }
    showMenu([
      ...(!item.dir ? [{ label: 'Open', action: () => this.openPath(item.path) }] : []),
      { label: 'Rename', action: () => this.projRename(item) },
      ...(!item.dir ? [{ label: 'Duplicate', action: () => this.projDuplicate(item.path, item.name) }] : []),
      { label: 'Delete', action: () => this.projDelete(item) },
      { label: 'Show in file manager', action: () => this.api.showInFolder(item.path) },
      'sep',
      ...here.slice(0, 2),
    ], e.clientX, e.clientY);
  }

  private async freeName(dir: string, stem: string, ext: string) {
    for (let i = 1; ; i++) {
      const name = i === 1 ? `${stem}${ext}` : `${stem} ${i}${ext}`;
      if (!(await this.api.exists(this.join(dir, name)))) return name;
    }
  }

  private async projNewModel(dir: string) {
    if (!(await this.confirmDiscard())) return;
    const name = await promptText('New model', await this.freeName(dir, 'model', '.vox'), 'Create');
    if (!name) return;
    this.projCwd = dir;
    if (dir !== this.projectsDir) this.projOpen.add(dir);
    const file = this.join(dir, /\.(vsmith|vox)$/i.test(name) ? name : `${name}.vox`);
    if (await this.api.exists(file)) { toast('Name taken'); return; }
    this.doc.load(new VoxelGrid(), new Palette());
    this.doc.filePath = this.doc.savePath = null;
    await this.api.autosaveClear();
    this.vp.frameBox(null);
    await this.writeProjectTo(file);
  }

  private async projNewFolder(dir: string) {
    const name = await promptText('New folder', await this.freeName(dir, 'folder', ''), 'Create');
    if (!name) return;
    if (dir !== this.projectsDir) this.projOpen.add(dir);
    try { await this.api.mkdir(this.join(dir, name)); } catch (err) { this.error('Could not create folder', err); }
    this.refreshProjects();
  }

  private async projRename(item: { path: string; name: string; dir: boolean }) {
    const name = await promptText('Rename', item.name, 'Rename');
    if (!name || name === item.name) return;
    const ext = item.name.match(/\.(vsmith|vox)$/i)?.[0] ?? '';
    const final = !item.dir && ext && !/\.(vsmith|vox)$/i.test(name) ? name + ext : name;
    const to = this.join(this.parentDir(item.path), final);
    if (item.dir && this.doc.filePath?.startsWith(item.path + '/')) {
      try { await this.api.rename(item.path, to); this.doc.filePath = to + this.doc.filePath.slice(item.path.length); this.doc.savePath = this.doc.filePath; this.doc.emit('file'); }
      catch (err) { this.error('Could not rename', err); }
      this.refreshProjects();
      return;
    }
    await this.projMove(item.path, to);
  }

  private async projDuplicate(path: string, name: string) {
    const m = name.match(/^(.*?)(\.[^.]+)?$/)!;
    const copy = await this.freeName(this.parentDir(path), `${m[1]} copy`, m[2] ?? '');
    try { await this.api.copyFile(path, this.join(this.parentDir(path), copy)); } catch (err) { this.error('Could not duplicate', err); }
    this.refreshProjects();
  }

  private async projDelete(item: { path: string; name: string; dir: boolean }) {
    const r = await ask({ type: 'warning', title: 'Delete', message: `Move "${item.name}" to the trash?`, buttons: ['Delete', 'Cancel'], defaultId: 1, cancelId: 1 });
    if (r !== 0) return;
    try {
      await this.api.trash(item.path);
      if (this.doc.filePath && (this.doc.filePath === item.path || this.doc.filePath.startsWith(item.path + '/'))) {
        this.doc.filePath = this.doc.savePath = null;
        this.doc.emit('file');
      }
    } catch (err) { this.error('Could not delete', err); }
    this.refreshProjects();
  }

  private async chooseProjectsDir() {
    const d = await this.api.openDir('Choose projects folder', this.projectsDir || undefined);
    if (!d) return;
    this.projectsDir = d;
    this.projCwd = d;
    localStorage.setItem('projectsDir', d);
    this.refreshProjects();
  }

  /** Small square picture of the model for the projects list. */
  private thumbnail(): string | null {
    if (!this.doc.totalCount) return null;
    const cam = this.vp.cam;
    const saved = { yaw: cam.yaw, pitch: cam.pitch, dist: cam.dist, t: cam.target.clone(), o: cam.orthographic };
    try {
      cam.yaw = Math.PI / 4; cam.pitch = 0.55; cam.orthographic = false;
      this.vp.frameBox(this.doc.merged().bounds());
      cam.finishAnimation();
      this.vp.setHelpersVisible(false);
      this.vp.setSelectionVisible(false);
      const src = this.vp.canvas;
      this.vp.renderNow();
      const size = 160;
      const c = document.createElement('canvas');
      c.width = c.height = size;
      const s = Math.min(src.width, src.height);
      c.getContext('2d')!.drawImage(src, (src.width - s) / 2, (src.height - s) / 2, s, s, 0, 0, size, size);
      return c.toDataURL('image/jpeg', 0.85);
    } finally {
      cam.yaw = saved.yaw; cam.pitch = saved.pitch; cam.dist = saved.dist; cam.target.copy(saved.t); cam.orthographic = saved.o;
      cam.markChanged();
      this.vp.setHelpersVisible(true);
      this.vp.setSelectionVisible(true);
      this.vp.renderNow();
    }
  }

  private bindPicker() {
    this.picker.onInput = (c) => this.doc.setColor(this.ed.color, c);
    this.picker.onCommit = () => this.doc.sealColorEdit();
  }

  // ================================================================ refresh
  private queue(kind: string) {
    if (this.refreshQueued.size === 0) requestAnimationFrame(() => this.flush());
    this.refreshQueued.add(kind);
  }

  /** Apply pending UI updates and draw now (used by the test harness). */
  renderNow() {
    this.flush();
    this.vp.renderNow();
  }

  private flush() {
    const q = this.refreshQueued;
    this.refreshQueued = new Set();
    if (q.has('palette')) { this.vp.updatePalette(); this.doc.markAllDirty(); this.renderPalette(); }
    if (q.has('materials') && !q.has('palette')) this.renderPalette();
    if ((q.has('materials') || q.has('file') || q.has('palette')) && this.vp.updateGlass()) this.doc.markAllDirty();
    if (q.has('voxels') || q.has('bounds') || q.has('history')) { this.vp.updateBounds(); this.renderSize(); }
    if (q.has('voxels') || q.has('selection')) this.vp.updateSelection();
    if (q.has('history')) { this.renderHistory(); this.renderTitle(); }
    if (q.has('objects') || q.has('file') || q.has('voxels')) this.renderObjects();
    if (q.has('objects')) { this.ptVoxDirty = true; this.renderStatus(); this.vp.updateBounds(); this.renderSize(); this.vp.updateSelection(); if (this.mode === 'render') this.syncTracer(); }
    if (q.has('file')) this.renderTitle();
    if (q.has('editor') || q.has('palette') || q.has('selection') || q.has('materials')) this.renderEditorState();
    if (q.has('editor') || q.has('voxels')) this.renderStatus();
    if (q.has('editor') || q.has('materials') || q.has('render') || q.has('palette') || q.has('file')) this.renderRenderPanels();
    if (this.mode === 'render' && (q.has('voxels') || q.has('palette') || q.has('materials') || q.has('render') || q.has('file'))) this.syncTracer();
  }

  private renderObjects() {
    const list = this.el.objList;
    if (!list) return;
    const objs = this.doc.objects, act = this.doc.active;
    list.replaceChildren(...objs.map((o, i) => {
      const eye = h('button', { class: 'obj-eye' + (o.visible ? '' : ' off'), title: o.visible ? 'Hide' : 'Show', onclick: (e: Event) => { e.stopPropagation(); this.doc.setVisible(i, !o.visible); } }, o.visible ? '●' : '○');
      const row = h('div', {
        class: 'obj-row' + (i === act ? ' on' : ''), role: 'listitem', tabindex: '0',
        title: `${o.grid.count.toLocaleString()} voxels · double-click to rename`,
        onclick: () => this.doc.setActive(i),
        ondblclick: () => this.renameObjectPrompt(i),
        oncontextmenu: (e: MouseEvent) => { e.preventDefault(); this.doc.setActive(i); this.objectMenu(e, i); },
        onkeydown: (e: KeyboardEvent) => { if (e.key === 'F2') { e.preventDefault(); this.renameObjectPrompt(i); } else if (e.key === 'Delete') { e.preventDefault(); e.stopPropagation(); this.doc.deleteObject(i); } },
      }, eye, h('span', { class: 'obj-name' }, o.name || (objs.length > 1 ? `obj ${i + 1}` : 'Model')), h('span', { class: 'obj-count' }, o.grid.count.toLocaleString()));
      return row;
    }));
  }

  private async renameObjectPrompt(i: number) {
    const o = this.doc.objects[i];
    if (!o) return;
    const n = await promptText('Rename object', o.name, 'Rename');
    if (n !== null) this.doc.renameObject(i, n.trim());
  }

  private objectMenu(e: MouseEvent, i: number) {
    const n = this.doc.objects.length;
    showMenu([
      { label: 'Rename…', shortcut: 'F2', action: () => this.renameObjectPrompt(i) },
      { label: 'Duplicate', action: () => this.doc.duplicateObject(i) },
      { label: 'Delete', shortcut: 'Del', action: () => this.doc.deleteObject(i) },
      'sep',
      { label: 'Move up', enabled: () => i > 0, action: () => this.doc.moveObject(i, i - 1) },
      { label: 'Move down', enabled: () => i < n - 1, action: () => this.doc.moveObject(i, i + 1) },
      'sep',
      { label: 'New object', action: () => this.doc.addObject() },
      { label: 'Selection to new object', enabled: () => this.doc.selection.size > 0, action: () => this.selectionToObject() },
      { label: 'Merge all objects', enabled: () => n > 1, action: () => this.doc.mergeObjects() },
    ], e.clientX, e.clientY);
  }

  /** Cut the selected voxels out of the current object into a new one. */
  private selectionToObject() {
    const coords = this.doc.selectedCoords();
    if (!coords.length) return;
    const g = new VoxelGrid();
    for (const [x, y, z] of coords) g.set(x, y, z, this.doc.grid.get(x, y, z));
    this.doc.begin('Cut to object');
    for (const [x, y, z] of coords) this.doc.set(x, y, z, 0, true);
    this.doc.end();
    this.doc.addObject(undefined, g);
  }

  private refreshAll() {
    for (const k of ['palette', 'voxels', 'bounds', 'history', 'selection', 'file', 'editor', 'objects']) this.queue(k);
  }

  private renderEditorState() {
    for (const s of this.syncers) s();
    const sw = this.el.palGrid.children;
    for (let i = 1; i < 256; i++) (sw[i - 1] as HTMLElement).classList.toggle('on', i === this.ed.color);
    const c = this.doc.palette.get(this.ed.color);
    this.el.activeIdx.textContent = this.colorLabel(this.ed.color);
    this.picker.set(c);
    const n = this.doc.selectedCoords().length;
    this.el.selInfo.textContent = n ? `${n.toLocaleString()} selected` : '';
    this.renderFloatBar();
  }

  private renderFloatBar() {
    const f = this.ed.floating;
    const bar = this.el.floatBar;
    bar.classList.toggle('show', !!f);
    if (!f) return;
    if (bar.childElementCount) return;
    bar.append(
            h('button', { title: 'Rotate around Y (R)', onclick: () => this.ed.rotateFloat(1) }, '⟳ Y'),
      h('button', { title: 'Rotate around X (Shift+R)', onclick: () => this.ed.rotateFloat(0) }, '⟳ X'),
      h('button', { title: 'Rotate around Z (Ctrl+R)', onclick: () => this.ed.rotateFloat(2) }, '⟳ Z'),
      h('button', { title: 'Flip X', onclick: () => this.ed.flipFloat(0) }, '⇋ X'),
      h('button', { title: 'Flip Y', onclick: () => this.ed.flipFloat(1) }, '⇋ Y'),
      h('button', { title: 'Flip Z', onclick: () => this.ed.flipFloat(2) }, '⇋ Z'),
      h('button', { title: 'Attach to the mouse (G)', onclick: () => this.ed.setFollow(true) }, 'Follow'),
      h('button', { class: 'primary', title: 'Place (Enter)', onclick: () => this.ed.commitFloat() }, 'Place'),
      h('button', { title: 'Cancel (Esc)', onclick: () => this.ed.cancelFloat() }, 'Cancel'),
    );
  }

  private renderPalette() {
    const sw = this.el.palGrid.children;
    for (let i = 1; i < 256; i++) {
      const el = sw[i - 1] as HTMLElement;
      const c = this.doc.palette.get(i);
      el.style.background = toHex(c);
      el.title = this.colorLabel(i);
      el.classList.toggle('light', luminance(c) > 150);
    }
  }

  private renderSize() {
    const d = this.doc.bounds.dims();
    const fixed = this.doc.bounds.mode === 'manual';
    this.el.lockBtn.textContent = fixed ? 'Fixed' : 'Auto';
    this.el.lockBtn.title = fixed ? 'Fixed size — click to auto-fit' : 'Auto-fit size — click (or type a size) to fix it';
    this.el.lockBtn.classList.toggle('on', fixed);
    const inputs = (this.el as unknown as { dimInputs: HTMLInputElement[] }).dimInputs;
    inputs.forEach((inp, i) => {
      inp.classList.toggle('fixed', fixed);
      if (document.activeElement !== inp) inp.value = String(d[i] || 0);
    });
  }

  private renderHistory() {
    const H = this.doc.history;
    const list = this.el.history;
    list.innerHTML = '';
    const start = Math.max(0, H.stack.length - 400);
    const row = (n: number, label: string) =>
      h('button', {
        class: 'hist' + (n === H.index ? ' cur' : n > H.index ? ' future' : '') + (n === H.savedIndex ? ' saved' : ''),
        title: n === H.savedIndex ? 'Saved state' : 'Jump to this step',
        onclick: () => { this.ed.cancelFloat(); this.doc.gotoHistory(n); },
      }, h('span', { class: 'hn' }, String(n)), label);
    if (start === 0) list.append(row(0, 'Start'));
    else list.append(h('div', { class: 'hist more' }, `… ${start} earlier steps`));
    for (let i = start; i < H.stack.length; i++) list.append(row(i + 1, H.stack[i].label));
    // keep the current step visible without scrolling the whole side panel
    const cur = list.querySelector<HTMLElement>('.cur');
    if (cur) {
      const top = cur.offsetTop;
      if (top < list.scrollTop) list.scrollTop = top;
      else if (top + cur.offsetHeight > list.scrollTop + list.clientHeight) list.scrollTop = top + cur.offsetHeight - list.clientHeight;
    }
    (this.el.undoBtn as HTMLButtonElement).disabled = !H.canUndo;
    (this.el.redoBtn as HTMLButtonElement).disabled = !H.canRedo;
  }

  private renderTitle() {
    const name = this.docName();
    const dirty = this.doc.dirty;
    this.el.title.textContent = name + (dirty ? ' •' : '');
    this.el.title.title = this.doc.filePath ?? 'Not saved yet';
    this.api.setTitle(`${name}${dirty ? ' •' : ''} — Voxelsmith`);
  }

  private renderStatus() {
    const hv = this.ed.hover;
    if (hv && hv.voxel) this.el.hoverInfo.textContent = `x ${hv.pos[0]}  y ${hv.pos[1]}  z ${hv.pos[2]}  ·  colour #${hv.voxel}`;
    else if (hv) this.el.hoverInfo.textContent = `x ${hv.place[0]}  y ${hv.place[1]}  z ${hv.place[2]}`;
    else this.el.hoverInfo.textContent = '';
    this.el.count.textContent = this.doc.objects.length > 1
      ? `${this.doc.grid.count.toLocaleString()} of ${this.doc.totalCount.toLocaleString()} voxels`
      : `${this.doc.grid.count.toLocaleString()} voxels`;
  }

  private docName() {
    const p = this.doc.filePath;
    if (!p) return 'Untitled';
    return p.split(/[\\/]/).pop()!;
  }

  // ================================================================ menus
  private fileMenu(): MenuEntry[] {
    return [
      { label: 'New', shortcut: this.keymap.label('new'), action: () => this.newDoc() },
      { label: 'Open…', shortcut: this.keymap.label('open'), action: () => this.open() },
      { label: 'Open recent', submenu: () => this.recent.map((p) => ({ label: p, action: () => this.openPath(p) })) },
      'sep',
      { label: 'Save', shortcut: this.keymap.label('save'), action: () => this.save() },
      { label: 'Save as…', shortcut: this.keymap.label('saveAs'), action: () => this.saveAs() },
      'sep',
      { label: 'Export…', shortcut: this.keymap.label('export'), action: () => this.exportDialog() },
      { label: 'Quick export .vox…', action: () => this.exportVox() },
      'sep',
      { label: 'Import palette…', action: () => this.importPaletteDialog() },
      { label: 'Export palette…', action: () => this.exportPaletteDialog() },
      'sep',
      { label: 'Settings…', shortcut: this.keymap.label('settings'), action: () => this.settingsDialog() },
      { label: 'Quit', shortcut: this.keymap.label('quit'), action: () => this.requestClose() },
    ];
  }

  private editMenu(): MenuEntry[] {
    const H = this.doc.history;
    const hasSel = () => this.doc.selection.size > 0;
    return [
      { label: H.canUndo ? `Undo ${H.stack[H.index - 1].label}` : 'Undo', shortcut: this.keymap.label('undo'), enabled: () => H.canUndo, action: () => this.undo() },
      { label: H.canRedo ? `Redo ${H.stack[H.index].label}` : 'Redo', shortcut: this.keymap.label('redo'), enabled: () => H.canRedo, action: () => this.redo() },
      'sep',
      { label: 'Cut', shortcut: this.keymap.label('cut'), enabled: hasSel, action: () => this.ed.cut() },
      { label: 'Copy', shortcut: this.keymap.label('copy'), enabled: hasSel, action: () => this.ed.copy() },
      { label: 'Paste', shortcut: this.keymap.label('paste'), enabled: () => !!this.ed.clipboard, action: () => this.ed.paste() },
      { label: 'Paste in place', shortcut: this.keymap.label('pasteInPlace'), enabled: () => !!this.ed.clipboard, action: () => this.ed.paste(true) },
      { label: 'Duplicate', enabled: hasSel, action: () => this.ed.duplicate() },
      { label: 'Move selection', enabled: hasSel, action: () => this.ed.moveSelection() },
      { label: 'Delete selection', shortcut: 'Del', enabled: hasSel, action: () => this.ed.deleteSelection() },
      { label: 'Paint selection', enabled: hasSel, action: () => this.ed.paintSelection() },
      'sep',
      { label: 'Clear model…', action: () => this.clearModel() },
    ];
  }

  private selectMenu(): MenuEntry[] {
    return [
      { label: 'Select all', shortcut: this.keymap.label('selectAll'), action: () => this.ed.selectAll() },
      { label: 'Deselect', shortcut: this.keymap.label('selectNone'), action: () => this.ed.selectNone() },
      { label: 'Invert selection', shortcut: this.keymap.label('selectInvert'), action: () => this.ed.invertSelection() },
      { label: 'Select active colour', action: () => this.ed.selectColor(this.ed.color) },
      { label: 'Box select through model', checked: () => this.settings.xraySelect, action: () => { this.settings.xraySelect = !this.settings.xraySelect; this.saveSettings(); } },
      'sep',
      { label: 'Select tool', shortcut: this.keymap.label('select'), action: () => this.ed.setTool('select') },
    ];
  }

  private viewMenu(): MenuEntry[] {
    const v = (label: string, name: Parameters<Viewport['cam']['view']>[0], key: string): MenuEntry => ({ label, shortcut: key, action: () => this.vp.cam.view(name) });
    return [
      { label: 'Frame model', shortcut: this.keymap.label('frame'), action: () => this.frame() },
      v('Front', 'front', 'Num 1'), v('Back', 'back', `${MOD}+Num 1`), v('Right', 'right', 'Num 3'), v('Left', 'left', `${MOD}+Num 3`),
      v('Top', 'top', 'Num 7'), v('Bottom', 'bottom', `${MOD}+Num 7`), v('Isometric', 'iso', 'Num 0'),
      { label: 'Orthographic', shortcut: this.keymap.label('ortho'), checked: () => this.vp.cam.orthographic, action: () => this.toggleOrtho() },
      { label: 'UI size', submenu: () => [1, 1.15, 1.3, 1.5, 1.75].map((z) => ({ label: `${Math.round(z * 100)}%`, checked: () => this.settings.uiScale === z, action: () => { this.settings.uiScale = z; this.saveSettings(); } })) },
      'sep',
      { label: 'Invert up/down orbit', checked: () => this.settings.invertY, action: () => { this.settings.invertY = !this.settings.invertY; this.saveSettings(); } },
      { label: 'Reset panel layout', action: () => this.dock.reset() },
      { label: 'See-through glass', checked: () => this.settings.seeThroughGlass, action: () => { this.settings.seeThroughGlass = !this.settings.seeThroughGlass; this.saveSettings(); } },
      { label: 'Show grid', shortcut: this.keymap.label('grid'), checked: () => this.settings.showGrid, action: () => this.toggleGrid() },
      { label: 'Full screen', shortcut: this.keymap.label('fullscreen'), action: () => this.api.toggleFullscreen() },
    ];
  }

  private helpMenu(): MenuEntry[] {
    return [
      { label: 'Keyboard & mouse shortcuts', shortcut: this.keymap.label('shortcuts'), action: () => this.shortcutsDialog() },
      { label: 'About Voxelsmith', action: () => this.about() },
    ];
  }

  private swatchMenu(i: number, x: number, y: number) {
    showMenu([
      { label: `Use colour #${i}`, action: () => this.ed.setColor(i) },
      { label: 'Select voxels with this colour', action: () => this.ed.selectColor(i) },
      { label: `Replace this colour with #${this.ed.color} in the model`, enabled: () => i !== this.ed.color, action: () => this.replaceColor(i, this.ed.color) },
      'sep',
      { label: 'Copy hex', action: () => navigator.clipboard.writeText(toHex(this.doc.palette.get(i))) },
      { label: 'Paste hex', action: async () => {
        const t = await navigator.clipboard.readText();
        const m = t.match(/#?([0-9a-f]{6})/i);
        if (m) { this.doc.setColor(i, parseInt(m[1], 16)); this.doc.sealColorEdit(); } else toast('Clipboard has no hex colour');
      } },
    ], x, y);
  }

  /** "#1 #a1b2c3 (Glass)": palette row name (Teardown material) or render material */
  colorLabel(i: number) {
    const raw = this.doc.paletteNotes[Math.floor((i - 1) / 8)];
    const note = raw && raw.toUpperCase() !== 'NOTE' ? raw : '';
    const mat = note && note !== 'reserved' ? note : note === 'reserved' ? 'reserved' : this.doc.materials[i].type;
    return `#${i} ${toHex(this.doc.palette.get(i))} (${mat.replace(/\b\w/g, (m) => m.toUpperCase())})`;
  }

  /** First time: put the built-in palettes in the palettes folder as editable files. */
  private async seedPalettes() {
    const dir = await this.api.palettesDir();
    if (localStorage.getItem('palettesSeeded')) return dir;
    for (const p of PALETTE_PRESETS) {
      const f = this.join(dir, `${p.name}.vox`);
      if (await this.api.exists(f)) continue;
      await this.api.writeFile(f, writeVox(new VoxelGrid(), new Palette(p.colors()))).catch(() => {});
    }
    localStorage.setItem('palettesSeeded', '1');
    return dir;
  }

  private async presetMenu(e: MouseEvent) {
    const x = e.clientX, y = e.clientY;
    const dir = await this.seedPalettes();
    const [files, td] = await Promise.all([this.api.listPalettes(dir), this.api.teardownPalette()]);
    showMenu([
      ...files.map((f) => ({ label: f.replace(/\.[^.]+$/, ''), action: () => this.loadPaletteFile(this.join(dir, f), f) })),
      ...(td ? ['sep' as const, { label: 'Teardown', action: () => this.loadPaletteFile(td, 'Teardown.vox') }] : []),
      ...(!files.length ? [{ label: 'Default', action: () => this.doc.replacePalette(defaultPalette(), 'Palette: Default', undefined, defaultMaterials(), []) }] : []),
      'sep',
      { label: 'Palettes folder…', action: async () => { await this.api.mkdir(dir).catch(() => {}); this.api.openFolder(dir); } },
    ], x, y);
  }

  private async loadPaletteFile(path: string, name: string) {
    try {
      const data = (await this.api.readFile(path)).data;
      const fmt = detectFormat(name);
      if (!fmt) throw new Error('Unknown palette format');
      const vox = fmt === 'vox' ? readVox(data) : null;
      const colors = vox ? vox.palette.colors.slice(1) : await importPalette(data, fmt as PaletteFormat);
      if (!colors.length) throw new Error('No colours found');
      const next = this.doc.palette.colors.slice();
      colors.slice(0, 255).forEach((c, i) => (next[i + 1] = c));
      // .vox palettes carry materials too (glass, metal, light…)
      this.doc.replacePalette(next, `Palette: ${name.replace(/\.[^.]+$/, '')}`, undefined, vox?.materials ?? defaultMaterials(), vox?.notes ?? []);
    } catch (err) {
      this.error('Could not load palette', err);
    }
  }

  /** Save the current palette (with materials and row names) into the palettes folder. */
  private async savePalettePreset() {
    const name = await promptText('Save palette', 'My palette', 'Save');
    if (!name) return;
    const dir = await this.api.palettesDir();
    const file = this.join(dir, `${name.replace(/[\\/:*?"<>|]/g, '_')}.vox`);
    if (await this.api.exists(file)) {
      const r = await ask({ type: 'question', title: 'Save palette', message: `Replace "${name}"?`, buttons: ['Replace', 'Cancel'], defaultId: 0, cancelId: 1 });
      if (r !== 0) return;
    }
    try {
      await this.api.writeFile(file, writeVox(new VoxelGrid(), this.doc.palette, this.doc.materials, undefined, this.doc.paletteNotes));
      toast('Palette saved');
    } catch (err) { this.error('Could not save palette', err); }
  }

  private paletteMenu(e: MouseEvent) {
    showMenu([
      { label: 'Export palette…', action: () => this.exportPaletteDialog() },
      'sep',
      { label: 'Sort by hue', action: () => this.sortPalette('hue') },
      { label: 'Sort by brightness', action: () => this.sortPalette('lum') },
      { label: 'Remove unused colours', action: () => this.compactPalette() },
      'sep',
      { label: 'Reset palette', action: () => this.doc.replacePalette(defaultPalette(), 'Reset palette') },
    ], e.clientX, e.clientY);
  }

  // ================================================================ palette ops
  private swapColors(a: number, b: number) {
    const colors = this.doc.palette.colors.slice();
    [colors[a], colors[b]] = [colors[b], colors[a]];
    const remap = identityMap();
    remap[a] = b; remap[b] = a;
    this.doc.replacePalette(colors, 'Swap colours', remap);
    if (this.ed.color === a) this.ed.setColor(b);
  }

  private sortPalette(by: 'hue' | 'lum') {
    const old = this.doc.palette.colors;
    const idx = Array.from({ length: 255 }, (_, i) => i + 1);
    const keyOf = (c: number) => {
      if (by === 'lum') return luminance(c);
      const [hh, s, v] = rgbToHsv(c);
      return s < 0.12 ? -1000 + v * 100 : Math.round(hh / 15) * 1000 + v * 100;
    };
    idx.sort((a, b) => keyOf(old[a]) - keyOf(old[b]));
    const colors = [old[0], ...idx.map((i) => old[i])];
    const remap = identityMap();
    idx.forEach((oldI, k) => (remap[oldI] = k + 1));
    this.doc.replacePalette(colors, by === 'hue' ? 'Sort palette by hue' : 'Sort palette by brightness', remap);
    this.ed.setColor(remap[this.ed.color]);
  }

  private compactPalette() {
    const used = new Set<number>();
    this.doc.grid.forEach((_x, _y, _z, v) => used.add(v));
    const old = this.doc.palette.colors;
    const order = [...used].sort((a, b) => a - b);
    const colors = [old[0], ...order.map((i) => old[i])];
    while (colors.length < 256) colors.push(0x000000);
    const remap = identityMap();
    order.forEach((oldI, k) => (remap[oldI] = k + 1));
    this.doc.replacePalette(colors, 'Remove unused colours', remap);
    toast(`${order.length} colours kept`);
  }

  private replaceColor(from: number, to: number) {
    this.doc.begin(`Replace colour #${from}`);
    const cells: Vec3[] = [];
    this.doc.grid.forEach((x, y, z, v) => { if (v === from) cells.push([x, y, z]); });
    for (const [x, y, z] of cells) this.doc.set(x, y, z, to, true);
    this.doc.end();
    toast(`Replaced ${cells.length} voxels`);
  }

  private async importPaletteDialog() {
    const f = await this.api.openFile([
      { name: 'Palettes', extensions: ['png', 'gpl', 'hex', 'ase', 'json', 'txt', 'vox'] },
      { name: 'All files', extensions: ['*'] },
    ], 'Import palette');
    if (!f) return;
    try {
      const fmt = detectFormat(f.name);
      if (!fmt) throw new Error('Unknown palette format');
      let colors: number[];
      if (fmt === 'vox') colors = readVox(f.data).palette.colors.slice(1);
      else colors = await importPalette(f.data, fmt);
      if (!colors.length) throw new Error('No colours found in that file');
      const choice = await ask({
        type: 'question',
        title: 'Import palette',
        message: `Loaded ${colors.length} colours from ${f.name}.`,
        buttons: ['Keep slots', 'Match look', 'Cancel'],
        defaultId: 0, cancelId: 2,
      });
      if (choice === 2) return;
      const next = this.doc.palette.colors.slice();
      colors.forEach((c, i) => (next[i + 1] = c));
      if (choice === 1) {
        const np = new Palette(next);
        const remap = identityMap();
        for (let i = 1; i < 256; i++) remap[i] = np.nearest(this.doc.palette.get(i));
        this.doc.replacePalette(next, 'Import palette', remap);
      } else this.doc.replacePalette(next, 'Import palette');
      toast('Palette imported');
    } catch (err) {
      this.error('Could not import palette', err);
    }
  }

  private async exportPaletteDialog() {
    const fmt = await modal<PaletteFormat>('Export palette', (close) => {
      const sel = h('select', { autofocus: true }, ...PALETTE_FORMATS.map((f) => h('option', { value: f.ext }, f.name)));
      sel.value = localStorage.getItem('palFmt') || 'png';
      return h('div', { class: 'modal-body' },
        h('label', { class: 'field' }, 'Format', sel),
        h('p', { class: 'note' }, 'All 255 colours are exported in palette order. PNG and .gpl work in most art programs; .hex works on Lospec; .ase works in Adobe apps and Aseprite.'),
        h('div', { class: 'modal-foot' },
          h('button', { onclick: () => close(null) }, 'Cancel'),
          h('button', { class: 'primary', onclick: () => { localStorage.setItem('palFmt', sel.value); close(sel.value as PaletteFormat); } }, 'Export…'),
        ),
      );
    });
    if (!fmt) return;
    const stem = this.docName().replace(/\.[^.]+$/, '');
    const p = await this.api.saveDialog(`${stem}-palette.${fmt}`, [{ name: fmt.toUpperCase(), extensions: [fmt] }], 'Export palette');
    if (!p) return;
    try {
      await this.api.writeFile(p, await exportPalette(this.doc.palette.colors, fmt, stem));
      toast('Palette exported');
    } catch (err) {
      this.error('Could not export palette', err);
    }
  }

  // ================================================================ model size
  private setBoundsMode(mode: 'auto' | 'manual') {
    if (this.doc.bounds.mode === mode) return;
    this.doc.setBounds(() => {
      if (mode === 'manual') this.doc.bounds.toManual();
      else this.doc.bounds.mode = 'auto';
    }, mode === 'manual' ? 'Fixed size' : 'Auto-fit size');
  }

  private resizeFromInputs() {
    if (this.doc.bounds.mode !== 'manual') return;
    const inputs = (this.el as unknown as { dimInputs: HTMLInputElement[] }).dimInputs;
    const size = inputs.map((i) => Math.max(1, Math.min(4096, Math.round(+i.value || 1)))) as Vec3;
    const anchor: Vec3 = [0.5, 0, 0.5];
    this.doc.setBounds(() => this.doc.bounds.resize(size, anchor), `Resize to ${size.join('×')}`);
  }

  private fitToContent() {
    if (!this.doc.grid.count) { toast('The model is empty'); return; }
    this.doc.setBounds(() => this.doc.bounds.toManual(), 'Fit size to content');
  }

  private cropToBounds() {
    if (this.doc.bounds.mode !== 'manual') { toast('Crop needs a Fixed size'); return; }
    const out: Vec3[] = [];
    this.doc.grid.forEach((x, y, z) => { if (!this.doc.bounds.allows(x, y, z)) out.push([x, y, z]); });
    if (!out.length) { toast('Nothing is outside the size box'); return; }
    this.doc.begin('Crop to size');
    for (const [x, y, z] of out) this.doc.set(x, y, z, 0);
    this.doc.end();
    toast(`Removed ${out.length} voxels`);
  }

  private recenter() {
    const b = this.doc.grid.bounds();
    if (!b) return;
    const d: Vec3 = [-Math.floor((b.min[0] + b.max[0] + 1) / 2), -b.min[1], -Math.floor((b.min[2] + b.max[2] + 1) / 2)];
    if (!d[0] && !d[1] && !d[2]) { toast('Already centred'); return; }
    this.translateModel(d, 'Center on grid');
    this.frame();
  }

  private translateModel(d: Vec3, label: string) {
    const all: [number, number, number, number][] = [];
    this.doc.grid.forEach((x, y, z, v) => all.push([x, y, z, v]));
    this.doc.begin(label);
    for (const [x, y, z] of all) this.doc.set(x, y, z, 0, true);
    for (const [x, y, z, v] of all) this.doc.set(x + d[0], y + d[1], z + d[2], v, true);
    this.doc.end();
    if (this.doc.bounds.mode === 'manual') {
      const s = this.doc.bounds.state();
      // fold the bounds move into the same undo step
      const cmd = this.doc.history.stack[this.doc.history.index - 1];
      const before = s.min.slice() as Vec3;
      const after: Vec3 = [s.min[0] + d[0], s.min[1] + d[1], s.min[2] + d[2]];
      this.doc.bounds.min = after;
      const origUndo = cmd.undo.bind(cmd), origRedo = cmd.redo.bind(cmd);
      cmd.undo = () => { origUndo(); this.doc.bounds.min = [...before] as Vec3; };
      cmd.redo = () => { origRedo(); this.doc.bounds.min = [...after] as Vec3; };
      this.doc.emit('bounds');
    }
  }

  /** Rotate 90° or flip the selection (or the whole model when nothing is selected), in place. */
  private transform(kind: 'rot' | 'flip', axis: number) {
    if (this.ed.busy) return;
    let coords = this.doc.selectedCoords();
    const whole = coords.length === 0;
    if (whole) { coords = []; this.doc.grid.forEach((x, y, z) => coords.push([x, y, z])); }
    if (!coords.length) return;
    const min: Vec3 = [Infinity, Infinity, Infinity], max: Vec3 = [-Infinity, -Infinity, -Infinity];
    for (const p of coords) for (let a = 0; a < 3; a++) { min[a] = Math.min(min[a], p[a]); max[a] = Math.max(max[a], p[a]); }
    const size: Vec3 = [max[0] - min[0] + 1, max[1] - min[1] + 1, max[2] - min[2] + 1];
    const u = (axis + 1) % 3, v = (axis + 2) % 3;
    const vox = coords.map((p) => ({ p, c: this.doc.grid.get(p[0], p[1], p[2]) }));
    const out: [Vec3, number][] = [];
    for (const { p, c } of vox) {
      const l = [p[0] - min[0], p[1] - min[1], p[2] - min[2]];
      const n = [...l];
      if (kind === 'flip') n[axis] = size[axis] - 1 - l[axis];
      else {
        n[u] = l[v]; n[v] = size[u] - 1 - l[u];
        // keep the box centred where it was
        n[u] += Math.floor((size[u] - size[v]) / 2);
        n[v] += Math.floor((size[v] - size[u]) / 2);
      }
      out.push([[n[0] + min[0], n[1] + min[1], n[2] + min[2]], c]);
    }
    // keep it standing where it was: same floor, same centre
    const nb = this.boxOf(out.map(([q]) => q));
    const shift: Vec3 = [
      Math.floor((min[0] + max[0]) / 2) - Math.floor((nb.min[0] + nb.max[0]) / 2),
      min[1] - nb.min[1],
      Math.floor((min[2] + max[2]) / 2) - Math.floor((nb.min[2] + nb.max[2]) / 2),
    ];
    for (const o of out) o[0] = [o[0][0] + shift[0], o[0][1] + shift[1], o[0][2] + shift[2]];
    this.doc.begin(`${kind === 'rot' ? 'Rotate' : 'Flip'} ${'XYZ'[axis]}`);
    for (const { p } of vox) this.doc.set(p[0], p[1], p[2], 0, true);
    for (const [q, c] of out) this.doc.set(q[0], q[1], q[2], c, true);
    this.doc.end();
    if (!whole) this.doc.setSelection(out.map(([q]) => q.join(',')));
  }

  // ---------------------------------------------------------- edit ops
  /** Voxels to work on: the selection, or the whole model. */
  private targetVoxels(): { vox: [Vec3, number][]; sel: boolean } {
    const sel = this.doc.selectedCoords();
    const vox: [Vec3, number][] = [];
    if (sel.length) { for (const p of sel) { const v = this.doc.grid.get(p[0], p[1], p[2]); if (v) vox.push([p, v]); } }
    else this.doc.grid.forEach((x, y, z, v) => vox.push([[x, y, z], v]));
    return { vox, sel: sel.length > 0 };
  }
  private boxOf(ps: Vec3[]) {
    const min: Vec3 = [Infinity, Infinity, Infinity], max: Vec3 = [-Infinity, -Infinity, -Infinity];
    for (const p of ps) for (let a = 0; a < 3; a++) { min[a] = Math.min(min[a], p[a]); max[a] = Math.max(max[a], p[a]); }
    return { min, max };
  }
  /** Replace 'from' voxels with 'to' in one undo step. */
  private rewrite(label: string, from: Vec3[], to: [Vec3, number][], reselect: boolean) {
    if (this.ed.busy) return;
    this.doc.begin(label);
    for (const p of from) this.doc.set(p[0], p[1], p[2], 0, true);
    for (const [p, v] of to) this.doc.set(p[0], p[1], p[2], v, true);
    this.doc.end();
    if (reselect) this.doc.setSelection(to.map(([p]) => p.join(',')));
  }
  /** The working box: fixed size, else selection bounds, else content bounds. */
  private workBox() {
    const sel = this.doc.selectedCoords();
    if (sel.length) return this.boxOf(sel);
    return this.doc.bounds.box();
  }
  private forBox(b: { min: Vec3; max: Vec3 }, fn: (x: number, y: number, z: number) => void) {
    const n = (b.max[0] - b.min[0] + 1) * (b.max[1] - b.min[1] + 1) * (b.max[2] - b.min[2] + 1);
    if (n > 16_000_000) { toast('Too big'); return false; }
    for (let x = b.min[0]; x <= b.max[0]; x++) for (let y = b.min[1]; y <= b.max[1]; y++) for (let z = b.min[2]; z <= b.max[2]; z++) fn(x, y, z);
    return true;
  }
  private opFull() {
    const b = this.workBox();
    if (!b) { toast('Set a fixed size first'); return; }
    const c = this.ed.color, to: [Vec3, number][] = [];
    if (!this.forBox(b, (x, y, z) => { if (!this.doc.grid.get(x, y, z)) to.push([[x, y, z], c]); })) return;
    this.rewrite('Full', [], to, false);
  }
  private opPaintAll() {
    const { vox } = this.targetVoxels();
    const c = this.ed.color;
    this.rewrite('Fill colour', [], vox.filter(([, v]) => v !== c).map(([p]) => [p, c]), false);
  }
  private opClear() {
    const { vox, sel } = this.targetVoxels();
    if (!vox.length) return;
    this.rewrite(sel ? 'Delete selection' : 'Clear model', vox.map(([p]) => p), [], false);
    if (sel) this.doc.setSelection([]);
  }
  private opInvert() {
    const b = this.workBox();
    if (!b) return;
    const c = this.ed.color, from: Vec3[] = [], to: [Vec3, number][] = [];
    if (!this.forBox(b, (x, y, z) => { if (this.doc.grid.get(x, y, z)) from.push([x, y, z]); else to.push([[x, y, z], c]); })) return;
    this.rewrite('Invert', from, to, false);
  }
  private opScale(k: 2 | 0.5) {
    const { vox, sel } = this.targetVoxels();
    if (!vox.length) return;
    const { min } = this.boxOf(vox.map(([p]) => p));
    const to: [Vec3, number][] = [];
    if (k === 2) {
      if (vox.length * 8 > 16_000_000) { toast('Too big'); return; }
      for (const [p, v] of vox) {
        const q = [0, 1, 2].map((a) => min[a] + (p[a] - min[a]) * 2);
        for (let i = 0; i < 8; i++) to.push([[q[0] + (i & 1), q[1] + ((i >> 1) & 1), q[2] + ((i >> 2) & 1)], v]);
      }
    } else {
      const cells = new Map<string, { p: Vec3; n: Map<number, number> }>();
      for (const [p, v] of vox) {
        const q: Vec3 = [0, 1, 2].map((a) => min[a] + Math.floor((p[a] - min[a]) / 2)) as Vec3;
        const key = q.join(',');
        let c = cells.get(key);
        if (!c) cells.set(key, (c = { p: q, n: new Map() }));
        c.n.set(v, (c.n.get(v) ?? 0) + 1);
      }
      for (const { p, n } of cells.values()) to.push([p, [...n.entries()].sort((a, b) => b[1] - a[1])[0][0]]);
    }
    this.rewrite(k === 2 ? 'Scale 2×' : 'Scale ½', vox.map(([p]) => p), to, sel);
    if (!sel) this.frame();
  }
  private opLoop(axis: number, dir: number) {
    const { vox, sel } = this.targetVoxels();
    if (!vox.length) return;
    const b = sel ? this.boxOf(vox.map(([p]) => p)) : (this.doc.bounds.box() ?? this.boxOf(vox.map(([p]) => p)));
    const span = b.max[axis] - b.min[axis] + 1;
    const to = vox.map(([p, v]) => {
      const q = [...p] as Vec3;
      q[axis] = b.min[axis] + ((((p[axis] - b.min[axis] + dir) % span) + span) % span);
      return [q, v] as [Vec3, number];
    });
    this.rewrite(`Loop ${'XYZ'[axis]}`, vox.map(([p]) => p), to, sel);
  }
  private opMirror(axis: number) {
    const { vox, sel } = this.targetVoxels();
    if (!vox.length) return;
    const b = this.boxOf(vox.map(([p]) => p));
    const to: [Vec3, number][] = [];
    for (const [p, v] of vox) {
      const q = [...p] as Vec3;
      q[axis] = b.min[axis] + b.max[axis] - p[axis];
      if (!this.doc.grid.get(q[0], q[1], q[2])) to.push([q, v]);
    }
    if (!to.length) { toast('Already symmetric'); return; }
    this.rewrite(`Mirror ${'XYZ'[axis]}`, [], sel ? [...vox, ...to] : to, sel);
  }

  private clearModel() {
    if (!this.doc.grid.count) return;
    const all: Vec3[] = [];
    this.doc.grid.forEach((x, y, z) => all.push([x, y, z]));
    this.doc.begin('Clear model');
    for (const [x, y, z] of all) this.doc.set(x, y, z, 0);
    this.doc.end();
  }

  // ================================================================ files
  private async startup() {
    this.seedPalettes().catch(() => {});
    this.recent = await this.api.recent();
    const as = await this.api.autosaveRead();
    if (as) {
      const when = as.meta.time ? new Date(as.meta.time).toLocaleString() : 'earlier';
      const r = await ask({
        type: 'question',
        title: 'Recover work?',
        message: 'Voxelsmith closed without saving your last changes.',
        detail: `An autosave from ${when}${as.meta.path ? ` (${as.meta.path})` : ''} is available.`,
        buttons: ['Recover', 'Discard'],
        defaultId: 0, cancelId: 1,
      });
      if (r === 0) {
        try {
          const p = await readProject(as.data);
          this.doc.load(p.grid, p.palette, p.bounds, materialsFrom(p.extra), p.extra?.render as Partial<RenderSettings> | undefined, p.extra?.notes as string[] | undefined, objectsFrom(p.extra));
          this.doc.filePath = as.meta.path ?? null;
          this.doc.savePath = as.meta.path && /\.vsmith$/i.test(as.meta.path) ? as.meta.path : null;
          // recovered state is not saved yet
          this.doc.history.savedIndex = -1;
          this.renderTitle();
          this.frame();
          toast('Work recovered');
          return;
        } catch (err) {
          this.error('Could not recover autosave', err);
        }
      }
      await this.api.autosaveClear();
    }
    const lf = await this.api.launchFile();
    if (lf) this.openPath(lf);
  }

  /** Ask to save if needed. Returns false if the user cancelled. */
  private async confirmDiscard(): Promise<boolean> {
    this.ed.cancelFloat();
    this.doc.end();
    if (!this.needsSave()) return true;
    const r = await ask({
      type: 'warning',
      title: 'Unsaved changes',
      message: `Save changes to ${this.docName()}?`,
      buttons: ['Save', 'Don\'t save', 'Cancel'],
      defaultId: 0, cancelId: 2,
    });
    if (r === 2) return false;
    if (r === 0) return await this.save();
    return true;
  }

  /** An empty, never-saved model has nothing worth keeping. */
  private needsSave() {
    return this.doc.dirty && !(!this.doc.filePath && this.doc.totalCount === 0);
  }

  private async requestClose() {
    if (!(await this.confirmDiscard())) return;
    await this.api.autosaveClear();
    this.api.confirmClose();
  }

  private async newDoc() {
    if (!(await this.confirmDiscard())) return;
    this.doc.load(new VoxelGrid(), new Palette());
    this.doc.filePath = this.doc.savePath = null;
    await this.api.autosaveClear();
    this.renderTitle();
    this.refreshProjects();
    this.vp.frameBox(null);
  }

  private async open() {
    if (!(await this.confirmDiscard())) return;
    const f = await this.api.openFile(MODEL_FILTERS, 'Open model');
    if (f) await this.loadData(f.path, f.name, f.data);
  }

  async openPath(p: string) {
    if (!(await this.confirmDiscard())) return;
    try {
      const f = await this.api.readFile(p);
      await this.loadData(f.path, f.name, f.data);
    } catch (err) {
      this.error(`Could not open ${p}`, err);
      this.recent = this.recent.filter((r) => r !== p);
    }
  }

  private async loadData(path: string, name: string, data: Uint8Array) {
    try {
      let grid: VoxelGrid, palette: Palette, bounds, mats: Material[] | undefined, render: Partial<RenderSettings> | undefined, notes: string[] | undefined;
      let objects: VoxObject[] | undefined;
      let layers: VoxLayer[] | undefined;
      if (isProject(data)) {
        const p = await readProject(data);
        ({ grid, palette, bounds } = p);
        objects = objectsFrom(p.extra);
        mats = materialsFrom(p.extra);
        render = p.extra?.render as Partial<RenderSettings> | undefined;
        notes = p.extra?.notes as string[] | undefined;
        this.doc.savePath = path;
      } else if (/\.vox$/i.test(name)) {
        const r = readVox(data);
        ({ grid, palette, objects } = r);
        layers = r.layers;
        mats = r.materials;
        notes = r.notes;
        bounds = r.extra?.bounds as typeof bounds;
        render = r.extra?.render as Partial<RenderSettings> | undefined;
        this.doc.savePath = path;
      } else throw new Error('Unsupported file type');
      this.doc.load(grid, palette, bounds, mats, render, notes, objects, layers);
      this.doc.filePath = path;
      this.ed.cancelOp();
      await this.api.addRecent(path);
      this.recent = await this.api.recent();
      await this.api.autosaveClear();
      this.renderTitle();
      this.refreshProjects();
      this.frame();
    } catch (err) {
      this.error(`Could not open ${name}`, err);
    }
  }

  private projectBytes(withThumb = false) {
    const extra: Record<string, unknown> = { materials: materialsTo(this.doc.materials), render: this.doc.render, notes: this.doc.paletteNotes };
    if (this.doc.objects.length > 1) extra.objects = this.doc.objects.map((o) => ({ name: o.name, visible: o.visible, d: packGrid(o.grid) }));
    if (withThumb) extra.thumb = this.thumbnail();
    return writeProject({ grid: this.doc.merged(true), palette: this.doc.palette, bounds: this.doc.bounds.state(), extra });
  }

  async save(): Promise<boolean> {
    this.ed.cancelFloat();
    this.doc.end();
    const fp = this.doc.savePath ?? this.doc.filePath;
    if (fp) return this.writeProjectTo(fp);
    return this.saveAs();
  }

  async saveAs(): Promise<boolean> {
    this.ed.cancelFloat();
    const stem = this.docName().replace(/\.[^.]+$/, '');
    const p = await this.api.saveDialog(this.inProjects(`${stem}.vox`), [{ name: 'VOX model', extensions: ['vox'] }, { name: 'Voxelsmith project', extensions: ['vsmith'] }], 'Save');
    if (!p) return false;
    return this.writeProjectTo(p);
  }

  private inProjects(name: string) {
    const d = this.projCwd || this.projectsDir;
    return d ? this.join(d, name) : name;
  }

  private async writeProjectTo(p: string) {
    try {
      const bytes = /\.vox$/i.test(p)
        ? writeVoxScene(this.doc.objects, this.doc.palette, this.doc.materials, { bounds: this.doc.bounds.state(), render: this.doc.render }, this.doc.paletteNotes, this.doc.layers)
        : await this.projectBytes(true);
      await this.api.writeFile(p, bytes, true);
      this.doc.savePath = p;
      this.doc.filePath = p;
      this.afterSave();
      return true;
    } catch (err) {
      this.error('Could not save', err);
      return false;
    }
  }

  private async afterSave() {
    this.doc.history.markSaved();
    this.doc.extraDirty = false;
    this.autosavedSerial = this.editSerial;
    await this.api.autosaveClear();
    this.recent = await this.api.recent();
    this.renderTitle();
    this.refreshProjects();
    toast('Saved');
  }

  private async autosave(force: boolean) {
    const sec = this.settings.autosaveSec;
    if (!sec) return;
    if (!this.needsSave() || this.editSerial === this.autosavedSerial) return;
    if (!force && Date.now() - this.lastAutosave < sec * 1000) return;
    if (this.ed.busy || this.doc.editing) return;
    this.lastAutosave = Date.now();
    const serial = this.editSerial;
    try {
      await this.api.autosaveWrite(await this.projectBytes(), { path: this.doc.filePath });
      this.autosavedSerial = serial;
    } catch (err) {
      console.warn('autosave failed', err);
    }
  }

  private async exportVox() {
    const stem = this.docName().replace(/\.[^.]+$/, '');
    const p = await this.api.saveDialog(`${stem}.vox`, [{ name: 'VOX model', extensions: ['vox'] }], 'Export .vox');
    if (!p) return;
    try {
      await this.api.writeFile(p, writeVox(this.doc.grid, this.doc.palette, this.doc.materials, undefined, this.doc.paletteNotes));
      const d = this.doc.bounds.dims();
      toast(d.some((v) => v > 256) ? 'Exported (split into 256³ parts)' : 'Exported');
    } catch (err) {
      this.error('Export failed', err);
    }
  }

  private async exportDialog() {
    type Fmt = 'vox' | 'glb' | 'obj' | 'ply' | 'png';
    const saved = JSON.parse(localStorage.getItem('exportOpts') || '{}');
    const opts: MeshExportOptions & { fmt: Fmt } = { ...DEFAULT_EXPORT, fmt: 'glb', ...saved };
    const res = await modal<typeof opts>('Export', (close) => {
      const fmt = h('select', { autofocus: true },
        h('option', { value: 'glb' }, 'glTF binary (.glb) — Unity, Unreal, Godot, Blender, web'),
        h('option', { value: 'obj' }, 'Wavefront (.obj + .mtl + palette .png)'),
        h('option', { value: 'ply' }, 'Stanford PLY (.ply, vertex colours)'),
        h('option', { value: 'vox' }, 'VOX model (.vox)'),
        h('option', { value: 'png' }, 'Image of the current view (.png)'),
      );
      fmt.value = opts.fmt;
      const scale = h('input', { type: 'number', step: 'any', min: 0.0001, value: String(opts.scale) });
      const pivot = h('select', null, h('option', { value: 'bottom' }, 'Bottom centre'), h('option', { value: 'center' }, 'Centre'), h('option', { value: 'origin' }, 'Grid origin (0,0,0)'));
      pivot.value = opts.pivot;
      const up = h('select', null, h('option', { value: 'y' }, 'Y up (Unity, Godot, glTF, three.js)'), h('option', { value: 'z' }, 'Z up (Blender-style, Unreal)'));
      up.value = opts.up;
      const colors = h('select', null, h('option', { value: 'texture' }, 'Palette texture (256×1)'), h('option', { value: 'vertex' }, 'Vertex colours'));
      colors.value = opts.colors;
      const meshOpts = h('div', { class: 'mesh-opts' },
        h('label', { class: 'field' }, 'Size of one voxel', scale),
        h('label', { class: 'field' }, 'Pivot', pivot),
        h('label', { class: 'field' }, 'Up axis', up),
        h('label', { class: 'field colors-field' }, 'Colours', colors),
        h('p', { class: 'note' }, 'Meshes are optimised: hidden faces are removed and flat areas of the same colour are merged.'),
      );
      const sync = () => {
        const f = fmt.value;
        meshOpts.style.display = f === 'vox' || f === 'png' ? 'none' : '';
        (meshOpts.querySelector('.colors-field') as HTMLElement).style.display = f === 'glb' ? '' : 'none';
      };
      fmt.addEventListener('change', sync);
      sync();
      return h('div', { class: 'modal-body' },
        h('label', { class: 'field' }, 'Format', fmt),
        meshOpts,
        h('div', { class: 'modal-foot' },
          h('button', { onclick: () => close(null) }, 'Cancel'),
          h('button', { class: 'primary', onclick: () => close({
            fmt: fmt.value as Fmt, scale: Math.max(0.0001, +scale.value || 1),
            pivot: pivot.value as MeshExportOptions['pivot'], up: up.value as MeshExportOptions['up'], colors: colors.value as MeshExportOptions['colors'],
          }) }, 'Export…'),
        ),
      );
    });
    if (!res) return;
    localStorage.setItem('exportOpts', JSON.stringify(res));
    if (res.fmt === 'vox') return this.exportVox();
    const stem = this.docName().replace(/\.[^.]+$/, '');
    const names: Record<string, string> = { glb: 'glTF binary', obj: 'Wavefront OBJ', ply: 'PLY', png: 'PNG image' };
    const p = await this.api.saveDialog(`${stem}.${res.fmt}`, [{ name: names[res.fmt], extensions: [res.fmt] }], 'Export');
    if (!p) return;
    try {
      if (res.fmt === 'png') {
        this.vp.setHelpersVisible(false);
        const url = this.vp.screenshot();
        this.vp.setHelpersVisible(true);
        const bin = Uint8Array.from(atob(url.split(',')[1]), (c) => c.charCodeAt(0));
        await this.api.writeFile(p, bin);
      } else if (res.fmt === 'glb') {
        await this.api.writeFile(p, await exportGLB(this.doc.merged(), this.doc.palette, res));
      } else if (res.fmt === 'ply') {
        await this.api.writeFile(p, exportPLY(this.doc.merged(), this.doc.palette, res));
      } else {
        const info = await this.api.pathInfo(p);
        await this.api.writeSiblings(p, await exportOBJ(this.doc.merged(), this.doc.palette, res, info.stem));
      }
      toast('Exported');
    } catch (err) {
      this.error('Export failed', err);
    }
  }

  // ================================================================ dialogs
  private settingsDialog() {
    modal<void>('Settings', (close) => {
      const preset = h('select', null,
        h('option', { value: 'default' }, 'Default — right-drag orbit, middle-drag pan'),
        h('option', { value: 'blender' }, 'Blender — middle-drag orbit, Shift+middle pan'),
      );
      preset.value = this.settings.mousePreset;
      preset.onchange = () => { this.settings.mousePreset = preset.value as MousePreset; this.saveSettings(); };
      const auto = h('select', null,
        h('option', { value: '0' }, 'Off'), h('option', { value: '30' }, 'Every 30 seconds'), h('option', { value: '60' }, 'Every minute'),
        h('option', { value: '120' }, 'Every 2 minutes'), h('option', { value: '300' }, 'Every 5 minutes'),
      );
      auto.value = String(this.settings.autosaveSec);
      auto.onchange = () => { this.settings.autosaveSec = +auto.value; this.saveSettings(); };

      const km = this.keymap;
      const note = h('div', { class: 'kb-note' });
      const list = h('div', { class: 'kb-list' });
      const persist = () => { this.settings.keys = km.overrides; this.saveSettings(); };
      let stopCapture: (() => void) | null = null;
      const capture = (chip: HTMLElement, id: string, slot?: number) => {
        stopCapture?.();
        chip.textContent = 'Press keys…';
        chip.classList.add('listening');
        const onKey = (e: KeyboardEvent) => {
          e.preventDefault(); e.stopImmediatePropagation();
          if (e.key === 'Escape') { done(); render(); return; }
          const c = comboOf(e);
          if (!c) return;
          const took = km.bind(id, c, slot);
          note.textContent = took ? `${prettyCombo(c)} was moved from “${KEY_ACTIONS.find((x) => x.id === took)?.label}”` : '';
          persist(); done(); render();
        };
        const done = () => { window.removeEventListener('keydown', onKey, true); stopCapture = null; };
        window.addEventListener('keydown', onKey, true);
        stopCapture = done;
      };
      const render = () => {
        list.replaceChildren();
        let group = '';
        for (const a of KEY_ACTIONS) {
          if (a.group !== group) { group = a.group; list.append(h('div', { class: 'kb-group' }, group)); }
          const keys = km.keysOf(a.id);
          const chips = keys.map((k, i) => {
            const chip = h('button', { class: 'kb-chip', title: 'Click to change · right-click to remove' }, prettyCombo(k));
            chip.onclick = () => capture(chip, a.id, i);
            chip.oncontextmenu = (e: Event) => { e.preventDefault(); km.unbind(a.id, k); persist(); render(); };
            return chip;
          });
          const add = h('button', { class: 'kb-add', title: 'Add a key' }, '+');
          add.onclick = () => capture(add, a.id);
          const custom = km.overrides[a.id] !== undefined;
          const reset = h('button', { class: 'kb-reset', title: 'Reset to default', style: custom ? '' : 'visibility:hidden' }, '↺');
          reset.onclick = () => { km.reset(a.id); persist(); render(); };
          list.append(h('div', { class: 'kb-row' + (custom ? ' custom' : '') }, h('span', { class: 'kb-label' }, a.label), h('span', { class: 'kb-keys' }, ...chips, add), reset));
        }
      };
      render();
      const finish = () => { stopCapture?.(); close(null); };
      return h('div', { class: 'modal-body settings' },
        h('label', { class: 'field' }, 'Mouse controls', preset),
        h('label', { class: 'field' }, 'Autosave (crash recovery copy)', auto),
        h('div', { class: 'kb-head' }, h('b', null, 'Keybinds'), note),
        list,
        h('div', { class: 'modal-foot' },
          h('button', { onclick: () => { km.reset(); persist(); note.textContent = ''; render(); } }, 'Reset all keys'),
          h('button', { class: 'primary', onclick: finish }, 'Done'),
        ),
      );
    }, true);
  }

  private shortcutsDialog() {
    const groups = new Map<string, [string, string][]>();
    groups.set('Mouse', [
      ['Right-drag', 'Rotate'], ['Space + drag  /  middle-drag', 'Pan'], ['Scroll', 'Zoom'], ['Alt + click', 'Pick colour'],
      ['Shift  /  Alt + Shift', 'Add / remove selection'], ['Arrows, PgUp / PgDn', 'Nudge paste'], ['Esc', 'Cancel'],
    ]);
    for (const a of KEY_ACTIONS) {
      const k = this.keymap.keysOf(a.id).map(prettyCombo).join('  /  ');
      if (!k) continue;
      if (!groups.has(a.group)) groups.set(a.group, []);
      groups.get(a.group)!.push([k, a.label]);
    }
    modal<void>('Shortcuts', () => h('div', { class: 'modal-body shortcuts' },
      ...[...groups].map(([g, rows]) => h('div', { class: 'sc-group' }, h('h4', null, g),
        ...rows.map(([k, d]) => h('div', { class: 'sc-row' }, h('kbd', null, k), h('span', null, d))))),
      h('p', { class: 'note' }, 'Change keys in Settings.'),
    ), true);
  }

  private async about() {
    const v = await this.api.version();
    modal<void>('About', () => h('div', { class: 'modal-body' },
      h('p', null, h('b', null, `Voxelsmith ${v}`)),
      h('p', null, 'A voxel editor with no size limits, unlimited undo, autosave and simple copy & paste.'),
      h('p', { class: 'note' }, 'Opens and saves .vox files. Exports .glb, .obj, .ply and .png. Imports and exports palettes as PNG, GPL, HEX, ASE, JSON and TXT.'),
    ));
  }

  private error(msg: string, err: unknown) {
    console.error(err);
    ask({ type: 'error', title: 'Error', message: msg, detail: err instanceof Error ? err.message : String(err), buttons: ['OK'] });
  }

  // ================================================================ misc actions
  undo() {
    if (this.ed.busy) { this.ed.escape(); return; }
    this.doc.undo();
  }
  redo() {
    if (this.ed.busy) return;
    this.doc.redo();
  }
  frame() {
    this.vp.frameBox(this.doc.objects.length > 1 ? this.doc.merged().bounds() : this.doc.bounds.box() ?? this.doc.grid.bounds());
  }
  toggleOrtho() {
    this.setOrtho(!this.vp.cam.orthographic);
  }
  setOrtho(on: boolean) {
    this.vp.cam.orthographic = on;
    this.vp.cam.markChanged();
    this.el.orthoBtn.classList.toggle('on', on);
    this.el.perspBtn.classList.toggle('on', !on);
  }
  toggleGrid() {
    this.settings.showGrid = !this.settings.showGrid;
    this.saveSettings();
    this.applySettings();
  }

  private saveSettings() {
    localStorage.setItem('settings', JSON.stringify(this.settings));
    this.applySettings();
  }
  private applySettings() {
    if (!this.vp) return;
    this.vp.cam.preset = this.settings.mousePreset;
    this.vp.cam.invertY = this.settings.invertY;
    this.vp.showGrid = this.settings.showGrid;
    this.el.gridBtn?.classList.toggle('on', this.settings.showGrid);
    this.el.perspBtn?.classList.toggle('on', !this.vp.cam.orthographic);
    this.api.setZoom(this.settings.uiScale);
    this.vp.rebuildGrid();
    if (this.ed) this.ed.xraySelect = this.settings.xraySelect;
    this.vp.seeThroughGlass = this.settings.seeThroughGlass;
    if (this.vp.updateGlass()) this.doc.markAllDirty();
  }

  // ================================================================ keyboard
  private bindKeys() {
    const setSpace = (on: boolean) => {
      this.vp.cam.spaceHeld = on;
      this.el.canvas.classList.toggle('grab', on);
    };
    window.addEventListener('keyup', (e) => { if (e.code === 'Space') setSpace(false); });
    window.addEventListener('blur', () => setSpace(false));
    window.addEventListener('keydown', (e) => {
      if (e.code === 'Space' && !(e.target as HTMLElement).closest('input, textarea, select, button, .modal')) {
        setSpace(true);
        e.preventDefault();
        return;
      }
      const t = e.target as HTMLElement;
      if (t.closest('input, textarea, select, .modal')) return;
      if (document.querySelector('.modal-back')) return;
      if (this.projKey(e)) return;
      const mod = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();
      const ed = this.ed;
      let handled = true;

      // floating paste controls take priority
      if (ed.floating && !mod) {
        const { right, forward } = ed.cameraAxes();
        const neg = (v: Vec3): Vec3 => [-v[0], -v[1], -v[2]];
        switch (e.key) {
          case 'ArrowLeft': ed.nudge(neg(right)); break;
          case 'ArrowRight': ed.nudge(right); break;
          case 'ArrowUp': ed.nudge(forward); break;
          case 'ArrowDown': ed.nudge(neg(forward)); break;
          case 'PageUp': ed.nudge([0, 1, 0]); break;
          case 'PageDown': ed.nudge([0, -1, 0]); break;
          case 'Enter': ed.commitFloat(); break;
          case 'Escape': ed.cancelFloat(); break;
          default:
            if (k === 'r') ed.rotateFloat(e.shiftKey ? 0 : 1);
            else if (k === 'g') ed.setFollow(true);
            else handled = false;
        }
        if (handled) { e.preventDefault(); return; }
        handled = true;
      }
      if (ed.floating && mod && k === 'r') { ed.rotateFloat(2); e.preventDefault(); return; }

      // keymap (rebindable in Settings)
      const combo = comboOf(e);
      const id = combo ? this.keymap.actionFor(combo) : undefined;
      if (id) { this.runAction(id); e.preventDefault(); return; }
      switch (e.key) {
        case 'Escape': ed.escape(); closeMenus(); break;
        case 'Enter': ed.enter(); break;
        default: handled = false;
      }
      if (handled) e.preventDefault();
    });
  }

  runAction(id: string) {
    const ed = this.ed, cam = this.vp.cam;
    const ui = (d: number) => { this.settings.uiScale = Math.min(2, Math.max(0.75, +(this.settings.uiScale + d).toFixed(3))); this.saveSettings(); };
    const acts: Record<string, () => void> = {
      new: () => this.newDoc(), open: () => this.open(), save: () => this.save(), saveAs: () => this.saveAs(),
      export: () => this.exportDialog(), settings: () => this.settingsDialog(), quit: () => this.requestClose(),
      undo: () => this.undo(), redo: () => this.redo(), copy: () => ed.copy(), cut: () => ed.cut(),
      paste: () => ed.paste(), pasteInPlace: () => ed.paste(true),
      full: () => this.opFull(), fill: () => this.opPaintAll(), clear: () => this.opClear(),
      selectAll: () => ed.selectAll(), selectNone: () => ed.selectNone(), selectInvert: () => ed.invertSelection(),
      attach: () => ed.setAction('add'), erase: () => ed.setAction('erase'), paint: () => ed.setAction('paint'), select: () => ed.setTool('select'),
      brushVoxel: () => ed.setBrush('voxel'), brushFace: () => ed.setBrush('face'), brushBox: () => ed.setBrush('box'),
      brushLine: () => ed.setBrush('line'), brushFill: () => ed.setBrush('fill'),
      brushCircle: () => ed.setBrush('circle'), brushSphere: () => ed.setBrush('sphere'), hollow: () => ed.toggleHollow(),
      mirrorX: () => ed.toggleMirror(0), mirrorY: () => ed.toggleMirror(1), mirrorZ: () => ed.toggleMirror(2),
      colorPrev: () => ed.setColor(ed.color - 1), colorNext: () => ed.setColor(ed.color + 1),
      frame: () => this.frame(), zoomIn: () => cam.zoomBy(0.85), zoomOut: () => cam.zoomBy(1 / 0.85),
      panLeft: () => cam.panBy(-60, 0), panRight: () => cam.panBy(60, 0), panUp: () => cam.panBy(0, -60), panDown: () => cam.panBy(0, 60),
      viewFront: () => cam.view('front'), viewBack: () => cam.view('back'), viewRight: () => cam.view('right'), viewLeft: () => cam.view('left'),
      viewTop: () => cam.view('top'), viewBottom: () => cam.view('bottom'), viewIso: () => cam.view('iso'), ortho: () => this.toggleOrtho(),
      grid: () => this.toggleGrid(), mode: () => this.setMode(this.mode === 'model' ? 'render' : 'model'),
      fullscreen: () => this.api.toggleFullscreen(), uiBigger: () => ui(0.125), uiSmaller: () => ui(-0.125),
      shortcuts: () => this.shortcutsDialog(),
    };
    acts[id]?.();
  }
}

function identityMap() {
  const m = new Uint8Array(256);
  for (let i = 0; i < 256; i++) m[i] = i;
  return m;
}

/** Stored sparsely: only colours whose material isn't the default. */
function materialsTo(m: Material[]) {
  const out: Record<number, Material> = {};
  m.forEach((x, i) => { if (!sameMaterial(x, DEFAULT_MATERIAL)) out[i] = x; });
  return out;
}
function materialsFrom(extra?: Record<string, unknown>): Material[] | undefined {
  const raw = extra?.materials as Record<string, Material> | undefined;
  if (!raw) return undefined;
  const m = defaultMaterials();
  for (const [k, v] of Object.entries(raw)) if (+k > 0 && +k < 256) m[+k] = { ...DEFAULT_MATERIAL, ...v };
  return m;
}

/** Object voxels as base64 of [x,y,z,colour] int32s (for the native format's extra data). */
function packGrid(g: VoxelGrid): string {
  const a = new Int32Array(g.count * 4);
  let i = 0;
  g.forEach((x, y, z, v) => { a[i++] = x; a[i++] = y; a[i++] = z; a[i++] = v; });
  const b = new Uint8Array(a.buffer);
  let s = '';
  for (let k = 0; k < b.length; k += 0x8000) s += String.fromCharCode(...b.subarray(k, k + 0x8000));
  return btoa(s);
}
function objectsFrom(extra?: Record<string, unknown>): VoxObject[] | undefined {
  const raw = extra?.objects as { name: string; visible: boolean; d: string }[] | undefined;
  if (!Array.isArray(raw) || raw.length < 2) return undefined;
  return raw.map((o) => {
    const bin = atob(o.d), b = new Uint8Array(bin.length);
    for (let k = 0; k < bin.length; k++) b[k] = bin.charCodeAt(k);
    const a = new Int32Array(b.buffer), g = new VoxelGrid();
    for (let k = 0; k + 3 < a.length; k += 4) g.set(a[k], a[k + 1], a[k + 2], a[k + 3]);
    return { name: o.name ?? '', visible: o.visible !== false, grid: g };
  });
}
