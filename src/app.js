// Folio Reader — renderer
import pdfjsLib from './pdfjs-global.js';
import {
  EventBus, PDFLinkService, PDFFindController, PDFViewer, ScrollMode, SpreadMode, FindState, LinkTarget,
} from 'pdfjs-dist/web/pdf_viewer.mjs';
import { icons } from './icons.js';

const { AnnotationEditorType, AnnotationEditorParamsType, AnnotationMode, PasswordResponses, PDFDateString } = pdfjsLib;

const APP_VERSION = '1.0.10';
const api = window.folio || null; // Electron bridge; null when running in a plain browser
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const abs = (rel) => new URL(rel, document.baseURI).href;

const HIGHLIGHT_COLORS = { yellow: '#FFFF98', green: '#53FFBC', blue: '#80EBFF', pink: '#FFCBE6', red: '#FF4F5F' };
const PEN_COLORS = ['#000000', '#e0322b', '#1473e6', '#2d9d78', '#e68619', '#9256d9', '#ffffff', '#6e6e6e', '#d83790', '#00a6c7'];
const TOOL_MODE = {
  select: AnnotationEditorType.NONE,
  hand: AnnotationEditorType.NONE,
  highlight: AnnotationEditorType.HIGHLIGHT,
  text: AnnotationEditorType.FREETEXT,
  draw: AnnotationEditorType.INK,
};
const TOOL_COLOR_PARAM = {
  highlight: AnnotationEditorParamsType.HIGHLIGHT_COLOR,
  text: AnnotationEditorParamsType.FREETEXT_COLOR,
  draw: AnnotationEditorParamsType.INK_COLOR,
};

// ---------- settings ----------
const settings = Object.assign(
  {
    theme: 'light',
    sidebarOpen: true,
    sidebarWidth: 220,
    panel: 'thumbs',
    colors: { highlight: HIGHLIGHT_COLORS.yellow, text: '#000000', draw: '#e0322b' },
    webRecent: [],
    showHome: true,
    restoreSession: false,
    session: null, // { tabs: [{ path, page }], active: path }
  },
  safeParse(localStorage.getItem('folio-settings')),
);
function safeParse(str) { try { return JSON.parse(str) || {}; } catch { return {}; } }
function saveSettings() { try { localStorage.setItem('folio-settings', JSON.stringify(settings)); } catch {} }

// ---------- state ----------
const tabs = [];
let active = null; // active document tab, or null for Home
let tabSeq = 0;
let fitToggle = false;

// ---------- DOM refs ----------
const appEl = $('#app');
const tabsEl = $('#tabs');
const docArea = $('#docArea');
const panelBody = $('#panelBody');
const pageInput = $('#pageInput');
const pageCount = $('#pageCount');
const zoomSelect = $('#zoomSelect');
const customZoom = $('#customZoom');
const findbar = $('#findbar');
const findInput = $('#findInput');
const findCount = $('#findCount');

// =====================================================================
// Startup
// =====================================================================
function init() {
  for (const el of $$('[data-icon]')) el.innerHTML = icons[el.dataset.icon] || '';
  if (!api) for (const el of $$('.electron-only')) el.hidden = true;
  applyTheme();
  applySidebar();
  buildShortcutsList();
  $('#aboutVersion').textContent = `${APP_VERSION} · PDF.js ${pdfjsLib.version}`;

  // Toolbar / menu buttons
  document.addEventListener('click', (e) => {
    const cmdEl = e.target.closest('[data-cmd]');
    const menuBtn = e.target.closest('[data-menu]');
    if (menuBtn) { toggleMenu(menuBtn.dataset.menu); return; }
    if (!e.target.closest('.menu')) closeMenus();
    if (cmdEl && !cmdEl.disabled) { closeMenus(); run(cmdEl.dataset.cmd); }
  });
  $('.home-tab').addEventListener('click', (e) => {
    if (e.target.closest('.tab-close')) closeHome();
    else activate(null);
  });
  $('#newTabBtn').addEventListener('click', () => run('open'));
  new ResizeObserver(() => layoutTabs()).observe($('#tabStrip'));
  window.addEventListener('resize', () => closeMenus());
  $('#themeBtn').addEventListener('click', () => run('toggle-theme'));
  $('#dropZone').addEventListener('click', () => run('open'));
  for (const btn of $$('.rail-btn')) btn.addEventListener('click', () => showPanel(btn.dataset.panel, true));
  for (const d of $$('dialog [data-close]')) d.addEventListener('click', () => d.closest('dialog').close());

  pageInput.addEventListener('focus', () => pageInput.select());
  pageInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { goToPage(pageInput.value); active?.container.focus(); }
    if (e.key === 'Escape') { syncPageUI(); active?.container.focus(); }
  });
  pageInput.addEventListener('blur', syncPageUI);
  zoomSelect.addEventListener('change', () => {
    if (!active?.pdf || zoomSelect.value === 'custom') return;
    active.viewer.currentScaleValue = zoomSelect.value;
    active.container.focus();
  });

  initFind();
  initKeyboard();
  initDragDrop();
  initSidebarResize();
  initContextMenu();
  initFloatbar();
  // Enter in a dialog's text box means OK (the first submit button in these forms is Cancel).
  for (const [inp, dlg] of [['#passwordInput', '#passwordDialog'], ['#gotoInput', '#gotoDialog']]) {
    $(inp).addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $(dlg).close('ok'); } });
  }

  $('#fileInput').addEventListener('change', async (e) => {
    for (const f of e.target.files) openFromBlob(f);
    e.target.value = '';
  });

  window.addEventListener('beforeunload', (e) => {
    if (!api && tabs.some((t) => t.dirty)) { e.preventDefault(); e.returnValue = ''; }
  });

  if (api) {
    // These callbacks are called through Electron's context bridge, which copies their
    // return value back across. They must return nothing — returning openPath()'s promise
    // made Electron try to copy the whole tab (viewer, DOM, PDF document) and freeze.
    api.onMenu((cmd) => { run(cmd); });
    api.onOpenPath((p) => { openPath(p); });
    // Ask for files passed on the command line (e.g. double-clicked in Explorer) only once the
    // window is visible and the page has settled, so they open exactly like files opened later.
    whenSettled().then(() => api.ready()).then(async (paths) => {
      await restoreSession();
      for (const p of paths) await openPath(p);
      sessionReady = true;
      saveSession();
    });
  }
  renderRecent();
  activate(null);
  syncHomeTab();
  initPreferences();
  if (!api) sessionReady = true;
}

// =====================================================================
// Commands
// =====================================================================
const commands = {
  open: openDialog,
  save: () => active && saveTab(active, false),
  'save-as': () => active && saveTab(active, true),
  print: () => active && printDoc(active),
  properties: () => active && showProperties(active),
  reveal: () => active?.path && api?.reveal(active.path),
  'close-tab': () => (active ? closeTab(active) : closeHome()),
  preferences: openPreferences,
  'outline-expand-all': () => setAllBookmarks(true),
  'outline-collapse-all': () => setAllBookmarks(false),
  'show-home': () => { settings.showHome = true; saveSettings(); activate(null); },
  'next-tab': () => cycleTab(1),
  'move-tab-left': () => moveTab(active, -1),
  'move-tab-right': () => moveTab(active, 1),
  'prev-tab': () => cycleTab(-1),
  undo: () => active?.uiManager?.undo(),
  redo: () => active?.uiManager?.redo(),
  find: openFind,
  'find-next': () => findAgain(false),
  'find-prev': () => findAgain(true),
  'find-close': closeFind,
  'first-page': () => withViewer((v) => { v.currentPageNumber = 1; }),
  'last-page': () => withViewer((v) => { v.currentPageNumber = v.pagesCount; }),
  'prev-page': () => withViewer((v) => v.previousPage()),
  'next-page': () => withViewer((v) => v.nextPage()),
  'goto-page': gotoDialog,
  'zoom-in': () => withViewer((v) => v.increaseScale()),
  'zoom-out': () => withViewer((v) => v.decreaseScale()),
  'zoom-fit': () => setScale('page-fit'),
  'zoom-actual': () => setScale('page-actual'),
  'zoom-width': () => setScale('page-width'),
  'zoom-auto': () => setScale('auto'),
  'zoom-cycle-fit': () => { fitToggle = !fitToggle; setScale(fitToggle ? 'page-fit' : 'page-width'); },
  'rotate-cw': () => withViewer((v) => { v.pagesRotation = (v.pagesRotation + 90) % 360; }),
  'rotate-ccw': () => withViewer((v) => { v.pagesRotation = (v.pagesRotation + 270) % 360; }),
  'layout-single': () => setLayout('single'),
  'layout-scroll': () => setLayout('scroll'),
  'layout-two': () => setLayout('two'),
  'layout-two-scroll': () => setLayout('two-scroll'),
  'toggle-cover': () => { if (!active) return; active.cover = !active.cover; setLayout(active.layout); },
  'toggle-sidebar': () => { settings.sidebarOpen = !settings.sidebarOpen; saveSettings(); applySidebar(); },
  'read-mode': () => toggleReadMode(),
  'full-screen': () => toggleFullScreen(),
  'exit-modes': exitModes,
  'toggle-theme': () => { settings.theme = settings.theme === 'dark' ? 'light' : 'dark'; saveSettings(); applyTheme(); },
  'tool-select': () => setTool('select'),
  'tool-hand': () => setTool('hand'),
  'tool-highlight': () => setTool('highlight'),
  'tool-text': () => setTool('text'),
  'tool-draw': () => setTool('draw'),
  shortcuts: () => $('#shortcutsDialog').showModal(),
  about: () => $('#aboutDialog').showModal(),
  'recent-changed': renderRecent,
  'open-log': () => api?.openLog(),
  'app-quit-request': quitRequest,
  copy: () => document.execCommand('copy'),
};

function run(cmd) {
  const fn = commands[cmd];
  if (fn) Promise.resolve(fn()).catch((err) => { console.error(err); toast(err.message || String(err), 'error'); });
}
function withViewer(fn) { if (active?.pdf) fn(active.viewer); }

// =====================================================================
// Opening files
// =====================================================================
async function openDialog() {
  if (!api) { $('#fileInput').click(); return; }
  const files = await api.openDialog();
  for (const f of files) {
    if (f.error) toast(`Couldn't open ${f.name}: ${f.error}`, 'error');
    else openDocument(f);
  }
  renderRecent();
}

async function openPath(filePath) {
  const existing = tabs.find((t) => t.path === filePath);
  if (existing) { activate(existing); return existing; }
  const f = await api.readFile(filePath);
  if (f.error) { toast(`Couldn't open ${f.name}: ${f.error}`, 'error'); return null; }
  const tab = openDocument(f);
  renderRecent();
  return tab;
}

async function openFromBlob(file) {
  const p = api?.pathForFile?.(file);
  if (p) return openPath(p);
  const data = new Uint8Array(await file.arrayBuffer());
  openDocument({ name: file.name, path: null, data });
  settings.webRecent = [{ name: file.name, size: file.size, opened: Date.now() }, ...settings.webRecent.filter((r) => r.name !== file.name)].slice(0, 10);
  saveSettings();
  renderRecent();
}

// =====================================================================
// Tabs
// =====================================================================
function openDocument({ name, path, data }) {
  const tab = {
    id: ++tabSeq, name, path: path || null, size: data.byteLength, dirty: false,
    tool: 'select', layout: 'scroll', cover: false, pdf: null, uiManager: null,
  };

  // Tab button
  tab.tabEl = document.createElement('div');
  tab.tabEl.className = 'tab';
  tab.tabEl.setAttribute('role', 'tab');
  tab.tabEl.title = path || name;
  tab.tabEl.innerHTML = `<span class="pdf-mini">${icons.pdf}</span><span class="tab-title"></span><span class="dirty-dot" title="Unsaved changes"></span><button class="tab-close" title="Close (Ctrl+W)">${icons.close}</button>`;
  $('.tab-title', tab.tabEl).textContent = tabLabel(name);
  tab.tabEl.addEventListener('mousedown', (e) => { if (e.button === 1) { e.preventDefault(); closeTab(tab); } });
  tab.tabEl.addEventListener('click', (e) => {
    if (tab.justDragged) { tab.justDragged = false; return; }
    if (e.target.closest('.tab-close')) closeTab(tab);
    else activate(tab);
  });
  enableTabDrag(tab);
  tabsEl.append(tab.tabEl);

  // Viewer
  tab.container = document.createElement('div');
  tab.container.className = 'viewerContainer';
  tab.container.tabIndex = 0;
  tab.container.innerHTML = '<div class="pdfViewer"></div><div class="doc-loading"><div class="spinner"></div>Opening…</div>';
  docArea.append(tab.container);

  // Side panel content for this document
  tab.sideEl = document.createElement('div');
  tab.sideEl.innerHTML = '<div data-pane="thumbs" class="thumbs"></div><div data-pane="outline"></div><div data-pane="attachments"></div>';

  const eventBus = new EventBus();
  const linkService = new PDFLinkService({ eventBus, externalLinkTarget: LinkTarget.BLANK, externalLinkRel: 'noopener noreferrer' });
  const findController = new PDFFindController({ eventBus, linkService });
  const viewer = new PDFViewer({
    container: tab.container,
    eventBus,
    linkService,
    findController,
    annotationEditorMode: AnnotationEditorType.NONE,
    annotationEditorHighlightColors: Object.entries(HIGHLIGHT_COLORS).map(([k, v]) => `${k}=${v}`).join(','),
    enableHighlightFloatingButton: true,
    imageResourcesPath: './images/',
    maxCanvasPixels: 2 ** 25,
  });
  linkService.setViewer(viewer);
  Object.assign(tab, { eventBus, linkService, findController, viewer });
  wireViewerEvents(tab);
  wireContainerInput(tab);

  tabs.push(tab);
  activate(tab);
  loadDocument(tab, data);
  return tab;
}

// ---------------------------------------------------------------------
// PDF engine: one background worker per document (never the UI thread),
// with a watchdog and one retry using a classic (non-module) worker build.
// ---------------------------------------------------------------------
const ENGINE_ATTEMPTS = [
  { kind: 'module', timeout: 15000 },
  { kind: 'classic', timeout: 45000 },
];

function createEngine(kind) {
  const url = abs(kind === 'classic' ? 'pdf.worker.classic.js' : 'pdf.worker.min.mjs');
  const webWorker = kind === 'classic' ? new Worker(url) : new Worker(url, { type: 'module' });
  const pdfWorker = new pdfjsLib.PDFWorker({ port: webWorker });
  let dead = false;
  return {
    kind,
    webWorker,
    pdfWorker,
    destroy() {
      if (dead) return;
      dead = true;
      try { pdfWorker.destroy(); } catch {}
      try { webWorker.terminate(); } catch {}
    },
  };
}

function disposeEngine(tab) {
  const task = tab.loadingTask;
  const engine = tab.engine;
  tab.loadingTask = null;
  tab.engine = null;
  Promise.resolve(task?.destroy()).catch(() => {}).finally(() => engine?.destroy());
}

async function loadDocument(tab, data) {
  trace('open', tab.name, `${data.byteLength} bytes`);
  tab.sourceBytes = data.slice(); // PDF.js takes ownership of the buffer it is given
  let pdf = null;
  let lastErr = null;
  for (let i = 0; i < ENGINE_ATTEMPTS.length && !pdf; i++) {
    const attempt = ENGINE_ATTEMPTS[i];
    if (i > 0) setLoadingText(tab, 'Still working… retrying with the backup PDF engine');
    try {
      pdf = await openWithWatchdog(tab, i === 0 ? data : tab.sourceBytes.slice(), attempt);
    } catch (err) {
      lastErr = err;
      disposeEngine(tab);
      if (tab.closed || err?.cancelled || !err?.retryable) break;
      console.warn('[Folio] engine attempt failed:', attempt.kind, err?.message || err);
    }
  }
  if (tab.closed) { pdf?.destroy(); return; }
  if (!pdf) {
    $('.doc-loading', tab.container)?.remove();
    if (lastErr?.cancelled) { closeTab(tab, true); return; }
    showDocError(tab, lastErr);
    return;
  }
  trace('loaded', tab.name, `${pdf.numPages} pages`, `(${tab.engine?.kind} engine)`);
  tab.sourceBytes = null; // only needed for retries
  tab.pdf = pdf;
  $('.doc-loading', tab.container)?.remove();

  tab.viewer.setDocument(pdf);
  tab.linkService.setDocument(pdf, null);
  pdf.annotationStorage.onSetModified = () => setDirty(tab, true);
  pdf.annotationStorage.onResetModified = () => setDirty(tab, false);

  try {
    const { info, metadata } = await pdf.getMetadata();
    const title = metadata?.get('dc:title') || info?.Title;
    if (title && title.trim()) tab.tabEl.title = `${title.trim()}\n${tab.path || tab.name}`;
  } catch {}

  buildThumbnails(tab);
  buildOutline(tab);
  buildAttachments(tab);
  if (tab === active) refreshChrome();
}

function setLoadingText(tab, text) {
  const el = $('.doc-loading', tab.container);
  if (el) el.lastChild.textContent = text;
}

// Opens a document on a fresh worker. Rejects (retryable) if the worker fails to start or
// doesn't answer in time, instead of waiting forever.
function openWithWatchdog(tab, data, { kind, timeout }) {
  let engine;
  try {
    engine = createEngine(kind);
  } catch (err) {
    return Promise.reject(Object.assign(err, { retryable: true }));
  }
  trace('engine started', kind);
  tab.engine = engine;
  const task = pdfjsLib.getDocument({
    data,
    worker: engine.pdfWorker,
    cMapUrl: abs('cmaps/'),
    cMapPacked: true,
    standardFontDataUrl: abs('standard_fonts/'),
    wasmUrl: abs('wasm/'),
    iccUrl: abs('iccs/'),
    isEvalSupported: false,
    enableXfa: true,
  });
  tab.loadingTask = task;
  let waitingForUser = false;
  let timer = null;
  task.onPassword = async (updatePassword, reason) => {
    waitingForUser = true;
    clearTimeout(timer);
    if (tab !== active) activate(tab);
    const pw = await askPassword(tab.name, reason === PasswordResponses.INCORRECT_PASSWORD);
    waitingForUser = false;
    if (pw === null) { task.cancelledByUser = true; task.destroy(); } else updatePassword(pw);
  };
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return false;
      settled = true;
      clearTimeout(timer);
      fn(value);
      return true;
    };
    const retryable = (msg) => Object.assign(new Error(msg), { retryable: true });
    engine.webWorker.addEventListener('error', (e) => {
      console.warn('[Folio] PDF engine failed to start:', kind, e?.message || '(no details)');
      finish(reject, retryable('The PDF engine could not start.'));
    });
    timer = setTimeout(() => {
      if (waitingForUser) return;
      console.warn('[Folio] PDF engine did not respond within', timeout, 'ms:', kind);
      finish(reject, retryable('The PDF engine did not respond.'));
    }, timeout);
    task.promise.then(
      (pdf) => { if (!finish(resolve, pdf)) pdf.destroy(); },
      (err) => {
        if (task.cancelledByUser) { finish(reject, Object.assign(err || new Error('Cancelled'), { cancelled: true })); return; }
        if (/worker|dynamically imported module|Failed to fetch/i.test(String(err?.message || err))) err.retryable = true;
        finish(reject, err);
      },
    );
  });
}

function showDocError(tab, err) {
  tab.failed = true;
  console.error('[Folio] failed to open', tab.name, err?.name, err?.message || String(err));
  const msg = err?.name === 'InvalidPDFException' ? 'The file is damaged or is not a PDF.' : (err?.message || String(err));
  const box = document.createElement('div');
  box.className = 'doc-error';
  box.innerHTML = `${icons.pdf}<strong>Folio Reader could not open “<span></span>”.</strong><div></div>`;
  $('span', box).textContent = tab.name;
  $('div', box).textContent = msg;
  if (tab.sourceBytes) {
    const retry = document.createElement('button');
    retry.className = 'btn primary';
    retry.textContent = 'Try again';
    retry.addEventListener('click', () => {
      box.remove();
      tab.failed = false;
      const spinner = document.createElement('div');
      spinner.className = 'doc-loading';
      spinner.innerHTML = '<div class="spinner"></div>Opening…';
      tab.container.append(spinner);
      loadDocument(tab, tab.sourceBytes.slice());
    });
    box.append(retry);
  }
  tab.container.append(box);
}

function activate(tab) {
  if (active && active !== tab && active.pdf) {
    // Park the outgoing tab's editor so its keyboard handlers don't fire in the background.
    try { if (active.tool in TOOL_COLOR_PARAM) active.viewer.annotationEditorMode = { mode: AnnotationEditorType.NONE }; } catch {}
  }
  active = tab;
  for (const t of tabs) {
    t.container.classList.toggle('inactive', t !== tab);
    t.tabEl.classList.toggle('active', t === tab);
  }
  $('.home-tab').classList.toggle('active', !tab);
  appEl.classList.toggle('no-doc', !tab);
  syncHomeTab();
  layoutTabs();
  saveSession();
  panelBody.replaceChildren(...(tab ? [tab.sideEl] : []));

  if (!tab) {
    exitModes();
    closeFind();
    renderRecent();
    api?.setTitle('Folio Reader');
    document.title = 'Folio Reader';
    return;
  }
  if (tab.pdf) {
    // Re-apply named zoom presets: the size may have changed while the tab was hidden.
    const sv = tab.viewer.currentScaleValue;
    if (sv && Number.isNaN(Number(sv))) tab.viewer.currentScaleValue = sv;
    if (tab.tool in TOOL_COLOR_PARAM) setTool(tab.tool);
  }
  showPanel(settings.panel);
  refreshChrome();
  if (!findbar.hidden && findInput.value) doFind('');
  requestAnimationFrame(() => tab.container.focus({ preventScroll: true }));
}

function cycleTab(dir) {
  const order = homeVisible() ? [null, ...tabs] : [...tabs];
  if (!order.length) return;
  const i = order.indexOf(active);
  activate(order[(i + dir + order.length) % order.length]);
}

async function closeTab(tab, force = false) {
  if (!force && tab.dirty) {
    activate(tab);
    const r = await ask(`Do you want to save changes to “${tab.name}” before closing?`, ['Save', 'Don’t Save', 'Cancel'], 0);
    if (r === 2 || r === -1) return false;
    if (r === 0 && !(await saveTab(tab, false))) return false;
  }
  tab.closed = true;
  const idx = tabs.indexOf(tab);
  tabs.splice(idx, 1);
  tab.thumbObserver?.disconnect();
  try { tab.viewer.setDocument(null); } catch {}
  try { tab.linkService.setDocument(null); } catch {}
  disposeEngine(tab);
  tab.sourceBytes = null;
  tab.container.remove();
  tab.tabEl.remove();
  if (active === tab) activate(tabs[Math.min(idx, tabs.length - 1)] || null);
  else { syncHomeTab(); layoutTabs(); saveSession(); }
  return true;
}

async function quitRequest() {
  api?.quitAck(); // tells the main process we're alive, so it doesn't force-close
  const dirty = tabs.filter((t) => t.dirty);
  if (dirty.length) {
    const r = await ask(
      dirty.length === 1 ? `“${dirty[0].name}” has unsaved changes.` : `${dirty.length} documents have unsaved changes.`,
      ['Save All', 'Quit Without Saving', 'Cancel'], 0,
    );
    if (r === 2 || r === -1) return;
    if (r === 0) for (const t of dirty) if (!(await saveTab(t, false))) return;
  }
  clearTimeout(sessionTimer);
  saveSession();
  api?.confirmClose();
}

function setDirty(tab, dirty) {
  tab.dirty = dirty;
  tab.tabEl.classList.toggle('dirty', dirty);
  if (tab === active) refreshChrome();
}

// =====================================================================
// Viewer wiring
// =====================================================================
function wireViewerEvents(tab) {
  const { eventBus, viewer } = tab;
  eventBus.on('pagesinit', () => {
    viewer.currentScaleValue = 'auto';
    if (tab.restorePage > 1 && tab.restorePage <= viewer.pagesCount) viewer.currentPageNumber = tab.restorePage;
    delete tab.restorePage;
    if (tab === active) { refreshChrome(); tab.container.focus({ preventScroll: true }); }
  });
  eventBus.on('pagechanging', ({ pageNumber }) => {
    markCurrentThumb(tab, pageNumber);
    saveSessionSoon();
    if (tab === active) syncPageUI();
  });
  eventBus.on('scalechanging', () => { if (tab === active) syncZoomUI(); });
  eventBus.on('rotationchanging', () => resetThumbnails(tab));
  eventBus.on('annotationeditoruimanager', ({ uiManager }) => { tab.uiManager = uiManager; applyToolColor(tab); });
  eventBus.on('annotationeditormodechanged', ({ mode }) => {
    // Keep the toolbar in sync when PDF.js changes mode itself (e.g. Esc or the floating Highlight button).
    if (tab !== active) return;
    const tool = Object.keys(TOOL_MODE).find((k) => TOOL_MODE[k] === mode && k !== 'hand') || 'select';
    if (mode === AnnotationEditorType.NONE && tab.tool === 'hand') return;
    if (tool !== tab.tool) { tab.tool = tool; syncToolUI(); }
  });
  eventBus.on('updatefindmatchescount', ({ matchesCount }) => { if (tab === active) showMatches(matchesCount); });
  eventBus.on('updatefindcontrolstate', ({ state, previous, matchesCount }) => {
    if (tab !== active) return;
    findInput.classList.toggle('notfound', state === FindState.NOT_FOUND);
    if (state === FindState.NOT_FOUND) findCount.textContent = 'No matches';
    else if (state === FindState.PENDING) findCount.textContent = 'Searching…';
    else showMatches(matchesCount);
    if (state === FindState.WRAPPED) toast(previous ? 'Reached the beginning, continued from the end.' : 'Reached the end, continued from the beginning.', 'info', 1800);
  });
}

function wireContainerInput(tab) {
  const c = tab.container;
  // Ctrl/Cmd + wheel zoom anchored at the pointer; page flipping in single-page mode.
  let lastFlip = 0;
  c.addEventListener('wheel', (e) => {
    if (!tab.pdf) return;
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      const factor = Math.exp(-e.deltaY / (e.deltaMode === 1 ? 15 : 450));
      tab.viewer.updateScale({ drawingDelay: 300, scaleFactor: factor, origin: [e.clientX, e.clientY] });
      return;
    }
    if (tab.viewer.scrollMode === ScrollMode.PAGE && Date.now() - lastFlip > 350) {
      const atBottom = c.scrollTop + c.clientHeight >= c.scrollHeight - 2;
      const atTop = c.scrollTop <= 0;
      if (e.deltaY > 0 && atBottom && tab.viewer.nextPage()) { lastFlip = Date.now(); e.preventDefault(); }
      else if (e.deltaY < 0 && atTop && tab.viewer.previousPage()) { lastFlip = Date.now(); e.preventDefault(); }
    }
  }, { passive: false });

  // Hand tool: drag to pan.
  c.addEventListener('mousedown', (e) => {
    if (tab.tool !== 'hand' || e.button !== 0) return;
    if (e.target.closest('input, textarea, select, button, a, .annotationLayer section')) return;
    e.preventDefault();
    c.focus({ preventScroll: true });
    const start = { x: e.clientX, y: e.clientY, left: c.scrollLeft, top: c.scrollTop };
    c.classList.add('grabbing');
    const move = (ev) => { c.scrollLeft = start.left - (ev.clientX - start.x); c.scrollTop = start.top - (ev.clientY - start.y); };
    const up = () => { c.classList.remove('grabbing'); window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  });

  // Full screen: click advances, like a presentation.
  c.addEventListener('click', (e) => {
    if (!appEl.classList.contains('presenting') || e.target.closest('a, .annotationLayer section')) return;
    if (e.clientX < window.innerWidth / 4) tab.viewer.previousPage(); else tab.viewer.nextPage();
  });
}

// =====================================================================
// Toolbar state
// =====================================================================
function refreshChrome() {
  const tab = active;
  const ready = !!tab?.pdf;
  for (const el of $$('#toolbar .tb, #findbar .tb, #floatbar .tb')) {
    if (['open', 'toggle-sidebar'].includes(el.dataset.cmd)) continue;
    el.disabled = !ready;
  }
  pageInput.disabled = !ready;
  zoomSelect.disabled = !ready;
  $('#saveBtn').classList.toggle('dirty', !!tab?.dirty);
  for (const btn of $$('.rail-btn')) {
    const pane = btn.dataset.panel;
    const empty = ready && ((pane === 'outline' && tab.hasOutline === false) || (pane === 'attachments' && tab.hasAttachments === false));
    btn.classList.toggle('disabled', !!empty);
  }
  syncPageUI();
  syncZoomUI();
  syncToolUI();
  if (tab) {
    const t = `${tab.dirty ? '• ' : ''}${tab.name} - Folio Reader`;
    document.title = t;
    api?.setTitle(t);
  }
}

function syncPageUI() {
  const v = active?.pdf ? active.viewer : null;
  pageInput.value = v ? String(v.currentPageNumber) : '';
  pageCount.textContent = `/ ${v ? v.pagesCount : 0}`;
  $('#floatPage').textContent = v ? `${v.currentPageNumber} / ${v.pagesCount}` : '';
  const prev = $('#toolbar [data-cmd="prev-page"]');
  const next = $('#toolbar [data-cmd="next-page"]');
  if (v) { prev.disabled = v.currentPageNumber <= 1; next.disabled = v.currentPageNumber >= v.pagesCount; }
}

function syncZoomUI() {
  const v = active?.pdf ? active.viewer : null;
  if (!v) return;
  const val = v.currentScaleValue;
  const match = [...zoomSelect.options].find((o) => o.value === String(val) && !o.disabled && o !== customZoom);
  if (match) { customZoom.hidden = true; zoomSelect.value = match.value; }
  else {
    customZoom.hidden = false;
    customZoom.textContent = `${Math.round(v.currentScale * 100)}%`;
    zoomSelect.value = 'custom';
  }
  // Show the percentage even for named presets, like Acrobat's zoom box.
  if (match && Number.isNaN(Number(val))) match.textContent = `${{ auto: 'Automatic', 'page-fit': 'Fit Page', 'page-width': 'Fit Width', 'page-actual': 'Actual Size' }[val]} (${Math.round(v.currentScale * 100)}%)`;
  for (const o of zoomSelect.options) {
    if (o !== match && o.value in { auto: 1, 'page-fit': 1, 'page-width': 1, 'page-actual': 1 }) {
      o.textContent = { auto: 'Automatic', 'page-fit': 'Fit Page', 'page-width': 'Fit Width', 'page-actual': 'Actual Size' }[o.value];
    }
  }
}

function setScale(value) { withViewer((v) => { v.currentScaleValue = value; }); }

function goToPage(value) {
  const v = active?.viewer;
  if (!active?.pdf) return;
  const n = parseInt(String(value).trim(), 10);
  if (Number.isFinite(n) && n >= 1 && n <= v.pagesCount) v.currentPageNumber = n;
  else toast(`There is no page numbered “${value}” in this document.`, 'error', 2200);
  syncPageUI();
}

function setLayout(layout) {
  if (!active?.pdf) return;
  const v = active.viewer;
  active.layout = layout;
  const twoUp = layout === 'two' || layout === 'two-scroll';
  v.scrollMode = layout === 'single' || layout === 'two' ? ScrollMode.PAGE : ScrollMode.VERTICAL;
  v.spreadMode = twoUp ? (active.cover ? SpreadMode.EVEN : SpreadMode.ODD) : SpreadMode.NONE;
}

// ---------- tools ----------
function setTool(tool) {
  const tab = active;
  if (!tab?.pdf) return;
  tab.tool = tool;
  tab.container.classList.toggle('hand', tool === 'hand');
  if (tool === 'hand') window.getSelection()?.removeAllRanges();
  try {
    if (tab.viewer.annotationEditorMode !== TOOL_MODE[tool]) tab.viewer.annotationEditorMode = { mode: TOOL_MODE[tool] };
  } catch (err) {
    console.warn('Annotation mode change failed', err);
  }
  applyToolColor(tab);
  syncToolUI();
  tab.container.focus({ preventScroll: true });
}

function applyToolColor(tab) {
  const param = TOOL_COLOR_PARAM[tab.tool];
  if (!param || !tab.uiManager) return;
  tab.eventBus.dispatch('switchannotationeditorparams', { source: null, type: param, value: settings.colors[tab.tool] });
}

function syncToolUI() {
  const tool = active?.tool || 'select';
  for (const b of $$('#toolbar .tool')) b.classList.toggle('on', b.dataset.tool === tool);
  const colorTool = tool in TOOL_COLOR_PARAM ? tool : null;
  $('#colorBtn').disabled = !colorTool || !active?.pdf;
  $('#colorSwatch').style.background = colorTool ? settings.colors[colorTool] : 'transparent';
}

function buildColorMenu() {
  const menu = $('#colorMenu');
  const tool = active?.tool;
  if (!(tool in TOOL_COLOR_PARAM)) { menu.innerHTML = ''; return; }
  const colors = tool === 'highlight' ? Object.values(HIGHLIGHT_COLORS) : PEN_COLORS;
  menu.innerHTML = '';
  for (const c of colors) {
    const b = document.createElement('button');
    b.style.background = c;
    b.title = c;
    if (c.toLowerCase() === settings.colors[tool].toLowerCase()) b.classList.add('sel');
    b.addEventListener('click', () => {
      settings.colors[tool] = c;
      saveSettings();
      applyToolColor(active);
      syncToolUI();
      closeMenus();
    });
    menu.append(b);
  }
}

// ---------- menus ----------
function toggleMenu(id) {
  const menu = document.getElementById(id);
  const wasOpen = menu.classList.contains('open');
  closeMenus();
  if (wasOpen) return;
  if (id === 'colorMenu') buildColorMenu();
  if (id === 'tabsMenu') buildTabsMenu();
  if (id === 'layoutMenu' && active) {
    for (const it of $$('.menu-item', menu)) {
      const cmd = it.dataset.cmd;
      it.classList.toggle('checked', cmd === `layout-${active.layout}` || (cmd === 'toggle-cover' && active.cover));
    }
  }
  menu.classList.add('open');
  if (id === 'tabsMenu') positionTabsMenu(); // needs the menu displayed to measure it
}
function closeMenus() {
  for (const m of $$('.menu.open')) m.classList.remove('open');
  $('#moreTabsBtn').classList.remove('open-menu');
}

// =====================================================================
// Tab strip: fixed-width labels, Home tab, overflow ("more") menu
// =====================================================================
const TAB_LABEL_MAX = 20;

// First 20 characters of the file name, then "..." — tabs never shrink.
function tabLabel(name) {
  const chars = Array.from(name || '');
  return chars.length > TAB_LABEL_MAX ? `${chars.slice(0, TAB_LABEL_MAX).join('')}...` : chars.join('');
}

// Home stays visible when no document is open, so the window is never empty.
function homeVisible() { return settings.showHome || tabs.length === 0; }

function syncHomeTab() {
  $('.home-tab').classList.toggle('closed', !homeVisible());
  appEl.classList.toggle('single-view', tabs.length === 0);
}

function closeHome() {
  if (!tabs.length) return; // nothing else to show
  settings.showHome = false;
  saveSettings();
  if (!active) activate(tabs[0]);
  else { syncHomeTab(); layoutTabs(); }
  toast('Home tab closed. Reopen it from ⋯ > Show Home Tab.', 'info', 2600);
}

let layoutPending = false;
function layoutTabs() {
  if (layoutPending) return;
  layoutPending = true;
  requestAnimationFrame(() => { layoutPending = false; doLayoutTabs(); });
}

function doLayoutTabs() {
  const strip = $('#tabStrip');
  const moreBtn = $('#moreTabsBtn');
  const newBtn = $('#newTabBtn');
  const GAP = 2;
  for (const t of tabs) t.tabEl.classList.remove('overflowed');
  const widths = tabs.map((t) => t.tabEl.offsetWidth + GAP);
  const total = widths.reduce((a, b) => a + b, 0);
  let avail = strip.clientWidth - newBtn.offsetWidth - GAP;
  let visible = new Set(tabs);

  if (total > avail) {
    moreBtn.hidden = false;
    moreBtn.innerHTML = `${icons.chevronDown}<span>${tabs.length}</span>`; // widest case, for measuring
    avail -= moreBtn.offsetWidth + GAP;
    visible = new Set();
    let used = 0;
    for (let i = 0; i < tabs.length; i++) {
      if (used + widths[i] > avail) break;
      visible.add(tabs[i]);
      used += widths[i];
    }
    // The active tab is always shown: drop tabs from the end until it fits.
    if (active && !visible.has(active)) {
      const aw = widths[tabs.indexOf(active)];
      const shown = tabs.filter((t) => visible.has(t));
      while (shown.length && used + aw > avail) {
        const t = shown.pop();
        used -= widths[tabs.indexOf(t)];
        visible.delete(t);
      }
      visible.add(active);
    }
  } else {
    moreBtn.hidden = true;
  }

  const hiddenCount = tabs.length - visible.size;
  for (const t of tabs) t.tabEl.classList.toggle('overflowed', !visible.has(t));
  if (hiddenCount > 0) {
    moreBtn.innerHTML = `${icons.chevronDown}<span>${hiddenCount}</span>`;
    moreBtn.title = `${hiddenCount} more open document${hiddenCount > 1 ? 's' : ''}`;
  } else if ($('#tabsMenu').classList.contains('open')) {
    closeMenus();
  }
  if ($('#tabsMenu').classList.contains('open')) { buildTabsMenu(); positionTabsMenu(); }
}

// ---------- moving tabs ----------
// Drag a tab sideways to reorder it; the other tabs slide out of the way.
function enableTabDrag(tab) {
  const el = tab.tabEl;
  el.addEventListener('pointerdown', (down) => {
    if (down.button !== 0 || down.target.closest('.tab-close')) return;
    const startX = down.clientX;
    const grabOffset = startX - el.getBoundingClientRect().left;
    let dragging = false;

    const onMove = (e) => {
      if (!dragging) {
        if (Math.abs(e.clientX - startX) < 6) return; // a click, not a drag
        dragging = true;
        el.setPointerCapture(down.pointerId);
        el.classList.add('dragging');
        tabsEl.classList.add('reordering');
        closeMenus();
      }
      // Where the dragged tab should be drawn: under the pointer, kept within the tab strip.
      const strip = tabsEl.getBoundingClientRect();
      const left = Math.max(strip.left, Math.min(e.clientX - grabOffset, strip.right - el.offsetWidth));
      // Swap places once the pointer passes a neighbour's midpoint.
      const shown = [...tabsEl.children].filter((c) => c !== el && !c.classList.contains('overflowed'));
      const before = shown.find((c) => {
        const r = c.getBoundingClientRect();
        return e.clientX < r.left + r.width / 2;
      }) || null;
      if (before ? el.nextElementSibling !== before : shown.length && el !== shown[shown.length - 1].nextElementSibling && tabsEl.lastElementChild !== el) {
        animateReorder(() => (before ? tabsEl.insertBefore(el, before) : shown[shown.length - 1].after(el)), el);
      }
      el.style.transform = 'none';
      const natural = el.getBoundingClientRect().left;
      el.style.transform = `translateX(${left - natural}px)`;
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      if (!dragging) return;
      tab.justDragged = true; // swallow the click that follows the drag
      setTimeout(() => { tab.justDragged = false; }, 0);
      el.classList.remove('dragging');
      el.classList.add('settling');
      el.style.transform = '';
      setTimeout(() => el.classList.remove('settling'), 160);
      tabsEl.classList.remove('reordering');
      syncTabOrderFromDom();
      activate(tab);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  });
}

// Slide the other tabs to their new places (FLIP animation) after a DOM reorder.
function animateReorder(mutate, dragged) {
  const others = [...tabsEl.children].filter((c) => c !== dragged);
  const before = new Map(others.map((c) => [c, c.getBoundingClientRect().left]));
  mutate();
  for (const c of others) {
    const dx = before.get(c) - c.getBoundingClientRect().left;
    if (!dx) continue;
    c.style.transition = 'none';
    c.style.transform = `translateX(${dx}px)`;
    requestAnimationFrame(() => {
      c.style.transition = 'transform .15s ease';
      c.style.transform = '';
    });
  }
}

function syncTabOrderFromDom() {
  const order = [...tabsEl.children];
  tabs.sort((a, b) => order.indexOf(a.tabEl) - order.indexOf(b.tabEl));
  layoutTabs();
  saveSession();
}

// Keyboard: move the active tab one place left or right.
function moveTab(tab, dir) {
  if (!tab) return;
  const i = tabs.indexOf(tab);
  const j = i + dir;
  if (j < 0 || j >= tabs.length) return;
  const other = tabs[j];
  animateReorder(() => {
    if (dir < 0) tabsEl.insertBefore(tab.tabEl, other.tabEl);
    else tabsEl.insertBefore(tab.tabEl, other.tabEl.nextElementSibling);
  }, tab.tabEl);
  syncTabOrderFromDom();
}

function buildTabsMenu() {
  const menu = $('#tabsMenu');
  menu.replaceChildren();
  const hidden = tabs.filter((t) => t.tabEl.classList.contains('overflowed'));
  const head = document.createElement('div');
  head.className = 'menu-head';
  head.textContent = `More open documents (${hidden.length})`;
  menu.append(head);
  for (const t of hidden) {
    const item = document.createElement('div');
    item.className = 'menu-item';
    item.setAttribute('role', 'menuitem');
    item.title = t.path || t.name;
    item.innerHTML = `<span class="pdf-mini">${icons.pdf}</span><span class="name"></span>${t.dirty ? '<span class="dirty-dot" title="Unsaved changes"></span>' : ''}<button class="tab-close" title="Close">${icons.close}</button>`;
    $('.name', item).textContent = tabLabel(t.name);
    item.addEventListener('click', (e) => {
      e.stopPropagation();
      if (e.target.closest('.tab-close')) { closeTab(t); return; }
      closeMenus();
      activate(t);
    });
    menu.append(item);
  }
  $('#moreTabsBtn').classList.add('open-menu');
}

function positionTabsMenu() {
  const menu = $('#tabsMenu');
  const r = $('#moreTabsBtn').getBoundingClientRect();
  const w = menu.offsetWidth;
  menu.style.top = `${r.bottom + 4}px`;
  menu.style.left = `${Math.max(6, Math.min(r.right - w, window.innerWidth - w - 6))}px`;
}

// =====================================================================
// Side panel: thumbnails, bookmarks, attachments
// =====================================================================
const PANEL_TITLES = { thumbs: 'Page Thumbnails', outline: 'Bookmarks', attachments: 'Attachments' };

function showPanel(name, fromRail = false) {
  if (fromRail && settings.panel === name && settings.sidebarOpen) {
    settings.sidebarOpen = false;
  } else {
    settings.panel = name;
    if (fromRail) settings.sidebarOpen = true;
  }
  saveSettings();
  applySidebar();
  for (const b of $$('.rail-btn')) b.classList.toggle('active', b.dataset.panel === settings.panel);
  $('#panelTitle').textContent = PANEL_TITLES[settings.panel];
  $('#sidepanel').classList.toggle('panel-outline', settings.panel === 'outline' && !!active?.hasOutline);
  if (active) for (const pane of $$('[data-pane]', active.sideEl)) pane.hidden = pane.dataset.pane !== settings.panel;
  if (active && settings.panel === 'thumbs') {
    const cur = $('.thumb.current', active.sideEl);
    cur?.scrollIntoView({ block: 'nearest' });
  }
}

function applySidebar() {
  appEl.classList.toggle('sidebar-hidden', !settings.sidebarOpen);
  document.documentElement.style.setProperty('--side-w', `${settings.sidebarWidth}px`);
}

function initSidebarResize() {
  const handle = $('#panelResizer');
  handle.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = $('#sidepanel').getBoundingClientRect().width;
    const move = (ev) => {
      settings.sidebarWidth = Math.max(150, Math.min(480, startW + ev.clientX - startX));
      applySidebar();
    };
    const up = () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); saveSettings(); };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  });
}

// ---------- thumbnails ----------
const THUMB_W = 120;
let thumbQueue = Promise.resolve();

async function buildThumbnails(tab) {
  const wrap = $('[data-pane="thumbs"]', tab.sideEl);
  const first = await tab.pdf.getPage(1);
  const vp = first.getViewport({ scale: 1 });
  tab.thumbRatio = vp.height / vp.width;
  const frag = document.createDocumentFragment();
  for (let i = 1; i <= tab.pdf.numPages; i++) {
    const b = document.createElement('button');
    b.className = 'thumb';
    b.dataset.page = i;
    b.title = `Page ${i}`;
    const canvas = document.createElement('canvas');
    canvas.className = 'thumb-img';
    canvas.style.width = `${THUMB_W}px`;
    canvas.style.height = `${Math.round(THUMB_W * tab.thumbRatio)}px`;
    const label = document.createElement('span');
    label.className = 'thumb-label';
    label.textContent = i;
    b.append(canvas, label);
    b.addEventListener('click', () => { tab.viewer.currentPageNumber = i; tab.container.focus({ preventScroll: true }); });
    frag.append(b);
  }
  wrap.append(frag);
  tab.thumbObserver = new IntersectionObserver((entries) => {
    for (const en of entries) {
      if (en.isIntersecting && !en.target.dataset.rendered) {
        en.target.dataset.rendered = 'pending';
        thumbQueue = thumbQueue.then(() => renderThumb(tab, en.target)).catch(() => {});
      }
    }
  }, { root: panelBody, rootMargin: '400px 0px' });
  for (const b of wrap.children) tab.thumbObserver.observe(b);
  markCurrentThumb(tab, tab.viewer.currentPageNumber || 1);
}

async function renderThumb(tab, el) {
  if (tab.closed) return;
  const n = Number(el.dataset.page);
  const page = await tab.pdf.getPage(n);
  const rotation = (page.rotate + tab.viewer.pagesRotation) % 360;
  const base = page.getViewport({ scale: 1, rotation });
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const scale = (THUMB_W / base.width) * dpr;
  const viewport = page.getViewport({ scale, rotation });
  const canvas = $('canvas', el);
  const tmp = document.createElement('canvas');
  tmp.width = Math.ceil(viewport.width);
  tmp.height = Math.ceil(viewport.height);
  const ctx = tmp.getContext('2d', { alpha: false });
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, tmp.width, tmp.height);
  await page.render({ canvasContext: ctx, viewport, annotationMode: AnnotationMode.ENABLE_FORMS }).promise;
  canvas.width = tmp.width;
  canvas.height = tmp.height;
  canvas.getContext('2d').drawImage(tmp, 0, 0);
  canvas.style.height = `${Math.round(THUMB_W * (base.height / base.width))}px`;
  el.dataset.rendered = 'done';
}

function resetThumbnails(tab) {
  const wrap = $('[data-pane="thumbs"]', tab.sideEl);
  if (!tab.thumbObserver) return;
  const rot = tab.viewer.pagesRotation % 180 !== 0;
  for (const b of wrap.children) {
    delete b.dataset.rendered;
    $('canvas', b).style.height = `${Math.round(THUMB_W * (rot ? 1 / tab.thumbRatio : tab.thumbRatio))}px`;
    tab.thumbObserver.unobserve(b);
    tab.thumbObserver.observe(b);
  }
}

function markCurrentThumb(tab, n) {
  const wrap = $('[data-pane="thumbs"]', tab.sideEl);
  $('.thumb.current', wrap)?.classList.remove('current');
  const el = wrap.children[n - 1];
  if (!el) return;
  el.classList.add('current');
  if (tab === active && settings.sidebarOpen && settings.panel === 'thumbs') {
    const r = el.getBoundingClientRect();
    const pr = panelBody.getBoundingClientRect();
    if (r.top < pr.top || r.bottom > pr.bottom) el.scrollIntoView({ block: 'nearest' });
  }
}

// ---------- bookmarks ----------
async function buildOutline(tab) {
  const pane = $('[data-pane="outline"]', tab.sideEl);
  let outline = null;
  try { outline = await tab.pdf.getOutline(); } catch {}
  tab.hasOutline = !!outline?.length;
  if (!tab.hasOutline) {
    pane.innerHTML = '<div class="panel-empty">This document has no bookmarks.</div>';
    if (tab === active) refreshChrome();
    return;
  }
  const build = (items, depth) => {
    const ul = document.createElement('ul');
    if (depth === 0) ul.className = 'tree';
    for (const item of items) {
      const li = document.createElement('li');
      const row = document.createElement('div');
      row.className = 'tree-row';
      const tw = document.createElement('button');
      tw.className = 'twisty';
      if (item.items?.length) tw.innerHTML = icons.chevronRight;
      else tw.style.visibility = 'hidden';
      const label = document.createElement('span');
      label.className = 'label';
      if (item.bold) label.classList.add('bold');
      if (item.italic) label.classList.add('italic');
      label.textContent = item.title || '(untitled)';
      row.append(tw, label);
      li.append(row);
      if (item.items?.length) {
        li.append(build(item.items, depth + 1));
        if (depth > 0 || (item.count !== undefined && item.count < 0)) li.classList.add('collapsed');
      }
      tw.addEventListener('click', (e) => { e.stopPropagation(); li.classList.toggle('collapsed'); });
      row.addEventListener('click', () => {
        if (item.dest) tab.linkService.goToDestination(item.dest);
        else if (item.url) openExternal(item.url);
        else if (item.action) tab.linkService.executeNamedAction(item.action);
      });
      ul.append(li);
    }
    return ul;
  };
  pane.replaceChildren(build(outline, 0));
  pane.firstChild.addEventListener('dblclick', (e) => {
    // Double-click empty space in the list toggles expand/collapse all, like PDF.js's viewer.
    if (!e.target.closest('.tree-row')) setAllBookmarks(!!pane.querySelector('li.collapsed'));
  });
  if (tab === active) { refreshChrome(); showPanel(settings.panel); }
}

// ---------- attachments ----------
async function buildAttachments(tab) {
  const pane = $('[data-pane="attachments"]', tab.sideEl);
  let atts = null;
  try { atts = await tab.pdf.getAttachments(); } catch {}
  const list = atts ? Object.values(atts) : [];
  tab.hasAttachments = list.length > 0;
  if (!list.length) {
    pane.innerHTML = '<div class="panel-empty">This document has no attachments.</div>';
    if (tab === active) refreshChrome();
    return;
  }
  const ul = document.createElement('ul');
  ul.className = 'tree';
  for (const a of list) {
    const name = a.filename || 'attachment';
    const li = document.createElement('li');
    li.innerHTML = `<div class="tree-row" title="Save attachment"><span class="twisty">${icons.file}</span><span class="label"></span></div>`;
    $('.label', li).textContent = `${name} (${formatSize(a.content.length)})`;
    li.addEventListener('click', () => saveBytes(name, a.content));
    ul.append(li);
  }
  pane.replaceChildren(ul);
  if (tab === active) refreshChrome();
}

// =====================================================================
// Find
// =====================================================================
function initFind() {
  let t = null;
  findInput.addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => doFind(''), 150); });
  findInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); findAgain(e.shiftKey); }
    if (e.key === 'Escape') { e.preventDefault(); closeFind(); }
  });
  $('#findCase').addEventListener('change', () => doFind('casesensitivitychange'));
  $('#findWord').addEventListener('change', () => doFind('entirewordchange'));
  $('#findHighlight').addEventListener('change', () => doFind('highlightallchange'));
}

function openFind() {
  if (!active?.pdf) return;
  findbar.hidden = false;
  const sel = window.getSelection()?.toString().trim();
  if (sel && sel.length < 80 && !sel.includes('\n')) { findInput.value = sel; doFind(''); }
  findInput.focus();
  findInput.select();
}

function closeFind() {
  if (findbar.hidden) return;
  findbar.hidden = true;
  findInput.classList.remove('notfound');
  findCount.textContent = '';
  active?.eventBus.dispatch('findbarclose', { source: null });
  active?.container.focus({ preventScroll: true });
}

function doFind(type, findPrevious = false) {
  if (!active?.pdf) return;
  if (!findInput.value) { findCount.textContent = ''; findInput.classList.remove('notfound'); }
  active.eventBus.dispatch('find', {
    source: null,
    type,
    query: findInput.value,
    caseSensitive: $('#findCase').checked,
    entireWord: $('#findWord').checked,
    highlightAll: $('#findHighlight').checked,
    findPrevious,
    matchDiacritics: false,
  });
}

function findAgain(previous) {
  if (findbar.hidden || !findInput.value) { openFind(); return; }
  doFind('again', previous);
}

function showMatches({ current, total } = {}) {
  if (!findInput.value) { findCount.textContent = ''; return; }
  findCount.textContent = total ? `${current || 0} of ${total}${total >= 1000 ? '+' : ''}` : '';
}

// =====================================================================
// Save / print / properties
// =====================================================================
async function saveTab(tab, saveAs) {
  if (!tab.pdf) return false;
  const data = tab.dirty ? await tab.pdf.saveDocument() : await tab.pdf.getData();
  if (api) {
    const res = !saveAs && tab.path ? await api.saveFile(tab.path, data) : await api.saveAs(tab.path || tab.name, data);
    if (!res) return false;
    tab.path = res.path;
    tab.name = res.name;
    $('.tab-title', tab.tabEl).textContent = tabLabel(res.name);
    tab.tabEl.title = res.path;
    layoutTabs();
    saveSession();
    renderRecent();
  } else {
    saveBytes(tab.name, data);
  }
  tab.size = data.byteLength;
  tab.pdf.annotationStorage.resetModified();
  setDirty(tab, false);
  toast(`Saved “${tab.name}”`, 'ok', 1800);
  return true;
}

async function saveBytes(filename, bytes) {
  if (api) { await api.saveAs(filename, bytes); return; }
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

async function printDoc(tab) {
  if (!tab.pdf) return;
  if (tab.viewer.printingAllowed === false) { toast('Printing is not allowed for this document.', 'error'); return; }
  const dlg = $('#printDialog');
  const bar = $('#printProgress');
  const status = $('#printStatus');
  let cancelled = false;
  $('#printCancel').onclick = () => { cancelled = true; };
  dlg.showModal();
  const box = $('#printContainer');
  box.replaceChildren();
  const urls = [];
  const n = tab.pdf.numPages;
  const DPI = 150;
  let pageStyle = null;
  try {
    for (let i = 1; i <= n && !cancelled; i++) {
      status.textContent = `Page ${i} of ${n}`;
      bar.value = Math.round(((i - 1) / n) * 100);
      const page = await tab.pdf.getPage(i);
      const vp = page.getViewport({ scale: DPI / 72 });
      if (i === 1) {
        const base = page.getViewport({ scale: 1 });
        pageStyle = document.createElement('style');
        pageStyle.textContent = `@page { size: ${base.width}pt ${base.height}pt; margin: 0; }`;
        document.head.append(pageStyle);
      }
      const canvas = document.createElement('canvas');
      canvas.width = Math.floor(vp.width);
      canvas.height = Math.floor(vp.height);
      const ctx = canvas.getContext('2d', { alpha: false });
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport: vp, intent: 'print', annotationMode: AnnotationMode.ENABLE_STORAGE }).promise;
      const blob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
      const url = URL.createObjectURL(blob);
      urls.push(url);
      const wrap = document.createElement('div');
      const img = new Image();
      img.src = url;
      await img.decode().catch(() => {});
      wrap.append(img);
      box.append(wrap);
      page.cleanup();
    }
    bar.value = 100;
    dlg.close();
    if (!cancelled) {
      if (api) await api.print();
      else window.print();
    }
  } finally {
    if (dlg.open) dlg.close();
    setTimeout(() => {
      box.replaceChildren();
      urls.forEach((u) => URL.revokeObjectURL(u));
      pageStyle?.remove();
    }, api ? 0 : 1000);
  }
}

async function showProperties(tab) {
  if (!tab.pdf) return;
  const pdf = tab.pdf;
  const { info = {}, metadata } = await pdf.getMetadata().catch(() => ({}));
  const page = await pdf.getPage(tab.viewer.currentPageNumber || 1);
  const [x1, y1, x2, y2] = page.view;
  let w = (x2 - x1) * (page.userUnit || 1);
  let h = (y2 - y1) * (page.userUnit || 1);
  if (page.rotate % 180) [w, h] = [h, w];
  const date = (s) => {
    const d = s ? PDFDateString.toDateObject(s) : null;
    return d ? d.toLocaleString() : '—';
  };
  let perms = null;
  try { perms = await pdf.getPermissions(); } catch {}
  const rows = [
    ['File', tab.name],
    ...(tab.path ? [['Location', tab.path]] : []),
    ['File Size', formatSize(tab.size)],
    ['sep'],
    ['Title', metadata?.get('dc:title') || info.Title || '—'],
    ['Author', metadata?.get('dc:creator')?.join?.(', ') || info.Author || '—'],
    ['Subject', info.Subject || '—'],
    ['Keywords', info.Keywords || '—'],
    ['sep'],
    ['Created', date(info.CreationDate)],
    ['Modified', date(info.ModDate)],
    ['Application', info.Creator || '—'],
    ['PDF Producer', info.Producer || '—'],
    ['PDF Version', info.PDFFormatVersion || '—'],
    ['Number of Pages', String(pdf.numPages)],
    ['Page Size', `${(w / 72 * 25.4).toFixed(1)} × ${(h / 72 * 25.4).toFixed(1)} mm (${(w / 72).toFixed(2)} × ${(h / 72).toFixed(2)} in)`],
    ['Fast Web View', info.IsLinearized ? 'Yes' : 'No'],
    ['Security', perms ? 'Restricted (permissions set)' : 'No Security'],
    ['Tagged PDF', (await pdf.getMarkInfo().catch(() => null))?.Marked ? 'Yes' : 'No'],
  ];
  const dl = $('#propsList');
  dl.replaceChildren();
  for (const [k, v] of rows) {
    if (k === 'sep') { const s = document.createElement('div'); s.className = 'sep'; dl.append(s); continue; }
    const dt = document.createElement('dt');
    dt.textContent = `${k}:`;
    const dd = document.createElement('dd');
    dd.textContent = v;
    dl.append(dt, dd);
  }
  $('#propsDialog').showModal();
}

// =====================================================================
// Read mode / full screen
// =====================================================================
function toggleReadMode(force) {
  if (!active?.pdf) return;
  const on = force ?? !appEl.classList.contains('read-mode');
  appEl.classList.toggle('read-mode', on);
  if (on) flashFloatbar();
  if (!on && appEl.classList.contains('presenting')) toggleFullScreen(false);
}

async function toggleFullScreen(force) {
  const tab = active;
  if (!tab?.pdf) return;
  const on = force ?? !appEl.classList.contains('presenting');
  if (on === appEl.classList.contains('presenting')) return;
  const v = tab.viewer;
  if (on) {
    tab.saved = { scroll: v.scrollMode, spread: v.spreadMode, scale: v.currentScaleValue, sidebar: settings.sidebarOpen };
    appEl.classList.add('presenting', 'read-mode');
    closeFind();
    if (api) await api.setFullScreen(true);
    else await document.documentElement.requestFullscreen?.().catch(() => {});
    v.scrollMode = ScrollMode.PAGE;
    v.spreadMode = SpreadMode.NONE;
    setTimeout(() => { v.currentScaleValue = 'page-fit'; }, 250);
    toast('Press Esc to exit full screen mode', 'info', 2000);
  } else {
    appEl.classList.remove('presenting', 'read-mode');
    if (api) await api.setFullScreen(false);
    else if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
    const s = tab.saved;
    if (s) {
      v.scrollMode = s.scroll;
      v.spreadMode = s.spread;
      setTimeout(() => { v.currentScaleValue = s.scale; }, 250);
    }
  }
  tab.container.focus({ preventScroll: true });
}

function exitModes() {
  if (appEl.classList.contains('presenting')) toggleFullScreen(false);
  else if (appEl.classList.contains('read-mode')) toggleReadMode(false);
}

function initFloatbar() {
  document.addEventListener('mousemove', (e) => {
    if (appEl.classList.contains('read-mode') && e.clientY > window.innerHeight - 140) flashFloatbar();
  });
  document.addEventListener('fullscreenchange', () => {
    if (!document.fullscreenElement && appEl.classList.contains('presenting') && !api) toggleFullScreen(false);
  });
}
let floatTimer = null;
function flashFloatbar() {
  const fb = $('#floatbar');
  fb.classList.add('show');
  clearTimeout(floatTimer);
  floatTimer = setTimeout(() => { if (!fb.matches(':hover')) fb.classList.remove('show'); else flashFloatbar(); }, 2200);
}

// =====================================================================
// Keyboard
// =====================================================================
function initKeyboard() {
  document.addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey;
    const t = e.target;
    const inField = t instanceof HTMLElement && (t.matches('input, textarea, select') || t.isContentEditable);
    const k = e.key;
    const lower = k.length === 1 ? k.toLowerCase() : k;
    let cmd = null;

    if (k === 'Escape') {
      if ($('.menu.open')) { closeMenus(); hideCtxMenu(); return; }
      if (appEl.classList.contains('read-mode')) { exitModes(); e.preventDefault(); return; }
      if (!findbar.hidden && !inField) { closeFind(); return; }
      return; // let PDF.js handle Esc for editors
    }

    if (mod) {
      if (lower === 'tab' || k === 'Tab') cmd = e.shiftKey ? 'prev-tab' : 'next-tab';
      else if (k === 'PageDown') cmd = e.shiftKey ? 'move-tab-right' : 'next-tab';
      else if (k === 'PageUp') cmd = e.shiftKey ? 'move-tab-left' : 'prev-tab';
      else if (e.shiftKey && (k === '+' || k === '=')) cmd = 'rotate-cw';
      else if (e.shiftKey && (k === '_' || k === '-')) cmd = 'rotate-ccw';
      else if (e.shiftKey && lower === 'n') cmd = 'goto-page';
      else if (e.shiftKey && lower === 's') cmd = 'save-as';
      else cmd = {
        k: 'preferences', o: 'open', s: 'save', p: 'print', w: 'close-tab', f: 'find', d: 'properties', h: 'read-mode', l: 'full-screen',
        '=': 'zoom-in', '+': 'zoom-in', '-': 'zoom-out', 0: 'zoom-fit', 1: 'zoom-actual', 2: 'zoom-width',
      }[lower] || null;
      if (inField && ['zoom-in', 'zoom-out', 'zoom-fit', 'zoom-actual', 'zoom-width'].includes(cmd) && t !== findInput) cmd = null;
    } else if (k === 'F1') cmd = 'shortcuts';
    else if (k === 'F3') cmd = e.shiftKey ? 'find-prev' : 'find-next';
    else if (k === 'F4') cmd = 'toggle-sidebar';
    else if (k === 'F11') cmd = 'full-screen';
    else if (!inField && active?.pdf && !e.altKey) {
      const editing = active.tool in TOOL_COLOR_PARAM;
      const singlePage = active.viewer.scrollMode === ScrollMode.PAGE;
      if (k === 'ArrowLeft' && !editing) cmd = 'prev-page';
      else if (k === 'ArrowRight' && !editing) cmd = 'next-page';
      else if (k === 'Home' && !editing) cmd = 'first-page';
      else if (k === 'End' && !editing) cmd = 'last-page';
      else if (singlePage && (k === 'PageDown' || (k === ' ' && !e.shiftKey)) && !editing) cmd = 'next-page';
      else if (singlePage && (k === 'PageUp' || (k === ' ' && e.shiftKey)) && !editing) cmd = 'prev-page';
      else if (!editing || lower === 'v' || lower === 'h') {
        cmd = { v: 'tool-select', h: 'tool-hand', u: 'tool-highlight', t: 'tool-text', d: 'tool-draw' }[lower] || null;
        if (editing && !['tool-select', 'tool-hand'].includes(cmd)) cmd = null;
      }
      if (['ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', ' '].includes(k) && cmd) {
        // Leave native horizontal scrolling alone when the page is wider than the window.
        if ((k === 'ArrowLeft' || k === 'ArrowRight') && active.container.scrollWidth > active.container.clientWidth + 2) cmd = null;
      }
    }

    if (cmd) { e.preventDefault(); run(cmd); }
  });
}

// =====================================================================
// Drag & drop, context menu
// =====================================================================
function initDragDrop() {
  let depth = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  document.addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; depth++; appEl.classList.add('dragging'); });
  document.addEventListener('dragleave', (e) => { if (!hasFiles(e)) return; if (--depth <= 0) { depth = 0; appEl.classList.remove('dragging'); } });
  document.addEventListener('dragover', (e) => { if (hasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
  document.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    appEl.classList.remove('dragging');
    const files = [...e.dataTransfer.files].filter((f) => /\.pdf$/i.test(f.name) || f.type === 'application/pdf');
    if (!files.length) { toast('Only PDF files can be opened.', 'error'); return; }
    files.forEach(openFromBlob);
  });
}

function initContextMenu() {
  const menu = $('#ctxMenu');
  docArea.addEventListener('contextmenu', (e) => {
    if (!active?.pdf || e.target.closest('input, textarea, [contenteditable="true"]')) return;
    e.preventDefault();
    const hasSel = !!window.getSelection()?.toString();
    const v = active.viewer;
    const items = [
      ['Copy', 'copy', !hasSel],
      ['sep'],
      ['Select Tool', 'tool-select', false, active.tool === 'select'],
      ['Hand Tool', 'tool-hand', false, active.tool === 'hand'],
      ['sep'],
      ['Previous Page', 'prev-page', v.currentPageNumber <= 1],
      ['Next Page', 'next-page', v.currentPageNumber >= v.pagesCount],
      ['sep'],
      ['Rotate Clockwise', 'rotate-cw'],
      ['Print…', 'print'],
      ['Find…', 'find'],
      ['Document Properties…', 'properties'],
    ];
    menu.innerHTML = '';
    for (const [label, cmd, disabled, checked] of items) {
      if (label === 'sep') { menu.append(Object.assign(document.createElement('div'), { className: 'menu-sep' })); continue; }
      const b = document.createElement('button');
      b.className = `menu-item${checked ? ' checked' : ''}`;
      b.dataset.cmd = cmd;
      b.disabled = !!disabled;
      b.innerHTML = '<span class="check"></span>';
      b.append(label);
      menu.append(b);
    }
    menu.classList.add('open');
    const { innerWidth: W, innerHeight: H } = window;
    const r = menu.getBoundingClientRect();
    menu.style.left = `${Math.min(e.clientX, W - r.width - 6)}px`;
    menu.style.top = `${Math.min(e.clientY, H - r.height - 6)}px`;
  });
  window.addEventListener('blur', hideCtxMenu);
  window.addEventListener('resize', hideCtxMenu);
}
function hideCtxMenu() { $('#ctxMenu').classList.remove('open'); }

// =====================================================================
// Home / recent files
// =====================================================================
async function renderRecent() {
  const tbody = $('#recentTable tbody');
  let list = [];
  if (api) { try { list = await api.getRecent(); } catch {} }
  else list = settings.webRecent;
  tbody.replaceChildren();
  $('#recentEmpty').hidden = list.length > 0;
  for (const r of list) {
    const tr = document.createElement('tr');
    const dir = r.path ? r.path.slice(0, Math.max(r.path.lastIndexOf('/'), r.path.lastIndexOf('\\'))) : 'Opened in browser';
    tr.innerHTML = `<td class="name">${icons.pdf}<span></span></td><td class="loc"></td><td></td><td></td><td>${api ? `<button class="tb small rm" title="Remove from list">${icons.close}</button>` : ''}</td>`;
    tr.children[0].lastChild.textContent = r.name;
    tr.children[1].textContent = dir;
    tr.children[1].title = r.path || '';
    tr.children[2].textContent = relTime(r.opened);
    tr.children[3].textContent = formatSize(r.size);
    tr.addEventListener('click', async (e) => {
      if (e.target.closest('.rm')) { await api.removeRecent(r.path); renderRecent(); return; }
      if (api) openPath(r.path);
      else run('open');
    });
    tbody.append(tr);
  }
}

// =====================================================================
// Dialog helpers
// =====================================================================
function askPassword(name, incorrect) {
  const dlg = $('#passwordDialog');
  const input = $('#passwordInput');
  $('#passwordMsg').textContent = incorrect
    ? 'Incorrect password. Please try again.'
    : `“${name}” is protected. Please enter a Document Open Password.`;
  input.value = '';
  dlg.returnValue = '';
  dlg.showModal();
  input.focus();
  return new Promise((resolve) => {
    dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok' ? input.value : null), { once: true });
  });
}

function gotoDialog() {
  if (!active?.pdf) return;
  const dlg = $('#gotoDialog');
  const input = $('#gotoInput');
  const v = active.viewer;
  $('#gotoRange').textContent = `Enter a page number (1 – ${v.pagesCount}).`;
  input.max = v.pagesCount;
  input.value = v.currentPageNumber;
  dlg.returnValue = '';
  dlg.showModal();
  input.select();
  dlg.addEventListener('close', () => { if (dlg.returnValue === 'ok') goToPage(input.value); }, { once: true });
}

function ask(message, buttons, defaultIndex = 0) {
  const dlg = $('#confirmDialog');
  $('#confirmMsg').textContent = message;
  const box = $('#confirmButtons');
  box.replaceChildren();
  buttons.forEach((label, i) => {
    const b = document.createElement('button');
    b.className = `btn${i === defaultIndex ? ' primary' : ''}`;
    b.value = String(i);
    b.textContent = label;
    box.append(b);
  });
  // Primary action on the right, like native dialogs.
  box.append(...[...box.children].reverse());
  dlg.returnValue = '-1';
  dlg.showModal();
  box.querySelector('.primary')?.focus();
  return new Promise((resolve) => {
    dlg.addEventListener('close', () => resolve(Number(dlg.returnValue)), { once: true });
  });
}

function buildShortcutsList() {
  const mod = api?.platform === 'darwin' ? '⌘' : 'Ctrl';
  const groups = {
    File: [['Open', `${mod}+O`], ['Save', `${mod}+S`], ['Save As', `${mod}+Shift+S`], ['Print', `${mod}+P`], ['Properties', `${mod}+D`], ['Preferences', `${mod}+K`], ['Close tab', `${mod}+W`], ['Next / previous tab', 'Ctrl+Tab / Ctrl+Shift+Tab'], ['Move tab left / right', 'Drag, or Ctrl+Shift+PgUp / PgDn']],
    Navigate: [['Next / previous page', '→ / ←'], ['First / last page', 'Home / End'], ['Go to page', `${mod}+Shift+N`], ['Find', `${mod}+F`], ['Find next / previous', 'F3 / Shift+F3']],
    View: [['Zoom in / out', `${mod}+= / ${mod}+-`], ['Zoom with mouse', `${mod}+wheel`], ['Fit page', `${mod}+0`], ['Actual size', `${mod}+1`], ['Fit width', `${mod}+2`], ['Rotate clockwise', `${mod}+Shift+=`], ['Rotate counterclockwise', `${mod}+Shift+-`], ['Navigation pane', 'F4'], ['Read mode', `${mod}+H`], ['Full screen', `${mod}+L`]],
    Tools: [['Select text', 'V'], ['Hand tool', 'H'], ['Highlight', 'U'], ['Add text', 'T'], ['Draw', 'D'], ['Undo / redo annotation', `${mod}+Z / ${mod}+Shift+Z`], ['Delete selected annotation', 'Delete']],
  };
  const root = $('#shortcutsList');
  for (const [g, list] of Object.entries(groups)) {
    const h = document.createElement('h4');
    h.textContent = g;
    root.append(h);
    for (const [label, keys] of list) {
      const row = document.createElement('div');
      row.className = 'sc';
      row.innerHTML = '<span></span><kbd></kbd>';
      row.firstChild.textContent = label;
      row.lastChild.textContent = keys;
      root.append(row);
    }
  }
}

// =====================================================================
// Misc helpers
// =====================================================================
function applyTheme() {
  document.documentElement.classList.toggle('dark', settings.theme === 'dark');
  $('#themeBtn').innerHTML = settings.theme === 'dark' ? icons.sun : icons.moon;
}

function openExternal(url) {
  if (api) api.openExternal(url);
  else window.open(url, '_blank', 'noopener');
}

function toast(message, kind = 'info', ms = 3200) {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = message;
  $('#toasts').append(el);
  setTimeout(() => el.remove(), ms);
}

function formatSize(bytes) {
  if (!Number.isFinite(bytes)) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
}

function relTime(ts) {
  if (!ts) return '';
  const s = (Date.now() - ts) / 1000;
  if (s < 60) return 'Just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)} d ago`;
  return new Date(ts).toLocaleDateString();
}

function whenSettled() {
  return new Promise((resolve) => {
    const go = () => setTimeout(() => requestAnimationFrame(() => resolve()), 150);
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      document.removeEventListener('visibilitychange', onVisible);
      go();
    };
    const start = () => {
      if (document.visibilityState === 'visible') go();
      else document.addEventListener('visibilitychange', onVisible);
    };
    if (document.readyState === 'complete') start(); else window.addEventListener('load', start, { once: true });
    setTimeout(resolve, 4000); // never wait forever
  });
}

function trace(...parts) {
  console.info('[Folio]', ...parts);
}

// =====================================================================
// Bookmarks: expand / collapse all
// =====================================================================
function setAllBookmarks(expand) {
  if (!active) return;
  const pane = $('[data-pane="outline"]', active.sideEl);
  for (const li of $$('li', pane)) if ($('ul', li)) li.classList.toggle('collapsed', !expand);
}

// =====================================================================
// Preferences & session restore
// =====================================================================
let sessionReady = false;
let sessionTimer = null;

function saveSession() {
  if (!api || !sessionReady) return; // don't overwrite the saved session while it is being restored
  settings.session = {
    tabs: tabs.filter((t) => t.path && !t.failed).map((t) => ({ path: t.path, page: t.viewer?.currentPageNumber || t.restorePage || 1 })),
    active: active?.path || null,
  };
  saveSettings();
}
function saveSessionSoon() { clearTimeout(sessionTimer); sessionTimer = setTimeout(saveSession, 800); }

async function restoreSession() {
  const sess = settings.session;
  if (!api || !settings.restoreSession || !sess?.tabs?.length) return;
  const missing = [];
  let activeTab = null;
  for (const { path, page } of sess.tabs) {
    const f = await api.readFile(path);
    if (f.error) { missing.push(f.name); continue; }
    const tab = openDocument(f);
    tab.restorePage = page;
    if (path === sess.active) activeTab = tab;
  }
  renderRecent();
  if (sess.active === null && settings.showHome) activate(null);
  else if (activeTab) activate(activeTab);
  if (missing.length) toast(`Couldn't restore ${missing.length} file${missing.length > 1 ? 's' : ''} (moved or deleted): ${missing.join(', ')}`, 'error', 5000);
}

function initPreferences() {
  const restore = $('#prefRestore');
  const home = $('#prefHome');
  if (!api) { restore.disabled = true; $('#prefRestoreNote').hidden = false; }
  restore.addEventListener('change', () => {
    settings.restoreSession = restore.checked;
    saveSettings();
    saveSession();
    toast(restore.checked ? 'Open tabs will be restored next time you start Folio Reader.' : 'Session restore turned off.', 'ok', 2200);
  });
  home.addEventListener('change', () => {
    if (home.checked) run('show-home');
    else if (tabs.length) closeHome();
    else { home.checked = true; toast('The Home tab stays visible while no documents are open.', 'info', 2400); }
  });
  for (const r of $$('input[name="prefTheme"]')) {
    r.addEventListener('change', () => { settings.theme = r.value; saveSettings(); applyTheme(); });
  }
}

function openPreferences() {
  closeMenus();
  $('#prefRestore').checked = !!settings.restoreSession && !!api;
  $('#prefHome').checked = homeVisible();
  for (const r of $$('input[name="prefTheme"]')) r.checked = r.value === settings.theme;
  $('#prefsDialog').showModal();
}

// Test/automation hook (harmless in production).
window.__folio = { get tabs() { return tabs; }, get active() { return active; }, run, openDocument };

init();
