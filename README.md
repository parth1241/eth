# Ethereum Flash Arbitrage — Simulation First

Experimental Ethereum Mainnet flash-loan arbitrage research scaffold.

**Safety boundary:** simulation-only (`SIMULATION_ONLY=true`, `EXECUTION_ENABLED=false`). No mainnet transaction sender or private-key loading path is included, and no arbitrary-call Solidity executor exists.

## Configuration

- Chain: Ethereum Mainnet (chain ID 1)
- Aave V3 PoolAddressesProvider: `0x2f39d218133AFaB8F2B819B1066c7E434Ad94E9e`
- Aave V3 Pool: `0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2`
- Uniswap V3 Factory / QuoterV2 / SwapRouter02: `0x1F98431c8aD98523631AE4a59f267346ea31F984` / `0x61fFE014bA17989E743c5F6cB21bF9697530B21e` / `0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45`
- Uniswap V2 Factory / Router02: `0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f` / `0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D`
- USDC: `0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48` (6 decimals)
- Initial simulation loan target: 100,000 USDC

Every protocol deployment, pool, and reserve address is verified at runtime against on-chain registries and bytecode at a pinned block before quotes are used.

## Quick start

Requirements: Node.js 20+, npm. (Foundry `anvil` + `FORK_RPC_URL` are required only for `npm run test:fork`.)

```bash
cp .env.example .env
npm install
npm run typecheck
npm test
npm run scan:config
```

Additional commands (require `ETHEREUM_RPC_URL` or `FORK_RPC_URL` in `.env`):

```bash
npm run scan:aave      # Read-only Aave V3 reserve preflight
npm run scan:live      # Read-only pinned-block scan + telemetry persistence
npm run test:fork      # Anvil fork integration tests pinned to block 21,000,000
npm run dashboard      # Local simulation telemetry web UI (127.0.0.1:4310)
```

## Safety requirements

1. Never use floating point for token amounts; use `bigint`.
2. Read Aave reserve liquidity, flash-loan enablement and premium live.
3. Use executable quotes (`QuoterV2`, `UniswapV2Router02.getAmountsOut`), not spot prices.
4. Track whether quote outputs already include pool fees so fees are never double-counted or omitted.
5. Include Aave premium, gas (rounded up in quote units), slippage bounds, and freshness checks.
6. Reject stale quotes, stale blocks, and unverified pools / routers.
7. Do not load private keys, submit Mainnet transactions, or expose arbitrary-call Solidity execution.
8. Simulate exact calls on a pinned Anvil fork before considering any future deployment.

## Status

### Implemented
- [x] Initial project scaffold and fail-closed simulation safety guard (`src/config/safety.ts`)
- [x] Read-only Aave V3 reserve reader (`src/providers/aave.ts`) verifying chain ID, pinned block, `PoolAddressesProvider.getPool()`, bytecode, `aToken.UNDERLYING_ASSET_ADDRESS()`, live liquidity, and live premium
- [x] DEX provider interface & verified quote adapters (`src/providers/uniswap-v3.ts`, `src/providers/uniswap-v2.ts`) with bytecode/registry verification and fee-inclusive `LegQuoteRecord` / `RouteQuoteRecord`
- [x] Bounded cross-DEX & 3-leg triangular route discovery (`src/scanner/discovery.ts`, `src/scanner/scanner.ts`)
- [x] Unit-safe `bigint` profitability model (`src/engine/profitability.ts`) with explicit `quoteIncludesPoolFees` double-counting guard and block/time freshness checks
- [x] Typed, non-arbitrary simulation receiver (`contracts/FlashArbSimulationReceiver.sol`) + compiler & calldata encoder (`src/execution/compiler.ts`, `src/execution/routeEncoder.ts`)
- [x] Pinned Anvil fork integration test suite (`test/fork/anvil-simulation.test.ts` — executes when `FORK_RPC_URL` and `anvil` are present; skipped in offline unit CI)
- [x] Telemetry store & local web dashboard (`src/telemetry/store.ts`, `src/dashboard/server.ts`)

### Planned / Intentionally Excluded
- [ ] Additional DEX adapters: Uniswap V4 (`PoolManager`), Curve (`MetaRegistry` / `RouterNG`), Balancer V2 (`Vault`)
- [ ] Independent security review of Solidity receiver before any non-fork use
- [ ] Mainnet transaction submission / key management (**intentionally excluded** under mandatory simulation-only policy)

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [docs/ANTIGRAVITY_TASK.md](docs/ANTIGRAVITY_TASK.md).

This is experimental software, not financial advice. Flash-loan routes can lose money due to gas, slippage, MEV, failed inclusion and faulty assumptions.
