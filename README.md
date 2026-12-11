# Osprey

*Delta-neutral funding rate harvesting on Hyperliquid.*

[![Live](https://img.shields.io/badge/live-osprey.vercel.app-00d4aa?style=flat-square)](https://osprey-three.vercel.app/)
[![CI](https://img.shields.io/badge/CI-github_actions-3178c6?style=flat-square)](./.github/workflows)
[![Tests](https://img.shields.io/badge/tests-164_passing-22c55e?style=flat-square)](./TESTING.md)
[![License](https://img.shields.io/badge/license-MIT-f59e0b?style=flat-square)](./LICENSE)

Osprey scans every Hyperliquid perpetual (main dex and builder-deployed HIP-3 dexes) every 30 seconds, scores funding rate opportunities, and runs a portfolio of 20–100 delta-neutral positions simultaneously — collecting funding payments every hour with near-zero directional exposure. For the engine mechanics and financial math, see [INTERNALS.md](./INTERNALS.md).

## Quickstart

```bash
git clone https://github.com/Xtley001/osprey.git
cd osprey
npm ci
npm run build
npm run osprey -- run
```

Use Node 26. Open `http://127.0.0.1:8787/app` for the runner dashboard. The first run starts a paper account with 5,000 simulated USDC on each side. Every 30 seconds the runner samples public Hyperliquid perp marks, spot mids and funding, runs the harvest strategy, and executes both legs against the in-process fake venue. Paper fills use simulated spreads and taker fees. The browser can pause new entries while the runner continues managing existing positions.

### Running unattended

`osprey run` and `osprey watch` are the workspace CLI commands (use `npm run osprey -- <command>` from a checkout). The runner commits positions, simulated balances, funding, controls and heartbeat together in `.osprey/paper.sqlite`. Use the same absolute `OSPREY_STATE` path on restart. The independent `watch` process should share that database and run under a separate supervisor so it can report a stopped worker. A missed heartbeat pauses entries and requires explicit rearming after data recovers.

| Environment variable | Effect |
|---|---|
| `OSPREY_MISSED_CYCLES` | Heartbeat deadline in 30-second cycles, default 3 |
| `OSPREY_DEADMAN_FLATTEN=true` | On timeout, load fresh prices and close both paper legs at them. If fresh prices are unavailable for any held coin, positions stay open and one `EXIT_FAILED` event is sent. It never closes at the last saved prices. |
| `OSPREY_WEBHOOK_URL` | Send each committed event as a JSON POST. Set on both worker and watchdog. Events are stored in the state database with the state change and delivered in order, at least once. A failed POST (five-second timeout) is retried with backoff up to 15 minutes; `undeliveredEvents` in `/v1/engine/status` shows the backlog. Receivers should de-duplicate. |
| `OSPREY_OUTAGE_HOURS` | Outage horizon for entry sizing, default 24 hours. The runner uses the largest observed low-to-high move over this window in the previous 30 days of hourly candles, applies shocks across all open perps, and reserves maintenance margin. Missing history blocks new exposure. History refreshes in the background and never delays a cycle; failures retry after an hour. |
| `HOST`, `PORT`, `OSPREY_API_KEY` | Loopback port 8787 by default. Network binding requires a server API key. Enter that key in the dashboard or send it in the SDK's `X-API-Key` header. |

Each simulated hour uses the observed funding sample at the hourly boundary. Multi-hour data gaps produce reconciliation events. The UTC daily audit checks perp and spot cash against funding, realized P&L, trades and fees. Events are available in structured stdout, the dashboard and the server-side `Runner` constructor's `onEvent` callback.

For Docker, build with `docker build -t osprey .`. Supply `OSPREY_API_KEY` in the host environment and run:

```bash
docker run -d --name osprey --restart unless-stopped -p 127.0.0.1:8787:8787 -v osprey-data:/data -e OSPREY_API_KEY osprey
docker run -d --name osprey-watch --restart unless-stopped -v osprey-data:/data -e OSPREY_API_KEY -e OSPREY_WEBHOOK_URL -e OSPREY_DEADMAN_FLATTEN=true osprey watch
```

`OSPREY_MODE=testnet` runs the same runner against Hyperliquid testnet with real (testnet) orders. It signs with an agent key from `OSPREY_AGENT_PRIVATE_KEY`, which is read once and never stored. Hard caps are required: `OSPREY_CAP_POSITION_USD`, `OSPREY_CAP_TOTAL_USD` and `OSPREY_CAP_ORDERS_PER_MINUTE`. The runner reconciles every balance change against the account's fills, funding and transfers; an unexplained difference blocks entries until it is acknowledged. It refuses to start until `osprey verify-testnet` has confirmed the cumFunding sign and the hedge table for the account. `osprey testnet-guard` keeps Hyperliquid's [scheduled cancellation](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/exchange-endpoint#schedule-cancel-dead-mans-switch) armed for that account. `osprey soak-report` prints the 72h soak criteria. See [docs/SOAK.md](./docs/SOAK.md).

`OSPREY_MODE=live` (mainnet, real funds) is off unless every gate passes. `OSPREY_LIVE_CAP_USD` must be set, at most $200 unless `OSPREY_LIVE_CAP_OVERRIDE=1`, and the order caps must fit inside it. `OSPREY_SOAK_REPORT` must name a passing soak report. The operator must type a confirmation on an interactive terminal. A live runner starts disarmed; arm it, then enable it, as two separate steps. The threat model and reviewer checklist are in [docs/SECURITY-REVIEW.md](./docs/SECURITY-REVIEW.md).

For web development, `npm run dev` serves the dashboard on port 5173 and proxies the runner API to port 8787. The Scanner and attended browser trading are accessible from the dashboard. See [setup](./SETUP.md) for attended mode.

## What Osprey does

Hyperliquid pays funding every hour (vs. every 8 hours on Binance/Bybit). When a pair's funding rate is elevated, shorting the perpetual and going long spot earns that rate with zero directional exposure. Osprey automates the workflow at portfolio scale:

| Module | Role |
|---|---|
| **Scanner** | Live heatmap of all HL funding rates — crypto and TradFi perps (NVDA, AAPL, GOLD, …) |
| **Harvest Engine** | Simultaneous delta-neutral positions across 20–100 qualifying pairs |
| **Portfolio Engine** | Dynamic sizing: OI caps, concentration limits, multi-tier allocation |
| **Regime Detection** | HOT / NEUTRAL / COLD signal from top-20 pairs by OI — gates entries in cold markets |
| **Entry Signals** | ENTER / WAIT / EXIT per pair from rate persistence and regime |
| **Live Mode** | Real orders via browser wallet or Agent Key — no MetaMask required |

## How it works

Funding harvesting is a spread trade against time, not a directional bet:

```text
Entry:    SELL BTC-PERP (captures funding)  +  BUY BTC-SPOT (delta hedge)
Exit:     BUY  BTC-PERP (close short)       +  SELL BTC-SPOT (close hedge)

P&L:      funding earned − round-trip fees
Exposure: ~zero (spot and perp move together)
```

Both legs are placed atomically — if the spot leg fails, the perp is emergency-closed so a naked short is never left open. Positions exit immediately on negative rates, on the exit-floor rate, on regime collapse, or at max hold time.

| Tier | Rate range | Action |
|---|---|---|
| Sub-threshold | < 0.005%/hr | Skip — below break-even after fees |
| Core | 0.005–0.020%/hr | Enter — steady yield |
| Elevated | 0.020–0.050%/hr | Enter (priority) |
| Hot | > 0.050%/hr | Enter (max size), monitor for reversal |
| Negative | < 0% | Exit immediately |

Yield projections, break-even math, fee tiers, and the regime model are derived in [INTERNALS.md](./INTERNALS.md).

## Repository layout

Osprey is an npm-workspaces monorepo. The engine is a standalone package (`@osprey/engine`, pure TypeScript, no React) consumed by the web app today and by a headless API server and SDK per [docs/architecture/api-sdk.md](./docs/architecture/api-sdk.md).

```text
osprey/
├── apps/
│   └── web/                     # React/Vite app (scanner, harvest UI, portfolio, analytics)
├── packages/
│   ├── engine/                  # @osprey/engine — harvest/regime/portfolio/hedge logic + HL API client
│   ├── server/                  # @osprey/server — REST/WebSocket API (in progress)
│   └── sdk/                     # @osprey/sdk — typed TypeScript client (in progress)
└── docs/architecture/api-sdk.md # design doc for server + sdk
```

## Wallet and auth

Osprey supports three signing modes — MetaMask is not required:

| Method | Best for | Autonomous |
|---|---|---|
| Browser wallet | Manual setup, first-time users | No (popup per order) |
| WalletConnect | Mobile wallets, Ledger/Trezor | No (popup per order) |
| **Agent Key** | Automated harvesting | Yes — no popups |

An Agent Key is a secondary EOA that Hyperliquid authorizes to trade on behalf of your main account. It cannot withdraw funds — even if compromised, your balance is safe. Setup instructions are in [SETUP.md](./SETUP.md#live-mode--wallet-setup).

## Testing

```bash
npm test
```

164 tests across the engine, stores, server, and SDK — including adversarial-input, failure-injection, and 5,000-cycle soak suites. See [TESTING.md](./TESTING.md) for structure and conventions.

## Security

Osprey places real orders with real capital and is beta software that has not been audited. Test on testnet and start small. Report vulnerabilities and review the full risk disclosures in [SECURITY.md](./SECURITY.md).

## License

Released under the [MIT License](./LICENSE).
