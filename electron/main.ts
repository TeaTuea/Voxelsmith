import { app, BrowserWindow, dialog, ipcMain, Menu, shell } from 'electron';
import { promises as fs } from 'node:fs';
import path from 'node:path';

let win: BrowserWindow | null = null;
let allowClose = false;
const launchFile = process.argv.slice(1).find((a) => /\.(vsmith|vox)$/i.test(a)) ?? null;

const userData = () => app.getPath('userData');
const autosavePath = () => path.join(userData(), 'autosave.vsmith');
const autosaveMetaPath = () => path.join(userData(), 'autosave.json');
const recentPath = () => path.join(userData(), 'recent.json');

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#1d1f23',
    title: 'Voxelsmith',
    icon: path.join(__dirname, '../build/icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  Menu.setApplicationMenu(null);
  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (devUrl) win.loadURL(devUrl);
  else win.loadFile(path.join(__dirname, '../dist/index.html'));

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  win.on('close', (e) => {
    if (allowClose) return;
    e.preventDefault();
    win?.webContents.send('app:close-requested');
  });
  // test hook (only when the env var is set): run a script in the page, screenshot, quit
  const shot = process.env.VSMITH_SCREENSHOT;
  if (shot) {
    win.webContents.once('did-finish-load', async () => {
      const script = process.env.VSMITH_SCRIPT;
      await new Promise((r) => setTimeout(r, 1500));
      try {
        if (script) await win!.webContents.executeJavaScript(await fs.readFile(script, 'utf8'));
      } catch (err) {
        console.error('script error', err);
      }
      await new Promise((r) => setTimeout(r, 800));
      const img = await win!.webContents.capturePage();
      await fs.writeFile(shot, img.toPNG());
      allowClose = true;
      app.quit();
    });
  }
  win.webContents.on('console-message', (_e, level, message) => {
    if (process.env.VSMITH_SCREENSHOT && level >= 2) console.log('[renderer]', message);
  });
  win.on('blur', () => win?.webContents.send('app:blur'));
  win.on('focus', () => win?.webContents.send('app:focus'));
  win.on('closed', () => (win = null));
}

// test mode runs isolated from the user's real settings/autosave
if (process.env.VSMITH_SCREENSHOT) app.setPath('userData', path.join(app.getPath('temp'), 'voxelsmith-test'));

// one instance: opening a file from the file manager focuses the existing window
if (!process.env.VSMITH_SCREENSHOT && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
    const f = argv.slice(1).find((a) => /\.(vsmith|vox)$/i.test(a));
    if (f) win.webContents.send('app:open-path', f);
  });
  app.whenReady().then(createWindow);
  app.on('window-all-closed', () => app.quit());
}

type Filter = { name: string; extensions: string[] };

async function addRecent(p: string) {
  let list: string[] = [];
  try { list = JSON.parse(await fs.readFile(recentPath(), 'utf8')); } catch { /* none yet */ }
  list = [p, ...list.filter((x) => x !== p)].slice(0, 12);
  await fs.writeFile(recentPath(), JSON.stringify(list));
}

ipcMain.handle('dialog:open', async (_e, filters: Filter[], title?: string, defaultPath?: string) => {
  const r = await dialog.showOpenDialog(win!, { title, filters, defaultPath, properties: ['openFile'] });
  if (r.canceled || !r.filePaths[0]) return null;
  const p = r.filePaths[0];
  return { path: p, name: path.basename(p), data: new Uint8Array(await fs.readFile(p)) };
});

ipcMain.handle('dialog:save', async (_e, defaultName: string, filters: Filter[], title?: string) => {
  const r = await dialog.showSaveDialog(win!, { title, defaultPath: defaultName, filters });
  if (r.canceled || !r.filePath) return null;
  let p = r.filePath;
  // Linux dialogs don't always append the extension
  const ext = filters[0]?.extensions[0];
  if (ext && ext !== '*' && !path.extname(p)) p += '.' + ext;
  return p;
});

ipcMain.handle('dialog:message', async (_e, opts: Electron.MessageBoxOptions) => {
  const r = await dialog.showMessageBox(win!, opts);
  return r.response;
});

ipcMain.handle('fs:read', async (_e, p: string) => {
  return { path: p, name: path.basename(p), data: new Uint8Array(await fs.readFile(p)) };
});

ipcMain.handle('fs:write', async (_e, p: string, data: Uint8Array, recent?: boolean) => {
  // write to a temp file then rename, so a crash mid-save never corrupts the file
  const tmp = p + '.tmp-' + process.pid;
  await fs.writeFile(tmp, data);
  await fs.rename(tmp, p);
  if (recent) await addRecent(p);
  return true;
});

/** Write several files next to `p` (e.g. .obj + .mtl + texture). */
ipcMain.handle('fs:writeSiblings', async (_e, p: string, files: { name: string; data: Uint8Array }[]) => {
  const dir = path.dirname(p);
  for (const f of files) await fs.writeFile(path.join(dir, path.basename(f.name)), f.data);
  return true;
});

ipcMain.handle('path:info', (_e, p: string) => ({
  dir: path.dirname(p),
  base: path.basename(p),
  stem: path.basename(p, path.extname(p)),
  ext: path.extname(p).toLowerCase(),
}));

ipcMain.handle('autosave:write', async (_e, data: Uint8Array, meta: unknown) => {
  await fs.mkdir(userData(), { recursive: true });
  await fs.writeFile(autosavePath() + '.tmp', data);
  await fs.rename(autosavePath() + '.tmp', autosavePath());
  await fs.writeFile(autosaveMetaPath(), JSON.stringify({ ...(meta as object), time: Date.now() }));
});

ipcMain.handle('autosave:read', async () => {
  try {
    const data = new Uint8Array(await fs.readFile(autosavePath()));
    let meta = {};
    try { meta = JSON.parse(await fs.readFile(autosaveMetaPath(), 'utf8')); } catch { /* ignore */ }
    return { data, meta };
  } catch {
    return null;
  }
});

ipcMain.handle('autosave:clear', async () => {
  await fs.rm(autosavePath(), { force: true });
  await fs.rm(autosaveMetaPath(), { force: true });
});

ipcMain.handle('recent:get', async () => {
  try {
    const list: string[] = JSON.parse(await fs.readFile(recentPath(), 'utf8'));
    const out: string[] = [];
    for (const p of list) {
      try { await fs.access(p); out.push(p); } catch { /* gone */ }
    }
    return out;
  } catch {
    return [];
  }
});

ipcMain.handle('projects:default-dir', async () => {
  const d = path.join(app.getPath('documents'), 'Voxelsmith');
  await fs.mkdir(d, { recursive: true });
  return d;
});

ipcMain.handle('dialog:open-dir', async (_e, title?: string, defaultPath?: string) => {
  const r = await dialog.showOpenDialog(win!, { title, defaultPath, properties: ['openDirectory', 'createDirectory'] });
  return r.canceled ? null : r.filePaths[0] ?? null;
});

/** List models in a folder, newest first, with the thumbnail stored in .vsmith headers. */
// files in a folder with one of the given extensions
ipcMain.handle('fs:list', async (_e, dir: string, exts: string[]) => {
  try {
    const names = await fs.readdir(dir);
    return names.filter((n) => exts.some((x) => n.toLowerCase().endsWith('.' + x))).sort().map((n) => path.join(dir, n));
  } catch { return []; }
});

// a sub-folder (shader, ibl, palette) of a local MagicaVoxel install, if there is one
ipcMain.handle('magica:dir', async (_e, sub: string) => {
  const home = app.getPath('home');
  const roots = [path.join(home, 'Apps'), home, path.join(home, 'Desktop'), path.join(home, 'Downloads'), path.join(home, 'Documents'), 'C:\\', 'C:\\Program Files', 'D:\\'];
  for (const r of roots) {
    let names: string[] = [];
    try { names = await fs.readdir(r); } catch { continue; }
    for (const n of names.filter((x) => /magica/i.test(x))) {
      const base = path.join(r, n);
      for (const cand of [base, ...(await fs.readdir(base).catch(() => [] as string[])).map((x) => path.join(base, x))]) {
        try { if ((await fs.stat(path.join(cand, sub))).isDirectory() && (await fs.stat(path.join(cand, 'config'))).isDirectory()) return path.join(cand, sub); } catch { /* next */ }
      }
    }
  }
  return null;
});

ipcMain.handle('projects:list', async (_e, dir: string) => {
  let names: string[] = [];
  try { names = await fs.readdir(dir); } catch { return null; }
  const out: { path: string; name: string; mtime: number; thumb: string | null }[] = [];
  const dirs: { path: string; name: string }[] = [];
  for (const name of names) {
    if (name.startsWith('.')) continue;
    const p = path.join(dir, name);
    if (!/\.(vsmith|vox)$/i.test(name)) {
      try { if ((await fs.stat(p)).isDirectory()) dirs.push({ path: p, name }); } catch { /* skip */ }
      continue;
    }
    try {
      const st = await fs.stat(p);
      if (!st.isFile()) continue;
      let thumb: string | null = null;
      if (/\.vsmith$/i.test(name)) {
        const fh = await fs.open(p, 'r');
        try {
          const head = Buffer.alloc(12);
          await fh.read(head, 0, 12, 0);
          const len = head.readUInt32LE(8);
          if (head.toString('latin1', 0, 8) === 'VSMITH01' && len < 4_000_000) {
            const jb = Buffer.alloc(len);
            await fh.read(jb, 0, len, 12);
            thumb = JSON.parse(jb.toString('utf8'))?.extra?.thumb ?? null;
          }
        } finally { await fh.close(); }
      }
      out.push({ path: p, name, mtime: st.mtimeMs, thumb });
    } catch { /* unreadable file */ }
  }
  out.sort((a, b) => b.mtime - a.mtime);
  dirs.sort((a, b) => a.name.localeCompare(b.name));
  return { dirs, files: out };
});

ipcMain.handle('palettes:dir', async () => {
  const d = path.join(userData(), 'palettes');
  await fs.mkdir(d, { recursive: true });
  return d;
});
ipcMain.handle('palettes:list', async (_e, dir: string) => {
  try { return (await fs.readdir(dir)).filter((n) => /\.(png|gpl|hex|ase|json|txt|vox)$/i.test(n)).sort(); } catch { return []; }
});

/** Teardown ships its palette with the game; find it in the user's Steam libraries. */
ipcMain.handle('palettes:teardown', async () => {
  const home = app.getPath('home');
  const roots = process.platform === 'win32'
    ? ['C:\\Program Files (x86)\\Steam', 'C:\\Program Files\\Steam']
    : [path.join(home, '.local/share/Steam'), path.join(home, '.steam/steam'), path.join(home, '.var/app/com.valvesoftware.Steam/.local/share/Steam')];
  const libs = new Set<string>(roots);
  for (const r of roots) {
    try {
      const vdf = await fs.readFile(path.join(r, 'steamapps', 'libraryfolders.vdf'), 'utf8');
      for (const m of vdf.matchAll(/"path"\s+"([^"]+)"/g)) libs.add(m[1].replace(/\\\\/g, '\\'));
    } catch { /* no steam here */ }
  }
  for (const lib of libs) {
    const game = path.join(lib, 'steamapps', 'common', 'Teardown');
    for (const rel of [['mods', 'editorshowcase', 'main', 'teardown_palette.vox'], ['data', 'built-in', 'palette.vox']]) {
      const p = path.join(game, ...rel);
      try { await fs.access(p); return p; } catch { /* next */ }
    }
  }
  return null;
});

// project-panel file operations
ipcMain.handle('fs:mkdir', async (_e, p: string) => { await fs.mkdir(p, { recursive: false }); });
ipcMain.handle('fs:rename', async (_e, from: string, to: string) => {
  try { await fs.access(to); throw new Error('A file with that name already exists'); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  await fs.rename(from, to);
});
ipcMain.handle('fs:copy', async (_e, from: string, to: string) => { await fs.copyFile(from, to, 1 /* COPYFILE_EXCL */); });
ipcMain.handle('fs:exists', async (_e, p: string) => fs.access(p).then(() => true, () => false));
ipcMain.handle('fs:trash', async (_e, p: string) => { await shell.trashItem(p); });
ipcMain.handle('shell:show', (_e, p: string) => { shell.showItemInFolder(p); });
ipcMain.handle('shell:open-dir', (_e, p: string) => shell.openPath(p));

ipcMain.handle('recent:add', (_e, p: string) => addRecent(p));
ipcMain.handle('app:launch-file', () => launchFile);
ipcMain.handle('app:version', () => app.getVersion());
ipcMain.on('win:title', (_e, t: string) => win?.setTitle(t));
ipcMain.on('app:close-confirmed', () => {
  allowClose = true;
  win?.close();
});
ipcMain.on('app:toggle-devtools', () => { if (!app.isPackaged) win?.webContents.toggleDevTools(); });
ipcMain.on('app:toggle-fullscreen', () => win?.setFullScreen(!win.isFullScreen()));
