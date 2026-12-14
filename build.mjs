// Bundles the renderer into dist/ and copies the PDF.js runtime assets next to it.
import * as esbuild from 'esbuild';
import { cp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';

const watch = process.argv.includes('--watch');
const root = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const dist = path.join(root, 'dist');
const pdfjs = path.join(root, 'node_modules', 'pdfjs-dist');

await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });

const common = {
  bundle: true,
  logLevel: 'info',
  minify: !watch,
  sourcemap: watch ? 'inline' : false,
  target: ['chrome120'],
  loader: { '.svg': 'dataurl', '.gif': 'dataurl', '.png': 'dataurl' },
};

const builds = [
  { ...common, entryPoints: [path.join(root, 'src', 'app.js')], outfile: path.join(dist, 'app.js'), format: 'esm', platform: 'browser' },
  { ...common, entryPoints: [path.join(root, 'src', 'styles.css')], outfile: path.join(dist, 'app.css') },
  // Classic (non-module) build of the PDF.js worker, used as a fallback engine.
  {
    ...common,
    sourcemap: false,
    entryPoints: [path.join(pdfjs, 'build', 'pdf.worker.mjs')],
    outfile: path.join(dist, 'pdf.worker.classic.js'),
    format: 'iife',
    define: { 'import.meta.url': 'self.location.href' },
  },
];

await cp(path.join(root, 'src', 'index.html'), path.join(dist, 'index.html'));
await cp(path.join(pdfjs, 'build', 'pdf.worker.min.mjs'), path.join(dist, 'pdf.worker.min.mjs'));
for (const dir of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) {
  await cp(path.join(pdfjs, dir), path.join(dist, dir), { recursive: true });
}
await cp(path.join(pdfjs, 'web', 'images'), path.join(dist, 'images'), { recursive: true });

if (watch) {
  for (const b of builds) await (await esbuild.context(b)).watch();
  console.log('Watching src/ for changes…');
} else {
  await Promise.all(builds.map((b) => esbuild.build(b)));
}
