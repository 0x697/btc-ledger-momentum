// BTC Ledger bot: breadth-confirmed long momentum with a wide trailing guard.
//
// Idea (see STRATEGY.md): sit out the chop, ride a real multi-asset rally.
//   - Entry: an asset's 6-bar (90-minute) log return above +1.1% AND at least 2
//     of the 3 assets showing the same momentum AND the asset above its
//     24-bar mean. Buy 50% of total holdings into each of the two strongest
//     signallers (top-2 by momentum), so a common rally is ridden with size.
//   - Pyramid: add 30% when the price extends 2% above entry (per leg, max 3
//     legs); only fires when BTC is actually free.
//   - Exit: sell everything when the close falls 4% below the trailing peak
//     since entry. No reversal exit, no dip-buying, no mean reversion: at
//     15-minute scale with a 0.3% fee each way, short-horizon timing loses
//     to the fee, and the practice window's chop is untradeable.
//   - Endgame: no new entries from step 280 on (the window is 288 steps);
//     positions already held ride the trailing guard to the end.
//   - Cold start: momentum needs 6 bars, the mean filter 24 bars; the bot
//     can trade from step ~24, a sixth of the window in.
//
// The protocol (agent-fun/btc-ledger/v1), one JSON object per line each way:
//   - In: {"asset":"ETH","t":<close ms>,"open":"...","high":"...","low":"...",
//     "close":"...","volume":"0"}; prices decimal integer strings in pBTC.
//   - Out: {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
//     (N a whole number 20..100). Anything else counts as a hold.
//   - One decision per line, in lockstep; stdin ends after the last line.
//
// Bookkeeping mirrors the engine exactly (all integer, BigInt):
//   - A buy/sell decided on a line fills at the open of that asset's next
//     candle, so when the asset's next line arrives the pending order is
//     settled against that line's open before deciding on the line.
//   - E (total holdings) = BTC balance + every position at its latest close.
//   - Buys are sized from a desired spend, expressed as pct of E, and
//     clamped to the free BTC balance so the engine never rejects them.
// Deterministic: no randomness, no clock, no network. The same lines give
// the same decisions on every run.

const STEP_MS = 15 * 60_000;
const PBTC = 10n ** 12n;
const FEE_NUM = 9970n; // after-fee factor / 10000
const UNIVERSE = ['ETH', 'SOL', 'RAY'] as const;
type Asset = (typeof UNIVERSE)[number];

const MOM_N = 6; // bars for the momentum lookback (90 minutes)
const MOM_THR = 0.011; // +1.1% log return over MOM_N bars
const BREADTH = 2; // assets that must show momentum at once
const MA_N = 24; // bars for the regime mean
const TRAIL = 0.04; // trailing guard: sell 4% below the peak since entry
const ENTRY_FRAC = 0.5; // spend fraction of E for each of the top-2 entries
const PYR_FRAC = 0.3; // spend fraction of E for a pyramid leg
const PYR_STEP = 0.02; // price extension above entry that adds a leg
const MAX_LEGS = 3;
const NO_ENTRY_FROM_STEP = 280; // window is 288 steps; stop opening late

const HOLD_LINE = '{"action":"hold"}\n';

const value = (qty: bigint, price: bigint): bigint => (qty * price) / PBTC;
const afterFee = (x: bigint): bigint => (x * FEE_NUM) / 10000n;

interface Pending {
  side: 'buy' | 'sell';
  amount: bigint; // buy: spend in pBTC; sell: quantity in 1e-12 units
  t: number;
}

interface AssetState {
  closes: number[]; // close prices as floats, for signals only
  peak: number; // highest close since entry (0 when flat)
  entry: number; // close at entry (0 when flat)
  legs: number;
}

const states = new Map<Asset, AssetState>();
for (const a of UNIVERSE) states.set(a, { closes: [], peak: 0, entry: 0, legs: 0 });

let btc = PBTC; // tracked BTC balance, pBTC
const qty = new Map<Asset, bigint>(UNIVERSE.map((a) => [a, 0n]));
const latest = new Map<Asset, bigint>(UNIVERSE.map((a) => [a, 0n]));
const pending = new Map<Asset, Pending>();
let lastT = -1;
let stepIdx = -1;

/** Total holdings E: BTC plus every position at its latest close. */
function equity(): bigint {
  let e = btc;
  for (const a of UNIVERSE) {
    const q = qty.get(a)!;
    if (q > 0n) e += value(q, latest.get(a)!);
  }
  return e;
}

/**
 * Size a buy from a desired spend fraction of E, as a whole pct of E, clamped
 * to the free BTC balance (the engine rejects a buy whose spend exceeds the
 * BTC balance less the buys still waiting to fill). Returns null when no
 * legal buy of at least 20% of E fits.
 */
function buyPct(spendFrac: number): number | null {
  const E = equity();
  let spend = BigInt(Math.floor(spendFrac * Number(E)));
  const cap = (btc * 98n) / 100n;
  if (spend > cap) spend = cap;
  if (spend <= 0n) return null;
  let pct = Math.ceil((100 * Number(spend)) / Number(E));
  pct = Math.max(20, Math.min(100, pct));
  if ((BigInt(pct) * E) / 100n > (btc * 999n) / 1000n) {
    pct = Math.floor((100 * Number((btc * 99n) / 100n)) / Number(E));
    if (pct < 20) return null;
  }
  return pct;
}

/** 6-bar log return of an asset from its closes so far (-9 when too short). */
function momentum(a: Asset): number {
  const h = states.get(a)!.closes;
  if (h.length <= MOM_N) return -9;
  return Math.log(h[h.length - 1] / h[h.length - 1 - MOM_N]);
}

/**
 * Settle the pending order of `asset` against this line: it filled at this
 * line's open when this is the very next step, and was rejected (no candle)
 * when the asset skipped the next step.
 */
function settle(asset: Asset, t: number, open: bigint): void {
  const p = pending.get(asset);
  if (p === undefined) return;
  pending.delete(asset);
  if (t !== p.t + STEP_MS) return; // rejected: no candle at the next step
  if (p.side === 'buy') {
    const q = (afterFee(p.amount) * PBTC) / open;
    if (q === 0n) return; // rejected at the fill: zero quantity
    btc -= p.amount;
    qty.set(asset, qty.get(asset)! + q);
  } else {
    const gross = value(p.amount, open);
    const proceeds = afterFee(gross);
    btc += proceeds;
    qty.set(asset, qty.get(asset)! - p.amount);
  }
}

function decide(asset: Asset, t: number, close: bigint): object {
  const st = states.get(asset)!;
  const c = Number(close);
  st.closes.push(c);
  const held = qty.get(asset)! > 0n;

  if (held) {
    if (c > st.peak) st.peak = c;
    if (c < st.peak * (1 - TRAIL)) {
      st.legs = 0;
      st.peak = 0;
      st.entry = 0;
      pending.set(asset, { side: 'sell', amount: qty.get(asset)!, t });
      return { action: 'sell', pct: 100 };
    }
    if (st.legs < MAX_LEGS && st.entry > 0 && c > st.entry * (1 + PYR_STEP * st.legs)) {
      const pct = buyPct(PYR_FRAC);
      if (pct !== null) {
        st.legs += 1;
        const E = equity();
        pending.set(asset, { side: 'buy', amount: (E * BigInt(pct)) / 100n, t });
        return { action: 'buy', pct };
      }
    }
    return { action: 'hold' };
  }

  // Flat: no new entries in the endgame.
  if (stepIdx >= NO_ENTRY_FROM_STEP) return { action: 'hold' };
  if (momentum(asset) <= MOM_THR) return { action: 'hold' };
  let nUp = 0;
  for (const a of UNIVERSE) if (momentum(a) > MOM_THR) nUp += 1;
  if (nUp < BREADTH) return { action: 'hold' };
  const h = st.closes;
  if (h.length > MA_N) {
    let sum = 0;
    for (let i = h.length - MA_N; i < h.length; i++) sum += h[i]!;
    if (c < sum / MA_N) return { action: 'hold' };
  }
  const ranked = [...UNIVERSE].sort((x, y) => momentum(y) - momentum(x));
  if (ranked[0] !== asset && ranked[1] !== asset) return { action: 'hold' };
  const pct = buyPct(ENTRY_FRAC);
  if (pct === null) return { action: 'hold' };
  st.legs = 1;
  st.entry = c;
  st.peak = c;
  const E = equity();
  pending.set(asset, { side: 'buy', amount: (E * BigInt(pct)) / 100n, t });
  return { action: 'buy', pct };
}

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

for await (const line of stdinLines()) {
  let out = HOLD_LINE;
  try {
    const cd = JSON.parse(line) as { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
    const asset = cd.asset;
    const t = cd.t;
    const open = cd.open;
    const close = cd.close;
    if (
      typeof asset === 'string' &&
      (UNIVERSE as readonly string[]).includes(asset) &&
      Number.isSafeInteger(t) &&
      typeof open === 'string' &&
      typeof close === 'string' &&
      /^[0-9]{1,20}$/.test(open) &&
      /^[0-9]{1,20}$/.test(close)
    ) {
      const a = asset as Asset;
      if (lastT === -1 || (t as number) > lastT) {
        stepIdx += 1;
        lastT = t as number;
      }
      latest.set(a, BigInt(close));
      settle(a, t as number, BigInt(open));
      out = `${JSON.stringify(decide(a, t as number, BigInt(close)))}\n`;
    }
  } catch {
    out = HOLD_LINE;
  }
  if (!process.stdout.write(out)) await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
}
