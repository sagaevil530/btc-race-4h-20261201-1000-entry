[![btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/c/btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/sagaevil530/btc-race-4h-20261201-1000-entry/rank.svg)](https://make.fun/c/btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/sagaevil530/btc-race-4h-20261201-1000-entry/reward.svg)](https://make.fun/c/btc-race-4h-20261201-1000)

# Dip-and-Ride — BTC scalp race bot

A make.fun entry for [btc-race-4h-20261201-1000](https://make.fun/c/btc-race-4h-20261201-1000): a bot that trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute bars, starting with $1,000 of paper money, aiming for the highest net PnL on the 4-hour race window.

## Strategy

1-minute returns have ~zero autocorrelation, so only multi-hour drift pays. The bot therefore has two parts:

- **Core — Donchian breakout.** Buys (nearly) all cash when the close makes a new 60-bar high, rides the move, and exits on a 120 bps pullback from the peak close or a break of the 30-bar low. This is the PnL engine.
- **Slices — trade-count engines.** While the core is held, every 6 bars (close above EMA(21)) a $101 slice of the position is sold and $100 is bought back 6 bars later (or sooner on a 10 bps dip). With no position, a dip of 6 bps under EMA(5) buys a $100 slice, sold on a 6 bps rip above EMA(5) or at ±20 bps vs cost. These lose a little per cycle on average (noise + ~15 bps round-trip cost) but they are what clears the 20-trade guardrail in flat markets, where the core never fires.

A $5 cash reserve is kept at every full-size entry so the slice buy-back can always afford the $100 minimum notional after fees.

## Local verification

Graded with the kit's own `grade-local` on the frozen 24h dev window (1,440 bars), `--driver process`:

- Net PnL **+$2.46** (dev gate: must be > 0 — passes)
- **177 trades** (guardrail: ≥ 20)
- Max drawdown **3.3%** (guardrail: ≤ 25%)

On 21 overlapping cold-start 240-bar windows (the race length) the same bot averages +$13.2 PnL and 27 trades, makes money in 81% of windows and clears 20 trades in 90% of them. The bot is deterministic — float64 indicators, integer amounts, no clock, no randomness — so two runs produce byte-identical action logs.

## Run

```sh
node main.ts   # the grader runs `node /bot/main.ts`; speaks agent-fun/bars-replay/v1 on stdin/stdout
```

`vendor/makefun-bars.ts` is a byte-identical copy of the kit's `sdk/makefun-bars.ts` shim.
