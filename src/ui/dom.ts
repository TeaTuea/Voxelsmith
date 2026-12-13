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
  submenu?: () => MenuEntry[];
}
export type MenuEntry = MenuItem | 'sep';

/** open menus, parent first (submenus cascade beside their row) */
const menuStack: HTMLElement[] = [];
let menuAnchor: HTMLElement | null = null;
export function closeMenus(fromLevel = 0) {
  while (menuStack.length > fromLevel) menuStack.pop()!.remove();
  if (fromLevel === 0) {
    menuAnchor?.classList.remove('open');
    menuAnchor = null;
    document.querySelectorAll('.menubar .open').forEach((e) => e.classList.remove('open'));
  }
}

/** altX: where the menu's right edge goes if it doesn't fit at x (submenus flip to the parent's left) */
export function showMenu(items: MenuEntry[], x: number, y: number, anchor?: HTMLElement, level = 0, altX?: number) {
  closeMenus(level);
  const m = h('div', { class: 'menu', role: 'menu' });
  for (const it of items) {
    if (it === 'sep') { m.append(h('div', { class: 'menu-sep' })); continue; }
    const enabled = it.enabled ? it.enabled() : true;
    const row = h('button', {
      class: 'menu-item' + (enabled ? '' : ' disabled'),
      role: 'menuitem',
      disabled: !enabled,
      onclick: () => { if (it.submenu) return; closeMenus(); it.action?.(); },
    },
      h('span', { class: 'menu-check' }, it.checked?.() ? '✓' : ''),
      h('span', { class: 'menu-label' }, it.label),
      h('span', { class: 'menu-key' }, it.shortcut ?? (it.submenu ? '›' : '')),
    );
    const openSub = () => {
      const r = row.getBoundingClientRect();
      const sub = it.submenu!();
      showMenu(sub.length ? sub : [{ label: '(empty)', enabled: () => false }], r.right - 2, r.top - 4, undefined, level + 1, m.getBoundingClientRect().left + 2);
      m.querySelectorAll('.menu-item.sub-open').forEach((e) => e.classList.remove('sub-open'));
      row.classList.add('sub-open');
    };
    if (it.submenu) {
      // submenus open on click only, so moving down the menu never pops one open
      row.onclick = (e) => { e.stopPropagation(); if (row.classList.contains('sub-open')) { closeMenus(level + 1); row.classList.remove('sub-open'); } else openSub(); };
    } else {
      row.onmouseenter = () => { closeMenus(level + 1); m.querySelectorAll('.menu-item.sub-open').forEach((e) => e.classList.remove('sub-open')); };
    }
    m.append(row);
  }
  document.body.append(m);
  const r = m.getBoundingClientRect();
  if (altX !== undefined && x + r.width > window.innerWidth - 4) x = altX - r.width;
  m.style.left = Math.max(4, Math.min(x, window.innerWidth - r.width - 4)) + 'px';
  m.style.top = Math.max(4, Math.min(y, window.innerHeight - r.height - 4)) + 'px';
  menuStack.push(m);
  if (anchor) { menuAnchor = anchor; anchor.classList.add('open'); }
}

document.addEventListener('mousedown', (e) => {
  if (menuStack.length && !menuStack.some((m) => m.contains(e.target as Node)) && !(menuAnchor && menuAnchor.contains(e.target as Node))) closeMenus();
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

/** Small in-app text prompt (name a file/folder). Resolves null on cancel. */
export function promptText(title: string, value = '', okLabel = 'OK'): Promise<string | null> {
  return modal<string>(title, (close) => {
    const inp = h('input', { type: 'text', value, class: 'prompt-input', spellcheck: false });
    const ok = () => { const v = inp.value.trim(); if (v) close(v); };
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') ok(); if (e.key === 'Escape') close(null); e.stopPropagation(); });
    setTimeout(() => { inp.focus(); const dot = value.lastIndexOf('.'); inp.setSelectionRange(0, dot > 0 ? dot : value.length); });
    return h('div', { class: 'modal-body ask' }, inp,
      h('div', { class: 'modal-foot' }, h('button', { class: 'primary', onclick: ok }, okLabel), h('button', { onclick: () => close(null) }, 'Cancel')));
  });
}
