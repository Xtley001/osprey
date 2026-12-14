# Vendored fundingkit (WASM build)

Osprey's shadow mode (`packages/engine/src/shadow/`) compares every engine decision with
[fundingkit](https://github.com/Xtley001/fundingkit). fundingkit is not on npm yet, so this
directory holds the `wasm-pack --target nodejs` build of its WASM binding from one pinned commit.

- **The pin lives in one place:** `PIN.json` (`commit`, toolchain used, SHA-256 of each file).
  `test/shadow.load.test.ts` fails if a file no longer matches its hash.
- **Why WASM:** it is plain JavaScript + a `.wasm` file. It runs on every OS and in the Docker
  image with no Rust toolchain and no native addon. The live decision path never imports it;
  if it fails to load, Osprey logs one warning and runs without shadow records.
- **Why vendored:** Osprey's CI, Docker build and Vercel deploy need no Rust toolchain. The
  `fundingkit pin` workflow (`.github/workflows/fundingkit-pin.yml`) rebuilds the pinned commit
  from source and runs the shadow tests against that fresh build, so the vendored files cannot
  drift from the source they claim to be.

## Bump the pin

```bash
# needs git, Rust with the wasm32-unknown-unknown target, and wasm-pack
node packages/engine/scripts/vendor-fundingkit.mjs --commit <40-char fundingkit SHA>
npm test --workspace=packages/engine
```

Then commit the changed files together with `PIN.json`, and run the shadow report over the
recorded scenarios (`npm run shadow:check --workspace=packages/server`) before merging: a new
fundingkit version can change a result, and every changed result needs an explanation.

When fundingkit 0.1.0 is on npm, replace this directory with the `fundingkit` dependency.

License: fundingkit is MIT OR Apache-2.0 (`LICENSE-MIT`, `LICENSE-APACHE`).
