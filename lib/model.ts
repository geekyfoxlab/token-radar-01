// Token Radar's model: one sealed snapshot in, one ranked board out.
//
// Every number the board states is fitted from the snapshot itself, on every
// run, by functions that take no protocol's name as an input:
//
//   1. A log-log comps curve, fitted by least squares on the protocols that
//      already trade (market cap and TVL both above zero, no exchange, no
//      versioned pool): log(mcap) = intercept + slope * log(TVL). A
//      category's median residual, shrunk toward zero, adjusts the curve
//      where a category has enough traded peers to earn one.
//   2. Launch odds: the empirical share of dated protocols that already
//      record a token, in the protocol's own age bucket, shrunk toward the
//      bucket rate when its category is thin there. Odds are a cohort rate,
//      never a launch date: the snapshot carries no launch dates.
//   3. Seven-day growth, clamped, as a multiplier on the implied value.
//
//   implied_mcap = exp(fit + category adjustment) * growth multiplier
//   expected     = implied_mcap * launch odds
//   implied_value_usd (the board's rank) = round(expected)
//
// The board ranks every rankable pre-token protocol: the 40-protocol
// watchlist is the floor, and the early rows below it are the radar's whole
// point. Live-token protocols are kept apart with their market caps shown.

/** The snapshot's protocol entry: exactly the ten fields the sealed input carries. */
export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

/** The whole snapshot document. */
export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

/** The model's version label: the dashboard names it. */
export const MODEL_VERSION = 'radar-7';

/** How many live-token protocols the Live token view carries, by market cap. */
export const LIVE_ROWS = 24;

/** A farm step: the action, what it costs, and how long it takes. */
export interface FarmStep {
  text: string;
  cost: string;
  time: string;
}

/** One row of board.json: the ranked board's row. */
export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
  token_status: 'pre-token';
  age_days: number | null;
  implied_value_usd: number;
  model: {
    implied_mcap_usd: number;
    launch_odds: number;
    growth_pct: number;
    growth_multiplier: number;
    category_adjustment: number;
    age_days: number | null;
  };
  farm_steps: string[];
}

/** The dashboard's compact view of one row. */
export interface RadarRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  listed_at: string | null;
  age_days: number | null;
  implied_mcap_usd: number;
  launch_odds: number;
  implied_value_usd: number;
  growth_multiplier: number;
}

/** A live-token protocol: it already trades, so the board shows the market's own value. */
export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number | null;
  change_7d: number | null;
}

/** One age bucket of the launch-odds table. */
export interface OddsBucket {
  label: string;
  min_days: number;
  max_days: number | null;
  protocols: number;
  with_token: number;
  rate: number;
}

/** One (age bucket, category) cell of the launch-odds table. */
export interface OddsCell {
  bucket: number;
  category: string;
  protocols: number;
  with_token: number;
}

/** The fitted comps curve and its held-out checks, as the dashboard states them. */
export interface ModelFit {
  intercept: number;
  slope: number;
  r_squared: number;
  n_fit: number;
  residual_sd: number;
  category_adjustments: { category: string; peers: number; adjustment: number }[];
  odds_buckets: OddsBucket[];
  odds_cells: OddsCell[];
  base_rate: number;
  validation: {
    loo_brier: number;
    loo_brier_base: number;
    loo_logloss: number;
    loo_logloss_base: number;
    split_brier: number;
    split_brier_base: number;
    split_n: number;
  };
}

/** Everything the dashboard needs: the board, the live set, and the model it runs. */
export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model_version: string;
  watchlist_size: number;
  watchlist_slugs: string[];
  board_size: number;
  early_size: number;
  live_size: number;
  live_total: number;
  excluded_size: number;
  total_protocols: number;
  total_expected_usd: number;
  fit: ModelFit;
  rows: RadarRow[];
  live: LiveRow[];
}

/** Why the snapshot is not one this model can score. */
export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

const DAY_MS = 86_400_000;
const GROWTH_FLOOR = -60;
const GROWTH_CAP = 120;
const GROWTH_WEIGHT = 0.5;
const UNKNOWN_AGE_DAYS = 365;

/** A finite number, else `fallback`. */
function finite(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** A whole day count from `from` to `to`, clamped at zero; null when either date is absent or bad. */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

/** DefiLlama's version-marker rule: a name ending in a release is a pool of another protocol. */
const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;

/** Whether a protocol records no token at all. */
export function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/**
 * Whether a protocol is one the board may rank: pre-token, and not a
 * wrapped, staked or bridged product of a token that already trades. This
 * is the house watchlist's rule, applied to the whole board instead of only
 * the watchlist: the categories that are a bridge or a staking product, a
 * name that ends in a version marker or carries a whole word wrapped,
 * staked or staking, and a name that begins with an exchange's name. (The
 * rule's parentProtocol leg is DefiLlama's record and is not one of the
 * snapshot's ten fields, so it cannot be applied here; the category and
 * name legs already catch the named cases — WBTC, Binance staked ETH and
 * USDT0 are all a Bridge or Liquid Staking by category.)
 */
const WRAPPED_PRODUCT_CATEGORIES = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;
const EXCHANGE_PREFIX = /^(Binance|Coinbase|Bybit|Kraken|Bitget|OKX|Bitfinex|Gemini)\b/;

/** Whether a protocol is a wrapped, staked or bridged product of a token that already trades, by the house rule's category and name legs. */
function isWrappedProduct(p: SnapshotProtocol): boolean {
  if (p.category !== null && WRAPPED_PRODUCT_CATEGORIES.has(p.category)) return true;
  if (VERSIONED.test(p.name)) return true;
  if (WRAPPED_WORD.test(p.name)) return true;
  if (EXCHANGE_PREFIX.test(p.name)) return true;
  return false;
}

export function isRankable(p: SnapshotProtocol): boolean {
  return isPreToken(p) && !isWrappedProduct(p);
}

/** The age buckets the launch odds are read from. */
const AGE_BUCKETS: { label: string; min: number; max: number | null }[] = [
  { label: '0–6 months', min: 0, max: 180 },
  { label: '6–12 months', min: 180, max: 365 },
  { label: '1–2 years', min: 365, max: 730 },
  { label: '2–3 years', min: 730, max: 1100 },
  { label: 'over 3 years', min: 1100, max: null },
];

function bucketOf(age: number | null): number {
  const a = age ?? UNKNOWN_AGE_DAYS;
  for (let i = 0; i < AGE_BUCKETS.length; i++) {
    const b = AGE_BUCKETS[i]!;
    if (a >= b.min && (b.max === null || a < b.max)) return i;
  }
  return AGE_BUCKETS.length - 1;
}

const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;
const median = (xs: number[]): number => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

/**
 * Fit the comps curve and the launch-odds table from the snapshot, and check
 * the odds out of sample. Nothing here names a protocol: the fit reads only
 * the snapshot's own figures.
 */
export function fitModel(snapshot: Snapshot): ModelFit {
  // --- comps curve: least squares on log(mcap) ~ log(TVL) over traded peers.
  const peers = snapshot.protocols.filter(
    (p) => p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0 && !isWrappedProduct(p),
  );
  const xs = peers.map((p) => Math.log(p.tvl_usd));
  const ys = peers.map((p) => Math.log(p.mcap_usd!));
  const n = xs.length;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    sxx += (xs[i]! - mx) ** 2;
    sxy += (xs[i]! - mx) * (ys[i]! - my);
    syy += (ys[i]! - my) ** 2;
  }
  const slope = sxx === 0 ? 0 : sxy / sxx;
  const intercept = my - slope * mx;
  const rSquared = syy === 0 ? 0 : (sxy * sxy) / (sxx * syy);
  const residuals = peers.map((p, i) => ys[i]! - (intercept + slope * xs[i]!));
  const residualSd = Math.sqrt(residuals.reduce((a, r) => a + r * r, 0) / Math.max(1, n - 2));

  // --- category adjustment: the median residual where a category earns one.
  const byCat = new Map<string, number[]>();
  peers.forEach((p, i) => {
    const c = p.category ?? 'Other';
    const list = byCat.get(c) ?? [];
    list.push(residuals[i]!);
    byCat.set(c, list);
  });
  const categoryAdjustments: { category: string; peers: number; adjustment: number }[] = [];
  const adjOf = new Map<string, number>();
  for (const [cat, res] of [...byCat.entries()].sort((a, b) => b[1].length - a[1].length)) {
    if (res.length < 5) continue;
    const adj = median(res) * (res.length / (res.length + 5));
    categoryAdjustments.push({ category: cat, peers: res.length, adjustment: round4(adj) });
    adjOf.set(cat, adj);
  }

  // --- launch odds: the dated cohort, bucketed by age, category-shrunk.
  const cohort = snapshot.protocols
    .filter((p) => p.listed_at !== null && !isWrappedProduct(p))
    .map((p) => ({ p, age: ageDays(snapshot.as_of, p.listed_at)!, hasToken: !isPreToken(p) }));
  const baseRate = cohort.length === 0 ? 0 : cohort.filter((c) => c.hasToken).length / cohort.length;
  const oddsBuckets: OddsBucket[] = AGE_BUCKETS.map((b, i) => {
    const members = cohort.filter((c) => bucketOf(c.age) === i);
    const withToken = members.filter((c) => c.hasToken).length;
    return {
      label: b.label,
      min_days: b.min,
      max_days: b.max,
      protocols: members.length,
      with_token: withToken,
      rate: members.length === 0 ? baseRate : round4(withToken / members.length),
    };
  });

  // One cell per (bucket, category) pair the cohort actually holds, so the
  // board can read a category's own rate inside its bucket.
  const cellMap = new Map<string, OddsCell>();
  for (const c of cohort) {
    const key = `${bucketOf(c.age)}|${c.p.category ?? 'Other'}`;
    const cell = cellMap.get(key) ?? { bucket: bucketOf(c.age), category: c.p.category ?? 'Other', protocols: 0, with_token: 0 };
    cell.protocols++;
    if (c.hasToken) cell.with_token++;
    cellMap.set(key, cell);
  }
  const oddsCells = [...cellMap.values()].sort((a, b) => a.bucket - b.bucket || (a.category < b.category ? -1 : 1));

  /** The odds for one protocol: its bucket's rate, pulled toward the bucket rate when its category is thin there. */
  const oddsFor = (p: SnapshotProtocol, age: number | null, leaveOut?: SnapshotProtocol): number => {
    const b = bucketOf(age);
    const bucket = oddsBuckets[b]!;
    const cat = p.category ?? 'Other';
    let k = 0;
    let m = 0;
    for (const c of cohort) {
      if (leaveOut !== undefined && c.p === leaveOut) continue;
      if (bucketOf(c.age) === b && (c.p.category ?? 'Other') === cat) {
        m++;
        if (c.hasToken) k++;
      }
    }
    if (m === 0) return bucket.rate;
    // Shrink the category's rate toward the bucket rate with a prior of 8.
    return (k + 8 * bucket.rate) / (m + 8);
  };

  // --- validation: leave-one-out Brier and log loss against the base rate.
  let brier = 0;
  let brierBase = 0;
  let logloss = 0;
  let loglossBase = 0;
  for (const c of cohort) {
    const o = Math.min(0.99, Math.max(0.01, oddsFor(c.p, c.age, c.p)));
    const y = c.hasToken ? 1 : 0;
    brier += (o - y) ** 2;
    brierBase += (baseRate - y) ** 2;
    logloss += -(y * Math.log(o) + (1 - y) * Math.log(1 - o));
    loglossBase += -(y * Math.log(baseRate) + (1 - y) * Math.log(1 - baseRate));
  }
  const looBrier = cohort.length === 0 ? 0 : round4(brier / cohort.length);
  const looBrierBase = cohort.length === 0 ? 0 : round4(brierBase / cohort.length);
  const looLogloss = cohort.length === 0 ? 0 : round4(logloss / cohort.length);
  const looLoglossBase = cohort.length === 0 ? 0 : round4(loglossBase / cohort.length);

  // --- time split: fit the odds table on the older half by listing date, test on the newer half.
  const dated = [...cohort].sort((a, b) => (a.p.listed_at! < b.p.listed_at! ? -1 : 1));
  const half = Math.floor(dated.length / 2);
  const older = dated.slice(0, half);
  const newer = dated.slice(half);
  const olderBase = older.length === 0 ? 0 : older.filter((c) => c.hasToken).length / older.length;
  const bucketRateOlder = (age: number): number => {
    const b = bucketOf(age);
    const members = older.filter((c) => bucketOf(c.age) === b);
    if (members.length === 0) return olderBase;
    return members.filter((c) => c.hasToken).length / members.length;
  };
  let splitBrier = 0;
  let splitBrierBase = 0;
  for (const c of newer) {
    const o = bucketRateOlder(c.age);
    const y = c.hasToken ? 1 : 0;
    splitBrier += (o - y) ** 2;
    splitBrierBase += (olderBase - y) ** 2;
  }
  const split = {
    split_brier: newer.length === 0 ? 0 : round4(splitBrier / newer.length),
    split_brier_base: newer.length === 0 ? 0 : round4(splitBrierBase / newer.length),
    split_n: newer.length,
  };

  return {
    intercept: round4(intercept),
    slope: round4(slope),
    r_squared: round4(rSquared),
    n_fit: n,
    residual_sd: round4(residualSd),
    category_adjustments: categoryAdjustments,
    odds_buckets: oddsBuckets,
    odds_cells: oddsCells,
    base_rate: round4(baseRate),
    validation: {
      loo_brier: looBrier,
      loo_brier_base: looBrierBase,
      loo_logloss: looLogloss,
      loo_logloss_base: looLoglossBase,
      ...split,
    },
  };
}

/** The value one protocol gets: its fitted implied market cap, its odds, and their product. */
export function scoreProtocol(
  p: SnapshotProtocol,
  asOf: string,
  fit: ModelFit,
): { impliedMcap: number; odds: number; expected: number; growthPct: number; growthMult: number; catAdj: number; age: number | null } {
  const age = ageDays(asOf, p.listed_at);
  const rawGrowth = finite(p.change_7d, 0);
  const growthPct = Math.min(GROWTH_CAP, Math.max(GROWTH_FLOOR, rawGrowth));
  const growthMult = 1 + (growthPct / 100) * GROWTH_WEIGHT;
  const catAdj = fit.category_adjustments.find((c) => c.category === (p.category ?? 'Other'))?.adjustment ?? 0;
  const impliedMcap = Math.exp(fit.intercept + fit.slope * Math.log(p.tvl_usd) + catAdj) * growthMult;
  const odds = oddsForValue(p, age, fit);
  const expected = Math.max(1, Math.round(impliedMcap * odds));
  return { impliedMcap: Math.round(impliedMcap), odds, expected, growthPct, growthMult: round4(growthMult), catAdj: round4(catAdj), age };
}

/**
 * The launch odds for one protocol: its category's own token rate inside
 * its age bucket, shrunk toward the bucket rate with a prior of 8 when the
 * category is thin there; the bucket rate itself when the category has no
 * dated peers in the bucket at all.
 */
function oddsForValue(p: SnapshotProtocol, age: number | null, fit: ModelFit): number {
  const b = bucketOf(age);
  const bucket = fit.odds_buckets[b]!;
  const cell = fit.odds_cells.find((c) => c.bucket === b && c.category === (p.category ?? 'Other'));
  if (cell === undefined || cell.protocols === 0) return bucket.rate;
  return round4((cell.with_token + 8 * bucket.rate) / (cell.protocols + 8));
}

/** The protocols the board ranks, strongest first, with ranks 1..n. */
export function buildBoard(snapshot: Snapshot, fit: ModelFit): BoardRow[] {
  const chosen = snapshot.protocols.filter(isRankable);
  const scored = chosen.map((p) => ({ p, s: scoreProtocol(p, snapshot.as_of, fit) }));
  scored.sort((a, b) => b.s.expected - a.s.expected || (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0));
  return scored.map((x, i) => ({
    rank: i + 1,
    slug: x.p.slug,
    name: x.p.name,
    category: x.p.category,
    chains: x.p.chains,
    tvl_usd: x.p.tvl_usd,
    change_7d: x.p.change_7d,
    mcap_usd: x.p.mcap_usd,
    listed_at: x.p.listed_at,
    gecko_id: x.p.gecko_id,
    symbol: x.p.symbol,
    token_status: 'pre-token',
    age_days: x.s.age,
    implied_value_usd: x.s.expected,
    model: {
      implied_mcap_usd: x.s.impliedMcap,
      launch_odds: round4(x.s.odds),
      growth_pct: x.s.growthPct,
      growth_multiplier: x.s.growthMult,
      category_adjustment: x.s.catAdj,
      age_days: x.s.age,
    },
    farm_steps: farmSteps(x.p, x.s.age).map(stepText),
  }));
}

/** A step as one string: its action, then its cost and time, within the gate's 20..600 characters. */
export function stepText(step: FarmStep): string {
  let s = `${step.text} Cost: ${step.cost}. Time: ${step.time}.`;
  if (s.length > 600) s = `${s.slice(0, 596)}...`;
  if (s.length < 20) s = `${s} Hold the position and check the protocol's own page.`;
  return s;
}

/** The first chain a protocol names, or a neutral phrase. */
function chainOf(p: SnapshotProtocol): string {
  return p.chains.length > 0 ? p.chains[0]! : 'its main chain';
}

/** How much capital one farm position needs, from the protocol's own TVL. */
function capitalFor(p: SnapshotProtocol): number {
  if (p.tvl_usd >= 5_000_000_000) return 250;
  if (p.tvl_usd >= 1_000_000_000) return 150;
  if (p.tvl_usd >= 100_000_000) return 100;
  return 50;
}

/** How long to hold, from the protocol's age: younger protocols get a longer qualifying window. */
function holdDaysFor(age: number | null): number {
  if (age === null) return 30;
  if (age < 180) return 60;
  if (age < 365) return 45;
  return 30;
}

/** One transaction's gas on a chain, in dollars, by the chain's usual fee. */
export function gasUsd(chain: string): number {
  const c = chain.toLowerCase();
  if (c === 'ethereum') return 12;
  if (c === 'solana') return 0.05;
  if (c === 'base' || c === 'arbitrum' || c === 'optimism' || c === 'polygon' || c === 'blast' || c === 'mode') return 1;
  return 0.5;
}

/** The category's main action, in the words a farmer can follow. */
function actionFor(p: SnapshotProtocol, capital: number, chain: string): string {
  const c = (p.category ?? '').toLowerCase();
  const name = p.name;
  if (c.includes('lend') || c.includes('cdp') || c.includes('collateral')) return `Supply $${capital} of USDC to ${name} on ${chain} and keep the position open.`;
  if (c.includes('dex') || c.includes('yield') || c.includes('leveraged farm') || c.includes('liquidity manager')) return `Provide $${capital} of liquidity to ${name}'s main pool on ${chain} and keep the position open.`;
  if (c.includes('bridge')) return `Bridge $${capital} of USDC to ${chain} through ${name} and use the bridged funds in its app.`;
  if (c.includes('staking') || c.includes('restak')) return `Stake $${capital} of the chain's staking asset through ${name} and keep the receipt.`;
  if (c.includes('perpetual') || c.includes('derivative') || c.includes('basis')) return `Deposit $${capital} of USDC as margin on ${name} and open one small hedge.`;
  if (c.includes('prediction')) return `Fund $${capital} and place one market position on ${name}.`;
  if (c.includes('curator') || c.includes('allocator') || c.includes('rwa') || c.includes('vault')) return `Deposit $${capital} into a ${name} vault on ${chain} and keep the shares.`;
  if (c.includes('stable')) return `Mint or deposit $${capital} of the stable asset through ${name} on ${chain}.`;
  if (c.includes('insurance')) return `Buy $${capital} of cover from ${name} on ${chain} and keep the policy.`;
  return `Deposit $${capital} of USDC into ${name} on ${chain} and keep the position open.`;
}

/** A second, different qualifying action for the same category. */
function secondActionFor(p: SnapshotProtocol, capital: number, chain: string): string {
  const c = (p.category ?? '').toLowerCase();
  const name = p.name;
  if (c.includes('lend') || c.includes('cdp') || c.includes('collateral')) return `Borrow a small amount against the supply on ${name} and repay it the same week.`;
  if (c.includes('dex') || c.includes('yield') || c.includes('leveraged farm') || c.includes('liquidity manager')) return `Swap a small amount through ${name}'s pool on ${chain} and add the proceeds back to the position.`;
  if (c.includes('bridge')) return `Bridge a second, smaller amount back through ${name} so the round trip is on record.`;
  if (c.includes('staking') || c.includes('restak')) return `Claim the staking rewards on ${name} and restake them instead of selling.`;
  if (c.includes('perpetual') || c.includes('derivative') || c.includes('basis')) return `Close the hedge on ${name} and reopen it, so the account shows two settled trades.`;
  if (c.includes('prediction')) return `Settle one market on ${name} and place a second position in a different market.`;
  if (c.includes('curator') || c.includes('allocator') || c.includes('rwa') || c.includes('vault')) return `Top up the ${name} vault with a second deposit from a different week.`;
  if (c.includes('stable')) return `Redeem a small amount of the stable asset and mint it again through ${name}.`;
  if (c.includes('insurance')) return `Renew or extend the cover on ${name} before the first policy lapses.`;
  return `Make a second, different deposit into ${name} on ${chain} a week after the first.`;
}

/**
 * A protocol's farm plan: seven steps, each an action with a cost and a
 * time, derived from the protocol's own record (category, chains, TVL, age),
 * never from a hand-written list of names. Gas is priced by the main chain,
 * capital by TVL, the hold by age.
 */
export function farmSteps(p: SnapshotProtocol, age: number | null): FarmStep[] {
  const chain = chainOf(p);
  const capital = capitalFor(p);
  const hold = holdDaysFor(age);
  const gas = gasUsd(chain);
  const gasStr = gas >= 1 ? `$${gas}` : `$${gas.toFixed(2)}`;
  const weeks = Math.max(1, Math.round(hold / 7));
  const weeklyGas = gas * weeks;
  const weeklyGasStr = weeklyGas >= 1 ? `$${Math.round(weeklyGas)}` : `$${weeklyGas.toFixed(2)}`;
  const totalGas = gas * (weeks + 2);
  const totalGasStr = totalGas >= 1 ? `$${Math.round(totalGas)}` : `$${totalGas.toFixed(2)}`;
  return [
    {
      text: `Use a fresh wallet that holds only the funds you plan to farm, and keep its seed phrase offline.`,
      cost: 'under $3 of gas for the first transaction',
      time: '5 minutes',
    },
    {
      text: actionFor(p, capital, chain),
      cost: `$${capital} of capital and about ${gasStr} of gas`,
      time: '15 minutes to set up',
    },
    {
      text: secondActionFor(p, capital, chain),
      cost: `about ${gasStr} of gas`,
      time: '10 minutes',
    },
    {
      text: `Make one qualifying action each week for ${weeks} weeks, such as a deposit, a borrow, a swap or a vote.`,
      cost: `about ${weeklyGasStr} of gas in all`,
      time: `10 minutes a week, ${weeks} weeks`,
    },
    {
      text: `Hold the position for at least ${hold} days so the activity is counted in more than one snapshot.`,
      cost: `the $${capital} stays in the position`,
      time: `${hold} days`,
    },
    {
      text: `Before you withdraw, open the protocol's own points or rewards page and claim only from the link it publishes.`,
      cost: 'no fee to check, and never pay to claim',
      time: '10 minutes',
    },
    {
      text: `Write the wallet, the dates and every transaction in a farm log so you can repeat the position or unwind it. The whole plan costs about ${totalGasStr} of gas on ${chain} plus the $${capital} of capital, for about ${15 + 10 + weeks * 10 + 10 + 5} minutes of work.`,
      cost: `about ${totalGasStr} of gas in all`,
      time: '5 minutes to log',
    },
  ];
}

/** The live-token protocols, by market cap, for the dashboard's Live token view. */
export function liveRows(snapshot: Snapshot): LiveRow[] {
  return snapshot.protocols
    .filter((p) => !isPreToken(p) && p.category !== 'CEX')
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd)
    .slice(0, LIVE_ROWS)
    .map((p) => ({
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd,
      change_7d: p.change_7d,
    }));
}

/** A board row's compact form for data.js. */
export function radarRow(row: BoardRow): RadarRow {
  return {
    rank: row.rank,
    slug: row.slug,
    name: row.name,
    category: row.category,
    chains: row.chains,
    tvl_usd: row.tvl_usd,
    change_7d: row.change_7d,
    listed_at: row.listed_at,
    age_days: row.age_days,
    implied_mcap_usd: row.model.implied_mcap_usd,
    launch_odds: row.model.launch_odds,
    implied_value_usd: row.implied_value_usd,
    growth_multiplier: row.model.growth_multiplier,
  };
}

/** Everything the dashboard renders, from the snapshot. */
export function buildRadar(snapshot: Snapshot): { board: BoardRow[]; radar: RadarData } {
  const fit = fitModel(snapshot);
  const board = buildBoard(snapshot, fit);
  const live = liveRows(snapshot);
  const early = board.filter((r) => !snapshot.watchlist.includes(r.slug)).length;
  // The whole snapshot, accounted for: ranked + live-token + pre-token but
  // not rankable (an exchange or a versioned pool). The live tab shows the
  // top 24 by market cap; live_total is every protocol that already trades.
  const liveTotal = snapshot.protocols.filter((p) => !isPreToken(p)).length;
  const excluded = snapshot.protocols.filter((p) => isPreToken(p) && !isRankable(p)).length;
  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model_version: MODEL_VERSION,
    watchlist_size: snapshot.watchlist.length,
    watchlist_slugs: [...snapshot.watchlist].sort(),
    board_size: board.length,
    early_size: early,
    live_size: live.length,
    live_total: liveTotal,
    excluded_size: excluded,
    total_protocols: snapshot.protocols.length,
    total_expected_usd: board.reduce((a, r) => a + r.implied_value_usd, 0),
    fit,
    rows: board.map(radarRow),
    live,
  };
  return { board, radar };
}

/** The snapshot out of a file's text, refused unless it is the shape the model scores. */
export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new SnapshotError('snapshot.json is not a JSON object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new SnapshotError('snapshot.json has no as_of date');
  if (typeof o.source !== 'string') throw new SnapshotError('snapshot.json has no source');
  if (typeof o.floor_usd !== 'number' || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) throw new SnapshotError('snapshot.json has no floor_usd');
  if (!Array.isArray(o.protocols)) throw new SnapshotError('snapshot.json has no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) throw new SnapshotError('snapshot.json has no watchlist of slugs');
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new SnapshotError(`snapshot.json's protocol ${i} is not an object`);
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
      throw new SnapshotError(`snapshot.json's protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  return {
    as_of: o.as_of,
    source: o.source,
    floor_usd: o.floor_usd,
    protocols,
    watchlist: o.watchlist as string[],
  };
}

/** Why a board is not one the gate will take, or null: coverage, ranks, order, one shared implied value, and farm steps. */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  const slugs = new Set(board.map((r) => r.slug));
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slug${missing.length === 1 ? '' : 's'}: ${missing.slice(0, 5).join(', ')}`;
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  for (let i = 1; i < board.length; i++) if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return `all ${board.length} rows share the same implied value $${board[0]!.implied_value_usd}: a board that ranks nothing by value is not a ranking`;
  }
  for (const r of board) {
    const steps = r.farm_steps;
    if (steps.length < 3 || steps.length > 12) return `${r.slug} has ${steps.length} farm steps`;
    for (const s of steps) if (s.length < 20 || s.length > 600) return `${r.slug} has a farm step of ${s.length} characters`;
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0) return `${r.slug} has implied value ${r.implied_value_usd}`;
  }
  return null;
}

/** A compact data.js: the dashboard's whole dataset as one script, no fetch and no network. */
export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}
