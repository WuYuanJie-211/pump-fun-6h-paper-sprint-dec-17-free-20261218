// Pump.fun 6H Paper Sprint (Dec 17) entrypoint. The grader runs
// `node /bot/main.ts`; this wires the vendored agent-fun/replay/v2 shim to
// the momentum ladder strategy in strategy.ts. The batch loop, orders and
// slot bookkeeping all live behind runBot: each batch gets one reply of
// orders decided on that slot.
//
// The parameter set below is the tuned configuration: it was chosen on the
// kit dev window cut into disjoint 6h slices (the final window's length),
// preferring settings that stay positive across slices over any single
// slice's peak. strategy.ts documents what each knob does.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS, type Params } from './strategy.ts';

const TUNED: Params = {
  ...DEFAULT_PARAMS,
  window: 45,
  minNetSol: 2.0,
  minBuyers: 9,
  minPriceUp: 0.12,
  maxPriceUp: 0.7,
  nearHigh: 0.93,
  maxBuyerShare: 0.55,
  minRqSol: 6,
  maxAge: 900,
  initialSol: 0.08,
  addSol: 0.5,
  stakeSol: 3.0,
  addStep: 0.15,
  addIfUp: 0.15,
  buySlipBps: 1200,
  trail: 0.25,
  bank1Frac: 0.35,
  fadeRqFrac: 0.08,
  fadeMinAge: 15,
  fadeExemptBuyers: 40,
  maxHold: 2500,
};

await runBot(createStrategy(TUNED));
