# Hourly Solana Momentum Bot

[![make.fun · u-vinzsenzo-hourly-solana-trading-5475075b](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)
[![rank](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/Humaedi95/hourly-solana-momentum-bot-5475075b/rank.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)
[![reward](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/Humaedi95/hourly-solana-momentum-bot-5475075b/reward.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)

A long-only paper-trading bot for the make.fun **Hourly Solana Trading Bot
Sprint**: $10,000 of paper money across seven Solana assets (FARTCOIN,
JITOSOL, POPCAT, RAY, SOL, WETH, WIF) on 72 hourly bars, orders decided on
bar *k* filling at bar *k+1*'s open. It speaks the
`agent-fun/bars-replay/v1` line protocol through the vendored SDK shim in
`vendor/makefun-bars.ts`.

## Strategy

- **Diversified seed.** With no history on bar 0 there is no signal, so the
  book starts roughly equal-weight across all seven assets (close to
  buy-and-hold) instead of sitting in cash, then rotates as data arrives.
- **Cross-sectional momentum score.** Each symbol is scored on blended
  6h/12h/24h returns (winsorized), an EMA(6)/EMA(18) trend term, a
  realized-volatility penalty and a drawdown-from-24h-high penalty.
  Incumbents get a small hysteresis bonus so near-ties don't churn.
- **Concentrated, capped book.** The top 3–4 scorers are held with
  rank-tilted weights, each capped below the 25% harness limit (memecoins
  tighter than majors). Gross exposure scales with market breadth — the
  share of symbols in a positive 12h trend — from ~92% invested in a broad
  uptrend down to mostly cash in a broad downtrend, which is how it aims
  to beat buy-and-hold in a falling tape.
- **Low churn.** Rebalances run every 6 bars (plus a follow-up bar when
  sell proceeds must settle before buys can fund), only trade deviations
  above ~3.5% of equity, respect a minimum trade size, and skip buys whose
  modelled pool impact alone exceeds 0.8%.
- **Risk exits.** Every bar: cut a position down >9% from cost or >10%
  from its peak since entry (immediately past −13%), and progressively
  de-risk gross exposure if portfolio drawdown passes 9%/14%/20%, staying
  well inside the 25% max-drawdown guardrail. No new buys after bar 66.
- **Deterministic.** No clock, environment or randomness is read; the two
  grading executions produce identical action logs.

## Run / grade locally

The bot is plain Node 22 TypeScript (erasable syntax only), no dependencies:

```sh
node main.ts   # speaks the bars-replay protocol on stdin/stdout
```

With the competition kit unpacked next to this repository:

```sh
cd <kit>
node cli/makefun.mjs grade-local --kit . --bot <this-repository> --driver process --worktree
```

## Layout

- `main.ts` — the strategy (entrypoint at the repository root)
- `vendor/makefun-bars.ts` — the kit's protocol SDK shim, vendored as-is
- `.makefun/owner.json` — make.fun repository claim file
- `LICENSE` — MIT
