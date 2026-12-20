// Hourly Solana Trading Bot Sprint entry.
//
// Strategy: cross-sectional momentum with a trend/volatility filter over the
// seven hourly Solana assets, long-only, paper $10,000, 72 hourly bars.
//
//   * Bar 0 (no history yet): seed all seven assets roughly equally so the
//     book starts close to buy-and-hold instead of sitting in cash while
//     waiting for a signal. That seed alone is seven trades.
//   * From bar 3 on, every symbol is scored on blended 6h/12h/24h returns,
//     an EMA(6)/EMA(18) trend term, a realized-volatility penalty and a
//     drawdown-from-24h-high penalty. Incumbents get a small score bonus
//     (hysteresis) so near-ties do not churn the book and pay fees/impact.
//   * The top 3-4 scorers are held with rank-tilted weights, each capped
//     below the 25% harness cap (memecoins capped tighter than majors).
//     Gross exposure scales with market breadth (share of symbols in a
//     positive 12h trend): broad uptrend -> ~92% invested, broad downtrend
//     -> mostly cash, which is how the book can beat buy-and-hold in a
//     falling tape instead of riding it down.
//   * Rebalances run on a 6-bar schedule (plus a follow-up bar when sells
//     had to settle before buys could be funded, since same-reply sell
//     proceeds do not fund buys), and only trade deviations above ~3.5% of
//     equity, with a minimum trade size, to keep fee+impact drag small.
//   * Risk exits run every bar: a position down >9% from cost is cut, a
//     position that retraces >10% from its peak since entry is cut, and
//     portfolio drawdown past 14%/20% progressively de-risks gross
//     exposure to stay well inside the 25% max-drawdown guardrail.
//   * Late window: no new buys after bar 66, so a fresh position is never
//     opened just to pay fees into the final flatten.
//
// Deterministic: no clock, no environment, no randomness. All state is
// derived from the bars and fills the harness sends.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ------------------------------------------------------------------ tuning

const MEMECOINS = new Set(['FARTCOIN', 'POPCAT', 'WIF']);
const CAP_MAJOR = 0.235; // max target weight, majors (harness cap: 0.25)
const CAP_MEME = 0.2; // max target weight, memecoins
const SEED_WEIGHT = 0.12; // per-symbol weight of the bar-0 diversified seed
const MIN_TRADE_FRAC = 0.0075; // ignore rebalance trades under 0.75% of equity
const DEVIATION_FRAC = 0.035; // only rebalance a name off target by >3.5%
const STOP_FROM_COST = -0.09; // cut a position down 9% from its cost basis
const TRAIL_FROM_PEAK = -0.1; // cut a position 10% below its peak since entry
const CRASH_FROM_COST = -0.13; // cut immediately, ignoring minimum hold
const MIN_HOLD_BARS = 3;
const LAST_BUY_BAR = 66; // of 72 scored bars
const BUY_SLIPPAGE_BPS = 220;
const SELL_SLIPPAGE_BPS = 260;
const STOP_SLIPPAGE_BPS = 450; // exits must fill even in a fast tape

// ------------------------------------------------------------------- state

const closes = new Map<string, number[]>(); // hourly closes, oldest first
const peakSinceEntry = new Map<string, number>();
const entryBar = new Map<string, number>();
let symbols: string[] = [];
let peakEquity = 0; // in quote units, as a float for ratios only
let filledTrades = 0;
let pendingRebalance = false; // sells settled, buys still to fund next bar
let seeded = false;

// ----------------------------------------------------------------- helpers

function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}

function lastPrice(symbol: string): number | null {
  const h = closes.get(symbol);
  return h && h.length > 0 ? h[h.length - 1]! : null;
}

/** Return over the last `hours` bars; with less history, since the first bar. */
function retOver(symbol: string, hours: number): number | null {
  const h = closes.get(symbol);
  if (!h || h.length < 2) return null;
  const back = Math.min(hours, h.length - 1);
  const then = h[h.length - 1 - back]!;
  return then > 0 ? h[h.length - 1]! / then - 1 : null;
}

function ema(values: number[], period: number): number {
  const k = 2 / (period + 1);
  let e = values[0]!;
  for (let i = 1; i < values.length; i++) e = values[i]! * k + e * (1 - k);
  return e;
}

/** Stdev of hourly log returns over the last `window` bars. */
function hourlyVol(symbol: string, window: number): number {
  const h = closes.get(symbol);
  if (!h || h.length < 3) return 0.02;
  const rets: number[] = [];
  for (let i = Math.max(1, h.length - window); i < h.length; i++) {
    if (h[i - 1]! > 0 && h[i]! > 0) rets.push(Math.log(h[i]! / h[i - 1]!));
  }
  if (rets.length < 2) return 0.02;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.sqrt(variance);
}

/** Drawdown from the highest close of the last `window` bars (<= 0). */
function drawdownFromHigh(symbol: string, window: number): number {
  const h = closes.get(symbol);
  if (!h || h.length === 0) return 0;
  const slice = h.slice(-window);
  const high = Math.max(...slice);
  return high > 0 ? h[h.length - 1]! / high - 1 : 0;
}

interface Scored {
  symbol: string;
  score: number;
  ret12: number;
  trend: number;
}

/**
 * Momentum score: blended multi-horizon return, plus trend confirmation,
 * minus volatility and drawdown penalties. Returns are winsorized so one
 * vertical memecoin hour cannot dominate the ranking for a full day.
 */
function scoreSymbol(symbol: string, held: boolean): Scored | null {
  const h = closes.get(symbol);
  if (!h || h.length < 2) return null;
  const r6 = retOver(symbol, 6) ?? 0;
  const r12 = retOver(symbol, 12) ?? r6;
  const r24 = retOver(symbol, 24) ?? r12;
  const blended =
    0.45 * clamp(r6, -0.35, 0.35) +
    0.35 * clamp(r12, -0.5, 0.5) +
    0.2 * clamp(r24, -0.7, 0.7);
  const trend = h.length >= 4 ? ema(h.slice(-30), 6) / ema(h.slice(-30), 18) - 1 : 0;
  const volPenalty = 0.9 * hourlyVol(symbol, 24) * Math.sqrt(6);
  // drawdownFromHigh <= 0: a name well off its 24h high is in a downtrend
  // until proven otherwise, so it subtracts from the score. The weight is
  // modest (0.35) so a shallow pullback in a strong trend is not punished
  // as hard as a genuine breakdown.
  const ddPenalty = 0.35 * drawdownFromHigh(symbol, 24);
  let score = blended + 0.6 * clamp(trend, -0.2, 0.2) - volPenalty + ddPenalty;
  if (held) score += 0.008; // hysteresis: keep incumbents on near-ties
  return { symbol, score, ret12: r12, trend };
}

/** Gross exposure target from market breadth and portfolio drawdown. */
function grossTarget(scored: Scored[], equityDrawdown: number): number {
  if (scored.length === 0) return 0.6;
  const breadth = scored.filter((s) => s.ret12 > 0 || s.trend > 0.005).length / scored.length;
  // Asymmetric on purpose: full exposure only in a broad uptrend, where
  // cash is what loses to buy-and-hold; in a broad downtrend the "least
  // bad" momentum names still fall, so exposure is cut hard and cash does
  // the work of beating buy-and-hold.
  let gross: number;
  if (breadth >= 0.7) gross = 0.92;
  else if (breadth >= 0.55) gross = 0.82;
  else if (breadth >= 0.4) gross = 0.6;
  else if (breadth >= 0.25) gross = 0.36;
  else gross = 0.2;
  // A fast broad selloff (median 6h return deeply negative) cuts exposure
  // harder than breadth alone, since hourly crypto trends persist.
  const r6s = scored
    .map((s) => retOver(s.symbol, 6) ?? 0)
    .sort((a, b) => a - b);
  const median6 = r6s[Math.floor(r6s.length / 2)] ?? 0;
  if (median6 < -0.06) gross = Math.min(gross, 0.28);
  else if (median6 < -0.03) gross = Math.min(gross, 0.45);
  // Drawdown guardrail defence: de-risk well before the 25% limit.
  if (equityDrawdown > 0.2) gross *= 0.35;
  else if (equityDrawdown > 0.14) gross *= 0.6;
  else if (equityDrawdown > 0.09) gross *= 0.85;
  return gross;
}

// -------------------------------------------------------------------- bot

await runBars({
  onHello(state: BarsState) {
    symbols = state.hello.symbols.map((s) => s.symbol);
    for (const s of symbols) closes.set(s, []);
  },

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Record history first: warmup bars build the signal, never trade.
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (!meta) continue;
      const price = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
      if (price > 0 && Number.isFinite(price)) closes.get(bar.symbol)?.push(price);
    }
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTrades++;
    }
    if (state.warmingUp) return [];

    const bar = state.seq - state.warmupBars; // scored bar index, 0-based
    const equity = Number(state.equity);
    if (equity <= 0) return [];
    peakEquity = Math.max(peakEquity, equity);
    const equityDrawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

    // Track entries/peaks from the authoritative position list.
    const heldNow = new Set<string>();
    for (const [symbol, pos] of state.positions) {
      if (pos.qty <= 0n) continue;
      heldNow.add(symbol);
      const price = lastPrice(symbol);
      if (!entryBar.has(symbol)) entryBar.set(symbol, bar);
      if (price !== null) {
        peakSinceEntry.set(symbol, Math.max(peakSinceEntry.get(symbol) ?? price, price));
      }
    }
    for (const symbol of [...entryBar.keys()]) {
      if (!heldNow.has(symbol)) {
        entryBar.delete(symbol);
        peakSinceEntry.delete(symbol);
      }
    }

    const orders: OrderInput[] = [];
    const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units));

    const valueOf = (symbol: string): number => {
      const pos = state.positions.get(symbol);
      return pos ? Number(state.value(symbol, pos.qty)) : 0;
    };

    // ---- risk exits, checked every bar -------------------------------
    const stopped = new Set<string>();
    for (const symbol of heldNow) {
      const pos = state.positions.get(symbol)!;
      const value = valueOf(symbol);
      const cost = Number(pos.cost);
      const price = lastPrice(symbol);
      const peak = peakSinceEntry.get(symbol);
      const fromCost = cost > 0 ? value / cost - 1 : 0;
      const fromPeak = price !== null && peak ? price / peak - 1 : 0;
      const heldBars = bar - (entryBar.get(symbol) ?? bar);
      const crash = fromCost <= CRASH_FROM_COST;
      const stop =
        heldBars >= MIN_HOLD_BARS &&
        (fromCost <= STOP_FROM_COST || (fromPeak <= TRAIL_FROM_PEAK && fromCost < 0.02));
      if ((crash || stop) && value >= minNotional) {
        orders.push({
          side: 'sell',
          symbol,
          qty: pos.qty,
          max_slippage_bps: STOP_SLIPPAGE_BPS,
        });
        stopped.add(symbol);
      }
    }
    if (stopped.size > 0) pendingRebalance = true;

    // ---- bar-0 diversified seed --------------------------------------
    // With no history there is no signal; equal-weight everything (like
    // buy-and-hold) and let momentum rotate from bar 3. Retry on the next
    // two bars for any name whose seed order was rejected.
    if (!seeded && bar <= 2 && stopped.size === 0) {
      let cashLeft = Number(state.cash);
      for (const symbol of symbols) {
        if (heldNow.has(symbol) || lastPrice(symbol) === null) continue;
        // Memecoins seed smaller: blind exposure should sit in the names
        // least likely to gap down double digits in the first hours.
        const target = (MEMECOINS.has(symbol) ? SEED_WEIGHT * 0.75 : SEED_WEIGHT * 1.1) * equity;
        const room = Number(state.weightRoom(symbol));
        const notional = Math.floor(Math.min(target, room * 0.98, cashLeft * 0.98));
        if (notional >= Math.max(minNotional, MIN_TRADE_FRAC * equity)) {
          orders.push({
            side: 'buy',
            symbol,
            notional_quote_units: BigInt(notional),
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          });
          cashLeft -= notional;
        }
      }
      if (bar === 2 || heldNow.size >= 5) seeded = true;
      if (orders.length > 0) return orders.slice(0, state.hello.caps.max_orders_per_bar);
      seeded = true;
    }

    // ---- momentum rebalance -------------------------------------------
    const scheduled = bar >= 3 && (bar - 3) % 6 === 0;
    if (!scheduled && !pendingRebalance) {
      return orders.slice(0, state.hello.caps.max_orders_per_bar);
    }
    pendingRebalance = false;

    const scored = symbols
      .map((s) => scoreSymbol(s, heldNow.has(s) && !stopped.has(s)))
      .filter((s): s is Scored => s !== null)
      .sort((a, b) => b.score - a.score);
    if (scored.length === 0) return orders;

    const gross = grossTarget(scored, equityDrawdown);
    // Hold 4 names in a healthy tape, 3 when exposure is defensive; a name
    // must not be in a clear downtrend to be bought fresh.
    const holdCount = gross >= 0.6 ? 4 : 3;
    const picks = scored
      .filter((s) => !stopped.has(s.symbol))
      // Fresh buys need an absolute-trend pass, not just a good relative
      // rank: in a falling tape the top scorer can still be falling fast.
      // Incumbents are exempt (the stop rules and gross target manage
      // them) so a held name is not sold and rebought on noise.
      .filter((s) => heldNow.has(s.symbol) || s.ret12 > -0.015 || s.trend > 0.002)
      .slice(0, holdCount);
    if (picks.length === 0) return orders;

    // Rank-tilted weights, then cap and renormalize once.
    const tilts = [0.3, 0.27, 0.23, 0.2].slice(0, picks.length);
    const tiltSum = tilts.reduce((a, b) => a + b, 0);
    const targetWeight = new Map<string, number>();
    picks.forEach((pick, i) => {
      const cap = MEMECOINS.has(pick.symbol) ? CAP_MEME : CAP_MAJOR;
      targetWeight.set(pick.symbol, Math.min(cap, (gross * tilts[i]!) / tiltSum));
    });

    // Sells: exits (not picked) in full, overweight trims pro-rata.
    let sellProceedsExpected = 0;
    for (const symbol of heldNow) {
      if (stopped.has(symbol)) continue;
      const pos = state.positions.get(symbol)!;
      const value = valueOf(symbol);
      const target = (targetWeight.get(symbol) ?? 0) * equity;
      const excess = value - target;
      if (excess <= DEVIATION_FRAC * equity && target > 0) continue;
      if (excess < MIN_TRADE_FRAC * equity) continue;
      const sellValue = target === 0 ? value : excess;
      const qty =
        target === 0
          ? pos.qty
          : (pos.qty * BigInt(Math.floor(sellValue))) / BigInt(Math.max(1, Math.floor(value)));
      if (qty > 0n && sellValue >= minNotional) {
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        sellProceedsExpected += sellValue;
      }
    }

    // Buys: only with cash already on hand (sell proceeds land next bar);
    // if the rotation needs those proceeds, finish it on the next bar.
    if (bar <= LAST_BUY_BAR) {
      let cashLeft = Number(state.cash) * 0.995;
      let unfunded = 0;
      for (const pick of picks) {
        const symbol = pick.symbol;
        const target = targetWeight.get(symbol)! * equity;
        const deficit = target - valueOf(symbol);
        if (deficit <= DEVIATION_FRAC * equity) continue;
        const room = Number(state.weightRoom(symbol)) * 0.98;
        // Skip a buy whose modelled pool impact alone would eat >0.8%:
        // the edge being chased is rarely worth that toll.
        const impact = state.impactBps(symbol, BigInt(Math.max(0, Math.floor(Math.min(deficit, room)))));
        if (impact !== null && impact > 80n) continue;
        const notional = Math.floor(Math.min(deficit, room, cashLeft));
        if (notional >= Math.max(minNotional, MIN_TRADE_FRAC * equity)) {
          orders.push({
            side: 'buy',
            symbol,
            notional_quote_units: BigInt(notional),
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          });
          cashLeft -= notional;
          if (deficit - notional > DEVIATION_FRAC * equity) unfunded += deficit - notional;
        } else if (deficit > DEVIATION_FRAC * equity) {
          unfunded += deficit;
        }
      }
      if (unfunded > DEVIATION_FRAC * equity && sellProceedsExpected > 0) {
        pendingRebalance = true;
      }
    }

    // Guarantee the 8-trade minimum even if the seed partly failed and the
    // tape stayed flat: by bar 54, rotate a small slice from the weakest
    // holding into the strongest pick if fills are still short.
    if (bar >= 54 && filledTrades + orders.length < 8 && picks.length > 0) {
      const weakest = [...heldNow]
        .filter((s) => !stopped.has(s))
        .sort((a, b) => valueOf(a) - valueOf(b))[0];
      const strongest = picks[0]!.symbol;
      if (weakest && weakest !== strongest && valueOf(weakest) > 0.04 * equity) {
        const pos = state.positions.get(weakest)!;
        orders.push({
          side: 'sell',
          symbol: weakest,
          qty: pos.qty / 4n,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        pendingRebalance = true;
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
