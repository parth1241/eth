# Ethereum Flash Arbitrage — Simulation First

Experimental Ethereum Mainnet flash-loan arbitrage research scaffold.

**Safety boundary:** simulation-only. No mainnet transaction sender or private-key loading path is included.

## Configuration

- Chain: Ethereum Mainnet (chain ID 1)
- Aave V3 Pool: `0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2`
- USDC: `0xA0b86991c6218b36c1d19d4a2e9eb0ce3606eb48` (6 decimals)
- Initial simulation loan target: 100,000 USDC

Treat addresses as starting configuration; verify protocol deployments and live reserve state against canonical sources and the selected RPC before use.

## Quick start

Requirements: Node.js 20+, npm.

```bash
cp .env.example .env
npm install
npm run typecheck
npm test
npm run scan:config
```

The initial scanner is a configuration preflight, not a live quote engine.

## Safety requirements

1. Never use floating point for token amounts; use bigint.
2. Read Aave reserve liquidity, flash-loan enablement and premium live.
3. Use executable quotes, not spot prices.
4. Include premium, gas, price impact, slippage and inclusion costs.
5. Reject stale quotes and unverified pools / routers.
6. Do not load private keys or submit Mainnet transactions.
7. Simulate exact calls on a pinned Anvil fork before considering any future deployment.
8. Any future executor must enforce caller / initiator checks, token and router allowlists, minimum outputs and minimum net profit, then receive independent security review.

## Status

- [x] Initial project scaffold
- [x] Bigint profitability model
- [x] Route structure validation
- [ ] Live Aave V3 reserve reader
- [ ] Verified DEX quote adapters
- [ ] Route discovery engine
- [ ] Solidity receiver and strict router allowlist
- [ ] Anvil fork integration tests
- [ ] Web dashboard
- [ ] Independent security review

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [docs/ANTIGRAVITY_TASK.md](docs/ANTIGRAVITY_TASK.md).

This is experimental software, not financial advice. Flash-loan routes can lose money due to gas, slippage, MEV, failed inclusion and faulty assumptions.
