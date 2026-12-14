# Folio Reader — Architecture

This document explains how Folio Reader works: the processes it runs, how they talk to each other,
how PDFs are parsed and drawn, and how the Windows Explorer thumbnail handler fits in. It ends with
the design lessons learned while fixing real bugs.

- [1. Overview](#1-overview)
- [2. Main process](#2-main-process)
- [3. Preload bridge](#3-preload-bridge)
- [4. Window (renderer)](#4-window-renderer)
- [5. PDF engines (PDF.js workers)](#5-pdf-engines-pdfjs-workers)
- [6. Explorer thumbnail handler](#6-explorer-thumbnail-handler)
- [7. How Windows Explorer asks for thumbnails](#7-how-windows-explorer-asks-for-thumbnails)
- [8. Build and packaging](#8-build-and-packaging)
- [9. Diagnostics](#9-diagnostics)
- [10. Design lessons](#10-design-lessons)

---

## 1. Overview

Folio Reader is an [Electron](https://www.electronjs.org/) desktop app (Chromium + Node.js) that renders
PDFs with Mozilla [PDF.js](https://mozilla.github.io/pdf.js/). Windows Explorer thumbnails come from a
separate native COM component that uses Google's [PDFium](https://pdfium.googlesource.com/pdfium/).

```mermaid
flowchart LR
  subgraph App["Folio Reader app (Electron)"]
    direction LR
    Main["Main process<br/>files, menus, log"]
    Bridge["Bridge<br/>preload.js"]
    Window["Window<br/>tabs, toolbar, viewer"]
    Engines["PDF engines<br/>one PDF.js worker per document"]
    Main <--> Bridge <--> Window
    Window <--> Engines
  end
  subgraph Explorer["Windows Explorer (independent of the app)"]
    direction LR
    Exp["Explorer<br/>asks for icons"] --> Handler["Thumbnail handler<br/>PDFium draws page 1"]
  end
```

| Part | Source | Runs as | Trusted with |
|---|---|---|---|
| Main process | `main.js` | Node.js, one per app | Disk, dialogs, menus, OS integration |
| Bridge | `preload.js` | Isolated world inside the window process | A fixed list of requests to main |
| Window | `src/*` → `dist/` | Sandboxed Chromium page | UI only — no disk, no Node.js |
| PDF engines | `pdfjs-dist` worker | Web Worker per document | Parsing PDF bytes it is handed |
| Thumbnail handler | `thumbnail-handler/` | COM DLL in Explorer's COM Surrogate | Rendering page 1 for Explorer |

The guiding principle: **each part has one job and a narrow interface**. The main process owns
system-level work, the window owns everything visual, and heavy PDF work runs on background threads so
the UI never freezes.

---

## 2. Main process

`main.js` (~450 lines) starts first, lives for the whole session and is the only part with disk access.
It never parses or draws PDFs.

### 2.1 Startup sequence

1. **Single-instance lock** — `app.requestSingleInstanceLock()`. A second launch (e.g. double-clicking a
   PDF while the app is open) forwards its file path to the first instance via `second-instance`, then exits.
2. **Register the `app://` scheme** (privileged: standard, secure, fetch-capable).
3. **Register IPC handlers** — `registerIpc()`.
4. **Build the native menu** — `buildMenu()`.
5. **Log a startup line** — version, Windows build, `argv`.
6. **Queue command-line PDFs** — `pdfArgs(process.argv)` → `pendingFiles`.
7. **Create the window** hidden; show it on `ready-to-show` (no white flash).

### 2.2 Serving the UI: the `app://` scheme

The UI bundle lives inside `resources/app.asar`. Instead of `file://`, main serves it through a private scheme:

```js
protocol.handle('app', async (request) => {
  const target = path.normalize(path.join(DIST, decodeURIComponent(pathname)));
  if (target !== DIST && !target.startsWith(DIST + path.sep)) return 403;   // no ../ escapes
  const body = await fs.readFile(target);
  return new Response(body, { headers: { 'content-type': MIME[ext] } });
});
```

- Module scripts and Web Workers work reliably from a proper scheme (not from `file://`).
- The path check confines the window to the app's own folder.
- **MIME types come from a fixed table**, not the Windows registry (which can report `.js`/`.mjs` as
  `text/plain` and break module workers).

### 2.3 Window security settings

```js
webPreferences: {
  preload: 'preload.js',
  contextIsolation: true,   // page code and bridge code in separate JS worlds
  nodeIntegration: false,   // no Node.js in page code
  sandbox: true,            // OS-level sandbox for the renderer
}
```

Links inside PDFs open in the system browser (`shell.openExternal`); any navigation away from
`app://` is cancelled.

### 2.4 Files and recent documents

| Operation | Behaviour |
|---|---|
| Open | Native file dialog, then read the chosen PDFs |
| Read | Read a PDF by path (Recent, drag-and-drop, double-click) |
| Save / Save As | Write the bytes the window sends; Save As shows a dialog |
| Recent files | `recent.json` in `userData`; missing files pruned; also feeds the Windows jump list and File → Open Recent |

### 2.5 Getting files from Explorer into the window

```
Explorer double-click
 ├─ app not running → path in process.argv → pendingFiles
 │      window loads → invoke('renderer-ready') → main returns pendingFiles
 └─ app running → 2nd instance → 'second-instance' in the 1st
        → sendOpen() → focus window → send('open-path', path)
```

The **renderer-ready handshake** guarantees no file is lost if it arrives before the UI is ready.

### 2.6 Menu

Native `Menu`. Most items send a command string (`'zoom-in'`, `'rotate-cw'`, …) to the window.
Accelerators are displayed but created with `registerAccelerator: false`; the window's keyboard handler
implements them, so each shortcut has one implementation (and works in a plain browser too).

Items that must work even if the window is frozen are **handled entirely in main**:
Help → Open Log File / Open Log Folder, and Window → Reload Window.

### 2.7 IPC surface

| Channel | Main process action |
|---|---|
| `renderer-ready` | Mark window ready; return startup files |
| `open-dialog` | Open dialog + read files |
| `read-file` | Read one PDF |
| `save-file` / `save-as` | Write PDF (dialog for Save As) |
| `get-recent` / `remove-recent` | Recent list |
| `reveal` | Show in Explorer |
| `open-external` | Open link — **http, https, mailto only** |
| `set-title`, `set-fullscreen`, `print`, `confirm` | Window chrome, print dialog, message box |
| `log` | Append a renderer line to `folio.log` |
| `quit-ack` / `confirm-close` | Close handshake (below) |

Every handler validates its input; the bridge only carries requests.

### 2.8 Closing safely

1. Window ✕ → main intercepts `close`, sends `app-quit-request`, starts a **1.5 s timer**.
2. A healthy window replies `quit-ack` immediately, then either closes or asks "Save changes?" and calls `confirm-close`.
3. **No reply in 1.5 s ⇒ the window is frozen** → main logs it and force-closes.

### 2.9 Watchdogs and logging

- `folio.log` in `userData` (rotates at 1 MB): renderer warnings/errors, `[Folio]` trace lines,
  `did-fail-load`, `render-process-gone`, `preload-error`.
- **`unresponsive`** → capture the renderer's JavaScript call stack with
  `webContents.mainFrame.collectJavaScriptCallStack()` (enabled by the
  `DocumentPolicyIncludeJSCallStacksInCrashReports` feature and a `Document-Policy` header on `index.html`),
  then offer *Reload Window / Close / Keep Waiting*.
- **Reload Window** force-restarts a frozen renderer (`forcefullyCrashRenderer()`) before reloading;
  with session restore on, tabs come back.

---

## 3. Preload bridge

`preload.js` (27 lines) is the only door between the untrusted page and the trusted main process.

### 3.1 Where it runs

```
┌──────────────── window process (sandboxed) ────────────────┐
│  Isolated world: preload.js      │  Main world: app.js, PDF.js │
│  can use ipcRenderer             │  ordinary page code         │
│  ──── contextBridge: the only door between the two ────▶    │
└────────────────────────────────────────────────────────────┘
                         │ IPC
                         ▼
                    main process
```

The worlds share the DOM, not JavaScript objects. Page code cannot reach `ipcRenderer` or `require`.

### 3.2 What it exposes

`contextBridge.exposeInMainWorld('folio', {...})` creates `window.folio` with three call styles:

| Style | Examples | Behaviour |
|---|---|---|
| Request/response — `ipcRenderer.invoke` | `readFile`, `saveAs`, `openDialog`, `getRecent` | Returns a promise with main's answer |
| One-way — `ipcRenderer.send` | `quitAck` | Fire-and-forget (used where latency matters) |
| Main → page events — `ipcRenderer.on` | `onMenu`, `onOpenPath` | Main triggers a page callback |

`pathForFile(file)` uses `webUtils.getPathForFile()` (Electron 32+ removed `File.path`) so dropped files
keep their real path.

### 3.3 Rules

- **Never expose `ipcRenderer` itself** — expose named functions bound to one channel each.
- **Validate in main** — the bridge carries; main decides.

### 3.4 Everything crossing the bridge is copied

Objects are structured-cloned between worlds; functions are proxied, and **a proxied callback's return
value is copied back too**. Up to v1.0.5:

```js
api.onOpenPath((p) => openPath(p));   // returned a promise of the whole tab object
```

Electron tried to clone the tab (viewer, DOM nodes, PDF document, worker) across the bridge and the
window froze inside native code — no JS stack, debugger couldn't pause. Fix (both sides):

```js
api.onOpenPath((p) => { openPath(p); });                                   // app.js
onOpenPath: (cb) => { ipcRenderer.on('open-path', (_e, p) => { cb(p); }); } // preload.js
```

**Rule: only plain data crosses the bridge; never return live objects from bridged callbacks.**

### 3.5 Browser fallback

`const api = window.folio || null;` — without Electron the same UI runs as a web page (file picker,
downloads for saving, no session restore). `npm run web` uses this mode.

---

## 4. Window (renderer)

### 4.1 Files

| File | Role |
|---|---|
| `src/index.html` | Shell: tab bar, toolbar, find bar, side panel, document area, Home, dialogs |
| `src/styles.css` | Acrobat-style theme (light/dark CSS variables) + PDF.js viewer CSS |
| `src/app.js` | All behaviour (~1,860 lines, plain JS — no framework) |
| `src/icons.js` | Inline SVG icons (offline) |
| `src/pdfjs-global.js` | Loads PDF.js, sets the worker URL |

`build.mjs` bundles with **esbuild** into `dist/` and inlines all assets, so the app is fully offline.

### 4.2 Each tab is a self-contained object

```js
tab = {
  name, path, size, dirty,
  tabEl,                                   // tab strip button
  container,                               // its own scroll area (hidden when inactive)
  sideEl,                                  // its own thumbnails/bookmarks/attachments
  viewer, eventBus, linkService, findController,   // PDF.js viewer components
  engine, loadingTask, pdf,                // its worker and document
  tool, layout, cover, restorePage,
}
```

`activate(tab)` shows one container, hides the rest and swaps the side panel. Nothing reloads, so each
tab keeps its scroll, zoom, search state and unsaved annotations.

### 4.3 Command pattern

~44 named commands in one table; every input path calls `run(cmd)`:

- toolbar buttons (`data-cmd="zoom-in"`), the native menu (via `onMenu`), the keyboard handler,
  context menu, ⋯ menu and Read-mode floating bar.

`run()` catches errors and shows a toast instead of failing silently.

### 4.4 Page layers (PDF.js `PDFViewer`)

1. **Canvas** — the rendered page.
2. **Text layer** — invisible positioned text for selection, copy and find.
3. **Annotation layer** — links and form fields.
4. **Editor layer** — highlights, text boxes, ink while editing.

Only pages near the viewport are rendered; off-screen pages release their canvases.

Viewer events → UI:

| Event | UI update |
|---|---|
| `pagechanging` | Page box, current thumbnail, session page |
| `scalechanging` | Zoom box ("Fit Width (133%)") |
| `rotationchanging` | Re-render thumbnails |
| `updatefindmatchescount` | "3 of 272" |
| `annotationeditormodechanged` | Highlighted tool button |

### 4.5 Side panel

- **Thumbnails** — placeholders for all pages; each rendered when it scrolls into view
  (`IntersectionObserver`), through a one-at-a-time queue.
- **Bookmarks** — outline tree with Expand all / Collapse all.
- **Attachments** — embedded files, saved via the bridge.

### 4.6 Tab strip

- Labels: first 20 characters + `...` (counted with `Array.from`, safe for CJK).
- Overflow: measure tabs, keep what fits, **always keep the active tab visible**, the rest go in the "⌄ N" menu; re-laid out on resize (`ResizeObserver`, batched to one `requestAnimationFrame`).
- Drag to reorder: swap when the pointer passes a neighbour's midpoint; neighbours slide via a FLIP animation. Keyboard: Ctrl+Shift+PgUp/PgDn.

### 4.7 Saving, printing, modes

- **Save**: `pdf.saveDocument()` in the worker → bytes → bridge → disk. Annotations are standard PDF annotations.
- **Print**: render each page at 150 dpi (`intent: 'print'`, annotations and form values included) into a print-only container, then open the print dialog.
- **Read mode / Full screen**: CSS hides chrome; full screen switches to single-page view.

### 4.8 Persistence

`localStorage`: theme, sidebar width/panel, annotation colours, Home tab visibility, session restore
flag, and the session (open paths, pages, active tab; saved with a 0.8 s debounce on page changes).

---

## 5. PDF engines (PDF.js workers)

### 5.1 Split of responsibilities

| | Display layer (`pdf.mjs`, window thread) | Core (`pdf.worker.min.mjs`, Web Worker) |
|---|---|---|
| Owns | Canvas, screen, input | The PDF bytes |
| Does | Requests pages, paints, loads fonts into the browser | Parses xref/objects, decompresses, converts fonts, decodes images, extracts text |
| Produces | Pixels | **Operator lists** (drawing instructions) |

```
window                                       worker
getDocument(bytes)  ── transfer bytes ──▶   read trailer/xref, catalog, page tree
                    ◀── numPages, info ──
page.render()       ──────────────────▶     content streams, images, fonts → operator list
                    ◀── ops + fonts + images (chunked)
paint onto canvas
getTextContent()    ──────────────────▶     text runs + positions (text layer, Find)
```

Painting the operator list happens on the window thread, but only for visible pages.

### 5.2 What the worker handles

- Structure: xref (rebuilt by scanning if damaged), objects, page tree, outline, attachments, AcroForm.
- Fonts: embedded fonts converted for the browser; `standard_fonts/` for non-embedded base fonts.
- **CJK text**: CMaps in `cmaps/` map character codes to Unicode.
- Images: JPEG, JPEG 2000 and JBIG2 via WebAssembly (`wasm/`); colour profiles via `iccs/`.
- Encryption (after password); **PDF JavaScript is never executed** (`isEvalSupported: false`).
- Saving: writes annotations and form values into a new PDF.

### 5.3 Engine lifecycle in Folio

```js
function createEngine(kind) {
  const url = kind === 'classic' ? 'pdf.worker.classic.js' : 'pdf.worker.min.mjs';
  const webWorker = kind === 'classic' ? new Worker(url) : new Worker(url, { type: 'module' });
  const pdfWorker = new pdfjsLib.PDFWorker({ port: webWorker });
  return { kind, webWorker, pdfWorker, destroy() { pdfWorker.destroy(); webWorker.terminate(); } };
}
```

- **One worker per document.** Folio creates it (rather than letting PDF.js) to see start-up failures
  and to control its lifetime; closing a tab terminates exactly that worker.
- `getDocument({ data, worker, cMapUrl, standardFontDataUrl, wasmUrl, iccUrl, isEvalSupported: false })`.
- `data` is **transferred** (zero-copy, detaches the buffer), so a spare copy is kept until the document
  opens, then freed.

### 5.4 Watchdog and backup engine

```js
const ENGINE_ATTEMPTS = [
  { kind: 'module',  timeout: 15000 },
  { kind: 'classic', timeout: 45000 },   // same PDF.js core, bundled as a classic (IIFE) script
];
```

Each attempt resolves on success, fails fast on the worker's `error` event, or times out. After both
fail, the tab shows an error with **Try again**. A password prompt pauses the timer.

### 5.5 Rejected designs

- **One shared worker for all tabs** — in PDF.js, destroying a loading task destroys the worker wrapper
  for its port, so closing any tab cut off the others.
- **Main-thread fallback** (`globalThis.pdfjsWorker`) — "always works" but a large book freezes the UI.
  Removed; both attempts use real workers.

### 5.6 Trade-offs

Each worker costs tens of MB, in exchange for isolation and a responsive UI. Opening a document reads
only its structure; pages are parsed as they approach the viewport.

---

## 6. Explorer thumbnail handler

`thumbnail-handler/` builds `folio-thumbnails.dll` (~115 KB), a COM in-process server implementing
`IInitializeWithStream` + `IThumbnailProvider`. It renders page 1 with `pdfium.dll` (from
[pdfium-binaries](https://github.com/bblanchon/pdfium-binaries)). Folio Reader does not need to be running.

### 6.1 Why native

Explorer loads COM components, not apps. Electron can't produce one, and embedding a JavaScript engine
in every thumbnail process would be heavy. The DLL is C++ built with **MinGW-w64**, statically linked,
depending only on Windows system DLLs.

### 6.2 Registration

```
<Root>\Software\Classes\.pdf\ShellEx\{E357FCCD-A995-4576-B01F-234630154E96}
    (Default) = {36DC0A6E-5BE7-4FCA-9630-99EF00B36684}          ; IThumbnailProvider → Folio
<Root>\Software\Classes\FolioReader.PDF\ShellEx\{E357FCCD-…}     ; same, on Folio's ProgID
<Root>\Software\Classes\CLSID\{36DC0A6E-5BE7-4FCA-9630-99EF00B36684}\InprocServer32
    (Default)      = <install dir>\resources\thumbnails\folio-thumbnails.dll
    ThreadingModel = Apartment
```

| Installer | Root | Notes |
|---|---|---|
| Setup.exe (NSIS) | `HKCU` | Optional component "PDF thumbnails in File Explorer"; must use `SetRegView 64` (see §10) |
| MSI | `HKLM` | Per-machine |
| `regsvr32 folio-thumbnails.dll` | `HKCU` | Manual registration (`DllRegisterServer`) |

### 6.3 Request lifecycle

1. `DllGetClassObject(CLSID)` → class factory.
2. `CreateInstance()` → `ThumbnailProvider`.
3. `Initialize(IStream)` → keep the stream; read its size with `Stat`. **The file is not read here.**
4. `GetThumbnail(cx)` → render → return a 32-bpp top-down DIB section (`WTSAT_RGB`).
5. `Release()`.

Failures return an error HRESULT and Explorer shows the normal icon.

### 6.4 Inside the DLL

- **PDFium loading**: on first use, `LoadLibraryExW(<own folder>\pdfium.dll, LOAD_WITH_ALTERED_SEARCH_PATH)` — full path, no DLL search-order surprises — then `FPDF_InitLibrary()` once.
- **Serialisation**: PDFium isn't thread-safe → one `CRITICAL_SECTION` around rendering.
- **Streaming reads** — `FPDF_LoadCustomDocument` with a random-access callback:

  ```c
  static int ReadBlock(void* param, unsigned long pos, unsigned char* buf, unsigned long size) {
    IStream* s = (IStream*)param;
    s->Seek(pos, STREAM_SEEK_SET);   // jump to what PDFium asked for
    s->Read(buf, size, &got);         // read only that
  }
  ```

  PDFium reads the trailer/xref and page 1's objects only. A 700 MB test file needed a few KB
  (~0.5 s, 32 MB peak). Fallback for streams without a size: buffer up to 512 MB. Limit: 4 GB
  (`unsigned long` is 32-bit on Windows).

- **Rendering** (`thumb_core.c`, shared with the Linux test harness):
  page size in points (PDFium applies `/Rotate`) → scale to fit `cx × cx` (max 2560) → white fill →
  `FPDF_RenderPageBitmap(..., FPDF_ANNOT)` (saved highlights/ink/forms appear) → force alpha = 255.

### 6.5 Safe upgrade and uninstall

A loaded DLL can't be overwritten but can be renamed. The installer renames old DLLs to `.old`,
installs the new ones, and deletes `.old` now or at reboot. Uninstall removes the `.pdf` ShellEx entry
**only if it still points to Folio's CLSID**.

### 6.6 Testing

- `test_render.c` runs the same `thumb_core.c` against Linux `libpdfium.so` (`STREAM=1` for streaming
  mode): portrait/landscape/rotated, CJK, saved annotations, locked/damaged/non-PDF, 700 MB file.
- `FolioThumbCheck.exe` diagnoses a Windows PC: Explorer settings, handler lookup order, the DLL,
  a direct handler call (saves `folio-thumb-test.bmp`), PDFium on its own, and Windows' own fresh
  thumbnail extraction. Report: `FolioThumbCheck.txt` on the Desktop.

---

## 7. How Windows Explorer asks for thumbnails

Explorer never draws thumbnails itself. It asks the **Windows thumbnail cache**, which either returns a
stored image or calls the handler registered for the file type.

```mermaid
sequenceDiagram
  participant V as Explorer view
  participant C as Thumbnail cache
  participant S as COM Surrogate (dllhost.exe)
  participant H as Folio handler
  V->>C: GetImage(item, size)  (IShellItemImageFactory)
  alt cached and file unchanged
    C-->>V: stored bitmap
  else not cached / file changed
    C->>C: find handler (ProgID → .pdf → SystemFileAssociations)
    C->>S: create handler out of process
    S->>H: Initialize(IStream)
    S->>H: GetThumbnail(cx)
    H-->>S: HBITMAP
    S-->>C: bitmap
    C->>C: store in thumbcache_*.db
    C-->>V: bitmap
  end
  Note over V: Shows the file-type icon until the thumbnail arrives
```

1. **The view requests images for visible items** — in Large/Extra-large icon views, Details/Content with
   previews, etc. Unless "Always show icons, never thumbnails" or a `DisableThumbnails` policy is on.
2. **Cache lookup** — thumbnails live in `%LOCALAPPDATA%\Microsoft\Windows\Explorer\thumbcache_*.db`,
   one database per size bucket. An entry is reused while the file is unchanged; editing the file
   (new modified time) triggers a fresh extraction.
3. **Handler lookup** — Explorer checks the file's default ProgID, then the extension
   (`.pdf\ShellEx\{E357FCCD-…}`), then `SystemFileAssociations\.pdf`. The first registered
   `IThumbnailProvider` wins.
4. **Isolation** — by default the handler runs in a **COM Surrogate** (`dllhost.exe`), not inside
   Explorer, so a faulty handler costs a thumbnail, not Explorer.
5. **Initialisation** — handlers receive the file through `IInitializeWithStream` (Microsoft's
   recommended interface: it works with isolation and with items that aren't plain files on disk).
6. **Extraction** — `GetThumbnail(cx)`, where `cx` is the requested square size; the handler returns a
   bitmap no larger than `cx` on its longest side, plus its alpha type.
7. **Store and display** — the result is cached and drawn; Explorer may add a frame or a small app icon
   overlay depending on the file type's registration.

Common reasons a thumbnail doesn't appear:

| Cause | Check / fix |
|---|---|
| "Always show icons, never thumbnails" | Folder Options → View |
| Thumbnails disabled by policy | `DisableThumbnails` (HKCU/HKLM Policies\Explorer) |
| Another program's handler registered first | `FolioThumbCheck` section [2] |
| Handler not registered (e.g. 32-bit registry view) | `0x80040154` — see §10 |
| Handler fails (too large, damaged, encrypted) | `FolioThumbCheck` sections [4]–[5] |
| OneDrive "online-only" files | Windows skips thumbnails for files not on disk |
| Stale cache | Disk Cleanup → Thumbnails, or restart Explorer |

---

## 8. Build and packaging

| Command | Output |
|---|---|
| `npm start` | Bundle `dist/`, run Electron |
| `npm run web` | Serve `dist/` in a browser (no Electron) |
| `npx electron-builder --win dir --x64` | `release/win-unpacked/` (includes `resources/thumbnails/`) |
| `makensis installer/folio-reader.nsi` | `Folio Reader Setup <ver>.exe` (per-user) |
| `wixl … folio-reader.wxs files.wxs` + `add_short_names.py` | `Folio Reader <ver>.msi` (per-machine) |
| `PDFIUM_DIR=… thumbnail-handler/build.sh` | `folio-thumbnails.dll` (+ copies `pdfium.dll`) |

Notes:

- Installers are built on Linux with NSIS and msitools (`wixl`). `wixl` ignores `ShortName`, so
  `add_short_names.py` writes 8.3 names into the File/Directory/Shortcut tables. The MSI has no UI
  (installs silently).
- Executables are not code-signed; SmartScreen shows "More info → Run anyway".
- The exe icon and version info are stamped with `resedit` (no Wine needed).

---

## 9. Diagnostics

| Tool | Where | What it shows |
|---|---|---|
| `folio.log` | `%APPDATA%\Folio Reader\` — Help → Open Log File | Startup argv, file reads, `[Folio]` engine trace, renderer errors, unresponsive events with JS stack |
| DevTools | View → Toggle Developer Tools | Console/network for the window |
| `FolioThumbCheck.exe` | `thumbnail-handler/dist/` | Explorer thumbnail pipeline report |

---

## 10. Design lessons

Every serious bug sat **at a boundary between components**, not inside one.

| Symptom | Root cause | Fix | Lesson |
|---|---|---|---|
| Window froze when opening a 2nd PDF from Explorer | Bridged callback returned the tab object; Electron tried to clone it across `contextBridge` | Callbacks return nothing (§3.4) | Only plain data crosses a trust boundary |
| Closing a tab broke other tabs | Shared PDF.js worker port; destroying one task destroyed the shared wrapper | One worker per document (§5.5) | Follow the library's ownership model |
| Large PDFs froze the UI | Main-thread fallback for PDF.js | Removed; two worker attempts + error UI | A fallback must not be worse than failure |
| App couldn't be closed when frozen | Close, Open Log and Reload depended on the renderer | 1.5 s close handshake; main-only menu items (§2.8) | Supervisors must not depend on what they supervise |
| Explorer: `0x80040154` class not registered | 32-bit NSIS wrote `HKCU\Software\Classes\CLSID` → redirected to `Wow6432Node` | `SetRegView 64` | Know the registry views on 64-bit Windows |
| Explorer: `0x8007000E` out of memory | Handler buffered whole files, rejected >512 MB | Stream with `FPDF_LoadCustomDocument` (§6.4) | Read only what you need |
| MSI rejected/opaque | `wixl` omitted 8.3 short names | `add_short_names.py` | Verify generated artefacts against the spec |

General practice that came out of this:

1. **Reproduce before fixing.** Guessing produced several releases that didn't address the real cause;
   reproducing the exact steps found it in one pass.
2. **Instrument boundaries.** Logs at every hand-off (argv → read → engine → loaded) turned an opaque
   hang into a single missing log line.
3. **Ship diagnostics with features** that can't be tested in the development environment.
