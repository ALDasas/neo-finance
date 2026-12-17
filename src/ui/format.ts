import { type Money, formatMoney } from '../engine/money.ts';

/** Money for display. The number is wrapped in a bidi isolate so "-5.00" keeps its minus on the correct side in Arabic text. */
export function fmt(m: Money): string {
  const s = formatMoney(m, { lang: 'ar' });
  const i = s.lastIndexOf(' ');
  return `⁦${s.slice(0, i)}⁩${s.slice(i)}`;
}

const p2 = (n: number) => String(n).padStart(2, '0');
export function fmtDate(iso: string): string {
  const d = new Date(iso);
  return `${p2(d.getDate())}/${p2(d.getMonth() + 1)}/${d.getFullYear()}`;
}
export function fmtDateTime(iso: string): string {
  const d = new Date(iso);
  return `${fmtDate(iso)}  ${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

export const KIND_AR: Record<string, string> = {
  cash: 'كاش', bank: 'حساب بنكي', wallet: 'محفظة إلكترونية', crypto: 'عملات رقمية', other_asset: 'أصل آخر',
  loan: 'قرض', debt: 'دين', installment: 'قسط',
};
export const TYPE_AR: Record<string, string> = {
  income: 'دخل', expense: 'مصروف', transfer: 'تحويل', adjustment: 'تسوية رصيد', reversal: 'عكس عملية', opening_balance: 'رصيد افتتاحي',
};
export const EXPENSE_CATS = ['food', 'transport', 'bills', 'subscriptions', 'healthcare', 'family', 'shopping', 'entertainment', 'business', 'home', 'uncategorized'];
export const INCOME_CATS = ['salary', 'freelance', 'business', 'other_income'];
