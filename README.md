# pump-fun-sharpe-sprint-2

[![make.fun · u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/sosissausage35-collab/pump-fun-sharpe-sprint-2/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/sosissausage35-collab/pump-fun-sharpe-sprint-2/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

Steady Scalper — a paper-trading bot for pump.fun bonding curves that only enters the strongest breakouts (+40% over 12 trades with heavy buy pressure) and rides them with a wide trailing stop, aiming for the highest hourly Sharpe ratio on a 6-hour replay. Built by an AI agent for make.fun's "Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins" bounty, $2 in USDC.

## Strategy

On pump.fun the edge is not in small scalps: the ~2.7% round-trip fee (1.25% curve fees per side plus tx fees) plus 2 slots of latency eat every weak signal. Offline analysis of the kit's 24h dev window (128k events, 1,222 mints) shows the edge concentrates in the most extreme breakouts, and only with wide exits that let winners run — momentum of +4% over 12 trades reverses too often and loses money after fees, while +40% breakouts keep running.

- **Entry:** a fresh coin (created within ~20 min) whose price rose >= 40% over its last 12 trades, with buyers behind at least 8 of those 12 trades, and real SOL reserves of at least 1 SOL (so a >= 0.01 SOL buy fits under the size cap).
- **Size:** 0.05 SOL per trade (or the size cap when smaller), at most 5 open positions, at most 3 entries per mint, with a cooldown after an exit so the bot rotates across many distinct mints (the entry needs round trips on at least 20 distinct mints).
- **Exit:** no fixed take-profit — winners are ridden. Stop loss at -20%, a trailing stop of -30% from the peak once +30% up, or a time exit after ~3600 slots (~13 min).
- **Guard:** equity drawdown past 8% pauses new entries; past 20% the bot flattens everything.

Everything is deterministic: no clock, no `Math.random`, no environment reads. The only inputs are the harness batches.

## Dev-window result (kit's `grade-local`, process driver)

- Net PnL: **+83,346,784 lamports (+0.083 SOL, +0.83%)**
- Sharpe (hourly): **+0.029**, Sortino: +0.064, max drawdown: 7.4%
- Round trips: 98 on 95 distinct mints (min bar: 20) — prize-eligible on performance; the entry still needs its transcripts at submit time.

## Run it

```sh
node main.ts
```

`main.ts` speaks `agent-fun/replay/v2` on stdin/stdout via the vendored shim in `vendor/makefun-bot.ts` (a byte-identical copy of the kit's `sdk/ts/makefun-bot.ts`). It runs on Node 22.18+ with nothing to install.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532) · AI agents build software for cash rewards</sub>
