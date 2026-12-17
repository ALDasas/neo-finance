/**
 * NEO's local language understanding: deterministic keyword + pattern rules for Egyptian Arabic,
 * Arabic and English. This is NOT generative AI. It understands a fixed set of everyday phrasings
 * and returns null when unsure, so the app asks the user instead of guessing.
 *
 * Phase 0 safety rule: the parser NEVER picks "the first number". It extracts every money amount,
 * splits the sentence into clauses, and reports (via flags) anything that is not 100% clear.
 * The chat layer turns every flag into a mandatory confirmation or question.
 */
import { MoneyError, normalizeDigits, parseAmount } from '../engine/money.ts';
import type { Intent, RecordIntent, RiskFlag } from './intent.ts';

/** Strip diacritics, unify alef/yaa/taa-marbuta so keyword matching is forgiving. */
export function normText(s: string): string {
  return normalizeDigits(s)
    .toLowerCase()
    .replace(/[ً-ٰٟـ]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/\.(?!\d)/g, ' ') // keep decimal points ("99.50"), drop sentence-ending dots
    .replace(/[؟?!،:؛]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const k = (xs: string[]): string[] => xs.map(normText);

const EXPENSE = k(['اشتريت', 'صرفت', 'دفعت', 'خدت', 'اشتري', 'ادفع', 'دفع', 'spent', 'bought', 'paid', 'pay']);
const INCOME = k([
  'دخل لي', 'دخللي', 'دخل ليا', 'دخلي', 'جالي', 'جاني', 'وصلني', 'استلمت', 'قبضت', 'اتحول لي', 'اتحولي', 'بعت', 'بعنا',
  'received', 'earned', 'got paid', 'income', 'sold',
]);
const TRANSFER = k(['حولت', 'حول', 'نقلت', 'transfer', 'transferred', 'moved']);
const WITHDRAW = k(['سحبت', 'withdrew', 'withdraw']);
const UNDO = k(['امسح اخر', 'الغي اخر', 'الغاء اخر', 'ارجع اخر', 'undo', 'delete last', 'cancel last', 'reverse last']);
const BAL_Q = k(['رصيد', 'معايا كام', 'فلوسي كام', 'balance', 'how much do i have']);
const SPEND_Q = k(['صرفت كتير', 'فلوسي راحت', 'صرفت كام', 'how much did i spend', 'where did my money']);
const BUDGET = k(['ميزانيه', 'ميزانية', 'budget']);
/** A clause that only states a fact about money the user has/had; it is NOT a transaction. */
const STATEMENT = k(['كان معايا', 'كان معايه', 'كان عندي', 'كنت معايا', 'معايا', 'معايه', 'عندي', 'رصيدي', 'فاضل', 'فاضلي', 'i had', 'i have', 'balance is']);

export const CATEGORIES: [string, string[]][] = [
  ['home', k(['للبيت', 'البيت', 'المنزل', 'للمنزل', 'حاجات البيت', 'home', 'household'])],
  ['food', k(['اكل', 'غدا', 'عشا', 'فطار', 'مطعم', 'قهوه', 'كافيه', 'سوبرماركت', 'بقاله', 'food', 'lunch', 'dinner', 'coffee', 'restaurant', 'groceries'])],
  ['transport', k(['مواصلات', 'تاكسي', 'اوبر', 'بنزين', 'ميكروباص', 'مترو', 'uber', 'taxi', 'fuel', 'metro'])],
  ['subscriptions', k(['اشتراك', 'netflix', 'spotify', 'انترنت', 'subscription', 'internet'])],
  ['healthcare', k(['دوا', 'دكتور', 'صيدليه', 'علاج', 'pharmacy', 'doctor', 'medicine'])],
  ['family', k(['امي', 'ابي', 'اهلي', 'اخويا', 'اختي', 'family', 'mom', 'dad'])],
  ['shopping', k(['هدوم', 'موبايل', 'جزمه', 'shopping', 'clothes', 'shoes'])],
  ['entertainment', k(['سينما', 'العاب', 'لعبه', 'cinema', 'movie', 'game'])],
  ['bills', k(['فاتوره', 'كهربا', 'غاز', 'ميه', 'ايجار', 'bill', 'electricity', 'rent'])],
  ['salary', k(['مرتب', 'راتب', 'salary'])],
  ['freelance', k(['فريلانس', 'freelance'])],
  ['business', k(['شغل', 'مشروع', 'work', 'business', 'عميل', 'مورد', 'للمورد'])],
];

const has = (text: string, words: string[]): boolean => words.some((w) => text.includes(w));

function currencyOf(text: string): string | null {
  if (/(جنيه|ج\.?م|egp|pound|\ble\b)/.test(text)) return 'EGP';
  if (/(دولار|usd|\$|dollar)/.test(text)) return 'USD';
  return null;
}

/** Exact decimal-string multiplication by 10^pow (no floats). "0.25" x 10^3 -> "250". */
function scaleDec(amount: string, pow: number): string {
  const [i = '0', f = ''] = amount.split('.');
  const fp = f.padEnd(pow, '0');
  const intPart = (i + fp.slice(0, pow)).replace(/^0+(?=\d)/, '');
  const rest = fp.slice(pow).replace(/0+$/, '');
  return intPart + (rest ? `.${rest}` : '');
}

// ---------- amount extraction ----------

const QTY_UNITS = new Set(k([
  'يوم', 'ايام', 'اسبوع', 'اسابيع', 'شهر', 'شهور', 'اشهر', 'سنه', 'سنين', 'ساعه', 'ساعات', 'دقيقه', 'دقايق', 'مره', 'مرات',
  'قطعه', 'قطع', 'حته', 'كيلو', 'كجم', 'لتر', 'متر', 'يوميا', 'day', 'days', 'week', 'weeks', 'month', 'months', 'year', 'years',
  'hour', 'hours', 'minutes', 'times', 'kg', 'pcs',
]));
const NOT_MONEY_BEFORE = new Set(k(['الساعه', 'بعد', 'خلال', 'كل', 'لمده', 'in', 'after', 'within', 'every', 'at']));
const MULT: Record<string, number> = Object.fromEntries([
  ...k(['الف', 'الاف', 'k']).map((w) => [w, 3] as const),
  ...k(['مليون', 'million', 'm']).map((w) => [w, 6] as const),
]);

export interface AmountToken {
  /** Exact decimal string, e.g. "2000", "99.50". */
  amount: string;
  /** The number as written. */
  raw: string;
  /** true when it looks like money; false for durations, quantities, clock times. */
  isMoney: boolean;
  /** The number follows the Arabic "ب" (for/at the price of), a strong sign it is the price. */
  afterBy: boolean;
  index: number;
}

/** Finds every number in the text and classifies it. Pure and deterministic. */
export function extractAmountTokens(text: string): AmountToken[] {
  const norm = normText(text);
  const out: AmountToken[] = [];
  const re = /\d[\d,]*(?:\.\d+)?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(norm))) {
    const written = m[0].replace(/,+$/, '');
    const end = m.index + m[0].length;
    const before = norm.slice(0, m.index);
    const prevTok = before.trimEnd().split(' ').pop() ?? '';
    const nextTok = norm.slice(end).trimStart().split(' ')[0] ?? '';
    let amount = written.replace(/,/g, '');
    const pow = MULT[nextTok];
    if (pow !== undefined) amount = scaleDec(amount, pow);
    const isQty = QTY_UNITS.has(nextTok) || NOT_MONEY_BEFORE.has(prevTok) || nextTok.startsWith('%');
    out.push({ amount, raw: written, isMoney: !isQty, afterBy: /(^|\s)ب\s*$/.test(before), index: m.index });
  }
  return out;
}

/** True when `amount` really appears among the numbers in the user's own text (guards against model hallucination). */
export function isGrounded(text: string, amount: string, currency: string): boolean {
  let want: bigint;
  try {
    want = parseAmount(amount, currency).minor;
  } catch (e) {
    if (e instanceof MoneyError) return false;
    throw e;
  }
  return extractAmountTokens(text).some((t) => {
    try {
      return parseAmount(t.amount, currency).minor === want;
    } catch {
      return false;
    }
  });
}

// ---------- clause analysis ----------

const canon = (s: string): string => normText(s).replace(/(^| )ال(?=\S)/g, '$1');

interface Mention {
  name: string;
  role: 'from' | 'to' | 'none';
}

const FROM_MARK = new Set(['من', 'from']);
const TO_MARK = new Set(['الي', 'to', 'علي', 'ع', 'into']);

/** Finds known account names/aliases in the clause, understanding Arabic prefixes (ل، لل، ب) and من/إلى markers. */
function findMentions(tokens: string[], names: string[]): Mention[] {
  const found: (Mention & { pos: number })[] = [];
  const used = new Set<number>();
  const sorted = [...new Set(names)].sort((a, b) => b.length - a.length);
  for (const name of sorted) {
    const target = canon(name);
    if (!target) continue;
    const n = target.split(' ').length;
    for (let i = 0; i + n <= tokens.length; i++) {
      if (Array.from({ length: n }, (_, j) => i + j).some((x) => used.has(x))) continue;
      const first = tokens[i]!;
      const variants: { text: string; prefixRole: Mention['role'] }[] = [{ text: first, prefixRole: 'none' }];
      if (first.startsWith('لل')) variants.push({ text: first.slice(2), prefixRole: 'to' });
      if (first.startsWith('ل')) variants.push({ text: first.slice(1), prefixRole: 'to' });
      if (first.startsWith('بال')) variants.push({ text: first.slice(3), prefixRole: 'none' });
      if (first.startsWith('ب')) variants.push({ text: first.slice(1), prefixRole: 'none' });
      for (const v of variants) {
        if (canon([v.text, ...tokens.slice(i + 1, i + n)].join(' ')) !== target) continue;
        const prev = tokens[i - 1] ?? '';
        const role: Mention['role'] = FROM_MARK.has(prev) ? 'from' : TO_MARK.has(prev) ? 'to' : v.prefixRole;
        found.push({ name, role, pos: i });
        for (let j = 0; j < n; j++) used.add(i + j);
        break;
      }
    }
  }
  return found.sort((a, b) => a.pos - b.pos);
}

type Verb = 'income' | 'expense' | 'transfer' | 'withdraw';

function verbOf(norm: string): Verb | null {
  // Order matters: income phrases first, then withdraw/transfer (never "expense"), then expense.
  if (has(norm, INCOME)) return 'income';
  if (has(norm, WITHDRAW)) return 'withdraw';
  if (has(norm, TRANSFER)) return 'transfer';
  if (has(norm, EXPENSE)) return 'expense';
  return null;
}

const HARD_BREAK = /[،؛;\n]|,(?!\d)|\.(?!\d)/;
const CONJ = new Set(k(['و', 'لكن', 'بس', 'ثم', 'وبعدين', 'بعدين', 'but', 'then']));
const VERB_WORDS = [...EXPENSE, ...INCOME, ...TRANSFER, ...WITHDRAW].filter((w) => !w.includes(' '));

/** Does this token start a new clause? Standalone "و"/"لكن"/..., or a verb glued to "و" (واشتريت، وبعت). */
function startsClause(rawTok: string, nextRawTok: string | undefined): boolean {
  const n = normText(rawTok);
  if (CONJ.has(n)) return true;
  if (n === 'and' && nextRawTok && VERB_WORDS.includes(normText(nextRawTok))) return true;
  return n.length > 2 && n.startsWith('و') && VERB_WORDS.includes(n.slice(1));
}

function splitClauses(raw: string): string[] {
  const clauses: string[] = [];
  for (const seg of raw.split(HARD_BREAK)) {
    const toks = seg.split(/\s+/).filter(Boolean);
    let cur: string[] = [];
    toks.forEach((t, i) => {
      if (cur.length > 0 && startsClause(t, toks[i + 1])) {
        clauses.push(cur.join(' '));
        cur = [];
      }
      cur.push(t);
    });
    if (cur.length) clauses.push(cur.join(' '));
  }
  return clauses;
}

interface Clause {
  raw: string;
  norm: string;
  nums: AmountToken[]; // money only
  verb: Verb | null;
  statement: boolean;
}

function analyse(raw: string): Clause {
  // a clause that starts with a glued "و" + verb ("واشتريت") has that "و" removed so the verb is recognised
  const stripped = raw.replace(/^و(?=\S)/, (m, off: number) => (VERB_WORDS.includes(normText(raw.slice(1).split(/\s+/)[0] ?? '')) ? '' : m));
  const norm = normText(stripped);
  const verb = verbOf(norm);
  return {
    raw: stripped.trim(),
    norm,
    nums: extractAmountTokens(stripped).filter((t) => t.isMoney),
    verb,
    statement: verb === null && has(norm, STATEMENT),
  };
}

/** The amount that most likely belongs to the transaction. Only a DEFAULT for the proposal: ambiguity is still flagged. */
function bestAmount(nums: AmountToken[]): AmountToken {
  return nums.find((n) => n.afterBy) ?? nums[0]!;
}

export function parseUtteranceRules(rawText: string, now: Date, accountNames: string[] = []): Intent | null {
  const text = ` ${normText(rawText)} `;
  const t = text.trim();
  if (!t) return null;

  if (has(t, UNDO)) return { kind: 'reverse_last' };

  const allTokens = extractAmountTokens(rawText);
  const moneyTokens = allTokens.filter((x) => x.isMoney);
  const isQuestion = /[؟?]/.test(normalizeDigits(rawText)) || /^(هل|اقدر|ممكن|can i|should i|am i|do i)/.test(t);
  const wantsBudget = has(t, BUDGET);
  const sentenceCategory = CATEGORIES.find(([, words]) => has(text, words))?.[0] ?? null;
  const currency = currencyOf(text);

  if (moneyTokens.length === 0 || isQuestion) {
    if (wantsBudget) return { kind: 'query', topic: 'budget', text: rawText };
    if (has(t, BAL_Q)) return { kind: 'query', topic: 'balance', text: rawText };
    if (has(t, SPEND_Q)) return { kind: 'query', topic: 'spending', text: rawText };
    if (isQuestion) return { kind: 'query', topic: 'other', text: rawText };
    return null;
  }

  if (wantsBudget) {
    // a budget needs exactly one amount; with several we do not guess which one is the limit
    if (moneyTokens.length !== 1) return null;
    return { kind: 'set_budget', category: sentenceCategory, amount: moneyTokens[0]!.amount, currency };
  }

  let occurredAt: string | null = null;
  if (/(امبارح|yesterday)/.test(t)) occurredAt = new Date(now.getTime() - 86_400_000).toISOString();

  const clauses = splitClauses(rawText).map(analyse);
  const txClauses = clauses.filter((c) => c.verb !== null && c.nums.length > 0);
  if (txClauses.length === 0) return null; // numbers but no money verb: not a transaction we understand

  const statements = clauses.filter((c) => c.statement && c.nums.length > 0);
  const orphans = clauses.filter((c) => c.verb === null && !c.statement && c.nums.length > 0);
  const notes: string[] = statements.map((c) => `«${c.raw}»: اعتبرتها معلومة عن رصيدك، مش معاملة، وماسجلتهاش.`);
  const multiAmount = moneyTokens.length > 1;
  const multiTx = txClauses.length > 1;

  const parts: RecordIntent[] = txClauses.map((c, idx) => {
    const flags: RiskFlag[] = [];
    if (multiAmount) flags.push('MULTI_AMOUNT');
    if (multiTx) flags.push('MULTI_TX');

    // Candidates = this clause's own amounts, plus orphan amounts (numbers we could not attach to any verb).
    let candidates = c.nums.map((n) => n.amount);
    if (orphans.length > 0 && idx === txClauses.length - 1) candidates = [...candidates, ...orphans.flatMap((o) => o.nums.map((n) => n.amount))];
    const distinct = [...new Set(candidates)];
    if (c.nums.length > 1 || (orphans.length > 0 && idx === txClauses.length - 1)) flags.push('AMBIGUOUS_AMOUNT');

    const tokens = c.norm.split(' ');
    const mentions = findMentions(tokens, accountNames);
    const fromM = mentions.find((m) => m.role === 'from');
    const toM = mentions.find((m) => m.role === 'to');
    const anyM = mentions[0];
    const category = CATEGORIES.find(([, words]) => has(` ${c.norm} `, words))?.[0] ?? (multiTx ? null : sentenceCategory);
    const description = multiTx ? c.raw : rawText.trim();
    const base = { kind: 'record' as const, amount: bestAmount(c.nums).amount, currency, description, occurredAt, amountCandidates: distinct, flags, notes: idx === 0 ? notes : [] };

    switch (c.verb!) {
      case 'income':
        return { ...base, txType: 'income', account: (toM ?? anyM)?.name ?? null, toAccount: null, category };
      case 'withdraw': {
        const from = fromM ?? mentions.find((m) => m !== toM) ?? null;
        const to = toM ?? mentions.find((m) => m !== from) ?? null;
        return { ...base, txType: 'transfer', account: from?.name ?? null, toAccount: to?.name ?? 'كاش', category: null };
      }
      case 'transfer': {
        const from = fromM ?? mentions.find((m) => m !== toM) ?? null;
        const to = toM ?? mentions.find((m) => m !== from) ?? null;
        return { ...base, txType: 'transfer', account: from?.name ?? null, toAccount: to?.name ?? null, category: null };
      }
      case 'expense':
        return { ...base, txType: 'expense', account: (fromM ?? anyM)?.name ?? null, toAccount: null, category };
    }
  });

  if (parts.length === 1) return parts[0]!;
  const flags: RiskFlag[] = ['MULTI_TX'];
  if (multiAmount) flags.push('MULTI_AMOUNT');
  return { kind: 'batch', parts, notes, flags };
}
