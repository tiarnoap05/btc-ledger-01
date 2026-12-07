# STRATEGY.md — BTC Ledger bot

## Goal

Score = final BTC x (1 - worst drawdown). The bot is built to **lose little
first and gain second**: a small position in a confirmed trend, a hard exit when
the trend breaks, and a take-profit to bank gains. The two previous BTC bots
from this team looked good in dev (+1.05% and +4.14%) and went negative live
(-1.68% and -1.29%), so this one is deliberately conservative and robust
across regimes instead of tuned to one window.

## What it trades

ETH, SOL and RAY quoted in BTC, on 15-minute candles. One decision per candle
line, answered before the next line is sent. Prices are compared as exact
integers (BigInt); no floats ever touch money.

## The ledger it keeps

The bot tracks its own books exactly as the harness does: BTC balance in
pBTC, each position's quantity, and orders waiting to fill. A buy of 20%
spends floor(E x 20 / 100) of total holdings E (BTC balance + positions at
latest close); it fills at the asset's next candle open with a 0.3% fee.
A sell of 100% sells the whole position and fills the same way. An order
whose asset has no candle at the next step is rejected and nothing changes.
A buy is never sent when its spend exceeds the BTC balance less the spend of
buys still waiting to fill.

## Entry (buy 20% of total holdings)

All of these must hold, for one asset at a time, at most two positions open:

- At least 72 closes seen (18h of history).
- Close above the 72-close simple moving average (SMA-72).
- The SMA itself is rising more than 20 bp over the last 16 steps (4h).
  This is the main regime filter: it keeps the bot out of dead-cat bounces
  in a downtrend. In backtests it lifted the worst regime (a sustained
  downtrend) from 0.964 to 0.993 while keeping the uptrend score at 1.013.
- 4h return above +100 bp and 1h return positive.
- No cooldown: 8 steps must pass after a sell of the same asset.

## Exit (sell 100%)

Whichever comes first:

- Trend break: close below SMA-72.
- Trailing stop: close 250 bp under the highest close since entry.
- Take-profit: gain of +1000 bp since the fill open.
- Time stop: 96 steps (24h) in the position.

## Minimum-bar fallback

An entry needs at least one filled trade to be prize-eligible, so if no trade
has filled by step 240 the buy bar relaxes to any positive 4h momentum
(no SMA/slope gate), and from step 270 it buys unless the last hour is a
cliff. The trailing stop caps what either fallback can lose (about 0.5% of
total holdings per position).

## Backtests (practice window, 1–4 Dec 2026, 288 steps)

Exact-integer simulator replicating the harness, plus the kit's own
grade-local:

- Practice window (uptrend, +7–10% vs BTC): score **1.0134 BTC**, final
  **1.0297 BTC**, worst drawdown **0.87%**, 6 trades, fees 0.0096 BTC.
- Same data reversed (sustained downtrend): score **0.9931**, drawdown 0.39%.
- 15-minute returns shuffled (choppy, no trend): score **0.9941**.
- House momentum baseline on the same window: score 0.621 BTC, 440 trades,
  0.232 BTC in fees, 21.2% drawdown — overtrading is what kills entries.

## Determinism

No randomness, no clock, no network, no imports. Two runs on the same
candles give the same decisions on every line.
