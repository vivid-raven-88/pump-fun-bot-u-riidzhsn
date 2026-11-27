// Pump.fun Bot Sprint — a paper-trading bot for pump.fun bonding curves.
//
// Protocol: agent-fun/replay/v2 (see the kit's contracts/protocol.ts). The
// harness feeds one JSON object per line on stdin: hello once, then one batch
// per slot that carries universe events, then done. The bot answers every
// batch with exactly one reply line ({type:"reply", seq, orders[]}) and exits
// on done without replying.
//
// Strategy (v1, momentum flip — the calibration data says the edge lives in
// the first 1-3 minutes and most pumps spike and fade, so entries are early
// and exits are fast and mechanical):
//   ENTRY: only coins that attract real buying — at least 10 SOL of buy
//   volume since create. In the calibration window, coins with under 2 SOL
//   of first-minute buy volume NEVER reached 2x, so they are skipped and
//   the fees saved; coins over 10 SOL peaked at a 2.42x median. Once the
//   volume bar is met, buy in the create batch or when the price reaches
//   1.30x the create price. Target 0.06 SOL per coin, scaled in one slot at
//   a time, each buy capped at 1% of the coin's real SOL reserve (the
//   protocol cap) and at least 0.01 SOL per order. Top up only while the coin
//   is younger than 120s and below 1.50x its create price.
//   EXIT the whole position when its net sell value reaches 1.06x its cost
//   (take profit), falls to 0.99x its cost (stop loss), falls 15% below the
//   best net value it reached (trailing stop), or 20s pass after the first
//   fill (timeout — spikes fade within a minute, so the bot scalps the pop
//   and gets out; longer holds only lost more in every calibration sweep).
//   At most 5 open positions; one shot per coin, never re-enter.
//
//   CALIBRATION (24h of pump.fun data, 2 Nov 2026; 1,222 creates, 1,123
//   with trades; local replay harness, NOT the official grader):
//   - Full run: net PnL -0.42 SOL, 377 round trips (all >= 0.01 SOL, bar
//     is 20), win rate 15.1%, max drawdown 4.21%, final cash 9.58 SOL.
//     Each 6h slice lost ~0.10 SOL, so the result is consistent, not one
//     bad hour. Exit multiple mean 1.01x / median 1.00x: the bot exits
//     near cost on average and the ~2.9% round-trip fees turn that into
//     -0.0011 SOL per trade. Honest verdict: this strategy is a
//     breakeven-price scalper that loses on fees in the calibration
//     window; it clears the minimum bar by a wide margin with a small
//     drawdown, but positive PnL on the fresh final tape is NOT proven.
//   - What the sweeps showed (~40 variants): tighter/faster always lost
//     less (TP 1.06 / SL 0.99 / 20s beat TP 1.60 / SL 0.75 / 300s by
//     ~3.2 SOL); the 10 SOL volume filter beat no filter by ~0.2 SOL;
//     letting runners run (no fixed TP, 10-30 min holds) lost MORE
//     (-2.2 to -3.3 SOL); dip-buying the fade did not bounce (median
//     1.00x). The 2-slot fill latency and the 95+30 bps curve fees are
//     the structural costs no variant escaped.
//
// Everything is deterministic: every decision comes from the event stream
// alone. No clock, no randomness, no network, no environment reads. Two runs
// on the same data produce byte-identical replies.
//
// Fees (from hello): curve 95+30 bps on the landing trade (fallbacks when
// none), 5,000 + 100,000 lamports tx fee per order. A buy's quote_lamports
// is SOL spent including curve fees; a sell's token_amount is tokens sold.

import * as readline from "node:readline";

// ------------------------------------------------------------------ constants

const TARGET_LAMPORTS = 60_000_000n; // 0.06 SOL per coin
const MIN_BUY_LAMPORTS = 10_000_000n; // 0.01 SOL: round-trip floor, and dust guard
const ENTRY_MULT_NUM = 130n; // enter at 1.30x create price
const ENTRY_MULT_DEN = 100n;
const ENTRY_ON_CREATE = true; // also enter in the create batch itself: the
// first buy then fills near the create price, before the pop, instead of
// chasing it 2 slots after the trigger print. The 1.30x trigger stays as a
// fallback for mints whose create batch was missed.
const ENTRY_MIN_BUY_VOL = 10_000_000_000n; // 10 SOL of buy volume since
// create before entering: coins that never attract real buying never pump
// (in the calibration window, coins with <2 SOL of first-minute buy volume
// had a 0% chance of ever reaching 2x, and coins over 10 SOL peaked at a
// 2.42x median), so skip them and save the fees.
const TOPUP_MAX_MULT_NUM = 150n; // stop topping up above 1.50x create price
const TOPUP_MAX_MULT_DEN = 100n;
const ENTRY_WINDOW_S = 300; // enter within 300s of creation
const TOPUP_WINDOW_S = 120; // top up only within 120s of creation
const TP_NUM = 106n; // take profit at 1.06x cost (net sell value / cost)
const TP_DEN = 100n;
const SL_NUM = 99n; // stop loss at 0.99x cost
const SL_DEN = 100n;
const TRAIL_NUM = 85n; // trailing stop: exit at 15% below the peak net value
const TRAIL_DEN = 100n;
const HOLD_TIMEOUT_S = 20; // exit 20s after the first fill
const MAX_POSITIONS = 5;
const BUY_SLIPPAGE_BPS = 1000;
const SELL_SLIPPAGE_BPS = 1000;
const BPS = 10_000n;

// ------------------------------------------------------------------ curve math
// Ported from the harness's sim/curve.ts (BigInt, divisions floor).

const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;
const feeOf = (amount: bigint, bps: bigint): bigint => ceilDiv(amount * bps, BPS);

function exactInSplit(spendable: bigint, feeBps: bigint, creatorBps: bigint) {
  const net0 = (spendable * BPS) / (BPS + feeBps + creatorBps);
  const fee = feeOf(net0, feeBps);
  const creatorFee = feeOf(net0, creatorBps);
  const over = net0 + fee + creatorFee > spendable ? net0 + fee + creatorFee - spendable : 0n;
  return { q: net0 - over, fee, creatorFee };
}

interface CurveState {
  vq: bigint;
  vt: bigint;
  rq: bigint;
  rt: bigint;
}

function buyTokensOutForQuote(q: bigint, s: CurveState): bigint {
  return q <= 1n ? 0n : ((q - 1n) * s.vt) / (s.vq + q - 1n);
}

function quoteBuyExactIn(spendable: bigint, s: CurveState, protocolBps: bigint, creatorBps: bigint) {
  const split = exactInSplit(spendable, protocolBps, creatorBps);
  const t = buyTokensOutForQuote(split.q, s);
  if (t > s.rt) {
    const tc = s.rt;
    if (tc === 0n) return { q: 0n, t: 0n, fee: 0n, creatorFee: 0n, paid: 0n };
    const q = (tc * s.vq) / (s.vt - tc) + 1n;
    const fee = feeOf(q, protocolBps);
    const creatorFee = feeOf(q, creatorBps);
    return { q, t: tc, fee, creatorFee, paid: q + fee + creatorFee };
  }
  return { q: split.q, t, fee: split.fee, creatorFee: split.creatorFee, paid: split.q + split.fee + split.creatorFee };
}

function quoteSell(t: bigint, s: CurveState, protocolBps: bigint, creatorBps: bigint) {
  const q = (t * s.vq) / (s.vt + t);
  const fee = feeOf(q, protocolBps);
  const creatorFee = feeOf(q, creatorBps);
  return { q, fee, creatorFee, proceeds: q - fee - creatorFee };
}

// ------------------------------------------------------------------ state

interface MintState {
  mint: string;
  createSlot: number;
  createTime: number; // block_time seconds
  createVq: bigint;
  createVt: bigint;
  // Latest recorded post-trade reserves (from events; offset-free — the
  // bot holds no offset model and uses marks for held mints instead).
  vq: bigint;
  vt: bigint;
  rq: bigint;
  rt: bigint;
  lastTradeSlot: number;
  lastFeeBps: bigint; // protocol bps of the last trade (0 when unknown)
  lastCreatorBps: bigint;
  complete: boolean;
  entered: boolean; // a buy was ever decided for this mint
  exited: boolean; // position fully closed (or force-closed)
  entryTime: number; // block_time of the first buy fill, 0 when none yet
  peakValue: bigint; // best net sell value reached while holding (trailing stop)
  buyVol: bigint; // lamports of buy volume since create (entry filter)
  spent: bigint; // lamports of buy fills so far (paid, incl. curve fees)
  pendingBuy: bigint; // lamports of buys decided but not yet filled
  pendingSell: boolean; // a sell is decided and awaiting its fill
}

interface HeldPosition {
  mint: string;
  tokens: bigint;
  cost: bigint; // lamports spent on the tokens still held (fees included)
}

let hello: any = null;
let txFee = 105_000n;
let fallbackProtocolBps = 95n;
let fallbackCreatorBps = 30n;
let maxOpenPositions = MAX_POSITIONS;
let maxOrderBps = 100n;

const mints = new Map<string, MintState>();
const watching: MintState[] = []; // creates younger than ENTRY_WINDOW_S, pruned per batch
let positions = new Map<string, HeldPosition>();
let orderCounter = 0;
const decidedBuyQuote = new Map<string, bigint>(); // client_id -> decided quote (for pending accounting)
let nowSec = 0; // latest block_time seen

function priceGe(vq: bigint, vt: bigint, baseVq: bigint, baseVt: bigint, num: bigint, den: bigint): boolean {
  // vq/vt >= num/den * baseVq/baseVt  <=>  vq * baseVt * num >= baseVq * vt * den
  return vq * baseVt * num >= baseVq * vt * den;
}

function netSellValue(m: MintState, tokens: bigint): bigint {
  // Net proceeds of selling `tokens` now, at the reserves the bot meets
  // (marks are offset-adjusted and preferred; here the caller passes the
  // reserves to use). Fees from the mint's last trade, else fallbacks.
  const s: CurveState = { vq: m.vq, vt: m.vt, rq: m.rq, rt: m.rt };
  const protocolBps = m.lastFeeBps > 0n ? m.lastFeeBps : fallbackProtocolBps;
  const creatorBps = m.lastFeeBps > 0n ? m.lastCreatorBps : fallbackCreatorBps;
  const sq = quoteSell(tokens, s, protocolBps, creatorBps);
  const proceeds = sq.proceeds > 0n ? sq.proceeds : 0n;
  return proceeds > txFee ? proceeds - txFee : 0n;
}

function handleBatch(batch: any): any[] {
  const orders: any[] = [];
  const slot: number = batch.slot;

  // --- 1. Absorb this slot's events, in order. -------------------------
  for (const e of batch.events ?? []) {
    const mint: string = e.mint;
    const bt: number = typeof e.block_time === "number" ? e.block_time : typeof e.timestamp === "number" ? Number(e.timestamp) : nowSec;
    if (bt > nowSec) nowSec = bt;
    if (e.event === "CreateEvent") {
      if (mints.has(mint)) continue;
      const st: MintState = {
        mint,
        createSlot: slot,
        createTime: bt,
        createVq: BigInt(e.virtual_quote_reserves),
        createVt: BigInt(e.virtual_token_reserves),
        vq: BigInt(e.virtual_quote_reserves),
        vt: BigInt(e.virtual_token_reserves),
        rq: 0n,
        rt: BigInt(e.real_token_reserves),
        lastTradeSlot: -1,
        lastFeeBps: 0n,
        lastCreatorBps: 0n,
        complete: false,
        entered: false,
        exited: false,
        entryTime: 0,
        peakValue: 0n,
        buyVol: 0n,
        spent: 0n,
        pendingBuy: 0n,
        pendingSell: false,
      };
      mints.set(mint, st);
      watching.push(st);
    } else if (e.event === "TradeEvent") {
      const st = mints.get(mint);
      if (!st || st.complete) continue;
      st.vq = BigInt(e.virtual_quote_reserves);
      st.vt = BigInt(e.virtual_token_reserves);
      st.rq = BigInt(e.real_quote_reserves);
      st.rt = BigInt(e.real_token_reserves);
      st.lastTradeSlot = slot;
      st.lastFeeBps = BigInt(e.fee_basis_points ?? 0);
      st.lastCreatorBps = BigInt(e.creator_fee_basis_points ?? 0);
      if (e.is_buy) st.buyVol += BigInt(e.sol_amount ?? 0);
    } else if (e.event === "CompleteEvent") {
      const st = mints.get(mint);
      if (st) st.complete = true;
    }
  }

  // --- 2. Absorb fills: update spent / entry time / pending flags. -----
  // Every resolution (filled, failed, or rejected) clears its pending state:
  // a rejected sell must be retried next batch, or the position sticks open
  // forever and blocks a slot for the rest of the run.
  for (const f of batch.fills ?? []) {
    const st = mints.get(f.mint);
    if (!st) continue;
    if (f.side === "buy") {
      const decided = decidedBuyQuote.get(f.client_id);
      if (decided !== undefined) {
        st.pendingBuy -= decided;
        if (st.pendingBuy < 0n) st.pendingBuy = 0n;
        decidedBuyQuote.delete(f.client_id);
      }
      if (f.status === "filled") {
        st.spent += BigInt(f.quote_lamports);
        if (st.entryTime === 0) st.entryTime = nowSec;
      }
    } else if (f.side === "sell") {
      st.pendingSell = false;
    }
    if (f.client_id?.startsWith("_")) {
      // Harness close (complete / flatten / writeoff): the position is gone.
      st.exited = true;
      st.pendingSell = false;
      st.pendingBuy = 0n;
    }
  }

  // --- 3. Reconcile positions with the authoritative account. ----------
  const nextPositions = new Map<string, HeldPosition>();
  for (const p of batch.account?.positions ?? []) {
    nextPositions.set(p.mint, { mint: p.mint, tokens: BigInt(p.token_amount), cost: BigInt(p.cost_lamports) });
    const st = mints.get(p.mint);
    if (st && st.entryTime === 0) st.entryTime = nowSec;
  }
  // Positions that vanished without a close fill (e.g. a complete close
  // delivered in an earlier batch) are exited.
  for (const [mint] of positions) {
    if (!nextPositions.has(mint)) {
      const st = mints.get(mint);
      if (st) {
        st.exited = true;
        st.pendingSell = false;
        st.pendingBuy = 0n;
      }
    }
  }
  positions = nextPositions;

  // --- 4. Apply marks (offset-adjusted reserves) to held mints. --------
  for (const mk of batch.marks ?? []) {
    const st = mints.get(mk.mint);
    if (!st) continue;
    st.vq = BigInt(mk.virtual_quote_reserves);
    st.vt = BigInt(mk.virtual_token_reserves);
    st.rq = BigInt(mk.real_quote_reserves);
    st.rt = BigInt(mk.real_token_reserves);
  }

  // --- 5. Exits first: TP / SL / timeout, whole position, no duplicates.
  for (const [mint, pos] of positions) {
    const st = mints.get(mint);
    if (!st || st.pendingSell || st.complete) continue;
    if (pos.tokens <= 0n || pos.cost <= 0n) continue;
    const value = netSellValue(st, pos.tokens);
    if (value > st.peakValue) st.peakValue = value;
    const takeProfit = value * TP_DEN >= pos.cost * TP_NUM;
    const stopLoss = value * SL_DEN <= pos.cost * SL_NUM;
    const trailing = st.peakValue > pos.cost && value * TRAIL_DEN <= st.peakValue * TRAIL_NUM;
    const timedOut = st.entryTime > 0 && nowSec - st.entryTime > HOLD_TIMEOUT_S;
    if (takeProfit || stopLoss || trailing || timedOut) {
      orderCounter += 1;
      orders.push({
        side: "sell",
        client_id: `s${orderCounter}`,
        mint,
        token_amount: pos.tokens.toString(),
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      st.pendingSell = true;
    }
  }

  // --- 6. Entries and scale-ins. ---------------------------------------
  if (positions.size < maxOpenPositions) {
    // Prune the watch list to coins still inside the entry window.
    for (let i = watching.length - 1; i >= 0; i--) {
      const st = watching[i]!;
      if (st.complete || st.exited || nowSec - st.createTime > ENTRY_WINDOW_S) watching.splice(i, 1);
    }
    for (const st of watching) {
      if (positions.size + orders.filter((o) => o.side === "buy").length >= maxOpenPositions && !positions.has(st.mint)) continue;
      if (st.complete || st.exited || st.pendingSell) continue;
      const age = nowSec - st.createTime;
      const isNew = !st.entered;
      if (isNew) {
        // Entry trigger: in the create batch itself, or once the price is
        // at least 1.30x the create price — and only once real buyers have
        // shown up (see ENTRY_MIN_BUY_VOL).
        if (st.buyVol < ENTRY_MIN_BUY_VOL) continue;
        const createdNow = ENTRY_ON_CREATE && st.createTime === nowSec;
        if (!createdNow && !priceGe(st.vq, st.vt, st.createVq, st.createVt, ENTRY_MULT_NUM, ENTRY_MULT_DEN)) continue;
      } else {
        // Scale-in only while young and below 1.50x create price.
        if (age > TOPUP_WINDOW_S) continue;
        if (!positions.has(st.mint) && st.spent === 0n) continue; // no open position to top up
        if (priceGe(st.vq, st.vt, st.createVq, st.createVt, TOPUP_MAX_MULT_NUM, TOPUP_MAX_MULT_DEN)) continue;
      }
      const committed = st.spent + st.pendingBuy;
      if (committed >= TARGET_LAMPORTS) continue;
      // Cap: at most 1% of the decision-time real SOL reserve per reply.
      const cap = (st.rq * maxOrderBps) / BPS;
      let quote = TARGET_LAMPORTS - committed;
      if (quote > cap) quote = cap;
      if (quote < MIN_BUY_LAMPORTS) continue;
      // Cash guard: never spend what the account does not hold.
      const cash = BigInt(batch.account?.cash_lamports ?? "0");
      if (cash < quote + txFee) continue;
      orderCounter += 1;
      const buyId = `b${orderCounter}`;
      orders.push({
        side: "buy",
        client_id: buyId,
        mint: st.mint,
        quote_lamports: quote.toString(),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      decidedBuyQuote.set(buyId, quote);
      st.entered = true;
      st.pendingBuy += quote;
      if (positions.size + orders.filter((o) => o.side === "buy").length >= maxOpenPositions && !positions.has(st.mint)) {
        // Reached the position cap with this reply's new opens; further
        // new entries wait for the next batch (the loop's guard above).
      }
    }
  }

  return orders;
}

async function main(): Promise<void> {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.type === "hello") {
      hello = msg;
      txFee = BigInt(msg.fees?.base_fee_lamports ?? "5000") + BigInt(msg.fees?.priority_fee_lamports ?? "100000");
      fallbackProtocolBps = BigInt(msg.fees?.protocol_bps_fallback ?? 95);
      fallbackCreatorBps = BigInt(msg.fees?.creator_bps_fallback ?? 30);
      maxOpenPositions = msg.caps?.max_open_positions ?? MAX_POSITIONS;
      maxOrderBps = BigInt(msg.caps?.max_order_bps_of_real_reserve ?? 100);
      continue;
    }
    if (msg.type === "batch") {
      const orders = handleBatch(msg);
      process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
      continue;
    }
    if (msg.type === "done") {
      break;
    }
  }
  process.exit(0);
}

main().catch(() => process.exit(1));
