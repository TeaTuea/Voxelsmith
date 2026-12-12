type Attrs = Record<string, unknown> & { class?: string; style?: Partial<CSSStyleDeclaration> | string };

/** Tiny element builder: h('div', {class: 'x', onclick: fn}, child, 'text') */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Attrs | null = null,
  ...children: (Node | string | null | undefined | false)[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v as EventListener);
      else if (k === 'html') el.innerHTML = String(v);
      else if (k in el && k !== 'list' && typeof v !== 'string') (el as unknown as Record<string, unknown>)[k] = v;
      else el.setAttribute(k, v === true ? '' : String(v));
    }
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}

export function icon(svg: string) {
  const s = document.createElement('span');
  s.className = 'ico';
  s.innerHTML = svg;
  return s;
}

/** Modal dialog. Resolves with the value passed to close(). */
export function modal<T>(title: string, build: (close: (v: T | null) => void) => HTMLElement, wide = false): Promise<T | null> {
  return new Promise((resolve) => {
    const prevFocus = document.activeElement as HTMLElement | null;
    const close = (v: T | null) => {
      back.remove();
      document.removeEventListener('keydown', onKey, true);
      prevFocus?.focus?.();
      resolve(v);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); close(null); }
    };
    const box = h('div', { class: 'modal' + (wide ? ' wide' : ''), role: 'dialog', 'aria-label': title },
      h('div', { class: 'modal-head' }, h('h2', null, title), h('button', { class: 'icon-btn', title: 'Close (Esc)', onclick: () => close(null) }, '✕')),
      build(close),
    );
    const back = h('div', { class: 'modal-back', onmousedown: (e: MouseEvent) => { if (e.target === back) close(null); } }, box);
    document.body.append(back);
    document.addEventListener('keydown', onKey, true);
    const f = box.querySelector<HTMLElement>('[autofocus], input, select, button.primary');
    f?.focus();
  });
}

let toastTimer = 0;
export function toast(msg: string) {
  let t = document.getElementById('toast');
  if (!t) {
    t = h('div', { id: 'toast' });
    document.body.append(t);
  }
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => t!.classList.remove('show'), 2600);
}

export interface MenuItem {
  label: string;
  shortcut?: string;
  action?: () => void;
  enabled?: () => boolean;
  checked?: () => boolean;
  submenu?: () => MenuItem[];
}
export type MenuEntry = MenuItem | 'sep';

let openMenu: HTMLElement | null = null;
export function closeMenus() {
  openMenu?.remove();
  openMenu = null;
  document.querySelectorAll('.menubar .open').forEach((e) => e.classList.remove('open'));
}

export function showMenu(items: MenuEntry[], x: number, y: number, anchor?: HTMLElement) {
  closeMenus();
  const m = h('div', { class: 'menu', role: 'menu' });
  for (const it of items) {
    if (it === 'sep') { m.append(h('div', { class: 'menu-sep' })); continue; }
    const enabled = it.enabled ? it.enabled() : true;
    const row = h('button', {
      class: 'menu-item' + (enabled ? '' : ' disabled'),
      role: 'menuitem',
      disabled: !enabled,
      onclick: () => { closeMenus(); it.action?.(); },
    },
      h('span', { class: 'menu-check' }, it.checked?.() ? '✓' : ''),
      h('span', { class: 'menu-label' }, it.label),
      h('span', { class: 'menu-key' }, it.shortcut ?? (it.submenu ? '›' : '')),
    );
    if (it.submenu) {
      row.onclick = (e) => {
        e.stopPropagation();
        const r = row.getBoundingClientRect();
        const sub = it.submenu!();
        const keep = openMenu;
        showMenu(sub.length ? sub : [{ label: '(empty)', enabled: () => false }], r.right, r.top);
        keep?.remove();
      };
    }
    m.append(row);
  }
  document.body.append(m);
  const r = m.getBoundingClientRect();
  m.style.left = Math.min(x, window.innerWidth - r.width - 4) + 'px';
  m.style.top = Math.min(y, window.innerHeight - r.height - 4) + 'px';
  openMenu = m;
  anchor?.classList.add('open');
}

document.addEventListener('mousedown', (e) => {
  if (openMenu && !openMenu.contains(e.target as Node) && !(e.target as HTMLElement).closest('.menubar button')) closeMenus();
});

export interface AskOptions {
  type?: string;
  title?: string;
  message: string;
  detail?: string;
  buttons: string[];
  defaultId?: number;
  cancelId?: number;
}

/** In-app message box (replaces the system one so all text stays in one language and style). */
export async function ask(o: AskOptions): Promise<number> {
  const r = await modal<number>(o.title ?? '', (close) =>
    h('div', { class: 'modal-body ask' },
      h('p', { class: 'ask-msg' }, o.message),
      o.detail ? h('p', { class: 'note', style: { whiteSpace: 'pre-line' } }, o.detail) : null,
      h('div', { class: 'modal-foot' },
        ...o.buttons.map((b, i) => h('button', { class: i === (o.defaultId ?? 0) ? 'primary' : '', autofocus: i === (o.defaultId ?? 0), onclick: () => close(i) }, b)),
      ),
    ),
  );
  return r ?? o.cancelId ?? o.buttons.length - 1;
}
