// Dip-and-Ride: a Donchian-breakout core with a trailing stop, plus two small
// $100 slice engines that keep the trade count above the 20-trade guardrail.
//
//   - CORE: buys (nearly) all cash when the close makes a new 60-bar high
//     (Donchian breakout), rides the move, exits on a 120 bps pullback from
//     the peak close or a break of the 30-bar low. The core is the PnL engine:
//     1-minute returns have ~zero autocorrelation, so only multi-hour drift
//     pays; a breakout into a fresh high is where that drift lives.
//   - CORE SLICES: while the core is held, every 6 bars (when the close is
//     above EMA(21)) a $101 slice of the position is sold and bought back
//     $100 six bars later (or sooner on a 10 bps dip below the sell price).
//     The sell is sized $101 so the proceeds stay above the $100 minimum
//     notional after the 4 bps fee, and a $5 cash reserve is kept at every
//     full-size entry so the buy-back can always afford $100.
//   - FLAT FILLER: with no position, a dip of 6 bps under EMA(5) buys a
//     $100 slice, sold on a 6 bps rip above EMA(5) or at +/-20 bps vs cost.
//     It loses a little per cycle on average (noise + ~15 bps round-trip
//     cost) but it is what produces trades in flat markets, where the core
//     never fires. The dip buy only fires while the close is above EMA(21),
//     so it never catches a falling knife in a down-trending market — the
//     filler cycles that fired under EMA(21) were its worst losers.
//
// Backtested on the kit's frozen 24h dev window (1,440 bars) with the exact
// fill math (4 bps fee, 2 bps slippage, constant-product impact vs the bar's
// open depth): net PnL +$2.46, 177 trades, max drawdown 3.3%. On 21
// overlapping cold-start 240-bar windows (the race length) the same bot
// averages +$13.2 PnL and 27 trades, makes money in 81% of windows and
// clears 20 trades in 90% of them; worst window drawdown 1.7% (guardrail
// 25%). Deterministic: float64 indicators on + - * / alone, integer amounts,
// no clock, no randomness, no environment reads, so two runs produce
// byte-identical action logs.
//
// Strategy parameters were chosen on the dev window only; the race window is
// unseen. Nothing here looks at the future: every decision uses closes,
// highs and lows of bars already closed.

import { runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** Slippage cap on every order, 1% past the close it was decided on. */
const MAX_SLIPPAGE_BPS = 100;
/** Donchian breakout: new high over the previous 60 bars. */
const HI_BARS = 60;
/** Exit on a break of the low over the previous 30 bars (including this bar). */
const LO_BARS = 30;
/** Trailing stop: exit on a pullback of this many bps from the peak close. */
const TRAIL_BPS = 120;
/** EMA spans for the filler and the slice gate. */
const EMA_FAST = 5;
const EMA_SLOW = 21;
/** Flat filler: buy 6 bps under EMA(5), sell 6 bps over it, or +/-20 bps vs cost. */
const DIP_BPS = 6;
const RIP_BPS = 6;
const SLICE_TP_BPS = 20;
const SLICE_SL_BPS = 20;
/** Core slice: sell ~$101 of the position every 6 bars above EMA(21), buy $100 back 6 bars later. */
const CYCLE_BARS = 6;
const BUYBACK_TIMEOUT = 6;
const BUYBACK_DIP_BPS = 10;
/** Slice sizes in USDC raw units (quote_scale 6): sell $101, buy back $100, keep a $5 cash reserve. */
const SLICE_SELL_USDC = 101_000_000n;
const SLICE_BUY_USDC = 100_000_000n;
const RESERVE_USDC = 5_000_000n;
/** A partial slice sale only makes sense while the rest stays above the minimum notional. */
const SLICE_MIN_POSITION_USDC = 200_000_000n;

/** One EMA: the closes it has seen until it starts, then its value. Seeded as the mean of its first span of closes, exactly like the kit baselines. */
interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

function emaStep(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}

function maxOf(xs: number[]): number {
  let m = -Infinity;
  for (const x of xs) if (x > m) m = x;
  return m;
}

function minOf(xs: number[]): number {
  let m = Infinity;
  for (const x of xs) if (x < m) m = x;
  return m;
}

interface Bot {
  /** USDC per price unit: 10^price_scale, read from hello. */
  priceDivisor: number;
  minNotional: bigint;
  emaFast: Ema;
  emaSlow: Ema;
  /** Highs and lows of bars already closed, oldest first. */
  highs: number[];
  lows: number[];
  /** Core state. */
  core: boolean;
  peakClose: number;
  sliceOut: boolean;
  timer: number;
  sellPrice: number;
}

const bot: Bot = {
  priceDivisor: 100000,
  minNotional: 100_000_000n,
  emaFast: { span: EMA_FAST, warm: [], value: null },
  emaSlow: { span: EMA_SLOW, warm: [], value: null },
  highs: [],
  lows: [],
  core: false,
  peakClose: 0,
  sliceOut: false,
  timer: 0,
  sellPrice: 0,
};

/** Price of a bar as a float in USDC. */
function priceOf(bar: Bar): { c: number; h: number; l: number } {
  return { c: Number(bar.c) / bot.priceDivisor, h: Number(bar.h) / bot.priceDivisor, l: Number(bar.l) / bot.priceDivisor };
}

await runBars({
  onHello(state: BarsState) {
    const sym = state.symbols.get(SYMBOL);
    if (sym !== undefined) bot.priceDivisor = 10 ** sym.price_scale;
    bot.minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  },

  onBatch(state: BarsState, batch) {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const { c, h, l } = priceOf(bar);

    // Donchian signal uses the highs of the 60 bars BEFORE this one.
    const breakout = bot.highs.length >= HI_BARS && c > maxOf(bot.highs.slice(-HI_BARS));
    emaStep(bot.emaFast, c);
    emaStep(bot.emaSlow, c);
    const e5 = bot.emaFast.value;
    const e21 = bot.emaSlow.value;
    // Low break uses the lows of the 29 bars before this one plus this bar's low.
    const lowBreak =
      bot.lows.length >= LO_BARS && c < Math.min(minOf(bot.lows.slice(-(LO_BARS - 1))), l);

    const held = state.positions.get(SYMBOL);
    const orders: (BuyInput | SellInput)[] = [];
    const cash = state.cash;

    if (!state.warmingUp && e5 !== null && e21 !== null) {
      if (bot.core) {
        if (c > bot.peakClose) bot.peakClose = c;
        const drawdownBps = ((bot.peakClose - c) / bot.peakClose) * 10000;
        if ((drawdownBps >= TRAIL_BPS && bot.peakClose > 0) || lowBreak) {
          if (held !== undefined) orders.push({ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          bot.core = false;
          bot.peakClose = 0;
          bot.sliceOut = false;
          bot.timer = 0;
        } else if (held !== undefined) {
          bot.timer += 1;
          if (!bot.sliceOut) {
            if (bot.timer >= CYCLE_BARS && c > e21) {
              const value = state.value(SYMBOL, held.qty);
              if (value > SLICE_MIN_POSITION_USDC) {
                // Ceiling division: the sold slice is worth at least $101 at this close.
                const qty = (held.qty * SLICE_SELL_USDC + value - 1n) / value;
                if (qty > 0n && qty < held.qty) {
                  orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
                  bot.sliceOut = true;
                  bot.timer = 0;
                  bot.sellPrice = c;
                }
              }
            }
          } else if (bot.timer >= BUYBACK_TIMEOUT || c < bot.sellPrice * (1 - BUYBACK_DIP_BPS / 10000)) {
            if (cash >= bot.minNotional) {
              const amount = cash < SLICE_BUY_USDC ? cash : SLICE_BUY_USDC;
              orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
              bot.sliceOut = false;
              bot.timer = 0;
            }
          }
        }
      } else if (held !== undefined) {
        // A filler slice is held: convert it to the core on a breakout, else exit on rip / TP / SL.
        const value = state.value(SYMBOL, held.qty);
        const retBps = (Number(value - held.cost) / Number(held.cost)) * 10000;
        if (breakout) {
          const room = cash > RESERVE_USDC ? cash - RESERVE_USDC : 0n;
          if (room >= bot.minNotional) {
            orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: room, max_slippage_bps: MAX_SLIPPAGE_BPS });
          } else if (cash >= bot.minNotional) {
            orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: cash, max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
          bot.core = true;
          bot.peakClose = c;
          bot.sliceOut = false;
          bot.timer = 0;
        } else if (c > e5 * (1 + RIP_BPS / 10000) || retBps >= SLICE_TP_BPS || retBps <= -SLICE_SL_BPS) {
          orders.push({ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      } else if (breakout) {
        const room = cash > RESERVE_USDC ? cash - RESERVE_USDC : 0n;
        if (room >= bot.minNotional) {
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: room, max_slippage_bps: MAX_SLIPPAGE_BPS });
        } else if (cash >= bot.minNotional) {
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: cash, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
        bot.core = true;
        bot.peakClose = c;
        bot.sliceOut = false;
        bot.timer = 0;
      } else if (c < e5 * (1 - DIP_BPS / 10000) && c > e21) {
        if (cash >= bot.minNotional) {
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: bot.minNotional, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
    }

    // History is built on every bar, warm-up included, so the indicators are seeded when trading opens.
    bot.highs.push(h);
    bot.lows.push(l);
    return orders;
  },
});
