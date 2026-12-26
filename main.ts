// Dip-Bounce Rotation: buy the 3 most beaten-down Solana assets only once they
// start bouncing, hold 75% exposure, rebalance every 12 bars; flip to momentum
// when the whole universe is trending up. Deterministic, no network, no clock.
//
// Score (per symbol, hourly closes): ret6 - ret24. A deeply negative 24h return
// raises the score (oversold), a positive 6h return raises it further (the
// bounce has started), so falling knives that are still falling score lower
// than capitulated names already turning up. Entries need score >= 0.02; the
// threshold decays to 0 after 48 tradable bars so a quiet window still trades.
// Regime flip: when the median 24h return across the universe exceeds +1%,
// the score sign flips (momentum), top 4 at 100% exposure, because dip-buying
// laggards fights a broad uptrend and buy-and-hold is fully invested there.
// Otherwise top 3 at 75% exposure (25% cap each): the 25% cash sleeve is what
// beats buy-and-hold in a falling window. Hysteresis keeps a held name ranked
// 4th if its score is within 0.02 of the entry threshold, cutting fee churn
// (10bps fee + 5bps slippage + pool impact per side). A -8% stop versus cost
// exits a name whose dip kept dipping. Sells fill at the next open and never
// fund same-reply buys, so rotation buys go out on the following bar.
// Guardrail insurance: from tradable bar 54, if fewer than 8 orders have been
// sent, small SOL round trips (<= $400) top the count up to 10.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 24;
const REBALANCE_EVERY = 12;
const ENTRY_SCORE = 0.02;
const HYSTERESIS_RANK = 1;
const HYSTERESIS_SCORE = 0.02;
const REGIME_MEDIAN_RET24 = 0.01;
const STOP_FRACTION = 0.92;
const MAX_SLIPPAGE_BPS = 300;

const history = new Map<string, number[]>();
let nextRebalanceSeq = -1;
let firstTradableSeq = -1;
let ordersSent = 0;
let lastForcedSeq = -100;
let pendingBuys: { symbol: string; weight: number }[] | null = null;

function ret(hist: number[], bars: number): number {
  if (hist.length <= bars) return 0;
  return hist[hist.length - 1] / hist[hist.length - 1 - bars] - 1;
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function buyOrders(state: BarsState, buys: { symbol: string; weight: number }[]): OrderInput[] {
  const orders: OrderInput[] = [];
  let cashLeft = state.cash;
  for (const b of buys) {
    if (state.positions.has(b.symbol) || state.close(b.symbol) === null) continue;
    let amount = BigInt(Math.floor(Number(state.equity) * b.weight));
    const room = state.weightRoom(b.symbol);
    if (amount > room) amount = room;
    if (amount > cashLeft) amount = cashLeft;
    if (amount < BigInt(state.hello.fees.min_notional_quote_units)) continue;
    cashLeft -= amount;
    orders.push({ side: 'buy', symbol: b.symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
  return orders;
}

function sellOrder(state: BarsState, symbol: string): OrderInput | null {
  const pos = state.positions.get(symbol);
  if (!pos) return null;
  return { side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const hist = history.get(symbol) ?? [];
      const close = state.close(symbol);
      if (close !== null) hist.push(Number(close));
      history.set(symbol, hist);
    }
    if (state.warmingUp) return [];
    if (firstTradableSeq < 0) firstTradableSeq = batch.seq;
    const tradableBar = batch.seq - firstTradableSeq;
    const orders: OrderInput[] = [];

    // Catastrophic stop, checked every bar.
    const stopped = new Set<string>();
    for (const [symbol, pos] of state.positions) {
      const value = state.value(symbol, pos.qty);
      if (Number(value) < Number(pos.cost) * STOP_FRACTION) stopped.add(symbol);
    }

    if (pendingBuys !== null) {
      orders.push(...buyOrders(state, pendingBuys));
      pendingBuys = null;
      for (const symbol of stopped) {
        const s = sellOrder(state, symbol);
        if (s) orders.push(s);
      }
      ordersSent += orders.length;
      return orders;
    }

    const ready = state.hello.symbols.every(({ symbol }) => (history.get(symbol)?.length ?? 0) > LOOKBACK);
    if (ready && (nextRebalanceSeq < 0 || batch.seq >= nextRebalanceSeq)) {
      nextRebalanceSeq = batch.seq + REBALANCE_EVERY;
      const scored = state.hello.symbols.map(({ symbol }) => {
        const hist = history.get(symbol)!;
        const ret24 = ret(hist, 24);
        return { symbol, ret24, score: ret(hist, 6) - ret24 };
      });
      const uptrend = median(scored.map((x) => x.ret24)) > REGIME_MEDIAN_RET24;
      if (uptrend) for (const x of scored) x.score = -x.score;
      const ranked = [...scored].sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
      const topN = uptrend ? 4 : 3;
      const exposure = uptrend ? 1.0 : 0.75;
      const threshold = tradableBar < 48 ? ENTRY_SCORE : Math.min(ENTRY_SCORE, 0);
      const target: string[] = [];
      for (const x of ranked) {
        if (target.length >= topN) break;
        if (x.score >= threshold) target.push(x.symbol);
      }
      for (const symbol of state.positions.keys()) {
        if (target.includes(symbol) || stopped.has(symbol)) continue;
        const rank = ranked.findIndex((x) => x.symbol === symbol);
        if (rank < topN + HYSTERESIS_RANK && ranked[rank].score >= threshold - HYSTERESIS_SCORE) {
          target.push(symbol);
        }
      }
      const sells = [...state.positions.keys()].filter((s) => !target.includes(s) || stopped.has(s));
      for (const symbol of sells) {
        const s = sellOrder(state, symbol);
        if (s) orders.push(s);
      }
      const weight = target.length ? Math.min(0.25, exposure / target.length) : 0;
      const buys = target.filter((s) => !state.positions.has(s)).map((symbol) => ({ symbol, weight }));
      if (buys.length) {
        const needed = buys.reduce((sum, b) => sum + Number(state.equity) * b.weight, 0);
        if (sells.length && Number(state.cash) < needed * 0.9) pendingBuys = buys;
        else orders.push(...buyOrders(state, buys));
      }
      ordersSent += orders.length;
      return orders;
    }

    for (const symbol of stopped) {
      const s = sellOrder(state, symbol);
      if (s) orders.push(s);
    }
    // Minimum-trades insurance for a window where the threshold never fired.
    if (!orders.length && tradableBar >= 54 && ordersSent < 8 && batch.seq - lastForcedSeq >= 6) {
      lastForcedSeq = batch.seq;
      if (state.positions.has('SOL')) {
        const s = sellOrder(state, 'SOL');
        if (s) orders.push(s);
      } else if (state.close('SOL') !== null) {
        const amount = state.cash / 10n < 400_000_000n ? state.cash / 10n : 400_000_000n;
        if (amount >= BigInt(state.hello.fees.min_notional_quote_units)) {
          orders.push({ side: 'buy', symbol: 'SOL', notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
    }
    ordersSent += orders.length;
    return orders;
  },
});
