// Build a self-contained offline check. No production entry point imports this.
// node tools/browser-rehearsal.mjs <wasm-pack --target web output> <output.html>
import { build } from 'esbuild';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [dir, out] = process.argv.slice(2);
if (!dir || !out) throw Error('Expected the web WASM directory and an HTML output path');
const bundle = await build({
  entryPoints: [fileURLToPath(new URL('./browser-rehearsal.ts', import.meta.url))],
  alias: { 'candidate-wasm': resolve(dir, 'fundingkit_wasm.js') },
  define: { WASM_BYTES: JSON.stringify(readFileSync(join(dir,'fundingkit_wasm_bg.wasm')).toString('base64')) },
  write: false, bundle: true, format: 'esm', platform: 'browser', minify: true,
});
writeFileSync(out, `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'unsafe-inline'">
<title>Osprey browser checks</title>
<style>body{margin:8vw auto;padding:0 6vw;max-width:50rem;font:18px/1.6 system-ui;color:#163046}h1{line-height:1.2}small{color:#4b6373}pre{white-space:pre-wrap}</style>
<small>OSPREY / FUNDINGKIT 0.1.0</small><h1>Browser calculation checks</h1>
<pre id="result">Running offline…</pre>
<p>Checks use synthetic hourly rates and fees. No account access or market connection is required.</p>
<script type="module">${bundle.outputFiles[0].text.replace(/<\/script/gi,'<\\/script')}</script>`);
