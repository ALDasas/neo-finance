/**
 * Chat orchestrator. Order of operations:
 * 1. extract intent (optional LLM, else local rules)  2. validate  3. confirm if risky/ambiguous
 * 4. engine posts atomically  5. reply is built ONLY from verified engine results.
 * A reply never says "recorded" unless Ledger.post succeeded.
 */
import { type Ledger, type PostInput, type Transaction, LedgerError } from '../engine/ledger.ts';
import { type Money, MoneyError, formatMoney, money, parseAmount } from '../engine/money.ts';
import { type Clarification, type Intent, type Lang, IntentError, parseIntent, resolveIntent } from '../ai/intent.ts';
import { type LlmProvider } from '../ai/provider.ts';
import { parseUtteranceRules } from '../ai/rules.ts';

type RecordIntent = Extract<Intent, { kind: 'record' }>;

export type Pending =
  | { kind: 'clarify'; intent: RecordIntent; field: Clarification['field'] }
  | { kind: 'confirm'; action: 'post'; input: PostInput }
  | { kind: 'confirm'; action: 'undo'; txId: string };

export interface BudgetPort {
  set(category: string, amount: Money, lang: Lang): string;
  status(lang: Lang): string;
}

export interface ChatResult {
  kind: 'recorded' | 'reversed' | 'clarify' | 'confirm' | 'cancelled' | 'answer' | 'invalid' | 'unsupported';
  reply: string;
  tx?: Transaction;
  pending?: Pending;
  via?: 'llm' | 'rules';
}

export interface HandleOptions {
  provider?: LlmProvider;
  now?: Date;
  pending?: Pending;
  /** Stable id from the client; makes offline retries safe (no double-posting). */
  messageId?: string;
  defaultAccountId?: string;
  defaultCurrency?: string;
  timeZoneOffsetMinutes?: number;
  budgets?: BudgetPort;
  /** Ask before recording amounts at/above this (minor units of defaultCurrency). Default 5,000.00. */
  confirmAboveMinor?: bigint;
  /** Ask before spending/moving this share (percent) or more of the source account's balance. Default 80. */
  confirmShareOfBalancePct?: bigint;
}

const CAT_AR: Record<string, string> = {
  food: 'أكل', transport: 'مواصلات', subscriptions: 'اشتراكات', healthcare: 'صحة', family: 'عائلة',
  shopping: 'تسوق', entertainment: 'ترفيه', bills: 'فواتير', salary: 'مرتب', freelance: 'فريلانس', business: 'شغل',
  uncategorized: 'غير مصنف', other_income: 'دخل آخر',
};
export const catLabel = (c: string | null, lang: Lang): string => {
  const key = c ?? 'uncategorized';
  return lang === 'ar' ? (CAT_AR[key] ?? key) : key.replace(/_/g, ' ');
};

const detectLang = (s: string): Lang => (/[؀-ۿ]/.test(s) ? 'ar' : 'en');

const YES = ['نعم', 'ايوه', 'ايوا', 'اه', 'أه', 'اها', 'تمام', 'اكد', 'أكد', 'موافق', 'yes', 'y', 'ok', 'okay', 'confirm', 'sure'];
const NO = ['لا', 'لأ', 'الغاء', 'إلغاء', 'الغي', 'ألغ', 'cancel', 'no', 'n', 'stop'];
const answerOf = (text: string): 'yes' | 'no' | null => {
  const w = text.trim().toLowerCase().replace(/[.!؟?،]/g, '');
  if (YES.includes(w)) return 'yes';
  if (NO.includes(w)) return 'no';
  return null;
};

export async function handleMessage(ledger: Ledger, text: string, opts: HandleOptions = {}): Promise<ChatResult> {
  const now = opts.now ?? new Date();
  const lang = detectLang(text);
  const currency = opts.defaultCurrency ?? 'EGP';

  // 0a) Answer to a confirmation question.
  if (opts.pending?.kind === 'confirm') {
    const a = answerOf(text);
    if (a === 'no') {
      return { kind: 'cancelled', reply: lang === 'ar' ? 'تمام، لغيت العملية ومسجلتش حاجة.' : 'Cancelled. Nothing was recorded.' };
    }
    if (a === 'yes') return executeConfirmed(ledger, opts.pending, lang);
    // anything else = a new message; the old question is dropped
  }

  // 0b) Continue a pending clarification if the answer fits it.
  let intent: Intent | null = null;
  let via: 'llm' | 'rules' | undefined;
  if (opts.pending?.kind === 'clarify') {
    const filled = fillPending(ledger, opts.pending, text);
    if (filled) {
      intent = filled;
      via = 'rules';
    }
  }

  // 1) Extract intent.
  if (!intent) {
    if (opts.provider) {
      try {
        const raw = await opts.provider.extractIntent({
          text, now: now.toISOString(), lang,
          accounts: ledger.listAccounts().map((a) => ({ name: a.name, kind: a.kind, currency: a.currency })),
        });
        intent = parseIntent(raw);
        via = 'llm';
      } catch (e) {
        if (!(e instanceof IntentError) && !(e instanceof Error)) throw e;
        intent = null; // provider down or malformed output → local rules
      }
    }
    if (!intent) {
      const names = ledger.listAccounts().flatMap((a) => [a.name, ...a.aliases]);
      intent = parseUtteranceRules(text, now, names);
      if (intent) via = 'rules';
    }
  }
  if (!intent || intent.kind === 'other') {
    return {
      kind: 'unsupported', via,
      reply: lang === 'ar'
        ? 'مفهمتش الرسالة. جرّب مثلاً: "صرفت 120 أكل"، "دخل لي 2000 جنيه"، "حوّلت 300 من الكاش للمحفظة"، أو "رصيدي كام؟".'
        : 'I did not understand that. Try: "spent 120 on food", "received 2000", "moved 300 from cash to wallet".',
    };
  }

  switch (intent.kind) {
    case 'reverse_last': {
      const last = ledger.lastReversible();
      if (!last) return { kind: 'invalid', via, reply: lang === 'ar' ? 'مفيش عملية أقدر ألغيها.' : 'There is nothing to undo.' };
      return {
        kind: 'confirm', via, pending: { kind: 'confirm', action: 'undo', txId: last.id },
        reply: lang === 'ar'
          ? `هعكس آخر عملية: "${last.description || last.type}". تأكد؟ اكتب "نعم" أو "لا".`
          : `I will reverse your last entry: "${last.description || last.type}". Confirm? Reply "yes" or "no".`,
      };
    }
    case 'set_budget': {
      if (!opts.budgets) return { kind: 'unsupported', via, reply: lang === 'ar' ? 'الميزانيات مش متاحة هنا.' : 'Budgets are not available here.' };
      if (!intent.category) {
        return { kind: 'invalid', via, reply: lang === 'ar' ? 'ميزانية لأنهي تصنيف؟ مثال: "ميزانية الأكل 2000".' : 'Which category? Example: "food budget 2000".' };
      }
      try {
        const amt = parseAmount(intent.amount, intent.currency ?? currency);
        if (amt.minor <= 0n) throw new MoneyError('INVALID_AMOUNT', 'amount');
        return { kind: 'answer', via, reply: opts.budgets.set(intent.category, amt, lang) };
      } catch (e) {
        if (e instanceof MoneyError) return { kind: 'invalid', via, reply: lang === 'ar' ? 'المبلغ مش واضح.' : 'I could not read the amount.' };
        throw e;
      }
    }
    case 'query':
      return answerQuery(ledger, intent, { lang, currency, now, off: opts.timeZoneOffsetMinutes ?? 0, via, budgets: opts.budgets });
    case 'record':
      return record(ledger, intent, { lang, now, opts, via, currency });
  }
}

function executeConfirmed(ledger: Ledger, p: Extract<Pending, { kind: 'confirm' }>, lang: Lang): ChatResult {
  try {
    if (p.action === 'undo') {
      const orig = ledger.getTransaction(p.txId);
      const rev = ledger.reverse(p.txId, 'user requested undo via chat', { source: 'chat' });
      return {
        kind: 'reversed', tx: rev,
        reply: lang === 'ar'
          ? `تم عكس العملية ("${orig?.description || orig?.type}"). الأصلية فاضلة في السجل مع قيد عكسي.`
          : `Reversed "${orig?.description || orig?.type}". The original stays in your history with an offsetting entry.`,
      };
    }
    const tx = ledger.post(p.input);
    return { kind: 'recorded', tx, reply: describeTx(ledger, tx, lang) };
  } catch (e) {
    if (e instanceof LedgerError || e instanceof MoneyError) {
      return { kind: 'invalid', reply: lang === 'ar' ? ledgerErrAr(e.code, e.message) : e.message };
    }
    throw e;
  }
}

function riskReason(ledger: Ledger, input: PostInput, o: HandleOptions, currency: string): 'large' | 'most_of_balance' | null {
  if (input.type !== 'income' && input.type !== 'expense' && input.type !== 'transfer') return null;
  const amount = input.amount;
  const limit = o.confirmAboveMinor ?? 500000n;
  if (amount.currency === currency && amount.minor >= limit) return 'large';
  if (input.type === 'expense' || input.type === 'transfer') {
    const srcId = input.type === 'expense' ? input.accountId : input.fromAccountId;
    const bal = ledger.balanceOf(srcId).minor;
    const pct = o.confirmShareOfBalancePct ?? 80n;
    if (bal > 0n && amount.minor * 100n >= bal * pct) return 'most_of_balance';
  }
  return null;
}

function record(ledger: Ledger, intent: RecordIntent, c: { lang: Lang; now: Date; opts: HandleOptions; via: ChatResult['via']; currency: string }): ChatResult {
  const { lang, via } = c;
  const resolved = resolveIntent(intent, ledger, {
    lang, now: c.now, ...(c.opts.defaultAccountId ? { defaultAccountId: c.opts.defaultAccountId } : {}),
  });
  if (resolved.status === 'invalid') return { kind: 'invalid', reply: resolved.message, via };
  if (resolved.status === 'clarify') {
    const list = resolved.options.length ? `\n${resolved.options.map((o) => `• ${o}`).join('\n')}` : '';
    return { kind: 'clarify', reply: resolved.question + list, pending: { kind: 'clarify', intent, field: resolved.field }, via };
  }
  const input: PostInput = c.opts.messageId ? { ...resolved.input, idempotencyKey: `chat:${c.opts.messageId}` } : resolved.input;
  try {
    ledger.validate(input); // surface funds/currency errors BEFORE asking the user to confirm anything
  } catch (e) {
    if (e instanceof LedgerError || e instanceof MoneyError) {
      return { kind: 'invalid', reply: lang === 'ar' ? ledgerErrAr(e.code, e.message) : e.message, via };
    }
    throw e;
  }
  const risk = riskReason(ledger, input, c.opts, c.currency);
  if (risk) {
    return { kind: 'confirm', via, pending: { kind: 'confirm', action: 'post', input }, reply: confirmText(ledger, input, risk, lang) };
  }
  return { ...executeConfirmed(ledger, { kind: 'confirm', action: 'post', input }, lang), via };
}

function confirmText(ledger: Ledger, input: PostInput, risk: 'large' | 'most_of_balance', lang: Lang): string {
  if (input.type !== 'income' && input.type !== 'expense' && input.type !== 'transfer') return '';
  const amt = formatMoney(input.amount, { lang });
  const what = input.type === 'income' ? (lang === 'ar' ? 'دخل' : 'income') : input.type === 'expense' ? (lang === 'ar' ? 'مصروف' : 'an expense') : (lang === 'ar' ? 'تحويل' : 'a transfer');
  const src = input.type === 'income' ? input.accountId : input.type === 'expense' ? input.accountId : input.fromAccountId;
  const name = ledger.getAccount(src).name;
  const bal = formatMoney(ledger.balanceOf(src), { lang });
  const why = risk === 'large'
    ? (lang === 'ar' ? 'المبلغ كبير' : 'This is a large amount')
    : (lang === 'ar' ? 'المبلغ ده معظم رصيد الحساب' : 'This is most of the account balance');
  return lang === 'ar'
    ? `${why}. هتسجل ${what} ${amt} (الحساب: ${name}، رصيده الحالي ${bal}). تأكد؟ اكتب "نعم" أو "لا".`
    : `${why}. Record ${what} of ${amt} (account: ${name}, balance ${bal})? Reply "yes" or "no".`;
}

function ledgerErrAr(code: string, fallback: string): string {
  switch (code) {
    case 'INSUFFICIENT_FUNDS': return 'الرصيد في الحساب ده مش كفاية، ومسجلتش حاجة. لو رصيدك الفعلي أعلى، سجّل الدخل أو عدّل الرصيد الأول.';
    case 'OVERPAYMENT': return 'المبلغ أكبر من المتبقي على الدين ده، ومسجلتش حاجة.';
    case 'SAME_ACCOUNT': return 'مينفعش التحويل يكون لنفس الحساب.';
    case 'CURRENCY_MISMATCH': return 'العملة مش مطابقة لعملة الحساب، ومسجلتش حاجة.';
    default: return fallback;
  }
}

export function describeTx(ledger: Ledger, tx: Transaction, lang: Lang): string {
  const p0 = tx.postings[0]!;
  const acct = ledger.getAccount(p0.accountId);
  const amount = formatMoney(money(p0.amountMinor < 0n ? -p0.amountMinor : p0.amountMinor, acct.currency), { lang });
  const bal = formatMoney(ledger.balanceOf(acct.id), { lang });
  const ar = lang === 'ar';
  switch (tx.type) {
    case 'income':
      return ar
        ? `تم تسجيل ${amount} كدخل.\nالتصنيف: ${catLabel(tx.category, lang)}\nالحساب: ${acct.name}\nرصيد الحساب الآن: ${bal}`
        : `Recorded ${amount} as income.\nCategory: ${catLabel(tx.category, lang)}\nAccount: ${acct.name}\nAccount balance now: ${bal}`;
    case 'expense':
      return ar
        ? `تم تسجيل مصروف بقيمة ${amount}.\nالتصنيف: ${catLabel(tx.category, lang)}\nالحساب: ${acct.name}\nرصيد الحساب الآن: ${bal}`
        : `Recorded an expense of ${amount}.\nCategory: ${catLabel(tx.category, lang)}\nAccount: ${acct.name}\nAccount balance now: ${bal}`;
    case 'transfer': {
      const to = ledger.getAccount(tx.postings[1]!.accountId);
      const toBal = formatMoney(ledger.balanceOf(to.id), { lang });
      return ar
        ? `تم تحويل ${amount} من ${acct.name} إلى ${to.name}.\nالتحويل مش بيتحسب دخل ولا مصروف.\n${acct.name}: ${bal}\n${to.name}: ${toBal}`
        : `Moved ${amount} from ${acct.name} to ${to.name}.\nTransfers are not counted as income or spending.\n${acct.name}: ${bal}\n${to.name}: ${toBal}`;
    }
    default:
      return tx.description;
  }
}

function answerQuery(
  ledger: Ledger,
  intent: Extract<Intent, { kind: 'query' }>,
  c: { lang: Lang; currency: string; now: Date; off: number; via: ChatResult['via']; budgets: BudgetPort | undefined },
): ChatResult {
  const { lang, via } = c;
  const ar = lang === 'ar';
  if (intent.topic === 'balance') {
    const rows = ledger.balances().filter((r) => !r.account.archived);
    if (rows.length === 0) return { kind: 'invalid', via, reply: ar ? 'مفيش حسابات لسه.' : 'No accounts yet.' };
    const lines = rows.map((r) => `${r.account.name}: ${formatMoney(r.balance, { lang })}`);
    const nw = ledger.netWorth(c.currency);
    const tail = [
      `${ar ? 'السيولة المتاحة' : 'Available cash'}: ${formatMoney(ledger.liquid(c.currency), { lang })}`,
      `${ar ? 'صافي الثروة' : 'Net worth'}: ${formatMoney(nw.net, { lang })}`,
      ...(nw.excluded.length ? [ar ? 'ملحوظة: فيه حسابات بعملات تانية مش محسوبة لأن مفيش سعر صرف.' : 'Note: accounts in other currencies are excluded (no exchange rate given).'] : []),
    ];
    return { kind: 'answer', via, reply: [...lines, '', ...tail].join('\n') };
  }
  if (intent.topic === 'spending') {
    const l = new Date(c.now.getTime() + c.off * 60_000);
    const startLocal = Date.UTC(l.getUTCFullYear(), l.getUTCMonth(), 1);
    const from = new Date(startLocal - c.off * 60_000).toISOString();
    const s = ledger.summarize(c.currency, { from, to: c.now.toISOString() });
    if (s.count === 0) return { kind: 'answer', via, reply: ar ? 'لسه مفيش معاملات متسجلة الشهر ده.' : 'No transactions recorded this month yet.' };
    const top = Object.entries(s.byCategory).filter(([, v]) => v.expense > 0n).sort((a, b) => (a[1].expense < b[1].expense ? 1 : -1))[0];
    const topLine = top ? `\n${ar ? 'أكتر تصنيف' : 'Top category'}: ${catLabel(top[0], lang)} (${formatMoney(money(top[1].expense, c.currency), { lang })})` : '';
    return {
      kind: 'answer', via,
      reply: ar
        ? `الشهر ده: دخل ${formatMoney(s.income, { lang })}، مصروف ${formatMoney(s.expense, { lang })}، الصافي ${formatMoney(s.net, { lang })}.${topLine}`
        : `This month: income ${formatMoney(s.income, { lang })}, spent ${formatMoney(s.expense, { lang })}, net ${formatMoney(s.net, { lang })}.${topLine}`,
    };
  }
  if (intent.topic === 'budget' && c.budgets) return { kind: 'answer', via, reply: c.budgets.status(lang) };
  return {
    kind: 'unsupported', via,
    reply: ar
      ? 'الفهم عندي محلي ومحدود: أقدر أسجّل معاملات، أقولك الرصيد، مصروف الشهر، وحالة الميزانيات. التحليلات التفصيلية في شاشة التقارير.'
      : 'My understanding is local and limited: I can record entries, show balances, this month\'s spending and budgets. See the Reports screen for details.',
  };
}

/** Tries to use a free-text reply as the missing piece. Returns null if it doesn't fit (treat as a new message). */
function fillPending(ledger: Ledger, pending: Extract<Pending, { kind: 'clarify' }>, text: string): RecordIntent | null {
  const answer = text.trim();
  if (!answer) return null;
  if (pending.field === 'account' || pending.field === 'toAccount') {
    const found = ledger.findAccount(answer);
    if (found.length !== 1) return null;
    return { ...pending.intent, [pending.field]: found[0]!.name };
  }
  if (pending.field === 'amount') {
    try {
      parseAmount(answer, pending.intent.currency ?? 'EGP');
      return { ...pending.intent, amount: answer };
    } catch {
      return null;
    }
  }
  return null;
}
