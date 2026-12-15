// Pump.fun 6h paper sprint: momentum-with-traction entries, fast disciplined exits.
// Idea: most new curves die quietly; the ones worth a paper ticket show many distinct
// buyers, buy-dominated flow and a rising (but not yet vertical) price while the real
// reserve is already deep enough that the 1%-of-reserve order cap allows a real stake.
// We ride briefly: bank half into strength, trail the rest, cut losers and stale
// positions quickly so the five position slots keep recycling into fresh traction.
// Deterministic: decisions depend only on batch data (no clock, no randomness).

import { LAMPORTS_PER_SOL, runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// ---- tunables -------------------------------------------------------------
const CFG = {
  stakeCapSol: 0.3, // most SOL per entry (further capped by maxBuyLamports)
  stakeFloorSol: 0.035, // below this the ticket is not worth the slot
  minAgeSlots: 25, // let the first prints settle
  maxAgeSlots: 7000, // older curves are usually exhausted
  minTrades: 20,
  minBuyers: 13,
  minBuyShare: 0.66, // share of traded SOL volume that was buys
  minRecentBuyShare: 0.6, // same, over the recent window
  minRunup: 1.3, // price vs first print: some proof of demand
  maxRunup: 3.2, // already vertical: late, skip
  minMomentum: 1.1, // price vs the lagged snapshot
  momentumLagSlots: 280,
  peakFloor: 0.74, // price must still be near its peak (not dumped)
  takeProfitGain: 1.8, // bank part here
  takeProfitFrac: 0.4,
  trailArmGain: 1.35, // trailing stop arms after this gain
  trailDrop: 0.72, // sell when price falls to this fraction of the peak
  stopLossGain: 0.65,
  maxHoldSlots: 4000, // hard time stop
  staleHoldSlots: 1600, // exit sooner if it went nowhere
  staleGain: 1.08,
  quietSlots: 450, // no trades for this long while held: leave
  buySlippageBps: 900,
  sellSlippageBps: 900,
  stopSlippageBps: 1800,
  windowSlots: 54000, // nominal 6h replay length, for pacing only
  distinctTarget: 28, // aim past the 20-coin guardrail with margin
};

const SOL = Number(LAMPORTS_PER_SOL);
const toSol = (lamports: bigint): number => Number(lamports) / SOL;

interface FlowPrint {
  slot: number;
  sol: number;
  buy: boolean;
}

interface Coin {
  mint: string;
  bornSlot: number;
  creator: string;
  trades: number;
  buys: number;
  buySol: number;
  sellSol: number;
  buyers: Set<string>;
  creatorSold: boolean;
  creatorSoldSlot: number;
  firstPrice: number;
  price: number;
  peakPrice: number;
  lastTradeSlot: number;
  realSol: number;
  complete: boolean;
  snaps: { slot: number; price: number }[]; // thinned price history
  flow: FlowPrint[]; // recent prints for flow share
}

interface Ticket {
  entrySlot: number;
  entryPrice: number; // lamports per token unit, from the fill
  peakPrice: number;
  bankedHalf: boolean;
  creatorSoldAtEntry: boolean;
}

const coins = new Map<string, Coin>();
const tickets = new Map<string, Ticket>();
const everBought = new Set<string>(); // one entry per mint, ever (distinct-coin guardrail)
const attempts = new Map<string, { count: number; lastSlot: number }>();
let firstSlot = -1;
let lastPruneSlot = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      bornSlot: slot,
      creator: '',
      trades: 0,
      buys: 0,
      buySol: 0,
      sellSol: 0,
      buyers: new Set(),
      creatorSold: false,
      creatorSoldSlot: -1,
      firstPrice: 0,
      price: 0,
      peakPrice: 0,
      lastTradeSlot: slot,
      realSol: 0,
      complete: false,
      snaps: [],
      flow: [],
    };
    coins.set(mint, c);
  }
  return c;
}

function ingest(batch: Batch): Set<string> {
  const touched = new Set<string>();
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const c = coinFor(e.mint, e.slot);
      c.bornSlot = e.slot;
      c.creator = e.creator;
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (p > 0 && c.firstPrice === 0) c.firstPrice = p;
      if (p > 0) {
        c.price = p;
        c.peakPrice = Math.max(c.peakPrice, p);
      }
    } else if (e.event === 'TradeEvent') {
      const c = coinFor(e.mint, e.slot);
      if (!c.creator) c.creator = e.creator;
      const sol = Number(BigInt(e.quote_amount)) / SOL;
      c.trades += 1;
      if (e.is_buy) {
        c.buys += 1;
        c.buySol += sol;
        if (c.buyers.size < 400) c.buyers.add(e.user);
      } else {
        c.sellSol += sol;
        if (e.user === c.creator && !c.creatorSold) {
          c.creatorSold = true;
          c.creatorSoldSlot = e.slot;
        }
      }
      c.flow.push({ slot: e.slot, sol, buy: e.is_buy });
      if (c.flow.length > 60) c.flow.splice(0, c.flow.length - 60);
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (p > 0) {
        if (c.firstPrice === 0) c.firstPrice = p;
        c.price = p;
        c.peakPrice = Math.max(c.peakPrice, p);
        const last = c.snaps[c.snaps.length - 1];
        if (!last || e.slot - last.slot >= 40) c.snaps.push({ slot: e.slot, price: p });
        if (c.snaps.length > 220) c.snaps.splice(0, c.snaps.length - 220);
      }
      c.realSol = Number(BigInt(e.real_quote_reserves)) / SOL;
      c.lastTradeSlot = e.slot;
      touched.add(e.mint);
    } else {
      coinFor(e.mint, e.slot).complete = true;
    }
  }
  return touched;
}

function ingestFills(batch: Batch): void {
  for (const f of batch.fills) {
    if (f.side === 'buy' && f.status === 'filled') {
      const tokens = Number(BigInt(f.token_amount));
      const quote = Number(BigInt(f.quote_lamports));
      if (tokens > 0 && quote >= 10_000_000) everBought.add(f.mint);
      const c = coins.get(f.mint);
      tickets.set(f.mint, {
        entrySlot: f.slot,
        entryPrice: tokens > 0 ? quote / tokens : (c?.price ?? 0),
        peakPrice: c?.price ?? 0,
        bankedHalf: false,
        creatorSoldAtEntry: c?.creatorSold ?? false,
      });
    }
  }
}

/** Price roughly `lag` slots ago (oldest snapshot if history is shorter). */
function laggedPrice(c: Coin, slot: number, lag: number): number {
  const target = slot - lag;
  let best = 0;
  for (const s of c.snaps) {
    if (s.slot <= target) best = s.price;
    else break;
  }
  return best || c.firstPrice;
}

function recentFlow(c: Coin, slot: number, span: number): { buyShare: number; net: number; prints: number } {
  let buy = 0;
  let sell = 0;
  let prints = 0;
  for (const f of c.flow) {
    if (slot - f.slot > span) continue;
    prints += 1;
    if (f.buy) buy += f.sol;
    else sell += f.sol;
  }
  const total = buy + sell;
  return { buyShare: total > 0 ? buy / total : 0, net: buy - sell, prints };
}

/**
 * Pacing pressure 0..3: how far behind the distinct-coin guardrail we are.
 * Higher pressure loosens entry filters so round trips keep accumulating.
 */
function pressure(slot: number): number {
  if (firstSlot < 0) return 0;
  const elapsed = Math.max(0, slot - firstSlot);
  const done = everBought.size;
  if (done >= CFG.distinctTarget) return 0;
  const expected = (CFG.distinctTarget * elapsed) / CFG.windowSlots;
  const deficit = expected - done;
  if (elapsed > CFG.windowSlots * 0.72 && done < 20) return 3;
  if (elapsed > CFG.windowSlots * 0.55 && done < 20) return 2;
  if (deficit > 4) return 3;
  if (deficit > 2) return 2;
  if (deficit > 0.7) return 1;
  return 0;
}

interface Candidate {
  coin: Coin;
  score: number;
  stakeSol: number;
}

function evaluate(state: BotState, c: Coin, slot: number, press: number): Candidate | null {
  if (c.complete || c.price <= 0 || c.firstPrice <= 0) return null;
  if (everBought.has(c.mint) || state.positions.has(c.mint)) return null;
  const att = attempts.get(c.mint);
  if (att && (att.count >= 2 || slot - att.lastSlot < 120)) return null;

  const age = slot - c.bornSlot;
  const maxAge = CFG.maxAgeSlots * (1 + press * 0.7);
  if (age < CFG.minAgeSlots || age > maxAge) return null;
  if (c.trades < Math.max(5, CFG.minTrades - press * 3)) return null;
  if (c.buyers.size < Math.max(4, CFG.minBuyers - press * 2)) return null;
  if (c.creatorSold && press < 3) return null;

  const totalSol = c.buySol + c.sellSol;
  if (totalSol <= 0) return null;
  const buyShare = c.buySol / totalSol;
  if (buyShare < CFG.minBuyShare - press * 0.045) return null;

  const recent = recentFlow(c, slot, 700);
  if (recent.prints < 4) return null;
  if (recent.buyShare < CFG.minRecentBuyShare - press * 0.04) return null;
  if (recent.net <= 0 && press < 2) return null;

  const runup = c.price / c.firstPrice;
  if (runup < CFG.minRunup - press * 0.05) return null;
  if (runup > CFG.maxRunup + press * 1.5) return null;
  if (c.price < c.peakPrice * (CFG.peakFloor - press * 0.04)) return null;

  const lagPrice = laggedPrice(c, slot, CFG.momentumLagSlots);
  const momentum = lagPrice > 0 ? c.price / lagPrice : 1;
  if (momentum < CFG.minMomentum - press * 0.025) return null;

  const capSol = toSol(state.maxBuyLamports(c.mint));
  const baseStakeSol = Math.min(CFG.stakeCapSol, capSol);
  const stakeFloorSol = Math.max(0.02, CFG.stakeFloorSol - press * 0.006);
  if (baseStakeSol < stakeFloorSol) return null;

  // Quality-scaled sizing: concentrate risk on the strongest traction and keep
  // marginal entries (including pacing-loosened ones, which score low because
  // the anchors below are the un-loosened thresholds) smaller. Each signal is
  // normalised 0..1 between "barely passes" and "strong", then weighted into a
  // traction quality score that scales the stake from 0.55x to 1.0x. The
  // maxBuy cap is already in baseStakeSol, and the floor is preserved as a
  // minimum ticket rather than rejecting an otherwise-qualifying coin.
  const clamp01 = (x: number): number => Math.min(1, Math.max(0, x));
  const quality =
    clamp01((c.buyers.size - CFG.minBuyers) / (45 - CFG.minBuyers)) * 0.25 +
    clamp01((buyShare - CFG.minBuyShare) / (0.92 - CFG.minBuyShare)) * 0.2 +
    clamp01((recent.buyShare - CFG.minRecentBuyShare) / (0.95 - CFG.minRecentBuyShare)) * 0.15 +
    clamp01((momentum - CFG.minMomentum) / (1.65 - CFG.minMomentum)) * 0.2 +
    clamp01((c.price / c.peakPrice - CFG.peakFloor) / (1 - CFG.peakFloor)) * 0.1 +
    clamp01(capSol / CFG.stakeCapSol) * 0.1;
  const stakeScale = 0.55 + 0.45 * quality;
  const stakeSol = Math.max(baseStakeSol * stakeScale, Math.min(baseStakeSol, stakeFloorSol));

  // Rank: fresh momentum and broad demand first, mild penalty for late runups.
  const score =
    Math.log(momentum) * 3 +
    buyShare * 1.2 +
    recent.buyShare * 1.2 +
    Math.min(c.buyers.size, 60) / 60 +
    Math.min(capSol, 0.3) -
    Math.max(0, runup - 2.2) * 0.25 -
    age / 20000;
  return { coin: c, score, stakeSol };
}

function exitOrders(state: BotState, slot: number, budget: number): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, holding] of state.positions) {
    if (orders.length >= budget) break;
    const c = coins.get(mint);
    const t = tickets.get(mint);
    if (!c || c.complete || c.price <= 0) continue;
    if ([...state.pending.values()].some((p) => p.order.mint === mint)) continue;

    const entryPrice = t && t.entryPrice > 0 ? t.entryPrice : c.price;
    const gain = c.price / entryPrice;
    if (t) t.peakPrice = Math.max(t.peakPrice, c.price);
    const peak = t ? Math.max(t.peakPrice, entryPrice) : c.peakPrice;
    const heldSlots = t ? slot - t.entrySlot : 0;
    const recent = recentFlow(c, slot, 500);

    let sellFrac = 0;
    let urgent = false;
    if (gain <= CFG.stopLossGain) {
      sellFrac = 1;
      urgent = true;
    } else if (c.creatorSold && t && !t.creatorSoldAtEntry) {
      sellFrac = 1;
      urgent = true;
    } else if (recent.prints >= 5 && recent.buyShare < 0.32 && recent.net < 0) {
      sellFrac = 1;
      urgent = true;
    } else if (peak / entryPrice >= CFG.trailArmGain && c.price <= peak * CFG.trailDrop) {
      sellFrac = 1;
    } else if (heldSlots >= CFG.maxHoldSlots) {
      sellFrac = 1;
    } else if (heldSlots >= CFG.staleHoldSlots && gain < CFG.staleGain) {
      sellFrac = 1;
    } else if (heldSlots >= 300 && slot - c.lastTradeSlot >= CFG.quietSlots) {
      sellFrac = 1;
    } else if (t && !t.bankedHalf && gain >= CFG.takeProfitGain) {
      sellFrac = CFG.takeProfitFrac;
      t.bankedHalf = true;
    }
    if (sellFrac <= 0) continue;

    const tokens =
      sellFrac >= 1
        ? holding.token_amount
        : (holding.token_amount * BigInt(Math.round(sellFrac * 1000))) / 1000n;
    if (tokens <= 0n) continue;
    orders.push({
      side: 'sell',
      mint,
      token_amount: tokens,
      max_slippage_bps: urgent ? CFG.stopSlippageBps : CFG.sellSlippageBps,
    });
  }
  return orders;
}

function prune(slot: number, state: BotState): void {
  if (slot - lastPruneSlot < 6000) return;
  lastPruneSlot = slot;
  for (const [mint, c] of coins) {
    if (state.positions.has(mint)) continue;
    if (slot - c.lastTradeSlot > 16000) coins.delete(mint);
  }
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    ingestFills(batch);
    const touched = ingest(batch);
    prune(batch.slot, state);

    const maxOrders = state.hello.caps.max_orders_per_batch;
    const orders: OrderInput[] = exitOrders(state, batch.slot, maxOrders);

    const elapsed = batch.slot - firstSlot;
    const press = pressure(batch.slot);
    // Stop opening near the nominal end unless the guardrail still needs coins;
    // the harness flatten would close them anyway, but a real exit is cleaner.
    const endCutoff = everBought.size >= 20 ? CFG.windowSlots - 1800 : CFG.windowSlots - 500;
    if (elapsed < endCutoff) {
      const freeSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
      const room = Math.min(freeSlots, maxOrders - orders.length);
      if (room > 0) {
        const pendingMints = new Set([...state.pending.values()].map((p) => p.order.mint));
        const candidates: Candidate[] = [];
        for (const mint of touched) {
          if (pendingMints.has(mint)) continue;
          const c = coins.get(mint);
          if (!c) continue;
          const cand = evaluate(state, c, batch.slot, press);
          if (cand) candidates.push(cand);
        }
        candidates.sort((a, b) => b.score - a.score || (a.coin.mint < b.coin.mint ? -1 : 1));

        let freeCash = toSol(state.freeCashLamports());
        // Keep a cash buffer so tx fees and later, better entries stay possible.
        const spendable = Math.max(0, freeCash - 0.6);
        let spent = 0;
        for (const cand of candidates.slice(0, room)) {
          const stake = Math.min(cand.stakeSol, spendable - spent);
          if (stake < 0.02) continue;
          spent += stake;
          const att = attempts.get(cand.coin.mint) ?? { count: 0, lastSlot: -9999 };
          att.count += 1;
          att.lastSlot = batch.slot;
          attempts.set(cand.coin.mint, att);
          orders.push({
            side: 'buy',
            mint: cand.coin.mint,
            quote_lamports: BigInt(Math.floor(stake * SOL)),
            max_slippage_bps: CFG.buySlippageBps,
          });
        }
      }
    }
    return orders;
  },
});
