import { contextBridge, ipcRenderer, webFrame } from 'electron';

type Filter = { name: string; extensions: string[] };
export interface OpenedFile { path: string; name: string; data: Uint8Array }

const api = {
  openFile: (filters: Filter[], title?: string, defaultPath?: string): Promise<OpenedFile | null> => ipcRenderer.invoke('dialog:open', filters, title, defaultPath),
  listFiles: (dir: string, exts: string[]): Promise<string[]> => ipcRenderer.invoke('fs:list', dir, exts),
  magicaDir: (sub: string): Promise<string | null> => ipcRenderer.invoke('magica:dir', sub),
  saveDialog: (defaultName: string, filters: Filter[], title?: string): Promise<string | null> =>
    ipcRenderer.invoke('dialog:save', defaultName, filters, title),
  message: (opts: { type?: string; title?: string; message: string; detail?: string; buttons: string[]; defaultId?: number; cancelId?: number }): Promise<number> =>
    ipcRenderer.invoke('dialog:message', opts),
  readFile: (p: string): Promise<OpenedFile> => ipcRenderer.invoke('fs:read', p),
  writeFile: (p: string, data: Uint8Array, recent = false): Promise<boolean> => ipcRenderer.invoke('fs:write', p, data, recent),
  writeSiblings: (p: string, files: { name: string; data: Uint8Array }[]): Promise<boolean> => ipcRenderer.invoke('fs:writeSiblings', p, files),
  pathInfo: (p: string): Promise<{ dir: string; base: string; stem: string; ext: string }> => ipcRenderer.invoke('path:info', p),
  autosaveWrite: (data: Uint8Array, meta: unknown) => ipcRenderer.invoke('autosave:write', data, meta),
  autosaveRead: (): Promise<{ data: Uint8Array; meta: { path?: string | null; time?: number } } | null> => ipcRenderer.invoke('autosave:read'),
  autosaveClear: () => ipcRenderer.invoke('autosave:clear'),
  recent: (): Promise<string[]> => ipcRenderer.invoke('recent:get'),
  addRecent: (p: string) => ipcRenderer.invoke('recent:add', p),
  projectsDefaultDir: (): Promise<string> => ipcRenderer.invoke('projects:default-dir'),
  projectsList: (dir: string): Promise<{ dirs: { path: string; name: string }[]; files: { path: string; name: string; mtime: number; thumb: string | null }[] } | null> => ipcRenderer.invoke('projects:list', dir),
  teardownPalette: (): Promise<string | null> => ipcRenderer.invoke('palettes:teardown'),
  palettesDir: (): Promise<string> => ipcRenderer.invoke('palettes:dir'),
  listPalettes: (dir: string): Promise<string[]> => ipcRenderer.invoke('palettes:list', dir),
  mkdir: (p: string): Promise<void> => ipcRenderer.invoke('fs:mkdir', p),
  rename: (from: string, to: string): Promise<void> => ipcRenderer.invoke('fs:rename', from, to),
  copyFile: (from: string, to: string): Promise<void> => ipcRenderer.invoke('fs:copy', from, to),
  exists: (p: string): Promise<boolean> => ipcRenderer.invoke('fs:exists', p),
  trash: (p: string): Promise<void> => ipcRenderer.invoke('fs:trash', p),
  showInFolder: (p: string): Promise<void> => ipcRenderer.invoke('shell:show', p),
  openFolder: (p: string): Promise<string> => ipcRenderer.invoke('shell:open-dir', p),
  openDir: (title?: string, defaultPath?: string): Promise<string | null> => ipcRenderer.invoke('dialog:open-dir', title, defaultPath),
  onFocus: (fn: () => void) => ipcRenderer.on('app:focus', fn),
  setZoom: (f: number) => webFrame.setZoomFactor(f),
  launchFile: (): Promise<string | null> => ipcRenderer.invoke('app:launch-file'),
  version: (): Promise<string> => ipcRenderer.invoke('app:version'),
  setTitle: (t: string) => ipcRenderer.send('win:title', t),
  confirmClose: () => ipcRenderer.send('app:close-confirmed'),
  toggleDevTools: () => ipcRenderer.send('app:toggle-devtools'),
  toggleFullscreen: () => ipcRenderer.send('app:toggle-fullscreen'),
  onCloseRequested: (fn: () => void) => ipcRenderer.on('app:close-requested', fn),
  onBlur: (fn: () => void) => ipcRenderer.on('app:blur', fn),
  onOpenPath: (fn: (p: string) => void) => ipcRenderer.on('app:open-path', (_e, p) => fn(p)),
};

export type Api = typeof api;
contextBridge.exposeInMainWorld('api', api);
