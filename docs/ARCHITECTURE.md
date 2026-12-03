# Architecture

## Intended data flow

1. Confirm chain ID 1 and pin the block used by every quote.
2. Read Aave V3 reserve state, available liquidity, flash-loan availability and live premium.
3. Discover DEX pools from canonical registries and verify pool/router bytecode.
4. Obtain executable exact-input quotes for every leg; retain block number and timestamp.
5. Calculate repayment as principal plus live premium.
6. Estimate complete transaction gas and convert to the borrow asset.
7. Reject stale, shallow, unsupported or unprofitable routes.
8. Simulate the exact receiver call on a pinned Anvil fork.
9. Persist quotes, simulations and rejection telemetry for the dashboard.

## Planned adapters

- Aave V3: reserve state, premium, and receiver callback compatibility.
- Uniswap V3: pool discovery and Quoter exact-input quotes.
- Uniswap V4: PoolManager and hook-aware routing; do not treat as V3.
- Curve: pool-specific quote methods; validate each pool type.
- Balancer: Vault-based quote and pool validation.

Do not assume a deployment, pool or router address. Verify using canonical registries and on-chain bytecode.

## Future executor security checklist

- Only the configured Aave Pool may call the callback.
- Callback initiator must equal the receiver contract.
- Strict token and router allowlists.
- No arbitrary calldata forwarding.
- Validate every swap leg and enforce minimum output.
- Require minimum net profit after repayment.
- Confirm balance covers principal + premium + required profit before approving exact repayment.
- Add reentrancy protections and tests for unexpected token behavior.
- Fork-test bad caller, bad initiator, insufficient output, failed repayment and malicious router.
- Independent security audit before any live use.
