#!/usr/bin/env node
import 'tsx/esm';
// Testnet mode points every venue URL at testnet before the engine reads its
// constants. Live mode is refused by the CLI in this release.
if (process.env.OSPREY_MODE === 'testnet') process.env.VITE_ENABLE_TESTNET = 'true';
const { main } = await import('../src/cli.ts');
await main(process.argv.slice(2));
