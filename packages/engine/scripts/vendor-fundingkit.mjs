#!/usr/bin/env node
/**
 * Rebuild the vendored fundingkit WASM from a pinned commit and rewrite PIN.json.
 *
 *   node packages/engine/scripts/vendor-fundingkit.mjs [--commit <sha>] [--source <fundingkit checkout>] [--out <dir>]
 *
 * Needs git, a Rust toolchain with the wasm32-unknown-unknown target, and wasm-pack.
 * Without --commit the commit in PIN.json is rebuilt. Without --out the vendored
 * directory is overwritten. See packages/engine/vendor/fundingkit-wasm/README.md.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const VENDOR = resolve(dirname(fileURLToPath(import.meta.url)), '../vendor/fundingkit-wasm');
const REPO = 'https://github.com/Xtley001/fundingkit.git';
const HASHED = ['fundingkit_wasm.js', 'fundingkit_wasm.d.ts', 'fundingkit_wasm_bg.wasm', 'package.json'];

const args = process.argv.slice(2);
const opt = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const pinPath = join(VENDOR, 'PIN.json');
const commit = opt('--commit') ?? JSON.parse(readFileSync(pinPath, 'utf8')).commit;
if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('Pin a full 40-character commit SHA, not ' + commit);
const out = resolve(opt('--out') ?? VENDOR);
const run = (cmd, argv, cwd) => execFileSync(cmd, argv, { cwd, stdio: ['ignore', 'pipe', 'inherit'], shell: process.platform === 'win32' }).toString().trim();

const work = mkdtempSync(join(tmpdir(), 'fundingkit-vendor-'));
try {
  const src = join(work, 'fundingkit');
  const from = opt('--source') ?? REPO;
  run('git', ['clone', '--quiet', '--no-checkout', from, src]);
  run('git', ['-c', 'advice.detachedHead=false', 'checkout', '--quiet', commit], src);
  if (run('git', ['rev-parse', 'HEAD'], src) !== commit) throw new Error('Checkout did not land on ' + commit);
  run('wasm-pack', ['build', 'bindings/wasm', '--target', 'nodejs', '--release', '--out-dir', join(work, 'pkg')], src);
  mkdirSync(out, { recursive: true });
  for (const f of ['fundingkit_wasm.js', 'fundingkit_wasm.d.ts', 'fundingkit_wasm_bg.wasm'])
    copyFileSync(join(work, 'pkg', f), join(out, f));
  for (const f of ['LICENSE-MIT', 'LICENSE-APACHE']) if (existsSync(join(src, f))) copyFileSync(join(src, f), join(out, f));
  // The engine package is "type": "module"; the generated loader is CommonJS.
  const pkg = JSON.parse(readFileSync(join(work, 'pkg', 'package.json'), 'utf8'));
  writeFileSync(join(out, 'package.json'), JSON.stringify({ name: pkg.name, version: pkg.version, license: pkg.license,
    type: 'commonjs', main: 'fundingkit_wasm.js', types: 'fundingkit_wasm.d.ts' }, null, 2) + '\n');
  const files = Object.fromEntries(HASHED.map(f => [f, createHash('sha256').update(readFileSync(join(out, f))).digest('hex')]));
  const pin = { repo: 'github.com/Xtley001/fundingkit', commit,
    built: { rustc: run('rustc', ['--version']), wasmPack: run('wasm-pack', ['--version']) }, files };
  writeFileSync(join(out, 'PIN.json'), JSON.stringify(pin, null, 2) + '\n');
  console.log(`Vendored fundingkit ${commit} into ${out}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
