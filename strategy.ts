// Second-wave liquidity-dip reversion for the pump.fun paper replay.
//
// The idea in one paragraph: skip the first wave entirely. A coin only becomes
// interesting after it has survived a while, gathered real SOL in its curve and
// attracted a broad set of buyers. Then we wait for the opposite of a breakout:
// spot price falls well below the local peak we tracked for that mint while the
// real SOL reserve mostly stays put, which reads as temporary selling pressure
// rather than liquidity leaving. We buy that dip only after price lifts a little
// off its trough, and we leave on reversion toward the peak, on a stop, on a
// clock, or immediately if a rug-shaped signal shows up while we hold.
//
// Everything here is a pure function of plain snapshots so the rules can be unit
// tested without the harness. main.ts owns the hello/batch/orders plumbing and
// feeds these functions numbers it tracked per slot.

export interface DipParams {
  // Watchlist admission: age, liquidity band and breadth of participation.
  minAgeSlots: number;
  reserveFloorSol: number;
  reserveCeilSol: number;
  minDistinctBuyers: number;
  minTradesSeen: number;
  // The dip itself: how far below the tracked peak, but not a collapse.
  dipAtLeast: number;
  dipAtMost: number;
  reserveRetentionAtLeast: number;
  bounceAtLeast: number;
  bounceAtMost: number;
  // Anti-rug vetoes.
  dominantBuyerShareAtMost: number;
  drainWindowSlots: number;
  drainAtMost: number;
  nearCompleteReserveSol: number;
  // Sizing, in SOL; the harness cap of 1% of real reserve is applied on top.
  sizeCeilSol: number;
  sizeShareOfCap: number;
  sizeFloorSol: number;
  // Exits.
  takeProfitFrac: number;
  peakReclaimFrac: number;
  stopLossFrac: number;
  timeStopSlots: number;
  buySlippageBps: number;
  sellSlippageBps: number;
}

export const BASE_PARAMS: DipParams = {
  minAgeSlots: 150,
  reserveFloorSol: 8,
  reserveCeilSol: 72,
  minDistinctBuyers: 12,
  minTradesSeen: 25,
  dipAtLeast: 0.18,
  dipAtMost: 0.45,
  reserveRetentionAtLeast: 0.65,
  bounceAtLeast: 0.02,
  bounceAtMost: 0.14,
  dominantBuyerShareAtMost: 0.45,
  drainWindowSlots: 50,
  drainAtMost: 0.25,
  nearCompleteReserveSol: 75,
  sizeCeilSol: 0.4,
  sizeShareOfCap: 0.9,
  sizeFloorSol: 0.02,
  takeProfitFrac: 0.3,
  peakReclaimFrac: 0.98,
  stopLossFrac: 0.18,
  timeStopSlots: 1800,
  buySlippageBps: 700,
  sellSlippageBps: 1200,
};

const LAMPORTS = 1_000_000_000;

// Spot price in lamports per raw token unit. Both reserves are bigints; the
// ratio as a double keeps far more precision than our percentage thresholds.
export function spotPrice(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n || virtualQuote <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

// Fraction below a reference level: 0.18 means price sits 18% under the peak.
export function fractionBelow(price: number, reference: number): number {
  if (reference <= 0) return 0;
  return 1 - price / reference;
}

// Fraction above a reference level: 0.03 means 3% over the trough.
export function fractionAbove(price: number, reference: number): number {
  if (reference <= 0) return 0;
  return price / reference - 1;
}

// How much of the peak real reserve is still in the curve.
export function reserveRetention(reserveNowSol: number, reservePeakSol: number): number {
  if (reservePeakSol <= 0) return 0;
  return reserveNowSol / reservePeakSol;
}

// Largest single buyer's share of all buy volume we have observed.
export function dominantShare(largestBuyerSol: number, totalBuySol: number): number {
  if (totalBuySol <= 0) return 1;
  return largestBuyerSol / totalBuySol;
}

// Fraction of reserve that left over the drain window.
export function drainFraction(reserveNowSol: number, reserveThenSol: number): number {
  if (reserveThenSol <= 0) return 0;
  return Math.max(0, 1 - reserveNowSol / reserveThenSol);
}

export interface CoinSnapshot {
  ageSlots: number;
  reserveSol: number;
  distinctBuyers: number;
  tradesSeen: number;
  price: number;
  peakPrice: number;
  troughPrice: number;
  peakReserveSol: number;
  creatorHasSold: boolean;
  largestBuyerSol: number;
  totalBuySol: number;
  reserveDrainWindowAgoSol: number;
  complete: boolean;
  alreadyTraded: boolean;
}

export interface EntryVerdict {
  take: boolean;
  score: number;
  blockedBy: string[];
}

// Decide whether one coin, at this slot, is a dip worth buying. Every failed
// condition is named so tests (and stderr diagnostics) can say exactly why a
// coin was passed over; the score only ranks coins that pass everything.
export function entryVerdict(coin: CoinSnapshot, p: DipParams): EntryVerdict {
  const blockedBy: string[] = [];
  const dip = fractionBelow(coin.price, coin.peakPrice);
  const bounce = fractionAbove(coin.price, coin.troughPrice);
  const retention = reserveRetention(coin.reserveSol, coin.peakReserveSol);

  if (coin.complete) blockedBy.push('complete');
  if (coin.alreadyTraded) blockedBy.push('already-traded');
  if (coin.ageSlots < p.minAgeSlots) blockedBy.push('too-young');
  if (coin.reserveSol < p.reserveFloorSol) blockedBy.push('reserve-too-thin');
  if (coin.reserveSol > p.reserveCeilSol) blockedBy.push('reserve-too-rich');
  if (coin.reserveSol >= p.nearCompleteReserveSol) blockedBy.push('near-complete');
  if (coin.distinctBuyers < p.minDistinctBuyers) blockedBy.push('buyers-too-few');
  if (coin.tradesSeen < p.minTradesSeen) blockedBy.push('trades-too-few');
  if (coin.peakPrice <= 0 || dip < p.dipAtLeast) blockedBy.push('dip-too-shallow');
  if (dip > p.dipAtMost) blockedBy.push('dip-too-deep');
  if (retention < p.reserveRetentionAtLeast) blockedBy.push('liquidity-left');
  if (coin.troughPrice <= 0 || bounce < p.bounceAtLeast) blockedBy.push('no-bounce-yet');
  if (bounce > p.bounceAtMost) blockedBy.push('bounce-spent');
  if (coin.creatorHasSold) blockedBy.push('creator-sold');
  if (dominantShare(coin.largestBuyerSol, coin.totalBuySol) > p.dominantBuyerShareAtMost) {
    blockedBy.push('one-buyer-dominates');
  }
  if (drainFraction(coin.reserveSol, coin.reserveDrainWindowAgoSol) > p.drainAtMost) {
    blockedBy.push('reserve-draining');
  }

  // Rank passing dips by depth that still kept its liquidity, with a small
  // bonus for a confirmed bounce. Deterministic: ties break on mint in main.ts.
  const score = dip * retention + bounce * 0.25;
  return { take: blockedBy.length === 0, score, blockedBy };
}

// Buy size in lamports. The harness caps one reply's buys on a mint at 1% of
// its real reserve, so a flat target would be rejected on thin coins: size is
// a share of that cap, itself capped in absolute SOL, and we skip the coin
// when the cap cannot fund a round trip comfortably above the 0.01 SOL
// guardrail minimum. Free cash is the last word.
export function sizeBuyLamports(
  capLamports: bigint,
  freeCashLamports: bigint,
  txFeeLamports: bigint,
  p: DipParams,
): bigint {
  const shareOfCap = (capLamports * BigInt(Math.round(p.sizeShareOfCap * 1000))) / 1000n;
  const absoluteCeil = BigInt(Math.round(p.sizeCeilSol * LAMPORTS));
  let size = shareOfCap < absoluteCeil ? shareOfCap : absoluteCeil;
  const affordable = freeCashLamports - txFeeLamports;
  if (size > affordable) size = affordable;
  const floor = BigInt(Math.round(p.sizeFloorSol * LAMPORTS));
  if (size < floor) return 0n;
  return size;
}

export interface HoldingSnapshot {
  price: number;
  entryPrice: number;
  peakPriceAtEntry: number;
  heldSlots: number;
  rugSignal: boolean;
}

// Why we would sell the whole position at this slot, or null to keep holding.
// Order matters: a rug signal and the stop outrank profit-taking, and the
// clock (1,800 slots is about twelve minutes at roughly 0.4s per slot) closes
// positions whose dip simply never reverted, freeing the slot for a new mint.
export function exitReason(hold: HoldingSnapshot, p: DipParams): string | null {
  if (hold.rugSignal) return 'anti-rug';
  if (hold.entryPrice > 0 && fractionBelow(hold.price, hold.entryPrice) >= p.stopLossFrac) {
    return 'stop-loss';
  }
  if (hold.entryPrice > 0 && fractionAbove(hold.price, hold.entryPrice) >= p.takeProfitFrac) {
    return 'take-profit';
  }
  if (hold.peakPriceAtEntry > 0 && hold.price >= p.peakReclaimFrac * hold.peakPriceAtEntry) {
    return 'peak-reclaimed';
  }
  if (hold.heldSlots >= p.timeStopSlots) return 'time-stop';
  return null;
}

// Guardrail pacing. The final window runs six hours, roughly 54,000 slots,
// and the minimum bar needs round trips on at least 20 distinct mints. If we
// are deep into the window and still short of distinct mints, admission
// thresholds loosen in steps. The structure never changes: still an aged,
// liquid, broad coin bought on a dip with the anti-rug vetoes intact, just a
// shallower dip and a smaller crowd required.
export function pacedParams(
  base: DipParams,
  elapsedSlots: number,
  distinctMintsBought: number,
): { params: DipParams; tier: number } {
  if (elapsedSlots > 40_000 && distinctMintsBought < 20) {
    return {
      tier: 3,
      params: {
        ...base,
        minAgeSlots: 60,
        reserveFloorSol: 3,
        minDistinctBuyers: 5,
        minTradesSeen: 10,
        dipAtLeast: 0.1,
        reserveRetentionAtLeast: 0.52,
        bounceAtLeast: 0.01,
        dominantBuyerShareAtMost: 0.55,
      },
    };
  }
  if (elapsedSlots > 26_000 && distinctMintsBought < 14) {
    return {
      tier: 2,
      params: {
        ...base,
        minAgeSlots: 90,
        reserveFloorSol: 4.5,
        minDistinctBuyers: 7,
        minTradesSeen: 14,
        dipAtLeast: 0.12,
        reserveRetentionAtLeast: 0.58,
        bounceAtLeast: 0.015,
      },
    };
  }
  if (elapsedSlots > 12_000 && distinctMintsBought < 7) {
    return {
      tier: 1,
      params: {
        ...base,
        minAgeSlots: 120,
        reserveFloorSol: 6,
        minDistinctBuyers: 9,
        minTradesSeen: 18,
        dipAtLeast: 0.15,
        reserveRetentionAtLeast: 0.6,
      },
    };
  }
  return { params: base, tier: 0 };
}
