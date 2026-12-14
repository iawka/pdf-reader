// pdf_viewer.mjs reads the core library from globalThis.pdfjsLib, so this module
// must be imported before it.
import * as pdfjsLib from 'pdfjs-dist';

globalThis.pdfjsLib = pdfjsLib;
pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('pdf.worker.min.mjs', document.baseURI).href;

export default pdfjsLib;
