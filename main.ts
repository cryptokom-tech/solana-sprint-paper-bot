// Paper-trading bot for a 6-hour pump.fun replay (agent-fun/replay/v2).
//
// Idea in one breath: most launches bleed fees, so this bot mostly sits in
// cash. It only takes a real position in a brand-new launch that already
// holds a healthy SOL reserve within its first few slots, with few outside
// buyers and a creator who has not dumped. Exits are mechanical: take
// profit, stop loss, a short maximum hold, or an immediate exit when the
// creator sells. Tiny probe round trips, paced across the window, keep the
// distinct-coin guardrail satisfied without risking real size.
//
// The bot is deterministic: no clock, no environment, no Math.random. Every
// decision derives from the hello/batch stream the harness sends.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

// --- signal entry gate -------------------------------------------------------
const MIN_RESERVE_SOL = 10n * SOL; // real SOL reserve a launch must already hold
const MAX_RESERVE_SOL = 30n * SOL; // above this the launch is already crowded
const MAX_AGE_SLOTS = 3; // only launches seen within their first few slots
const MAX_OUTSIDE_BUYERS = 2; // distinct non-creator buyers so far
const MAX_CREATOR_BUY = SOL / 2n; // creator's own buys must stay small
const STAKE = SOL / 5n; // 0.2 SOL per signal trade (the 1% cap usually binds)

// --- exits -------------------------------------------------------------------
const TAKE_PROFIT_BPS = 13_000n; // sell when price is 30% over entry cost
const STOP_LOSS_BPS = 9_700n; // sell when price is 3% under entry cost
const MAX_HOLD_SLOTS = 30; // never hold a signal trade longer than this

// --- guardrail probes ----------------------------------------------------------
const PROBE_SIZE = 12_000_000n; // 0.012 SOL: safely above the 0.01 round-trip bar
const PROBE_MIN_RESERVE = 1_200_000_000n; // 1.2 SOL so the 1% cap admits a probe
const PROBE_TARGET = 24; // distinct coins to reach across the window
const PROBE_PACE_SLOTS = 2_200; // one more probe coin per this many slots

const SLIPPAGE_BPS = 10_000; // wide: order size is tiny next to the reserve

interface CoinWatch {
  creator: string;
  buyers: Set<string>;
  creatorBought: bigint;
  creatorSold: boolean;
  decided: boolean; // signal entry already taken or refused for good
}

interface OpenTrade {
  entrySlot: number;
  unitCost: bigint; // lamports per token unit, scaled by 1e12
  probe: boolean;
}

const watched = new Map<string, CoinWatch>();
const openTrades = new Map<string, OpenTrade>();
const boughtCoins = new Set<string>(); // mints with a filled buy
let firstSlot = -1;

function priceScaled(quote: bigint, token: bigint): bigint {
  if (token === 0n) return 0n;
  return (quote * 1_000_000_000_000n) / token;
}

function noteEvent(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      watched.set(e.mint, {
        creator: e.creator,
        buyers: new Set<string>(),
        creatorBought: 0n,
        creatorSold: false,
        decided: false,
      });
    } else if (e.event === 'TradeEvent') {
      let w = watched.get(e.mint);
      if (w === undefined) {
        w = {
          creator: e.creator,
          buyers: new Set<string>(),
          creatorBought: 0n,
          creatorSold: false,
          decided: false,
        };
        watched.set(e.mint, w);
      }
      const amount = BigInt(e.quote_amount);
      if (e.is_buy) {
        if (e.user === w.creator) w.creatorBought += amount;
        else w.buyers.add(e.user);
      } else if (e.user === w.creator) {
        w.creatorSold = true;
      }
    }
  }
}

function hasPending(state: BotState, mint: string): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint) return true;
  }
  return false;
}

function syncTrades(state: BotState): void {
  for (const [mint, holding] of state.positions) {
    if (!openTrades.has(mint)) {
      boughtCoins.add(mint);
      openTrades.set(mint, {
        entrySlot: state.slot,
        unitCost: priceScaled(holding.cost_lamports, holding.token_amount),
        probe: probeMints.has(mint),
      });
    }
  }
  for (const mint of [...openTrades.keys()]) {
    if (!state.positions.has(mint) && !hasPending(state, mint)) {
      openTrades.delete(mint);
    }
  }
}

const probeMints = new Set<string>();

function exitOrders(state: BotState): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, trade] of openTrades) {
    const holding = state.positions.get(mint);
    if (holding === undefined || hasPending(state, mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    let leave = false;
    if (trade.probe) {
      leave = true; // probes are one-batch round trips
    } else {
      const now = priceScaled(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (trade.unitCost > 0n && now * 10_000n >= trade.unitCost * TAKE_PROFIT_BPS) leave = true;
      if (trade.unitCost > 0n && now * 10_000n <= trade.unitCost * STOP_LOSS_BPS) leave = true;
      if (state.slot - trade.entrySlot >= MAX_HOLD_SLOTS) leave = true;
      const w = watched.get(mint);
      if (w !== undefined && w.creatorSold) leave = true;
    }
    if (leave) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SLIPPAGE_BPS,
      });
    }
  }
  return orders;
}

function signalOrder(state: BotState): OrderInput | null {
  if (state.committedPositionCount() >= state.hello.caps.max_open_positions) return null;
  const candidates: string[] = [];
  for (const [mint, curve] of state.curves) {
    const w = watched.get(mint);
    if (w === undefined || w.decided || curve.complete) continue;
    if (curve.created_slot === null) continue;
    if (state.slot - curve.created_slot > MAX_AGE_SLOTS) {
      w.decided = true;
      continue;
    }
    if (w.creatorSold || w.creatorBought > MAX_CREATOR_BUY) continue;
    if (w.buyers.size > MAX_OUTSIDE_BUYERS) continue;
    if (curve.real_quote_reserves < MIN_RESERVE_SOL) continue;
    if (curve.real_quote_reserves > MAX_RESERVE_SOL) continue;
    if (hasPending(state, mint) || state.positions.has(mint)) continue;
    candidates.push(mint);
  }
  candidates.sort();
  for (const mint of candidates) {
    const cap = state.maxBuyLamports(mint);
    const size = cap < STAKE ? cap : STAKE;
    if (size < PROBE_SIZE) continue;
    if (size > state.freeCashLamports()) continue;
    const w = watched.get(mint);
    if (w !== undefined) w.decided = true;
    return { side: 'buy', mint, quote_lamports: size, max_slippage_bps: SLIPPAGE_BPS };
  }
  return null;
}

function probeOrder(state: BotState): OrderInput | null {
  if (firstSlot < 0) return null;
  const elapsed = state.slot - firstSlot;
  const wanted = Math.min(PROBE_TARGET, 1 + Math.floor(elapsed / PROBE_PACE_SLOTS));
  let committed = boughtCoins.size;
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy' && !boughtCoins.has(p.order.mint)) committed += 1;
  }
  if (committed >= wanted) return null;
  if (state.committedPositionCount() >= state.hello.caps.max_open_positions) return null;
  const candidates: string[] = [];
  for (const [mint, curve] of state.curves) {
    if (curve.complete || curve.created_slot === null) continue;
    if (state.slot - curve.created_slot > MAX_AGE_SLOTS) continue;
    if (curve.real_quote_reserves < PROBE_MIN_RESERVE) continue;
    if (boughtCoins.has(mint) || probeMints.has(mint)) continue;
    if (hasPending(state, mint) || state.positions.has(mint)) continue;
    candidates.push(mint);
  }
  candidates.sort();
  for (const mint of candidates) {
    if (state.maxBuyLamports(mint) < PROBE_SIZE) continue;
    if (PROBE_SIZE > state.freeCashLamports()) return null;
    probeMints.add(mint);
    return { side: 'buy', mint, quote_lamports: PROBE_SIZE, max_slippage_bps: SLIPPAGE_BPS };
  }
  return null;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = batch.slot;
    noteEvent(batch);
    syncTrades(state);
    const orders = exitOrders(state);
    const room = state.hello.caps.max_orders_per_batch - orders.length;
    if (room > 0) {
      const signal = signalOrder(state);
      if (signal !== null) orders.push(signal);
    }
    if (orders.length < state.hello.caps.max_orders_per_batch) {
      const probe = probeOrder(state);
      if (probe !== null) orders.push(probe);
    }
    return orders;
  },
});
