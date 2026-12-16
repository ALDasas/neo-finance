/**
 * Forecasting and savings math. Pure functions over ledger data; every output
 * carries its assumptions and is labelled an estimate.
 */
import { type Money, money, divRound, mulInt, percentBps, sub, MoneyError } from './money.ts';
import { type Ledger } from './ledger.ts';

export type Confidence = 'low' | 'medium' | 'high';

export interface MonthProjection {
  currency: string;
  currentLiquid: Money;
  monthToDateSpend: Money;
  avgDailySpend: Money;
  observedDays: number;
  remainingDays: number;
  knownUpcoming: Money;
  projectedEndBalance: Money;
  shortfall: boolean;
  confidence: Confidence;
  assumptions: string[];
  isEstimate: true;
}

const DAY = 86_400_000;

function localParts(d: Date, offMin: number) {
  const l = new Date(d.getTime() + offMin * 60_000);
  return { y: l.getUTCFullYear(), m: l.getUTCMonth(), day: l.getUTCDate() };
}

/**
 * Projects the end-of-month spendable balance from the observed spending pace.
 * Does NOT assume future income. `knownUpcoming` is money the caller knows must leave (e.g. subscriptions).
 */
export function projectMonthEnd(
  ledger: Ledger,
  opts: { currency: string; asOf: Date; timeZoneOffsetMinutes?: number; knownUpcoming?: Money },
): MonthProjection {
  const off = opts.timeZoneOffsetMinutes ?? 0;
  const { y, m, day } = localParts(opts.asOf, off);
  const monthStartLocal = Date.UTC(y, m, 1);
  const monthStart = new Date(monthStartLocal - off * 60_000);
  const daysInMonth = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();

  const spend = ledger.summarize(opts.currency, { from: monthStart.toISOString(), to: opts.asOf.toISOString() });

  // Observation window starts at the first recorded activity this month, not at day 1,
  // so a new user is not credited with imaginary zero-spend days.
  const inMonth = ledger
    .list({ from: monthStart.toISOString(), to: opts.asOf.toISOString() })
    .map((t) => Date.parse(t.occurredAt));
  const firstMs = inMonth.length ? Math.min(...inMonth) : opts.asOf.getTime();
  const observedDays = Math.max(1, Math.min(day, Math.floor((opts.asOf.getTime() - firstMs) / DAY) + 1));

  const avg = divRound(spend.expense, BigInt(observedDays));
  const remainingDays = daysInMonth - day;
  const liquid = ledger.liquid(opts.currency);
  const upcoming = opts.knownUpcoming ?? money(0n, opts.currency);
  const projected = sub(sub(liquid, mulInt(avg, BigInt(remainingDays))), upcoming);

  const confidence: Confidence = spend.count < 3 || observedDays < 7 ? 'low' : observedDays < 15 ? 'medium' : 'high';
  const assumptions = [
    `Spending continues at the recorded average of the last ${observedDays} day(s).`,
    'No new income is assumed.',
    opts.knownUpcoming ? 'Known upcoming payments were subtracted.' : 'Recurring payments not yet recorded are not included.',
  ];
  if (spend.count < 3) assumptions.push('Fewer than 3 expenses recorded this month, so this is a weak estimate.');

  return {
    currency: opts.currency,
    currentLiquid: liquid,
    monthToDateSpend: spend.expense,
    avgDailySpend: avg,
    observedDays,
    remainingDays,
    knownUpcoming: upcoming,
    projectedEndBalance: projected,
    shortfall: projected.minor < 0n,
    confidence,
    assumptions,
    isEstimate: true,
  };
}

/** Round-up saving: distance to the next multiple of `step` (0 if already a multiple). */
export function roundUpSaving(amount: Money, step: Money): Money {
  if (step.minor <= 0n) throw new MoneyError('INVALID_AMOUNT', 'Round-up step must be positive');
  if (amount.currency !== step.currency) throw new MoneyError('CURRENCY_MISMATCH', 'Currency mismatch');
  const rem = amount.minor % step.minor;
  return money(rem === 0n ? 0n : step.minor - rem, amount.currency);
}

export type SimulationPlan =
  | { kind: 'daily'; amount: Money }
  | { kind: 'weekly'; amount: Money }
  | { kind: 'monthly'; amount: Money }
  | { kind: 'percent_of_income'; monthlyIncome: Money; bps: bigint };

export interface SimulationResult {
  months: number;
  total: Money;
}

export const SIMULATION_DISCLAIMER =
  'Projection only, not a guarantee. Assumes you save every period, with no interest or returns.';

/** Deterministic: a month = 365/12 days (rounded down), 52/12 weeks (rounded down). */
export function simulateSaving(plan: SimulationPlan, horizons: number[] = [3, 6, 12, 24]): { results: SimulationResult[]; disclaimer: string } {
  const results = horizons.map((months) => {
    const mb = BigInt(months);
    let total: Money;
    switch (plan.kind) {
      case 'daily':
        total = mulInt(plan.amount, (mb * 365n) / 12n);
        break;
      case 'weekly':
        total = mulInt(plan.amount, (mb * 52n) / 12n);
        break;
      case 'monthly':
        total = mulInt(plan.amount, mb);
        break;
      case 'percent_of_income':
        total = mulInt(percentBps(plan.monthlyIncome, plan.bps), mb);
        break;
    }
    return { months, total };
  });
  return { results, disclaimer: SIMULATION_DISCLAIMER };
}

/** Months needed to reach a goal at a steady monthly saving (ceil). null if the rate is not positive. */
export function monthsToGoal(target: Money, saved: Money, monthly: Money): number | null {
  if (monthly.minor <= 0n) return null;
  const remaining = sub(target, saved).minor;
  if (remaining <= 0n) return 0;
  return Number((remaining + monthly.minor - 1n) / monthly.minor);
}
