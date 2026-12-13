import type { Api } from '../../electron/preload';
import { VoxDocument, sceneForSave, type CamState, type Layer } from '../core/Document';
import { PALETTE_PRESETS } from '../core/PalettePresets';
import { defaultPalette, luminance, Palette, rgbToHsv, toHex } from '../core/Palette';
import { VoxelGrid, type Vec3 } from '../core/VoxelGrid';
import { DEFAULT_MATERIAL, defaultMaterials, sameMaterial, type Material, type MatType, type RenderSettings } from '../core/Materials';
import { DEFAULT_EXPORT, exportGLB, exportOBJ, exportPLY, type MeshExportOptions } from '../io/mesh-export';
import { isProject, readProject, writeProject } from '../io/native';
import { detectFormat, exportPalette, importPalette, PALETTE_FORMATS, type PaletteFormat } from '../io/palette-io';
import { readVox, writeVox, writeVoxScene, type VoxObject, type VoxLayer } from '../io/vox';
import { cubesOBJ, image2D, isoPixel, pointsPLY, slicesPNG, smoothOBJ, writeQB, writeSchematic, writeXRAW } from '../io/extra-export';
import { BUILTIN_SHADERS, parseShader, runShader, type ShaderDef } from '../core/Shaders';
import * as THREE from 'three';
import * as GEN from '../core/Generators';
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
  edges: boolean;
  wire: boolean;
  shadows: boolean;
  showBounds: boolean;
}
const DEFAULT_SETTINGS: Settings = { mousePreset: 'default', autosaveSec: 60, showGrid: true, xraySelect: true, invertY: false, keys: {}, seeThroughGlass: false, edges: false, wire: false, shadows: false, showBounds: true, uiScale: window.screen.width >= 2300 ? 1.3 : window.screen.width >= 1800 ? 1.15 : 1 };

const MODEL_FILTERS = [
  { name: 'Voxel models', extensions: ['vox', 'vsmith', 'qb', 'xraw', 'schematic', 'schem'] },
  { name: 'Voxelsmith project', extensions: ['vsmith'] },
  { name: 'VOX model', extensions: ['vox'] },
  { name: 'Qubicle, XRAW, Minecraft schematic', extensions: ['qb', 'xraw', 'schematic', 'schem'] },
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
    cols: { pal: ['palette', 'colour'], tools: ['tools', 'material'], edit: ['edit', 'anim', 'light', 'lens', 'effects', 'output'], right: ['projects', 'objects', 'layers', 'history'] },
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
    this.vp.onCameraChange = () => { nav.draw(); if (this.pt) { this.pt.focusTarget.copy(this.vp.cam.target); this.pt.reset(); } };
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
  /** keys held for camera drags: X focus click, Z zoom drag, K orbit drag */
  private held = new Set<string>();

  private buildPanels() {
    const D = this.dock;
    // ---- palette
    this.el.palGrid = h('div', { class: 'pal-grid', role: 'listbox', 'aria-label': 'Palette' });
    for (let i = 1; i < 256; i++) {
      const sw = h('button', { class: 'sw', 'data-i': i, draggable: true, title: '' });
      sw.addEventListener('click', (e) => {
        // Ctrl: add/remove from the colour set scripts use; Shift: a run of colours
        if (e.ctrlKey || e.metaKey) {
          if (!this.colorSels.length) this.colorSels = [this.ed.color];
          const k = this.colorSels.indexOf(i);
          if (k >= 0) this.colorSels.splice(k, 1); else this.colorSels.push(i);
          this.ed.onChange();
          return;
        }
        if (e.shiftKey) {
          const a = Math.min(i, this.ed.color), b = Math.max(i, this.ed.color);
          this.colorSels = Array.from({ length: b - a + 1 }, (_, k) => a + k);
          this.ed.onChange();
          return;
        }
        this.colorSels = [];
        this.ed.setColor(i);
      });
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
      [['voxel', 'Voxel', ICONS.voxel, this.keymap.label('brushVoxel')], ['box', 'Box', ICONS.box, this.keymap.label('brushBox')], ['line', 'Line', ICONS.line, this.keymap.label('brushLine')], ['face', 'Face', ICONS.face, this.keymap.label('brushFace')], ['fill', 'Fill', ICONS.fill, this.keymap.label('brushFill')], ['circle', 'Circle / cylinder', ICONS.circle, this.keymap.label('brushCircle')], ['sphere', 'Sphere', ICONS.sphere, this.keymap.label('brushSphere')], ['pattern', 'Pattern (stamps what you copied)', ICONS.pattern, this.keymap.label('brushPattern')]],
      () => (this.ed.tool === 'brush' ? this.ed.brush : null), (v) => this.ed.setBrush(v), 'icons',
    );
    const hollowBtn = h('button', { 'data-v': 'hollow', title: `Hollow circles, cylinders and spheres  (${this.keymap.label('hollow')})`, onclick: () => this.ed.toggleHollow() }, icon(ICONS.hollow), h('span', null, 'Hollow'));
    brush.el.append(hollowBtn);
    const centerBtn = h('button', { 'data-v': 'center', title: `Box grows from the first click both ways  (${this.keymap.label('fromCenter')})`, onclick: () => this.runAction('fromCenter') }, icon(ICONS.center), h('span', null, 'Centre'));
    brush.el.append(centerBtn);
    const modeBtns = (['add', 'erase', 'paint'] as Action[]).map((a) =>
      h('button', { 'data-v': a, title: `${{ add: 'Attach', erase: 'Erase', paint: 'Paint' }[a]}  (${this.keymap.label({ add: 'attach', erase: 'erase', paint: 'paint' }[a])})`, onclick: () => this.ed.setAction(a) },
        { add: 'Attach', erase: 'Erase', paint: 'Paint' }[a]));
    const other = this.tiles<'select' | 'pick' | 'object'>(
      [['select', 'Select', ICONS.select, this.keymap.label('select')], ['pick', 'Pick colour', ICONS.pick, 'Alt+click'], ['object', 'Object mode: click and drag whole objects', ICONS.world, this.keymap.label('objectMode')]],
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
      centerBtn.classList.toggle('on', this.ed.fromCenter);
      centerBtn.style.display = this.ed.tool === 'brush' && this.ed.brush === 'box' ? '' : 'none';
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
          eb('Resize', 'Scale to any size', () => this.resizeDialog()),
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
        h('button', { class: 'icon-btn', title: 'Instance: linked copy that changes with the original', onclick: () => this.doc.instanceObject() }, icon(ICONS.link)),
        h('button', { class: 'icon-btn', title: 'Delete object', onclick: () => this.deletePickedObjects() }, icon(ICONS.trash)),
      ],
    });

    // ---- layers
    this.el.layerList = h('div', { class: 'obj-list layer-list', role: 'list' });
    D.add({
      id: 'layers', title: 'Layers', mode: 'model', body: this.el.layerList,
      actions: [h('button', { class: 'icon-btn', title: 'New layer', onclick: () => { this.doc.currentLayer = this.doc.addLayer(); this.renderLayers(); } }, icon(ICONS.add))],
    });

    // ---- animation
    this.el.anim = h('div', { class: 'anim' });
    D.add({ id: 'anim', title: 'Animation', mode: 'model', body: this.el.anim });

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
          // Ctrl+click: focus the lens on that point
          this.pt.canvas.addEventListener('pointerdown', (e) => {
            if (!(e.ctrlKey || e.metaKey) || e.button !== 0) return;
            const r = this.pt!.canvas.getBoundingClientRect();
            const ndc = new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
            const rc = new THREE.Raycaster();
            rc.setFromCamera(ndc, this.vp.cam.camera);
            const hit = this.vp.castRay(rc.ray, this.doc.merged());
            if (!hit) return;
            const p = new THREE.Vector3(hit.pos[0] + 0.5, hit.pos[1] + 0.5, hit.pos[2] + 0.5);
            const camPos = new THREE.Vector3().setFromMatrixPosition(this.vp.cam.camera.matrixWorld);
            this.doc.setRender({ focus: +camPos.distanceTo(p).toFixed(1) });
            this.renderRenderPanels();
            e.preventDefault(); e.stopPropagation();
          }, true);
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
    pt.focusTarget.copy(this.vp.cam.target);
    this.ensureEnvironment();
    pt.reset();
  }

  /** Load the HDR sky image named in the render settings, if it is not loaded yet. */
  private async ensureEnvironment() {
    const pt = this.pt, r = this.doc.render;
    if (!pt || r.env !== 'hdri' || !r.envPath || pt.environmentKey === r.envPath) return;
    try {
      const { readHDR } = await import('../io/hdr');
      const f = await this.api.readFile(r.envPath);
      pt.setEnvironment(readHDR(f.data), r.envPath);
    } catch (err) {
      pt.setEnvironment(null, r.envPath);
      toast(`Could not load sky image: ${(err as Error).message}`);
    }
  }

  private async chooseEnvironment() {
    const f = await this.api.openFile([{ name: 'HDR image', extensions: ['hdr'] }], 'Sky image', await this.magicaDir('ibl'));
    if (!f) return;
    this.doc.setRender({ env: 'hdri', envPath: f.path });
    this.ensureEnvironment();
    this.renderRenderPanels();
  }

  /** a sub-folder of a local MagicaVoxel install, if one is found */
  private magicaCache = new Map<string, string | undefined>();
  private async magicaDir(sub: string): Promise<string | undefined> {
    if (!this.magicaCache.has(sub)) this.magicaCache.set(sub, (await this.api.magicaDir(sub).catch(() => null)) ?? undefined);
    return this.magicaCache.get(sub);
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
    const types: [MatType, string][] = [['diffuse', 'Diffuse'], ['metal', 'Metal'], ['glass', 'Glass'], ['emit', 'Emit'], ['plastic', 'Plastic'], ['cloud', 'Cloud']];
    const M = () => this.doc.materials[this.ed.color];
    const putM = (patch: Partial<Material>) => this.doc.setMaterial(this.ed.color, { ...M(), ...patch });
    const typeBtns = types.map(([t, l]) => h('button', { 'data-v': t, onclick: () => { putM({ type: t }); this.doc.sealMaterialEdit(); } }, l));
    const rough = slider('Rough', 0, 1, 0.01, () => M().rough, (v) => putM({ rough: v }), (v) => v.toFixed(2));
    const ior = slider('IOR', 1, 2.5, 0.01, () => M().ior, (v) => putM({ ior: v }), (v) => v.toFixed(2));
    const emit = slider('Power', 0, 20, 0.1, () => M().emit, (v) => putM({ emit: v }), (v) => v.toFixed(1));
    const spec = slider('Shine', 0, 1, 0.01, () => M().spec, (v) => putM({ spec: v }), (v) => v.toFixed(2));
    const metal = slider('Metal', 0, 1, 0.01, () => M().metal, (v) => putM({ metal: v }), (v) => v.toFixed(2));
    const trans = slider('Clear', 0, 1, 0.01, () => M().trans, (v) => putM({ trans: v }), (v) => v.toFixed(2));
    const dens = slider('Density', 0, 1, 0.01, () => M().density, (v) => putM({ density: v }), (v) => v.toFixed(2));
    const mediaSel = h('select', { onchange: (e: Event) => { putM({ media: (e.target as HTMLSelectElement).value as Material['media'] }); this.doc.sealMaterialEdit(); } },
      h('option', { value: 'scatter' }, 'Cloud'), h('option', { value: 'absorb' }, 'Dark smoke'), h('option', { value: 'emit' }, 'Fire / glow'));
    const media = h('label', { class: 'rrow' }, h('span', { class: 'rl' }, 'Kind'), mediaSel);
    const glow = slider('Glow', 0, 20, 0.1, () => M().emit, (v) => putM({ emit: v }), (v) => v.toFixed(1));
    this.el.matIdx = h('div', { class: 'mat-idx' });
    D.add({
      id: 'material', title: 'Material', mode: 'render',
      body: h('div', { class: 'rpanel' },
        h('div', { class: 'mat-head' }, this.el.matIdx,
          h('button', { class: 'icon-btn', title: `Copy material (${MOD}+C)`, onclick: () => this.runAction('mtlCopy') }, icon(ICONS.copy)),
          h('button', { class: 'icon-btn', title: `Paste material (${MOD}+V)`, onclick: () => this.runAction('mtlPaste') }, icon(ICONS.paste)),
          h('button', { class: 'icon-btn', title: `Reset material (${this.keymap.label('mtlReset')})`, onclick: () => this.runAction('mtlReset') }, icon(ICONS.undo))),
        h('div', { class: 'g2' }, ...typeBtns), rough, metal, spec, ior, trans, emit, media, dens, glow),
    });
    this.renderSyncers.push(() => {
      const m = M();
      typeBtns.forEach((b) => b.classList.toggle('on', b.dataset.v === m.type));
      rough.style.display = m.type === 'metal' || m.type === 'glass' || m.type === 'plastic' ? '' : 'none';
      ior.style.display = m.type === 'glass' ? '' : 'none';
      trans.style.display = m.type === 'glass' ? '' : 'none';
      emit.style.display = m.type === 'emit' ? '' : 'none';
      metal.style.display = m.type === 'metal' ? '' : 'none';
      spec.style.display = m.type === 'plastic' ? '' : 'none';
      dens.style.display = m.type === 'cloud' ? '' : 'none';
      media.style.display = m.type === 'cloud' ? '' : 'none';
      mediaSel.value = m.media ?? 'scatter';
      glow.style.display = m.type === 'cloud' && m.media === 'emit' ? '' : 'none';
      this.el.matIdx.innerHTML = '';
      this.el.matIdx.append(h('span', { class: 'dot', style: { background: toHex(this.doc.palette.get(this.ed.color)) } }), `#${this.ed.color}`);
    });

    // ---- light
    const check = (label: string, get: () => boolean, put: (v: boolean) => void) => {
      const inp = h('input', { type: 'checkbox', onchange: (e: Event) => put((e.target as HTMLInputElement).checked) });
      this.renderSyncers.push(() => { inp.checked = get(); });
      return h('label', { class: 'rrow' }, h('span', { class: 'rl' }, label), inp);
    };
    const pick = <K extends string>(label: string, opts: [K, string][], get: () => K, put: (v: K) => void) => {
      const sel = h('select', { onchange: (e: Event) => put((e.target as HTMLSelectElement).value as K) }, ...opts.map(([v, l]) => h('option', { value: v }, l)));
      this.renderSyncers.push(() => { sel.value = get(); });
      return h('label', { class: 'rrow' }, h('span', { class: 'rl' }, label), sel);
    };
    const ground = h('input', { type: 'checkbox', onchange: (e: Event) => set({ ground: (e.target as HTMLInputElement).checked }) });
    this.renderSyncers.push(() => { ground.checked = R().ground; });
    const envName = h('span', { class: 'rv env-name' });
    this.renderSyncers.push(() => { envName.textContent = R().envPath.split(/[\\/]/).pop() || '—'; envName.title = R().envPath; });
    const envRow = h('div', { class: 'rrow' }, h('span', { class: 'rl' }, 'Image'),
      h('button', { class: 'small', onclick: () => this.chooseEnvironment() }, 'Load…'), envName);
    const envGrad = [color('Top', () => R().skyTop, (v) => set({ skyTop: v })), color('Bottom', () => R().skyBottom, (v) => set({ skyBottom: v }))];
    const envImg = [envRow, slider('Turn', 0, 360, 1, () => R().envRotation, (v) => set({ envRotation: v }), (v) => `${v}°`)];
    const envK = slider('Bright', 0, 4, 0.05, () => R().envIntensity, (v) => set({ envIntensity: v }), (v) => v.toFixed(2));
    this.renderSyncers.push(() => {
      for (const e of envGrad) e.style.display = R().env === 'gradient' ? '' : 'none';
      for (const e of envImg) e.style.display = R().env === 'hdri' ? '' : 'none';
      envK.style.display = R().env === 'gradient' ? 'none' : '';
    });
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
        pick('Type', [['gradient', 'Gradient'], ['atmosphere', 'Atmosphere'], ['hdri', 'HDR image']], () => R().env, (v) => { set({ env: v }); this.ensureEnvironment(); }),
        slider('Power', 0, 3, 0.05, () => R().skyIntensity, (v) => set({ skyIntensity: v }), (v) => v.toFixed(2)),
        ...envGrad, ...envImg, envK,
        h('div', { class: 'esec-t' }, 'Fog'),
        slider('Amount', 0, 1, 0.01, () => R().fog, (v) => set({ fog: v }), (v) => v.toFixed(2)),
        color('Colour', () => R().fogColor, (v) => set({ fogColor: v })),
        h('div', { class: 'esec-t' }, 'Ground'),
        h('label', { class: 'rrow' }, h('span', { class: 'rl' }, 'Show'), ground),
        check('Grid', () => R().groundGrid, (v) => set({ groundGrid: v })),
        color('Colour', () => R().groundColor, (v) => set({ groundColor: v })),
      ),
    });

    // ---- lens
    D.add({
      id: 'lens', title: 'Camera', mode: 'render',
      body: h('div', { class: 'rpanel' },
        slider('FOV', 0, 120, 1, () => R().fov, (v) => set({ fov: v }), (v) => (v ? `${v}°` : 'view')),
        slider('Blur', 0, 1, 0.01, () => R().aperture, (v) => set({ aperture: v }), (v) => (v ? v.toFixed(2) : 'off')),
        slider('Focus', 0, 400, 0.5, () => R().focus, (v) => set({ focus: v }), (v) => (v ? v.toFixed(1) : 'centre')),
        h('div', { class: 'rhint' }, 'Focus: Ctrl+click the model'),
      ),
    });

    // ---- effects
    D.add({
      id: 'effects', title: 'Effects', mode: 'render',
      body: h('div', { class: 'rpanel' },
        slider('Bloom', 0, 2, 0.01, () => R().bloom, (v) => set({ bloom: v }), (v) => v.toFixed(2)),
        slider('Thresh', 0, 4, 0.05, () => R().bloomThreshold, (v) => set({ bloomThreshold: v }), (v) => v.toFixed(2)),
        slider('Radius', 1, 32, 1, () => R().bloomRadius, (v) => set({ bloomRadius: v })),
        pick('Tone', [['aces', 'ACES'], ['filmic', 'Filmic'], ['linear', 'Linear']], () => R().tone, (v) => set({ tone: v })),
        slider('Colour', 0, 2, 0.01, () => R().saturation, (v) => set({ saturation: v }), (v) => v.toFixed(2)),
        slider('Denoise', 0, 1, 0.01, () => R().denoise, (v) => set({ denoise: v }), (v) => (v ? v.toFixed(2) : 'off')),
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
        pick('Pass', [['color', 'Picture'], ['depth', 'Depth'], ['normal', 'Normals']], () => R().pass ?? 'color', (v) => set({ pass: v })),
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
    if (q.has('objects') || q.has('file') || q.has('voxels')) { this.renderObjects(); this.renderLayers(); this.renderAnim(); }
    if (q.has('objects')) { this.ptVoxDirty = true; this.renderStatus(); this.vp.updateBounds(); this.renderSize(); this.vp.updateSelection(); if (this.mode === 'render') this.syncTracer(); }
    if (q.has('file')) this.renderTitle();
    if (q.has('editor') || q.has('palette') || q.has('selection') || q.has('materials')) this.renderEditorState();
    if (q.has('editor') || q.has('objects') || q.has('voxels') || q.has('file')) this.vp.setObjectHighlight(this.ed.tool === 'object' && this.mode === 'model' ? this.ed.pickedIds() : []);
    if (q.has('editor') || q.has('voxels')) this.renderStatus();
    if (q.has('editor') || q.has('materials') || q.has('render') || q.has('palette') || q.has('file')) this.renderRenderPanels();
    if (this.mode === 'render' && (q.has('voxels') || q.has('palette') || q.has('materials') || q.has('render') || q.has('file'))) this.syncTracer();
  }

  private collapsedGroups = new Set<string>();
  private renderObjects() {
    const list = this.el.objList;
    if (!list) return;
    const doc = this.doc, objs = doc.objects, act = doc.active, sel = this.ed.objSelection;
    for (const id of [...sel]) if (!objs.some((o) => o.id === id)) sel.delete(id);
    const rows: HTMLElement[] = [];
    // each group shows once, where its first part is, with all its parts under it
    const order: number[] = [];
    const done = new Set<string>();
    objs.forEach((o, i) => {
      const g = o.group ?? '';
      if (!g) { order.push(i); return; }
      if (done.has(g)) return;
      done.add(g);
      order.push(-1 - i);
      objs.forEach((p, k) => { if ((p.group ?? '') === g) order.push(k); });
    });
    order.forEach((i) => {
      if (i < 0) { rows.push(this.groupRow(objs[-1 - i].group!)); return; }
      const o = objs[i];
      const g = o.group ?? '';
      if (g && this.collapsedGroups.has(g)) return;
      const shown = doc.isShown(o), locked = doc.isLocked(o);
      const eye = h('button', { class: 'obj-eye' + (o.visible ? '' : ' off'), title: o.visible ? 'Hide' : 'Show', onclick: (e: Event) => { e.stopPropagation(); doc.setVisible(i, !o.visible); } }, o.visible ? '●' : '○');
      const lay = doc.layer(o.layer);
      const badges: HTMLElement[] = [];
      if (o.instanceOf !== undefined) badges.push(h('span', { class: 'obj-badge', title: `Linked copy of "${objs.find((x) => x.id === o.instanceOf)?.name ?? '?'}": edits change both` }, icon(ICONS.link)));
      if (o.frames) badges.push(h('span', { class: 'obj-badge txt', title: `${o.frames.length} animation frames` }, `${o.frames.length}f`));
      if (locked) badges.push(h('span', { class: 'obj-badge', title: 'Layer is locked' }, icon(ICONS.lock)));
      const dot = h('span', { class: 'layer-dot', title: `Layer: ${lay?.attrs._name ?? o.layer ?? 0}`, style: `background: rgb(${(lay?.attrs._color ?? '150 150 150').split(' ').join(',')})` });
      const row = h('div', {
        class: 'obj-row' + (i === act ? ' on' : '') + (sel.has(o.id) && i !== act ? ' sel' : '') + (shown ? '' : ' dim') + (g ? ' in-group' : ''), role: 'listitem', tabindex: '0',
        title: `${o.grid.count.toLocaleString()} voxels · double-click to rename · Ctrl/Shift+click: select several`,
        onclick: (e: MouseEvent) => {
          if (e.ctrlKey || e.metaKey || e.shiftKey) {
            if (!sel.size) sel.add(doc.activeObject.id);
            if (sel.has(o.id) && sel.size > 1) sel.delete(o.id); else sel.add(o.id);
            this.renderObjects();
            return;
          }
          this.ed.objSelection = new Set([o.id]);
          if (i === act) this.renderObjects(); else doc.setActive(i);
        },
        ondblclick: () => this.renameObjectPrompt(i),
        oncontextmenu: (e: MouseEvent) => { e.preventDefault(); if (!sel.has(o.id)) { this.ed.objSelection = new Set([o.id]); } doc.setActive(i); this.objectMenu(e, i); },
        onkeydown: (e: KeyboardEvent) => { if (e.key === 'F2') { e.preventDefault(); this.renameObjectPrompt(i); } else if (e.key === 'Delete') { e.preventDefault(); e.stopPropagation(); if (sel.has(o.id)) this.deletePickedObjects(); else doc.deleteObject(i); } },
      }, eye, dot, h('span', { class: 'obj-name' }, o.name || (objs.length > 1 ? `obj ${i + 1}` : 'Model')), ...badges, h('span', { class: 'obj-count' }, o.grid.count.toLocaleString()));
      rows.push(row);
    });
    list.replaceChildren(...rows);
    // keep the part being edited in view
    if (this.lastActiveShown !== doc.activeObject.id) {
      this.lastActiveShown = doc.activeObject.id;
      (list.querySelector('.obj-row.on') as HTMLElement | null)?.scrollIntoView({ block: 'nearest' });
    }
  }
  private lastActiveShown = -1;

  private groupRow(g: string) {
    const doc = this.doc;
    const members = doc.objects.filter((o) => (o.group ?? '') === g);
    const anyVisible = members.some((o) => o.visible);
    const open = !this.collapsedGroups.has(g);
    const selectAll = () => {
      this.ed.objSelection = new Set(members.map((o) => o.id));
      const first = doc.objects.indexOf(members[0]);
      if (members.includes(doc.activeObject)) this.renderObjects(); else doc.setActive(first);
    };
    return h('div', {
      class: 'obj-row grp-row', title: 'Click: select the whole group · double-click: rename',
      onclick: selectAll,
      ondblclick: async () => { const n = await promptText('Rename group', g, 'Rename'); if (n && n.trim() && n.trim() !== g) doc.setGroup(members.map((o) => o.id), n.trim()); },
      oncontextmenu: (e: MouseEvent) => {
        e.preventDefault();
        selectAll();
        showMenu([
          { label: 'Ungroup', action: () => doc.setGroup(members.map((o) => o.id), undefined) },
          { label: anyVisible ? 'Hide group' : 'Show group', action: () => members.forEach((o) => doc.setVisible(doc.objects.indexOf(o), !anyVisible)) },
          { label: 'Duplicate group', action: () => this.duplicateGroup(g) },
        ], e.clientX, e.clientY);
      },
    },
    h('button', { class: 'obj-eye grp-toggle', title: open ? 'Collapse' : 'Expand', onclick: (e: Event) => { e.stopPropagation(); if (open) this.collapsedGroups.add(g); else this.collapsedGroups.delete(g); this.renderObjects(); } }, open ? '▾' : '▸'),
    h('button', { class: 'obj-eye' + (anyVisible ? '' : ' off'), title: anyVisible ? 'Hide group' : 'Show group', onclick: (e: Event) => { e.stopPropagation(); members.forEach((o) => doc.setVisible(doc.objects.indexOf(o), !anyVisible)); } }, anyVisible ? '●' : '○'),
    icon(ICONS.grp),
    h('span', { class: 'obj-name' }, g),
    h('span', { class: 'obj-count' }, String(members.length)));
  }

  private duplicateGroup(g: string) {
    const doc = this.doc;
    const members = doc.objects.filter((o) => (o.group ?? '') === g);
    const name = doc.uniqueName(g);
    const before = doc.objects.length;
    for (const o of members) doc.duplicateObject(doc.objects.indexOf(o));
    const made = doc.objects.slice().filter((o) => !members.includes(o) && o.group === g).slice(-(doc.objects.length - before));
    doc.setGroup(made.map((o) => o.id), name);
  }

  private selectedObjectIds() {
    const sel = this.ed.objSelection;
    return sel.size ? [...sel] : [this.doc.activeObject.id];
  }

  private async groupPrompt() {
    const ids = this.selectedObjectIds();
    const cur = this.doc.activeObject.group;
    const n = await promptText(ids.length > 1 ? `Group ${ids.length} objects` : 'Put object in group', cur ?? 'group', 'Group');
    if (n !== null && n.trim()) this.doc.setGroup(ids, n.trim());
  }

  private renderLayers() {
    const list = this.el.layerList;
    if (!list) return;
    const doc = this.doc;
    list.replaceChildren(...doc.layers.map((l) => {
      const hidden = doc.layerHidden(l.id), locked = doc.layerLocked(l.id);
      const n = doc.objects.filter((o) => (o.layer ?? 0) === l.id).length;
      return h('div', {
        class: 'obj-row' + (l.id === doc.currentLayer ? ' on' : '') + (hidden ? ' dim' : ''),
        title: 'Click: new objects go on this layer · double-click: rename · right-click: more',
        onclick: () => { doc.currentLayer = l.id; this.renderLayers(); },
        ondblclick: async () => { const t = await promptText('Rename layer', l.attrs._name ?? String(l.id), 'Rename'); if (t !== null) doc.renameLayer(l.id, t.trim()); },
        oncontextmenu: (e: MouseEvent) => {
          e.preventDefault();
          showMenu([
            { label: 'Move selected objects here', action: () => doc.setObjectsLayer(this.selectedObjectIds(), l.id) },
            { label: 'Select objects on this layer', enabled: () => n > 0, action: () => { const m = doc.objects.filter((o) => (o.layer ?? 0) === l.id); this.ed.objSelection = new Set(m.map((o) => o.id)); doc.setActive(doc.objects.indexOf(m[0])); } },
            'sep',
            { label: hidden ? 'Show layer' : 'Hide layer', action: () => doc.setLayerHidden(l.id, !hidden) },
            { label: locked ? 'Unlock layer' : 'Lock layer', action: () => doc.setLayerLocked(l.id, !locked) },
          ], e.clientX, e.clientY);
        },
      },
      h('button', { class: 'obj-eye' + (hidden ? ' off' : ''), title: hidden ? 'Show layer' : 'Hide layer', onclick: (e: Event) => { e.stopPropagation(); doc.setLayerHidden(l.id, !hidden); } }, hidden ? '○' : '●'),
      h('button', { class: 'obj-eye' + (locked ? '' : ' off'), title: locked ? 'Unlock layer' : 'Lock layer (no editing)', onclick: (e: Event) => { e.stopPropagation(); doc.setLayerLocked(l.id, !locked); } }, icon(locked ? ICONS.lock : ICONS.unlock)),
      h('span', { class: 'layer-dot', style: `background: rgb(${(l.attrs._color ?? '150 150 150').split(' ').join(',')})` }),
      h('span', { class: 'obj-name' }, l.attrs._name || String(l.id)),
      h('span', { class: 'obj-count' }, n ? String(n) : ''));
    }));
  }

  // ---- animation
  private playTimer = 0;
  private fps = 8;
  private onion = false;
  private togglePlay() {
    if (this.playTimer) { clearInterval(this.playTimer); this.playTimer = 0; this.renderAnim(); return; }
    if (this.doc.frameCount < 2) { toast('Add frames first'); return; }
    this.playTimer = window.setInterval(() => this.doc.setFrame((this.doc.frame + 1) % this.doc.frameCount), 1000 / this.fps);
    this.renderAnim();
  }
  private renderAnim() {
    const el = this.el.anim;
    if (!el) return;
    const doc = this.doc, n = doc.frameCount, f = doc.frame;
    if (this.playTimer && n < 2) { clearInterval(this.playTimer); this.playTimer = 0; }
    const btn = (ico: string, title: string, fn: () => void, on = false) => h('button', { class: 'icon-btn' + (on ? ' on' : ''), title, onclick: fn }, icon(ico));
    const fps = h('input', { type: 'number', min: 1, max: 60, value: String(this.fps), class: 'fps', title: 'Frames per second' });
    fps.addEventListener('change', () => { this.fps = Math.max(1, Math.min(60, +fps.value || 8)); if (this.playTimer) { this.togglePlay(); this.togglePlay(); } });
    const strip = h('div', { class: 'frame-strip' }, ...Array.from({ length: n }, (_, i) =>
      h('button', { class: 'frame-chip' + (i === f ? ' on' : ''), title: `Frame ${i + 1}`, onclick: () => doc.setFrame(i) }, String(i + 1))));
    el.replaceChildren(
      h('div', { class: 'anim-bar' },
        btn(ICONS.left, `Previous frame (${this.keymap.label('framePrev')})`, () => doc.setFrame(f - 1 < 0 ? n - 1 : f - 1)),
        btn(this.playTimer ? ICONS.stop : ICONS.play, `Play / stop (${this.keymap.label('play')})`, () => this.togglePlay(), !!this.playTimer),
        btn(ICONS.right, `Next frame (${this.keymap.label('frameNext')})`, () => doc.setFrame((f + 1) % n)),
        btn(ICONS.add, `Add frame: copy of this one (${this.keymap.label('frameAdd')})`, () => doc.addFrame()),
        btn(ICONS.trash, 'Delete this frame', () => doc.deleteFrame()),
        fps, h('span', { class: 'fps-l' }, 'fps'),
      ),
      strip,
      h('div', { class: 'anim-bar' },
        h('button', { title: 'Move frame earlier', disabled: f === 0 ? '' : null, onclick: () => doc.moveFrame(f, f - 1) }, '◂ Move'),
        h('button', { title: 'Move frame later', disabled: f >= n - 1 ? '' : null, onclick: () => doc.moveFrame(f, f + 1) }, 'Move ▸'),
        h('label', { class: 'chk', title: 'Show the previous frame faintly' }, (() => { const c = h('input', { type: 'checkbox' }) as HTMLInputElement; c.checked = this.onion; c.onchange = () => { this.onion = c.checked; this.updateOnion(); }; return c; })(), 'Onion'),
        h('label', { class: 'chk', title: 'In object mode, moving objects changes only this frame and the ones after it' }, (() => { const c = h('input', { type: 'checkbox' }) as HTMLInputElement; c.checked = this.ed.animMove; c.onchange = () => { this.ed.animMove = c.checked; }; return c; })(), 'Key moves'),
      ),
    );
    this.updateOnion();
  }
  private updateOnion() {
    const doc = this.doc, o = doc.activeObject;
    if (!this.onion || !o?.frames || doc.frameCount < 2) { this.vp.setOnion(null); return; }
    const prev = o.frames[(doc.frame - 1 + o.frames.length) % o.frames.length];
    this.vp.setOnion(prev === o.grid ? null : prev);
  }

  // ---- cameras
  private saveCamera(n: number) {
    const c = this.vp.cam;
    this.doc.cameras[n - 1] = { yaw: c.yaw, pitch: c.pitch, dist: c.dist, target: [c.target.x, c.target.y, c.target.z], ortho: c.orthographic };
    this.doc.extraDirty = true;
    this.renderTitle();
    toast(`Camera ${n} saved`);
  }
  private loadCamera(n: number) {
    const s = this.doc.cameras[n - 1];
    if (!s) { toast(`Camera ${n} is empty: save it with ${this.keymap.label('camSave' + n)}`); return; }
    const c = this.vp.cam;
    c.finishAnimation();
    c.yaw = s.yaw; c.pitch = s.pitch; c.dist = s.dist; c.target.set(s.target[0], s.target[1], s.target[2]);
    this.setOrtho(s.ortho);
    c.markChanged();
  }

  // ---- generate
  private async generateDialog() {
    type F = { k: string; label: string; def: number; min?: number; max?: number; step?: number };
    const C = this.ed.color;
    const ops: Record<string, { label: string; note: string; fields: F[]; newObj?: boolean }> = {
      terrain: { label: 'Terrain', note: 'Hilly ground. Colours are palette numbers.', newObj: true, fields: [
        { k: 'w', label: 'Width', def: 48, min: 1 }, { k: 'd', label: 'Depth', def: 48, min: 1 }, { k: 'h', label: 'Max height', def: 12, min: 1 },
        { k: 'scale', label: 'Feature size', def: 16, min: 1 }, { k: 'seed', label: 'Seed', def: 1 },
        { k: 'top', label: 'Top colour', def: C, min: 1, max: 255 }, { k: 'mid', label: 'Middle colour', def: C, min: 1, max: 255 }, { k: 'bottom', label: 'Bottom colour', def: C, min: 1, max: 255 }] },
      scatter: { label: 'Scatter', note: 'Random voxels in the size box (or a 16³ box).', newObj: true, fields: [
        { k: 'density', label: 'Density %', def: 10, min: 0, max: 100 }, { k: 'color', label: 'Colour', def: C, min: 1, max: 255 }, { k: 'seed', label: 'Seed', def: 1 }] },
      smooth: { label: 'Smooth', note: 'Fills dents and removes lone bumps.', fields: [{ k: 'passes', label: 'Passes', def: 1, min: 1, max: 10 }] },
      grow: { label: 'Grow', note: 'Adds a layer around the surface in the colour underneath.', fields: [{ k: 'times', label: 'Layers', def: 1, min: 1, max: 20 }] },
      outline: { label: 'Outline', note: 'Adds a layer around the surface in one colour.', fields: [{ k: 'color', label: 'Colour', def: C, min: 1, max: 255 }, { k: 'times', label: 'Layers', def: 1, min: 1, max: 20 }] },
      shrink: { label: 'Shrink', note: 'Peels layers off the surface.', fields: [{ k: 'times', label: 'Layers', def: 1, min: 1, max: 20 }] },
      hollow: { label: 'Hollow', note: 'Removes the inside, keeps a shell.', fields: [{ k: 'thick', label: 'Wall thickness', def: 1, min: 1, max: 20 }] },
      fillInside: { label: 'Fill inside', note: 'Fills empty space fully closed in by the model.', fields: [{ k: 'color', label: 'Colour', def: C, min: 1, max: 255 }] },
      colorNoise: { label: 'Colour noise', note: 'Shifts colours to neighbouring swatches in the same palette row.', fields: [
        { k: 'amount', label: 'Amount %', def: 30, min: 0, max: 100 }, { k: 'range', label: 'Range', def: 1, min: 1, max: 7 }, { k: 'seed', label: 'Seed', def: 1 }] },
      weather: { label: 'Weather', note: 'Knocks random voxels off the surface for a worn look.', fields: [{ k: 'amount', label: 'Amount %', def: 25, min: 0, max: 100 }, { k: 'seed', label: 'Seed', def: 1 }] },
    };
    const saved = JSON.parse(localStorage.getItem('genOpts') || '{}') as { op?: string; v?: Record<string, number> };
    const res = await modal<{ op: string; v: Record<string, number>; newObj: boolean }>('Generate', (close) => {
      const sel = h('select', { autofocus: true }, ...Object.entries(ops).map(([k, o]) => h('option', { value: k }, o.label))) as HTMLSelectElement;
      sel.value = saved.op && ops[saved.op] ? saved.op : 'smooth';
      const box = h('div', { class: 'gen-fields' });
      const note = h('p', { class: 'note' });
      const newObj = h('input', { type: 'checkbox' }) as HTMLInputElement;
      const newRow = h('label', { class: 'chk' }, newObj, 'Put it in a new object');
      const where = h('p', { class: 'note' }, this.doc.selection.size ? `Works on the ${this.doc.selection.size.toLocaleString()} selected voxels.` : `Works on "${this.doc.activeObject.name || 'Model'}".`);
      let inputs: Record<string, HTMLInputElement> = {};
      const build = () => {
        const o = ops[sel.value];
        inputs = {};
        box.replaceChildren(...o.fields.map((f) => {
          const v = f.k === 'color' || f.k === 'top' || f.k === 'mid' || f.k === 'bottom' ? f.def : saved.v?.[f.k] ?? f.def;
          const inp = h('input', { type: 'number', value: String(v), min: f.min ?? '', max: f.max ?? '', step: f.step ?? 1 }) as HTMLInputElement;
          inputs[f.k] = inp;
          return h('label', { class: 'field' }, f.label, inp);
        }));
        note.textContent = o.note;
        newRow.style.display = o.newObj ? '' : 'none';
        newObj.checked = !!o.newObj;
        where.style.display = o.newObj ? 'none' : '';
      };
      sel.addEventListener('change', build);
      build();
      return h('div', { class: 'modal-body' },
        h('label', { class: 'field' }, 'Tool', sel), note, box, newRow, where,
        h('div', { class: 'modal-foot' },
          h('button', { onclick: () => close(null) }, 'Cancel'),
          h('button', { class: 'primary', onclick: () => close({ op: sel.value, newObj: newObj.checked && !!ops[sel.value].newObj, v: Object.fromEntries(Object.entries(inputs).map(([k, i]) => [k, +i.value || 0])) }) }, 'Generate'),
        ));
    });
    if (!res) return;
    localStorage.setItem('genOpts', JSON.stringify(res));
    this.runGenerator(res.op, res.v, res.newObj, ops[res.op].label);
  }

  runGenerator(op: string, v: Record<string, number>, newObj: boolean, label: string) {
    const doc = this.doc, g = doc.grid;
    const region: GEN.Region = doc.selection.size ? (x, y, z) => doc.selection.has(x + ',' + y + ',' + z) : null;
    const clampC = (c: number) => Math.max(1, Math.min(255, Math.round(c)));
    let ch: GEN.Change[] = [];
    const repeat = (n: number, f: (grid: VoxelGrid) => GEN.Change[]) => {
      // apply on a scratch copy so each layer builds on the last
      const tmp = g.clone(), all = new Map<string, GEN.Change>();
      for (let k = 0; k < Math.max(1, n); k++) for (const c of f(tmp)) { tmp.set(c[0], c[1], c[2], c[3]); all.set(c[0] + ',' + c[1] + ',' + c[2], c); }
      return [...all.values()];
    };
    if (op === 'terrain') {
      const w = Math.min(512, v.w), d = Math.min(512, v.d);
      ch = GEN.terrain({ origin: [-Math.floor(w / 2), 0, -Math.floor(d / 2)], w, d, h: Math.min(256, v.h), scale: Math.max(1, v.scale), seed: v.seed, top: clampC(v.top), mid: clampC(v.mid), bottom: clampC(v.bottom) });
    } else if (op === 'scatter') {
      const b = doc.bounds.mode === 'manual' ? doc.bounds.box() : null;
      const min = b ? b.min : [-8, 0, -8] as Vec3, max = b ? b.max : [7, 15, 7] as Vec3;
      ch = GEN.scatter({ min, max, density: v.density / 100, color: clampC(v.color), seed: v.seed });
    } else if (op === 'smooth') ch = GEN.smooth(g, region, Math.max(1, v.passes));
    else if (op === 'grow') ch = repeat(v.times, (t) => GEN.grow(t, null));
    else if (op === 'outline') ch = repeat(v.times, (t) => GEN.grow(t, null, clampC(v.color)));
    else if (op === 'shrink') ch = repeat(v.times, (t) => GEN.shrink(t, region));
    else if (op === 'hollow') ch = GEN.hollow(g, region, Math.max(1, v.thick));
    else if (op === 'fillInside') ch = GEN.fillInside(g, clampC(v.color));
    else if (op === 'colorNoise') ch = GEN.colorNoise(g, region, v.amount / 100, Math.max(1, v.range), v.seed);
    else if (op === 'weather') ch = GEN.weather(g, region, v.amount / 100, v.seed);
    if (!ch.length) { toast('Nothing to change'); return; }
    if (newObj) {
      const ng = new VoxelGrid();
      for (const [x, y, z, c] of ch) if (c) ng.set(x, y, z, c);
      doc.addObject(doc.uniqueName(label.toLowerCase()), ng);
      toast(`${label}: ${ng.count.toLocaleString()} voxels`);
      return;
    }
    if (this.ed.tool === 'object') this.ed.setTool('brush');
    doc.begin(label);
    let n = 0;
    for (const [x, y, z, c] of ch) {
      const cur = g.get(x, y, z);
      if (cur && this.ed.lockedColors.has(cur)) continue;
      if (doc.set(x, y, z, c)) n++;
    }
    doc.end();
    toast(`${label}: ${n.toLocaleString()} voxels changed`);
  }

  // ---- images
  private refImages: { mesh: import('three').Mesh; name: string }[] = [];
  private async loadBitmap(title: string): Promise<{ bmp: ImageBitmap; name: string } | null> {
    const f = await this.api.openFile([{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp', 'gif'] }], title);
    if (!f) return null;
    try {
      return { bmp: await createImageBitmap(new Blob([f.data as BlobPart])), name: f.name };
    } catch (err) { this.error('Could not read the image', err); return null; }
  }
  private async addReferenceImage() {
    const img = await this.loadBitmap('Reference image');
    if (!img) return;
    const b = this.doc.merged().bounds();
    const res = await modal<{ plane: 'front' | 'side' | 'top'; width: number; opacity: number; at: Vec3 }>('Reference image', (close) => {
      const plane = h('select', null, h('option', { value: 'front' }, 'Front (behind the model)'), h('option', { value: 'side' }, 'Side'), h('option', { value: 'top' }, 'Top (on the ground)')) as HTMLSelectElement;
      const width = h('input', { type: 'number', min: 1, value: String(b ? Math.max(8, b.max[0] - b.min[0] + 1) : 32) }) as HTMLInputElement;
      const op = h('input', { type: 'range', min: 5, max: 100, value: '50' }) as HTMLInputElement;
      const xyz = [0, 1, 2].map((a) => h('input', { type: 'number', value: String(b ? [b.min[0], b.min[1], b.min[2] - 1][a] : 0), class: 'dim' }) as HTMLInputElement);
      return h('div', { class: 'modal-body' },
        h('p', { class: 'note' }, img.name),
        h('label', { class: 'field' }, 'Plane', plane),
        h('label', { class: 'field' }, 'Width in voxels', width),
        h('label', { class: 'field' }, 'Opacity', op),
        h('label', { class: 'field' }, 'Corner X Y Z', h('span', { class: 'xyz' }, ...xyz)),
        h('div', { class: 'modal-foot' },
          h('button', { onclick: () => close(null) }, 'Cancel'),
          h('button', { class: 'primary', onclick: () => close({ plane: plane.value as 'front', width: Math.max(1, +width.value || 32), opacity: +op.value / 100, at: xyz.map((i) => +i.value || 0) as Vec3 }) }, 'Add')));
    });
    if (!res) return;
    const mesh = this.vp.addReference(img.bmp, res.plane, res.width, res.at, res.opacity);
    this.refImages.push({ mesh, name: img.name });
    toast('Reference image added (View menu to remove)');
  }

  private async importImage() {
    const img = await this.loadBitmap('Import image as voxels');
    if (!img) return;
    const res = await modal<{ plane: 'front' | 'top'; size: number; height: number }>('Import image', (close) => {
      const plane = h('select', null, h('option', { value: 'front' }, 'Standing up (front)'), h('option', { value: 'top' }, 'Lying flat (top)')) as HTMLSelectElement;
      const size = h('input', { type: 'number', min: 1, max: 1024, value: String(Math.min(128, Math.max(img.bmp.width, img.bmp.height))) }) as HTMLInputElement;
      const height = h('input', { type: 'number', min: 0, max: 256, value: '0', title: '0 = flat. Otherwise brighter pixels stand taller (height map).' }) as HTMLInputElement;
      return h('div', { class: 'modal-body' },
        h('p', { class: 'note' }, `${img.name} · ${img.bmp.width}×${img.bmp.height}. Colours snap to the palette; transparent pixels are skipped.`),
        h('label', { class: 'field' }, 'Orientation', plane),
        h('label', { class: 'field' }, 'Longest side (voxels)', size),
        h('label', { class: 'field' }, 'Height map (0 = flat)', height),
        h('div', { class: 'modal-foot' },
          h('button', { onclick: () => close(null) }, 'Cancel'),
          h('button', { class: 'primary', onclick: () => close({ plane: plane.value as 'front', size: Math.max(1, Math.min(1024, +size.value || 64)), height: Math.max(0, Math.min(256, +height.value || 0)) }) }, 'Import')));
    });
    if (!res) return;
    const k = res.size / Math.max(img.bmp.width, img.bmp.height);
    const w = Math.max(1, Math.round(img.bmp.width * k)), hh = Math.max(1, Math.round(img.bmp.height * k));
    const cv = document.createElement('canvas');
    cv.width = w; cv.height = hh;
    const cx = cv.getContext('2d')!;
    cx.imageSmoothingEnabled = k < 1;
    cx.drawImage(img.bmp, 0, 0, w, hh);
    const px = cx.getImageData(0, 0, w, hh).data;
    const pal = this.doc.palette, cache = new Map<number, number>(), g = new VoxelGrid();
    for (let y = 0; y < hh; y++) for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      if (px[i + 3] < 128) continue;
      const rgb = (px[i] << 16) | (px[i + 1] << 8) | px[i + 2];
      let c = cache.get(rgb);
      if (c === undefined) { c = pal.nearest(rgb); cache.set(rgb, c); }
      const tall = res.height > 0 ? 1 + Math.round(((px[i] * 0.3 + px[i + 1] * 0.59 + px[i + 2] * 0.11) / 255) * (res.height - 1)) : 1;
      for (let t = 0; t < tall; t++) {
        if (res.plane === 'front') g.set(x - Math.floor(w / 2), hh - 1 - y, -t, c);
        else g.set(x - Math.floor(w / 2), t, y - Math.floor(hh / 2), c);
      }
    }
    if (!g.count) { toast('Image is fully transparent'); return; }
    this.doc.addObject(this.doc.uniqueName(img.name.replace(/\.[^.]+$/, '')), g);
    this.frame();
    toast(`Imported ${g.count.toLocaleString()} voxels`);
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
      { label: 'Instance (linked copy)', shortcut: this.keymap.label('objInstance'), action: () => this.doc.instanceObject(i) },
      { label: 'Unlink copy', enabled: () => this.doc.objects[i]?.instanceOf !== undefined, action: () => this.doc.unlinkObject(i) },
      { label: 'Delete', shortcut: 'Del', action: () => { if (this.ed.objSelection.has(this.doc.objects[i]?.id)) this.deletePickedObjects(); else this.doc.deleteObject(i); } },
      'sep',
      { label: 'Move up', enabled: () => i > 0, action: () => this.doc.moveObject(i, i - 1) },
      { label: 'Move down', enabled: () => i < n - 1, action: () => this.doc.moveObject(i, i + 1) },
      'sep',
      { label: 'New object', action: () => this.doc.addObject() },
      { label: 'Selection to new object', enabled: () => this.doc.selection.size > 0, action: () => this.selectionToObject() },
      { label: 'Merge all objects', enabled: () => n > 1, action: () => this.doc.mergeObjects() },
      'sep',
      { label: 'Group…', shortcut: this.keymap.label('objGroup'), action: () => this.groupPrompt() },
      { label: 'Ungroup', enabled: () => !!this.doc.objects[i]?.group, action: () => this.doc.setGroup(this.selectedObjectIds(), undefined) },
      { label: 'Move to layer', submenu: () => this.doc.layers.map((l) => ({ label: l.attrs._name || String(l.id), checked: () => (this.doc.objects[i]?.layer ?? 0) === l.id, action: () => this.doc.setObjectsLayer(this.selectedObjectIds(), l.id) })) },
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
    for (let i = 1; i < 256; i++) { const e = sw[i - 1] as HTMLElement; e.classList.toggle('on', i === this.ed.color); e.classList.toggle('locked', this.ed.lockedColors.has(i)); e.classList.toggle('msel', this.colorSels.includes(i)); }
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
      { label: 'Import image as voxels…', action: () => this.importImage() },
      { label: 'Generate…', shortcut: this.keymap.label('generate'), action: () => this.generateDialog() },
      { label: 'Shader script…', shortcut: this.keymap.label('shader'), action: () => this.shaderDialog() },
      { label: 'Save image of the view…', shortcut: this.keymap.label('snap'), action: () => this.snapView() },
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
      { label: 'Resize…', action: () => this.resizeDialog() },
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
      { label: 'Cameras', submenu: () => [
        ...[1, 2, 3, 4, 5, 6].map((n) => ({ label: `Camera ${n}`, shortcut: this.keymap.label('camLoad' + n), enabled: () => !!this.doc.cameras[n - 1], action: () => this.loadCamera(n) })),
        'sep' as const,
        ...[1, 2, 3, 4, 5, 6].map((n) => ({ label: `Save as camera ${n}`, shortcut: this.keymap.label('camSave' + n), action: () => this.saveCamera(n) })),
      ] },
      { label: 'Add reference image…', action: () => this.addReferenceImage() },
      { label: 'Remove reference images', enabled: () => this.refImages.length > 0, action: () => { for (const r of this.refImages) this.vp.removeReference(r.mesh); this.refImages = []; } },
      { label: 'UI size', submenu: () => [1, 1.15, 1.3, 1.5, 1.75].map((z) => ({ label: `${Math.round(z * 100)}%`, checked: () => this.settings.uiScale === z, action: () => { this.settings.uiScale = z; this.saveSettings(); } })) },
      'sep',
      { label: 'Invert up/down orbit', checked: () => this.settings.invertY, action: () => { this.settings.invertY = !this.settings.invertY; this.saveSettings(); } },
      { label: 'Reset panel layout', action: () => this.dock.reset() },
      { label: 'See-through glass', checked: () => this.settings.seeThroughGlass, action: () => { this.settings.seeThroughGlass = !this.settings.seeThroughGlass; this.saveSettings(); } },
      { label: 'Show grid', shortcut: this.keymap.label('grid'), checked: () => this.settings.showGrid, action: () => this.toggleGrid() },
      { label: 'Voxel edges', shortcut: this.keymap.label('edges'), checked: () => this.settings.edges, action: () => this.runAction('edges') },
      { label: 'Wireframe', shortcut: this.keymap.label('wire'), checked: () => this.settings.wire, action: () => this.runAction('wire') },
      { label: 'Shadows', shortcut: this.keymap.label('shadows'), checked: () => this.settings.shadows, action: () => this.runAction('shadows') },
      { label: 'Size box', shortcut: this.keymap.label('boundsBox'), checked: () => this.settings.showBounds, action: () => this.runAction('boundsBox') },
      { label: 'Command line…', shortcut: this.keymap.label('console'), action: () => this.consoleDialog() },
      { label: 'Full screen', shortcut: this.keymap.label('fullscreen'), action: () => this.api.toggleFullscreen() },
    ];
  }

  private helpMenu(): MenuEntry[] {
    return [
      { label: 'Keyboard & mouse shortcuts', shortcut: this.keymap.label('shortcuts'), action: () => this.shortcutsDialog() },
      { label: 'Report a bug…', action: () => window.open('https://forms.gle/BaD8hjovQJ7mXQm46') },
      'sep',
      { label: 'About Voxelsmith', action: () => this.about() },
    ];
  }

  private swatchMenu(i: number, x: number, y: number) {
    showMenu([
      { label: `Use colour #${i}`, action: () => this.ed.setColor(i) },
      { label: 'Select voxels with this colour', action: () => this.ed.selectColor(i) },
      { label: `Replace this colour with #${this.ed.color} in the model`, enabled: () => i !== this.ed.color, action: () => this.replaceColor(i, this.ed.color) },
      { label: 'Lock colour (no painting over or erasing it)', checked: () => this.ed.lockedColors.has(i), action: () => this.ed.toggleColorLock(i) },
      { label: 'Unlock all colours', enabled: () => this.ed.lockedColors.size > 0, action: () => { this.ed.lockedColors.clear(); this.ed.onChange(); } },
      { label: `Gradient from #${this.ed.color} to here`, enabled: () => Math.abs(i - this.ed.color) > 1 && i > 0, action: () => this.paletteGradient(this.ed.color, i) },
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
    const [all, td] = await Promise.all([this.api.listPalettes(dir), this.api.teardownPalette()]);
    // the game's own palette is listed below; skip saved copies of it
    const files = td ? all.filter((f) => !/^teardown\b/i.test(f)) : all;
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
          this.doc.load(p.grid, p.palette, p.bounds, materialsFrom(p.extra), p.extra?.render as Partial<RenderSettings> | undefined, p.extra?.notes as string[] | undefined, objectsFrom(p.extra), p.extra?.layers as Layer[] | undefined, p.extra?.cameras as (CamState | null)[] | undefined);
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
      let cameras: (CamState | null)[] | undefined;
      if (isProject(data)) {
        const p = await readProject(data);
        ({ grid, palette, bounds } = p);
        objects = objectsFrom(p.extra);
        layers = p.extra?.layers as Layer[] | undefined;
        cameras = p.extra?.cameras as (CamState | null)[] | undefined;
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
        cameras = r.extra?.cameras as (CamState | null)[] | undefined;
        this.doc.savePath = path;
      } else if (/\.(qb|xraw|schematic|schem)$/i.test(name)) {
        const X = await import('../io/import-extra');
        const r = /\.qb$/i.test(name) ? X.readQB(data) : /\.xraw$/i.test(name) ? X.readXRAW(data) : await X.readSchematic(data);
        if (!r.objects.length) throw new Error('No voxels in the file');
        palette = r.palette;
        grid = r.objects[0].grid;
        objects = r.objects.length > 1 ? r.objects.map((o) => ({ name: o.name, grid: o.grid, visible: true })) : undefined;
        // imported files are saved as new .vox next to the original
        this.doc.savePath = null;
      } else throw new Error('Unsupported file type');
      this.doc.load(grid, palette, bounds, mats, render, notes, objects, layers, cameras);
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
    if (this.doc.objects.length > 1 || this.doc.frameCount > 1) extra.objects = sceneForSave(this.doc).map((o) => ({
      name: o.name, visible: o.visible, layer: o.layer, rot: o.rot, group: o.group, inst: o.instanceOf, off: o.offset,
      d: packGrid(o.grid), f: o.frames?.map(packGrid),
    }));
    extra.layers = this.doc.layers;
    if (this.doc.cameras.some(Boolean)) extra.cameras = this.doc.cameras;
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
        ? writeVoxScene(sceneForSave(this.doc), this.doc.palette, this.doc.materials, { bounds: this.doc.bounds.state(), render: this.doc.render, ...(this.doc.cameras.some(Boolean) ? { cameras: this.doc.cameras } : {}) }, this.doc.paletteNotes, this.doc.layers)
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
      await this.api.writeFile(p, writeVoxScene(sceneForSave(this.doc), this.doc.palette, this.doc.materials, undefined, this.doc.paletteNotes, this.doc.layers));
      const d = this.doc.bounds.dims();
      toast(d.some((v) => v > 256) ? 'Exported (split into 256³ parts)' : 'Exported');
    } catch (err) {
      this.error('Export failed', err);
    }
  }

  private async exportDialog() {
    type Fmt = 'vox' | 'glb' | 'obj' | 'ply' | 'png' | 'qb' | 'xraw' | 'schematic' | 'slices' | 'smooth' | 'sprite' | 'turntable' | 'anim' | 'cubes' | 'points' | 'img2d' | 'isopx';
    const saved = JSON.parse(localStorage.getItem('exportOpts') || '{}');
    type Extra = { fmt: Fmt; img: number; frames: number; smooth: number; margin: number; px: number; view: 'front' | 'top' | 'side'; outline: boolean; shadow: boolean; turn: number };
    const opts: MeshExportOptions & Extra = { ...DEFAULT_EXPORT, fmt: 'glb', img: 512, frames: 36, smooth: 2, margin: 0.1, px: 2, view: 'front', outline: true, shadow: true, turn: 0, ...saved };
    const res = await modal<typeof opts>('Export', (close) => {
      const fmt = h('select', { autofocus: true },
        h('option', { value: 'glb' }, 'glTF binary (.glb) — Unity, Unreal, Godot, Blender, web'),
        h('option', { value: 'obj' }, 'Wavefront (.obj + .mtl + palette .png)'),
        h('option', { value: 'ply' }, 'Stanford PLY (.ply, vertex colours)'),
        h('option', { value: 'vox' }, 'VOX model (.vox)'),
        h('option', { value: 'qb' }, 'Qubicle (.qb, one matrix per object)'),
        h('option', { value: 'xraw' }, 'XRAW volume (.xraw)'),
        h('option', { value: 'schematic' }, 'Minecraft schematic (.schematic, concrete blocks)'),
        h('option', { value: 'smooth' }, 'Smooth mesh (.obj, rounded, vertex colours)'),
        h('option', { value: 'slices' }, 'Slices: every layer in one sheet (.png)'),
        h('option', { value: 'png' }, 'Image of the current view (.png)'),
        h('option', { value: 'sprite' }, 'Isometric sprite, transparent (.png)'),
        h('option', { value: 'turntable' }, 'Turntable: image sequence going round (.png files)'),
        h('option', { value: 'anim' }, 'Animation: one image per frame (.png files)'),
        h('option', { value: 'isopx' }, 'Isometric pixel art (.png)'),
        h('option', { value: 'img2d' }, 'Flat 2D image, one block per voxel (.png)'),
        h('option', { value: 'cubes' }, 'Separate cubes (.obj, a gap between voxels)'),
        h('option', { value: 'points' }, 'Point cloud (.ply, one point per voxel)'),
      );
      fmt.value = opts.fmt;
      const scale = h('input', { type: 'number', step: 'any', min: 0.0001, value: String(opts.scale) });
      const pivot = h('select', null, h('option', { value: 'bottom' }, 'Bottom centre'), h('option', { value: 'center' }, 'Centre'), h('option', { value: 'origin' }, 'Grid origin (0,0,0)'));
      pivot.value = opts.pivot;
      const up = h('select', null, h('option', { value: 'y' }, 'Y up (Unity, Godot, glTF, three.js)'), h('option', { value: 'z' }, 'Z up (Blender-style, Unreal)'));
      up.value = opts.up;
      const colors = h('select', null, h('option', { value: 'texture' }, 'Palette texture (256×1)'), h('option', { value: 'vertex' }, 'Vertex colours'));
      colors.value = opts.colors;
      const img = h('input', { type: 'number', min: 16, max: 4096, value: String(opts.img) }) as HTMLInputElement;
      const frames = h('input', { type: 'number', min: 2, max: 360, value: String(opts.frames) }) as HTMLInputElement;
      const smoothN = h('input', { type: 'number', min: 0, max: 10, value: String(opts.smooth) }) as HTMLInputElement;
      const imgOpts = h('div', null, h('label', { class: 'field' }, 'Image size (px)', img), h('label', { class: 'field frames-field' }, 'Frames', frames));
      const smoothOpts = h('div', null, h('label', { class: 'field' }, 'Smoothing passes', smoothN));
      const margin = h('input', { type: 'number', min: 0, max: 0.9, step: 0.05, value: String(opts.margin) }) as HTMLInputElement;
      const marginOpts = h('div', null, h('label', { class: 'field' }, 'Gap between cubes (0–0.9)', margin));
      const px = h('input', { type: 'number', min: 1, max: 32, value: String(opts.px) }) as HTMLInputElement;
      const pview = h('select', null, h('option', { value: 'front' }, 'Front'), h('option', { value: 'top' }, 'Top'), h('option', { value: 'side' }, 'Side')) as HTMLSelectElement;
      pview.value = opts.view;
      const turn = h('select', null, ...[0, 1, 2, 3].map((t) => h('option', { value: String(t) }, `${t * 90}°`))) as HTMLSelectElement;
      turn.value = String(opts.turn);
      const outline = h('input', { type: 'checkbox' }) as HTMLInputElement; outline.checked = opts.outline;
      const shadow = h('input', { type: 'checkbox' }) as HTMLInputElement; shadow.checked = opts.shadow;
      const pixOpts = h('div', null,
        h('label', { class: 'field' }, 'Pixels per voxel', px),
        h('label', { class: 'field view-field' }, 'View', pview),
        h('label', { class: 'field turn-field' }, 'Turn', turn),
        h('label', { class: 'chk' }, outline, 'Outline'),
        h('label', { class: 'chk shadow-field' }, shadow, 'Shadow'));
      const meshOpts = h('div', { class: 'mesh-opts' },
        h('label', { class: 'field' }, 'Size of one voxel', scale),
        h('label', { class: 'field' }, 'Pivot', pivot),
        h('label', { class: 'field' }, 'Up axis', up),
        h('label', { class: 'field colors-field' }, 'Colours', colors),
        h('p', { class: 'note' }, 'Meshes are optimised: hidden faces are removed and flat areas of the same colour are merged.'),
      );
      const sync = () => {
        const f = fmt.value;
        meshOpts.style.display = ['glb', 'obj', 'ply', 'smooth', 'cubes', 'points'].includes(f) ? '' : 'none';
        marginOpts.style.display = f === 'cubes' ? '' : 'none';
        pixOpts.style.display = f === 'img2d' || f === 'isopx' ? '' : 'none';
        (pixOpts.querySelector('.view-field') as HTMLElement).style.display = f === 'img2d' ? '' : 'none';
        (pixOpts.querySelector('.shadow-field') as HTMLElement).style.display = f === 'img2d' ? '' : 'none';
        (pixOpts.querySelector('.turn-field') as HTMLElement).style.display = f === 'isopx' ? '' : 'none';
        (meshOpts.querySelector('.note') as HTMLElement).style.display = f === 'smooth' ? 'none' : '';
        (pivot.closest('.field') as HTMLElement).style.display = f === 'smooth' || f === 'cubes' || f === 'points' ? 'none' : '';
        imgOpts.style.display = ['sprite', 'turntable', 'anim'].includes(f) ? '' : 'none';
        (imgOpts.querySelector('.frames-field') as HTMLElement).style.display = f === 'turntable' ? '' : 'none';
        smoothOpts.style.display = f === 'smooth' ? '' : 'none';
        (meshOpts.querySelector('.colors-field') as HTMLElement).style.display = f === 'glb' ? '' : 'none';
      };
      fmt.addEventListener('change', sync);
      sync();
      return h('div', { class: 'modal-body' },
        h('label', { class: 'field' }, 'Format', fmt),
        meshOpts, imgOpts, smoothOpts, marginOpts, pixOpts,
        h('div', { class: 'modal-foot' },
          h('button', { onclick: () => close(null) }, 'Cancel'),
          h('button', { class: 'primary', onclick: () => close({
            fmt: fmt.value as Fmt, scale: Math.max(0.0001, +scale.value || 1),
            pivot: pivot.value as MeshExportOptions['pivot'], up: up.value as MeshExportOptions['up'], colors: colors.value as MeshExportOptions['colors'],
            img: Math.max(16, Math.min(4096, +img.value || 512)), frames: Math.max(2, Math.min(360, +frames.value || 36)), smooth: Math.max(0, Math.min(10, +smoothN.value || 0)),
            margin: Math.max(0, Math.min(0.9, +margin.value || 0)), px: Math.max(1, Math.min(32, Math.round(+px.value || 1))), view: pview.value as Extra['view'],
            outline: outline.checked, shadow: shadow.checked, turn: +turn.value || 0,
          }) }, 'Export…'),
        ),
      );
    });
    if (!res) return;
    localStorage.setItem('exportOpts', JSON.stringify(res));
    if (res.fmt === 'vox') return this.exportVox();
    const stem = this.docName().replace(/\.[^.]+$/, '');
    const ext: Record<string, string> = { slices: 'png', smooth: 'obj', sprite: 'png', turntable: 'png', anim: 'png', cubes: 'obj', points: 'ply', img2d: 'png', isopx: 'png' };
    const e = ext[res.fmt] ?? res.fmt;
    const names: Record<string, string> = { glb: 'glTF binary', obj: 'Wavefront OBJ', ply: 'PLY', png: 'PNG image', qb: 'Qubicle', xraw: 'XRAW', schematic: 'Schematic' };
    const suffix: Record<string, string> = { slices: '_slices', smooth: '_smooth', cubes: '_cubes', points: '_points', img2d: '_2d', isopx: '_iso' };
    const p = await this.api.saveDialog(`${stem}${suffix[res.fmt] ?? ''}.${e}`, [{ name: names[e] ?? e.toUpperCase(), extensions: [e] }], 'Export');
    if (!p) return;
    try {
      if (res.fmt === 'qb') {
        await this.api.writeFile(p, writeQB(this.doc.objects.filter((o) => this.doc.isShown(o)), this.doc.palette));
      } else if (res.fmt === 'xraw') {
        await this.api.writeFile(p, writeXRAW(this.doc.merged(), this.doc.palette));
      } else if (res.fmt === 'schematic') {
        await this.api.writeFile(p, await writeSchematic(this.doc.merged(), this.doc.palette));
      } else if (res.fmt === 'slices') {
        await this.api.writeFile(p, await slicesPNG(this.doc.merged(), this.doc.palette));
      } else if (res.fmt === 'cubes') {
        const info = await this.api.pathInfo(p);
        await this.api.writeSiblings(p, cubesOBJ(this.doc.merged(), this.doc.palette, { scale: res.scale, up: res.up, margin: res.margin, stem: info.stem }));
      } else if (res.fmt === 'points') {
        await this.api.writeFile(p, pointsPLY(this.doc.merged(), this.doc.palette, { scale: res.scale, up: res.up }));
      } else if (res.fmt === 'img2d') {
        await this.api.writeFile(p, await image2D(this.doc.merged(), this.doc.palette, { px: res.px, view: res.view, outline: res.outline, shadow: res.shadow }));
      } else if (res.fmt === 'isopx') {
        await this.api.writeFile(p, await isoPixel(this.doc.merged(), this.doc.palette, { size: res.px, outline: res.outline, turn: res.turn }));
      } else if (res.fmt === 'smooth') {
        await this.api.writeFile(p, smoothOBJ(this.doc.merged(), this.doc.palette, { scale: res.scale, up: res.up, smooth: res.smooth }));
      } else if (res.fmt === 'sprite' || res.fmt === 'turntable' || res.fmt === 'anim') {
        await this.exportImages(p, res.fmt, res.img, res.frames);
      } else if (res.fmt === 'png') {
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

  /** Sprite, turntable or animation frames rendered off screen with a transparent background. */
  private async exportImages(p: string, kind: 'sprite' | 'turntable' | 'anim', size: number, n: number) {
    const cam = this.vp.cam;
    const saved = { yaw: cam.yaw, pitch: cam.pitch, dist: cam.dist, t: cam.target.clone(), o: cam.orthographic, frame: this.doc.frame };
    const info = await this.api.pathInfo(p);
    this.vp.setHelpersVisible(false);
    this.vp.setSelectionVisible(false);
    this.vp.setCursor(null);
    this.vp.setGhost([]);
    try {
      if (kind !== 'anim') {
        cam.finishAnimation();
        if (kind === 'sprite') { cam.yaw = Math.PI / 4; cam.pitch = Math.atan(1 / Math.SQRT2); cam.orthographic = true; }
        this.vp.frameBox(this.doc.merged().bounds());
        cam.finishAnimation();
      }
      if (kind === 'sprite') { await this.api.writeFile(p, this.vp.renderImage(size, size)); return; }
      const files: { name: string; data: Uint8Array }[] = [];
      const count = kind === 'anim' ? this.doc.frameCount : n;
      for (let k = 0; k < count; k++) {
        if (kind === 'anim') this.doc.setFrame(k);
        else cam.yaw = saved.yaw + (Math.PI * 2 * k) / count;
        files.push({ name: `${info.stem}_${String(k).padStart(3, '0')}.png`, data: this.vp.renderImage(size, size) });
      }
      await this.api.writeSiblings(p, files);
      toast(`${files.length} images saved`);
    } finally {
      cam.yaw = saved.yaw; cam.pitch = saved.pitch; cam.dist = saved.dist; cam.target.copy(saved.t); cam.orthographic = saved.o;
      cam.markChanged();
      if (kind === 'anim') this.doc.setFrame(saved.frame);
      this.vp.setHelpersVisible(true);
      this.vp.setSelectionVisible(true);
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

  /** Delete every picked object (or the active one), as one undo step. */
  private deletePickedObjects() {
    this.doc.deleteObjects(this.ed.pickedIds());
    this.ed.objSelection = new Set();
    this.doc.emit('objects');
    this.ed.onChange();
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
    this.vp.showBounds = this.settings.showBounds;
    this.vp.updateBounds();
    if (this.vp.edges !== this.settings.edges) this.vp.setEdges(this.settings.edges);
    if (this.vp.wire !== this.settings.wire) this.vp.setWire(this.settings.wire);
    if (this.vp.shadows !== this.settings.shadows) this.vp.setShadows(this.settings.shadows);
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
    const holds = () => {
      const c = this.vp.cam;
      c.holdZoom = this.held.has('z'); c.holdOrbit = this.held.has('k'); this.ed.holdFocus = this.held.has('x');
    };
    window.addEventListener('keyup', (e) => {
      if (e.code === 'Space') setSpace(false);
      const k = e.key.toLowerCase();
      if (this.held.has(k)) {
        this.held.delete(k);
        // K tapped without dragging still picks the fill brush
        if (k === 'k' && !this.vp.cam.holdUsed) this.runAction('brushFill');
        holds();
      }
    });
    window.addEventListener('blur', () => { setSpace(false); this.held.clear(); holds(); });
    window.addEventListener('keydown', (e) => {
      const k = e.key.toLowerCase();
      if (e.repeat || e.ctrlKey || e.metaKey || e.altKey || !['x', 'z', 'k'].includes(k)) return;
      if ((e.target as HTMLElement).closest?.('input, textarea, select, .modal') || document.querySelector('.modal-back')) return;
      if (this.ed.floating) return;
      if (k === 'k' && this.keymap.actionFor('k') !== 'brushFill') return;
      this.held.add(k);
      this.vp.cam.holdUsed = false;
      holds();
      e.stopImmediatePropagation();
      e.preventDefault();
    }, true);
    window.addEventListener('keydown', (e) => {
      if (e.code === 'Space' && !(e.target as HTMLElement).closest?.('input, textarea, select, button, .modal')) {
        setSpace(true);
        e.preventDefault();
        return;
      }
      const t = e.target as HTMLElement;
      if (t.closest?.('input, textarea, select, .modal')) return;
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
      if (ed.tool === 'object' && !mod) {
        const { right, forward } = ed.cameraAxes();
        const neg = (v: Vec3): Vec3 => [-v[0], -v[1], -v[2]];
        const step: Record<string, Vec3> = { ArrowLeft: neg(right), ArrowRight: right, ArrowUp: forward, ArrowDown: neg(forward), PageUp: [0, 1, 0], PageDown: [0, -1, 0] };
        if (step[e.key]) { ed.nudgeObjects(e.shiftKey ? step[e.key].map((v) => v * 8) as Vec3 : step[e.key]); e.preventDefault(); return; }
      }
      if (ed.tool === 'brush' && ed.brush === 'pattern' && !mod && k === 'r' && !e.shiftKey) { ed.rotatePattern(); e.preventDefault(); return; }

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

  /** colours picked with Ctrl/Shift+click, used by shader scripts */
  colorSels: number[] = [];
  objClip: { items: ReturnType<VoxDocument['copyObjects']>; ref: boolean } | null = null;
  mtlClip: Material | null = null;

  /** Palette swatches between a and b become a smooth blend of the two. */
  private paletteGradient(a: number, b: number) {
    const lo = Math.min(a, b), hi = Math.max(a, b);
    const colors = this.doc.palette.colors.slice();
    const ca = colors[lo], cb = colors[hi];
    for (let k = lo + 1; k < hi; k++) {
      const t = (k - lo) / (hi - lo);
      const ch = (sh: number) => Math.round(((ca >> sh) & 255) * (1 - t) + ((cb >> sh) & 255) * t);
      colors[k] = (ch(16) << 16) | (ch(8) << 8) | ch(0);
    }
    this.doc.replacePalette(colors, 'Palette gradient');
  }

  /** Scale the selection (or the active object) to any size. */
  private async resizeDialog() {
    const { vox, sel } = this.targetVoxels();
    if (!vox.length) { toast('Nothing to resize'); return; }
    const { min, max } = this.boxOf(vox.map(([p]) => p));
    const size = [0, 1, 2].map((a) => max[a] - min[a] + 1);
    const res = await modal<number[]>('Resize', (close) => {
      const inp = size.map((v) => h('input', { type: 'number', min: 1, max: 2048, value: String(v) }) as HTMLInputElement);
      const keep = h('input', { type: 'checkbox', checked: true }) as HTMLInputElement;
      const pct = h('input', { type: 'number', min: 1, max: 1000, value: '100' }) as HTMLInputElement;
      pct.addEventListener('input', () => { const k = (+pct.value || 100) / 100; inp.forEach((e, a) => (e.value = String(Math.max(1, Math.round(size[a] * k))))); });
      inp.forEach((e, a) => e.addEventListener('input', () => {
        if (!keep.checked) return;
        const k = (+e.value || 1) / size[a];
        inp.forEach((o, b) => { if (b !== a) o.value = String(Math.max(1, Math.round(size[b] * k))); });
        pct.value = String(Math.round(k * 100));
      }));
      return h('div', { class: 'modal-body' },
        h('p', { class: 'note' }, `Now ${size.join(' × ')}${sel ? ' (selection)' : ''}`),
        h('div', { class: 'xyz' }, ...['Width', 'Height', 'Depth'].map((l, a) => h('label', { class: 'field' }, l, inp[a]))),
        h('label', { class: 'field' }, 'Percent', pct),
        h('label', { class: 'chk' }, keep, 'Keep proportions'),
        h('div', { class: 'modal-foot' },
          h('button', { onclick: () => close(null) }, 'Cancel'),
          h('button', { class: 'primary', onclick: () => close(inp.map((e) => Math.max(1, Math.min(2048, Math.round(+e.value || 1))))) }, 'Resize')));
    });
    if (!res) return;
    if (res[0] * res[1] * res[2] > 64_000_000) { toast('Too big'); return; }
    const src = new Map<string, number>();
    for (const [p, v] of vox) src.set(p.join(','), v);
    const to: [Vec3, number][] = [];
    for (let z = 0; z < res[2]; z++) for (let y = 0; y < res[1]; y++) for (let x = 0; x < res[0]; x++) {
      const sx = min[0] + Math.floor(((x + 0.5) * size[0]) / res[0]), sy = min[1] + Math.floor(((y + 0.5) * size[1]) / res[1]), sz = min[2] + Math.floor(((z + 0.5) * size[2]) / res[2]);
      const v = src.get(`${sx},${sy},${sz}`);
      if (v) to.push([[min[0] + x, min[1] + y, min[2] + z], v]);
    }
    // keep it centred and on the same floor
    const sh: Vec3 = [Math.floor((size[0] - res[0]) / 2), 0, Math.floor((size[2] - res[2]) / 2)];
    for (const t of to) t[0] = [t[0][0] + sh[0], t[0][1], t[0][2] + sh[2]];
    this.rewrite(`Resize to ${res.join('×')}`, vox.map(([p]) => p), to, sel);
    if (!sel) this.frame();
  }

  /** Folder for the user's own shader scripts. */
  private async shadersDir() {
    const pd = await this.api.palettesDir();
    const d = pd.replace(/palettes[\\/]*$/i, 'shaders');
    if (!(await this.api.exists(d))) await this.api.mkdir(d).catch(() => {});
    return d;
  }
  private async loadShaders(): Promise<ShaderDef[]> {
    const out: ShaderDef[] = [...BUILTIN_SHADERS];
    const dirs = [await this.shadersDir(), await this.magicaDir('shader')].filter(Boolean) as string[];
    for (const d of dirs) {
      for (const f of await this.api.listFiles(d, ['txt', 'xs', 'glsl'])) {
        try {
          const r = await this.api.readFile(f);
          const name = r.name.replace(/\.[^.]+$/, '');
          if (out.some((o) => o.name === name)) continue;
          out.push(parseShader(name, new TextDecoder().decode(r.data), f));
        } catch { /* skip */ }
      }
    }
    return out;
  }

  /** Box a shader works in: the selection, the object, the fixed size, or 32³ at the origin. */
  private shaderBox(): { min: Vec3; size: Vec3 } {
    const sel = this.doc.selectedCoords();
    if (sel.length) { const b = this.boxOf(sel); return { min: b.min, size: [0, 1, 2].map((a) => b.max[a] - b.min[a] + 1) as Vec3 }; }
    const mb = this.doc.bounds.mode === 'manual' ? this.doc.bounds.box() : null;
    const b = mb ?? this.doc.grid.bounds();
    if (b) return { min: [...b.min] as Vec3, size: [0, 1, 2].map((a) => b.max[a] - b.min[a] + 1) as Vec3 };
    return { min: [-16, 0, -16], size: [32, 32, 32] };
  }

  async shaderDialog() {
    const list = await this.loadShaders();
    const saved = JSON.parse(localStorage.getItem('shaderOpts') || '{}') as { name?: string; v?: Record<string, Record<string, number>>; colors?: string };
    const box = this.shaderBox();
    const res = await modal<{ def: ShaderDef; v: Record<string, number>; size: Vec3; colors: number[] }>('Shader script', (close) => {
      const sel = h('select', { autofocus: true }, ...list.map((d, i) => h('option', { value: String(i) }, d.path ? d.name : `${d.name} (built in)`))) as HTMLSelectElement;
      const si = list.findIndex((d) => d.name === saved.name);
      sel.value = String(si >= 0 ? si : 0);
      const args = h('div', { class: 'gen-fields' });
      let inputs: Record<string, HTMLInputElement> = {};
      const build = () => {
        const d = list[+sel.value];
        inputs = {};
        args.replaceChildren(...d.args.map((a) => {
          const inp = h('input', { type: 'number', min: a.min, max: a.max, step: a.step, value: String(saved.v?.[d.name]?.[a.v] ?? a.value) }) as HTMLInputElement;
          inputs[a.v] = inp;
          return h('label', { class: 'field' }, a.name, inp);
        }));
        if (!d.args.length) args.append(h('p', { class: 'note' }, 'No settings.'));
      };
      sel.addEventListener('change', build);
      build();
      const sz = box.size.map((v) => h('input', { type: 'number', min: 1, max: 512, value: String(v) }) as HTMLInputElement);
      const cols = h('input', { type: 'text', value: this.colorSels.length ? this.colorSels.join(' ') : saved.colors && saved.colors.trim() ? saved.colors : String(this.ed.color), title: 'Palette numbers the script may use (color_sel), space separated' }) as HTMLInputElement;
      const loadBtn = h('button', { onclick: async () => {
        const f = await this.api.openFile([{ name: 'Shader script', extensions: ['txt', 'xs', 'glsl'] }], 'Shader script', await this.magicaDir('shader'));
        if (!f) return;
        list.push(parseShader(f.name.replace(/\.[^.]+$/, ''), new TextDecoder().decode(f.data), f.path));
        sel.append(h('option', { value: String(list.length - 1) }, list[list.length - 1].name));
        sel.value = String(list.length - 1);
        build();
      } }, 'Load…');
      const folderBtn = h('button', { title: 'Put your own scripts here', onclick: async () => this.api.openFolder(await this.shadersDir()) }, 'Folder');
      return h('div', { class: 'modal-body' },
        h('label', { class: 'field' }, 'Script', sel), args,
        h('div', { class: 'xyz' }, ...['Width', 'Height', 'Depth'].map((l, a) => h('label', { class: 'field' }, l, sz[a]))),
        h('label', { class: 'field' }, 'Colours', cols),
        h('p', { class: 'note' }, this.doc.selection.size ? 'Works inside the selection.' : `Works on "${this.doc.activeObject.name || 'Model'}".`),
        h('div', { class: 'modal-foot' },
          loadBtn, folderBtn, h('span', { style: { flex: '1' } }),
          h('button', { onclick: () => close(null) }, 'Cancel'),
          h('button', { class: 'primary', onclick: () => close({
            def: list[+sel.value],
            v: Object.fromEntries(Object.entries(inputs).map(([k, i]) => [k, +i.value || 0])),
            size: sz.map((e) => Math.max(1, Math.min(512, Math.round(+e.value || 1)))) as Vec3,
            colors: cols.value.split(/[\s,]+/).map(Number).filter((n) => n > 0 && n < 256),
          }) }, 'Run')));
    }, true);
    if (!res) return;
    localStorage.setItem('shaderOpts', JSON.stringify({ name: res.def.name, v: { ...(saved.v ?? {}), [res.def.name]: res.v }, colors: res.colors.join(' ') }));
    if (res.size.join() !== box.size.join()) {
      // a new size grows from the floor centre of the old box
      box.min = [box.min[0] + Math.floor((box.size[0] - res.size[0]) / 2), box.min[1], box.min[2] + Math.floor((box.size[2] - res.size[2]) / 2)];
      box.size = res.size;
    }
    this.applyShader(res.def, res.v, box, res.colors);
  }

  /** Run a shader over a box of the active object as one undo step. */
  applyShader(def: ShaderDef, v: Record<string, number>, box: { min: Vec3; size: Vec3 }, colors: number[]) {
    const doc = this.doc, g = doc.grid;
    const [W, H, D] = box.size, m = box.min;
    // script space is z up: (x, depth, height)
    const toOurs = (x: number, y: number, z: number): Vec3 => [m[0] + x, m[1] + z, m[2] + (D - 1 - y)];
    let out: Uint8Array;
    try {
      out = runShader(def, v, [W, D, H], (x, y, z) => { const p = toOurs(x, y, z); return g.get(p[0], p[1], p[2]); },
        { color: this.ed.color, sels: colors.length ? colors : [this.ed.color], palette: (i) => doc.palette.get(i) });
    } catch (err) {
      this.error(`Shader "${def.name}" failed`, err);
      return;
    }
    const selOnly = doc.selection.size > 0;
    const locked = this.ed.lockedColors;
    doc.begin(`Shader ${def.name}`);
    let n = 0;
    for (let z = 0; z < H; z++) for (let y = 0; y < D; y++) for (let x = 0; x < W; x++) {
      const p = toOurs(x, y, z);
      const nv = out[x + W * (y + D * z)];
      const cur = g.get(p[0], p[1], p[2]);
      if (nv === cur) continue;
      if (selOnly && !doc.selection.has(p.join(','))) continue;
      if (locked.has(cur)) continue;
      doc.set(p[0], p[1], p[2], nv, true);
      n++;
    }
    doc.end();
    toast(n ? `${def.name}: ${n.toLocaleString()} voxels changed` : `${def.name}: nothing changed`);
  }

  /** Type a command: any action name, "xs <script> [args…]", or "set <render setting> <value>". */
  private async consoleDialog() {
    const hist = JSON.parse(localStorage.getItem('consoleHist') || '[]') as string[];
    const cmd = await modal<string>('Command', (close) => {
      const inp = h('input', { type: 'text', autofocus: true, placeholder: 'e.g. xs ball · set fog 0.3 · objectMode', list: 'cmd-hist' }) as HTMLInputElement;
      const dl = h('datalist', { id: 'cmd-hist' }, ...[...new Set([...hist, ...KEY_ACTIONS.map((a) => a.id)])].map((c) => h('option', { value: c })));
      inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') close(inp.value.trim()); });
      return h('div', { class: 'modal-body' }, inp, dl,
        h('p', { class: 'note' }, 'Action names from the shortcut list · xs <script> <arg values…> · set <render setting> <value>'));
    });
    if (!cmd) return;
    localStorage.setItem('consoleHist', JSON.stringify([cmd, ...hist.filter((x) => x !== cmd)].slice(0, 30)));
    const [w, ...rest] = cmd.split(/\s+/);
    if (w === 'xs') {
      const list = await this.loadShaders();
      const d = list.find((x) => x.name.toLowerCase() === (rest[0] ?? '').toLowerCase());
      if (!d) { toast(`No script "${rest[0] ?? ''}"`); return; }
      const v: Record<string, number> = {};
      d.args.forEach((a, i) => { v[a.v] = rest[i + 1] !== undefined ? +rest[i + 1] : a.value; });
      this.applyShader(d, v, this.shaderBox(), this.colorSels.length ? this.colorSels : [this.ed.color]);
      return;
    }
    if (w === 'set' && rest.length >= 2) {
      const r = this.doc.render as unknown as Record<string, unknown>;
      if (!(rest[0] in r)) { toast(`Unknown setting "${rest[0]}"`); return; }
      const cur = r[rest[0]];
      const val = typeof cur === 'number' ? +rest[1] : typeof cur === 'boolean' ? rest[1] === '1' || rest[1] === 'true' : rest.slice(1).join(' ');
      this.doc.setRender({ [rest[0]]: val } as Partial<RenderSettings>);
      this.renderRenderPanels();
      return;
    }
    const act = KEY_ACTIONS.find((a) => a.id.toLowerCase() === w.toLowerCase() || a.label.toLowerCase() === cmd.toLowerCase());
    if (act) { this.runAction(act.id); return; }
    toast(`Unknown command "${cmd}"`);
  }

  /** Save the editor view (or the render) as an image. */
  private async snapView() {
    const stem = this.docName().replace(/\.[^.]+$/, '');
    if (this.mode === 'render') { this.saveRender(); return; }
    const p = await this.api.saveDialog(`${stem}-view.png`, [{ name: 'PNG image', extensions: ['png'] }], 'Save image');
    if (!p) return;
    this.vp.setHelpersVisible(false);
    const url = this.vp.screenshot();
    this.vp.setHelpersVisible(true);
    await this.api.writeFile(p, Uint8Array.from(atob(url.split(',')[1]), (c) => c.charCodeAt(0)));
    toast('Saved');
  }

  private toggleAxis(a: number) {
    this.ed.axisLock = this.ed.axisLock === a ? null : a;
    this.ed.onChange();
    toast(this.ed.axisLock === null ? 'Axis lock off' : `Drawing locked across ${'XYZ'[a]}`);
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
      panLeft: () => cam.panBy(60, 0), panRight: () => cam.panBy(-60, 0), panUp: () => cam.panBy(0, 60), panDown: () => cam.panBy(0, -60),
      viewFront: () => cam.view('front'), viewBack: () => cam.view('back'), viewRight: () => cam.view('right'), viewLeft: () => cam.view('left'),
      viewTop: () => cam.view('top'), viewBottom: () => cam.view('bottom'), viewIso: () => cam.view('iso'), ortho: () => this.toggleOrtho(),
      grid: () => this.toggleGrid(), mode: () => this.setMode(this.mode === 'model' ? 'render' : 'model'),
      fullscreen: () => this.api.toggleFullscreen(), uiBigger: () => ui(0.125), uiSmaller: () => ui(-0.125),
      shortcuts: () => this.shortcutsDialog(),
      brushPattern: () => ed.setBrush('pattern'), colorLock: () => ed.toggleColorLock(ed.color),
      objectMode: () => ed.setTool(ed.tool === 'object' ? 'brush' : 'object'),
      objNew: () => this.doc.addObject(), objDuplicate: () => this.doc.duplicateObject(), objInstance: () => this.doc.instanceObject(),
      objGroup: () => this.groupPrompt(), generate: () => this.generateDialog(),
      framePrev: () => this.doc.setFrame(this.doc.frame - 1 < 0 ? this.doc.frameCount - 1 : this.doc.frame - 1),
      frameNext: () => this.doc.setFrame((this.doc.frame + 1) % this.doc.frameCount),
      frameAdd: () => this.doc.addFrame(), play: () => this.togglePlay(),
    };
    const view = (k: 'edges' | 'wire' | 'shadows' | 'showBounds') => { this.settings[k] = !this.settings[k]; this.saveSettings(); this.applySettings(); };
    const rot = (axis: number, dir: 1 | -1) => this.doc.rotateObjects(ed.pickedIds(), axis, dir);
    Object.assign(acts, {
      shader: () => this.shaderDialog(),
      objRotCW: () => rot(1, 1), objRotCCW: () => rot(1, -1), objRotXm: () => rot(0, -1), objRotXp: () => rot(0, 1), objRotZm: () => rot(2, -1), objRotZp: () => rot(2, 1),
      objHide: () => {
        const ids = ed.pickedIds();
        const anyShown = this.doc.objects.some((o) => ids.includes(o.id) && o.visible);
        this.doc.objects.forEach((o, i) => { if (ids.includes(o.id)) this.doc.setVisible(i, !anyShown); });
      },
      objCopyRef: () => { this.objClip = { items: this.doc.copyObjects(ed.pickedIds()), ref: true }; toast('Copied as linked copies'); },
      objUnlink: () => { for (const id of ed.pickedIds()) { const i = this.doc.objects.findIndex((o) => o.id === id); if (this.doc.objects[i]?.instanceOf !== undefined) this.doc.unlinkObject(i); } },
      resize: () => this.resizeDialog(),
      fromCenter: () => { ed.fromCenter = !ed.fromCenter; ed.onChange(); },
      animMove: () => { ed.animMove = !ed.animMove; this.renderAnim(); toast(ed.animMove ? 'Moves change this frame onward' : 'Moves change every frame'); },
      mtlCopy: () => { this.mtlClip = { ...this.doc.materials[ed.color] }; toast('Material copied'); },
      mtlPaste: () => { if (!this.mtlClip) return; this.doc.setMaterial(ed.color, { ...this.mtlClip }); this.doc.sealMaterialEdit(); },
      mtlReset: () => { if (this.mode !== 'render') return; this.doc.setMaterial(ed.color, { ...DEFAULT_MATERIAL }); this.doc.sealMaterialEdit(); },
      snap: () => this.snapView(),
      edges: () => view('edges'), wire: () => view('wire'), shadows: () => view('shadows'), boundsBox: () => view('showBounds'),
      console: () => this.consoleDialog(),
      camFace: () => {
        const hv = ed.hover;
        if (!hv) { toast('Point at a surface'); return; }
        cam.face(hv.normal, new THREE.Vector3(hv.pos[0] + 0.5, hv.pos[1] + 0.5, hv.pos[2] + 0.5));
      },
      axisX: () => this.toggleAxis(0), axisY: () => this.toggleAxis(1), axisZ: () => this.toggleAxis(2),
      objStamp: () => { if (ed.tool !== 'object') ed.setTool('object'); ed.stampMode = !ed.stampMode; ed.onChange(); toast(ed.stampMode ? 'Stamp: click to place linked copies' : 'Stamp off'); },
    });
    if (id === 'brushPattern' && ed.tool === 'object') { acts.objStamp(); return; }
    // object mode: clipboard and selection work on whole objects
    if (ed.tool === 'object' && this.mode === 'model') {
      const doc = this.doc;
      const pick = (ids: number[]) => { ed.objSelection = new Set(ids); doc.emit('objects'); ed.onChange(); };
      const obj: Record<string, () => void> = {
        copy: () => { this.objClip = { items: doc.copyObjects(ed.pickedIds()), ref: false }; toast(`Copied ${this.objClip.items.length} object${this.objClip.items.length > 1 ? 's' : ''}`); },
        cut: () => { const ids = ed.pickedIds(); this.objClip = { items: doc.copyObjects(ids), ref: false }; doc.deleteObjects(ids); pick([]); },
        paste: () => { if (!this.objClip) return; pick(doc.pasteObjects(this.objClip.items, this.objClip.ref).map((o) => o.id)); },
        pasteInPlace: () => { if (!this.objClip) return; pick(doc.pasteObjects(this.objClip.items, this.objClip.ref).map((o) => o.id)); },
        selectAll: () => pick(doc.objects.filter((o) => doc.isShown(o) && !doc.isLocked(o)).map((o) => o.id)),
        selectNone: () => pick([]),
        selectInvert: () => pick(doc.objects.filter((o) => doc.isShown(o) && !ed.objSelection.has(o.id)).map((o) => o.id)),
        clear: () => { doc.deleteObjects(ed.pickedIds()); pick([]); },
      };
      if (obj[id]) { obj[id](); return; }
    }
    if (this.mode === 'render') {
      if (id === 'copy') { acts.mtlCopy(); return; }
      if (id === 'paste') { acts.mtlPaste(); return; }
    }
    const cm = /^cam(Load|Save)(\d)$/.exec(id);
    if (cm) { if (cm[1] === 'Save') this.saveCamera(+cm[2]); else this.loadCamera(+cm[2]); return; }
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
function unpackGrid(d: string): VoxelGrid {
  const bin = atob(d), b = new Uint8Array(bin.length);
  for (let k = 0; k < bin.length; k++) b[k] = bin.charCodeAt(k);
  const a = new Int32Array(b.buffer), g = new VoxelGrid();
  for (let k = 0; k + 3 < a.length; k += 4) g.set(a[k], a[k + 1], a[k + 2], a[k + 3]);
  return g;
}
function objectsFrom(extra?: Record<string, unknown>): VoxObject[] | undefined {
  type Raw = { name: string; visible: boolean; d: string; f?: string[]; layer?: number; rot?: number[][]; group?: string; inst?: number; off?: [number, number, number] };
  const raw = extra?.objects as Raw[] | undefined;
  if (!Array.isArray(raw) || !raw.length) return undefined;
  return raw.map((o) => {
    const frames = o.f && o.f.length > 1 ? o.f.map(unpackGrid) : undefined;
    return {
      name: o.name ?? '', visible: o.visible !== false, grid: frames ? frames[0] : unpackGrid(o.d), frames,
      layer: o.layer, rot: o.rot, group: o.group, instanceOf: o.inst, offset: o.off,
    };
  });
}
