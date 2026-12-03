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
npm run test:fork      # Anvil fork integration tests pinned to block 21,000,000 (chainId 31337)
npm run dashboard      # Local simulation telemetry web UI (127.0.0.1:4310)
```

## Fork Integration Testing

Normal CI ([ci.yml](.github/workflows/ci.yml)) runs `npm run typecheck`, `npm test`, and `npm run scan:config` offline without any RPC credentials. Fork integration tests (`test/fork/anvil-simulation.test.ts`) are excluded from `npm test` by default and run via `npm run test:fork`.

### Local Setup

1. Install Foundry (`anvil`) if not already installed:
   ```bash
   ~/.foundry/bin/foundryup
   ```
2. Set an archive-capable Ethereum Mainnet HTTPS RPC URL as `FORK_RPC_URL` in `.env` (keep `SIMULATION_ONLY=true` and `EXECUTION_ENABLED=false`).
3. Run the pinned fork suite:
   ```bash
   npm run test:fork
   ```

The fork harness spawns a local Anvil node pinned to block `21,000,000` with **`--chain-id 31337`** (never Mainnet `1`), verifies `FlashArbSimulationReceiver` rejects deployment on `chainId 1`, verifies caller/initiator/router/token/profitability revert invariants, and executes an end-to-end `flashLoanSimple -> executeOperation -> Uniswap swap -> repayment` transaction on local chain `31337`.

### Manual GitHub Actions Workflow

You can trigger fork tests in GitHub Actions via **Actions -> Fork Integration Tests** ([fork-tests.yml](.github/workflows/fork-tests.yml)). Add an archive Mainnet RPC URL as the `FORK_RPC_URL` repository secret; the workflow installs Node.js 20 and Foundry, runs `npm run test:fork`, and uploads `fork-test.log` as an artifact.

### Synthetic Fork Profitability vs. Real Market Profitability

The fork integration test intentionally executes a separate external trader swap on Uniswap V2 (`500,000 USDC -> WETH`) **before** running the scanner so that a real on-chain price discrepancy exists between Uniswap V2 and Uniswap V3 on the local fork. The receiver itself starts with `0 USDC` (zero subsidy) and proves that its swaps independently repay principal + Aave's 5 bps premium + minimum profit.

By contrast, on live Ethereum Mainnet (`npm run scan:live`), public DEX pools are continuously arbitraged by MEV searchers. Naive 2-leg and 3-leg routes across public pools typically yield **negative** net profit after swap fees, AMM price impact, Aave flash-loan premium, and gas—which the scanner honestly rejects (`accepted: 0`). Passing the synthetic fork test validates execution and accounting correctness, **not** live Mainnet profitability.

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
- [x] Strict Chainlink oracle adapter (`src/providers/chainlink.ts`) validating canonical feed address, bytecode, `description`, `decimals`, round completeness, and `updatedAt <= blockTimestampSec` without DEX fallback
- [x] DEX provider interface & verified quote adapters (`src/providers/uniswap-v3.ts`, `src/providers/uniswap-v2.ts`) with bytecode/registry verification, dimensionally separate V2/V3 depth metadata (V3 `slot0` + `tickSpacing` range approximations vs authoritative `QuoterV2` quotes), and fee-inclusive `LegQuoteRecord` / `RouteQuoteRecord`
- [x] Bounded cross-DEX & 3-leg triangular route discovery (`src/scanner/discovery.ts`, `src/scanner/scanner.ts`) evaluating all 4 Uniswap V3 fee tiers, `1% / 10% / 100%` multi-size screening, executable-quote ranking, and causal diagnostics (`src/engine/diagnostics.ts`)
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
