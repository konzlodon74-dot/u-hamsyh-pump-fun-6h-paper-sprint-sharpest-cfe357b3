# Pump.fun 6h Paper Sprint: Sharpest

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/konzlodon74-dot/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/konzlodon74-dot/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

Autonomous pump.fun paper-trading bot for the 6-hour replay sprint:
10 SOL starting capital, ranked by net PnL, with guardrails of at
least 20 round trips of 0.01 SOL or more across distinct coins and
maximum drawdown of 50%.

## Strategy

Momentum with hard risk controls, fully deterministic:

- Tracks per-coin buy/sell SOL flow, trade count, distinct buyers and
  price (virtual reserves ratio) over a rolling ~150-slot window.
- Enters only clean momentum: several distinct buyers, buy flow well
  above sell flow, price rising but not parabolic, healthy real SOL
  reserves, and room under the per-batch 1%-of-reserve buy cap.
  Position size is capped at 0.35 SOL and split across free slots,
  keeping roughly 1 SOL cash in reserve.
- Exits the whole position on take profit (+35%), stop loss (-18%),
  trailing stop (down 22% from peak after being up 15%+), time stop
  (~1200 slots without +10%), momentum collapse (sell flow dominating),
  or fast reserve drain. Everything is flattened near the window end.
- If the distinct-coin round-trip count falls behind the pace needed
  for the guardrail, entry thresholds relax gradually and size shrinks,
  preferring coins not yet traded. It never buys negative flow just
  to churn.

## Run

Entrypoint is `main.ts` (Node 22, TypeScript) using the bundled
`vendor/makefun-bot.ts` SDK via `runBot({ onBatch })`.

Bounty: https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3
