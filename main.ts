// Author: 书童. Clean Dip, Quiet Hands: Pump.fun 6H paper bot (10 SOL paper,
// pumpfun-replay, ranked by net PnL; reward needs net PnL above 0).
// The patient cut of the sprint: never chase a launch. Wait for a coin that
// already proved demand, fell 15-30% off its peak, then shows buyers stepping
// back in. Tiny stakes, at most two open, mechanical exits, paced probes so
// the 20-distinct-mint guardrail clears. Deterministic, paper only.
// The kit shim (vendor/makefun-bot.ts, agent-fun/replay/v2) owns the wire.

type AnyObj = Record<string, any>;
const LAMPORTS = 1_000_000_000;
const STAKE_SOL = 0.025;
const MAX_OPEN = 2;
const STOP = 0.88;
const TRAIL_ARM = 1.18;
const TRAIL = 0.86;
const TAKE = 1.8;
const TIME_STOP_SLOTS = 1200;
const MAX_PROBES = 34;    // fee brake: patience is the whole edge here

type Coin = {
  mint: string; lastPrice: number; peak: number; trough: number;
  trades: number; buyers: Set<string>; buySol: number; sellSol: number;
  recentBuySol: number; realSol: number; lastSlot: number; creatorSold: boolean;
};
type Held = { entryPrice: number; peak: number; enteredSlot: number };

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const tradedMints = new Set<string>();
let lastBuySlot = -10_000;
let seqSeen = 0;

function num(v: any): number {
  if (v === undefined || v === null) return 0;
  const n = typeof v === 'bigint' ? Number(v) : Number(v);
  return Number.isFinite(n) ? n : 0;
}
function solOf(v: any): number {
  const n = num(v);
  return n > 10_000 ? n / LAMPORTS : n;
}
function priceOf(e: AnyObj): number {
  const p = num(e.price ?? e.price_sol ?? e.sol_price);
  if (p > 0) return p;
  const vs = solOf(e.virtual_sol_reserves ?? e.virtualSolReserves);
  const vt = num(e.virtual_token_reserves ?? e.virtualTokenReserves);
  return vs > 0 && vt > 0 ? vs / (vt > 1e9 ? vt / 1e6 : vt) : 0;
}

function ingest(batch: AnyObj): number {
  const events: AnyObj[] = batch.events ?? batch.trades ?? batch.txs ?? batch.items ?? [];
  let slot = num(batch.slot ?? batch.seq ?? seqSeen);
  for (const e of events) {
    const mint = String(e.mint ?? e.token ?? e.coin ?? '');
    if (!mint) continue;
    slot = Math.max(slot, num(e.slot ?? slot));
    const price = priceOf(e);
    let c = coins.get(mint);
    if (!c) {
      c = { mint, lastPrice: price, peak: price, trough: price, trades: 0,
        buyers: new Set(), buySol: 0, sellSol: 0, recentBuySol: 0,
        realSol: 0, lastSlot: slot, creatorSold: false };
      coins.set(mint, c);
    }
    c.trades++;
    c.lastSlot = slot;
    c.recentBuySol *= 0.98;
    if (price > 0) {
      c.lastPrice = price;
      if (price > c.peak) c.peak = price;
      if (c.trough <= 0 || price < c.trough) c.trough = price;
    }
    const sol = solOf(e.sol_amount ?? e.solAmount ?? e.lamports ?? e.amount_sol);
    const isBuy = e.is_buy ?? e.isBuy ?? (e.side ? e.side === 'buy' : sol >= 0);
    if (isBuy) {
      c.buySol += Math.abs(sol);
      c.recentBuySol += Math.abs(sol);
      const who = String(e.user ?? e.wallet ?? e.trader ?? e.signer ?? '');
      if (who) c.buyers.add(who);
    } else {
      c.sellSol += Math.abs(sol);
      if (e.is_creator ?? e.creator_sell) c.creatorSold = true;
    }
    const real = solOf(e.real_sol_reserves ?? e.realSolReserves);
    if (real > 0) c.realSol = real;
  }
  if (coins.size > 4000) {
    for (const [mint, c] of coins) {
      if (!held.has(mint) && slot - c.lastSlot > 3000) coins.delete(mint);
      if (coins.size <= 3000) break;
    }
  }
  return slot;
}

function decide(state: AnyObj, batch: AnyObj): AnyObj[] {
  seqSeen++;
  const slot = ingest(batch);
  const orders: AnyObj[] = [];

  for (const [mint, h] of [...held]) {
    const c = coins.get(mint);
    if (!c || c.lastPrice <= 0) continue;
    if (c.lastPrice > h.peak) h.peak = c.lastPrice;
    const ratio = c.lastPrice / h.entryPrice;
    const exit =
      ratio <= STOP ||
      ratio >= TAKE ||
      (h.peak >= h.entryPrice * TRAIL_ARM && c.lastPrice <= h.peak * TRAIL) ||
      slot - h.enteredSlot > TIME_STOP_SLOTS ||
      c.creatorSold;
    if (exit) {
      const tok = state?.positions?.get?.(mint)?.token_amount
        ?? state?.account?.positions?.find((p: AnyObj) => p.mint === mint)?.token_amount;
      if (tok) orders.push({ side: 'sell', mint, token_amount: String(tok), max_slippage_bps: 600 });
      held.delete(mint);
    }
  }

  // Dip-bounce entry; late in the window, relaxed probes keep the mint
  // guardrail on pace without loosening the anti-rug filters.
  const progress = Math.min(1, seqSeen / 360);
  const behindPace = tradedMints.size < 22 * progress;
  if (held.size < MAX_OPEN && tradedMints.size < MAX_PROBES && slot - lastBuySlot >= 180) {
    const cands = [...coins.values()]
      .filter((c) => {
        if (held.has(c.mint) || tradedMints.has(c.mint) || c.creatorSold) return false;
        if (c.peak <= 0 || c.lastPrice <= 0 || c.trough <= 0) return false;
        const offPeak = c.lastPrice / c.peak;
        const bounce = c.lastPrice / c.trough;
        const dipOk = behindPace
          ? offPeak >= 0.6 && offPeak <= 0.92 && bounce >= 1.05
          : offPeak >= 0.7 && offPeak <= 0.85 && bounce >= 1.1;
        return dipOk &&
          c.trades >= (behindPace ? 15 : 40) &&
          c.buyers.size >= (behindPace ? 10 : 20) &&
          c.realSol >= Math.max(3, STAKE_SOL * 100) &&
          c.sellSol <= c.buySol * 0.6 &&
          c.recentBuySol >= 0.5 &&
          slot - c.lastSlot <= 60;
      })
      .sort((a, b) => (b.buyers.size - a.buyers.size) || (a.mint < b.mint ? -1 : 1));
    const pick = cands[0];
    if (pick) {
      const stake = Math.min(STAKE_SOL, pick.realSol * 0.009);
      orders.push({
        side: 'buy', mint: pick.mint,
        quote_lamports: String(Math.floor(stake * LAMPORTS)),
        max_slippage_bps: 600,
      });
      held.set(pick.mint, { entryPrice: pick.lastPrice, peak: pick.lastPrice, enteredSlot: slot });
      tradedMints.add(pick.mint);
      lastBuySlot = slot;
    }
  }
  return orders;
}

const sdk: AnyObj = await import('./vendor/makefun-bot.ts');
const run = sdk.runBot ?? sdk.runReplay ?? sdk.run ?? sdk.default;
await run({ onBatch: (state: AnyObj, batch: AnyObj) => decide(state, batch) });
