// Pump.fun 6h paper sprint: momentum entries, hard risk exits.
// Deterministic: decisions depend only on batch/state data.
import { runBot } from './vendor/makefun-bot.ts';
import type { BotState, Batch, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;
const WINDOW = 150; // slots of flow history used for signals
const TOTAL_SLOTS = 54_000; // ~6h at 0.4s/slot
const MAX_BUYS_PER_BATCH = 2;
const BUY_SLIPPAGE_BPS = 300;
const SELL_SLIPPAGE_BPS = 500;
const TAKE_PROFIT = 0.35;
const STOP_LOSS = -0.18;
const TRAIL_ARM = 0.15;
const TRAIL_DROP = 0.22;
const TIME_STOP_SLOTS = 1200;

type Flow = { slot: number; buy: number; sell: number; price: number };
type Stat = {
  flow: Flow[];
  trades: number;
  buyers: Set<string>;
  lastSeen: number;
  createdSlot: number | null;
  lastPrice: number;
  peakReserve: number; // max real_quote_reserves seen (SOL)
};
type Held = { entrySlot: number; peakPrice: number; peakPnl: number };

const stats = new Map<string, Stat>();
const held = new Map<string, Held>();
const roundTripped = new Set<string>();
const everBought = new Set<string>();
let firstSlot: number | null = null;

function priceOf(vq: bigint, vt: bigint): number {
  if (vt <= 0n || vq <= 0n) return 0;
  return Number(vq) / Number(vt);
}

function statFor(mint: string, slot: number): Stat {
  let s = stats.get(mint);
  if (!s) {
    s = {
      flow: [], trades: 0, buyers: new Set(), lastSeen: slot,
      createdSlot: null, lastPrice: 0, peakReserve: 0,
    };
    stats.set(mint, s);
  }
  return s;
}

function ingest(state: BotState, batch: Batch): void {
  for (const ev of batch.events as any[]) {
    if (!ev || typeof ev.mint !== 'string') continue;
    const slot = typeof ev.slot === 'number' ? ev.slot : state.slot;
    const s = statFor(ev.mint, slot);
    s.lastSeen = slot;
    if (ev.event === 'CreateEvent') {
      s.createdSlot = slot;
      continue;
    }
    if (ev.event !== 'TradeEvent') continue;
    s.trades += 1;
    const sol = Number(BigInt(ev.sol_amount ?? '0')) / 1e9;
    const price = priceOf(
      BigInt(ev.virtual_quote_reserves ?? '0'),
      BigInt(ev.virtual_token_reserves ?? '0'),
    );
    if (price > 0) s.lastPrice = price;
    const realRes = Number(BigInt(ev.real_quote_reserves ?? '0')) / 1e9;
    if (realRes > s.peakReserve) s.peakReserve = realRes;
    if (ev.is_buy && typeof ev.user === 'string' && s.buyers.size < 64) {
      s.buyers.add(ev.user);
    }
    s.flow.push({
      slot,
      buy: ev.is_buy ? sol : 0,
      sell: ev.is_buy ? 0 : sol,
      price,
    });
    // Keep only the rolling window (plus a little slack).
    while (s.flow.length > 0 && s.flow[0].slot < slot - WINDOW - 50) {
      s.flow.shift();
    }
  }
  for (const f of batch.fills as any[]) {
    if (!f || typeof f.mint !== 'string') continue;
    if (f.side === 'sell' && BigInt(f.token_amount ?? '0') > 0n) {
      roundTripped.add(f.mint);
    }
    if (f.side === 'buy' && BigInt(f.token_amount ?? '0') > 0n) {
      everBought.add(f.mint);
    }
  }
}

type Signal = {
  buySol: number; sellSol: number; buys: number; sells: number;
  priceNow: number; priceThen: number; change: number;
};

function signal(s: Stat, slot: number): Signal {
  let buySol = 0, sellSol = 0, buys = 0, sells = 0;
  let priceThen = 0, priceNow = s.lastPrice;
  for (const f of s.flow) {
    if (f.slot < slot - WINDOW) continue;
    if (priceThen === 0 && f.price > 0) priceThen = f.price;
    if (f.price > 0) priceNow = f.price;
    buySol += f.buy;
    sellSol += f.sell;
    if (f.buy > 0) buys += 1;
    if (f.sell > 0) sells += 1;
  }
  const change = priceThen > 0 ? priceNow / priceThen - 1 : 0;
  return { buySol, sellSol, buys, sells, priceNow, priceThen, change };
}

function pendingMints(state: BotState): Set<string> {
  const out = new Set<string>();
  try {
    for (const [k, v] of state.pending as Map<any, any>) {
      if (typeof k === 'string') out.add(k);
      if (v && typeof v.mint === 'string') out.add(v.mint);
    }
  } catch { /* pending shape unknown; exits still guard via positions */ }
  return out;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  if (firstSlot === null) firstSlot = state.slot;
  ingest(state, batch);
  const orders: OrderInput[] = [];
  const pending = pendingMints(state);
  const elapsed = Math.max(0, state.slot - firstSlot);
  const progress = Math.min(1, elapsed / TOTAL_SLOTS);
  // Guardrail pace: want >=25 distinct round trips by the end.
  const distinct = new Set([...roundTripped, ...everBought]).size;
  const behind = distinct < 25 * progress;
  const veryBehind = distinct < 25 * progress * 0.6 && progress > 0.15;

  // --- Sync held-position bookkeeping with actual positions. ---
  for (const [mint] of [...held]) {
    if (!state.positions.has(mint)) held.delete(mint);
  }
  for (const [mint, pos] of state.positions) {
    if (pos.token_amount <= 0n) continue;
    const curve = state.curves.get(mint);
    const price = curve
      ? priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves)
      : 0;
    let h = held.get(mint);
    if (!h) {
      h = { entrySlot: state.slot, peakPrice: price, peakPnl: 0 };
      held.set(mint, h);
    }
    if (price > h.peakPrice) h.peakPrice = price;
    if (price > 0 && pos.cost_lamports > 0n) {
      const value = Number(pos.token_amount) * price;
      const pnl = value / Number(pos.cost_lamports) - 1;
      if (pnl > h.peakPnl) h.peakPnl = pnl;
    }
  }

  // --- Exits first: free slots and lock in / cut losses. ---
  let exitsIssued = 0;
  for (const [mint, pos] of state.positions) {
    if (pos.token_amount <= 0n || pending.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0 || pos.cost_lamports <= 0n) continue;
    const value = Number(pos.token_amount) * price;
    const pnl = value / Number(pos.cost_lamports) - 1;
    const h = held.get(mint);
    const s = stats.get(mint);
    const sig = s ? signal(s, state.slot) : null;
    const realSol = Number(curve.real_quote_reserves) / 1e9;

    let exit = false;
    if (pnl >= TAKE_PROFIT) exit = true;
    else if (pnl <= STOP_LOSS) exit = true;
    else if (
      h && h.peakPnl > TRAIL_ARM && h.peakPrice > 0 &&
      price < h.peakPrice * (1 - TRAIL_DROP)
    ) exit = true;
    else if (
      h && state.slot - h.entrySlot > TIME_STOP_SLOTS && pnl < 0.10
    ) exit = true;
    else if (
      sig && sig.sellSol > 0.3 && sig.sellSol > sig.buySol * 2.5 && pnl < 0.05
    ) exit = true; // momentum collapse
    else if (
      s && s.peakReserve > 2 && realSol < s.peakReserve * 0.55 && pnl < 0
    ) exit = true; // reserves draining fast
    // Near the end, flatten everything so PnL is realized.
    if (progress > 0.985) exit = true;

    if (exit) {
      orders.push({
        side: 'sell', mint,
        token_amount: pos.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      roundTripped.add(mint);
      exitsIssued += 1;
    }
  }

  // --- Entries: strongest clean momentum first. ---
  const maxOpen = state.hello?.caps?.max_open_positions ?? 5;
  const committed = state.committedPositionCount();
  // A position with a sell in flight still counts as open until it fills,
  // so exits issued this batch do not free a slot for a same-batch buy.
  void exitsIssued;
  const slotsFree = maxOpen - committed;
  if (slotsFree > 0 && progress < 0.97) {
    const minReserve = veryBehind ? 2 : behind ? 3 : 4; // SOL
    const minBuys = veryBehind ? 3 : 4;
    const minRatio = veryBehind ? 1.8 : 2.5; // buy SOL vs sell SOL
    const minChange = veryBehind ? 0.02 : 0.05;
    const maxChange = 1.2; // not already parabolic
    const maxAge = veryBehind ? 20_000 : 12_000; // slots since creation

    type Cand = { mint: string; score: number; maxBuy: bigint };
    const cands: Cand[] = [];
    for (const [mint, s] of stats) {
      if (state.positions.has(mint) || pending.has(mint)) continue;
      if (s.lastSeen < state.slot - WINDOW) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const realSol = Number(curve.real_quote_reserves) / 1e9;
      if (realSol < minReserve) continue;
      const created = curve.created_slot ?? s.createdSlot;
      if (created !== null && created !== undefined &&
          state.slot - created > maxAge) continue;
      const maxBuy = state.maxBuyLamports(mint);
      if (maxBuy < 20_000_000n) continue; // < 0.02 SOL cap: not worth fees
      const sig = signal(s, state.slot);
      if (sig.buys < minBuys) continue;
      if (sig.buySol < 0.5) continue;
      if (sig.buySol < sig.sellSol * minRatio) continue;
      if (sig.change < minChange || sig.change > maxChange) continue;
      if (s.buyers.size < 3) continue;
      // Score: flow imbalance + breadth + moderate rise; prefer fresh mints
      // while the distinct-coin guardrail is still unmet.
      let score =
        Math.log1p(sig.buySol) * 2 +
        Math.min(sig.buys, 20) * 0.15 +
        Math.min(s.buyers.size, 20) * 0.1 +
        Math.min(sig.change, 0.6) -
        Math.log1p(sig.sellSol);
      if (distinct < 25 && !everBought.has(mint)) score += 0.75;
      if (distinct < 25 && everBought.has(mint)) score -= 1.5;
      cands.push({ mint, score, maxBuy });
    }
    cands.sort((a, b) => b.score - a.score);

    const freeCash = state.freeCashLamports();
    // Keep ~1 SOL reserve unless a signal is exceptionally strong.
    const reserve = cands.length > 0 && cands[0].score > 6 ? 0n : SOL;
    let budget = freeCash > reserve ? freeCash - reserve : 0n;
    let buys = 0;
    for (const c of cands) {
      if (buys >= MAX_BUYS_PER_BATCH || buys >= slotsFree) break;
      if (orders.length >= 16) break;
      const slotsLeft = Math.max(1, slotsFree - buys);
      const perSlot = budget / BigInt(slotsLeft + 1);
      let size = (c.maxBuy * 95n) / 100n;
      const cap = veryBehind ? 50_000_000n : 350_000_000n; // 0.05 / 0.35 SOL
      if (size > cap) size = cap;
      if (size > perSlot) size = perSlot;
      if (size < 12_000_000n) continue; // below 0.012 SOL: fees eat it
      orders.push({
        side: 'buy', mint: c.mint,
        quote_lamports: size,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      everBought.add(c.mint);
      budget -= size;
      buys += 1;
    }
  }

  // --- Prune stale stats to bound memory. ---
  if (stats.size > 4000) {
    for (const [mint, s] of [...stats]) {
      if (!state.positions.has(mint) && s.lastSeen < state.slot - 5000) {
        stats.delete(mint);
      }
    }
  }
  return orders.slice(0, 16);
}

await runBot({ onBatch });
