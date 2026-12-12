import type { Api } from '../../electron/preload';
import { VoxDocument } from '../core/Document';
import { defaultPalette, luminance, Palette, rgbToHsv, toHex } from '../core/Palette';
import { VoxelGrid, type Vec3 } from '../core/VoxelGrid';
import { DEFAULT_EXPORT, exportGLB, exportOBJ, exportPLY, type MeshExportOptions } from '../io/mesh-export';
import { isProject, readProject, writeProject } from '../io/native';
import { detectFormat, exportPalette, importPalette, PALETTE_FORMATS, type PaletteFormat } from '../io/palette-io';
import { readVox, writeVox } from '../io/vox';
import type { MousePreset } from '../render/OrbitCamera';
import { Viewport } from '../render/Viewport';
import { Editor, type Action, type Brush } from '../tools/Editor';
import { ColorPicker } from './ColorPicker';
import { ask, closeMenus, h, icon, modal, showMenu, toast, type MenuEntry } from './dom';
import { ICONS } from './icons';
import { Dock } from './Dock';
import { NavGizmo } from './NavGizmo';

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
}
const DEFAULT_SETTINGS: Settings = { mousePreset: 'default', autosaveSec: 60, showGrid: true, xraySelect: true, invertY: false, uiScale: window.screen.width >= 2300 ? 1.3 : window.screen.width >= 1800 ? 1.15 : 1 };

const MODEL_FILTERS = [
  { name: 'Voxel models', extensions: ['vsmith', 'vox'] },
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
  picker = new ColorPicker();
  recent: string[] = [];
  private refreshQueued = new Set<string>();
  private editSerial = 0;
  private autosavedSerial = 0;
  private lastAutosave = Date.now();
  private voxSaveConfirmed = false;

  // DOM refs
  private el = {} as Record<string, HTMLElement>;
  dock = new Dock({
    cols: { pal: ['palette', 'colour'], tools: ['tools'], edit: ['edit'], right: ['projects', 'history'] },
    collapsed: [],
    widths: { pal: 196, tools: 128, edit: 150, right: 210 },
  });
  projectsDir = localStorage.getItem('projectsDir') || '';

  constructor(root: HTMLElement) {
    this.settings = { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem('settings') || '{}') };
    this.buildLayout(root);
    this.vp = new Viewport(this.el.canvas as HTMLCanvasElement, this.doc);
    this.ed = new Editor(this.doc, this.vp);
    const nav = new NavGizmo(this.vp.cam);
    this.el.canvas.parentElement!.append(nav.el);
    this.vp.onCameraChange = () => nav.draw();
    this.ed.onChange = () => this.queue('editor');
    this.ed.onHint = (s) => (this.el.hint.textContent = s);
    this.ed.onToast = toast;
    this.applySettings();

    this.doc.on((k) => {
      if (k === 'history') this.editSerial++;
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
    const menubar = h('nav', { class: 'menubar' },
      ...menus.map(([name, items]) => {
        const b: HTMLButtonElement = h('button', {
          onmousedown: (e: MouseEvent) => {
            e.preventDefault();
            if (b.classList.contains('open')) { closeMenus(); return; }
            const r = b.getBoundingClientRect();
            showMenu(items(), r.left, r.bottom + 2, b);
          },
          onmouseenter: () => {
            if (document.querySelector('.menubar .open') && !b.classList.contains('open')) {
              const r = b.getBoundingClientRect();
              showMenu(items(), r.left, r.bottom + 2, b);
            }
          },
        }, name);
        return b;
      }),
    );
    this.el.title = h('div', { class: 'doc-title' });
    this.el.undoBtn = h('button', { class: 'icon-btn', title: `Undo (${MOD}+Z)`, onclick: () => this.undo() }, icon(ICONS.undo));
    this.el.redoBtn = h('button', { class: 'icon-btn', title: `Redo (${MOD}+Shift+Z)`, onclick: () => this.redo() }, icon(ICONS.redo));
    const header = h('header', { class: 'topbar' }, menubar, h('div', { class: 'top-mid' }, this.el.title), h('div', { class: 'top-right' }, this.el.undoBtn, this.el.redoBtn));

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
    // slot 0 means "empty"; showing it keeps the 8-wide rows aligned
    this.el.palGrid.append(h('div', { class: 'sw empty', title: 'Empty' }));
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
    this.el.activeIdx = h('span', { class: 'active-idx' });
    const ib = (ico: string, title: string, fn: (e: MouseEvent) => void) => h('button', { class: 'ibtn', title, onclick: fn }, icon(ico));
    D.add({
      id: 'palette', title: 'Palette', grow: true,
      body: h('div', { class: 'pal' }, this.el.palGrid,
        h('div', { class: 'pal-tools' },
          ib(ICONS.open, 'Import palette (PNG, GPL, HEX, ASE, JSON, TXT, .vox)', () => this.importPaletteDialog()),
          ib(ICONS.save, 'Export palette (PNG, GPL, HEX, ASE, JSON, TXT)', () => this.exportPaletteDialog()),
          ib(ICONS.more, 'Sort, clean up, reset…', (e) => this.paletteMenu(e)),
          this.el.activeIdx,
        )),
    });

    // ---- colour
    D.add({ id: 'colour', title: 'Colour', body: this.picker.el });

    // ---- tools (narrow column)
    const brush = this.tiles<Brush>(
      [['voxel', 'Voxel', ICONS.voxel, '1'], ['box', 'Box', ICONS.box, '2'], ['line', 'Line', ICONS.line, '3'], ['face', 'Face', ICONS.face, '4'], ['fill', 'Fill', ICONS.fill, '5']],
      () => (this.ed.tool === 'brush' ? this.ed.brush : null), (v) => this.ed.setBrush(v), 'icons',
    );
    const modeBtns = (['add', 'erase', 'paint'] as Action[]).map((a) =>
      h('button', { 'data-v': a, title: `${{ add: 'Add', erase: 'Erase', paint: 'Paint' }[a]}  (${{ add: 'A', erase: 'E', paint: 'P' }[a]})`, onclick: () => this.ed.setAction(a) },
        { add: 'Add', erase: 'Erase', paint: 'Paint' }[a]));
    const other = this.tiles<'select' | 'pick'>(
      [['select', 'Select', ICONS.select, 'S'], ['pick', 'Pick colour', ICONS.pick, 'I or Alt+click']],
      () => (this.ed.tool === 'brush' ? null : this.ed.tool), (v) => this.ed.setTool(v), 'icons',
    );
    const ib2 = (ico: string, title: string, fn: () => void) => h('button', { title, onclick: fn }, icon(ico));
    other.el.append(
      ib2(ICONS.move, 'Move selection (M)', () => this.ed.moveSelection()),
      ib2(ICONS.copy, `Copy (${MOD}+C)`, () => this.ed.copy()),
      ib2(ICONS.paste, `Paste (${MOD}+V)`, () => this.ed.paste()),
      ib2(ICONS.trash, 'Delete selection (Del)', () => this.ed.deleteSelection()),
    );
    const mirrorBtns = ['X', 'Y', 'Z'].map((a, i) =>
      h('button', { class: 'mirror-' + a.toLowerCase(), title: `Mirror across ${a}`, onclick: () => this.ed.toggleMirror(i) }, a),
    );
    D.add({
      id: 'tools', title: 'Brush',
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
      mirrorBtns.forEach((b, i) => b.classList.toggle('on', this.ed.mirror[i]));
    });

    // ---- projects
    this.el.projList = h('div', { class: 'proj-list' });
    this.el.projDir = h('button', { class: 'proj-dir', title: 'Change the projects folder', onclick: () => this.chooseProjectsDir() });
    D.add({
      id: 'projects', title: 'Projects', grow: true,
      actions: [
        h('button', { class: 'small', title: 'New model', onclick: () => this.newDoc() }, 'New'),
        h('button', { class: 'small', title: 'Refresh', onclick: () => this.refreshProjects() }, '⟳'),
      ],
      body: h('div', { class: 'proj' }, this.el.projDir, this.el.projList),
    });

    // ---- edit
    const eb = (label: string, title: string, fn: () => void) => h('button', { title, onclick: fn }, label);
    const sec = (name: string, ...kids: HTMLElement[]) => h('div', { class: 'esec' }, h('div', { class: 'esec-t' }, name), ...kids);
    D.add({
      id: 'edit', title: 'Edit',
      body: h('div', { class: 'edit' },
        sec('Selection',
          h('div', { class: 'g2' },
            eb('Copy', `${MOD}+C`, () => this.ed.copy()), eb('Cut', `${MOD}+X`, () => this.ed.cut()),
            eb('Paste', `${MOD}+V`, () => this.ed.paste()), eb('Dup', `Duplicate (${MOD}+D)`, () => this.ed.duplicate()),
            eb('Move', 'M', () => this.ed.moveSelection()), eb('Delete', 'Del', () => this.ed.deleteSelection()),
            eb('All', `${MOD}+A`, () => this.ed.selectAll()), eb('None', 'Esc', () => this.ed.selectNone()),
            eb('Invert', `${MOD}+I`, () => this.ed.invertSelection()), eb('Paint', 'Fill selection with the colour', () => this.ed.paintSelection()),
          )),
        sec('Rotate 90°', h('div', { class: 'g3' },
          eb('X', 'Rotate selection (or model) around X', () => this.transform('rot', 0)),
          eb('Y', 'Rotate selection (or model) around Y', () => this.transform('rot', 1)),
          eb('Z', 'Rotate selection (or model) around Z', () => this.transform('rot', 2)))),
        sec('Flip', h('div', { class: 'g3' },
          eb('X', 'Flip selection (or model) on X', () => this.transform('flip', 0)),
          eb('Y', 'Flip selection (or model) on Y', () => this.transform('flip', 1)),
          eb('Z', 'Flip selection (or model) on Z', () => this.transform('flip', 2)))),
        sec('Model', h('div', { class: 'g2' },
          eb('Fit size', 'Fixed size that fits the voxels', () => this.fitToContent()),
          eb('Crop', 'Delete voxels outside the fixed size', () => this.cropToBounds()),
          eb('Center', 'Center the model on the grid', () => this.recenter()),
          eb('Clear', 'Delete every voxel', () => this.clearModel()))),
        this.el.selInfo = h('div', { class: 'sel-info' }),
      ),
    });

    // ---- history
    this.el.history = h('div', { class: 'history', role: 'list' });
    D.add({ id: 'history', title: 'History', grow: true, body: this.el.history });
    D.place();
  }

  // ================================================================ projects
  private async refreshProjects() {
    if (!this.projectsDir) this.projectsDir = await this.api.projectsDefaultDir();
    const dir = this.projectsDir;
    this.el.projDir.textContent = dir.split(/[\\/]/).pop() || dir;
    this.el.projDir.title = `${dir}\nClick to change the folder`;
    const list = await this.api.projectsList(dir);
    const L = this.el.projList;
    L.innerHTML = '';
    if (!list) { L.append(h('div', { class: 'note' }, 'Folder missing')); return; }
    if (!list.length) return;
    for (const f of list) {
      const cur = f.path === this.doc.filePath;
      const thumb = f.thumb ? h('img', { src: f.thumb, alt: '' }) : h('div', { class: 'proj-ph' }, icon(ICONS.voxel), f.name.split('.').pop()!.toUpperCase());
      L.append(h('button', {
        class: 'proj-card' + (cur ? ' cur' : ''),
        title: `${f.path}\nModified ${new Date(f.mtime).toLocaleString()}`,
        onclick: () => { if (!cur) this.openPath(f.path); },
      }, thumb, h('span', { class: 'proj-name' }, f.name.replace(/\.(vsmith|vox)$/i, ''))));
    }
  }

  private async chooseProjectsDir() {
    const d = await this.api.openDir('Choose projects folder', this.projectsDir || undefined);
    if (!d) return;
    this.projectsDir = d;
    localStorage.setItem('projectsDir', d);
    this.refreshProjects();
  }

  /** Small square picture of the model for the projects list. */
  private thumbnail(): string | null {
    if (!this.doc.grid.count) return null;
    const cam = this.vp.cam;
    const saved = { yaw: cam.yaw, pitch: cam.pitch, dist: cam.dist, t: cam.target.clone(), o: cam.orthographic };
    try {
      cam.yaw = Math.PI / 4; cam.pitch = 0.55; cam.orthographic = false;
      this.vp.frameBox(this.doc.grid.bounds());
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
    if (q.has('palette')) { this.vp.updatePalette(); this.doc.grid.markAllDirty(); this.renderPalette(); }
    if (q.has('voxels') || q.has('bounds') || q.has('history')) { this.vp.updateBounds(); this.renderSize(); }
    if (q.has('voxels') || q.has('selection')) this.vp.updateSelection();
    if (q.has('history')) { this.renderHistory(); this.renderTitle(); }
    if (q.has('file')) this.renderTitle();
    if (q.has('editor') || q.has('palette') || q.has('selection')) this.renderEditorState();
    if (q.has('editor') || q.has('voxels')) this.renderStatus();
  }

  private refreshAll() {
    for (const k of ['palette', 'voxels', 'bounds', 'history', 'selection', 'file', 'editor']) this.queue(k);
  }

  private renderEditorState() {
    for (const s of this.syncers) s();
    const sw = this.el.palGrid.children;
    for (let i = 1; i < 256; i++) (sw[i] as HTMLElement).classList.toggle('on', i === this.ed.color);
    const c = this.doc.palette.get(this.ed.color);
    this.el.activeIdx.innerHTML = '';
    this.el.activeIdx.append(`#${this.ed.color}`); this.el.activeIdx.title = toHex(c);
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
      const el = sw[i] as HTMLElement;
      const c = this.doc.palette.get(i);
      el.style.background = toHex(c);
      el.title = `#${i}  ${toHex(c)}`;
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
    const dirty = this.doc.history.dirty;
    this.el.title.textContent = name + (dirty ? ' •' : '');
    this.el.title.title = this.doc.filePath ?? 'Not saved yet';
    this.api.setTitle(`${name}${dirty ? ' •' : ''} — Voxelsmith`);
  }

  private renderStatus() {
    const hv = this.ed.hover;
    if (hv && hv.voxel) this.el.hoverInfo.textContent = `x ${hv.pos[0]}  y ${hv.pos[1]}  z ${hv.pos[2]}  ·  colour #${hv.voxel}`;
    else if (hv) this.el.hoverInfo.textContent = `x ${hv.place[0]}  y ${hv.place[1]}  z ${hv.place[2]}`;
    else this.el.hoverInfo.textContent = '';
    this.el.count.textContent = `${this.doc.grid.count.toLocaleString()} voxels`;
  }

  private docName() {
    const p = this.doc.filePath;
    if (!p) return 'Untitled';
    return p.split(/[\\/]/).pop()!;
  }

  // ================================================================ menus
  private fileMenu(): MenuEntry[] {
    return [
      { label: 'New', shortcut: `${MOD}+N`, action: () => this.newDoc() },
      { label: 'Open…', shortcut: `${MOD}+O`, action: () => this.open() },
      { label: 'Open recent', submenu: () => this.recent.map((p) => ({ label: p, action: () => this.openPath(p) })) },
      'sep',
      { label: 'Save', shortcut: `${MOD}+S`, action: () => this.save() },
      { label: 'Save as…', shortcut: `${MOD}+Shift+S`, action: () => this.saveAs() },
      'sep',
      { label: 'Export…', shortcut: `${MOD}+E`, action: () => this.exportDialog() },
      { label: 'Quick export .vox…', action: () => this.exportVox() },
      'sep',
      { label: 'Import palette…', action: () => this.importPaletteDialog() },
      { label: 'Export palette…', action: () => this.exportPaletteDialog() },
      'sep',
      { label: 'Settings…', shortcut: `${MOD}+,`, action: () => this.settingsDialog() },
      { label: 'Quit', shortcut: `${MOD}+Q`, action: () => this.requestClose() },
    ];
  }

  private editMenu(): MenuEntry[] {
    const H = this.doc.history;
    const hasSel = () => this.doc.selection.size > 0;
    return [
      { label: H.canUndo ? `Undo ${H.stack[H.index - 1].label}` : 'Undo', shortcut: `${MOD}+Z`, enabled: () => H.canUndo, action: () => this.undo() },
      { label: H.canRedo ? `Redo ${H.stack[H.index].label}` : 'Redo', shortcut: `${MOD}+Shift+Z`, enabled: () => H.canRedo, action: () => this.redo() },
      'sep',
      { label: 'Cut', shortcut: `${MOD}+X`, enabled: hasSel, action: () => this.ed.cut() },
      { label: 'Copy', shortcut: `${MOD}+C`, enabled: hasSel, action: () => this.ed.copy() },
      { label: 'Paste', shortcut: `${MOD}+V`, enabled: () => !!this.ed.clipboard, action: () => this.ed.paste() },
      { label: 'Paste in place', shortcut: `${MOD}+Shift+V`, enabled: () => !!this.ed.clipboard, action: () => this.ed.paste(true) },
      { label: 'Duplicate', shortcut: `${MOD}+D`, enabled: hasSel, action: () => this.ed.duplicate() },
      { label: 'Move selection', shortcut: 'M', enabled: hasSel, action: () => this.ed.moveSelection() },
      { label: 'Delete selection', shortcut: 'Del', enabled: hasSel, action: () => this.ed.deleteSelection() },
      { label: 'Paint selection', enabled: hasSel, action: () => this.ed.paintSelection() },
      'sep',
      { label: 'Clear model…', action: () => this.clearModel() },
    ];
  }

  private selectMenu(): MenuEntry[] {
    return [
      { label: 'Select all', shortcut: `${MOD}+A`, action: () => this.ed.selectAll() },
      { label: 'Deselect', shortcut: 'Esc', action: () => this.ed.selectNone() },
      { label: 'Invert selection', shortcut: `${MOD}+I`, action: () => this.ed.invertSelection() },
      { label: 'Select active colour', action: () => this.ed.selectColor(this.ed.color) },
      { label: 'Box select through model', checked: () => this.settings.xraySelect, action: () => { this.settings.xraySelect = !this.settings.xraySelect; this.saveSettings(); } },
      'sep',
      { label: 'Select tool', shortcut: 'S', action: () => this.ed.setTool('select') },
    ];
  }

  private viewMenu(): MenuEntry[] {
    const v = (label: string, name: Parameters<Viewport['cam']['view']>[0], key: string): MenuEntry => ({ label, shortcut: key, action: () => this.vp.cam.view(name) });
    return [
      { label: 'Frame model', shortcut: 'F', action: () => this.frame() },
      v('Front', 'front', 'Num 1'), v('Back', 'back', `${MOD}+Num 1`), v('Right', 'right', 'Num 3'), v('Left', 'left', `${MOD}+Num 3`),
      v('Top', 'top', 'Num 7'), v('Bottom', 'bottom', `${MOD}+Num 7`), v('Isometric', 'iso', 'Num 0'),
      { label: 'Orthographic', shortcut: 'Num 5', checked: () => this.vp.cam.orthographic, action: () => this.toggleOrtho() },
      { label: 'UI size', submenu: () => [1, 1.15, 1.3, 1.5, 1.75].map((z) => ({ label: `${Math.round(z * 100)}%`, checked: () => this.settings.uiScale === z, action: () => { this.settings.uiScale = z; this.saveSettings(); } })) },
      'sep',
      { label: 'Invert up/down orbit', checked: () => this.settings.invertY, action: () => { this.settings.invertY = !this.settings.invertY; this.saveSettings(); } },
      { label: 'Reset panel layout', action: () => this.dock.reset() },
      { label: 'Show grid', shortcut: 'G', checked: () => this.settings.showGrid, action: () => this.toggleGrid() },
      { label: 'Full screen', shortcut: 'F11', action: () => this.api.toggleFullscreen() },
      { label: 'Developer tools', shortcut: `${MOD}+Shift+I`, action: () => this.api.toggleDevTools() },
    ];
  }

  private helpMenu(): MenuEntry[] {
    return [
      { label: 'Keyboard & mouse shortcuts', shortcut: '?', action: () => this.shortcutsDialog() },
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

  private paletteMenu(e: MouseEvent) {
    showMenu([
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
        detail: '"Keep indices": voxels keep their slot and take the new colours.\n"Match colours": each voxel moves to the closest new colour so the model looks as similar as possible.',
        buttons: ['Keep indices', 'Match colours', 'Cancel'],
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
    this.doc.begin(`${kind === 'rot' ? 'Rotate' : 'Flip'} ${'XYZ'[axis]}`);
    for (const { p } of vox) this.doc.set(p[0], p[1], p[2], 0, true);
    for (const [q, c] of out) this.doc.set(q[0], q[1], q[2], c, true);
    this.doc.end();
    if (!whole) this.doc.setSelection(out.map(([q]) => q.join(',')));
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
          this.doc.load(p.grid, p.palette, p.bounds);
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
    if (!this.doc.history.dirty) return true;
    const r = await ask({
      type: 'warning',
      title: 'Unsaved changes',
      message: `Save changes to ${this.docName()}?`,
      detail: 'Your changes will be lost if you don\'t save them.',
      buttons: ['Save', 'Don\'t save', 'Cancel'],
      defaultId: 0, cancelId: 2,
    });
    if (r === 2) return false;
    if (r === 0) return await this.save();
    return true;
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
    this.voxSaveConfirmed = false;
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
      let grid: VoxelGrid, palette: Palette, bounds;
      if (isProject(data)) {
        const p = await readProject(data);
        ({ grid, palette, bounds } = p);
        this.doc.savePath = path;
      } else if (/\.vox$/i.test(name)) {
        const r = readVox(data);
        ({ grid, palette } = r);
        this.doc.savePath = null;
        if (r.models > 1) toast(`Merged ${r.models} models`);
      } else throw new Error('Unsupported file type');
      this.doc.load(grid, palette, bounds);
      this.doc.filePath = path;
      this.voxSaveConfirmed = false;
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
    const extra = withThumb ? { thumb: this.thumbnail() } : undefined;
    return writeProject({ grid: this.doc.grid, palette: this.doc.palette, bounds: this.doc.bounds.state(), extra });
  }

  async save(): Promise<boolean> {
    this.ed.cancelFloat();
    this.doc.end();
    if (this.doc.savePath) return this.writeProjectTo(this.doc.savePath);
    const fp = this.doc.filePath;
    if (fp && /\.vox$/i.test(fp)) {
      if (!this.voxSaveConfirmed) {
        const r = await ask({
          type: 'question',
          title: 'Save .vox file',
          message: `Save back to ${this.docName()}?`,
          detail: 'A .vox file stores voxels and the palette. Save as a Voxelsmith project (.vsmith) to also keep the model size settings.',
          buttons: ['Save .vox', 'Save as project…', 'Cancel'],
          defaultId: 0, cancelId: 2,
        });
        if (r === 2) return false;
        if (r === 1) return this.saveAs();
        this.voxSaveConfirmed = true;
      }
      try {
        await this.api.writeFile(fp, writeVox(this.doc.grid, this.doc.palette), true);
        this.afterSave();
        return true;
      } catch (err) {
        this.error('Could not save', err);
        return false;
      }
    }
    return this.saveAs();
  }

  async saveAs(): Promise<boolean> {
    this.ed.cancelFloat();
    const stem = this.docName().replace(/\.[^.]+$/, '');
    const p = await this.api.saveDialog(this.inProjects(`${stem}.vsmith`), [{ name: 'Voxelsmith project', extensions: ['vsmith'] }], 'Save project');
    if (!p) return false;
    return this.writeProjectTo(p);
  }

  private inProjects(name: string) {
    return this.projectsDir ? `${this.projectsDir}/${name}` : name;
  }

  private async writeProjectTo(p: string) {
    try {
      await this.api.writeFile(p, await this.projectBytes(true), true);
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
    if (!this.doc.history.dirty || this.editSerial === this.autosavedSerial) return;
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
      await this.api.writeFile(p, writeVox(this.doc.grid, this.doc.palette));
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
        await this.api.writeFile(p, await exportGLB(this.doc.grid, this.doc.palette, res));
      } else if (res.fmt === 'ply') {
        await this.api.writeFile(p, exportPLY(this.doc.grid, this.doc.palette, res));
      } else {
        const info = await this.api.pathInfo(p);
        await this.api.writeSiblings(p, await exportOBJ(this.doc.grid, this.doc.palette, res, info.stem));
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
      const auto = h('select', null,
        h('option', { value: '0' }, 'Off'), h('option', { value: '30' }, 'Every 30 seconds'), h('option', { value: '60' }, 'Every minute'),
        h('option', { value: '120' }, 'Every 2 minutes'), h('option', { value: '300' }, 'Every 5 minutes'),
      );
      auto.value = String(this.settings.autosaveSec);
      return h('div', { class: 'modal-body' },
        h('label', { class: 'field' }, 'Mouse controls', preset),
        h('label', { class: 'field' }, 'Autosave (for crash recovery)', auto),
        h('p', { class: 'note' }, 'Autosave writes a recovery copy in the background; it never overwrites your file. It also runs when you switch to another window.'),
        h('div', { class: 'modal-foot' },
          h('button', { class: 'primary', onclick: () => {
            this.settings.mousePreset = preset.value as MousePreset;
            this.settings.autosaveSec = +auto.value;
            this.saveSettings();
            this.applySettings();
            close();
          } }, 'Done'),
        ),
      );
    });
  }

  private shortcutsDialog() {
    const groups: [string, [string, string][]][] = [
      ['Camera', [
        [this.settings.mousePreset === 'blender' ? 'Middle-drag' : 'Right-drag', 'Orbit'],
        [this.settings.mousePreset === 'blender' ? 'Shift + middle-drag' : 'Middle-drag  /  Shift + right-drag', 'Pan'],
        ['Scroll', 'Zoom'], ['F', 'Frame model'], ['Numpad 1 / 3 / 7 / 0', 'Front / right / top / iso'],
        [`${MOD} + numpad`, 'Opposite side'], ['Numpad 5', 'Perspective ↔ orthographic'], ['G', 'Toggle grid'],
      ]],
      ['Drawing', [
        ['A / E / P', 'Add / erase / paint'], ['1 – 5', 'Voxel, box, line, face, fill brush'], ['S', 'Select tool'],
        ['I  or  Alt + click', 'Pick colour'], ['[  /  ]', 'Previous / next colour'], ['Esc', 'Cancel / deselect'],
      ]],
      ['Selection & clipboard', [
        [`${MOD} + C / X / V`, 'Copy / cut / paste (attached to mouse)'], [`${MOD} + Shift + V`, 'Paste in place'],
        [`${MOD} + D`, 'Duplicate'], ['M', 'Move selection'], ['Del', 'Delete selection'],
        [`${MOD} + A`, 'Select all'], [`${MOD} + I`, 'Invert selection'], ['Shift / Ctrl + select', 'Add / remove'],
      ]],
      ['While placing', [
        ['Click / Enter', 'Place'], ['Arrows, PgUp / PgDn', 'Nudge (relative to camera)'], ['R / Shift+R / Ctrl+R', 'Rotate Y / X / Z'],
        ['G', 'Attach to mouse'], ['Esc', 'Cancel'],
      ]],
      ['File & history', [
        [`${MOD} + Z`, 'Undo'], [`${MOD} + Shift + Z  /  ${MOD} + Y`, 'Redo'], [`${MOD} + S`, 'Save'],
        [`${MOD} + Shift + S`, 'Save as'], [`${MOD} + O`, 'Open'], [`${MOD} + N`, 'New'], [`${MOD} + E`, 'Export'],
      ]],
    ];
    modal<void>('Shortcuts', () => h('div', { class: 'modal-body shortcuts' },
      ...groups.map(([g, rows]) => h('div', { class: 'sc-group' }, h('h4', null, g),
        ...rows.map(([k, d]) => h('div', { class: 'sc-row' }, h('kbd', null, k), h('span', null, d))))),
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
    this.vp.frameBox(this.doc.bounds.box() ?? this.doc.grid.bounds());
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

      if (mod) {
        switch (k) {
          case 'z': e.shiftKey ? this.redo() : this.undo(); break;
          case 'y': this.redo(); break;
          case 's': e.shiftKey ? this.saveAs() : this.save(); break;
          case 'o': this.open(); break;
          case 'n': this.newDoc(); break;
          case 'e': this.exportDialog(); break;
          case 'c': ed.copy(); break;
          case 'x': ed.cut(); break;
          case 'v': ed.paste(e.shiftKey); break;
          case 'd': ed.duplicate(); break;
          case 'a': e.shiftKey ? ed.selectNone() : ed.selectAll(); break;
          case 'i': e.shiftKey ? this.api.toggleDevTools() : ed.invertSelection(); break;
          case 'q': this.requestClose(); break;
          case ',': this.settingsDialog(); break;
          default: handled = false;
        }
        if (!handled && e.code.startsWith('Numpad')) handled = this.numpad(e.code, true);
      } else if (e.code.startsWith('Numpad') && e.code !== 'NumpadEnter') {
        handled = this.numpad(e.code, false);
      } else {
        switch (e.key) {
          case 'a': case 'A': ed.setAction('add'); break;
          case 'e': case 'E': ed.setAction('erase'); break;
          case 'p': case 'P': ed.setAction('paint'); break;
          case '1': ed.setBrush('voxel'); break;
          case '2': ed.setBrush('box'); break;
          case '3': ed.setBrush('line'); break;
          case '4': ed.setBrush('face'); break;
          case '5': ed.setBrush('fill'); break;
          case 's': case 'S': ed.setTool('select'); break;
          case 'i': case 'I': ed.setTool('pick'); break;
          case 'm': case 'M': ed.moveSelection(); break;
          case 'f': case 'F': this.frame(); break;
          case 'g': case 'G': this.toggleGrid(); break;
          case '[': ed.setColor(ed.color - 1); break;
          case ']': ed.setColor(ed.color + 1); break;
          case 'Delete': case 'Backspace': ed.deleteSelection(); break;
          case 'Escape': ed.escape(); closeMenus(); break;
          case 'Enter': ed.enter(); break;
          case '?': this.shortcutsDialog(); break;
          case 'F11': this.api.toggleFullscreen(); break;
          default: handled = false;
        }
      }
      if (handled) e.preventDefault();
    });
  }

  private numpad(code: string, mod: boolean): boolean {
    const cam = this.vp.cam;
    switch (code) {
      case 'Numpad1': cam.view(mod ? 'back' : 'front'); return true;
      case 'Numpad3': cam.view(mod ? 'left' : 'right'); return true;
      case 'Numpad7': cam.view(mod ? 'bottom' : 'top'); return true;
      case 'Numpad0': cam.view('iso'); return true;
      case 'Numpad5': this.toggleOrtho(); return true;
      case 'NumpadDecimal': this.frame(); return true;
    }
    return false;
  }
}

function identityMap() {
  const m = new Uint8Array(256);
  for (let i = 0; i < 256; i++) m[i] = i;
  return m;
}
