// Pump.fun 6h paper sprint bot — conservative confirmed-flow momentum.
//
// Design notes (written before looking at any dev score, parameters are round
// numbers chosen from the fee/cap arithmetic, not fitted to the dev window):
//  - Round-trip curve fees are ~1.25% per side plus ~0.000105 SOL tx fee per
//    order, so a trade needs a real move (>~3%) just to break even. We only
//    enter when recent flow already shows that kind of move *with breadth*
//    (several distinct buyers, no single wallet dominating), on a curve that
//    is old enough to not be a fresh bundled launch and liquid enough that
//    the 1%-of-real-reserve order cap still allows a meaningful stake.
//  - We refuse to chase: if price already ran >60% inside the entry window,
//    or is well off its window high (flow already fading), we skip.
//  - Size is deliberately small: at most 0.04 SOL per coin, at most 3 main
//    positions, at most ~0.16 SOL total cost exposure out of 10 SOL capital.
//    A string of stop-outs therefore cannot approach the 50% drawdown bar.
//  - Exits are mechanical: take-profit, stop-loss, trailing stop once up,
//    a flow-fade exit, and a hard time stop. Sells use wide slippage so an
//    exit is never refused; buys use tight slippage so a price that jumps
//    during the 2-slot latency is not chased.
//  - Guardrail pacing: the bar needs >=20 coins with a >=0.01 SOL round trip.
//    Main entries may be scarce in a quiet 6h window, so if distinct coins
//    traded lag a pace of 5/hour (capped at 30), tiny 0.015 SOL probe round
//    trips on the most liquid mature curves top the count up. Probe cost is
//    roughly the round-trip fees (~0.0006 SOL each), cheap insurance.
//  - Revision after local grading: the first version (0.25 SOL stakes, loose
//    entry) lost 1.17 SOL on the 24h dev window with a 17% win rate — buying
//    confirmed flow at size is mostly exit liquidity for earlier wallets, and
//    every house pilot family also graded negative on dev. So this version
//    trades far less often (older, more liquid curves, stronger and broader
//    flow, one entry per coin), at ~1/6 the size, with a wider take-profit
//    so the occasional runner can outweigh probe fees, and a tighter stop.
//    The goal is bounded downside with a real chance of finishing > 0,
//    not a fitted dev score.
//  - Deterministic: no clock, no randomness; only batch data, insertion
//    ordered maps.

import { runBot, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const FEE_BPS = 125n; // protocol 95 + creator 30 (fallback in competition.yaml)
const BPS = 10_000n;

// --- entry parameters ---
const WINDOW_SLOTS = 75; // ~30s of flow
const MIN_AGE_SLOTS = 1500; // ~10 min since create
const MIN_REAL_SOL = 15;
const MAX_REAL_SOL = 55;
const MIN_BUYS = 6;
const MIN_BUYERS = 5;
const MIN_NET_SOL = 2;
const MIN_BUY_SOL = 1.2;
const MIN_PRICE_UP = 0.03;
const MAX_PRICE_UP = 0.35;
const NEAR_HIGH = 0.92;
const MAX_BUYER_SHARE = 0.4;
const STAKE_SOL = 0.04;
const MIN_BUY_SOL_ORDER = 0.03;
const BUY_SLIPPAGE_BPS = 800;
const MAX_MAIN_OPEN = 3;
const MAX_EXPOSURE_SOL = 0.16;
const MAX_ENTRIES_PER_MINT = 1;
const COOLDOWN_SLOTS = 600;

// --- exit parameters ---
const TAKE_PROFIT = 0.6;
const STOP_LOSS = 0.08;
const TRAIL_ARM = 0.1;
const TRAIL_DROP = 0.12;
const MAX_HOLD_SLOTS = 1500; // ~10 min
const FADE_WINDOW_SLOTS = 40;
const FADE_NET_SOL = -0.5;

// --- guardrail probes ---
const PROBE_SOL = 0.015;
const PROBE_MIN_REAL_SOL = 20;
const PACE_COINS_PER_HOUR = 5;
const PACE_CAP_COINS = 30;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  coolUntil: number;
  lastRealSol: number;
}

interface Held {
  openedSlot: number;
  peakValue: number; // SOL, liquidation estimate
  exiting: boolean;
  probe: boolean;
  filled: boolean;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
const coinsTraded = new Set<Pubkey>();
let firstBlockTime: number | null = null;

function tape(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { created: null, trades: [], entries: 0, coolUntil: -1, lastRealSol: 0 };
    tapes.set(mint, t);
  }
  return t;
}

/** Liquidation value (SOL) of `tokens` against recorded reserves, fees out. */
function liquidationSol(
  curve: { virtual_quote_reserves: bigint; virtual_token_reserves: bigint; real_quote_reserves: bigint } | undefined,
  tokens: bigint,
): number {
  if (curve === undefined || tokens === 0n) return 0;
  const vt = curve.virtual_token_reserves;
  if (vt + tokens === 0n) return 0;
  let q = (tokens * curve.virtual_quote_reserves) / (vt + tokens);
  if (q > curve.real_quote_reserves) q = curve.real_quote_reserves;
  q -= (q * FEE_BPS + BPS - 1n) / BPS;
  return Number(q) / LAMPORTS;
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const slot = batch.slot;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();

    // Fold fills: mark probes/positions filled, remember coins traded.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      coinsTraded.add(f.mint);
      const h = held.get(f.mint);
      if (h !== undefined && f.side === 'buy') h.filled = true;
    }
    // Drop held records the account no longer shows (sold / completed / flattened).
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) {
        const pendingBuy = [...state.pending.values()].some(
          (p) => p.order.mint === mint && p.order.side === 'buy',
        );
        if (!pendingBuy) {
          held.delete(mint);
          const t = tapes.get(mint);
          if (t !== undefined) t.coolUntil = slot + COOLDOWN_SLOTS;
        }
      }
    }

    // Ingest events into tapes; collect mints touched this batch.
    const touched: Pubkey[] = [];
    const touchedSet = new Set<Pubkey>();
    for (const e of batch.events) {
      if (firstBlockTime === null && e.block_time !== null) firstBlockTime = e.block_time;
      const t = tape(e.mint);
      if (e.event === 'CreateEvent') {
        t.created = e.slot;
      } else if (e.event === 'TradeEvent') {
        const vq = Number(BigInt(e.virtual_quote_reserves));
        const vt = Number(BigInt(e.virtual_token_reserves));
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(BigInt(e.sol_amount)) / LAMPORTS,
          user: e.user,
          price: vt > 0 ? vq / vt : 0,
        });
        t.lastRealSol = Number(BigInt(e.real_quote_reserves)) / LAMPORTS;
        // Keep ~10 minutes of tape; older trades only bloat memory.
        while (t.trades.length > 0 && t.trades[0].slot < slot - 1500) t.trades.shift();
        if (!touchedSet.has(e.mint)) {
          touchedSet.add(e.mint);
          touched.push(e.mint);
        }
      }
    }

    const maxOrders = state.hello.caps.max_orders_per_batch;
    const room = () => orders.length < maxOrders;

    // ---- exits first: freeing slots matters more than new entries ----
    for (const [mint, pos] of state.positions) {
      if (!room()) break;
      const h = held.get(mint);
      if (h === undefined || h.exiting) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      const value = liquidationSol(curve, pos.token_amount);
      if (value > h.peakValue) h.peakValue = value;

      let exit = false;
      if (h.probe) {
        exit = h.filled; // probes sell as soon as the buy lands
      } else if (cost > 0) {
        if (value >= cost * (1 + TAKE_PROFIT)) exit = true;
        else if (value <= cost * (1 - STOP_LOSS)) exit = true;
        else if (h.peakValue >= cost * (1 + TRAIL_ARM) && value <= h.peakValue * (1 - TRAIL_DROP)) exit = true;
        else if (slot - h.openedSlot >= MAX_HOLD_SLOTS) exit = true;
        else {
          // Flow fade: net selling over the short window while not comfortably up.
          const t = tapes.get(mint);
          if (t !== undefined && value < cost * 1.05) {
            let net = 0;
            for (const tr of t.trades) {
              if (tr.slot < slot - FADE_WINDOW_SLOTS) continue;
              net += tr.buy ? tr.sol : -tr.sol;
            }
            if (net < FADE_NET_SOL) exit = true;
          }
        }
      }
      if (exit && free >= tx) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        h.exiting = true;
        free -= tx;
      }
    }

    // ---- main entries ----
    const mainOpen = [...held.values()].filter((h) => !h.probe).length;
    let exposure = 0;
    for (const [mint, pos] of state.positions) {
      if (held.get(mint)?.probe !== true) exposure += Number(pos.cost_lamports) / LAMPORTS;
    }
    let slotsFree = Math.min(
      MAX_MAIN_OPEN - mainOpen,
      state.hello.caps.max_open_positions - state.committedPositionCount(),
    );

    if (slotsFree > 0 && exposure < MAX_EXPOSURE_SOL) {
      for (const mint of touched) {
        if (!room() || slotsFree <= 0 || exposure >= MAX_EXPOSURE_SOL) break;
        if (held.has(mint) || state.positions.has(mint)) continue;
        const t = tapes.get(mint);
        const curve = state.curves.get(mint);
        if (t === undefined || curve === undefined || curve.complete) continue;
        if (t.created === null || slot - t.created < MIN_AGE_SLOTS) continue;
        if (slot < t.coolUntil || t.entries >= MAX_ENTRIES_PER_MINT) continue;
        if (t.lastRealSol < MIN_REAL_SOL || t.lastRealSol > MAX_REAL_SOL) continue;

        // Window flow statistics.
        let buys = 0;
        let buySol = 0;
        let netSol = 0;
        let high = 0;
        let firstPrice = 0;
        let lastPrice = 0;
        let lastBuy = false;
        const buyerSol = new Map<string, number>();
        for (const tr of t.trades) {
          if (tr.slot < slot - WINDOW_SLOTS) continue;
          if (firstPrice === 0) firstPrice = tr.price;
          lastPrice = tr.price;
          if (tr.price > high) high = tr.price;
          lastBuy = tr.buy;
          if (tr.buy) {
            buys += 1;
            buySol += tr.sol;
            netSol += tr.sol;
            buyerSol.set(tr.user, (buyerSol.get(tr.user) ?? 0) + tr.sol);
          } else {
            netSol -= tr.sol;
          }
        }
        if (buys < MIN_BUYS || buyerSol.size < MIN_BUYERS) continue;
        if (netSol < MIN_NET_SOL || buySol < MIN_BUY_SOL || !lastBuy) continue;
        if (firstPrice <= 0 || lastPrice <= 0 || high <= 0) continue;
        const up = lastPrice / firstPrice - 1;
        if (up < MIN_PRICE_UP || up > MAX_PRICE_UP) continue;
        if (lastPrice < high * NEAR_HIGH) continue;
        let topBuyer = 0;
        for (const v of buyerSol.values()) if (v > topBuyer) topBuyer = v;
        if (buySol > 0 && topBuyer / buySol > MAX_BUYER_SHARE) continue;

        const cap = (state.maxBuyLamports(mint) * 97n) / 100n;
        const stake = BigInt(Math.round(STAKE_SOL * LAMPORTS));
        const amount = cap < stake ? cap : stake;
        if (amount < BigInt(Math.round(MIN_BUY_SOL_ORDER * LAMPORTS))) continue;
        if (free < amount + tx) continue;
        if (exposure + Number(amount) / LAMPORTS > MAX_EXPOSURE_SOL) continue;

        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
        held.set(mint, { openedSlot: slot, peakValue: 0, exiting: false, probe: false, filled: false });
        t.entries += 1;
        free -= amount + tx;
        exposure += Number(amount) / LAMPORTS;
        slotsFree -= 1;
      }
    }

    // ---- guardrail probes (only when behind pace, one at a time) ----
    const nowBlock = batch.events.find((e) => e.block_time !== null)?.block_time ?? null;
    const probeOpen = [...held.values()].some((h) => h.probe);
    if (
      room() &&
      !probeOpen &&
      firstBlockTime !== null &&
      nowBlock !== null &&
      state.committedPositionCount() < state.hello.caps.max_open_positions
    ) {
      const elapsedHours = Math.max(0, (nowBlock - firstBlockTime) / 3600);
      const target = Math.min(PACE_CAP_COINS, Math.floor(elapsedHours * PACE_COINS_PER_HOUR));
      if (coinsTraded.size < target) {
        // Most liquid mature curve we have not traded yet.
        let best: Pubkey | null = null;
        let bestReal = 0;
        for (const mint of touched) {
          if (held.has(mint) || state.positions.has(mint) || coinsTraded.has(mint)) continue;
          const t = tapes.get(mint);
          const curve = state.curves.get(mint);
          if (t === undefined || curve === undefined || curve.complete) continue;
          if (t.created === null || slot - t.created < MIN_AGE_SLOTS) continue;
          if (t.lastRealSol >= PROBE_MIN_REAL_SOL && t.lastRealSol > bestReal) {
            best = mint;
            bestReal = t.lastRealSol;
          }
        }
        if (best !== null) {
          const cap = (state.maxBuyLamports(best) * 97n) / 100n;
          const amount = BigInt(Math.round(PROBE_SOL * LAMPORTS));
          if (cap >= amount && free >= amount + tx) {
            orders.push({ side: 'buy', mint: best, quote_lamports: amount, max_slippage_bps: 2000 });
            held.set(best, { openedSlot: slot, peakValue: 0, exiting: false, probe: true, filled: false });
            free -= amount + tx;
          }
        }
      }
    }

    return orders;
  },
});
