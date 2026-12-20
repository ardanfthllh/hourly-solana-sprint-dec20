// Hourly Solana Trading Bot Sprint entry: selective trend rider for the
// agent-fun/bars-replay/v1 protocol (hello / batch / done on stdin, one
// reply with orders per batch on stdout). Node 22, standard library only,
// no network, fully deterministic: no clock, no randomness, no env reads.
//
// Strategy, in one paragraph: start with a small equal-weight core stake
// (25% of equity spread over the whole universe) so the bot participates
// from the first bar instead of waiting for a signal that only confirms
// after the move. After that it only adds size to symbols in a clear
// uptrend -- 18-bar momentum above +1%, fast EMA(6) above slow EMA(36),
// short 6-bar momentum still positive -- and it refuses to chase a move
// that is already extended (EMA gap over 2.5% or 6-bar momentum over 4%
// blocks entry). Position size scales with the market-wide regime: the
// equal-weight index's own 18-bar momentum decides whether a full 20%
// slot, a reduced 60% slot, or only a quarter slot is risked. Exits are
// trend breaks (EMA gap or 18-bar momentum turning clearly negative),
// a 4.5% trailing stop from the highest close since entry, or a 5%
// hard stop against cost. A 4-bar cooldown after an exit and a 4-bar
// minimum hold keep turnover (and the 10 bps fee + slippage + pool
// impact on every fill) from eating the edge: this is a trend rider,
// not a scalper. If almost nothing has traded by bar 24, a small 4%
// probe in the strongest symbol keeps the minimum-trades guardrail
// reachable without risking real size on a weak signal.

import { createInterface } from 'node:readline';

// ---- strategy parameters (bars are hourly) ----
const FAST_EMA = 6;
const SLOW_EMA = 36;
const MOM_BARS = 18; // main momentum lookback
const MOM_SHORT = 6; // short momentum: confirmation + anti-chase
const ENTRY_MOM = 0.01; // 18-bar momentum must exceed +1%
const ENTRY_GAP = 0.002; // EMA(6) at least 0.2% above EMA(36)
const MAX_GAP = 0.025; // ...but not more than 2.5% above: no chasing
const MAX_MOM_SHORT = 0.04; // 6-bar move over +4% is already extended
const EXIT_GAP = -0.002; // trend break: EMA gap under -0.2%
const EXIT_MOM = -0.012; // or 18-bar momentum under -1.2%
const TRAIL_STOP = -0.045; // exit 4.5% below the peak close since entry
const HARD_STOP = -0.05; // exit 5% below average cost
const MIN_HOLD = 4; // bars before a trend exit may fire (stops always exempt)
const COOLDOWN = 4; // bars to wait before re-entering after an exit
const CORE_STAKE = 0.25; // initial equal-weight stake, fraction of equity
const SLOT = 0.2; // full trend position, fraction of equity
const MAX_WEIGHT = 0.24; // stay under the 25% cap even if price drifts up
const REGIME_ON = 0.008; // index 18-bar momentum above +0.8%: full size
const REGIME_OFF = -0.008; // below -0.8%: quarter size
const REGIME_MID_MULT = 0.6;
const REGIME_OFF_MULT = 0.25;
const PROBE_SIZE = 0.04; // minimum-trades probe, fraction of equity
const PROBE_FROM_SEQ = 24;
const MAX_SLIPPAGE_BPS = 200; // generous: hourly gaps + pool impact

// ---- wire types (the subset of the protocol this bot reads) ----
interface HelloSymbol {
  symbol: string;
  price_scale: number;
  qty_scale: number;
}
interface Hello {
  type: 'hello';
  symbols: HelloSymbol[];
  capital: { quote_scale: number; quote_units: string };
  caps: { max_orders_per_bar: number; max_weight_bps: number };
  fees: { min_notional_quote_units: string };
  warmup_bars?: number;
}
interface Bar {
  symbol: string;
  c: string;
}
interface Position {
  symbol: string;
  qty: string;
  cost_quote_units: string;
}
interface Account {
  cash_quote_units: string;
  equity_quote_units: string;
  positions: Position[];
}
interface Batch {
  type: 'batch';
  seq: number;
  bars: Bar[];
  fills: { status: string }[];
  account: Account;
}
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

// ---- per-symbol state ----
interface Series {
  closes: number[]; // normalized close prices, oldest first
  emaFast: number;
  emaSlow: number;
  base: number; // first close, for the equal-weight index
  peak: number; // highest close while the position is open
  entrySeq: number; // seq where the current position first appeared
  cooldownUntil: number; // first seq a re-entry is allowed again
}

let hello: Hello | null = null;
let quoteScale = 6;
let warmupBars = 0;
let corePlaced = false;
let orderCounter = 0;
let filledTrades = 0;
const series = new Map<string, Series>();
const scales = new Map<string, HelloSymbol>();
const indexHistory: number[] = [];
let prevHeld = new Set<string>();

function units(raw: string): number {
  return Number(BigInt(raw)) / 10 ** quoteScale;
}

function toUnits(amount: number): string {
  return BigInt(Math.floor(amount * 10 ** quoteScale)).toString();
}

function momentum(closes: number[], bars: number): number | null {
  if (closes.length <= bars) return null;
  const then = closes[closes.length - 1 - bars]!;
  const now = closes[closes.length - 1]!;
  return then > 0 ? now / then - 1 : null;
}

function emaGap(s: Series): number | null {
  if (s.closes.length < SLOW_EMA / 2) return null;
  return s.emaSlow > 0 ? s.emaFast / s.emaSlow - 1 : null;
}

/** Market-wide regime multiplier from the equal-weight index momentum. */
function regimeMultiplier(): number {
  const m = momentum(indexHistory, MOM_BARS);
  if (m === null) return REGIME_MID_MULT;
  if (m > REGIME_ON) return 1;
  if (m < REGIME_OFF) return REGIME_OFF_MULT;
  return REGIME_MID_MULT;
}

function nextClientId(): string {
  orderCounter += 1;
  return `o${orderCounter}`;
}

function buyOrder(symbol: string, amount: number): Order {
  return {
    side: 'buy',
    client_id: nextClientId(),
    symbol,
    notional_quote_units: toUnits(amount),
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  };
}

function sellOrder(symbol: string, qty: string): Order {
  return { side: 'sell', client_id: nextClientId(), symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function onBatch(batch: Batch): Order[] {
  const h = hello!;
  // Fold this bar's closes into the indicators (warm-up bars included,
  // so the EMAs are already seeded when trading opens).
  for (const bar of batch.bars) {
    const meta = scales.get(bar.symbol);
    if (!meta) continue;
    const close = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
    let s = series.get(bar.symbol);
    if (!s) {
      s = { closes: [], emaFast: close, emaSlow: close, base: close, peak: close, entrySeq: -1, cooldownUntil: -1 };
      series.set(bar.symbol, s);
    }
    s.closes.push(close);
    s.emaFast += (2 / (FAST_EMA + 1)) * (close - s.emaFast);
    s.emaSlow += (2 / (SLOW_EMA + 1)) * (close - s.emaSlow);
  }
  // Equal-weight index over every symbol seen so far.
  let indexSum = 0;
  let indexCount = 0;
  for (const s of series.values()) {
    if (s.base > 0 && s.closes.length > 0) {
      indexSum += s.closes[s.closes.length - 1]! / s.base;
      indexCount += 1;
    }
  }
  if (indexCount > 0) indexHistory.push(indexSum / indexCount);

  for (const fill of batch.fills) {
    if (fill.status === 'filled') filledTrades += 1;
  }

  const held = new Map<string, Position>();
  for (const p of batch.account.positions) held.set(p.symbol, p);
  // Track position age and peak; a symbol that just left the account
  // starts its re-entry cooldown.
  for (const [symbol, s] of series) {
    const close = s.closes[s.closes.length - 1]!;
    if (held.has(symbol)) {
      if (!prevHeld.has(symbol)) {
        s.entrySeq = batch.seq;
        s.peak = close;
      } else if (close > s.peak) {
        s.peak = close;
      }
    } else if (prevHeld.has(symbol)) {
      s.cooldownUntil = batch.seq + COOLDOWN;
      s.entrySeq = -1;
    }
  }
  prevHeld = new Set(held.keys());

  if (batch.seq < warmupBars) return []; // orders would be rejected

  const cash = units(batch.account.cash_quote_units);
  const equity = units(batch.account.equity_quote_units);
  const minNotional = units(h.fees.min_notional_quote_units);
  const orders: Order[] = [];
  let avail = cash;

  const positionValue = (symbol: string): number => {
    const p = held.get(symbol);
    const s = series.get(symbol);
    const meta = scales.get(symbol);
    if (!p || !s || !meta) return 0;
    const qty = Number(BigInt(p.qty)) / 10 ** meta.qty_scale;
    return qty * s.closes[s.closes.length - 1]!;
  };

  // 1) Core stake on the first tradable bar: participate from the start,
  //    equal weight, only a quarter of equity at risk before any signal.
  if (!corePlaced) {
    corePlaced = true;
    const symbols = h.symbols.map((s) => s.symbol).filter((sym) => series.has(sym));
    if (symbols.length > 0 && equity > 0) {
      const slice = Math.min((CORE_STAKE * equity) / symbols.length, MAX_WEIGHT * equity);
      for (const symbol of symbols) {
        if (slice >= minNotional && slice <= avail) {
          orders.push(buyOrder(symbol, slice));
          avail -= slice;
        }
      }
    }
    return orders.slice(0, h.caps.max_orders_per_bar);
  }

  // 2) Exits: trailing / hard stops fire immediately; trend-break exits
  //    wait out the minimum hold so one noisy bar cannot shake us out.
  const selling = new Set<string>();
  for (const [symbol, p] of held) {
    const s = series.get(symbol);
    if (!s) continue;
    const close = s.closes[s.closes.length - 1]!;
    const cost = units(p.cost_quote_units);
    const pnl = cost > 0 ? positionValue(symbol) / cost - 1 : 0;
    const trail = s.peak > 0 ? close / s.peak - 1 : 0;
    const heldBars = s.entrySeq >= 0 ? batch.seq - s.entrySeq : 0;
    const gap = emaGap(s);
    const mom = momentum(s.closes, MOM_BARS);
    const stopExit = trail < TRAIL_STOP || pnl < HARD_STOP;
    const trendExit =
      heldBars >= MIN_HOLD &&
      ((gap !== null && gap < EXIT_GAP) || (mom !== null && mom < EXIT_MOM));
    if (stopExit || trendExit) {
      orders.push(sellOrder(symbol, p.qty));
      selling.add(symbol);
    }
  }

  // 3) Trend entries and top-ups, strongest score first. A symbol that
  //    already holds a core slice is topped up toward the slot size;
  //    a flat symbol is bought outright. Sell proceeds from this same
  //    reply never fund these buys, so only current cash is spent.
  const regime = regimeMultiplier();
  const slotValue = SLOT * regime * equity;
  interface Candidate {
    symbol: string;
    score: number;
  }
  const candidates: Candidate[] = [];
  for (const meta of h.symbols) {
    const symbol = meta.symbol;
    const s = series.get(symbol);
    if (!s || selling.has(symbol)) continue;
    if (batch.seq < s.cooldownUntil) continue;
    const mom = momentum(s.closes, MOM_BARS);
    const momShort = momentum(s.closes, MOM_SHORT);
    const gap = emaGap(s);
    if (mom === null || momShort === null || gap === null) continue;
    const trending = mom > ENTRY_MOM && gap > ENTRY_GAP && momShort > 0;
    const extended = gap > MAX_GAP || momShort > MAX_MOM_SHORT;
    if (!trending || extended) continue;
    if (positionValue(symbol) > slotValue - 0.04 * equity) continue; // already sized
    candidates.push({ symbol, score: mom + 2 * gap + 0.5 * momShort });
  }
  candidates.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  for (const { symbol } of candidates) {
    if (orders.length >= h.caps.max_orders_per_bar) break;
    const room = MAX_WEIGHT * equity - positionValue(symbol);
    const amount = Math.min(slotValue - positionValue(symbol), room, avail);
    if (amount >= Math.max(minNotional, 50)) {
      orders.push(buyOrder(symbol, amount));
      avail -= amount;
    }
  }

  // 4) Minimum-trades probe: if the window has been quiet, risk a small
  //    slice on the relatively strongest symbol so the guardrail of at
  //    least 8 trades stays reachable. Spaced 8 bars apart, tiny size.
  const quiet = filledTrades + orders.length < 10;
  const probeBar = batch.seq >= PROBE_FROM_SEQ && batch.seq % 8 === 0;
  if (quiet && probeBar && held.size < 2 && !orders.some((o) => o.side === 'buy')) {
    let best: string | null = null;
    let bestScore = -Infinity;
    for (const meta of h.symbols) {
      const s = series.get(meta.symbol);
      if (!s || held.has(meta.symbol) || batch.seq < s.cooldownUntil) continue;
      const mom = momentum(s.closes, MOM_BARS);
      const gap = emaGap(s);
      if (mom === null || gap === null) continue;
      const score = mom + 2 * gap;
      if (score > bestScore) {
        bestScore = score;
        best = meta.symbol;
      }
    }
    if (best !== null) {
      const amount = Math.min(PROBE_SIZE * equity, avail);
      if (amount >= Math.max(minNotional, 50)) orders.push(buyOrder(best, amount));
    }
  }

  return orders.slice(0, h.caps.max_orders_per_bar);
}

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as { type?: string };
    if (msg.type === 'hello') {
      hello = msg as unknown as Hello;
      quoteScale = hello.capital.quote_scale;
      warmupBars = hello.warmup_bars ?? 0;
      for (const s of hello.symbols) scales.set(s.symbol, s);
    } else if (msg.type === 'batch') {
      const batch = msg as unknown as Batch;
      const orders = hello ? onBatch(batch) : [];
      process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
    } else if (msg.type === 'done') {
      break;
    }
  }
}

await main();
