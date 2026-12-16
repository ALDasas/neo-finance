/**
 * NEO's local language understanding: deterministic keyword + pattern rules for Egyptian Arabic,
 * Arabic and English. This is NOT generative AI. It understands a fixed set of everyday phrasings
 * (record income/expense/transfer, undo, budgets, balance/spending questions) and returns null when unsure,
 * so the app asks the user instead of guessing.
 */
import { normalizeDigits } from '../engine/money.ts';
import type { Intent } from './intent.ts';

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
const INCOME = k(['دخل لي', 'دخللي', 'دخل ليا', 'دخلي', 'جالي', 'جاني', 'وصلني', 'استلمت', 'قبضت', 'اتحول لي', 'اتحولي', 'received', 'earned', 'got paid', 'income']);
const TRANSFER = k(['حولت', 'حول', 'نقلت', 'transfer', 'transferred', 'moved']);
const WITHDRAW = k(['سحبت', 'withdrew', 'withdraw']);
const UNDO = k(['امسح اخر', 'الغي اخر', 'الغاء اخر', 'ارجع اخر', 'undo', 'delete last', 'cancel last', 'reverse last']);
const BAL_Q = k(['رصيد', 'معايا كام', 'فلوسي كام', 'balance', 'how much do i have']);
const SPEND_Q = k(['صرفت كتير', 'فلوسي راحت', 'صرفت كام', 'how much did i spend', 'where did my money']);
const BUDGET = k(['ميزانيه', 'ميزانية', 'budget']);

export const CATEGORIES: [string, string[]][] = [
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
  ['business', k(['شغل', 'مشروع', 'work', 'business'])],
];

const has = (text: string, words: string[]): boolean => words.some((w) => text.includes(w));

function currencyOf(text: string): string | null {
  if (/(جنيه|ج\.?م|egp|pound|\ble\b)/.test(text)) return 'EGP';
  if (/(دولار|usd|\$|dollar)/.test(text)) return 'USD';
  return null;
}

/** "2 الف" / "1.5 الف" → "2000" / "1500" using string arithmetic (no floats). */
function thousand(amount: string): string {
  const [i = '0', f = ''] = amount.replace(/,/g, '').split('.');
  const fp = f.padEnd(3, '0');
  const rest = fp.slice(3).replace(/0+$/, '');
  return String(BigInt(i + fp.slice(0, 3))) + (rest ? `.${rest}` : '');
}

const canon = (s: string): string => normText(s).replace(/(^| )ال(?=\S)/g, '$1');

interface Mention {
  name: string;
  role: 'from' | 'to' | 'none';
}

const FROM_MARK = new Set(['من', 'from']);
const TO_MARK = new Set(['الي', 'to', 'علي', 'ع', 'into']);

/** Finds known account names/aliases in the sentence, understanding Arabic prefixes (ل، لل، ب) and من/إلى markers. */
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

export function parseUtteranceRules(rawText: string, now: Date, accountNames: string[] = []): Intent | null {
  const text = ` ${normText(rawText)} `;
  const t = text.trim();
  if (!t) return null;

  if (has(t, UNDO)) return { kind: 'reverse_last' };

  const numMatch = /\d[\d,]*(?:\.\d+)?/.exec(t);
  const isQuestion = /[؟?]/.test(normalizeDigits(rawText)) || /^(هل|اقدر|ممكن|can i|should i|am i|do i)/.test(t);
  const wantsBudget = has(t, BUDGET);
  const category = CATEGORIES.find(([, words]) => has(text, words))?.[0] ?? null;
  const currency = currencyOf(text);

  if (!numMatch || isQuestion) {
    if (wantsBudget) return { kind: 'query', topic: 'budget', text: rawText };
    if (has(t, BAL_Q)) return { kind: 'query', topic: 'balance', text: rawText };
    if (has(t, SPEND_Q)) return { kind: 'query', topic: 'spending', text: rawText };
    if (isQuestion) return { kind: 'query', topic: 'other', text: rawText };
    return null;
  }

  let amount = numMatch[0].replace(/,/g, '');
  if (new RegExp(`^ ?(الف|k)( |$)`).test(t.slice(numMatch.index + numMatch[0].length))) amount = thousand(amount);

  if (wantsBudget) return { kind: 'set_budget', category, amount, currency };

  const description = rawText.trim();
  let occurredAt: string | null = null;
  if (/(امبارح|yesterday)/.test(t)) occurredAt = new Date(now.getTime() - 86_400_000).toISOString();

  const mentions = findMentions(t.split(' '), accountNames);
  const fromM = mentions.find((m) => m.role === 'from');
  const toM = mentions.find((m) => m.role === 'to');
  const anyM = mentions[0];

  // Order matters: income phrases first, then withdraw/transfer (never "expense"), then expense.
  if (has(t, INCOME)) {
    return { kind: 'record', txType: 'income', amount, currency, account: (toM ?? anyM)?.name ?? null, toAccount: null, category, description, occurredAt };
  }
  if (has(t, WITHDRAW)) {
    const from = fromM ?? mentions.find((m) => m !== toM) ?? null;
    const to = toM ?? mentions.find((m) => m !== from) ?? null;
    return { kind: 'record', txType: 'transfer', amount, currency, account: from?.name ?? null, toAccount: to?.name ?? 'كاش', category: null, description, occurredAt };
  }
  if (has(t, TRANSFER)) {
    const from = fromM ?? mentions.find((m) => m !== toM) ?? null;
    const to = toM ?? mentions.find((m) => m !== from) ?? null;
    return { kind: 'record', txType: 'transfer', amount, currency, account: from?.name ?? null, toAccount: to?.name ?? null, category: null, description, occurredAt };
  }
  if (has(t, EXPENSE)) {
    return { kind: 'record', txType: 'expense', amount, currency, account: (fromM ?? anyM)?.name ?? null, toAccount: null, category, description, occurredAt };
  }
  return null;
}
