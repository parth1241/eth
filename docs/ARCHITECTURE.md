# Architecture

## Implemented data flow

1. **Safety gate (`src/config/safety.ts`)**: Fails closed unless `SIMULATION_ONLY=true` and `EXECUTION_ENABLED=false` (static config and environment).
2. **Aave V3 preflight (`src/providers/aave.ts`)**: Confirms chain ID `1`, pins `blockNumber` and `blockTimestampSec`, verifies `PoolAddressesProvider.getPool()` matches the configured Pool, verifies Pool/asset/aToken bytecode and `aToken.UNDERLYING_ASSET_ADDRESS()`, reads configuration flags, available liquidity, and live `FLASHLOAN_PREMIUM_TOTAL()`.
3. **Deployment & pool verification (`src/providers/uniswap-v3.ts`, `src/providers/uniswap-v2.ts`, `src/providers/verify.ts`, `src/scanner/poolRanking.ts`)**: Verifies factory, router, and quoter bytecode plus immutable factory/WETH back-links. Discovers pools exclusively via canonical factory calls (`getPool` / `getPair`) and verifies non-zero liquidity/reserves. Separately records V2 constant-product reserves (`isDepthApproximation: false`) and V3 `slot0` + `tickSpacing` + `tickBitmap` / `ticks.liquidityNet` depth approximations (`v3VirtualReserve0/1`, `v3ActiveRangeToken0/1Capacity`, `v3MultiTickToken0/1Capacity`, explicitly labeled `isDepthApproximation: true` so `tickSpacing` is never conflated with initialized liquidity boundaries and fee tiers are not discarded on approximate depth).
4. **Bounded route discovery (`src/scanner/discovery.ts`)**: Retains up to 4 fee-tier pools per pair (`0.01%`, `0.05%`, `0.30%`, `1.00%` on Uniswap V3) and generates bounded 2-leg cross-DEX and 3-leg triangular routes over verified pools, validating leg continuity via `validateRoute`.
5. **Executable quoting & multi-size screening (`src/scanner/scanner.ts`)**: Obtains pinned-block exact-input quotes (`QuoterV2.quoteExactInputSingle` capturing `sqrtPriceX96After` and `initializedTicksCrossed`, and `UniswapV2Router02.getAmountsOut`), evaluates `1%`, `10%`, and `100%` trade sizes independently against Aave reserve liquidity (`availableLiquidity >= size`) and market profitability, measures `sizeDeteriorationBps`, and ranks routes by acceptance, net profit, and executable output.
6. **Chainlink valuation, profitability & causal diagnostics (`src/providers/chainlink.ts`, `src/engine/profitability.ts`, `src/engine/diagnostics.ts`)**: Derives `ethPriceInQuoteWad` exclusively from canonical Chainlink feeds validated for bytecode, `description`, `decimals`, positive answer, round completeness, and strict `updatedAt <= blockTimestampSec` (fail-closed with no DEX pool fallback). Uses per-leg oracle-converted DEX fee attribution (marked as approximation), distinguishes `rpc-provider-error`, `quote-contract-revert`, and DEX `insufficient-liquidity`, separates `aave-insufficient-liquidity` from `bad-market-spread`, and independently attributes DEX fees, size deterioration, Aave premium, gas, and slippage tolerance while rejecting whenever `worstCaseNetProfit <= minProfit`.
7. **Typed fork simulation (`contracts/FlashArbSimulationReceiver.sol`, `src/execution/routeEncoder.ts`)**: Compiles a strict, non-arbitrary simulation receiver locked to local simulation chain ID `31337` (forbids deployment/execution on Mainnet `chainId 1`), excludes pre-existing receiver balances (`balanceBeforeLoan`) so subsidies cannot count as profit, encodes typed `SwapStep[]` calldata, and exercises both negative invariants and unsubsidized profitable arbitrage on a pinned Anvil fork (`test/fork/anvil-simulation.test.ts`).
8. **Telemetry & dashboard (`src/telemetry/store.ts`, `src/dashboard/server.ts`)**: Persists bigint-safe scan snapshots and rejection telemetry and serves a local read-only web UI (`127.0.0.1:4310`).

## Adapter status (implemented vs. planned)

| Adapter | Status | Notes |
| --- | --- | --- |
| Aave V3 | **Implemented** | Reserve state, live premium, `PoolAddressesProvider` check, and `FlashArbSimulationReceiver` callback |
| Uniswap V3 | **Implemented** | Factory pool discovery across fee tiers, `QuoterV2` exact-input quotes, `SwapRouter02` typed steps |
| Uniswap V2 | **Implemented** | Factory pair discovery, `Router02.getAmountsOut` quotes, `Router02` typed steps |
| Uniswap V4 | **Planned** | `PoolManager` and hook-aware routing; do not treat as V3 |
| Curve | **Planned** | `MetaRegistry` / `RouterNG` pool-specific quote methods; validate each pool type |
| Balancer V2 | **Planned** | `Vault`-based quote and pool validation |

Do not assume a deployment, pool, or router address. Verify using canonical registries and on-chain bytecode.

## Receiver security invariants (`contracts/FlashArbSimulationReceiver.sol`)

- Locked to `SIMULATION_CHAIN_ID = 31337` in constructor, `simulateFlashLoanArbitrage`, and `executeOperation`; reverts with `MainnetExecutionForbidden` on `block.chainid == 1`.
- Only the immutable `AAVE_POOL` may call `executeOperation`.
- Callback `initiator` must equal `address(this)`.
- Strict immutable/constructor-configured router and token allowlists.
- No arbitrary calldata forwarding (only typed `UniswapV3` `exactInputSingle` and `UniswapV2` `swapExactTokensForTokens` calls).
- Every swap leg validates continuity and enforces balance-delta `minAmountOut`.
- Tracks `balanceBeforeLoan` and requires post-swap balance to cover `balanceBeforeLoan + amount + premium + minProfit` before approving exact `repayment` to `AAVE_POOL`.
- Reentrancy lock (`nonReentrant`) and safe approval reset-to-zero pattern.
- Fork test suite (`test/fork/anvil-simulation.test.ts`) covers Mainnet `chainId 1` rejection, bad caller, bad initiator, unallowlisted router, insufficient repayment/profit, and unsubsidized profitable arbitrage.
- Independent security audit is still **required** before any non-research deployment.
