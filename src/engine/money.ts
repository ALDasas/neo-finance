/**
 * Decimal-safe money. Amounts are bigint minor units (piastres for EGP).
 * No floating point is ever used for balances.
 */

export interface Money {
  readonly minor: bigint;
  readonly currency: string;
}

export class MoneyError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'MoneyError';
    this.code = code;
  }
}

const SCALE: Record<string, number> = {
  EGP: 2, USD: 2, EUR: 2, GBP: 2, SAR: 2, AED: 2, KWD: 3, BHD: 3,
};

const AR_NAME: Record<string, string> = {
  EGP: 'جنيه', USD: 'دولار', EUR: 'يورو', GBP: 'جنيه إسترليني', SAR: 'ريال', AED: 'درهم', KWD: 'دينار', BHD: 'دينار',
};

export function isSupportedCurrency(c: string): boolean {
  return Object.prototype.hasOwnProperty.call(SCALE, c);
}

export function scaleOf(currency: string): number {
  const s = SCALE[currency];
  if (s === undefined) throw new MoneyError('UNSUPPORTED_CURRENCY', `Unsupported currency: ${currency}`);
  return s;
}

export function money(minor: bigint, currency: string): Money {
  scaleOf(currency);
  return Object.freeze({ minor, currency });
}

const AR_INDIC = '٠١٢٣٤٥٦٧٨٩';
const EXT_INDIC = '۰۱۲۳۴۵۶۷۸۹';

/** Arabic-Indic / Persian digits → ASCII; Arabic decimal sep → '.', Arabic thousands sep → ','. */
export function normalizeDigits(input: string): string {
  return input
    .replace(/[٠-٩]/g, (d) => String(AR_INDIC.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String(EXT_INDIC.indexOf(d)))
    .replace(/٫/g, '.')
    .replace(/[٬،]/g, ',');
}

/**
 * Parse a user-facing amount. Commas are treated as thousands separators.
 * Numbers are accepted only if their shortest decimal form fits the currency scale,
 * so 0.1 + 0.2 (0.30000000000000004) is rejected instead of silently rounded.
 */
export function parseAmount(input: string | number, currency: string): Money {
  const scale = scaleOf(currency);
  let s: string;
  if (typeof input === 'number') {
    if (!Number.isFinite(input)) throw new MoneyError('INVALID_AMOUNT', 'Amount is not a finite number');
    s = String(input);
  } else {
    s = input;
  }
  s = normalizeDigits(s).replace(/[,\s]/g, '');
  let negative = false;
  if (s.startsWith('-')) {
    negative = true;
    s = s.slice(1);
  }
  if (!/^\d+(\.\d+)?$/.test(s)) throw new MoneyError('INVALID_AMOUNT', `Cannot read amount: "${input}"`);
  const [intPart = '0', fracRaw = ''] = s.split('.');
  const frac = fracRaw.replace(/0+$/, '');
  if (frac.length > scale) {
    throw new MoneyError('TOO_MANY_DECIMALS', `${currency} supports at most ${scale} decimal places`);
  }
  const minor = BigInt(intPart + frac.padEnd(scale, '0'));
  return money(negative ? -minor : minor, currency);
}

function sameCurrency(a: Money, b: Money): void {
  if (a.currency !== b.currency) {
    throw new MoneyError('CURRENCY_MISMATCH', `Cannot combine ${a.currency} and ${b.currency}`);
  }
}

export function add(a: Money, b: Money): Money {
  sameCurrency(a, b);
  return money(a.minor + b.minor, a.currency);
}
export function sub(a: Money, b: Money): Money {
  sameCurrency(a, b);
  return money(a.minor - b.minor, a.currency);
}
export function negate(a: Money): Money {
  return money(-a.minor, a.currency);
}
export function isZero(a: Money): boolean {
  return a.minor === 0n;
}
export function compare(a: Money, b: Money): -1 | 0 | 1 {
  sameCurrency(a, b);
  return a.minor === b.minor ? 0 : a.minor < b.minor ? -1 : 1;
}
export function sum(items: Money[], currency: string): Money {
  return money(items.reduce((acc, m) => (sameCurrency(m, money(0n, currency)), acc + m.minor), 0n), currency);
}
export function mulInt(a: Money, n: bigint): Money {
  return money(a.minor * n, a.currency);
}

/** Integer division with rounding half away from zero. */
export function roundDiv(num: bigint, den: bigint): bigint {
  if (den === 0n) throw new MoneyError('DIV_BY_ZERO', 'Division by zero');
  if (den < 0n) {
    num = -num;
    den = -den;
  }
  const neg = num < 0n;
  const abs = neg ? -num : num;
  const q = (abs * 2n + den) / (2n * den);
  return neg ? -q : q;
}

export function divRound(a: Money, n: bigint): Money {
  return money(roundDiv(a.minor, n), a.currency);
}

/** Percentage in basis points (1500 = 15%), rounded half away from zero. */
export function percentBps(a: Money, bps: bigint): Money {
  return money(roundDiv(a.minor * bps, 10000n), a.currency);
}

/** Convert with an explicit decimal rate (up to 8 places) supplied by the caller. */
export function convert(a: Money, toCurrency: string, rate: string): Money {
  if (a.currency === toCurrency) return a;
  const r = normalizeDigits(rate).trim();
  if (!/^\d+(\.\d{1,8})?$/.test(r)) throw new MoneyError('INVALID_RATE', `Bad exchange rate: ${rate}`);
  const [i = '0', f = ''] = r.split('.');
  const rateScaled = BigInt(i + f.padEnd(8, '0'));
  if (rateScaled === 0n) throw new MoneyError('INVALID_RATE', 'Exchange rate must be positive');
  const sS = BigInt(scaleOf(a.currency));
  const sT = BigInt(scaleOf(toCurrency));
  const num = a.minor * rateScaled * 10n ** sT;
  const den = 10n ** sS * 100000000n;
  return money(roundDiv(num, den), toCurrency);
}

export interface FormatOptions {
  lang?: 'en' | 'ar';
  digits?: 'latin' | 'arabic';
}

function group(intPart: string): string {
  return intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

export function formatNumber(a: Money): string {
  const scale = scaleOf(a.currency);
  const neg = a.minor < 0n;
  const abs = (neg ? -a.minor : a.minor).toString().padStart(scale + 1, '0');
  const intPart = abs.slice(0, abs.length - scale);
  const frac = scale > 0 ? '.' + abs.slice(abs.length - scale) : '';
  return (neg ? '-' : '') + group(intPart) + frac;
}

export function formatMoney(a: Money, opts: FormatOptions = {}): string {
  let num = formatNumber(a);
  if (opts.digits === 'arabic') num = num.replace(/\d/g, (d) => AR_INDIC[Number(d)] ?? d).replace('.', '٫').replace(/,/g, '٬');
  return opts.lang === 'ar' ? `${num} ${AR_NAME[a.currency] ?? a.currency}` : `${a.currency} ${num}`;
}
