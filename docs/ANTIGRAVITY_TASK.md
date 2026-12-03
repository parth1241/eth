# Antigravity implementation brief

Continue this repository. Start by reading README and architecture docs, install dependencies, run typecheck and tests, then fix any failures.

## Build sequence
1. Implement a read-only Aave V3 Ethereum reserve reader with viem. Read chain id, reserve configuration, flash-loan enablement, available liquidity and live premium at a pinned block. Fail closed on missing or inconsistent data.
2. Add provider interfaces and a Uniswap V3 quote adapter. Verify all deployment addresses from canonical sources and validate bytecode. Never fabricate pool addresses.
3. Add quote records carrying block number, timestamp, route identifiers, amount in/out and slippage bounds.
4. Add bounded cross-DEX and 3-leg triangular route discovery.
5. Make profitability calculations unit-safe. Explicitly record whether quote outputs include pool fees to avoid double-counting.
6. Add Anvil fork integration tests pinned to a specific block and exercise the exact encoded route simulation.
7. Build a web dashboard after scanner/provider contracts stabilize.

## Mandatory safety boundary
- Do not implement a Mainnet transaction sender or private-key loading path.
- Keep SIMULATION_ONLY=true and EXECUTION_ENABLED=false; fail closed if contradicted.
- Never ask for, store or commit private keys or seed phrases.
- Use bigint for token amounts and integer arithmetic.
- Never claim profitability from spot prices or stale quotes.
- Read Aave premium and reserve liquidity live.
- Verify router / pool deployments against official registries and on-chain bytecode.
- Do not add an arbitrary-call Solidity executor.

## Acceptance criteria
- Typecheck and unit tests pass.
- Read-only scanner checks live reserve state and quote freshness accurately.
- Fork tests cover exact call path and fail when repayment / minimum profit conditions are not met.
- Docs clearly distinguish implemented from planned functionality.
