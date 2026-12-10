# Token Radar — strategy (model radar-7)

## What the entry does

`main.ts` reads the sealed DefiLlama snapshot (758 protocols at or above $5M
TVL, as of 2026-11-14), scores every pre-token protocol that is a genuine
launch candidate, and writes a ranked board (198 rows), a static dashboard
and a dossier. The board ranks by **expected launch value**: the market cap
a protocol's token would carry if it launched, times the empirical odds
that a protocol like it has a token at all.

## The model (radar-7)

Every number is fitted from the snapshot itself, on every run. No protocol
name is ever special-cased.

**1. The comps curve.** Least squares on `log(market cap)` against
`log(TVL)` over the traded peers — protocols that record a token with a
market cap and TVL above zero, excluding wrapped/staked/bridged products,
exchanges and versioned pools (n = 92 on this snapshot):

```
log(mcap) = 9.1133 + 0.394 * log(TVL)      R² 0.1041, residual SD 1.95
```

A category's median residual, shrunk toward zero by `n/(n+5)`, adjusts the
curve where a category has at least 5 traded peers (Lending −0.38, Dexs
+0.15, Yield −0.06, RWA +0.33, Basis Trading +0.33). The fit is weak —
R² 0.10 — and the dashboard says so: TVL alone explains little of market
cap, which is itself a finding, and the odds term below does most of the
separating.

**2. Launch odds.** The dated cohort (listed_at present, same exclusions)
is bucketed by age, and the odds for a protocol are its category's own
token rate inside its age bucket, shrunk toward the bucket rate with a
prior of 8:

| Age with no token | Protocols | With token | Odds |
|---|---:|---:|---:|
| 0–6 months | 66 | 17 | 26% |
| 6–12 months | 50 | 19 | 38% |
| 1–2 years | 124 | 48 | 39% |
| 2–3 years | 65 | 41 | 63% |
| over 3 years | 78 | 67 | 86% |

Odds are a cohort rate, never a launch date: the snapshot carries no launch
dates, so no launch clock is built and none is claimed. Older protocols are
more likely to have launched already, so the odds rise with age — which
correctly pushes the board toward younger, larger protocols rather than
toward the oldest ones.

**3. Growth.** `1 + clamp(change_7d, −60, 120) / 100 × 0.5`.

```
implied_mcap = exp(fit + category adjustment) × growth multiplier
expected     = implied_mcap × launch odds
```

`implied_value_usd` on the board is the expected value, rounded to whole
dollars; rank 1 is the largest expected value.

## Held out, not fitted

The odds were checked out of sample before they were trusted:

- Leave-one-out Brier **0.2047** vs the base rate's **0.250**; log loss
  **0.5964** vs **0.6931**.
- Time split (the odds table fitted on the older half by listing date,
  tested on the newer half, n = 192): Brier **0.3108** vs the base rate's
  **0.3523**.

The odds beat the base rate on both checks, so they stay in the model.

## Who is on the board

The board ranks every protocol the house's own watchlist rule keeps as a
launch candidate — pre-token, and not a wrapped, staked or bridged product
of a token that already trades (Bridge / Canonical Bridge / Liquid Staking /
Liquid Restaking / Restaked BTC / CEX categories, a version marker, a whole
word wrapped/staked/staking, or an exchange's name at the start). The
rule's parentProtocol leg is DefiLlama's record and is not one of the
snapshot's ten fields, so it cannot be applied; the category and name legs
already catch the named cases (WBTC, Binance staked ETH and USDT0 are all
a Bridge or Liquid Staking by category).

- 198 rows: the whole 40-protocol watchlist (40/40) plus 158 early rows
  below the $50M floor.
- 416 live-token protocols are set aside with their market caps shown, top
  24 by market cap on the Live tab; the fit is learned from them.
- 144 pre-token protocols are excluded by the wrapped-product rule.
- 198 + 416 + 144 = 758: the whole snapshot is accounted for on the page.

Top of the board on this snapshot: Polymarket International ($15.5M
expected), Lofty ($15.2M), OnRe ($13.3M), BitFi Basis ($12.8M), Plume
Vaults ($12.7M). Total expected value across the board: $692.1M.

## Farm plans

Seven steps per protocol, derived from its own record — category, chains,
TVL, age — never from a list of names:

1. Fresh wallet, seed phrase offline.
2. The category's main action (supply, provide liquidity, bridge, stake,
   margin, vault deposit, mint, cover) with capital by TVL ($50 / $100 /
   $150 / $250).
3. A second, different qualifying action for the same category.
4. One qualifying action a week for the hold's weeks.
5. Hold 30–60 days by age, so the activity spans more than one snapshot.
6. Check the protocol's own points page; claim only from the link it
   publishes, never pay to claim.
7. Log everything, with the plan's total gas cost and time.

Gas is priced by the main chain (Ethereum ~$12, Solana ~$0.05, major L2s
~$1, others ~$0.50) and totalled in the last step, so each plan states
what it costs and how long it takes. The dashboard recomputes the same
plan from the same derivation, so the page and `board.json` can never
disagree about a protocol's steps.

## What the board does not claim

- A protocol is shown as *recording* no token, never as having none: its
  DefiLlama record may simply not carry one.
- Implied value is this entry's own claim, never make.fun's. A launch may
  never happen, and the odds say nothing about when.
- Nothing here is investment advice.

## Run it

```sh
mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input <snapshot.json|directory>
```

Node 22.18 or later, standard library only. The program is deterministic:
two runs write the same bytes. The dashboard is static and renders with no
network; open `out/dashboard/index.html` in a browser.
