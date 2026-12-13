import { h } from './dom';

/**
 * Dock columns holding panels. Drag a panel by its header to move it within or
 * between columns; click the arrow to collapse it. Drag a column's edge to
 * resize it. The layout is saved.
 */
export interface PanelDef {
  id: string;
  title: string;
  body: HTMLElement;
  /** take up spare vertical space */
  grow?: boolean;
  /** extra buttons in the header */
  actions?: HTMLElement[];
  /** only shown in this mode (default: always) */
  mode?: 'model' | 'render';
}

export interface Layout {
  cols: Record<string, string[]>;
  collapsed: string[];
  widths: Record<string, number>;
}

const KEY = 'dockLayout.v3';

export class Dock {
  cols: Record<string, HTMLElement> = {};
  private panels = new Map<string, HTMLElement>();
  private layout: Layout;
  private marker = h('div', { class: 'dock-marker' });
  private dragId: string | null = null;

  constructor(private defaults: Layout) {
    this.layout = this.load();
    for (const name of Object.keys(defaults.cols)) {
      const col = h('aside', { class: 'dock dock-' + name });
      col.addEventListener('dragover', (e) => this.dragOver(e, col));
      col.addEventListener('drop', (e) => this.drop(e, col));
      col.addEventListener('dragleave', (e) => {
        if (!col.contains(e.relatedTarget as Node)) this.marker.remove();
      });
      this.cols[name] = col;
    }
    this.applyWidths();
  }

  private load(): Layout {
    try {
      const l = JSON.parse(localStorage.getItem(KEY) || 'null');
      if (l && l.cols) return { ...structuredClone(this.defaults), ...l, widths: { ...this.defaults.widths, ...l.widths } };
    } catch { /* ignore */ }
    return structuredClone(this.defaults);
  }

  private save() {
    for (const [name, col] of Object.entries(this.cols)) {
      this.layout.cols[name] = [...col.querySelectorAll<HTMLElement>(':scope > .dpanel')].map((p) => p.dataset.id!);
    }
    localStorage.setItem(KEY, JSON.stringify(this.layout));
  }

  reset() {
    localStorage.removeItem(KEY);
    this.layout = structuredClone(this.defaults);
    this.place();
    this.applyWidths();
    window.dispatchEvent(new Event('resize'));
  }

  /** A drag handle that resizes column `name`; `grow` is +1 if dragging right widens it. */
  splitter(name: string, grow: 1 | -1) {
    const s = h('div', { class: 'dock-split', title: 'Drag to resize' });
    s.addEventListener('pointerdown', (e) => {
      s.setPointerCapture(e.pointerId);
      const startX = e.clientX, startW = this.layout.widths[name];
      const mv = (ev: PointerEvent) => {
        this.layout.widths[name] = Math.max(90, Math.min(560, startW + (ev.clientX - startX) * grow));
        this.applyWidths();
      };
      const up = () => {
        s.removeEventListener('pointermove', mv);
        s.removeEventListener('pointerup', up);
        this.save();
      };
      s.addEventListener('pointermove', mv);
      s.addEventListener('pointerup', up);
    });
    return s;
  }

  private applyWidths() {
    for (const [name, col] of Object.entries(this.cols)) col.style.width = (this.layout.widths[name] ?? 200) + 'px';
  }

  add(def: PanelDef) {
    const chev = h('button', { class: 'dp-chev', title: 'Collapse / expand' }, '▾');
    const head = h('div', { class: 'dp-head', draggable: true, title: 'Drag to move · double-click to collapse' },
      chev, h('span', { class: 'dp-title' }, def.title),
      h('div', { class: 'dp-actions' }, ...(def.actions ?? [])),
    );
    // with several buttons the centred title would sit under them
    if ((def.actions?.length ?? 0) >= 3) head.classList.add('many');
    const panel = h('section', { class: 'dpanel' + (def.grow ? ' grow' : ''), 'data-id': def.id, 'data-mode': def.mode ?? '' }, head, h('div', { class: 'dp-body' }, def.body));
    chev.addEventListener('click', () => this.toggle(def.id));
    head.addEventListener('dblclick', (e) => { if (!(e.target as HTMLElement).closest('button')) this.toggle(def.id); });
    head.addEventListener('dragstart', (e) => {
      if ((e.target as HTMLElement).closest('.dp-actions')) { e.preventDefault(); return; }
      this.dragId = def.id;
      e.dataTransfer!.setData('text/x-panel', def.id);
      e.dataTransfer!.effectAllowed = 'move';
      panel.classList.add('dragging');
    });
    head.addEventListener('dragend', () => {
      this.dragId = null;
      panel.classList.remove('dragging');
      this.marker.remove();
    });
    this.panels.set(def.id, panel);
  }

  /** Put panels into columns according to the saved layout. */
  place() {
    const seen = new Set<string>();
    for (const [name, col] of Object.entries(this.cols)) {
      for (const id of this.layout.cols[name] ?? []) {
        const p = this.panels.get(id);
        if (p && !seen.has(id)) { col.append(p); seen.add(id); }
      }
    }
    // panels the saved layout doesn't know about go to their default column
    for (const [id, p] of this.panels) {
      if (seen.has(id)) continue;
      const name = Object.keys(this.defaults.cols).find((n) => this.defaults.cols[n].includes(id)) ?? Object.keys(this.cols)[0];
      // keep the default order: go in front of the next default panel already in that column
      const order = this.defaults.cols[name] ?? [];
      const next = order.slice(order.indexOf(id) + 1).map((n) => this.panels.get(n)).find((q) => q && q.parentElement === this.cols[name]);
      if (next) this.cols[name].insertBefore(p, next); else this.cols[name].append(p);
    }
    for (const [id, p] of this.panels) p.classList.toggle('collapsed', this.layout.collapsed.includes(id));
  }

  /** Show panels for one mode; columns with nothing visible collapse away. */
  setMode(mode: 'model' | 'render') {
    for (const p of this.panels.values()) {
      const m = p.dataset.mode;
      p.classList.toggle('mode-hidden', !!m && m !== mode);
    }
    for (const col of Object.values(this.cols)) {
      const any = [...col.querySelectorAll<HTMLElement>(':scope > .dpanel')].some((p) => !p.classList.contains('mode-hidden'));
      col.classList.toggle('empty', !any);
      (col.nextElementSibling as HTMLElement | null)?.classList.toggle('empty', !any);
    }
  }

  toggle(id: string) {
    const c = new Set(this.layout.collapsed);
    c.has(id) ? c.delete(id) : c.add(id);
    this.layout.collapsed = [...c];
    this.panels.get(id)?.classList.toggle('collapsed', c.has(id));
    this.save();
  }

  private insertBefore(col: HTMLElement, y: number): HTMLElement | null {
    for (const p of col.querySelectorAll<HTMLElement>(':scope > .dpanel')) {
      if (p.dataset.id === this.dragId) continue;
      const r = p.getBoundingClientRect();
      if (y < r.top + r.height / 2) return p;
    }
    return null;
  }

  private dragOver(e: DragEvent, col: HTMLElement) {
    if (!this.dragId) return;
    e.preventDefault();
    e.dataTransfer!.dropEffect = 'move';
    const before = this.insertBefore(col, e.clientY);
    if (before) col.insertBefore(this.marker, before);
    else col.append(this.marker);
  }

  private drop(e: DragEvent, col: HTMLElement) {
    if (!this.dragId) return;
    e.preventDefault();
    const p = this.panels.get(this.dragId);
    if (p) {
      const before = this.insertBefore(col, e.clientY);
      if (before) col.insertBefore(p, before);
      else col.append(p);
    }
    this.marker.remove();
    this.save();
  }
}
