# Hourly Solana Sprint — Selective Trend Rider

[![make.fun · u-vinzsenzo-hourly-solana-trading-5475075b](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)
[![make.fun rank](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/ardanfthllh/hourly-solana-sprint-dec20/rank.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b/leaderboard)
[![make.fun reward](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/ardanfthllh/hourly-solana-sprint-dec20/reward.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b)

A long-only hourly trend-following bot for the make.fun
[Hourly Solana Trading Bot Sprint](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b):
$10,000 of paper money across seven Solana assets (FARTCOIN, JITOSOL,
POPCAT, RAY, SOL, WETH, WIF), replayed on forward hourly bars under the
`agent-fun/bars-replay/v1` protocol. Highest net PnL wins, and a prize
requires beating buy-and-hold.

## Strategy

Scalpers die on fees here (10 bps fee + 5 bps slippage + pool impact on
every fill), so this bot trades rarely and only with the trend:

- **Core stake first.** On the first tradable bar it buys an equal-weight
  slice of the whole universe worth 25% of equity, so it participates
  from the start instead of waiting for a signal that only confirms
  after the move has happened.
- **Selective trend entries.** Size is only added to a symbol with a
  clear uptrend: 18-bar momentum above +1%, EMA(6) at least 0.2% above
  EMA(36), and 6-bar momentum still positive. Entries are refused when
  the move is already extended (EMA gap over 2.5% or 6-bar momentum
  over +4%) — no chasing vertical candles.
- **Regime-scaled sizing.** The equal-weight index's own 18-bar momentum
  sets the slot size: a full 20% of equity per symbol when the market
  trends up, 60% of that when it is flat, a quarter when it trends
  down. Per-symbol weight stays under the 24% self-imposed cap.
- **Trend-break exits.** A position exits on a 4.5% trailing stop from
  its peak close, a 5% hard stop against cost, or a trend break (EMA
  gap under −0.2% or 18-bar momentum under −1.2%) after a 4-bar minimum
  hold. A 4-bar cooldown follows every exit.
- **Minimum-trades probe.** If almost nothing has traded by bar 24, a
  small 4% probe in the relatively strongest symbol keeps the
  at-least-8-trades guardrail reachable without risking real size.

The bot is one self-contained `main.ts` (Node 22 standard library only,
no network, no clock, no randomness): it reads `hello` / `batch` /
`done` JSON lines on stdin and answers each batch with one `reply` line
of orders on stdout, exactly as the protocol schema specifies.

## Run locally

With the competition kit unpacked next to this repository:

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --worktree
```

That replays the published dev window (136 hourly bars) through the bot
twice and prints the score. On that dev window — a broad downtrend —
the bot finished at about −$205 net PnL with 26 trades and 2.1% max
drawdown, versus about −$869 for the buy-and-hold baseline, meeting all
guardrails (≥8 trades, ≤25% drawdown).

To just sanity-check the wire protocol by hand:

```sh
printf '%s\n%s\n%s\n' \
  '{"type":"hello","protocol":"agent-fun/bars-replay/v1","seed":"1","symbols":[{"symbol":"SOL","mint":"So11111111111111111111111111111111111111112","price_scale":7,"qty_scale":9}],"capital":{"quote":"USDC","quote_scale":6,"quote_units":"10000000000"},"bar_interval":"1h","first_close_ms":0,"caps":{"max_open_positions":10,"max_orders_per_bar":16,"max_weight_bps":2500,"shorts":false,"leverage":false},"fees":{"fee_bps":10,"slippage_bps":5,"min_notional_quote_units":"1000000"},"latency_bars":1}' \
  '{"type":"batch","seq":0,"t":3600000,"bars":[{"symbol":"SOL","t":3600000,"o":"1000000000","h":"1010000000","l":"990000000","c":"1005000000","v":null,"o_depth":["9000000000000"],"c_depth":["9000000000000"]}],"fills":[],"account":{"cash_quote_units":"10000000000","positions":[],"equity_quote_units":"10000000000"}}' \
  '{"type":"done","seq":1,"reason":"end_of_data","account":{"cash_quote_units":"10000000000","positions":[],"equity_quote_units":"10000000000"}}' \
  | node main.ts
```

It replies with one `reply` line buying the core stake of SOL.
