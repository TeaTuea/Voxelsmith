/**
 * Rebindable keyboard shortcuts. A combo is a string like "ctrl+shift+s", "t", "f2",
 * "delete" or "num1" (numpad keys). User overrides are stored per action id;
 * actions not overridden use their defaults.
 */

export interface KeyAction {
  id: string;
  label: string;
  group: string;
  keys: string[];
}

export const KEY_ACTIONS: KeyAction[] = [
  // File
  { id: 'new', label: 'New', group: 'File', keys: ['ctrl+p', 'ctrl+n'] },
  { id: 'open', label: 'Open', group: 'File', keys: ['ctrl+o'] },
  { id: 'save', label: 'Save', group: 'File', keys: ['ctrl+s'] },
  { id: 'saveAs', label: 'Save as', group: 'File', keys: ['ctrl+shift+s', 'ctrl+shift+p'] },
  { id: 'export', label: 'Export', group: 'File', keys: ['ctrl+e'] },
  { id: 'settings', label: 'Settings', group: 'File', keys: ['ctrl+,'] },
  { id: 'quit', label: 'Quit', group: 'File', keys: ['ctrl+q'] },
  // Edit
  { id: 'undo', label: 'Undo', group: 'Edit', keys: ['ctrl+z'] },
  { id: 'redo', label: 'Redo', group: 'Edit', keys: ['ctrl+shift+z', 'ctrl+y'] },
  { id: 'copy', label: 'Copy', group: 'Edit', keys: ['ctrl+c'] },
  { id: 'cut', label: 'Cut', group: 'Edit', keys: ['ctrl+x'] },
  { id: 'paste', label: 'Paste', group: 'Edit', keys: ['ctrl+v'] },
  { id: 'pasteInPlace', label: 'Paste in place', group: 'Edit', keys: ['ctrl+shift+v'] },
  { id: 'full', label: 'Full', group: 'Edit', keys: ['u'] },
  { id: 'fill', label: 'Fill (paint all)', group: 'Edit', keys: ['i'] },
  { id: 'clear', label: 'Clear', group: 'Edit', keys: ['delete', 'backspace'] },
  // Selection
  { id: 'selectAll', label: 'Select all', group: 'Selection', keys: ['ctrl+a'] },
  { id: 'selectNone', label: 'Deselect', group: 'Selection', keys: ['ctrl+d'] },
  { id: 'selectInvert', label: 'Invert selection', group: 'Selection', keys: ['ctrl+i'] },
  // Brush
  { id: 'attach', label: 'Attach', group: 'Brush', keys: ['t'] },
  { id: 'erase', label: 'Erase', group: 'Brush', keys: ['r'] },
  { id: 'paint', label: 'Paint', group: 'Brush', keys: ['g'] },
  { id: 'select', label: 'Select tool', group: 'Brush', keys: ['m'] },
  { id: 'brushVoxel', label: 'Voxel brush', group: 'Brush', keys: ['v'] },
  { id: 'brushFace', label: 'Face brush', group: 'Brush', keys: ['f'] },
  { id: 'brushBox', label: 'Box brush', group: 'Brush', keys: ['b'] },
  { id: 'brushLine', label: 'Line brush', group: 'Brush', keys: ['l'] },
  { id: 'brushFill', label: 'Fill brush', group: 'Brush', keys: ['k'] },
  { id: 'brushCircle', label: 'Circle / cylinder brush', group: 'Brush', keys: ['c'] },
  { id: 'brushSphere', label: 'Sphere brush', group: 'Brush', keys: ['o'] },
  { id: 'hollow', label: 'Hollow shapes', group: 'Brush', keys: ['h'] },
  { id: 'brushPattern', label: 'Pattern brush (stamps the clipboard)', group: 'Brush', keys: ['p'] },
  { id: 'colorLock', label: 'Lock / unlock current colour', group: 'Brush', keys: ['shift+l'] },
  { id: 'mirrorX', label: 'Mirror X', group: 'Brush', keys: ['1'] },
  { id: 'mirrorY', label: 'Mirror Y', group: 'Brush', keys: ['2'] },
  { id: 'mirrorZ', label: 'Mirror Z', group: 'Brush', keys: ['3'] },
  { id: 'axisX', label: 'Lock drawing across X', group: 'Brush', keys: ['ctrl+1'] },
  { id: 'axisY', label: 'Lock drawing across Y', group: 'Brush', keys: ['ctrl+2'] },
  { id: 'axisZ', label: 'Lock drawing across Z', group: 'Brush', keys: ['ctrl+3'] },
  { id: 'colorPrev', label: 'Previous colour', group: 'Brush', keys: ['['] },
  { id: 'colorNext', label: 'Next colour', group: 'Brush', keys: [']'] },
  // Objects
  { id: 'objectMode', label: 'Object mode (move whole objects)', group: 'Objects', keys: ['tab'] },
  { id: 'objNew', label: 'New object', group: 'Objects', keys: ['ctrl+shift+n'] },
  { id: 'objDuplicate', label: 'Duplicate object', group: 'Objects', keys: ['ctrl+shift+d'] },
  { id: 'objInstance', label: 'Instance (linked copy)', group: 'Objects', keys: ['ctrl+alt+d'] },
  { id: 'objGroup', label: 'Group objects', group: 'Objects', keys: ['ctrl+shift+g'] },
  { id: 'generate', label: 'Generate…', group: 'Objects', keys: ['ctrl+shift+e'] },
  { id: 'shader', label: 'Shader script…', group: 'Objects', keys: ['ctrl+shift+x'] },
  { id: 'objRotCW', label: 'Turn object (up axis)', group: 'Objects', keys: ['='] },
  { id: 'objRotCCW', label: 'Turn object back (up axis)', group: 'Objects', keys: ['-'] },
  { id: 'objRotXm', label: 'Tip object (X)', group: 'Objects', keys: ['9'] },
  { id: 'objRotXp', label: 'Tip object back (X)', group: 'Objects', keys: ['0'] },
  { id: 'objRotZm', label: 'Roll object (Z)', group: 'Objects', keys: ['alt+9'] },
  { id: 'objRotZp', label: 'Roll object back (Z)', group: 'Objects', keys: ['alt+0'] },
  { id: 'objStamp', label: 'Stamp linked copies (object mode)', group: 'Objects', keys: [] },
  { id: 'objHide', label: 'Hide / show picked objects', group: 'Objects', keys: ['ctrl+h'] },
  { id: 'objCopyRef', label: 'Copy objects as linked copies', group: 'Objects', keys: ['ctrl+shift+c'] },
  { id: 'objUnlink', label: 'Unlink copy', group: 'Objects', keys: ['ctrl+t'] },
  { id: 'resize', label: 'Resize…', group: 'Edit', keys: [] },
  { id: 'fromCenter', label: 'Box from centre', group: 'Brush', keys: ['shift+b'] },
  { id: 'animMove', label: 'Move objects per frame', group: 'Animation', keys: [] },
  { id: 'mtlCopy', label: 'Copy material (render)', group: 'Render', keys: [] },
  { id: 'mtlPaste', label: 'Paste material (render)', group: 'Render', keys: [] },
  { id: 'mtlReset', label: 'Reset material (render)', group: 'Render', keys: ['ctrl+r'] },
  { id: 'snap', label: 'Save image of the view', group: 'View', keys: ['6'] },
  { id: 'edges', label: 'Voxel edges', group: 'View', keys: ['ctrl+alt+e'] },
  { id: 'wire', label: 'Wireframe', group: 'View', keys: ['ctrl+m'] },
  { id: 'boundsBox', label: 'Size box', group: 'View', keys: ['ctrl+b'] },
  { id: 'shadows', label: 'Shadows', group: 'View', keys: ['ctrl+w'] },
  { id: 'console', label: 'Command line', group: 'View', keys: ['f1'] },
  // Animation
  { id: 'framePrev', label: 'Previous frame', group: 'Animation', keys: [','] },
  { id: 'frameNext', label: 'Next frame', group: 'Animation', keys: ['.'] },
  { id: 'frameAdd', label: 'Add frame', group: 'Animation', keys: ['ctrl+shift+f'] },
  { id: 'play', label: 'Play / stop', group: 'Animation', keys: ['j'] },
  { id: 'camLoad1', label: 'Camera 1', group: 'Cameras', keys: ['alt+1'] },
  { id: 'camSave1', label: 'Save camera 1', group: 'Cameras', keys: ['ctrl+alt+1'] },
  { id: 'camLoad2', label: 'Camera 2', group: 'Cameras', keys: ['alt+2'] },
  { id: 'camSave2', label: 'Save camera 2', group: 'Cameras', keys: ['ctrl+alt+2'] },
  { id: 'camLoad3', label: 'Camera 3', group: 'Cameras', keys: ['alt+3'] },
  { id: 'camSave3', label: 'Save camera 3', group: 'Cameras', keys: ['ctrl+alt+3'] },
  { id: 'camLoad4', label: 'Camera 4', group: 'Cameras', keys: ['alt+4'] },
  { id: 'camSave4', label: 'Save camera 4', group: 'Cameras', keys: ['ctrl+alt+4'] },
  { id: 'camLoad5', label: 'Camera 5', group: 'Cameras', keys: ['alt+5'] },
  { id: 'camSave5', label: 'Save camera 5', group: 'Cameras', keys: ['ctrl+alt+5'] },
  { id: 'camLoad6', label: 'Camera 6', group: 'Cameras', keys: ['alt+6'] },
  { id: 'camSave6', label: 'Save camera 6', group: 'Cameras', keys: ['ctrl+alt+6'] },
  // Camera / view
  { id: 'frame', label: 'Focus model', group: 'View', keys: ['5', 'numdecimal'] },
  { id: 'camFace', label: 'Face the surface under the mouse', group: 'View', keys: ['ctrl+5'] },
  { id: 'zoomIn', label: 'Zoom in', group: 'View', keys: ['w'] },
  { id: 'zoomOut', label: 'Zoom out', group: 'View', keys: ['s'] },
  { id: 'panLeft', label: 'Move left', group: 'View', keys: ['a'] },
  { id: 'panRight', label: 'Move right', group: 'View', keys: ['d'] },
  { id: 'panUp', label: 'Move up', group: 'View', keys: ['q'] },
  { id: 'panDown', label: 'Move down', group: 'View', keys: ['e'] },
  { id: 'viewFront', label: 'Front view', group: 'View', keys: ['num1'] },
  { id: 'viewBack', label: 'Back view', group: 'View', keys: ['ctrl+num1'] },
  { id: 'viewRight', label: 'Right view', group: 'View', keys: ['num3'] },
  { id: 'viewLeft', label: 'Left view', group: 'View', keys: ['ctrl+num3'] },
  { id: 'viewTop', label: 'Top view', group: 'View', keys: ['num7'] },
  { id: 'viewBottom', label: 'Bottom view', group: 'View', keys: ['ctrl+num7'] },
  { id: 'viewIso', label: 'Iso view', group: 'View', keys: ['num0'] },
  { id: 'ortho', label: 'Perspective / ortho', group: 'View', keys: ['num5'] },
  { id: 'grid', label: 'Grid', group: 'View', keys: ['ctrl+g'] },
  { id: 'mode', label: 'Model ↔ Render', group: 'View', keys: ['f2'] },
  { id: 'fullscreen', label: 'Full screen', group: 'View', keys: ['f11'] },
  { id: 'uiBigger', label: 'UI bigger', group: 'View', keys: ['ctrl+=', 'ctrl++'] },
  { id: 'uiSmaller', label: 'UI smaller', group: 'View', keys: ['ctrl+-'] },
  { id: 'shortcuts', label: 'Shortcut list', group: 'View', keys: ['?'] },
];

export type KeyOverrides = Record<string, string[]>;

/** Combo string for a keyboard event, or null for a bare modifier press. */
export function comboOf(e: KeyboardEvent): string | null {
  let key: string;
  if (e.code.startsWith('Numpad') && e.code !== 'NumpadEnter') key = 'num' + e.code.slice(6).toLowerCase();
  else if (['Control', 'Shift', 'Alt', 'Meta', 'AltGraph'].includes(e.key)) return null;
  else if (e.key === ' ') key = 'space';
  else key = e.key.toLowerCase();
  const parts: string[] = [];
  if (e.ctrlKey || e.metaKey) parts.push('ctrl');
  // Shift is part of the character for symbols ("?" vs "/"), so only record it for letters, digits and named keys
  const symbol = key.length === 1 && !/[a-z0-9]/.test(key);
  if (e.shiftKey && !symbol) parts.push('shift');
  if (e.altKey) parts.push('alt');
  parts.push(key);
  return parts.join('+');
}

const IS_MAC = navigator.platform.toLowerCase().includes('mac');
const NAMES: Record<string, string> = {
  ctrl: IS_MAC ? '⌘' : 'Ctrl', shift: 'Shift', alt: IS_MAC ? '⌥' : 'Alt', delete: 'Del', backspace: 'Backspace',
  escape: 'Esc', enter: 'Enter', space: 'Space', arrowleft: '←', arrowright: '→', arrowup: '↑', arrowdown: '↓',
  pageup: 'PgUp', pagedown: 'PgDn', numdecimal: 'Num .', numadd: 'Num +', numsubtract: 'Num -', nummultiply: 'Num *', numdivide: 'Num /',
};

/** "ctrl+shift+s" → "Ctrl+Shift+S" */
export function prettyCombo(c: string): string {
  const plus = c === '+' || c.endsWith('++');
  const parts = plus ? [...c.slice(0, -2).split('+').filter(Boolean), '+'] : c.split('+');
  return parts.map((p) => {
    if (p === '+') return '+';
    if (NAMES[p]) return NAMES[p];
    if (/^num\d$/.test(p)) return 'Num ' + p.slice(3);
    if (/^f\d+$/.test(p)) return p.toUpperCase();
    return p.length === 1 ? p.toUpperCase() : p[0].toUpperCase() + p.slice(1);
  }).join('+');
}

export class Keymap {
  private byCombo = new Map<string, string>();
  constructor(public overrides: KeyOverrides = {}) { this.rebuild(); }

  keysOf(id: string): string[] {
    return this.overrides[id] ?? KEY_ACTIONS.find((a) => a.id === id)?.keys ?? [];
  }
  /** First binding, pretty-printed, for menus and tooltips. */
  label(id: string): string {
    const k = this.keysOf(id)[0];
    return k ? prettyCombo(k) : '';
  }
  actionFor(combo: string): string | undefined { return this.byCombo.get(combo); }

  /** Bind `combo` to `id` (replacing binding number `slot`, or adding it); removes it from any other action. Returns the action it was taken from. */
  bind(id: string, combo: string, slot?: number): string | undefined {
    const prev = this.byCombo.get(combo);
    if (prev && prev !== id) this.overrides[prev] = this.keysOf(prev).filter((k) => k !== combo);
    const keys = this.keysOf(id).filter((k) => k !== combo);
    if (slot !== undefined && slot < keys.length) keys.splice(slot, 1, combo); else keys.push(combo);
    this.overrides[id] = keys;
    this.rebuild();
    return prev && prev !== id ? prev : undefined;
  }
  unbind(id: string, combo: string) {
    this.overrides[id] = this.keysOf(id).filter((k) => k !== combo);
    this.rebuild();
  }
  reset(id?: string) {
    if (id) delete this.overrides[id]; else this.overrides = {};
    this.rebuild();
  }
  private rebuild() {
    // drop overrides equal to the default so new defaults still reach users
    for (const a of KEY_ACTIONS) {
      const o = this.overrides[a.id];
      if (o && o.length === a.keys.length && o.every((k, i) => k === a.keys[i])) delete this.overrides[a.id];
    }
    this.byCombo.clear();
    for (const a of KEY_ACTIONS) for (const k of this.keysOf(a.id)) if (!this.byCombo.has(k)) this.byCombo.set(k, a.id);
  }
}
