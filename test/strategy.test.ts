// Unit tests for the pure dip-reversion rules. Run with plain Node, no
// framework:  node test/strategy.test.ts
// Exits non-zero on the first failed assertion.

import assert from 'node:assert/strict';
import {
  BASE_PARAMS,
  drainFraction,
  entryVerdict,
  exitReason,
  fractionAbove,
  fractionBelow,
  pacedParams,
  sizeBuyLamports,
  spotPrice,
} from '../strategy.ts';
import type { CoinSnapshot } from '../strategy.ts';

let checks = 0;
function check(name: string, fn: () => void): void {
  fn();
  checks += 1;
  console.log(`ok ${checks} - ${name}`);
}

// A coin that should pass every admission rule: aged, liquid, broad crowd,
// price 22% under its peak and 4% off the trough, reserve mostly intact.
function passingCoin(): CoinSnapshot {
  return {
    ageSlots: 400,
    reserveSol: 30,
    distinctBuyers: 20,
    tradesSeen: 60,
    price: 78,
    peakPrice: 100,
    troughPrice: 75,
    peakReserveSol: 36,
    creatorHasSold: false,
    largestBuyerSol: 4,
    totalBuySol: 40,
    reserveDrainWindowAgoSol: 32,
    complete: false,
    alreadyTraded: false,
  };
}

check('spot price is the reserve ratio', () => {
  assert.equal(spotPrice(60_000_000_000n, 300_000_000_000_000n), 0.0002);
  assert.equal(spotPrice(10n, 0n), 0);
});

check('dip and bounce fractions', () => {
  assert.ok(Math.abs(fractionBelow(78, 100) - 0.22) < 1e-12);
  assert.ok(Math.abs(fractionAbove(78, 75) - 0.04) < 1e-12);
  assert.equal(fractionBelow(10, 0), 0);
});

check('a textbook second-wave dip is taken', () => {
  const verdict = entryVerdict(passingCoin(), BASE_PARAMS);
  assert.equal(verdict.take, true, verdict.blockedBy.join(','));
  assert.ok(verdict.score > 0);
});

check('first-wave coins are refused: too young, thin, or narrow', () => {
  const young = entryVerdict({ ...passingCoin(), ageSlots: 20 }, BASE_PARAMS);
  assert.ok(young.blockedBy.includes('too-young'));
  const thin = entryVerdict({ ...passingCoin(), reserveSol: 3 }, BASE_PARAMS);
  assert.ok(thin.blockedBy.includes('reserve-too-thin'));
  const narrow = entryVerdict({ ...passingCoin(), distinctBuyers: 4 }, BASE_PARAMS);
  assert.ok(narrow.blockedBy.includes('buyers-too-few'));
  const quiet = entryVerdict({ ...passingCoin(), tradesSeen: 9 }, BASE_PARAMS);
  assert.ok(quiet.blockedBy.includes('trades-too-few'));
});

check('a shallow dip or a still-falling knife is refused', () => {
  const shallow = entryVerdict({ ...passingCoin(), price: 90, troughPrice: 88 }, BASE_PARAMS);
  assert.ok(shallow.blockedBy.includes('dip-too-shallow'));
  const falling = entryVerdict({ ...passingCoin(), troughPrice: 78 }, BASE_PARAMS);
  assert.ok(falling.blockedBy.includes('no-bounce-yet'));
  const collapsed = entryVerdict({ ...passingCoin(), price: 40, troughPrice: 38 }, BASE_PARAMS);
  assert.ok(collapsed.blockedBy.includes('dip-too-deep'));
});

check('liquidity leaving vetoes the dip even when price looks cheap', () => {
  const drained = entryVerdict({ ...passingCoin(), peakReserveSol: 60 }, BASE_PARAMS);
  assert.ok(drained.blockedBy.includes('liquidity-left'));
  const draining = entryVerdict({ ...passingCoin(), reserveDrainWindowAgoSol: 45 }, BASE_PARAMS);
  assert.ok(draining.blockedBy.includes('reserve-draining'));
  assert.ok(Math.abs(drainFraction(30, 45) - 1 / 3) < 1e-12);
});

check('anti-rug vetoes: creator sell, one dominant buyer, near complete', () => {
  const creator = entryVerdict({ ...passingCoin(), creatorHasSold: true }, BASE_PARAMS);
  assert.ok(creator.blockedBy.includes('creator-sold'));
  const whale = entryVerdict({ ...passingCoin(), largestBuyerSol: 25 }, BASE_PARAMS);
  assert.ok(whale.blockedBy.includes('one-buyer-dominates'));
  const rich = entryVerdict(
    { ...passingCoin(), reserveSol: 80, peakReserveSol: 82, reserveDrainWindowAgoSol: 80 },
    BASE_PARAMS,
  );
  assert.ok(rich.blockedBy.includes('near-complete'));
  const done = entryVerdict({ ...passingCoin(), complete: true }, BASE_PARAMS);
  assert.ok(done.blockedBy.includes('complete'));
  const repeat = entryVerdict({ ...passingCoin(), alreadyTraded: true }, BASE_PARAMS);
  assert.ok(repeat.blockedBy.includes('already-traded'));
});

check('sizing respects the 1%-of-reserve cap and the round-trip floor', () => {
  const cash = 10_000_000_000n;
  const txFee = 105_000n;
  // Reserve 8 SOL -> cap 0.08 SOL -> we spend 90% of the cap, not a flat size.
  assert.equal(sizeBuyLamports(80_000_000n, cash, txFee, BASE_PARAMS), 72_000_000n);
  // Reserve 60 SOL -> cap 0.6 SOL -> absolute ceiling 0.4 SOL binds instead.
  assert.equal(sizeBuyLamports(600_000_000n, cash, txFee, BASE_PARAMS), 400_000_000n);
  // Cap under ~0.022 SOL cannot fund the 0.02 SOL floor: skip the coin.
  assert.equal(sizeBuyLamports(20_000_000n, cash, txFee, BASE_PARAMS), 0n);
  // Free cash is the last word.
  assert.equal(sizeBuyLamports(600_000_000n, 100_000_000n, txFee, BASE_PARAMS), 99_895_000n);
  assert.equal(sizeBuyLamports(600_000_000n, 10_000_000n, txFee, BASE_PARAMS), 0n);
});

check('exits: rug and stop outrank profit, clock closes stale holds', () => {
  const base = {
    price: 80,
    entryPrice: 78,
    peakPriceAtEntry: 100,
    heldSlots: 100,
    rugSignal: false,
  };
  assert.equal(exitReason(base, BASE_PARAMS), null);
  assert.equal(exitReason({ ...base, rugSignal: true, price: 130 }, BASE_PARAMS), 'anti-rug');
  assert.equal(exitReason({ ...base, price: 63 }, BASE_PARAMS), 'stop-loss');
  assert.equal(exitReason({ ...base, price: 102 }, BASE_PARAMS), 'take-profit');
  // 98% of the old peak is reached before +30% when the dip was shallow.
  assert.equal(
    exitReason({ ...base, entryPrice: 82, price: 98.5 }, BASE_PARAMS),
    'peak-reclaimed',
  );
  assert.equal(exitReason({ ...base, heldSlots: BASE_PARAMS.timeStopSlots }, BASE_PARAMS), 'time-stop');
});

check('pacing loosens admission only when distinct mints lag the clock', () => {
  assert.equal(pacedParams(BASE_PARAMS, 5_000, 2).tier, 0);
  assert.equal(pacedParams(BASE_PARAMS, 15_000, 9).tier, 0);
  const tier1 = pacedParams(BASE_PARAMS, 15_000, 4);
  assert.equal(tier1.tier, 1);
  assert.ok(tier1.params.dipAtLeast < BASE_PARAMS.dipAtLeast);
  const tier3 = pacedParams(BASE_PARAMS, 45_000, 12);
  assert.equal(tier3.tier, 3);
  assert.ok(tier3.params.minDistinctBuyers < BASE_PARAMS.minDistinctBuyers);
  // Even loosened, it is still a dip rule, never a breakout rule.
  assert.ok(tier3.params.dipAtLeast > 0);
  assert.equal(pacedParams(BASE_PARAMS, 45_000, 24).tier, 0);
});

console.log(`all ${checks} checks passed`);
