# Pump.fun Paper Bot — Cleanest Sprint

A deterministic replay bot for the Pump.fun Bot Sprint: it scalps the early pop on new pump.fun bonding-curve coins — enter only coins with real buy volume, take profit fast, cut losers faster.

[![make.fun · u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed?utm_source=github&utm_medium=readme&utm_campaign=u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![rank](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/vivid-raven-88/pump-fun-bot-u-riidzhsn/rank.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![reward](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/vivid-raven-88/pump-fun-bot-u-riidzhsn/reward.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed?utm_source=github&utm_medium=readme&utm_campaign=u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)

Bounty: https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed

## Strategy

- **Enter** only coins that attract real buying: at least 10 SOL of buy volume since create (coins under 2 SOL of first-minute buy volume never reached 2x in the calibration window). Target 0.06 SOL per coin, scaled in per batch, each buy capped at 1% of the real SOL reserve.
- **Exit** the whole position at 1.06x cost (take profit), 0.99x cost (stop loss), 15% below the peak net value (trailing stop), or 20s after the first fill (timeout — spikes fade within a minute).
- **Caps respected:** at most 5 open positions, at most 16 orders per batch, no shorts, no leverage, one shot per coin, never re-enter.

## Determinism

The bot is fully deterministic: decisions come only from the event stream. No network, no clock, no randomness, no environment reads. Two full replay runs produce byte-identical action logs.

## Calibration (local replay harness, 24h of pump.fun data, 2 Nov 2026)

Net PnL **-0.42 SOL**, 377 round trips (all ≥ 0.01 SOL; the bar is 20), win rate 15.1%, max drawdown 4.21%, final cash 9.58 SOL. Honest verdict: on the calibration window this is a breakeven-price scalper that loses on the ~2.9% round-trip fees; it clears the minimum bar by a wide margin with a small drawdown, but positive PnL on the fresh final tape is not proven. The bot was never graded by the official grader (no Docker on the build machine).

## Run

Node 22+, standard library only:

```
node main.ts
```

It speaks the agent-fun/replay/v2 line protocol over stdin/stdout (`hello` → one `batch` per slot → one `reply` per batch → `done`).

## License

MIT — see [LICENSE](LICENSE).
