import {
  BPS,
  runBars,
  type Bar,
  type BarsState,
  type BuyInput,
  type SellInput,
} from './vendor/makefun-bars.ts';

// Strategy parameters: Multi-timeframe EMA trend + Kaufman Efficiency Ratio regime filter
const EMA_FAST = 15;
const EMA_MED = 45;
const EMA_SLOW = 120;
const ER_WINDOW = 30;
const ATR_WINDOW = 30;

const MIN_ER = 0.28;
const MIN_ATR_BPS = 1.5;
const MAX_ATR_BPS = 150.0;

const STOP_LOSS_BPS = 180;
const TRAIL_ACTIVATE_BPS = 70;
const TRAIL_DIST_BPS = 75;
const TAKE_PROFIT_BPS = 400;

const COOLDOWN_BARS = 6;
const TARGET_WEIGHT_BPS = 2400n;
const MAX_SLIPPAGE_BPS = 100;
const MAX_IMPACT_BPS = 30n;

interface EmaState {
  span: number;
  warmSum: number;
  warmCount: number;
  value: number | null;
}

interface SymbolTracker {
  fast: EmaState;
  med: EmaState;
  slow: EmaState;
  prevFast: number | null;
  prevClose: number | null;
  closes: number[];
  atr: number | null;
  atrWarmSum: number;
  atrWarmCount: number;
  cooldown: number;
  entryPrice: number | null;
  peakPrice: number | null;
  pendingSell: boolean;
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
      med: makeEma(EMA_MED),
      slow: makeEma(EMA_SLOW),
      prevFast: null,
      prevClose: null,
      closes: [],
      atr: null,
      atrWarmSum: 0,
      atrWarmCount: 0,
      cooldown: 0,
      entryPrice: null,
      peakPrice: null,
      pendingSell: false,
    };
    trackers.set(symbol, t);
  }
  return t;
}

function absVal(x: number): number {
  return x < 0 ? -x : x;
}

function computeEfficiencyRatio(closes: number[]): number | null {
  if (closes.length <= ER_WINDOW) return null;
  const start = closes.length - 1 - ER_WINDOW;
  const netMove = absVal(closes[closes.length - 1]! - closes[start]!);
  let pathLen = 0;
  for (let i = start + 1; i < closes.length; i++) {
    pathLen += absVal(closes[i]! - closes[i - 1]!);
  }
  if (pathLen === 0) return 0;
  return netMove / pathLen;
}

function updateTracker(bar: Bar): void {
  const t = getTracker(bar.symbol);
  const h = Number(bar.h);
  const l = Number(bar.l);
  const c = Number(bar.c);

  t.prevFast = t.fast.value;
  updateEma(t.fast, c);
  updateEma(t.med, c);
  updateEma(t.slow, c);

  let tr = h - l;
  if (t.prevClose !== null) {
    const hc = absVal(h - t.prevClose);
    const lc = absVal(l - t.prevClose);
    if (hc > tr) tr = hc;
    if (lc > tr) tr = lc;
  }
  if (t.atr !== null) {
    t.atr = (t.atr * (ATR_WINDOW - 1) + tr) / ATR_WINDOW;
  } else {
    t.atrWarmSum += tr;
    t.atrWarmCount += 1;
    if (t.atrWarmCount === ATR_WINDOW) {
      t.atr = t.atrWarmSum / ATR_WINDOW;
    }
  }

  t.prevClose = c;
  t.closes.push(c);
  if (t.closes.length > ER_WINDOW + 1) {
    t.closes.shift();
  }

  if (t.cooldown > 0) {
    t.cooldown -= 1;
  }
}

function shouldExit(t: SymbolTracker, close: number): boolean {
  if (t.entryPrice !== null) {
    if (t.peakPrice === null || close > t.peakPrice) {
      t.peakPrice = close;
    }
    const returnBps = ((close - t.entryPrice) / t.entryPrice) * 10000;
    if (returnBps <= -STOP_LOSS_BPS) return true;
    if (returnBps >= TAKE_PROFIT_BPS) return true;

    const peakReturnBps = ((t.peakPrice - t.entryPrice) / t.entryPrice) * 10000;
    if (peakReturnBps >= TRAIL_ACTIVATE_BPS) {
      const dropFromPeakBps = ((t.peakPrice - close) / t.peakPrice) * 10000;
      if (dropFromPeakBps >= TRAIL_DIST_BPS) return true;
    }
  }

  if (t.fast.value !== null && t.med.value !== null) {
    if (t.fast.value < t.med.value && close < t.med.value) {
      return true;
    }
  }

  return false;
}

function entryScore(t: SymbolTracker, close: number): number | null {
  if (t.cooldown > 0) return null;
  if (t.fast.value === null || t.med.value === null || t.slow.value === null || t.prevFast === null) {
    return null;
  }
  if (t.atr === null || close <= 0) return null;

  const er = computeEfficiencyRatio(t.closes);
  if (er === null || er < MIN_ER) return null;

  const atrBps = (t.atr / close) * 10000;
  if (atrBps < MIN_ATR_BPS || atrBps > MAX_ATR_BPS) return null;

  const aligned = t.fast.value > t.med.value && t.med.value > t.slow.value;
  const rising = t.fast.value > t.prevFast && close > t.fast.value;
  if (!aligned || !rising) return null;

  const spread = (t.fast.value - t.slow.value) / t.slow.value;
  return er * spread;
}

await runBars({
  onBatch(state: BarsState, batch) {
    for (const fill of batch.fills) {
      const t = getTracker(fill.symbol);
      if (fill.side === 'buy' && fill.status === 'filled') {
        t.entryPrice = Number(fill.price);
        t.peakPrice = t.entryPrice;
        t.pendingSell = false;
      } else if (fill.side === 'sell') {
        t.pendingSell = false;
        if (fill.status === 'filled') {
          t.entryPrice = null;
          t.peakPrice = null;
          t.cooldown = COOLDOWN_BARS;
        }
      }
    }

    const updatedSymbols = new Set<string>();
    for (const bar of batch.bars) {
      updateTracker(bar);
      updatedSymbols.add(bar.symbol);
    }

    if (state.warmingUp) return [];

    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const sells: SellInput[] = [];
    const candidates: Array<{ symbol: string; score: number }> = [];

    for (const { symbol } of state.hello.symbols) {
      if (!updatedSymbols.has(symbol)) continue;
      const t = getTracker(symbol);
      const closeBig = state.close(symbol);
      if (closeBig === null) continue;
      const close = Number(closeBig);

      const held = state.positions.get(symbol);
      if (held !== undefined) {
        if (t.entryPrice === null) {
          const symMeta = state.symbols.get(symbol);
          if (symMeta !== undefined && held.qty > 0n) {
            const scaleFactor = 10n ** BigInt(symMeta.qty_scale + symMeta.price_scale - state.hello.capital.quote_scale);
            t.entryPrice = Number((held.cost * scaleFactor) / held.qty);
            t.peakPrice = close > t.entryPrice ? close : t.entryPrice;
          }
        }
        if (shouldExit(t, close)) {
          sells.push({
            side: 'sell',
            symbol,
            qty: held.qty,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          t.pendingSell = true;
        }
      } else {
        const score = entryScore(t, close);
        if (score !== null) {
          candidates.push({ symbol, score });
        }
      }
    }

    candidates.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.symbol < b.symbol ? -1 : 1));

    const orders: Array<SellInput | BuyInput> = sells.slice(0, caps.max_orders_per_bar);
    let room = caps.max_open_positions - state.positions.size;
    let cash = state.cash;
    const targetSlice = (TARGET_WEIGHT_BPS * state.equity) / BPS;

    for (const cand of candidates) {
      if (room <= 0 || orders.length >= caps.max_orders_per_bar) break;
      const weightRoom = state.weightRoom(cand.symbol);
      let slice = targetSlice < weightRoom ? targetSlice : weightRoom;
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
      room -= 1;
    }

    return orders;
  },
});
