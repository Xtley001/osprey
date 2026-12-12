# Security review brief: executor and key handling (PLAN H.4)

This brief is for an **external reviewer**. Live caps must not be raised above the $200 canary limit (`OSPREY_LIVE_CAP_OVERRIDE=1`) until this review is done and its findings are fixed. The scope is the headless runner's order path and how it handles the agent key. The attended browser mode is listed as a secondary surface.

## What the system does

Osprey runs a funding-rate carry on Hyperliquid: it shorts a perp and holds the same coin quantity of the spot token, so it collects funding while staying delta-neutral. The headless runner (`packages/server`) runs a cycle every 30 seconds:

1. Read prices and funding.
2. Read the account from the venue.
3. Reconcile balances.
4. Repair hedges.
5. Run the strategy.
6. Place orders through a capped executor.

| Mode | Venue | Orders | Gate |
|---|---|---|---|
| `paper` (default) | public mainnet market data | simulated in-process | none |
| `testnet` | Hyperliquid testnet | real, signed testnet orders | caps + `verify-testnet` results in the state DB |
| `live` | Hyperliquid mainnet | real funds | caps ≤ `OSPREY_LIVE_CAP_USD` (≤ $200 unless overridden) + a passing soak report + a typed confirmation on a TTY; starts disarmed |

## Assets

1. **Funds in the trading account.** Agent keys cannot withdraw. They can still lose money through bad trades, oversized trades, naked exposure or liquidation.
2. **The agent private key** (`OSPREY_AGENT_PRIVATE_KEY`). It can trade the account until the agent is revoked or expires.
3. **Runner control** (arm, enable, disable, acknowledge, configure) through the HTTP API.
4. **Integrity of the runner's state** (`OSPREY_STATE`, SQLite): positions, ledger baseline, verifications, soak counters.

## Trust boundaries and threat model

| # | Threat | Intended control | Where |
|---|---|---|---|
| T1 | Key disclosure via disk, logs, state DB, crash dumps or child processes | The key is read from env once, then deleted from `process.env`. It is held only as an `ethers.Wallet`, never serialized, and never in the state, events or logs. Docs say to load it from the OS keychain. | `packages/server/src/cli.ts` (`venueCredentials`), `packages/engine/src/signing.ts` |
| T2 | Using the account key instead of an agent key | Live run, watch and both guard command names reject a signer matching the account and require a current approval via `extraAgents` at startup. | `packages/server/src/cli.ts`, `packages/server/src/verifyTestnet.ts` (`checkAgent`, `requireApprovedAgent`), `packages/server/src/testnetGuard.ts` |
| T3 | Signatures that sign the wrong thing or for the wrong network | L1 actions are signed with `@nktkas/hyperliquid/signing` `signL1Action`: msgpack action hash, phantom agent with source `a` on mainnet and `b` on testnet. The fake venue recovers and checks the signer. Testnet is detected from the flag or the URL, and live refuses testnet endpoints (and vice versa). | `packages/engine/src/api/hyperliquid.ts` (`signL1`, `signAndPost`, `HL_IS_TESTNET`) |
| T4 | Replay or nonce misuse | A monotonic nonce per signer. After a nonce rejection (the action was not applied), it re-signs with a later nonce, up to 4 times. | `NonceSource` in `packages/engine/src/api/marketMetadata.ts`, `signAndPost` |
| T5 | Oversized or runaway orders from a strategy bug, a bad price or a loop | `CappedExchange` refuses before signing: per-position notional, total notional, a long perp, a perp buy larger than the short, a spot buy beyond the short, and more than N orders per minute. Caps have no defaults. Live caps must be ≤ the live cap. Entries are also sized under the caps, and taker orders are bounded by a slippage limit. | `packages/server/src/live.ts`, `packages/server/src/liveGate.ts`, `packages/engine/src/exec/executor.ts` |
| T6 | Naked exposure after a partial fill, crash or venue error | Two-leg entry and exit with confirmed fills (`orderStatus`). Hedge repair only ever reduces the larger leg. Positions are re-read from the venue every cycle. A dead-man switch (`scheduleCancel`) is anchored to the runner heartbeat. A separate watchdog process can flatten. | `executor.ts` (`enterPosition`, `exitPosition`, `reconcileHedge`, `reducePosition`), `testnetGuard.ts`, `runner.ts` (`watchdog`) |
| T7 | Silent loss: balances changing without the runner noticing (wrong fee, wrong funding sign, a manual trade, a hijacked agent) | Every balance change must be explained by a venue record: fills, funding, transfers. An unexplained difference, an unknown record type, an untracked position or an outside hedge change emits `RECONCILE_MISMATCH` and blocks entries until acknowledged. Mismatches are recorded permanently for the soak report. | `live.ts` (`reconcileLedger`), `runner.ts` (`liveCycle`) |
| T8 | Wrong funding sign or wrong hedge asset | `verify-testnet` measures the cumFunding sign against the account's own funding records and checks the alias table by price. The runner never trades a pair whose spot is more than 5% from the perp. | `verifyTestnet.ts`, `runner.ts` |
| T9 | Unauthorized control of the runner | It binds to loopback by default. A non-loopback bind requires `OSPREY_API_KEY`, compared with `timingSafeEqual`. Enable requires an armed runner and a fresh heartbeat. Live starts disarmed, and arming and enabling are separate requests. | `packages/server/src/plugins/auth.ts`, `routes/engine.ts`, `runner.ts` (`control`) |
| T10 | Tampering with the state DB or the soak report | The state file is bound to one mode and one account. The live gate re-derives every soak criterion from the report's numbers and checks the sign constant and age. The report is **not signed**: an operator can forge one. This is a trust-the-operator control, not a security boundary. | `runner.ts` constructor, `liveGate.ts` (`checkSoakReport`) |
| T11 | Supply chain: a malicious dependency in the signing path | Pinned lockfile. The signing path is `@nktkas/hyperliquid` (with `@noble/hashes`, its own msgpack encoder) and `ethers`. | `package-lock.json` |
| T12 | Browser key theft (attended mode only) | The agent key is encrypted in `localStorage` (AES-GCM, PBKDF2 600k), and the hosted site has a CSP. XSS on the origin still means key theft while it is unlocked. | `apps/web/src/api/signing.ts`, `apps/web/vercel.json` |

**Out of scope:** Hyperliquid itself, the host OS and its keychain, a compromised operator machine, and strategy profitability.

## Reviewer checklist

### Key handling
- [ ] Trace `OSPREY_AGENT_PRIVATE_KEY` from `process.env` to every use. Confirm it is never logged, included in an error message, written to SQLite, sent in an event or webhook, passed to a child process, or kept in `process.env` after startup.
- [ ] Confirm that error paths (signing failures, HTTP errors, `RUNNER_ERROR` logs) cannot serialize the wallet object.
- [ ] Check the guard and the runner each read the key independently, and that neither can sign for an account other than `OSPREY_ACCOUNT_ADDRESS`. Note that HL applies agent actions to the approving account; `vaultAddress` is always `null`.
- [ ] Check that live mode detects being given an account key rather than an agent key; see the open questions.
- [ ] Review the docs' keychain guidance (`docs/SOAK.md`) for shell-history and env-leak pitfalls.

### Signing and network separation
- [ ] Verify `signL1` and `signAndPost` match Hyperliquid's current L1 scheme for order, cancel and scheduleCancel actions (msgpack field order, nonce encoding, vault flag, source `a`/`b`).
- [ ] Verify that a testnet signature can never be produced in live mode and vice versa: `HL_IS_TESTNET`, the `bin/osprey.mjs` env switch, and the CLI checks.
- [ ] Review nonce reuse and resend: resending only after an explicit nonce rejection must not double-apply an action.

### Executor and caps
- [ ] Try to construct an order sequence that passes `CappedExchange` but exceeds a cap: rounding up, price moves between the check and the fill, resting maker orders, partial fills, concurrent cycles.
- [ ] Confirm the per-minute counter cannot be bypassed: retries, cancels, the watchdog and the guard each place or cancel through which path?
- [ ] Confirm `reconcileHedge` and `reducePosition` can only reduce exposure. Confirm the executor never leaves a larger perp short than spot after any failure path in `enterPosition`, `exitPosition` and `rotate`.
- [ ] Review slippage bounds and limit-price computation for buys and sells on both legs.
- [ ] Check the `cap` error kind is never retried.

### Reconciliation and blocking
- [ ] Review `reconcileLedger` for ways an unexplained change could be absorbed. Look at tolerances, the de-duplication key, the lookback window, records that arrive after the snapshot, and spot fee tokens.
- [ ] Confirm that blocked state survives restarts and concurrent control writes (`commitMerged`), and that acknowledging re-baselines rather than hiding history.
- [ ] Confirm unknown ledger record types fail closed.

### Control plane
- [ ] Review `requireApiKey`, especially the loopback check that uses `req.hostname`; consider Host-header spoofing behind a proxy. Also review CORS. `/v1/stream` (`routes/stream.ts`) has no auth check; it serves public market rates only, so confirm nothing account-specific is ever sent on it.
- [ ] Confirm that no route can enable a live runner that is not armed or has a stale heartbeat, and that `configure` cannot raise caps. Caps are env-only.

### Live gate
- [ ] Confirm the live gate runs before any credential is read or any order path is built, and cannot be skipped by command choice. `watch` is allowed without the typed confirmation because it only flattens; verify that claim.
- [ ] Assess whether the unsigned soak report is acceptable as an operator attestation.

### Dependencies
- [ ] Audit `@nktkas/hyperliquid` 0.33.3 (signing subpath only), `@noble/hashes` and `ethers` at the locked versions.

## Findings and decisions for the reviewer

Paths above use the repository root. Short server source names resolve under `packages/server/src/`, the CLI launcher under `packages/server/bin/` and the executor under `packages/engine/src/exec/`. See `SECURITY.md` for disclosure.

1. **Agent identity.** Live startup compares addresses case-insensitively before querying the venue. Missing approval, expired approval or lookup failure aborts startup. Review the startup-only lifetime of this check. The guard signs scheduled cancels and skips the report and TTY gates. Testnet probe commands bypass the normal verification checks. Testnet run and watch reuse verification records bound to the account, without comparing the current signer to the recorded agent.
2. **Report authenticity.** `checkSoakReport` checks numeric consistency, age and criteria. It trusts the input for the venue verification verdict and has no trusted signer binding. An operator with the testnet key can sign invented numbers. Decide whether operator attestation suffices or independent provenance is required.
3. **Daily loss.** `CappedExchange.place` limits order frequency and exposure. It has no daily P&L accounting. The order counter is local to each instance, resets on restart and excludes cancels. Decide whether a daily loss budget is required and define its valuation, reset time and treatment of exposure-reducing orders.

Report findings to the maintainers privately (see the repository's security policy) before publishing.
