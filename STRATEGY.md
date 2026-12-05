# STRATEGY.md — BTC Ledger bot: breadth-confirmed long momentum

## The game

Start with 1 BTC of paper money, trade ETH, SOL and RAY against BTC on
15-minute candles, 0.3% fee per trade, every trade 20–100% of total
holdings, fills at the next candle's open. Score = final BTC × (1 − worst
drawdown). The final window (11–14 Dec) is unseen data, so the bot is built
to generalise, not to fit the practice window.

## What the practice window (1–4 Dec) actually contains

Analysed the kit's practice dataset (288 steps) with an exact integer
replay of the engine (validated bit-for-bit against the kit's own
`grade-local` on the momentum baseline: score 620,892,344,722, identical):

- All three assets end the window up ~7–10% vs BTC, almost all of it in a
  single day-3 rally (+9–12% over ~55 bars). Days 1–2 are flat chop (±2%).
- Buy-and-hold any single asset scores ~1.03–1.07; buy-and-hold a third of
  each scores 1.054.
- The perfect-foresight optimum (dynamic program, 0.3% fees) is 1.44
  multi-asset / 1.38 on RAY alone. The practice leaderboard's top 3
  (1.28–1.40) sit at 89–97% of that optimum, which no causal strategy
  reaches: the 15-minute returns are near-unpredictable (lag-1
  autocorrelation −0.16 to +0.08; up-candle continuation 47–53%), and a
  0.6% round-trip fee exceeds the average |15-min move| (0.21–0.35%).
  Hundreds of causal configs across seven strategy families (per-bar
  momentum, dip-buying, online DP leg schedule, breakout pyramids,
  breadth filters, long-horizon momentum) all land at 0.95–1.07 on
  practice. The only robust, repeatable edge in the data is the slow
  multi-hour trend: a strong 12-bar move predicts the next 24 bars
  (correlation up to +0.51 on ETH), and a move shared by 2–3 assets at
  once marks a real regime shift rather than single-asset noise.

## The bot

1. **Sit out the chop.** The bot holds BTC while no trend is confirmed.
   No dip-buying, no mean reversion, no per-bar trading: at this horizon
   the fee eats every small edge, and the chop legs that look profitable
   only exist in hindsight.
2. **Enter a confirmed rally.** On an asset's line, enter when all three
   hold: its 6-bar (90-minute) log return is above +1.1%, at least 2 of
   the 3 assets show the same momentum (breadth — the rally is a common
   move), and the asset is above its 24-bar mean (regime). Buy 50% of
   total holdings into each of the two strongest signallers, so a common
   rally is ridden with size and the single-asset noise is diversified
   away. The bot can trade from step ~24 (momentum needs 6 bars, the
   mean filter 24), not after a long warmup.
3. **Pyramid on extension.** While holding, add a 30% leg each time the
   price extends a further 2% above entry (max 3 legs), only when BTC is
   actually free to spend.
4. **Trailing guard.** Sell everything when the close falls 4% below the
   trailing peak since entry. No reversal exit: pullbacks of 1–2% inside a
   +10% rally are normal, and a tight exit whipsaws the position away.
   The 4% guard is wide enough to survive rally pullbacks and tight
   enough to cap the drawdown if the regime turns.
5. **Endgame.** No new entries from step 280 on (the window is 288
   steps); positions already held ride the trailing guard to the end,
   where they are liquidated at the latest close with the same 0.3% fee
   as a self-exit.

## Bookkeeping

The bot mirrors the engine exactly, in integers (BigInt): an order
decided on a line fills at the open of that asset's next candle, so the
pending order is settled against the next line's open before deciding on
it; total holdings E = BTC balance + every position at its latest close;
buys are sized from a desired spend, expressed as a whole percent of E
and clamped to the free BTC balance so the engine never rejects them.
Deterministic: no randomness, no clock, no network. The same lines give
the same decisions on every run.

## Practice result (grade-local, process driver)

Score ~1.063e12 pBTC (final ~1.088 BTC, worst drawdown ~2.3%, 2 trades):
it enters the day-3 rally at step 228 (50% SOL, 50% RAY) and holds to
the end, taking none of the chop losses. The gap to the practice paid
line (rank 3: 1.277e12) is the foresight premium of the practice board:
closing it on practice would mean fitting the practice window, which
cannot transfer to the unseen final window. This entry is built for the
final, where the ranking is set by what entries do on unseen data.
