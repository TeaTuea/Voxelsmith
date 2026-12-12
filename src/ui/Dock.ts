import { h } from './dom';

/**
 * Two dock columns (left/right) holding panels. Drag a panel by its header to
 * move it to another spot or column; click the arrow to collapse it.
 * Drag the inner edge of a column to resize it. The layout is saved.
 */
export interface PanelDef {
  id: string;
  title: string;
  body: HTMLElement;
  /** take up spare vertical space */
  grow?: boolean;
  /** extra buttons in the header */
  actions?: HTMLElement[];
}

interface Layout {
  left: string[];
  right: string[];
  collapsed: string[];
  widths: { left: number; right: number };
}

const KEY = 'dockLayout.v1';

export class Dock {
  left: HTMLElement;
  right: HTMLElement;
  private panels = new Map<string, HTMLElement>();
  private layout: Layout;
  private marker = h('div', { class: 'dock-marker' });
  private dragId: string | null = null;

  constructor(private defaults: Layout) {
    this.layout = this.load();
    this.left = h('aside', { class: 'dock left' });
    this.right = h('aside', { class: 'dock right' });
    for (const col of [this.left, this.right]) {
      col.addEventListener('dragover', (e) => this.dragOver(e, col));
      col.addEventListener('drop', (e) => this.drop(e, col));
      col.addEventListener('dragleave', (e) => {
        if (!col.contains(e.relatedTarget as Node)) this.marker.remove();
      });
    }
    this.applyWidths();
  }

  private load(): Layout {
    try {
      const l = JSON.parse(localStorage.getItem(KEY) || 'null');
      if (l && Array.isArray(l.left) && Array.isArray(l.right)) return { ...this.defaults, ...l };
    } catch { /* ignore */ }
    return structuredClone(this.defaults);
  }

  private save() {
    this.layout.left = [...this.left.querySelectorAll<HTMLElement>(':scope > .dpanel')].map((p) => p.dataset.id!);
    this.layout.right = [...this.right.querySelectorAll<HTMLElement>(':scope > .dpanel')].map((p) => p.dataset.id!);
    localStorage.setItem(KEY, JSON.stringify(this.layout));
  }

  reset() {
    localStorage.removeItem(KEY);
    this.layout = structuredClone(this.defaults);
    this.place();
    this.applyWidths();
  }

  /** Splitter elements to put between the columns and the viewport. */
  splitter(side: 'left' | 'right') {
    const s = h('div', { class: 'dock-split', title: 'Drag to resize' });
    s.addEventListener('pointerdown', (e) => {
      s.setPointerCapture(e.pointerId);
      const startX = e.clientX, startW = this.layout.widths[side];
      const mv = (ev: PointerEvent) => {
        const dx = ev.clientX - startX;
        this.layout.widths[side] = Math.max(200, Math.min(520, startW + (side === 'left' ? dx : -dx)));
        this.applyWidths();
      };
      const up = () => {
        s.removeEventListener('pointermove', mv);
        s.removeEventListener('pointerup', up);
        this.save();
        window.dispatchEvent(new Event('resize'));
      };
      s.addEventListener('pointermove', mv);
      s.addEventListener('pointerup', up);
    });
    return s;
  }

  private applyWidths() {
    this.left.style.width = this.layout.widths.left + 'px';
    this.right.style.width = this.layout.widths.right + 'px';
  }

  add(def: PanelDef) {
    const chev = h('button', { class: 'dp-chev', title: 'Collapse / expand' }, '▾');
    const head = h('div', { class: 'dp-head', draggable: true, title: 'Drag to move this panel' },
      chev, h('span', { class: 'dp-title' }, def.title), h('span', { class: 'dp-grip' }, '⋮⋮'),
      h('div', { class: 'dp-actions' }, ...(def.actions ?? [])),
    );
    const panel = h('section', { class: 'dpanel' + (def.grow ? ' grow' : ''), 'data-id': def.id }, head, h('div', { class: 'dp-body' }, def.body));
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
    for (const [side, col] of [['left', this.left], ['right', this.right]] as const) {
      for (const id of this.layout[side]) {
        const p = this.panels.get(id);
        if (p && !seen.has(id)) { col.append(p); seen.add(id); }
      }
    }
    // panels added in a newer version that the saved layout doesn't know about
    for (const [id, p] of this.panels) {
      if (seen.has(id)) continue;
      const side = this.defaults.left.includes(id) ? this.left : this.right;
      side.append(p);
    }
    for (const [id, p] of this.panels) p.classList.toggle('collapsed', this.layout.collapsed.includes(id));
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
