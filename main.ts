// Steady Scalper — a paper-trading bot for pump.fun bonding curves.
//
// Idea: on pump.fun the edge is not in small scalps — the ~2.7% round-trip
// fee (1.25% curve fees per side plus tx fees) plus 2 slots of latency eat
// every weak signal. Offline analysis of the kit's 24h dev window (128k
// events, 1,222 mints) shows the edge concentrates in the most extreme
// breakouts, and only with wide exits that let winners run:
//
//   * mom +4% over 12 trades: ~35% win rate, ~0% forward return —
//     momentum-chasing at that level loses money after fees (dev grade
//     v1: Sharpe -0.82, net -0.60 SOL).
//   * mom +30% / buys>=8 with SL-10% / trail-12%: about break-even.
//   * mom +50% / buys>=8 with SL-20% / trail-30% armed at +30%:
//     +7.8% average net return per trade, 31% win rate, 13% of trades
//     gain >= 50% (dev-window model, latency + market impact included).
//     The hotter the 12-trade move, the better the continuation.
//     mom +40% (+6.7% avg net) is the sweet spot: nearly the +50% edge
//     with ~1.7x the distinct mints, which matters because the entry
//     needs round trips on at least 20 distinct mints in a 6h window —
//     at +50% the quietest 6h chunk of the dev window only shows 19
//     signal mints, while +40% shows 42+ in every chunk.
//
// So this bot only enters the strongest breakouts and rides them:
//
//   * Entry: a fresh coin (created within ~20 min) whose price rose >= 40%
//     over its last 12 trades, with buyers behind at least 8 of those 12,
//     real SOL reserves of at least 1 SOL (so a >= 0.01 SOL buy fits under
//     the size cap), at a uniform 0.05 SOL stake. A +30-40% coverage tier
//     was tried and REVERTED: it bought the same coins first at a small
//     stake, occupied the 5 position slots, and blocked the full-stake
//     entries — dev grade fell to -0.76 SOL with fewer distinct mints.
//     The uniform +40% tier is the final design.
//   * Size: 0.05 SOL per trade (or the size cap when smaller), at most
//     5 open positions, at most 3 entries per mint, with a cooldown after
//     an exit so the bot rotates across many distinct mints.
//   * Exit: no fixed take-profit — winners are ridden. Stop loss at -20%,
//     a trailing stop of -30% from the peak once +30% up, or a time exit
//     after ~3600 slots (~13 min).
//   * Guard: equity drawdown past 8% pauses new entries; past 20% the
//     bot flattens everything.
//
// Everything is deterministic: no clock, no Math.random, no environment
// reads. The only inputs are the harness batches.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type BuyInput,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ tuning

const STAKE_LAMPORTS = 50_000_000n; // 0.05 SOL per trade
const MIN_BUY_LAMPORTS = 12_000_000n; // 0.012 SOL: clears the 0.01 SOL round-trip bar
const MIN_REAL_RESERVE_LAMPORTS = 1_000_000_000n; // 1 SOL, so the size cap fits MIN_BUY
const BUY_SLIPPAGE_BPS = 1000;
const SELL_SLIPPAGE_BPS = 1000;

const MOM_WINDOW = 12; // trades in the momentum window
const MOM_MIN_RISE_BPS = 4000; // +40% over the window: strong breakouts
const MOM_MIN_BUYS = 8; // buyers behind at least 8 of the last 12 trades
const MIN_TRADES = 12;
const MIN_AGE_SLOTS = 20;
const MAX_AGE_SLOTS = 5400; // ~20 min at ~4.7 slots/s: only fresh coins
const MAX_FRESHNESS_GAP_SLOTS = 60; // last trade must be recent
const MAX_ENTRIES_PER_MINT = 3;
const REENTRY_COOLDOWN_SLOTS = 900;

const TAKE_PROFIT_BPS = 100000; // effectively off; the trailing stop does the real work
const STOP_LOSS_BPS = 2000; // -20%
const TRAIL_ARM_BPS = 3000; // trailing stop arms once +30% up
const TRAIL_DROP_BPS = 3000; // -30% from the peak after arming
const MAX_HOLD_SLOTS = 3600; // ~13 min time exit: frees slots for the next breakout

const DD_PAUSE_BPS = 800; // 8% equity drawdown: stop opening new trades
const DD_FLATTEN_BPS = 2000; // 20% equity drawdown: flatten everything

const HIST_LEN = 16; // trade prices kept per mint

// ------------------------------------------------------------------ helpers

/** Price of a curve in SOL per token, from virtual reserves. */
function curvePrice(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

/** Basis points of (now - ref) / ref, rounded toward zero. */
function riseBps(now: number, ref: number): number {
  if (ref <= 0) return 0;
  return Math.trunc(((now - ref) / ref) * 10_000);
}

// ------------------------------------------------------------------ per-mint tape

interface Tape {
  mint: string;
  createdSlot: number;
  firstPrice: number;
  lastPrice: number;
  lastTradeSlot: number;
  trades: number;
  /** Last HIST_LEN trade prices, oldest first. */
  hist: number[];
  /** Sides of the last MOM_WINDOW trades (1 = buy), oldest first. */
  sides: number[];
  complete: boolean;
  entries: number;
  lastExitSlot: number;
  roundTrips: number;
}

const tapes = new Map<string, Tape>();

function tapeFor(mint: string, slot: number): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = {
      mint,
      createdSlot: slot,
      firstPrice: 0,
      lastPrice: 0,
      lastTradeSlot: slot,
      trades: 0,
      hist: [],
      sides: [],
      complete: false,
      entries: 0,
      lastExitSlot: -1_000_000,
      roundTrips: 0,
    };
    tapes.set(mint, t);
  }
  return t;
}

// ------------------------------------------------------------------ positions

interface TrackedPosition {
  mint: string;
  entryPrice: number;
  peakPrice: number;
  entrySlot: number;
}

const tracked = new Map<string, TrackedPosition>();

// ------------------------------------------------------------------ run state

let buySeq = 0;
let sellSeq = 0;
let equityPeakLamports = 0n;
let buysSent = 0;
let sellsSent = 0;
let roundTripsDone = 0;
const roundTripMints = new Set<string>();

/** Mark-to-market equity in lamports (cash + positions at curve prices). */
function equityLamports(state: BotState): bigint {
  let equity = state.cash;
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    if (curve === undefined) continue;
    const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0) continue;
    equity += BigInt(Math.floor(Number(holding.token_amount) * price));
  }
  return equity;
}

// ------------------------------------------------------------------ the bot

await runBot({
  onHello(state) {
    equityPeakLamports = BigInt(state.hello.capital.lamports);
    console.error(
      `[steady-scalper] capital=${state.hello.capital.lamports} lamports ` +
        `maxPositions=${state.hello.caps.max_open_positions} latency=${state.hello.latency_slots}`,
    );
  },

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    const orders: OrderInput[] = [];

    // ---- 1. Fold fills: entry prices from buy fills, exits from sell fills.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      const tokens = BigInt(fill.token_amount);
      if (fill.side === 'buy' && tokens > 0n) {
        const quote = BigInt(fill.quote_lamports);
        const entryPrice = Number(quote) / Number(tokens);
        const prev = tracked.get(fill.mint);
        tracked.set(fill.mint, {
          mint: fill.mint,
          entryPrice,
          peakPrice: prev !== undefined ? Math.max(prev.peakPrice, entryPrice) : entryPrice,
          entrySlot: prev !== undefined ? prev.entrySlot : slot,
        });
      } else if (fill.side === 'sell') {
        const t = tapes.get(fill.mint);
        if (t !== undefined) {
          t.lastExitSlot = slot;
          t.roundTrips += 1;
        }
        if (!fill.client_id.startsWith('_')) {
          roundTripsDone += 1;
          roundTripMints.add(fill.mint);
        }
      }
    }

    // ---- 2. Fold events into the tapes.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const t = tapeFor(e.mint, e.slot);
        t.createdSlot = e.slot;
        const price = curvePrice(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (t.firstPrice === 0) t.firstPrice = price;
        t.lastPrice = price;
      } else if (e.event === 'TradeEvent') {
        const t = tapeFor(e.mint, e.slot);
        const price = curvePrice(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        t.lastPrice = price;
        t.lastTradeSlot = e.slot;
        t.trades += 1;
        t.hist.push(price);
        if (t.hist.length > HIST_LEN) t.hist.shift();
        t.sides.push(e.is_buy ? 1 : 0);
        if (t.sides.length > MOM_WINDOW) t.sides.shift();
      } else {
        const t = tapes.get(e.mint);
        if (t !== undefined) t.complete = true;
      }
    }

    // ---- 3. Reconcile tracked positions with the account.
    for (const [mint, holding] of state.positions) {
      if (!tracked.has(mint)) {
        // Position appeared without a buy fill we recorded (e.g. the fill
        // arrived in an earlier batch than this code saw). Estimate the
        // entry price from cost: cost covers ~1.25% curve fees plus one tx
        // fee, so divide them back out.
        const tx = state.txFeeLamports();
        const netCost = holding.cost_lamports > tx ? holding.cost_lamports - tx : holding.cost_lamports;
        const entryPrice =
          holding.token_amount > 0n ? Number(netCost) / Number(holding.token_amount) / 1.0125 : 0;
        const curve = state.curves.get(mint);
        const now = curve === undefined ? 0 : curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        tracked.set(mint, {
          mint,
          entryPrice: entryPrice > 0 ? entryPrice : now,
          peakPrice: now,
          entrySlot: slot,
        });
      }
    }
    for (const mint of [...tracked.keys()]) {
      if (!state.positions.has(mint)) tracked.delete(mint);
    }

    // ---- 4. Equity guard.
    const equity = equityLamports(state);
    if (equity > equityPeakLamports) equityPeakLamports = equity;
    const drawdownBps =
      equityPeakLamports > 0n
        ? Number(((equityPeakLamports - equity) * 10_000n) / equityPeakLamports)
        : 0;
    const flattenAll = drawdownBps >= DD_FLATTEN_BPS;
    const pauseEntries = flattenAll || drawdownBps >= DD_PAUSE_BPS;

    // ---- 5. Exits first: TP / SL / trailing / time, or flatten on deep DD.
    const sellPending = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') sellPending.add(p.order.mint);
    }
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (sellPending.has(mint)) continue; // a sell for this mint is already in flight
      const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      const pos = tracked.get(mint);
      if (pos === undefined) continue;
      if (price > pos.peakPrice) pos.peakPrice = price;

      let exit = flattenAll;
      let why = 'flatten';
      if (!exit && riseBps(price, pos.entryPrice) >= TAKE_PROFIT_BPS) {
        exit = true;
        why = 'take-profit';
      } else if (!exit && riseBps(price, pos.entryPrice) <= -STOP_LOSS_BPS) {
        exit = true;
        why = 'stop-loss';
      } else if (
        !exit &&
        riseBps(pos.peakPrice, pos.entryPrice) >= TRAIL_ARM_BPS &&
        riseBps(price, pos.peakPrice) <= -TRAIL_DROP_BPS
      ) {
        exit = true;
        why = 'trailing-stop';
      } else if (!exit && slot - pos.entrySlot >= MAX_HOLD_SLOTS) {
        exit = true;
        why = 'time-exit';
      }
      if (exit) {
        sellSeq += 1;
        orders.push({
          side: 'sell',
          client_id: `s${sellSeq}`,
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        sellsSent += 1;
        console.error(`[steady-scalper] sell ${mint.slice(0, 8)} ${why} entry=${pos.entryPrice} price=${price}`);
      }
    }

    // ---- 6. Entries: scan mints that traded or were created this batch.
    if (!pauseEntries && orders.length < state.hello.caps.max_orders_per_batch) {
      const tx = state.txFeeLamports();
      let free = state.freeCashLamports();
      // Subtract sells already queued this batch: their tx fees are not in
      // freeCashLamports yet (they are not pending until sent).
      free -= BigInt(orders.length) * tx;
      let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
      // Mints queued for sale this batch free a slot once the sell fills,
      // but not yet: count only genuinely free slots.
      const seenThisBatch = new Set<string>();
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent' && e.event !== 'CreateEvent') continue;
        if (!seenThisBatch.add(e.mint)) continue;
        if (slotsFree <= 0 || free < MIN_BUY_LAMPORTS + tx) break;
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        const t = tapes.get(e.mint);
        if (t === undefined || t.complete) continue;
        if (state.positions.has(e.mint)) continue;
        let buyPending = false;
        for (const p of state.pending.values()) {
          if (p.order.side === 'buy' && p.order.mint === e.mint) {
            buyPending = true;
            break;
          }
        }
        if (buyPending) continue;
        const age = slot - t.createdSlot;
        if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;
        if (t.trades < MIN_TRADES) continue;
        if (slot - t.lastTradeSlot > MAX_FRESHNESS_GAP_SLOTS) continue;
        if (t.entries >= MAX_ENTRIES_PER_MINT) continue;
        if (slot - t.lastExitSlot < REENTRY_COOLDOWN_SLOTS) continue;
        if (t.hist.length < MOM_WINDOW) continue;
        const refPrice = t.hist[t.hist.length - MOM_WINDOW];
        if (refPrice <= 0) continue;
        if (riseBps(t.lastPrice, refPrice) < MOM_MIN_RISE_BPS) continue;
        let windowBuys = 0;
        for (const s of t.sides) windowBuys += s;
        if (t.sides.length < MOM_WINDOW || windowBuys < MOM_MIN_BUYS) continue;
        const curve = state.curves.get(e.mint);
        if (curve === undefined || curve.complete) continue;
        if (curve.real_quote_reserves < MIN_REAL_RESERVE_LAMPORTS) continue;
        const cap = state.maxBuyLamports(e.mint);
        if (cap < MIN_BUY_LAMPORTS) continue;
        const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
        if (amount < MIN_BUY_LAMPORTS) continue;
        if (free < amount + tx) continue;
        buySeq += 1;
        orders.push({
          side: 'buy',
          client_id: `b${buySeq}`,
          mint: e.mint,
          quote_lamports: amount,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        buysSent += 1;
        t.entries += 1;
        free -= amount + tx;
        slotsFree -= 1;
        console.error(
          `[steady-scalper] buy ${e.mint.slice(0, 8)} amount=${amount} rise12=${riseBps(t.lastPrice, refPrice)}bps buys=${windowBuys}/${t.sides.length}`,
        );
      }
    }

    return orders;
  },

  onDone(state, done) {
    console.error(
      `[steady-scalper] done reason=${done.reason} cash=${state.cash} ` +
        `buys=${buysSent} sells=${sellsSent} roundTrips=${roundTripsDone} ` +
        `distinctMints=${roundTripMints.size} openPositions=${state.positions.size}`,
    );
  },
});
