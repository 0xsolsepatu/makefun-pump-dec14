// Entrypoint for the second-wave dip-reversion paper bot.
//
// The harness says hello once, then sends one batch per slot; for each batch
// we answer with the orders decided on that slot. This file is the bookkeeper:
// it folds every batch's events and fills into a per-mint memory (peak price,
// trough, peak reserve, who bought, whether the creator ever sold), asks the
// pure rules in strategy.ts who to buy and who to sell, and returns orders.
// No clock, no environment, no randomness: the same batches always produce
// the same orders, byte for byte, across the grader's two executions.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';
import {
  BASE_PARAMS,
  entryVerdict,
  exitReason,
  pacedParams,
  sizeBuyLamports,
  spotPrice,
} from './strategy.ts';

const LAMPORTS_PER_SOL = 1_000_000_000;
const MAX_BUYS_PER_BATCH = 2;
// Peak tracking starts once a coin is past its first moments and holds some
// real SOL, so the "peak" is the first wave's high, not the create print.
const PEAK_TRACK_MIN_AGE_SLOTS = 40;
const PEAK_TRACK_MIN_RESERVE_SOL = 2.5;
// A rejected or failed buy waits this many slots before the mint is retried.
const BUY_RETRY_COOLDOWN_SLOTS = 25;

interface MintMemory {
  firstSeenSlot: number;
  createdSlot: number | null;
  creator: string | null;
  lastTradeSlot: number;
  tradesSeen: number;
  buyers: Set<string>;
  buySolByUser: Map<string, number>;
  totalBuySol: number;
  creatorSoldSlot: number | null;
  peakPrice: number;
  troughPrice: number;
  peakReserveSol: number;
  reserveSamples: { slot: number; sol: number }[];
  complete: boolean;
  retryAfterSlot: number;
}

interface OpenTrade {
  entryPrice: number;
  entrySlot: number;
  peakPriceAtEntry: number;
  entryReserveSol: number;
}

const memory = new Map<string, MintMemory>();
const pendingBuys = new Map<string, { peakPrice: number; reserveSol: number }>();
const pendingSells = new Set<string>();
const openTrades = new Map<string, OpenTrade>();
const tradedMints = new Set<string>();
const distinctBought = new Set<string>();
let firstBatchSlot: number | null = null;
let lastPruneSlot = 0;

function memoryFor(mint: string, slot: number): MintMemory {
  let mem = memory.get(mint);
  if (mem === undefined) {
    mem = {
      firstSeenSlot: slot,
      createdSlot: null,
      creator: null,
      lastTradeSlot: slot,
      tradesSeen: 0,
      buyers: new Set(),
      buySolByUser: new Map(),
      totalBuySol: 0,
      creatorSoldSlot: null,
      peakPrice: 0,
      troughPrice: 0,
      peakReserveSol: 0,
      reserveSamples: [],
      complete: false,
      retryAfterSlot: 0,
    };
    memory.set(mint, mem);
  }
  return mem;
}

function ageSlots(mem: MintMemory, slot: number): number {
  return slot - (mem.createdSlot ?? mem.firstSeenSlot);
}

// Fold one price/reserve observation into the peak and trough trackers. A new
// peak resets the trough: the dip we measure is always the fall from the most
// recent high, and the bounce is measured off the low since that high.
function observe(mem: MintMemory, slot: number, price: number, reserveSol: number): void {
  if (price <= 0) return;
  if (ageSlots(mem, slot) < PEAK_TRACK_MIN_AGE_SLOTS) return;
  if (reserveSol < PEAK_TRACK_MIN_RESERVE_SOL && mem.peakPrice === 0) return;
  if (reserveSol > mem.peakReserveSol) mem.peakReserveSol = reserveSol;
  if (price > mem.peakPrice) {
    mem.peakPrice = price;
    mem.troughPrice = price;
  } else if (mem.troughPrice === 0 || price < mem.troughPrice) {
    mem.troughPrice = price;
  }
}

function rememberReserve(mem: MintMemory, slot: number, reserveSol: number): void {
  mem.reserveSamples.push({ slot, sol: reserveSol });
  // Keep roughly the last 400 slots of samples; drain checks look back 50.
  while (mem.reserveSamples.length > 2 && mem.reserveSamples[1].slot < slot - 400) {
    mem.reserveSamples.shift();
  }
}

// Reserve as it stood about `window` slots ago: the last sample at or before
// that slot, or the earliest sample we have when history is shorter.
function reserveAgo(mem: MintMemory, slot: number, window: number): number {
  const target = slot - window;
  let chosen = mem.reserveSamples.length > 0 ? mem.reserveSamples[0].sol : 0;
  for (const sample of mem.reserveSamples) {
    if (sample.slot > target) break;
    chosen = sample.sol;
  }
  return chosen;
}

function foldEvents(batch: Batch): void {
  for (const event of batch.events) {
    const mem = memoryFor(event.mint, event.slot);
    if (event.event === 'CreateEvent') {
      mem.createdSlot = event.slot;
      mem.creator = event.creator;
      const price = spotPrice(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
      observe(mem, event.slot, price, 0);
      rememberReserve(mem, event.slot, 0);
    } else if (event.event === 'TradeEvent') {
      if (mem.creator === null) mem.creator = event.creator;
      mem.tradesSeen += 1;
      mem.lastTradeSlot = event.slot;
      const solAmount = Number(BigInt(event.sol_amount)) / LAMPORTS_PER_SOL;
      if (event.is_buy) {
        mem.buyers.add(event.user);
        mem.buySolByUser.set(event.user, (mem.buySolByUser.get(event.user) ?? 0) + solAmount);
        mem.totalBuySol += solAmount;
      } else if (mem.creator !== null && event.user === mem.creator && mem.creatorSoldSlot === null) {
        mem.creatorSoldSlot = event.slot;
      }
      const reserveSol = Number(BigInt(event.real_quote_reserves)) / LAMPORTS_PER_SOL;
      const price = spotPrice(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
      observe(mem, event.slot, price, reserveSol);
      rememberReserve(mem, event.slot, reserveSol);
    } else {
      mem.complete = true;
    }
  }
}

// Fills tell us what our earlier orders actually did. A filled buy opens the
// trade record the exit rules need; a rejected or failed buy just cools the
// mint down. Harness closes (complete/flatten/writeoff) clear the record.
function foldFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.side === 'buy') {
      const pending = pendingBuys.get(fill.mint);
      pendingBuys.delete(fill.mint);
      if (fill.status === 'filled') {
        distinctBought.add(fill.mint);
        const tokens = Number(BigInt(fill.token_amount));
        const spent = Number(BigInt(fill.quote_lamports));
        openTrades.set(fill.mint, {
          entryPrice: tokens > 0 ? spent / tokens : 0,
          entrySlot: fill.slot,
          peakPriceAtEntry: pending?.peakPrice ?? 0,
          entryReserveSol: pending?.reserveSol ?? 0,
        });
      } else {
        const mem = memory.get(fill.mint);
        if (mem !== undefined) mem.retryAfterSlot = batch.slot + BUY_RETRY_COOLDOWN_SLOTS;
      }
    } else {
      pendingSells.delete(fill.mint);
      if (fill.status === 'filled') {
        openTrades.delete(fill.mint);
        tradedMints.add(fill.mint);
      }
      // A rejected or failed sell leaves the position open; the exit rules
      // will simply ask again on the next batch.
    }
  }
}

// Drop memories of coins that went quiet long ago and that we neither hold nor
// have orders in, so a six-hour window cannot grow the map without bound.
function pruneMemory(state: BotState, slot: number): void {
  if (slot - lastPruneSlot < 2000) return;
  lastPruneSlot = slot;
  for (const [mint, mem] of memory) {
    const busy = state.positions.has(mint) || pendingBuys.has(mint) || pendingSells.has(mint);
    if (!busy && slot - mem.lastTradeSlot > 6000) memory.delete(mint);
  }
}

function decideOrders(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (firstBatchSlot === null) firstBatchSlot = slot;
  foldEvents(batch);
  foldFills(batch);
  pruneMemory(state, slot);

  const { params } = pacedParams(BASE_PARAMS, slot - firstBatchSlot, distinctBought.size);
  const orders: OrderInput[] = [];
  const orderCap = state.hello.caps.max_orders_per_batch;

  // Exits first: freeing a position slot matters more than opening a new one,
  // and a stop or rug signal should never wait behind fresh buys.
  for (const [mint, holding] of state.positions) {
    if (orders.length >= orderCap) break;
    if (pendingSells.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const mem = memory.get(mint);
    const price = spotPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    let trade = openTrades.get(mint);
    if (trade === undefined) {
      // A position without a record (should not happen): anchor exits to the
      // current price and this slot rather than holding it blind.
      trade = { entryPrice: price, entrySlot: slot, peakPriceAtEntry: mem?.peakPrice ?? 0, entryReserveSol: 0 };
      openTrades.set(mint, trade);
    }
    const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
    const creatorDumped =
      mem !== undefined && mem.creatorSoldSlot !== null && mem.creatorSoldSlot >= trade.entrySlot;
    const reserveCollapsed =
      trade.entryReserveSol > 0 && reserveSol < 0.45 * trade.entryReserveSol;
    const reason = exitReason(
      {
        price,
        entryPrice: trade.entryPrice,
        peakPriceAtEntry: trade.peakPriceAtEntry,
        heldSlots: slot - trade.entrySlot,
        rugSignal: creatorDumped || reserveCollapsed,
      },
      params,
    );
    if (reason !== null) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: params.sellSlippageBps,
      });
      pendingSells.add(mint);
      console.error(`slot ${slot} sell ${mint} (${reason})`);
    }
  }

  // Entries: rank every coin that passes the dip rules and buy the best few
  // that fit the open-position cap and the cash we actually have free.
  const freeSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
  if (freeSlots > 0 && orders.length < orderCap) {
    let freeCash = state.freeCashLamports();
    const txFee = state.txFeeLamports();
    const candidates: { mint: string; score: number; size: bigint; peakPrice: number; reserveSol: number }[] = [];

    for (const [mint, mem] of memory) {
      if (state.positions.has(mint) || pendingBuys.has(mint)) continue;
      if (slot < mem.retryAfterSlot) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
      const price = spotPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      // The curve's latest reserves may be newer than the last event we folded
      // (marks for held coins); keep the peak honest with what we see now.
      observe(mem, slot, price, reserveSol);
      let largestBuyerSol = 0;
      for (const sol of mem.buySolByUser.values()) {
        if (sol > largestBuyerSol) largestBuyerSol = sol;
      }
      const verdict = entryVerdict(
        {
          ageSlots: ageSlots(mem, slot),
          reserveSol,
          distinctBuyers: mem.buyers.size,
          tradesSeen: mem.tradesSeen,
          price,
          peakPrice: mem.peakPrice,
          troughPrice: mem.troughPrice,
          peakReserveSol: mem.peakReserveSol,
          creatorHasSold: mem.creatorSoldSlot !== null,
          largestBuyerSol,
          totalBuySol: mem.totalBuySol,
          reserveDrainWindowAgoSol: reserveAgo(mem, slot, params.drainWindowSlots),
          complete: mem.complete,
          alreadyTraded: tradedMints.has(mint),
        },
        params,
      );
      if (!verdict.take) continue;
      const size = sizeBuyLamports(state.maxBuyLamports(mint), freeCash, txFee, params);
      if (size === 0n) continue;
      candidates.push({ mint, score: verdict.score, size, peakPrice: mem.peakPrice, reserveSol });
    }

    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    const buysWanted = Math.min(freeSlots, MAX_BUYS_PER_BATCH, orderCap - orders.length);
    for (const candidate of candidates.slice(0, buysWanted)) {
      if (candidate.size + txFee > freeCash) continue;
      orders.push({
        side: 'buy',
        mint: candidate.mint,
        quote_lamports: candidate.size,
        max_slippage_bps: params.buySlippageBps,
      });
      pendingBuys.set(candidate.mint, {
        peakPrice: candidate.peakPrice,
        reserveSol: candidate.reserveSol,
      });
      freeCash -= candidate.size + txFee;
      console.error(
        `slot ${slot} buy ${candidate.mint} size=${candidate.size} score=${candidate.score.toFixed(4)}`,
      );
    }
  }

  return orders;
}

await runBot({
  onHello(state) {
    console.error(
      `hello: capital=${state.hello.capital.lamports} latency=${state.hello.latency_slots} slots, ` +
        `max ${state.hello.caps.max_open_positions} positions, orders capped per batch at ` +
        `${state.hello.caps.max_orders_per_batch}`,
    );
  },
  onBatch(state, batch) {
    return decideOrders(state, batch);
  },
  onDone(state, done) {
    console.error(
      `done (${done.reason}): cash=${state.cash} distinct mints bought=${distinctBought.size}`,
    );
  },
});
