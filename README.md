# Folio Reader

A desktop PDF reader with an Acrobat Reader–style interface. It's built with **Electron** and **Mozilla PDF.js 5**, and it works fully offline.

For how the app works inside (processes, bridge, PDF engines, Explorer thumbnails) and the design lessons learned, see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Quick start

```bash
npm install        # downloads Electron, PDF.js, esbuild, electron-builder
npm start          # bundles the UI into dist/ and launches the app
```

To open a file from the command line, run `npx electron . path/to/file.pdf`.

To build an installer for your operating system, run one of these:

```bash
npm run dist:win     # Windows .exe (NSIS installer)
npm run dist:mac     # macOS .dmg   (must be run on a Mac)
npm run dist:linux   # AppImage + .deb
```

Installers are written to `release/`. The installer registers Folio Reader as a viewer for `.pdf` files, so it shows up under "Open with".

### Building the Windows installers yourself

`installer/` contains the installer sources:

- `folio-reader.nsi`: the Setup.exe. It installs for the current user only, so it needs no admin rights. It adds a Start menu shortcut, an optional desktop shortcut, an "Open with" entry for PDFs, and an uninstaller.
- `folio-reader.wxs` + `gen_files_wxs.py`: the .msi. It installs for everyone on the machine (needs admin), which is what IT departments use with Intune or Group Policy.

Building them takes three steps:

```bash
# 1. Package the app for Windows (creates release/win-unpacked)
npx electron-builder --win dir --x64

# 2. Setup.exe (needs NSIS: makensis on Windows or Linux)
cd installer && makensis -DSRC=../release/win-unpacked folio-reader.nsi

# 3. MSI (wixl from msitools on Linux; or WiX 3 candle/light on Windows)
python3 gen_files_wxs.py ../release/win-unpacked > files.wxs
wixl -a x64 -D SourceDir=../release/win-unpacked folio-reader.wxs files.wxs -o "../release/Folio Reader 1.0.10.msi"
python3 add_short_names.py files.wxs folio-reader.wxs "../release/Folio Reader 1.0.10.msi"   # wixl omits 8.3 names
```

On Windows, `npm run dist:win` alone also produces an NSIS Setup.exe through electron-builder.

The installers are not code-signed, so Windows SmartScreen will warn the first time you run one. Click **More info → Run anyway**. To remove the warning, sign them with a code-signing certificate.

## Features

| Area | What you get |
|---|---|
| **Layout** | Home tab with recent files, one tab per document, toolbar, left navigation rail, grey canvas, light and dark themes |
| **Navigation** | Page thumbnails, bookmarks (outline) with Expand all / Collapse all, attachments, page box (`3 / 12`), go to page, internal and external links |
| **View** | Zoom in/out, Ctrl + mouse-wheel zoom, Automatic / Fit Page / Fit Width / Actual Size, rotate, Single Page / Scrolling / Two Page / Two Page Scrolling, cover page option |
| **Modes** | Read Mode (Ctrl+H) hides the toolbars. Full Screen (Ctrl+L) runs as a presentation: click or press the arrow keys to turn pages |
| **Find** | Find bar with match count, previous/next, match case, whole words, highlight all |
| **Comment** | Highlight text, add text boxes, freehand drawing, a colour picker for each tool, a floating "Highlight" button on selected text, undo/redo |
| **Forms** | Fill in AcroForm fields. The values are saved into the PDF |
| **Save** | Save (overwrites the file in place) and Save As. Annotations are written as standard PDF annotations, so Acrobat and other readers can see them |
| **Print** | Renders every page at 150 dpi, including annotations and form values, then opens the system print dialog |
| **Preferences** | Ctrl+K or the gear button on the toolbar: restore the last session's tabs (and pages) at startup, show/hide the Home tab, light/dark theme |
| **Other** | Password-protected PDFs, Document Properties dialog, Chinese/Japanese/Korean text (cMaps bundled), drag-and-drop, right-click menu, only one window open at a time (a second launch opens its file as a new tab), unsaved-changes prompts |

## PDF thumbnails in File Explorer (Windows)

`thumbnail-handler/` contains a small Windows Explorer thumbnail handler (a COM DLL implementing
`IThumbnailProvider`). It renders page 1 of each PDF with **PDFium**, the PDF engine used in Chrome,
including saved highlights, drawings and form values. PDFium reads only the parts of the file it needs, so a 1 GB textbook
takes a few MB of memory. Both installers register it for `.pdf` files.
In Setup.exe it's an optional component, "PDF thumbnails in File Explorer", ticked by default.

- Explorer runs thumbnail handlers in a separate helper process (COM Surrogate). If a PDF can't
  be rendered (for example, it's damaged or password-protected), Explorer shows the normal icon.
- Thumbnails Windows already cached for older files may only appear after you clear them:
  **Disk Cleanup → Thumbnails**, or just open the folder again later.
- Rebuild the DLL with MinGW-w64: `PDFIUM_DIR=<pdfium-win-x64> thumbnail-handler/build.sh`
  (prebuilt copies are in `thumbnail-handler/dist`, and electron-builder copies them to `resources/thumbnails`).
- `thumbnail-handler/test_render.c` exercises the same rendering code on Linux, using `libpdfium.so` (set `STREAM=1` for streaming mode).
- `FolioThumbCheck.exe` (in `thumbnail-handler/dist`) diagnoses a PC where thumbnails don't appear: drag a PDF onto it.
- PDFium binaries: https://github.com/bblanchon/pdfium-binaries (BSD-3-Clause / Apache-2.0; see `PDFIUM-LICENSE.txt`).

## Keyboard shortcuts

Press **F1** in the app to see the full list. The main ones:

| Keys | Action |
|---|---|
| Ctrl+O / Ctrl+S / Ctrl+Shift+S / Ctrl+P | Open / Save / Save As / Print |
| Ctrl+W, Ctrl+Tab | Close tab, switch tab |
| Drag a tab, or Ctrl+Shift+PgUp / PgDn | Move tab left / right |
| Ctrl+F, F3 / Shift+F3 | Find, next / previous match |
| ← → Home End, Ctrl+Shift+N | Page navigation, go to page |
| Ctrl+= / Ctrl+- / Ctrl+0 / Ctrl+1 / Ctrl+2 | Zoom in / out / fit page / actual size / fit width |
| Ctrl+Shift+= / Ctrl+Shift+- | Rotate clockwise / counterclockwise |
| F4, Ctrl+H, Ctrl+L | Navigation pane, Read Mode, Full Screen |
| V H U T D | Select, Hand, Highlight, Text, Draw tools |
| Ctrl+D | Document Properties |
| Ctrl+K | Preferences |

On macOS, use ⌘ instead of Ctrl.

## Project layout

```
main.js        Electron main process: window, native menu, file dialogs, recent files,
               app:// protocol, single-instance + "open with" handling
preload.js     The small, explicit IPC bridge (contextIsolation + sandbox on)
src/
  index.html   App shell and dialogs
  app.js       Renderer: tabs, viewer wiring, tools, find, print, save, keyboard
  styles.css   Acrobat-style theme (light/dark) + PDF.js viewer CSS
  icons.js     Inline SVG icon set
  pdfjs-global.js  Exposes pdfjsLib for PDF.js's viewer components
build.mjs      esbuild bundle → dist/, and copies the PDF.js worker, cMaps, fonts, wasm
assets/icon.png
```

The UI also runs in a normal browser: run `npm run web`, then open the printed URL. Without Electron it uses the browser's file picker and saves by downloading the file.

## Notes

- Security: `contextIsolation`, `sandbox` and a strict CSP are on. PDF JavaScript is not run (`isEvalSupported: false`). Links in documents open in your default browser.
- Recent files are kept in Electron's `userData` folder (`recent.json`).
- A diagnostic log is written to `folio.log` in the same folder (Windows: `%APPDATA%\Folio Reader\folio.log`). Open it with **Help → Open Log File**.
- Thumbnails show a page as it was when the thumbnail was drawn. They don't update when you add a new annotation.
- PDF.js is © Mozilla, under the Apache-2.0 licence.
