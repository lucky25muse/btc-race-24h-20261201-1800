// BTC 24-hour race bot: one long-only trend leg, sized by momentum.
//
// Adapted from our 4-hour race entry for the 24h window. The race bar
// here is at least 1 trade with max drawdown at most 25%, ranked by net
// PnL, so the 4h bot's trade-count pacing leg is gone: pacing fills only
// pay the ~26 bps round-trip cost, and over 1,440 bars that bleed adds
// up. What remains is the trend leg, retuned for a full day:
//
// - Entry: a 15-bar Donchian breakout while price is above a rising
//   EMA(50) and 30-bar momentum is at least +20 bps. Size is 980 USDC
//   when momentum is at least +40 bps, else 200 (weak breakouts are the
//   chop losses, so they stay small).
// - Exit: a 220 bps trailing stop from the peak close or a -80 bps
//   stop. The trail is wider than the 4h bot's 120 bps because a 24h
//   trend needs room to breathe through intraday noise; the stop is
//   wider than the 4h bot's 50 bps because at 1-minute bars with
//   next-open fills a 50 bps stop whipsaws on ordinary noise — slice
//   and block-bootstrap tests favoured 80 bps on mean, median and
//   worst-window PnL while max drawdown stayed far under the bar. There is no max-hold cap: a real
//   day-long trend should be ridden to the flatten, not sold at an
//   arbitrary bar count. A stop exit cools entries down for 20 bars.
// - Late window: no fresh entry in the last 40 bars unless momentum is
//   at least +80 bps — a new position there has too little time left to
//   earn back its round-trip cost.
// - Participation fallback: the race bar requires at least 1 filled
//   trade, and an entry with none ranks below every entry that meets
//   the bar and takes no prize. So if the trend leg has still not
//   traded by bar 1200, take a weak-size long while price holds above
//   the EMA(50) with momentum at least +10 bps; if even that never
//   triggers, buy the minimum notional at bar 1400. The fallback is
//   inert whenever the trend leg trades (on the dev window it never
//   fires and the grade is unchanged); on a day with no qualifying
//   breakout it bounds the cost of staying prize-eligible to roughly
//   one small round trip. The same exits apply once it is in.
//
// Parameter choice came from rolling 720-bar windows and 240-bar blocks
// over the dev set, not from maximising the full-window grade: this set
// had the best rolling mean with a near-zero worst window, and it beats
// the 4h parameters on the full dev window as well.
//
// Prices are read as float64 ratios of the integer closes, which is
// deterministic run to run. No clock, no randomness, no environment reads.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MAX_SLIPPAGE_BPS = 80;
const USDC = 1_000_000n;
const MIN_NOTIONAL = 100n * USDC;

const EMA_SPAN = 50;
const DON_N = 15;
const MOM_BARS = 30;
const MOM_MIN_BPS = 20;
const MOM_STRONG_BPS = 40;
const SIZE_STRONG = 980n * USDC;
const SIZE_WEAK = 200n * USDC;
const TRAIL_BPS = 220;
const STOP_BPS = 80;
const COOLDOWN_BARS = 20;
const WINDOW_BARS = 1440;
const LATE_BARS = 40;
const LATE_MOM_BPS = 80;
const FALLBACK_BAR = 1200;
const FALLBACK_MOM_BPS = 10;
const LAST_RESORT_BAR = 1400;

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

const ema50: Ema = { span: EMA_SPAN, warm: [], value: null };
const ema50Hist: number[] = [];
const closes: number[] = [];

let peak = 0;
let coolUntil = -1;
let everHeld = false;

await runBars({
  onBatch(state: BarsState, batch) {
    const seq = state.seq - state.warmupBars;
    let bar = null;
    for (const b of batch.bars) {
      if (b.symbol !== SYMBOL) continue;
      const c = Number(b.c);
      // A non-positive print is recorder noise, not a price: keep it
      // out of the indicators so one bad bar cannot distort the EMA,
      // the Donchian high, or momentum on the live day.
      if (!(c > 0)) continue;
      bar = b;
      closes.push(c);
      emaStep(ema50, c);
      if (ema50.value !== null) ema50Hist.push(ema50.value);
    }
    if (bar === null || state.warmingUp) return [];
    const i = closes.length - 1;
    if (i < EMA_SPAN + MOM_BARS + 1) return [];
    const close = closes[i];

    const held = state.positions.get(SYMBOL);
    const qty = held?.qty ?? 0n;
    if (held !== undefined && qty > 0n) {
      everHeld = true;
      if (close > peak) peak = close;
      const value = state.value(SYMBOL, qty);
      const retBps = held.cost > 0n ? Number(((value - held.cost) * 10_000n) / held.cost) : 0;
      if (close <= peak * (1 - TRAIL_BPS / 10_000) || retBps <= -STOP_BPS) {
        coolUntil = seq + COOLDOWN_BARS;
        return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
      }
      return [];
    }

    // Flat: look for a breakout entry.
    let hi = 0;
    for (let j = i - DON_N; j < i; j += 1) if (closes[j] > hi) hi = closes[j];
    const emaNow = ema50.value;
    const ema10Ago = ema50Hist.length > 10 ? ema50Hist[ema50Hist.length - 11] : null;
    const rising = emaNow !== null && ema10Ago !== null && emaNow > ema10Ago;
    const momBps = (close / closes[i - MOM_BARS] - 1) * 10_000;
    const late = seq >= WINDOW_BARS - LATE_BARS;
    if (
      close > hi &&
      emaNow !== null &&
      close > emaNow &&
      rising &&
      momBps >= MOM_MIN_BPS &&
      seq > coolUntil &&
      (!late || momBps >= LATE_MOM_BPS)
    ) {
      const size = momBps >= MOM_STRONG_BPS ? SIZE_STRONG : SIZE_WEAK;
      const amt = state.cash < size ? state.cash : size;
      if (amt >= MIN_NOTIONAL) {
        peak = close;
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput];
      }
    }

    // Participation fallback: no filled trade yet late in the window.
    if (!everHeld && seq > coolUntil) {
      const trendOk = emaNow !== null && close > emaNow && momBps >= FALLBACK_MOM_BPS;
      if ((seq >= FALLBACK_BAR && trendOk) || seq >= LAST_RESORT_BAR) {
        const size = seq >= LAST_RESORT_BAR && !trendOk ? MIN_NOTIONAL : SIZE_WEAK;
        const amt = state.cash < size ? state.cash : size;
        if (amt >= MIN_NOTIONAL) {
          peak = close;
          return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput];
        }
      }
    }
    return [];
  },
});
