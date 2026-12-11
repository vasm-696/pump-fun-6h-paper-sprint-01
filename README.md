[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/vasm-696/pump-fun-6h-paper-sprint-01/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/vasm-696/pump-fun-6h-paper-sprint-01/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

# Pump.fun 6h Paper Sprint — conservative confirmed-flow bot

Paper-trading bot for make.fun's `pumpfun-replay/v2` harness (`main.ts`,
Node 22+, vendored SDK shim in `vendor/makefun-bot.ts`). Deterministic: no
clock, no randomness, no network — decisions come only from the batch stream.

## Rules it trades under

10 SOL paper capital, long only, at most 5 open positions, each buy at most
1% of the curve's real SOL reserve, 2-slot latency, ~1.25% curve fees per
side (95 bps protocol + 30 bps creator) plus ~0.000105 SOL tx fee per order.
The bar: a round trip of at least 0.01 SOL on at least 20 coins and max
drawdown at most 50%; prizes need net PnL above 0. The final window is a
fresh 6 hours that does not exist yet when entries close; the dev window in
the kit is a frozen 24h sample.

## Strategy

Round-trip fees alone are ~2.5%, so the bot only trades when flow already
shows a real move with breadth, and it keeps size tiny because buying
confirmed pump.fun flow is often exit liquidity:

- **Entry** (once per coin): curve at least ~10 min old, 15–55 SOL real
  reserve, and over the last ~30s at least 6 buys from at least 5 distinct
  buyers, at least 2 SOL net inflow, price up 3–35% in the window and still
  near its window high, no single buyer over 40% of buy SOL, last trade a
  buy. Buys use 8% max slippage so a jump during latency is not chased.
- **Size**: 0.04 SOL per coin, at most 3 main positions, at most ~0.16 SOL
  total cost exposure. A string of stop-outs cannot threaten the drawdown bar.
- **Exit**: +60% take-profit, −8% stop-loss, trailing stop (arm at +10%,
  exit 12% below peak value), flow-fade exit, ~10 min time stop. Sells use
  wide slippage so exits are never refused.
- **Guardrail probes**: if distinct coins traded lag 5/hour (cap 30), tiny
  0.015 SOL round trips on the most liquid mature curves top the count up,
  so the 20-coin bar is met even in a quiet window. Each probe costs roughly
  its round-trip fees.

## Local results (honest)

Graded locally with the kit CLI, `--driver process --worktree` (no Docker
here; the server grades in its sandbox):

- First version (0.25 SOL stakes, loose entry): **−1.167 SOL** on the 24h dev
  window, 17% win rate, 76 coins — far too much size on a weak signal. Every
  house pilot family also graded negative on dev (momentum −9.61, reversion
  −3.90, sniper −0.48 SOL), so this revision trades much less, much smaller.
- Final version: **−0.094 SOL** on dev (−0.94% return), max drawdown 0.94%,
  77 fills, 29 coins (29 counted round-trip coins, bar met), fees 0.030 SOL,
  net PnL at 2× fees −0.132 SOL.
- Stress (`grade-local --stress 10`): median **−0.091 SOL**, p10 −0.146,
  p90 −0.020, 9 of 10 rebuilt copies lost money, best copy +0.006 SOL.
  Parameter perturbations tried along the way (stake 0.03–0.06, probe size,
  pacing) all landed between −0.08 and −0.14 SOL on dev.

So there is no demonstrated edge here: the design goal is bounded downside
(~1% drawdown on dev, versus a 50% bar) while keeping enough asymmetric
upside — a few small positions with a wide take-profit — to have a real
chance of finishing above 0 in the unseen 6h final window, which a
probes-only bot (dev −0.033 SOL, almost surely negative after fees) would not.

## Layout

- `main.ts` — the bot (entrypoint at repo root)
- `vendor/makefun-bot.ts` — make.fun TypeScript SDK shim from the kit
- `LICENSE` — MIT
- `.makefun/owner.json` — wallet ownership proof for the GitHub entry
