// Momentum ladder bot for the pump.fun 6h paper replay (agent-fun/replay/v2).
//
// Every batch the bot reads the slot's events into per-coin tapes: a rolling
// trade window, the all-time peak price, distinct buyers, and what the
// creator has done. A curve earns an entry when, after a short seasoning
// age, its last `window` slots show broad buy pressure: solid net SOL
// inflow, at least nine distinct buyers with no wallet dominating, the
// price up but not yet vertical and still near the window high, and a
// quiet creator (any creator sell, or a heavy creator buy, disqualifies).
// Candidates are ranked by inflow strength so scarce position slots go to
// the strongest tapes first.
//
// Positions start as small probes and ladder up only into strength: an add
// needs the price stepped above the last buy, the position in profit, and
// net flow still non-negative, so false starts stay cheap and runners
// gather size up to the per-coin cap. Exits are priced off the curve
// itself (liquidation value net of curve fees vs blended cost): hard stop,
// trailing stop, a banked tranche on the way up, a flow-fade exit whose
// threshold scales with the curve's reserve (broad organic coins with many
// distinct buyers get a triple threshold, so a single dump print does not
// shake out a runner), a creator-sell exit, stale and time stops, and a
// ride mode near completion that only bails back to cost. Sells are sliced
// to what the real reserve can pay. A portfolio drawdown brake shrinks,
// then stops, new risk well before the 50% guardrail. Minimum-size probe
// round trips, paced by elapsed block time, keep the 20-coin / 0.01 SOL
// round-trip bar met with margin.
//
// Parameters were tuned on the kit dev window by slice: the 24h dev window
// was cut into disjoint 6h slices (the final window's length), and the
// shipped settings sit in a flat region that is positive on most slices
// rather than at a single slice's peak.
//
// Deterministic: no clock, no randomness, no environment reads. Iteration
// is over insertion-ordered maps fed by the batch stream, candidate ranking
// breaks ties by mint string, so the two graded executions emit identical
// orders for identical batches.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry lookback, slots. */
  window: number;
  /** Net SOL inflow over the window (lane M). */
  minNetSol: number;
  minBuys: number;
  minBuyers: number;
  /** Price change over the window must sit in this band (last/start - 1). */
  minPriceUp: number;
  maxPriceUp: number;
  /** Last price at least this share of the window high. */
  nearHigh: number;
  /** Newer-half net inflow at least this multiple of the older half's. */
  accel: number;
  /** Largest single buyer share of window buy SOL. */
  maxBuyerShare: number;
  /** Sell SOL at most this share of buy SOL in the window. */
  maxSellShare: number;
  /** Real SOL reserve bounds for lane M. */
  minRqSol: number;
  maxRqSol: number;
  /** Age bounds for lane M when the create slot is known. */
  minAge: number;
  maxAge: number;
  /** Skip when the creator's own buys exceed this (SOL). */
  maxCreatorBuySol: number;
  /** Skip entry when the creator's total sells exceed this (SOL); 0 = any creator sell skips. */
  creatorSellEntryMaxSol: number;
  /** Exit while held when the creator sells at least this much SOL in one batch. */
  creatorSellExitMinSol: number;
  /** First buy (SOL), add-on size, per-coin cap. */
  initialSol: number;
  addSol: number;
  stakeSol: number;
  /** Add only when price is this far above the last buy's price. */
  addStep: number;
  /** Add only while liquidation value is at least cost * (1 + addIfUp). */
  addIfUp: number;
  /** Add only while net SOL over `window` slots is at least this. */
  addMinFlow: number;
  /** Portfolio caps. */
  maxExposureSol: number;
  maxMain: number;
  minBuySol: number;
  buySlipBps: number;
  /** Exits. */
  stopLoss: number;
  trailArm: number;
  trail: number;
  /** Bank bank1Frac at value >= cost * bank1, bank2Frac of the rest at cost * bank2. */
  bank1: number;
  bank1Frac: number;
  bank2: number;
  bank2Frac: number;
  /** Flow fade: exit when net SOL over fadeWindow slots < -fadeSol and value < cost*(1+fadeIfBelow). */
  fadeWindow: number;
  fadeSol: number;
  fadeIfBelow: number;
  /** Fade threshold scales with the curve: exit when flow < -max(fadeSol, fadeRqFrac * rqSol). */
  fadeRqFrac: number;
  /** Slots a position must be held before the fade exit may fire. */
  fadeMinAge: number;
  /** Fraction sold on the first fade trigger (1 = full exit); a second trigger 30+ slots later exits the rest. */
  fadeFrac: number;
  /** Fade also needs price this far below its 45-slot high (or value under 97% of cost): flow alone does not exit a runner. */
  fadePriceDrop: number;
  /** Broad organic coins (at least this many distinct buyers and 25+ SOL reserve) get a triple fade threshold. */
  fadeExemptBuyers: number;
  /** Stop-loss multiplier for those broad organic coins (their dips are shallower in intent, deeper in prints). */
  stopExemptMult: number;
  /** Exit when no trade hit the coin for this many slots (soft: only if not comfortably up). */
  staleSlots: number;
  staleHardSlots: number;
  /** Time stops. */
  maxHold: number;
  holdIfUp: number;
  hardHold: number;
  /** Ride mode near completion. */
  rideRqSol: number;
  rideUp: number;
  rideFloor: number;
  rideTrail: number;
  /** Re-entry. */
  cooldown: number;
  maxEntries: number;
  /** Drawdown brakes (fraction of peak equity). */
  brakeSoft: number;
  brakeStop: number;
  brakeFlatten: number;
  /** Guardrail probes. */
  targetCoins: number;
  paceSecs: number;
  probeSol: number;
  probeMinRqSol: number;
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 45,
  minNetSol: 2.0,
  minBuys: 4,
  minBuyers: 9,
  minPriceUp: 0.12,
  maxPriceUp: 0.7,
  nearHigh: 0.93,
  accel: 0,
  maxBuyerShare: 0.55,
  maxSellShare: 0.6,
  minRqSol: 6,
  maxRqSol: 60,
  minAge: 40,
  maxAge: 900,
  maxCreatorBuySol: 2.5,
  creatorSellEntryMaxSol: 0,
  creatorSellExitMinSol: 0,
  initialSol: 0.08,
  addSol: 0.5,
  stakeSol: 3.0,
  addStep: 0.15,
  addIfUp: 0.15,
  addMinFlow: 0,
  maxExposureSol: 6.5,
  maxMain: 4,
  minBuySol: 0.01,
  buySlipBps: 1200,
  stopLoss: 0.1,
  trailArm: 0.25,
  trail: 0.25,
  bank1: 1.25,
  bank1Frac: 0.35,
  bank2: 99,
  bank2Frac: 0.5,
  fadeWindow: 10,
  fadeSol: 0.3,
  fadeIfBelow: 0.05,
  fadeRqFrac: 0.08,
  fadeMinAge: 15,
  fadeFrac: 1,
  fadePriceDrop: 0,
  fadeExemptBuyers: 40,
  stopExemptMult: 1,
  staleSlots: 99999,
  staleHardSlots: 99999,
  maxHold: 2500,
  holdIfUp: 0.15,
  hardHold: 6000,
  rideRqSol: 45,
  rideUp: 1.6,
  rideFloor: 1.0,
  rideTrail: 0.4,
  cooldown: 250,
  maxEntries: 3,
  brakeSoft: 0.18,
  brakeStop: 0.3,
  brakeFlatten: 0.42,
  targetCoins: 34,
  paceSecs: 21_600,
  probeSol: 0.015,
  probeMinRqSol: 4,
  maxProbes: 2,
};

const LAMPORTS = 1e9;
/** Curve fee share (95 protocol + 30 creator bps) used in value estimates. */
const CURVE_FEE = 0.0125;
const ROUND_TRIP_MIN = 10_000_000n;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  creator: string | null;
  creatorSold: boolean;
  creatorBuySol: number;
  creatorSellSol: number;
  trades: Trade[];
  peakPrice: number;
  buyers: Set<string>;
  lastTradeSlot: number;
  entries: number;
  blockedUntil: number;
}

interface Held {
  opened: number;
  invested: number;
  peakValue: number;
  lastValue: number;
  lastBuyPrice: number;
  filled: boolean;
  banked: number;
  exiting: boolean;
  /** Slot of the partial fade sell, -1 when none. */
  fadeSlot: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Map<Pubkey, boolean>();
  const boughtCoins = new Set<Pubkey>();
  const trippedCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  let equityPeak = 0;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        created: null,
        creator: null,
        creatorSold: false,
        creatorBuySol: 0,
        creatorSellSol: 0,
        trades: [],
        peakPrice: 0,
        buyers: new Set(),
        lastTradeSlot: -1,
        entries: 0,
        blockedUntil: -1,
      };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net recorded SOL (buys minus sells) over the last w slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** Liquidation value of `tokens` against reserves, curve fee and one tx fee deducted (SOL). */
  const liqValue = (tokens: number, vq: number, vt: number, rq: number, tx: number): number => {
    if (tokens <= 0 || vt <= 0) return 0;
    let q = (tokens * vq) / (vt + tokens);
    if (q > rq) q = rq;
    return (q / LAMPORTS) * (1 - CURVE_FEE) - tx;
  };

  interface WinStats {
    net: number;
    buys: number;
    buyers: number;
    topShare: number;
    sellShare: number;
    up: number;
    nearHigh: number;
    netOld: number;
    netNew: number;
    last: number;
  }

  const windowStats = (t: Tape, now: number): WinStats | null => {
    const from = now - p.window;
    const mid = now - p.window / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const byUser = new Map<string, number>();
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= from) {
        startPrice = tr.price;
        break;
      }
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed;
      else netNew += signed;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else sellSol += tr.sol;
      if (tr.price > high) high = tr.price;
      if (last === 0) last = tr.price;
      startPrice = tr.price;
    }
    if (buys === 0 || startPrice <= 0 || last <= 0 || high <= 0) return null;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    return {
      net: buySol - sellSol,
      buys,
      buyers: byUser.size,
      topShare: buySol > 0 ? top / buySol : 1,
      sellShare: buySol > 0 ? sellSol / buySol : 1,
      up: last / startPrice - 1,
      nearHigh: last / high,
      netOld,
      netNew,
      last,
    };
  };

  /** Entry test; returns a ranking score or -1. */
  const entryScore = (t: Tape, now: number, rqSol: number, netBar: number): number => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return -1;
    if (t.creatorSellSol > p.creatorSellEntryMaxSol || t.creatorBuySol > p.maxCreatorBuySol) return -1;
    if (t.created !== null) {
      const age = now - t.created;
      if (age < p.minAge || age > p.maxAge) return -1;
    }
    const s = windowStats(t, now);
    if (s === null) return -1;
    if (s.net < netBar || s.buys < p.minBuys || s.buyers < p.minBuyers) return -1;
    if (s.topShare > p.maxBuyerShare || s.sellShare > p.maxSellShare) return -1;
    if (s.up < p.minPriceUp || s.up > p.maxPriceUp) return -1;
    if (s.nearHigh < p.nearHigh) return -1;
    if (s.netNew <= 0) return -1;
    if (s.netOld > 0 && s.netNew < p.accel * s.netOld) return -1;
    return s.net * s.nearHigh * (1 + s.up);
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;
      const orderCap = state.hello.caps.max_orders_per_batch;
      const creatorSoldNow = new Map<Pubkey, number>();
      const traded = new Set<Pubkey>();

      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          if (f.side === 'sell' && f.status === 'filled' && boughtCoins.has(f.mint)) {
            boughtCoins.delete(f.mint);
            trippedCoins.add(f.mint);
          }
          continue;
        }
        if (f.status === 'filled') {
          if (f.side === 'buy') {
            if (BigInt(f.quote_lamports) >= ROUND_TRIP_MIN) boughtCoins.add(f.mint);
          } else if (boughtCoins.has(f.mint)) {
            boughtCoins.delete(f.mint);
            trippedCoins.add(f.mint);
          }
        } else if (f.side === 'buy') {
          const h = held.get(f.mint);
          if (h !== undefined && !h.filled && !state.positions.has(f.mint)) {
            held.delete(f.mint);
            const t = tapeOf(f.mint);
            if (t.entries > 0) t.entries--;
            t.blockedUntil = now + 40;
          }
          if (probes.has(f.mint) && !state.positions.has(f.mint)) probes.delete(f.mint);
        }
      }

      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          if (t.creator === null) t.creator = e.creator;
          const sol = Number(e.sol_amount) / LAMPORTS;
          const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
          if (t.trades.length > 500) t.trades.splice(0, t.trades.length - 500);
          if (price > t.peakPrice) t.peakPrice = price;
          t.lastTradeSlot = e.slot;
          traded.add(e.mint);
          if (e.is_buy && e.user !== t.creator) t.buyers.add(e.user);
          if (t.creator !== null && e.user === t.creator) {
            if (e.is_buy) t.creatorBuySol += sol;
            else {
              t.creatorSold = true;
              t.creatorSellSol += sol;
              creatorSoldNow.set(e.mint, (creatorSoldNow.get(e.mint) ?? 0) + sol);
            }
          }
        }
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      const sellPending = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
        if (po.order.side === 'sell') sellPending.add(po.order.mint);
      }

      const reservesOf = (mint: Pubkey): { vq: number; vt: number; rq: number } | null => {
        const mk = marks.get(mint);
        if (mk) {
          return {
            vq: Number(mk.virtual_quote_reserves),
            vt: Number(mk.virtual_token_reserves),
            rq: Number(mk.real_quote_reserves),
          };
        }
        const c = state.curves.get(mint);
        if (c === undefined) return null;
        return { vq: Number(c.virtual_quote_reserves), vt: Number(c.virtual_token_reserves), rq: Number(c.real_quote_reserves) };
      };

      // Equity and drawdown brake.
      let equity = Number(state.cash) / LAMPORTS;
      for (const [mint, pos] of state.positions) {
        const r = reservesOf(mint);
        if (r) equity += liqValue(Number(pos.token_amount), r.vq, r.vt, r.rq, tx);
      }
      if (equity > equityPeak) equityPeak = equity;
      const dd = equityPeak > 0 ? (equityPeak - equity) / equityPeak : 0;
      const elapsed = firstTime !== null && lastTime !== null ? lastTime - firstTime : 0;
      // No absolute end-of-window cutoff: the dev window and the final window
      // differ in length, and the harness flattens leftovers itself. The
      // drawdown brake is the only flatten trigger.
      const flattenNow = dd >= p.brakeFlatten;
      const noNewMain = dd >= p.brakeStop;
      const netBar = dd >= p.brakeSoft ? p.minNetSol * 1.6 : p.minNetSol;
      const sizeScale = dd >= p.brakeSoft ? 0.5 : 1;

      const orders: OrderInput[] = [];

      /** Sell `frac` of a position (frac >= 1: all), sliced to what the real reserve can pay. */
      const pushSell = (mint: Pubkey, tokens: bigint, frac: number): boolean => {
        if (orders.length >= orderCap) return false;
        const r = reservesOf(mint);
        let sellTokens = frac >= 1 ? tokens : (tokens * BigInt(Math.round(frac * 1000))) / 1000n;
        if (r) {
          const capQ = r.rq * 0.9;
          const q = (Number(sellTokens) * r.vq) / (r.vt + Number(sellTokens));
          if (q > capQ && capQ > 0 && r.vq > capQ) {
            const tCap = Math.floor((capQ * r.vt) / (r.vq - capQ));
            if (tCap > 0 && BigInt(tCap) < sellTokens) sellTokens = BigInt(tCap);
          }
        }
        if (sellTokens <= 0n) return false;
        orders.push({ side: 'sell', mint, token_amount: sellTokens, max_slippage_bps: 10_000 });
        return true;
      };

      // Exits first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.blockedUntil = now + p.cooldown;
            else if (t.entries > 0) t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const r = reservesOf(mint);
        if (r === null) continue;
        const rqSol = r.rq / LAMPORTS;
        const tokens = Number(pos.token_amount);
        const value = liqValue(tokens, r.vq, r.vt, r.rq, tx);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const t = tapeOf(mint);
        const riding = rqSol >= p.rideRqSol && h.peakValue >= cost * p.rideUp;
        let exit = h.exiting || flattenNow;
        if (!exit && riding && value < cost * p.rideFloor) exit = true;
        if (!exit && riding && value < h.peakValue * (1 - p.rideTrail)) exit = true;
        const broad = t.buyers.size >= p.fadeExemptBuyers && rqSol >= 25;
        if (!exit && !riding && value < cost * (1 - p.stopLoss * (broad ? p.stopExemptMult : 1))) exit = true;
        if (!exit && !riding && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        let hi45 = 0;
        let lastPrice = 0;
        for (let i = t.trades.length - 1; i >= 0; i--) {
          const tr = t.trades[i]!;
          if (tr.slot <= now - 45) break;
          if (lastPrice === 0) lastPrice = tr.price;
          if (tr.price > hi45) hi45 = tr.price;
        }
        const priceConfirmed = p.fadePriceDrop <= 0 || value < cost * 0.97 || (hi45 > 0 && lastPrice < hi45 * (1 - p.fadePriceDrop));
        const fadeBar = Math.max(p.fadeSol, p.fadeRqFrac * rqSol) * (t.buyers.size >= p.fadeExemptBuyers && rqSol >= 25 ? 3 : 1);
        const fadeHit =
          !riding &&
          priceConfirmed &&
          now - h.opened >= p.fadeMinAge &&
          value < cost * (1 + p.fadeIfBelow) &&
          flow(t, now, p.fadeWindow) < -fadeBar;
        if (!exit && fadeHit) {
          if (p.fadeFrac >= 1 || (h.fadeSlot >= 0 && now - h.fadeSlot >= 30)) exit = true;
          else if (h.fadeSlot < 0 && !sellPending.has(mint)) {
            if (pushSell(mint, pos.token_amount, p.fadeFrac)) h.fadeSlot = now;
          }
        }
        if (!exit && (creatorSoldNow.get(mint) ?? 0) > p.creatorSellExitMinSol) exit = true;
        if (!exit && t.lastTradeSlot >= 0 && now - t.lastTradeSlot >= p.staleHardSlots) exit = true;
        if (!exit && t.lastTradeSlot >= 0 && now - t.lastTradeSlot >= p.staleSlots && value < cost * 1.05) exit = true;
        if (!exit && now - h.opened > p.maxHold && value < cost * (1 + p.holdIfUp)) exit = true;
        if (!exit && now - h.opened > p.hardHold) exit = true;
        if (!exit) {
          // Bank tranches on the way up, then trail the remainder.
          if (!riding && !sellPending.has(mint)) {
            if (h.banked === 0 && value >= cost * p.bank1) {
              if (pushSell(mint, pos.token_amount, p.bank1Frac)) h.banked = 1;
            } else if (h.banked === 1 && value >= cost * p.bank2) {
              if (pushSell(mint, pos.token_amount, p.bank2Frac)) h.banked = 2;
            }
          }
          continue;
        }
        h.exiting = true;
        if (sellPending.has(mint)) continue;
        pushSell(mint, pos.token_amount, 1);
      }

      // Probes: sell as soon as the buy lands.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || sellPending.has(mint)) continue;
        if (pushSell(mint, pos.token_amount, 1) && !selling) probes.set(mint, true);
      }

      // Adds on held positions.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let exposure = 0;
      for (const [mint, h] of held) {
        const c = Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS;
        exposure += Math.max(h.invested, c);
      }
      const buyAmount = (mint: Pubkey, want: number): number => {
        const capSol = (Number(state.maxBuyLamports(mint)) / LAMPORTS) * 0.96;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        return amount;
      };
      if (!flattenNow) {
        for (const [mint, h] of held) {
          if (orders.length >= orderCap) break;
          if (h.exiting || !h.filled || pendingByMint.has(mint) || probes.has(mint)) continue;
          const pos = state.positions.get(mint);
          const curve = state.curves.get(mint);
          if (pos === undefined || curve === undefined || curve.complete) continue;
          const cap = p.stakeSol;
          if (h.invested >= cap - p.minBuySol) continue;
          const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
          if (price < h.lastBuyPrice * (1 + p.addStep)) continue;
          const cost = Number(pos.cost_lamports) / LAMPORTS;
          if (h.lastValue < cost * (1 + p.addIfUp)) continue;
          if (flow(tapeOf(mint), now, p.window) < p.addMinFlow) continue;
          if (Number(curve.real_quote_reserves) / LAMPORTS > 74) continue;
          const amount = buyAmount(mint, Math.min(p.addSol * sizeScale, cap - h.invested));
          if (amount < p.minBuySol) continue;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
          free -= amount + tx;
          exposure += amount;
          h.invested += amount;
          h.lastBuyPrice = price;
          pendingByMint.set(mint, 1);
        }
      }

      // New entries, ranked.
      if (!noNewMain && !flattenNow) {
        let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
        let mainLeft = p.maxMain - held.size;
        interface Cand {
          mint: Pubkey;
          score: number;
          price: number;
        }
        const cands: Cand[] = [];
        for (const mint of traded) {
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const t = tapes.get(mint)!;
          if (t.entries >= p.maxEntries || now < t.blockedUntil) continue;
          const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
          const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
          const score = entryScore(t, now, rqSol, netBar);
          if (score >= 0) cands.push({ mint, score, price });
        }
        cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
        for (const c of cands) {
          if (orders.length >= orderCap || slotsLeft <= 0 || mainLeft <= 0) break;
          const amount = buyAmount(c.mint, p.initialSol * sizeScale);
          if (amount < p.minBuySol) continue;
          orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
          free -= amount + tx;
          exposure += amount;
          held.set(c.mint, {
            opened: now,
            invested: amount,
            peakValue: 0,
            lastValue: 0,
            lastBuyPrice: c.price,
            filled: false,
            banked: 0,
            exiting: false,
            fadeSlot: -1,
          });
          tapeOf(c.mint).entries++;
          slotsLeft--;
          mainLeft--;
        }
      }

      // Guardrail probes, paced by elapsed block time.
      if (!flattenNow && probes.size < p.maxProbes && firstTime !== null && lastTime !== null) {
        let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
        const pace = Math.min(1, elapsed / p.paceSecs);
        const needed = Math.ceil(p.targetCoins * pace);
        const endgame = elapsed > p.paceSecs * 0.8 && trippedCoins.size < 24;
        if (slotsLeft > 0 && (trippedCoins.size + boughtCoins.size < needed || endgame)) {
          for (const mint of traded) {
            if (orders.length >= orderCap || probes.size >= p.maxProbes || slotsLeft <= 0) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (trippedCoins.has(mint) || boughtCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < p.probeMinRqSol) continue;
            if (free < p.probeSol + 2 * tx) break;
            const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
            if (capSol < p.probeSol) continue;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + tx;
            slotsLeft--;
          }
        }
      }
      return orders;
    },
  };
}
