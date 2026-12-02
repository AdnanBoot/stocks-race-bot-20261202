import {
  BPS,
  runBars,
  type Bar,
  type BarsState,
  type BuyInput,
  type SellInput,
} from './vendor/makefun-bars.ts';

// Dual-sleeve strategy:
// 1. Trend-guarded core allocation (up to 30% per asset in uptrends, 0% in downtrends)
// 2. Small tactical mean-reversion sleeve (4% slices) to harvest DEX pool oscillations
//    with minimal fee drag while staying well above the 20-trade race guardrail.
const EMA_FAST = 30;
const EMA_SLOW = 120;
const STD_WINDOW = 45;

const CORE_BASE_BPS = 2000n;
const CORE_BULL_BPS = 3200n;
const BEAR_EXIT_BPS = -60;
const HARD_STOP_BPS = -220;

const TACTICAL_SLICE_BPS = 400n;
const TACTICAL_ENTRY_Z = -1.1;
const TACTICAL_MIN_DISC_BPS = 15;
const TACTICAL_EXIT_PREM_BPS = 35;

const COOLDOWN_BARS = 5;
const MAX_SLIPPAGE_BPS = 100;
const MAX_IMPACT_BPS = 30n;
const MAX_WEIGHT_SAFETY_BPS = 4500n;

interface EmaState {
  span: number;
  warmSum: number;
  warmCount: number;
  value: number | null;
}

interface SymbolTracker {
  fast: EmaState;
  slow: EmaState;
  prevClose: number | null;
  diffs: number[];
  cooldown: number;
  entryPrice: number | null;
}

const trackers = new Map<string, SymbolTracker>();

function makeEma(span: number): EmaState {
  return { span, warmSum: 0, warmCount: 0, value: null };
}

function updateEma(ema: EmaState, price: number): number | null {
  if (ema.value !== null) {
    const k = 2 / (ema.span + 1);
    ema.value = ema.value + k * (price - ema.value);
    return ema.value;
  }
  ema.warmSum += price;
  ema.warmCount += 1;
  if (ema.warmCount === ema.span) {
    ema.value = ema.warmSum / ema.span;
  }
  return ema.value;
}

function getTracker(symbol: string): SymbolTracker {
  let t = trackers.get(symbol);
  if (t === undefined) {
    t = {
      fast: makeEma(EMA_FAST),
      slow: makeEma(EMA_SLOW),
      prevClose: null,
      diffs: [],
      cooldown: 0,
      entryPrice: null,
    };
    trackers.set(symbol, t);
  }
  return t;
}

function computeStd(diffs: number[]): number {
  if (diffs.length < 2) return 0;
  let sum = 0;
  for (let i = 0; i < diffs.length; i++) sum += diffs[i]!;
  const mean = sum / diffs.length;
  let sq = 0;
  for (let i = 0; i < diffs.length; i++) {
    const d = diffs[i]! - mean;
    sq += d * d;
  }
  return Math.sqrt(sq / diffs.length);
}

function updateTracker(bar: Bar): void {
  const t = getTracker(bar.symbol);
  const c = Number(bar.c);

  updateEma(t.fast, c);
  updateEma(t.slow, c);

  if (t.fast.value !== null) {
    t.diffs.push(c - t.fast.value);
    if (t.diffs.length > STD_WINDOW) {
      t.diffs.shift();
    }
  }

  if (t.cooldown > 0) {
    t.cooldown -= 1;
  }
}

function getTargetCoreBps(t: SymbolTracker, close: number): bigint {
  if (t.fast.value === null) return 0n;
  if (t.slow.value === null) {
    return close >= t.fast.value * 0.995 ? CORE_BASE_BPS : 0n;
  }
  const trendBps = ((t.fast.value - t.slow.value) / t.slow.value) * 10000;
  if (trendBps <= BEAR_EXIT_BPS && close < t.slow.value) {
    return 0n;
  }
  if (trendBps >= 15 && close > t.fast.value) {
    return CORE_BULL_BPS;
  }
  return CORE_BASE_BPS;
}

await runBars({
  onBatch(state: BarsState, batch) {
    for (const fill of batch.fills) {
      const t = getTracker(fill.symbol);
      if (fill.side === 'buy' && fill.status === 'filled') {
        if (t.entryPrice === null) {
          t.entryPrice = Number(fill.price);
        }
      } else if (fill.side === 'sell' && fill.status === 'filled') {
        if (!state.positions.has(fill.symbol)) {
          t.entryPrice = null;
        }
        t.cooldown = COOLDOWN_BARS;
      }
    }

    const updatedSymbols = new Set<string>();
    for (const bar of batch.bars) {
      updateTracker(bar);
      updatedSymbols.add(bar.symbol);
    }

    if (state.warmingUp) {
      for (const bar of batch.bars) {
        getTracker(bar.symbol).prevClose = Number(bar.c);
      }
      return [];
    }

    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const sells: SellInput[] = [];
    const buyCandidates: Array<{ symbol: string; slice: bigint; priority: number }> = [];

    for (const { symbol } of state.hello.symbols) {
      if (!updatedSymbols.has(symbol)) continue;
      const t = getTracker(symbol);
      const closeBig = state.close(symbol);
      if (closeBig === null || closeBig <= 0n) continue;
      const close = Number(closeBig);

      const held = state.positions.get(symbol);
      const posValue = held !== undefined ? state.value(symbol, held.qty) : 0n;
      const currentWeightBps = state.equity > 0n ? (posValue * BPS) / state.equity : 0n;
      const targetCoreBps = getTargetCoreBps(t, close);

      if (held !== undefined && held.qty > 0n) {
        if (t.entryPrice === null) {
          const symMeta = state.symbols.get(symbol);
          if (symMeta !== undefined) {
            const scaleFactor = 10n ** BigInt(symMeta.qty_scale + symMeta.price_scale - state.hello.capital.quote_scale);
            t.entryPrice = Number((held.cost * scaleFactor) / held.qty);
          }
        }

        const returnBps = t.entryPrice !== null ? ((close - t.entryPrice) / t.entryPrice) * 10000 : 0;
        if (targetCoreBps === 0n || returnBps <= HARD_STOP_BPS) {
          sells.push({
            side: 'sell',
            symbol,
            qty: held.qty,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          t.prevClose = close;
          continue;
        }

        // Tactical trim if overweight above core target and price extended above fast EMA
        if (
          t.fast.value !== null &&
          currentWeightBps >= targetCoreBps + TACTICAL_SLICE_BPS / 2n &&
          posValue > 0n
        ) {
          const premBps = ((close - t.fast.value) / t.fast.value) * 10000;
          if (premBps >= TACTICAL_EXIT_PREM_BPS) {
            const trimValue = (TACTICAL_SLICE_BPS * state.equity) / BPS;
            let trimQty = (held.qty * trimValue) / posValue;
            if (trimQty > held.qty) trimQty = held.qty;
            const trimNotional = state.value(symbol, trimQty);
            if (trimQty > 0n && trimNotional >= minNotional) {
              sells.push({
                side: 'sell',
                symbol,
                qty: trimQty,
                max_slippage_bps: MAX_SLIPPAGE_BPS,
              });
              t.prevClose = close;
              continue;
            }
          }
        }
      }

      // Buy logic: core build-up or tactical dip buy
      if (t.cooldown === 0 && targetCoreBps > 0n && currentWeightBps < MAX_WEIGHT_SAFETY_BPS) {
        if (currentWeightBps + 400n <= targetCoreBps && t.fast.value !== null && close <= t.fast.value * 1.002) {
          const desired = ((targetCoreBps - currentWeightBps) * state.equity) / BPS;
          if (desired >= minNotional) {
            buyCandidates.push({ symbol, slice: desired, priority: 2 });
          }
        } else if (
          t.fast.value !== null &&
          t.prevClose !== null &&
          t.diffs.length >= STD_WINDOW &&
          close >= t.prevClose
        ) {
          const discBps = ((t.fast.value - close) / t.fast.value) * 10000;
          const std = computeStd(t.diffs);
          if (std > 0 && discBps >= TACTICAL_MIN_DISC_BPS) {
            const z = (close - t.fast.value) / std;
            if (z <= TACTICAL_ENTRY_Z) {
              const desired = (TACTICAL_SLICE_BPS * state.equity) / BPS;
              if (desired >= minNotional) {
                buyCandidates.push({ symbol, slice: desired, priority: 1 - z });
              }
            }
          }
        }
      }

      t.prevClose = close;
    }

    buyCandidates.sort((a, b) => (b.priority !== a.priority ? b.priority - a.priority : a.symbol < b.symbol ? -1 : 1));

    const orders: Array<SellInput | BuyInput> = sells.slice(0, caps.max_orders_per_bar);
    let openCount = state.positions.size;
    let cash = state.cash;

    for (const cand of buyCandidates) {
      if (orders.length >= caps.max_orders_per_bar) break;
      const alreadyHeld = state.positions.has(cand.symbol);
      if (!alreadyHeld && openCount >= caps.max_open_positions) continue;

      const weightRoom = state.weightRoom(cand.symbol);
      let slice = cand.slice < weightRoom ? cand.slice : weightRoom;
      if (cash < slice) slice = cash;
      if (slice < minNotional) continue;

      const impact = state.impactBps(cand.symbol, slice);
      if (impact !== null && impact > MAX_IMPACT_BPS) continue;

      orders.push({
        side: 'buy',
        symbol: cand.symbol,
        notional_quote_units: slice,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      cash -= slice;
      if (!alreadyHeld) openCount += 1;
    }

    return orders;
  },
});
