# Second-Wave Dip Reversion — pump.fun paper sprint

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/0xsolsepatu/makefun-pump-dec14/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/0xsolsepatu/makefun-pump-dec14/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Genre: Paper Trading](https://img.shields.io/badge/genre-paper%20trading-blue.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

A deterministic paper-trading bot for the make.fun pump.fun 6-hour replay
(`pumpfun-replay/v2`, protocol `agent-fun/replay/v2`). It trades 10 SOL of
paper money against replayed bonding-curve events. **Paper only**: no wallet,
no keypair, no real funds, no network. The harness sends a `hello`, then one
`batch` per `slot`, and the bot answers each batch with its `orders`.

## Strategy

**Second-wave liquidity-dip reversion with an anti-rug veto and a time-boxed
exit.** The bot deliberately misses the first wave of every coin:

1. **Watchlist admission.** A coin is only considered after it is at least 150
   slots old, holds 8–72 SOL of real reserve, and has at least 12 distinct
   buyers across at least 25 trades. A fresh, thin, or dev-only coin is never
   bought, however fast it is moving.
2. **Dip signal.** From the moment a coin is past its first moments, the bot
   tracks its peak spot price, the trough since that peak, and its peak real
   reserve. Entry requires spot at least 18% (and at most 45%) below the peak
   while the real reserve still holds at least 65% of its peak — price fell,
   liquidity stayed. Price must also have bounced 2–14% off the trough, so we
   buy a dip that has started to stabilize, not a falling knife.
3. **Anti-rug veto.** Entry is cancelled if the creator has ever sold in the
   observation window, if one buyer accounts for more than 45% of observed buy
   volume, if the reserve drained more than 25% in the last 50 slots, or if
   the curve is near completion (≥75 SOL reserve).
4. **Sizing.** The harness caps one reply's buys on a mint at 1% of its real
   reserve, so size is 90% of that cap, itself capped at 0.4 SOL, and the
   coin is skipped when the cap cannot fund at least 0.02 SOL (comfortably
   above the 0.01 SOL round-trip guardrail minimum). At most 5 positions, at
   most 2 new buys per batch, never the same mint twice.
5. **Exit.** Sell the whole position on whichever comes first: an anti-rug
   trigger while holding (creator sells, or reserve collapses below 45% of
   its entry level), a −18% stop-loss, +30% take-profit, price reclaiming 98%
   of the peak seen at entry, or a time stop after 1,800 slots (about twelve
   minutes at ~0.4 s per slot) without reversion.

### Why this is structurally different from momentum / dev-snipe bots

A momentum or dev-snipe bot buys strength: it fires on the create event or
when price breaks upward, copying early flow and hoping the curve keeps
running toward completion. This bot does the opposite on every axis. It
*refuses* new coins, *refuses* rising prices (a coin at its peak can never be
bought), and only buys weakness that liquidity has not confirmed. Its edge, if
any, is mean reversion of temporary sell pressure inside an already-broad,
already-liquid curve — not speed to a launch or following a creator wallet.
Exits are likewise time-boxed reversions, never hold-to-completion.

## Guardrails

The minimum bar is a ≥0.01 SOL round trip on at least 20 distinct mints with
max drawdown ≤50%. Sizing (≤0.4 SOL, ≤5 positions out of 10 SOL) bounds the
worst case far inside the drawdown limit. For the mint count, admission
thresholds loosen in three pacing tiers if the bot is deep into the roughly
54,000-slot window and still short of distinct mints (shallower dip, smaller
crowd, thinner reserve) — the dip structure and anti-rug vetoes never change.
The bot reads no clock, environment, or randomness, so its two graded
executions produce identical orders.

## Layout

- `main.ts` — entrypoint: folds each batch's events and fills into per-mint
  memory and returns orders.
- `strategy.ts` — the pure rules (admission, vetoes, sizing, exits, pacing),
  unit-tested without the harness.
- `vendor/makefun-bot.ts` — the kit's protocol shim, copied unchanged.
- `test/strategy.test.ts` — unit tests, plain Node and `node:assert`.

## Run it

Unit tests (Node 22+ strips the types; no install, no build):

```sh
node test/strategy.test.ts
```

Grade locally against the kit's dev window, from the kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --worktree
```

## License

MIT — see [LICENSE](LICENSE).
