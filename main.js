// Folio Reader — Electron main process
const { app, BrowserWindow, Menu, dialog, ipcMain, protocol, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs/promises');

const DIST = path.join(__dirname, 'dist');
const isMac = process.platform === 'darwin';
const MAX_RECENT = 15;
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.bcmap': 'application/octet-stream',
  '.pfb': 'application/octet-stream',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.icc': 'application/octet-stream',
};

// Serve the UI from app://reader/ so ES modules, the PDF.js worker, cMaps and fonts
// all load from one secure origin instead of file://.
// Lets us capture the renderer's JavaScript call stack when it freezes (logged to folio.log).
app.commandLine.appendSwitch('enable-features', 'DocumentPolicyIncludeJSCallStacksInCrashReports');

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
]);

let mainWindow = null;
let unresponsive = false;

// Reload works even when the page is frozen: a hung renderer is restarted first.
function reloadWindow() {
  if (!mainWindow) return;
  log('reload window', unresponsive ? '(renderer frozen — restarting it)' : '');
  rendererReady = false;
  if (unresponsive) mainWindow.webContents.forcefullyCrashRenderer();
  mainWindow.webContents.reload();
  unresponsive = false;
}

// ---------- log file (Help > Open Log File) ----------
const logPath = () => path.join(app.getPath('userData'), 'folio.log');
const fsSync = require('node:fs');
function log(...parts) {
  const line = `${new Date().toISOString()} ${parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ')}\n`;
  try {
    const file = logPath();
    try { if (fsSync.statSync(file).size > 1_000_000) fsSync.renameSync(file, `${file}.old`); } catch {}
    fsSync.appendFileSync(file, line);
  } catch {}
}
const pendingFiles = []; // files requested before the renderer was ready
let rendererReady = false;

// ---------- recent files ----------
const recentPath = () => path.join(app.getPath('userData'), 'recent.json');
async function readRecent() {
  try { return JSON.parse(await fs.readFile(recentPath(), 'utf8')); } catch { return []; }
}
async function writeRecent(list) {
  await fs.mkdir(path.dirname(recentPath()), { recursive: true });
  await fs.writeFile(recentPath(), JSON.stringify(list.slice(0, MAX_RECENT), null, 2));
}
async function addRecent(filePath) {
  let stat = null;
  try { stat = await fs.stat(filePath); } catch { return; }
  const list = (await readRecent()).filter((r) => r.path !== filePath);
  list.unshift({ path: filePath, name: path.basename(filePath), size: stat.size, opened: Date.now() });
  await writeRecent(list);
  app.addRecentDocument(filePath);
  buildMenu();
}

// ---------- file helpers ----------
async function loadFile(filePath) {
  log('read file', filePath);
  const data = await fs.readFile(filePath);
  log('read ok', data.length, 'bytes');
  await addRecent(filePath);
  return { path: filePath, name: path.basename(filePath), data: new Uint8Array(data) };
}

function sendOpen(filePaths) {
  const list = filePaths.filter((p) => /\.pdf$/i.test(p));
  if (!list.length) return;
  if (!mainWindow || !rendererReady) { pendingFiles.push(...list); return; }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
  for (const p of list) mainWindow.webContents.send('open-path', p);
}

function pdfArgs(argv) {
  return argv.slice(app.isPackaged ? 1 : 2).filter((a) => !a.startsWith('-') && /\.pdf$/i.test(a))
    .map((a) => path.resolve(a));
}

// ---------- window ----------
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 900,
    minWidth: 760,
    minHeight: 500,
    title: 'Folio Reader',
    backgroundColor: '#2b2b2b',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  mainWindow.once('ready-to-show', () => { mainWindow.show(); log('window shown'); });
  const wc = mainWindow.webContents;
  wc.on('console-message', (e) => {
    const { level, message, lineNumber, sourceId } = e;
    if (level === 'warning' || level === 'error' || String(message).startsWith('[Folio]')) log(`[renderer:${level}]`, message, sourceId ? `(${path.basename(String(sourceId))}:${lineNumber})` : '');
  });
  wc.on('did-fail-load', (_e, code, desc, url) => log('did-fail-load', code, desc, url));
  wc.on('render-process-gone', (_e, details) => log('render-process-gone', details));
  wc.on('preload-error', (_e, p, err) => log('preload-error', p, String(err)));
  mainWindow.on('unresponsive', async () => {
    unresponsive = true;
    log('window unresponsive');
    try {
      const stack = await Promise.race([
        mainWindow.webContents.mainFrame.collectJavaScriptCallStack(),
        new Promise((r) => setTimeout(() => r('(timed out collecting stack)'), 3000)),
      ]);
      log('renderer JavaScript stack at freeze:\n' + (stack || '(empty)'));
    } catch (err) {
      log('could not collect renderer stack:', String(err));
    }
    const r = await dialog.showMessageBox(mainWindow, {
      type: 'warning', buttons: ['Reload Window', 'Close Folio Reader', 'Keep Waiting'], defaultId: 0, cancelId: 2, noLink: true,
      message: 'Folio Reader is not responding.',
      detail: `Details are saved in the log file:\n${logPath()}`,
    });
    if (!mainWindow) return;
    if (r.response === 0) reloadWindow();
    if (r.response === 1) { log('user chose close'); allowClose = true; mainWindow.destroy(); }
  });
  mainWindow.on('responsive', () => { unresponsive = false; log('window responsive again'); });
  mainWindow.loadURL('app://reader/index.html');

  // Links inside PDFs open in the system browser, never inside the app.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^(https?|mailto):/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('app://')) {
      e.preventDefault();
      if (/^(https?|mailto):/i.test(url)) shell.openExternal(url);
    }
  });

  // Ask the renderer before closing so unsaved annotations aren't lost — but never depend
  // on it: if it doesn't acknowledge within 1.5 s (frozen), close anyway.
  let allowClose = false;
  let closeTimer = null;
  ipcMain.removeAllListeners('quit-ack');
  ipcMain.on('quit-ack', () => { clearTimeout(closeTimer); closeTimer = null; });
  mainWindow.on('close', (e) => {
    if (allowClose || !rendererReady || mainWindow.webContents.isCrashed()) return;
    e.preventDefault();
    if (closeTimer) return; // already waiting
    mainWindow.webContents.send('menu', 'app-quit-request');
    closeTimer = setTimeout(() => {
      closeTimer = null;
      log('renderer did not answer the close request — forcing close');
      allowClose = true;
      mainWindow?.destroy();
    }, 1500);
  });
  ipcMain.removeHandler('confirm-close');
  ipcMain.handle('confirm-close', () => { allowClose = true; mainWindow.close(); });
  mainWindow.on('closed', () => { mainWindow = null; rendererReady = false; });
}

// ---------- menu ----------
// Accelerators are shown in the menu but handled by the renderer's keyboard handler,
// so the same shortcuts also work when the UI runs in a plain browser.
function item(label, command, accelerator, extra = {}) {
  return {
    label,
    accelerator,
    registerAccelerator: false,
    click: () => mainWindow && mainWindow.webContents.send('menu', command),
    ...extra,
  };
}

async function buildMenu() {
  const recent = await readRecent();
  const recentItems = recent.length
    ? [
        ...recent.map((r) => ({ label: r.name, sublabel: r.path, click: () => sendOpen([r.path]) })),
        { type: 'separator' },
        { label: 'Clear Recent Files', click: async () => { await writeRecent([]); app.clearRecentDocuments(); buildMenu(); mainWindow?.webContents.send('menu', 'recent-changed'); } },
      ]
    : [{ label: 'No recent files', enabled: false }];

  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    {
      label: 'File',
      submenu: [
        item('Open…', 'open', 'CmdOrCtrl+O'),
        { label: 'Open Recent', submenu: recentItems },
        { type: 'separator' },
        item('Save', 'save', 'CmdOrCtrl+S'),
        item('Save As…', 'save-as', 'CmdOrCtrl+Shift+S'),
        { type: 'separator' },
        item('Print…', 'print', 'CmdOrCtrl+P'),
        { type: 'separator' },
        item('Document Properties…', 'properties', 'CmdOrCtrl+D'),
        item('Show in Folder', 'reveal'),
        { type: 'separator' },
        item('Close Tab', 'close-tab', 'CmdOrCtrl+W'),
        ...(isMac ? [] : [{ type: 'separator' }, { role: 'quit', label: 'Exit' }]),
      ],
    },
    {
      label: 'Edit',
      submenu: [
        item('Undo', 'undo', 'CmdOrCtrl+Z'),
        item('Redo', 'redo', 'CmdOrCtrl+Shift+Z'),
        { type: 'separator' },
        { role: 'copy' },
        { role: 'selectAll' },
        { type: 'separator' },
        item('Find…', 'find', 'CmdOrCtrl+F'),
        item('Find Next', 'find-next', 'F3'),
        item('Find Previous', 'find-prev', 'Shift+F3'),
        { type: 'separator' },
        item('Preferences…', 'preferences', 'CmdOrCtrl+K'),
      ],
    },
    {
      label: 'View',
      submenu: [
        {
          label: 'Rotate View',
          submenu: [
            item('Clockwise', 'rotate-cw', 'CmdOrCtrl+Shift+Plus'),
            item('Counterclockwise', 'rotate-ccw', 'CmdOrCtrl+Shift+-'),
          ],
        },
        {
          label: 'Page Navigation',
          submenu: [
            item('First Page', 'first-page', 'Home'),
            item('Previous Page', 'prev-page', 'Left'),
            item('Next Page', 'next-page', 'Right'),
            item('Last Page', 'last-page', 'End'),
            { type: 'separator' },
            item('Go to Page…', 'goto-page', 'CmdOrCtrl+Shift+N'),
          ],
        },
        {
          label: 'Page Display',
          submenu: [
            item('Single Page View', 'layout-single'),
            item('Enable Scrolling', 'layout-scroll'),
            item('Two Page View', 'layout-two'),
            item('Two Page Scrolling', 'layout-two-scroll'),
            { type: 'separator' },
            item('Show Cover Page in Two Page View', 'toggle-cover'),
          ],
        },
        {
          label: 'Zoom',
          submenu: [
            item('Zoom In', 'zoom-in', 'CmdOrCtrl+='),
            item('Zoom Out', 'zoom-out', 'CmdOrCtrl+-'),
            { type: 'separator' },
            item('Zoom to Page Level', 'zoom-fit', 'CmdOrCtrl+0'),
            item('Actual Size', 'zoom-actual', 'CmdOrCtrl+1'),
            item('Fit Width', 'zoom-width', 'CmdOrCtrl+2'),
            item('Automatic', 'zoom-auto'),
          ],
        },
        { type: 'separator' },
        item('Show/Hide Navigation Pane', 'toggle-sidebar', 'F4'),
        item('Read Mode', 'read-mode', 'CmdOrCtrl+H'),
        item('Full Screen Mode', 'full-screen', 'CmdOrCtrl+L'),
        { type: 'separator' },
        item('Dark Theme', 'toggle-theme'),
        { type: 'separator' },
        { role: 'toggleDevTools' },
      ],
    },
    {
      label: 'Comment',
      submenu: [
        item('Select Text', 'tool-select', 'V'),
        item('Hand Tool', 'tool-hand', 'H'),
        { type: 'separator' },
        item('Highlight Text', 'tool-highlight', 'U'),
        item('Add Text', 'tool-text', 'T'),
        item('Draw', 'tool-draw', 'D'),
      ],
    },
    {
      label: 'Window',
      submenu: [
        item('Next Tab', 'next-tab', 'Ctrl+Tab'),
        item('Previous Tab', 'prev-tab', 'Ctrl+Shift+Tab'),
        item('Move Tab Left', 'move-tab-left', 'CmdOrCtrl+Shift+PageUp'),
        item('Move Tab Right', 'move-tab-right', 'CmdOrCtrl+Shift+PageDown'),
        item('Show Home Tab', 'show-home'),
        { type: 'separator' },
        { label: 'Reload Window', accelerator: 'CmdOrCtrl+R', click: reloadWindow },
        { type: 'separator' },
        { role: 'minimize' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      role: 'help',
      submenu: [
        item('Keyboard Shortcuts', 'shortcuts', 'F1'),
        { label: 'Open Log File', click: () => shell.openPath(logPath()) },
        { label: 'Open Log Folder', click: () => shell.showItemInFolder(logPath()) },
        { type: 'separator' },
        item('About Folio Reader', 'about'),
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---------- IPC ----------
function registerIpc() {
  ipcMain.handle('renderer-ready', () => {
    rendererReady = true;
    const files = pendingFiles.splice(0);
    log('renderer ready; startup files:', files);
    return files;
  });
  ipcMain.handle('log', (_e, ...parts) => log('[renderer]', ...parts));
  ipcMain.handle('open-log', () => shell.openPath(logPath()));

  ipcMain.handle('open-dialog', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Open',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'PDF Files', extensions: ['pdf'] }, { name: 'All Files', extensions: ['*'] }],
    });
    if (res.canceled) return [];
    const out = [];
    for (const p of res.filePaths) {
      try { out.push(await loadFile(p)); } catch (err) { out.push({ path: p, name: path.basename(p), error: err.message }); }
    }
    return out;
  });

  ipcMain.handle('read-file', async (_e, filePath) => {
    try { return await loadFile(filePath); } catch (err) { return { path: filePath, name: path.basename(filePath), error: err.message }; }
  });

  ipcMain.handle('save-file', async (_e, filePath, data) => {
    await fs.writeFile(filePath, Buffer.from(data));
    await addRecent(filePath);
    return { path: filePath, name: path.basename(filePath) };
  });

  ipcMain.handle('save-as', async (_e, suggestedPath, data) => {
    const res = await dialog.showSaveDialog(mainWindow, {
      title: 'Save As',
      defaultPath: suggestedPath,
      filters: [{ name: 'PDF Files', extensions: ['pdf'] }],
    });
    if (res.canceled || !res.filePath) return null;
    const target = /\.pdf$/i.test(res.filePath) ? res.filePath : `${res.filePath}.pdf`;
    await fs.writeFile(target, Buffer.from(data));
    await addRecent(target);
    return { path: target, name: path.basename(target) };
  });

  ipcMain.handle('get-recent', async () => {
    const list = await readRecent();
    // Drop files that no longer exist.
    const alive = [];
    for (const r of list) { try { await fs.access(r.path); alive.push(r); } catch {} }
    if (alive.length !== list.length) await writeRecent(alive);
    return alive;
  });

  ipcMain.handle('remove-recent', async (_e, filePath) => {
    await writeRecent((await readRecent()).filter((r) => r.path !== filePath));
    buildMenu();
  });

  ipcMain.handle('reveal', (_e, filePath) => shell.showItemInFolder(filePath));
  ipcMain.handle('open-external', (_e, url) => { if (/^(https?|mailto):/i.test(url)) shell.openExternal(url); });
  ipcMain.handle('set-title', (_e, title) => mainWindow?.setTitle(title));
  ipcMain.handle('confirm', async (_e, opts) => {
    const res = await dialog.showMessageBox(mainWindow, { type: 'question', noLink: true, ...opts });
    return res.response;
  });
  ipcMain.handle('set-fullscreen', (_e, on) => mainWindow?.setFullScreen(!!on));
  ipcMain.handle('print', () => new Promise((resolve) => {
    mainWindow.webContents.print({ silent: false, printBackground: false }, (ok, reason) => resolve({ ok, reason }));
  }));
}

// ---------- lifecycle ----------
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    log('second-instance argv:', argv);
    sendOpen(pdfArgs(argv));
    if (mainWindow) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.focus(); }
  });

  // macOS: files dropped on the dock icon / opened from Finder.
  app.on('open-file', (e, filePath) => { e.preventDefault(); log('open-file', filePath); sendOpen([filePath]); });

  app.whenReady().then(() => {
    // Read files ourselves and set the MIME type explicitly: on Windows, Chromium would
    // otherwise ask the registry, which can report .js/.mjs as text/plain and stop the
    // PDF.js module worker from loading.
    protocol.handle('app', async (request) => {
      const { pathname } = new URL(request.url);
      const target = path.normalize(path.join(DIST, decodeURIComponent(pathname)));
      if (target !== DIST && !target.startsWith(DIST + path.sep)) return new Response('Forbidden', { status: 403 });
      try {
        const body = await fs.readFile(target);
        const type = MIME[path.extname(target).toLowerCase()] || 'application/octet-stream';
        const headers = { 'content-type': type, 'cache-control': 'no-cache' };
        if (type.startsWith('text/html')) headers['document-policy'] = 'include-js-call-stacks-in-crash-reports';
        return new Response(body, { status: 200, headers });
      } catch {
        return new Response('Not found', { status: 404 });
      }
    });
    registerIpc();
    buildMenu();
    log(`--- Folio Reader ${app.getVersion()} starting (Electron ${process.versions.electron}, ${process.platform} ${process.getSystemVersion()}) argv:`, process.argv);
    pendingFiles.push(...pdfArgs(process.argv));
    createWindow();
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
  });

  app.on('window-all-closed', () => { if (!isMac) app.quit(); });
}
