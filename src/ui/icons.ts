// Simple 20×20 line icons (original artwork).
const svg = (body: string) =>
  `<svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;

export const ICONS = {
  add: svg('<path d="M10 4v12M4 10h12"/>'),
  erase: svg('<path d="M4 10h12"/>'),
  paint: svg('<path d="M4 16c2 0 3-1 3-3l7-7a1.5 1.5 0 0 0-2-2l-7 7c-2 0-3 1-3 3z"/><path d="M11 5l4 4"/>'),
  voxel: svg('<path d="M10 3l6 3.5v7L10 17l-6-3.5v-7z"/><path d="M4 6.5l6 3.5 6-3.5M10 10v7"/>'),
  box: svg('<rect x="3.5" y="5.5" width="13" height="9" rx="1"/><path d="M3.5 9.5h13M8 5.5v9M12 5.5v9"/>'),
  line: svg('<path d="M4 16L16 4"/><circle cx="4" cy="16" r="1.4"/><circle cx="16" cy="4" r="1.4"/>'),
  face: svg('<path d="M3 13l7-4 7 4-7 4z"/><path d="M10 9V3M7.5 5.5L10 3l2.5 2.5"/>'),
  fill: svg('<path d="M5 9l5-5 6 6-5 5z"/><path d="M5 9l-1 4a2 2 0 0 0 2 2l5-0"/><path d="M16 14c0 1 .7 2 1.2 2s1-1 1-2-1.1-2-1.1-2-1.1 1-1.1 2z"/>'),
  select: svg('<path d="M4 4h3M9 4h2M13 4h3v3M16 9v2M16 13v3h-3M11 16H9M7 16H4v-3M4 11V9M4 7V4"/>'),
  pick: svg('<path d="M13 3l4 4-2 2-4-4z"/><path d="M12 6l-7 7-1 3 3-1 7-7"/>'),
  move: svg('<path d="M10 3v14M3 10h14M10 3l-2 2M10 3l2 2M10 17l-2-2M10 17l2-2M3 10l2-2M3 10l2 2M17 10l-2-2M17 10l-2 2"/>'),
  mirror: svg('<path d="M10 3v14" stroke-dasharray="2 2"/><path d="M7 6L3 10l4 4zM13 6l4 4-4 4z"/>'),
  undo: svg('<path d="M7 5L3 9l4 4"/><path d="M3 9h9a4 4 0 0 1 0 8H9"/>'),
  redo: svg('<path d="M13 5l4 4-4 4"/><path d="M17 9H8a4 4 0 0 0 0 8h3"/>'),
  trash: svg('<path d="M4 6h12M8 6V4h4v2M6 6l1 10h6l1-10"/>'),
  copy: svg('<rect x="7" y="7" width="9" height="9" rx="1"/><path d="M4 13V4h9"/>'),
  paste: svg('<rect x="5" y="4" width="10" height="13" rx="1"/><path d="M8 4V3h4v1M8 9h4M8 12h4"/>'),
  open: svg('<path d="M3 6h5l2 2h7v8H3z"/>'),
  save: svg('<path d="M10 3v9M6 8l4 4 4-4M4 15h12"/>'),
  more: svg('<circle cx="5" cy="10" r="1.2"/><circle cx="10" cy="10" r="1.2"/><circle cx="15" cy="10" r="1.2"/>'),
  center: svg('<circle cx="10" cy="10" r="5"/><path d="M10 2v4M10 14v4M2 10h4M14 10h4"/>'),
};
