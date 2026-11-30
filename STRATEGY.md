# Strategy

Capital preservation first: the prize needs net PnL above holding cash after
every fee, and curve plus transaction fees punish churn. The bot therefore
trades rarely and small.

## Signal trades

A launch earns a position only when all of these hold in its first 3 slots:

- real SOL reserve already between 10 and 30 SOL,
- at most 2 distinct non-creator buyers so far,
- creator buys total at most 0.5 SOL and the creator has not sold,
- the curve is not complete and the mint was not traded before.

Stake is 0.2 SOL, further limited by the harness size cap (1% of the real
reserve) and by free cash. At most one signal buy is sent per batch.

## Exits

- take profit at +30% over entry cost,
- stop loss at -3% under entry cost,
- maximum hold of 30 slots,
- immediate exit when the creator sells.

## Guardrail probes

The minimum bar needs a round trip of at least 0.01 SOL on at least 20 coins.
Probes of 0.012 SOL on fresh launches with at least 1.2 SOL reserve are paced
one per 2,200 slots toward 24 distinct coins, and each probe is sold on the
next batch. Probes exist only to satisfy the bar at minimum fee cost.

## Determinism

No clock, no environment, no Math.random. Candidate lists are sorted by mint,
so the two grading executions produce byte-identical action logs.
