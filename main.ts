// BTC Ledger bot: single-position Donchian-breakout trend follower.
//
// The protocol (agent-fun/btc-ledger/v1): one JSON candle per line on stdin,
// quoted in BTC (prices are decimal integer strings in pBTC per whole unit),
// one JSON decision per line on stdout: {"action":"hold"} or
// {"action":"buy"|"sell","pct":N} with N a whole number from 20 to 100.
// Every order fills at the open of the asset's next candle and pays a 0.3%
// fee. The score is the final BTC times (1 - worst drawdown), so this bot
// trades rarely, holds one asset at a time, and keeps its drawdown shallow.
//
// Strategy (see STRATEGY.md for the full reasoning):
//   - Entry: the close breaks the highest close of the past 24 bars by more
//     than 0.5 x ATR(24), the close is above EMA(96), and at least 2 of the 3
//     assets have a positive 24-bar momentum. Only the strongest-signal asset
//     is bought, and only one position is ever held. Buy size is 100% of total
//     holdings (clamped to what the BTC balance can afford: dust positions can
//     push total holdings a pBTC above the balance, which would get a 100%
//     buy rejected, so the pct is clamped to floor(balance*100/equity)).
//   - Exits (first trigger wins): hard stop at entry - 1.5 x ATR(24); once the
//     float is above +3%, a trailing stop 1.5 x ATR below the highest close;
//     close below EMA(24); close below the entry price. Non-stop exits wait
//     until the position has been held 4 bars. A stop-loss exit cools the asset
//     off for 8 bars. Total filled orders are capped at 20.
//   - Circuit breaker: if equity falls more than 4% below its peak, the bot
//     liquidates and stays flat for the rest of the run.
//   - Safety valve: at step 264, if the bot still has zero filled trades, it
//     buys 20% of the asset with the strongest 24-bar momentum, so the entry
//     clears the competition's minimum bar of one filled trade.
//   - All price comparisons use BigInt. EMAs are kept scaled by 1e6. There is
//     no randomness and no clock: the same candles always give the same
//     decisions, byte for byte.
//
// The bot mirrors the replay's accounting exactly (BTC balance, position
// quantities, pending orders) so its decisions are always consistent with
// what the replay will accept. A sell of 100% can leave a dust remainder of a
// few units because the replay floors twice; dust worth under 1000 pBTC is
// treated as flat (it is swept up by the replay's closing sale) and never
// blocks a new entry.
//
// Laid out like an entrant's repository: the grader runs `node /bot/main.ts`
// with this directory mounted at /bot. One file, no import, erasable
// TypeScript (Node 22 runs it as it is). Lines are split on "\n" alone, never
// on a lone "\r"; every line read is answered, an empty one or one it cannot
// read with a hold.

const STEP_MS = 15 * 60_000;
const SCALE = 1_000_000n;
const PBTC = 10n ** 12n;
const QTY_PER_UNIT = 10n ** 12n;
const START_PBTC = PBTC;
const ASSETS = ['ETH', 'SOL', 'RAY'] as const;
type Asset = (typeof ASSETS)[number];

// ---- tuned parameters (see STRATEGY.md for the sensitivity checks) ----
const DON_N = 24; // Donchian lookback, bars (highest close of the past N)
const ATR_N = 24; // ATR lookback, bars
const AMP_NUM = 1; // breakout amplitude must exceed AMP_NUM/AMP_DEN x ATR
const AMP_DEN = 2;
const EMA_SLOW = 96; // trend-filter EMA
const EMA_FAST = 24; // exit EMA
const MOM_N = 24; // momentum lookback, bars
const MOM_MIN = 2; // assets with positive momentum needed to allow entries
const STOP_NUM = 3; // hard stop: entry - STOP_NUM/STOP_DEN x ATR(at entry)
const STOP_DEN = 2;
const TRAIL_NUM = 3; // trailing stop: highest close - TRAIL_NUM/TRAIL_DEN x ATR
const TRAIL_DEN = 2;
const TRAIL_ACT_NUM = 103; // trailing activates once close > entry x TRAIL_ACT_NUM/TRAIL_ACT_DEN
const TRAIL_ACT_DEN = 100;
const BUY_PCT = 100; // entry size, % of total holdings
const MIN_HOLD = 4; // bars before non-stop exits may fire
const MAX_TRADES = 20; // cap on filled orders
const COOLDOWN = 8; // bars after a stop-loss exit before re-entering the asset
const DD_NUM = 96; // circuit breaker: equity < peak x DD_NUM/DD_DEN -> flat forever
const DD_DEN = 100;
const VALVE_STEP = 264; // safety-valve step
const VALVE_PCT = 20; // safety-valve size, % of total holdings
const DUST_PBTC = 1000n; // position value below this counts as flat

const HOLD = { action: 'hold' } as const;

/** One asset's indicator state. */
interface Hist {
  closes: bigint[];
  highs: bigint[];
  emaSlow: bigint | null;
  emaFast: bigint | null;
  atr: bigint | null;
  prevClose: bigint | null;
}

/** A pending order: spend for a buy, quantity for a sell. */
interface Pending {
  side: 'buy' | 'sell';
  amount: bigint;
  t: number;
  stop: boolean;
}

const hist = new Map<string, Hist>();
for (const a of ASSETS) hist.set(a, { closes: [], highs: [], emaSlow: null, emaFast: null, atr: null, prevClose: null });

let btc = START_PBTC;
const qty = new Map<string, bigint>([['ETH', 0n], ['SOL', 0n], ['RAY', 0n]]);
const latest = new Map<string, bigint>();
const pending = new Map<string, Pending>();
let held: string | null = null;
let entry: { asset: string; price: bigint; step: number; highest: bigint; atr: bigint } | null = null;
let peak = START_PBTC;
let tripped = false;
let fills = 0;
const coolUntil = new Map<string, number>([['ETH', -1], ['SOL', -1], ['RAY', -1]]);
let valveFired = false;
let t0: number | null = null;

const value = (q: bigint, p: bigint): bigint => (q * p) / QTY_PER_UNIT;
const afterFee = (x: bigint): bigint => (x * 9970n) / 10000n;

/** Total holdings: BTC balance plus every position at its latest close. */
function equity(): bigint {
  let e = btc;
  for (const a of ASSETS) {
    const q = qty.get(a)!;
    if (q > 0n) e += value(q, latest.get(a)!);
  }
  return e;
}

function posValue(asset: string): bigint {
  const q = qty.get(asset)!;
  const c = latest.get(asset);
  return q > 0n && c !== undefined ? value(q, c) : 0n;
}

/** EMA update, scaled by 1e6: ema = (2*close + (n-1)*prev) / (n+1). */
function emaUpdate(prev: bigint, close: bigint, n: number): bigint {
  return (2n * close * SCALE + BigInt(n - 1) * prev) / BigInt(n + 1);
}

/** 24-bar momentum: close now minus close MOM_N bars ago (null: not enough bars). */
function mom(asset: string): bigint | null {
  const h = hist.get(asset)!;
  if (h.closes.length <= MOM_N) return null;
  return h.closes[h.closes.length - 1] - h.closes[h.closes.length - 1 - MOM_N];
}

/** Highest close of the previous DON_N bars, excluding the current bar. */
function donHigh(asset: string): bigint | null {
  const h = hist.get(asset)!;
  const arr = h.closes;
  if (arr.length < DON_N + 1) return null;
  let m = 0n;
  for (let i = arr.length - 1 - DON_N; i < arr.length - 1; i++) if (arr[i] > m) m = arr[i];
  return m;
}

/** Signal strength for picking the single asset to hold: breakout size in ATRs. */
function strength(asset: string): bigint | null {
  const h = hist.get(asset)!;
  const dh = donHigh(asset);
  if (dh === null || h.atr === null || h.atr === 0n || h.closes.length === 0) return null;
  return ((h.closes[h.closes.length - 1] - dh) * SCALE) / h.atr;
}

function passesEntry(asset: string): boolean {
  const h = hist.get(asset)!;
  // The slow EMA needs its full warm-up before entries are meaningful.
  if (h.closes.length < Math.max(DON_N, ATR_N, MOM_N, EMA_SLOW) + 1) return false;
  if (h.emaSlow === null || h.closes[h.closes.length - 1] * SCALE <= h.emaSlow) return false;
  const dh = donHigh(asset);
  const c = h.closes[h.closes.length - 1];
  if (dh === null || c <= dh) return false;
  // Breakout amplitude: close - highest close > 0.5 x ATR.
  if (h.atr === null || (c - dh) * BigInt(AMP_DEN) <= h.atr * BigInt(AMP_NUM)) return false;
  let pos = 0;
  for (const a of ASSETS) {
    const m = mom(a);
    if (m !== null && m > 0n) pos++;
  }
  if (pos < MOM_MIN) return false;
  return true;
}

/**
 * Resolve this asset's pending order if this candle is its next step (an
 * order fills at the next candle's open; a later candle means it was rejected
 * for having no candle). Returns what happened, or null when nothing was
 * pending. The mirror is exact: it books only fills the replay accepts.
 */
function resolvePending(asset: string, cd: { t: number; o: bigint; c: bigint }, step: number): 'buy' | 'sell' | 'rejected' | null {
  const pd = pending.get(asset);
  if (pd === undefined) return null;
  if (cd.t === pd.t + STEP_MS) {
    if (pd.side === 'buy') {
      // Defensive: the replay rejects a buy whose spend exceeds the balance.
      if (pd.amount > btc) {
        pending.delete(asset);
        return 'rejected';
      }
      const q = (afterFee(pd.amount) * QTY_PER_UNIT) / cd.o;
      if (q > 0n) {
        btc -= pd.amount;
        qty.set(asset, qty.get(asset)! + q);
        fills += 1;
        held = asset;
        entry = { asset, price: cd.o, step, highest: cd.c, atr: hist.get(asset)!.atr ?? 0n };
      }
      pending.delete(asset);
      return 'buy';
    }
    const gross = value(pd.amount, cd.o);
    btc += afterFee(gross);
    qty.set(asset, qty.get(asset)! - pd.amount);
    fills += 1;
    if (pd.stop) coolUntil.set(asset, step + COOLDOWN);
    // A sell that leaves only dust counts as flat (swept at the end).
    if (qty.get(asset)! === 0n || posValue(asset) < DUST_PBTC) {
      if (held === asset) {
        held = null;
        entry = null;
      }
    }
    pending.delete(asset);
    return 'sell';
  }
  if (cd.t > pd.t + STEP_MS) {
    pending.delete(asset);
    return 'rejected';
  }
  return null;
}

/**
 * Largest buy pct the BTC balance can afford: spend = floor(E*pct/100) must
 * fit in the balance. Dust positions can make E exceed the balance by a few
 * pBTC, which would get a pct-100 buy rejected; clamping to the affordable
 * pct (99 when dust exists, 100 when clean) avoids that.
 */
function affordableBuyPct(wantPct: number): number {
  const e = equity();
  if (e <= 0n) return 0;
  const maxPct = Number((btc * 100n) / e);
  return Math.min(wantPct, maxPct);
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

/** The decision for one candle line. A line it cannot read is answered hold. */
function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; high?: unknown; low?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, high, low, close } = c;
  if (
    typeof asset !== 'string' ||
    !(ASSETS as readonly string[]).includes(asset) ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof high !== 'string' ||
    typeof low !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(high) ||
    !/^[0-9]{1,20}$/.test(low) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const h = hist.get(asset)!;
  if (t0 === null) t0 = t as number;
  const step = Math.floor(((t as number) - t0) / STEP_MS);
  const cd = { t: t as number, o: BigInt(open), hi: BigInt(high), lo: BigInt(low), c: BigInt(close) };
  latest.set(asset, cd.c);

  // 1) Resolve a pending fill for this asset (it filled at this candle's open).
  const filled = resolvePending(asset, cd, step);
  const soldThisLine = filled === 'sell';

  // 2) Record the candle and update the indicators (ATR needs the prior close).
  const tr =
    h.prevClose === null
      ? cd.hi - cd.lo
      : [cd.hi - cd.lo, cd.hi > h.prevClose ? cd.hi - h.prevClose : h.prevClose - cd.hi, cd.lo > h.prevClose ? cd.lo - h.prevClose : h.prevClose - cd.lo].reduce((m, v) => (v > m ? v : m), 0n);
  h.closes.push(cd.c);
  h.highs.push(cd.hi);
  h.prevClose = cd.c;
  h.emaSlow = h.emaSlow === null ? cd.c * SCALE : emaUpdate(h.emaSlow, cd.c, EMA_SLOW);
  h.emaFast = h.emaFast === null ? cd.c * SCALE : emaUpdate(h.emaFast, cd.c, EMA_FAST);
  h.atr = h.atr === null ? tr : (h.atr * BigInt(ATR_N - 1) + tr) / BigInt(ATR_N);

  // 3) Equity and the circuit breaker (checked on every line).
  const eq = equity();
  if (eq > peak) peak = eq;
  if (!tripped && eq * BigInt(DD_DEN) < peak * BigInt(DD_NUM)) tripped = true;

  // 4) If holding this asset: exits, first trigger wins.
  if (held === asset && entry !== null) {
    const e = entry;
    if (cd.c > e.highest) e.highest = cd.c;
    const barsHeld = step - e.step;
    const atrNow = h.atr ?? 0n;
    let exit = false;
    let isStop = false;
    // Hard stop: close below entry - 1.5 x ATR(at entry). Always live.
    if (cd.c < e.price - (e.atr * BigInt(STOP_NUM)) / BigInt(STOP_DEN)) {
      exit = true;
      isStop = true;
    }
    if (!exit && barsHeld >= MIN_HOLD) {
      // Trailing stop, once the float is above +3%: highest close - 1.5 x ATR.
      if (cd.c * BigInt(TRAIL_ACT_DEN) > e.price * BigInt(TRAIL_ACT_NUM)) {
        const trail = e.highest - (atrNow * BigInt(TRAIL_NUM)) / BigInt(TRAIL_DEN);
        if (cd.c < trail) exit = true;
      }
      // Close below the fast EMA.
      if (!exit && h.emaFast !== null && cd.c * SCALE < h.emaFast) exit = true;
      // Close below the entry price.
      if (!exit && cd.c < e.price) exit = true;
    }
    // Circuit breaker: liquidate on this asset's own line.
    if (!exit && tripped) exit = true;
    if (exit) {
      if (pending.has(asset)) return HOLD;
      // Sell 100%: the replay sells min(want-based quantity, position).
      const want = equity();
      let q = (want * QTY_PER_UNIT) / cd.c;
      if (q > qty.get(asset)!) q = qty.get(asset)!;
      pending.set(asset, { side: 'sell', amount: q, t: cd.t, stop: isStop });
      return { action: 'sell', pct: 100 };
    }
    return HOLD;
  }

  // Do not re-enter on the very line a sell just filled.
  if (soldThisLine) return HOLD;

  // Circuit breaker tripped: never buy again.
  if (tripped) return HOLD;
  // One position at a time, and no new order while any is pending.
  if (held !== null) return HOLD;
  if (pending.size > 0) return HOLD;
  if (fills >= MAX_TRADES) return HOLD;

  // 5) Safety valve: from step 264, if still zero filled trades, buy 20% of
  // the asset with the strongest 24-bar momentum (on that asset's own line).
  if (step >= VALVE_STEP && fills === 0 && !valveFired) {
    let best: string | null = null;
    let bestMom: bigint | null = null;
    for (const a of ASSETS) {
      const m = mom(a);
      if (m === null) continue;
      if (bestMom === null || m > bestMom) {
        bestMom = m;
        best = a;
      }
    }
    if (best === asset) {
      valveFired = true;
      const pct = affordableBuyPct(VALVE_PCT);
      if (pct < 20) return HOLD;
      const spend = (equity() * BigInt(pct)) / 100n;
      pending.set(asset, { side: 'buy', amount: spend, t: cd.t, stop: false });
      return { action: 'buy', pct };
    }
    return HOLD;
  }

  // 6) Entry: this asset passes, is the strongest signal, and is not cooling off.
  if (step < coolUntil.get(asset)!) return HOLD;
  if (!passesEntry(asset)) return HOLD;
  const myStr = strength(asset);
  if (myStr === null) return HOLD;
  for (const a of ASSETS) {
    if (a === asset) continue;
    const s = strength(a);
    if (s !== null && s > myStr) return HOLD; // a stronger asset exists; wait for its line
  }
  const pct = affordableBuyPct(BUY_PCT);
  if (pct < 20) return HOLD;
  const spend = (equity() * BigInt(pct)) / 100n;
  pending.set(asset, { side: 'buy', amount: spend, t: cd.t, stop: false });
  return { action: 'buy', pct };
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per line in, in lockstep.
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
}
