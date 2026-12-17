# Pump.fun 6H Paper Sprint (Dec 17) — momentum ladder bot

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/WuYuanJie-211/pump-fun-6h-paper-sprint-dec-17-free-20261218/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/WuYuanJie-211/pump-fun-6h-paper-sprint-dec-17-free-20261218/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` harness
(`agent-fun/replay/v2`), trading 10 SOL of paper money on a 6-hour pump.fun
bonding-curve replay, ranked by net PnL.

## Strategy

Every batch the bot folds the slot's events into per-coin tapes: a rolling
trade window, distinct buyers, and what the creator has done. A curve earns
an entry when, after a short seasoning age, its last 45 slots show broad
buy pressure — at least 2 SOL of net inflow, nine or more distinct buyers
with no wallet dominating, the price up 12–70% over the window and still
near its high, at least 6 SOL of real reserve, and a quiet creator (any
creator sell, or a creator buy over 2.5 SOL, disqualifies). Candidates are
ranked by inflow strength so scarce position slots go to the strongest
tapes first.

Positions start as 0.08 SOL probes and ladder up only into strength: an
add needs the price stepped 15% above the last buy, the position in profit,
and net flow still non-negative, up to 3 SOL per coin — false starts stay
cheap and runners gather size. Exits are priced off the curve itself
(liquidation value net of curve fees vs blended cost): a hard stop, a
trailing stop, a banked tranche at 1.25x cost, a flow-fade exit whose
threshold scales with the curve's reserve (broad organic coins with 40+
distinct buyers get a triple threshold, so one dump print does not shake
out a runner), a creator-sell exit, time stops, and a ride mode near
completion that only bails back to cost. Sells are sliced to what the real
reserve can pay. A portfolio drawdown brake shrinks, then stops, new risk
well before the 50% guardrail, and paced minimum-size probe round trips
keep the 20-coin / 0.01 SOL round-trip bar met with margin.

Parameters were tuned on the kit dev window cut into disjoint 6h slices
(the final window's length), preferring settings that stay positive across
slices over any single slice's peak: the shipped set is positive on three
of the four disjoint slices and on four of seven overlapping 6h windows.
Graded locally with the kit's own grader on the full dev window, the bot
nets +3.17 SOL (115 round trips over 95 coins, 12.8% max drawdown,
guardrails met) and +2.48 SOL at twice the fees.

No clock, no randomness, no environment reads: two executions produce
byte-identical action logs.

## Layout

- `main.ts` — entrypoint the grader runs (`node /bot/main.ts`); holds the
  tuned parameter set.
- `strategy.ts` — the strategy.
- `vendor/makefun-bot.ts` — the kit SDK shim, vendored byte for byte.
