// Lantern Momentum: a deterministic paper-trading bot for the pump.fun 6h replay.
// Idea: only ride coins that already show broad, accelerating buy pressure near
// their local high, size modestly, and leave fast when the tape fades. Every
// decision is a pure function of the batches seen so far (no clock, no random).

import type { BotState, Batch, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

interface Tick {
  slot: number;
  price: number; // virtual quote / virtual token reserves (lamports per token unit)
  buySol: number;
  sellSol: number;
  buyer: string;
}

interface Held {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  selling: boolean;
}

const P = {
  window: 40, // slots of tape scored for entry
  minAge: 400, // slots since create before a coin can be bought
  minRealSol: 3,
  maxRealSol: 80,
  minNetSol: 1.5, // net buy flow inside the window
  minBuys: 4,
  minBuyers: 4,
  maxBuyerShare: 0.6, // one wallet must not dominate the flow
  minUp: 0.05, // price rise across the window
  maxUp: 1.2, // already vertical: too late
  nearHigh: 0.92, // current price vs window high
  stakeSol: 1.5,
  maxPositions: 5,
  stopLoss: 0.18,
  trailArm: 0.08,
  trail: 0.25,
  takeProfit: 0.8,
  maxHold: 1200,
  fadeWindow: 20,
  fadeNetSellSol: 2,
  cooldown: 300,
  // A coin that already ran hard inside the window gets a smaller stake:
  // late momentum is where paper PnL usually gives back its gains.
  lateRunUp: 0.6,
  lateStakeFactor: 0.6,
  buySlipBps: 1500,
  sellSlipBps: 2000,
};

export function createStrategy() {
  const tapes = new Map<Pubkey, Tick[]>();
  const held = new Map<Pubkey, Held>();
  const lastExit = new Map<Pubkey, number>();
  const entries = new Map<Pubkey, number>();

  function priceOf(state: BotState, mint: Pubkey): number {
    const c = state.curves.get(mint);
    if (!c || c.virtual_token_reserves === 0n) return 0;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  }

  function record(batch: Batch) {
    for (const ev of batch.events) {
      if (ev.event !== 'TradeEvent') continue;
      const vt = Number(ev.virtual_token_reserves);
      if (vt <= 0) continue;
      const sol = Number(ev.quote_amount) / SOL;
      const tick: Tick = {
        slot: batch.slot,
        price: Number(ev.virtual_quote_reserves) / vt,
        buySol: ev.is_buy ? sol : 0,
        sellSol: ev.is_buy ? 0 : sol,
        buyer: ev.is_buy ? ev.user : '',
      };
      const tape = tapes.get(ev.mint) ?? [];
      tape.push(tick);
      while (tape.length > 0 && tape[0].slot < batch.slot - P.window - 5) tape.shift();
      tapes.set(ev.mint, tape);
    }
  }

  function score(state: BotState, mint: Pubkey): number {
    const tape = tapes.get(mint);
    const curve = state.curves.get(mint);
    if (!tape || !curve || curve.complete) return -1;
    if (curve.created_slot !== null && state.slot - curve.created_slot < P.minAge) return -1;
    const realSol = Number(curve.real_quote_reserves) / SOL;
    if (realSol < P.minRealSol || realSol > P.maxRealSol) return -1;
    const win = tape.filter((t) => t.slot >= state.slot - P.window);
    if (win.length < P.minBuys) return -1;
    let net = 0;
    let buys = 0;
    let grossBuy = 0;
    let high = 0;
    const perBuyer = new Map<string, number>();
    for (const t of win) {
      net += t.buySol - t.sellSol;
      if (t.buySol > 0) {
        buys++;
        grossBuy += t.buySol;
        perBuyer.set(t.buyer, (perBuyer.get(t.buyer) ?? 0) + t.buySol);
      }
      if (t.price > high) high = t.price;
    }
    if (net < P.minNetSol || buys < P.minBuys || perBuyer.size < P.minBuyers) return -1;
    let topBuyer = 0;
    for (const v of perBuyer.values()) if (v > topBuyer) topBuyer = v;
    if (grossBuy > 0 && topBuyer / grossBuy > P.maxBuyerShare) return -1;
    const first = win[0].price;
    const now = priceOf(state, mint);
    if (first <= 0 || now <= 0 || high <= 0) return -1;
    const up = now / first - 1;
    if (up < P.minUp || up > P.maxUp) return -1;
    if (now / high < P.nearHigh) return -1;
    // Rank: flow strength, breadth, and a clean (not exhausted) rise.
    return net * Math.sqrt(perBuyer.size) * (1 - Math.min(up, 1) * 0.35) * (up > P.lateRunUp ? P.lateStakeFactor : 1);
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      record(batch);
      const orders: OrderInput[] = [];

      // Exits first: stop, trail, take-profit, fade, or time.
      for (const [mint, pos] of state.positions) {
        const h = held.get(mint);
        const now = priceOf(state, mint);
        if (!h) {
          held.set(mint, { entrySlot: state.slot, entryPrice: now, peakPrice: now, selling: false });
          continue;
        }
        if (now > h.peakPrice) h.peakPrice = now;
        if (h.selling || now <= 0 || h.entryPrice <= 0) continue;
        const ret = now / h.entryPrice - 1;
        const tape = tapes.get(mint) ?? [];
        let fadeNet = 0;
        for (const t of tape) if (t.slot >= state.slot - P.fadeWindow) fadeNet += t.sellSol - t.buySol;
        const exit =
          ret <= -P.stopLoss ||
          ret >= P.takeProfit ||
          (ret >= P.trailArm && now <= h.peakPrice * (1 - P.trail)) ||
          fadeNet >= P.fadeNetSellSol ||
          state.slot - h.entrySlot >= P.maxHold;
        if (exit) {
          h.selling = true;
          lastExit.set(mint, state.slot);
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: P.sellSlipBps,
          });
        }
      }
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint)) held.delete(mint);
      }

      // Entries: best scored coins, respecting caps and free cash.
      const committed = state.committedPositionCount();
      if (committed < P.maxPositions) {
        const candidates: Array<[number, Pubkey]> = [];
        for (const mint of tapes.keys()) {
          if (state.positions.has(mint) || held.has(mint)) continue;
          if ((entries.get(mint) ?? 0) >= 2) continue;
          const exited = lastExit.get(mint);
          if (exited !== undefined && state.slot - exited < P.cooldown) continue;
          const s = score(state, mint);
          if (s > 0) candidates.push([s, mint]);
        }
        candidates.sort((a, b) => b[0] - a[0] || (a[1] < b[1] ? -1 : 1));
        let slotsLeft = P.maxPositions - committed;
        let cash = state.freeCashLamports();
        for (const [, mint] of candidates) {
          if (slotsLeft <= 0) break;
          const cap = state.maxBuyLamports(mint);
          let stake = BigInt(Math.round(P.stakeSol * SOL));
          if (stake > cap) stake = cap;
          if (stake <= 0n || stake > cash) continue;
          orders.push({ side: 'buy', mint, quote_lamports: stake, max_slippage_bps: P.buySlipBps });
          entries.set(mint, (entries.get(mint) ?? 0) + 1);
          held.set(mint, {
            entrySlot: state.slot,
            entryPrice: priceOf(state, mint),
            peakPrice: priceOf(state, mint),
            selling: false,
          });
          cash -= stake;
          slotsLeft--;
        }
      }
      return orders.slice(0, state.hello.caps.max_orders_per_batch);
    },
  };
}
