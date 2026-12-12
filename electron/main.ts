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
  win.on('closed', () => (win = null));
}

// one instance: opening a file from the file manager focuses the existing window
if (!app.requestSingleInstanceLock()) {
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

ipcMain.handle('dialog:open', async (_e, filters: Filter[], title?: string) => {
  const r = await dialog.showOpenDialog(win!, { title, filters, properties: ['openFile'] });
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

ipcMain.handle('recent:add', (_e, p: string) => addRecent(p));
ipcMain.handle('app:launch-file', () => launchFile);
ipcMain.handle('app:version', () => app.getVersion());
ipcMain.on('win:title', (_e, t: string) => win?.setTitle(t));
ipcMain.on('app:close-confirmed', () => {
  allowClose = true;
  win?.close();
});
ipcMain.on('app:toggle-devtools', () => win?.webContents.toggleDevTools());
ipcMain.on('app:toggle-fullscreen', () => win?.setFullScreen(!win.isFullScreen()));
