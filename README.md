# stocks-race-bot-20261202

[![Competition](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![Rank](https://make.fun/badge/stocks-race-24h-20261202-0400/AdnanBoot/stocks-race-bot-20261202/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![Reward](https://make.fun/badge/stocks-race-24h-20261202-0400/AdnanBoot/stocks-race-bot-20261202/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

Competition entry for [Stocks Race 24h (`stocks-race-24h-20261202-0400`)](https://make.fun/bounty/stocks-race-24h-20261202-0400), trading four tokenized US stocks/ETFs on Solana (`NVDAX`, `QQQX`, `SPYX`, `TSLAX`) against USDC on 1-minute bars.

## Strategy

The bot (`main.ts`) uses a **dual-sleeve trend-guarded core + tactical mean-reversion** strategy designed for low-churn execution on Raydium CLMM 1-minute bars:

1. **Trend-Guarded Core Allocation**:
   - Tracks a 30-bar fast EMA and 120-bar slow EMA per asset.
   - Holds a `20%` base core weight when the trend is neutral/constructive, scaling up to `32%` when `EMA(30)` leads `EMA(120)` by at least `15 bps` with price above `EMA(30)`.
   - Exits the full position to cash if `EMA(30)` drops `60 bps` or more below `EMA(120)` with close below `EMA(120)`, protecting equity during sustained downtrends.
2. **Tactical Mean-Reversion Sleeve**:
   - Measures short-term deviations from `EMA(30)` using a 45-bar rolling standard deviation (`z`-score).
   - Buys `4%` tactical slices on stabilized dips (`z <= -1.1`, at least `15 bps` below `EMA(30)`, and `close >= prevClose`) when the asset is not in a bearish regime.
   - Trims `4%` slices when overweight above the core target and price rebounds at least `35 bps` above `EMA(30)`.

## Risk Rules

- **Hard Stop-Loss**: Exits the full position if unrealized return drops to `-220 bps` or worse.
- **Position & Exposure Caps**: Maximum `45%` equity per symbol (under the `50%` protocol cap), long-only, no leverage, and `5`-bar cooldown after sells.
- **Execution & Liquidity Protection**: `100 bps` `max_slippage_bps` on every order, skips buys whose estimated constant-product pool impact exceeds `30 bps`, and keeps all money math in `BigInt` micro-USDC units.
- **Determinism**: Pure IEEE 754 arithmetic over bar data with no wall-clock reads, no network access, and no randomness.

## Local Grading

Grade locally against the competition kit:

```bash
node /path/to/kit/cli/makefun.mjs grade-local --kit /path/to/kit --bot . --driver process
```

### Dev Window Results

- **Net PnL**: `+6.027670 USDC` (`+0.6028%` return; `+2.410524 USDC` at 2x fees)
- **Trades**: `42` over `4` symbols (`0` rejected)
- **Max Drawdown**: `1.46%` (`0.014613425`)
- **Sharpe**: `0.012028813`
- **Determinism**: Byte-identical `action_log_sha256` across repeated runs (`8ab33e0fb4c3baaea82b0212d5e522f7d21597d40bdfe6acb82fc8077c59f3e5`)
