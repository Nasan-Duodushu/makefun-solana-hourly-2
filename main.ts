// Free Solana Hourly Bars Sprint II entry: trend-gated pullback ladder.
//
// The scored window is only 72 hourly bars with no warm-up, so this bot
// cannot wait for a textbook signal: it builds its indicators from the
// first closes, starts trading once an 18-bar history exists, and then
// rebalances on an 8-bar ladder. Three ideas are layered:
//
//   1. Trend gate. A symbol is only buyable while its 12-bar EMA sits
//      above its 36-bar EMA. In a 3-day window the expensive mistake is
//      catching a falling knife, so downtrends are simply ineligible,
//      however cheap they look.
//   2. Pullback entry. Inside an uptrend, the bot prefers names that
//      have cooled off: a few percent under their 24-bar high with RSI
//      back in the 35-55 band, rather than names printing fresh highs
//      with RSI stretched. It buys the pause, not the spike.
//   3. Volatility sizing. Target weights are inverse to 24-bar realised
//      volatility, capped at the 25% weight limit, so the jumpy memecoins
//      get smaller slices than SOL/WETH for the same signal strength.
//
// A breadth check keeps it honest: when fewer than a third of the seven
// symbols are in an uptrend, the whole book is scaled to half size and
// the rest stays in cash, which is how it can beat buy-and-hold in a
// falling tape without needing to call the bottom.
//
// Rebalancing is two-phase because a sell's proceeds cannot fund a buy in
// the same reply: the ladder bar trims and exits, the next bar spends the
// freed cash toward target weights. Between ladders only defence runs:
// a 5% stop under cost, a 7% give-back from the best close since entry,
// and an exit if price closes 1.5% under the slow EMA.
//
// Everything is deterministic: indicators come only from closes already
// seen, ties break by symbol name, no clock or randomness is consulted.

import { runBars, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

type Order = BuyInput | SellInput;

const FIRST_TRADE_BAR = 18; // bars of history before the first ladder
const LADDER_EVERY = 8; // bars between rebalances
const HOLD_N = 4; // most names held at once
const WEIGHT_CAP = 0.25; // harness max weight
const STOP_LOSS = 0.95; // exit at -5% versus cost
const TRAIL_GIVEBACK = 0.93; // exit at -7% from best close since entry
const TREND_BREAK = 0.985; // exit 1.5% under the slow EMA
const MAX_SLIPPAGE_BPS = 150;

const history = new Map<string, number[]>();
const bestClose = new Map<string, number>();
let barIndex = -1;
let pendingTargets: Map<string, number> | null = null;

function ema(series: number[], span: number): number {
  const k = 2 / (span + 1);
  let value = series[0];
  for (let i = 1; i < series.length; i++) value += k * (series[i] - value);
  return value;
}

function rsi(series: number[], span: number): number {
  const tail = series.slice(-(span + 1));
  if (tail.length < 2) return 50;
  let gains = 0;
  let losses = 0;
  for (let i = 1; i < tail.length; i++) {
    const step = tail[i] - tail[i - 1];
    if (step > 0) gains += step;
    else losses -= step;
  }
  if (losses === 0) return 100;
  return 100 - 100 / (1 + gains / losses);
}

function realisedVol(series: number[]): number {
  const tail = series.slice(-25);
  if (tail.length < 3) return 0.01;
  const steps: number[] = [];
  for (let i = 1; i < tail.length; i++) steps.push(Math.log(tail[i] / tail[i - 1]));
  const mean = steps.reduce((a, b) => a + b, 0) / steps.length;
  const variance = steps.reduce((a, b) => a + (b - mean) ** 2, 0) / steps.length;
  return Math.max(Math.sqrt(variance), 0.002);
}

interface Candidate {
  symbol: string;
  score: number;
  vol: number;
}

/** Score one symbol; null when the trend gate or data says no. */
function evaluate(symbol: string): Candidate | null {
  const series = history.get(symbol);
  if (!series || series.length < FIRST_TRADE_BAR) return null;
  const price = series[series.length - 1];
  const fast = ema(series, 12);
  const slow = ema(series, 36);
  if (fast <= slow) return null; // trend gate: downtrends are ineligible
  const trend = fast / slow - 1;
  const dayHigh = Math.max(...series.slice(-24));
  const pullback = 1 - price / dayHigh; // 0 at the high, grows as it cools
  const momentum = rsi(series, 14);
  // RSI sweet spot: full marks at 45, fading to nothing at 20 or 75.
  const rsiFit = Math.max(0, 1 - Math.abs(momentum - 45) / 30);
  // Prefer a real pullback (2-6%) over either a fresh high or a collapse.
  const pullbackFit = pullback < 0.005 ? 0.3 : pullback > 0.09 ? 0.2 : 1;
  const vol = realisedVol(series);
  const score = (trend * 6 + 0.02 * rsiFit) * pullbackFit;
  if (score <= 0) return null;
  return { symbol, score, vol };
}

function chooseTargets(symbols: string[]): Map<string, number> {
  const candidates = symbols
    .map(evaluate)
    .filter((c): c is Candidate => c !== null)
    .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1))
    .slice(0, HOLD_N);
  const targets = new Map<string, number>();
  if (candidates.length === 0) return targets;
  // Breadth: share of the universe in an uptrend scales the whole book.
  let uptrends = 0;
  for (const symbol of symbols) {
    const series = history.get(symbol);
    if (series && series.length >= FIRST_TRADE_BAR && ema(series, 12) > ema(series, 36)) uptrends++;
  }
  const breadth = symbols.length === 0 ? 0 : uptrends / symbols.length;
  const bookScale = breadth < 1 / 3 ? 0.5 : breadth < 0.6 ? 0.8 : 1;
  const raw = candidates.map((c) => c.score / c.vol);
  const total = raw.reduce((a, b) => a + b, 0);
  candidates.forEach((c, i) => {
    targets.set(c.symbol, Math.min(WEIGHT_CAP, (raw[i] / total) * bookScale));
  });
  return targets;
}

await runBars({
  onBatch(state, batch) {
    barIndex++;
    const orders: Order[] = [];
    for (const bar of batch.bars) {
      const series = history.get(bar.symbol) ?? [];
      series.push(Number(BigInt(bar.c)));
      history.set(bar.symbol, series);
      const held = state.positions.get(bar.symbol);
      if (held && held.qty > 0n) {
        const price = series[series.length - 1];
        bestClose.set(bar.symbol, Math.max(bestClose.get(bar.symbol) ?? price, price));
      }
    }
    if (state.warmingUp) return orders;

    const symbols = [...state.symbols.keys()].sort();
    const equity = Number(state.equity);

    // Defence first, every bar: stops and trend breaks exit in full.
    const exiting = new Set<string>();
    for (const [symbol, position] of state.positions) {
      if (position.qty <= 0n) continue;
      const series = history.get(symbol);
      if (!series || series.length === 0) continue;
      const price = series[series.length - 1];
      const heldValue = Number(state.value(symbol, position.qty));
      const peak = bestClose.get(symbol) ?? price;
      const slow = series.length >= FIRST_TRADE_BAR ? ema(series, 36) : price;
      if (heldValue < Number(position.cost) * STOP_LOSS || price < peak * TRAIL_GIVEBACK || price < slow * TREND_BREAK) {
        orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        exiting.add(symbol);
        bestClose.delete(symbol);
      }
    }
    if (orders.length > 0) return orders;

    // Phase two of a ladder: spend freed cash toward the target weights.
    if (pendingTargets !== null) {
      let cash = Number(state.cash);
      for (const [symbol, weight] of pendingTargets) {
        const position = state.positions.get(symbol);
        const heldValue = position ? Number(state.value(symbol, position.qty)) : 0;
        const wanted = weight * equity - heldValue;
        if (wanted <= equity * 0.01) continue; // ignore dust top-ups
        const spend = Math.min(wanted, cash * 0.98);
        if (spend <= 0) continue;
        orders.push({
          side: 'buy',
          symbol,
          notional_quote_units: BigInt(Math.floor(spend)),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        cash -= spend;
        const series = history.get(symbol);
        if (series && series.length > 0) bestClose.set(symbol, series[series.length - 1]);
      }
      pendingTargets = null;
      return orders;
    }

    // Phase one of a ladder: pick targets, trim whatever is off-target.
    if (barIndex >= FIRST_TRADE_BAR && (barIndex - FIRST_TRADE_BAR) % LADDER_EVERY === 0) {
      const targets = chooseTargets(symbols);
      for (const [symbol, position] of state.positions) {
        if (position.qty <= 0n || exiting.has(symbol)) continue;
        const weight = targets.get(symbol) ?? 0;
        const heldValue = Number(state.value(symbol, position.qty));
        const excess = heldValue - weight * equity;
        if (weight === 0) {
          orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          bestClose.delete(symbol);
        } else if (excess > equity * 0.03) {
          const fraction = Math.min(1, excess / heldValue);
          const qty = (position.qty * BigInt(Math.floor(fraction * 10000))) / 10000n;
          if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
      pendingTargets = targets;
      return orders;
    }

    return orders;
  },
});
