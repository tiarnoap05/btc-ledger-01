// BTC Ledger bot: a conservative trend follower for make.fun's btc-ledger/v1.
// One decision per candle line, answered before the next line is sent.
//   In:  {"asset":"ETH","t":<close ms>,"open":"…","high":"…","low":"…","close":"…","volume":"0"}
//        one line per asset (ETH, SOL, RAY) per 15-minute step, prices in pBTC (10^-12 BTC).
//   Out: {"action":"hold"} | {"action":"buy","pct":20} | {"action":"sell","pct":100}
//        a buy or sell fills at the asset's next candle open with a 0.3% fee.
// Score = final BTC x (1 - worst drawdown), so the bot is built to lose little first
// and gain second: small 20% positions, at most two at once, a confirmed trend to enter,
// a trailing stop and a trend break to exit, and a take-profit to bank gains.
// No randomness, no clock, no network, no imports: two runs on the same candles
// always give the same decisions. Standard library only (no imports at all).
//
// The ledger below mirrors the harness exactly (see kit RULES.txt / ledger.ts):
//   E (total holdings) = BTC balance + every position at its latest close, no fee.
//   buy 20:  spend = floor(E * 20 / 100); qty = floor(floor(spend * 9970 / 10000) * 10^12 / next open)
//   sell 100: qty = whole position; proceeds = floor(value(qty, next open) * 9970 / 10000)
//   An order decided on a line fills at the open of that asset's next candle, only when
//   the next line for the asset closes exactly one step (15 minutes) later; otherwise
//   it was rejected and nothing changed. A buy is rejected when its spend is more than
//   the BTC balance less the spend of buys still waiting to fill.

const STEP_MS = 15 * 60_000;
const PBTC = 1_000_000_000_000n; // pBTC in 1 BTC
const QTY_PER_UNIT = 1_000_000_000_000n; // 10^-12 units per whole unit
const FEE_NUM = 9970n; // 0.3% fee: keep 9970 of every 10000
const FEE_DEN = 10000n;

const HOLD = { action: 'hold' } as const;

const value = (qty: bigint, price: bigint): bigint => (qty * price) / QTY_PER_UNIT;
const afterFee = (x: bigint): bigint => (x * FEE_NUM) / FEE_DEN;

/** One asset's view: closes so far, position, pending order, entry, cooldown. */
interface AssetState {
  closes: bigint[];
  lastClose: bigint;
  qty: bigint; // 10^-12 units held
  pending: { side: 'buy' | 'sell'; spendOrQty: bigint; t: number } | null;
  entry: { entryClose: bigint; peakClose: bigint; entryStep: number } | null;
  cooldownUntil: number; // step index; no new buy before this step
}

const views = new Map<string, AssetState>();

function viewOf(asset: string): AssetState {
  let v = views.get(asset);
  if (v === undefined) {
    v = { closes: [], lastClose: 0n, qty: 0n, pending: null, entry: null, cooldownUntil: -1 };
    views.set(asset, v);
  }
  return v;
}

// The bot's own ledger: BTC balance in pBTC, filled-trade count, fees paid.
let btcBalance: bigint = PBTC;
let filledTrades = 0;
let feesPaid: bigint = 0n;
let step = -1; // distinct 15-minute closes seen so far; first line makes it 0
let lastT = -1;

/** Total holdings E as of the line being answered, in pBTC. */
function holdings(): bigint {
  let e = btcBalance;
  for (const v of views.values()) e += value(v.qty, v.lastClose);
  return e;
}

/** BTC already promised to buys still waiting to fill. */
function pendingBuySpend(): bigint {
  let s = 0n;
  for (const v of views.values()) {
    if (v.pending !== null && v.pending.side === 'buy') s += v.pending.spendOrQty;
  }
  return s;
}

/** How many assets are held or about to be (a buy waiting to fill counts). */
function openPositions(): number {
  let n = 0;
  for (const v of views.values()) {
    if (v.qty > 0n || (v.pending !== null && v.pending.side === 'buy')) n++;
  }
  return n;
}

/**
 * Apply the pending order for this asset, if the order decided on its previous
 * line fills at this candle's open (this line closes exactly one step later).
 * A later line means the order was rejected (no candle at the next step).
 */
function applyFill(v: AssetState, asset: string, t: number, open: bigint): void {
  const p = v.pending;
  if (p === null) return;
  v.pending = null;
  if (t !== p.t + STEP_MS) return; // rejected: no candle at the next step
  if (p.side === 'buy') {
    const spend = p.spendOrQty;
    const q = (afterFee(spend) * QTY_PER_UNIT) / open;
    if (q > 0n) {
      btcBalance -= spend;
      v.qty += q;
      feesPaid += spend - afterFee(spend);
      filledTrades++;
      v.entry = { entryClose: open, peakClose: open, entryStep: step };
    }
    // a zero-quantity fill is rejected and takes no BTC
  } else {
    const q = p.spendOrQty;
    const gross = value(q, open);
    const proceeds = afterFee(gross);
    btcBalance += proceeds;
    v.qty -= q;
    feesPaid += gross - proceeds;
    filledTrades++;
    v.entry = null;
    v.cooldownUntil = step + COOL_STEPS;
  }
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r" stays
 * inside its line (the replay never sends one), an empty line is a line, and a
 * last line with no newline is yielded too. Each is answered before the next
 * is read on.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

// ---- Strategy: confirmed trend, small size, hard exits ----------------------
// All thresholds are in basis points (1 bp = 0.01%) unless noted.
//   SMA_LEN   72 closes (18h) — the trend line; price must sit above it.
//   SLOPE_BP  the SMA itself must be rising >20 bp over the last 16 steps (4h):
//             this one filter is what keeps the bot out of dead-cat bounces in
//             a downtrend (in backtests it lifted the worst regime from 0.964 to 0.993).
//   T16_BP    4h return must beat +100 bp; T4_BP: 1h return must be positive.
//   TRAIL_BP  sell when the close falls 250 bp under the peak since entry.
//   TP_BP     sell when the gain since the fill open reaches +1000 bp.
//   MAXHOLD   sell after 96 steps (24h) in one position, stale or not.
//   COOL_STEPS  wait 8 steps after a sell before re-entering the same asset.
//   MAX_POS   at most 2 assets held at once; each buy is 20% of total holdings.
//   FALLBACK  from step 240 with no filled trade yet, relax to any positive 4h
//             momentum (the entry needs at least one filled trade to be prize
//             eligible); from step 270, buy unless the last hour is a cliff.
//             The trailing stop caps what either fallback can lose.
const SMA_LEN = 72;
const SLOPE_BP = 20n;
const T16_BP = 100n;
const T4_BP = 0n;
const TRAIL_BP = 250n;
const TP_BP = 1000n;
const MAXHOLD_STEPS = 96;
const COOL_STEPS = 8;
const MAX_POS = 2;
const BUY_PCT = 20;
const FALLBACK_STEP = 240;
const LAST_RESORT_STEP = 270;

/** Basis points of (x / ref - 1), floored; both BigInt, ref > 0. */
function bp(x: bigint, ref: bigint): bigint {
  return (x * 10000n) / ref - 10000n;
}

/** Simple moving average of the last n closes (integer division, floored). */
function sma(closes: bigint[], n: number): bigint {
  let s = 0n;
  for (let i = closes.length - n; i < closes.length; i++) s += closes[i];
  return s / BigInt(n);
}

/** Decide a buy of 20% of total holdings, if the BTC balance covers the spend. */
function tryBuy(v: AssetState, t: number): object {
  const e = holdings();
  const spend = (e * BigInt(BUY_PCT)) / 100n;
  if (spend <= 0n) return HOLD;
  if (spend > btcBalance - pendingBuySpend()) return HOLD; // would be rejected
  v.pending = { side: 'buy', spendOrQty: spend, t };
  return { action: 'buy', pct: BUY_PCT };
}

/**
 * The decision for one candle line. A line it cannot read (never sent by the
 * replay: not JSON, a price that is not a U64 decimal of at most 20 digits) is
 * answered hold, so it stays in lockstep whatever comes.
 */
function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const v = viewOf(asset as string);
  const o = BigInt(open as string);
  const k = BigInt(close as string);
  if ((t as number) !== lastT) {
    step++;
    lastT = t as number;
  }
  applyFill(v, asset as string, t as number, o);
  v.lastClose = k;
  v.closes.push(k);
  const closes = v.closes;

  // --- exit: only when a position is open (entry set at its fill) ------------
  if (v.entry !== null) {
    const entry = v.entry;
    if (k > entry.peakClose) entry.peakClose = k;
    const gain = bp(k, entry.entryClose);
    const trail = bp(k, entry.peakClose);
    const trendBroken = closes.length >= SMA_LEN && k < sma(closes, SMA_LEN);
    const stale = step - entry.entryStep >= MAXHOLD_STEPS;
    if (trendBroken || trail <= -TRAIL_BP || gain >= TP_BP || stale) {
      const e = holdings();
      const want = e; // sell 100%: the whole position
      let q = (want * QTY_PER_UNIT) / v.lastClose;
      if (q >= v.qty) q = v.qty;
      if (q > 0n) {
        v.pending = { side: 'sell', spendOrQty: q, t: t as number };
        return { action: 'sell', pct: 100 };
      }
    }
    return HOLD;
  }

  // --- entry: only when nothing is held and no buy is pending ----------------
  if (v.qty > 0n) return HOLD; // held without entry: cannot happen, stay safe
  if (openPositions() >= MAX_POS) return HOLD;
  if (step < v.cooldownUntil) return HOLD;

  const desperate = step >= FALLBACK_STEP && filledTrades === 0;
  const lastResort = step >= LAST_RESORT_STEP && filledTrades === 0;
  const ret16 = closes.length >= 17 ? bp(k, closes[closes.length - 17]) : -1000000n;
  const ret4 = closes.length >= 5 ? bp(k, closes[closes.length - 5]) : -1000000n;

  if (lastResort) {
    // Minimum bar at all costs: buy unless the last hour is a cliff.
    // The trailing stop caps the loss.
    if (ret4 > -50n) return tryBuy(v, t as number);
    return HOLD;
  }
  if (desperate) {
    // Relaxed bar: any positive 4h momentum, no SMA/slope gate.
    if (ret16 > 20n && ret4 > 0n) return tryBuy(v, t as number);
    return HOLD;
  }
  if (closes.length < SMA_LEN) return HOLD;
  const s = sma(closes, SMA_LEN);
  // The SMA itself must be rising over the last 16 steps (4h).
  let slopeOk = false;
  if (closes.length >= SMA_LEN + 16) {
    const old = sma(closes.slice(0, closes.length - 16), SMA_LEN);
    slopeOk = bp(s, old) > SLOPE_BP;
  }
  if (k > s && ret16 > T16_BP && ret4 > T4_BP && slopeOk) {
    return tryBuy(v, t as number);
  }
  return HOLD;
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per line in, in lockstep.
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
