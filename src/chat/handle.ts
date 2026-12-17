/**
 * Chat orchestrator. Order of operations:
 * 1. extract intent (optional LLM, else local rules)  2. validate  3. confirm if risky/ambiguous
 * 4. engine posts atomically  5. reply is built ONLY from verified engine results.
 * A reply never says "recorded" unless Ledger.post succeeded.
 */
import { type Ledger, type PostInput, type Transaction, LedgerError } from '../engine/ledger.ts';
import { type Money, MoneyError, formatMoney, money, parseAmount } from '../engine/money.ts';
import { type Clarification, type Intent, type Lang, type RecordIntent, type RiskFlag, IntentError, parseIntent, resolveIntent } from '../ai/intent.ts';
import { type LlmProvider } from '../ai/provider.ts';
import { extractAmountTokens, isGrounded, normText, parseUtteranceRules } from '../ai/rules.ts';

export type Pending =
  | { kind: 'clarify'; parts: RecordIntent[]; index: number; field: Clarification['field']; options: string[]; notes: string[] }
  | { kind: 'confirm'; action: 'post'; inputs: PostInput[]; flags: RiskFlag[]; notes: string[] }
  | { kind: 'confirm'; action: 'undo'; txId: string };

export interface BudgetPort {
  set(category: string, amount: Money, lang: Lang): string;
  status(lang: Lang): string;
}

export interface ChatResult {
  kind: 'recorded' | 'reversed' | 'clarify' | 'confirm' | 'cancelled' | 'answer' | 'invalid' | 'unsupported';
  reply: string;
  tx?: Transaction;
  txs?: Transaction[];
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
  shopping: 'تسوق', entertainment: 'ترفيه', bills: 'فواتير', salary: 'مرتب', freelance: 'فريلانس', business: 'شغل', home: 'البيت',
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
    // "لا، المبلغ كان 150 مش 120": fix the proposal BEFORE anything is executed, then ask again.
    if (opts.pending.action === 'post') {
      const fixed = applyCorrection(ledger, opts.pending, text, now);
      if (fixed) return { ...confirmCard(ledger, fixed.inputs, fixed.flags, fixed.notes, { lang, now, opts }), via: 'rules' };
    }
    // anything else = a new message; the old question is dropped
  }

  // 0b) Continue a pending clarification if the answer fits it.
  let intent: Intent | null = null;
  let via: 'llm' | 'rules' | undefined;
  if (opts.pending?.kind === 'clarify') {
    const filled = fillPending(ledger, opts.pending, text, now);
    if (filled) {
      return { ...processParts(ledger, filled.parts, filled.notes, { lang, now, opts, via: 'rules', currency }) };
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
        intent = groundIntent(parseIntent(raw), text, currency);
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
      return processParts(ledger, [intent], intent.notes ?? [], { lang, now, opts, via, currency });
    case 'batch':
      return processParts(ledger, intent.parts, intent.notes, { lang, now, opts, via, currency });
  }
}

/**
 * Model output is untrusted: an amount that is not literally in the user's words is flagged UNGROUNDED
 * (we then ask which amount), and a sentence with several money amounts always gets MULTI_AMOUNT.
 */
function groundIntent(intent: Intent, text: string, currency: string): Intent {
  if (intent.kind !== 'record') return intent;
  const tokens = extractAmountTokens(text).filter((t) => t.isMoney);
  const flags: RiskFlag[] = [...(intent.flags ?? [])];
  if (!isGrounded(text, intent.amount, intent.currency ?? currency)) flags.push('UNGROUNDED_AMOUNT');
  if (tokens.length > 1) flags.push('MULTI_AMOUNT');
  return { ...intent, flags, amountCandidates: [...new Set(tokens.map((t) => t.amount))] };
}

type Ctx = { lang: Lang; now: Date; opts: HandleOptions; via: ChatResult['via']; currency: string };

/** Resolve every part to a validated PostInput (asking ONE question at a time), then decide: confirm or post. */
function processParts(ledger: Ledger, parts: RecordIntent[], notes: string[], c: Ctx): ChatResult {
  const { lang, via } = c;
  const inputs: PostInput[] = [];
  const flags = new Set<RiskFlag>();
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    const pf = part.flags ?? [];
    for (const f of pf) if (f === 'MULTI_AMOUNT') flags.add(f);
    if (pf.includes('AMBIGUOUS_AMOUNT') || pf.includes('UNGROUNDED_AMOUNT')) {
      const options = part.amountCandidates ?? [];
      const ar = lang === 'ar';
      const label = parts.length > 1 || notes.length ? ` (${part.description})` : '';
      const question = pf.includes('UNGROUNDED_AMOUNT') && options.length === 0
        ? (ar ? 'المبلغ مش واضح في رسالتك. كام المبلغ بالظبط؟' : 'The amount is not clear in your message. How much exactly?')
        : (ar ? `لقيت أكتر من مبلغ ومش هخمّن${label}. أنهي مبلغ هو مبلغ العملية؟` : `I found more than one amount and will not guess${label}. Which one is the amount of this entry?`);
      const list = options.length ? `\n${options.map((o) => `• ${o}`).join('\n')}` : '';
      return {
        kind: 'clarify', via, reply: question + list,
        pending: { kind: 'clarify', parts, index: i, field: 'amount', options, notes },
      };
    }
    const resolved = resolveIntent(part, ledger, {
      lang, now: c.now, ...(c.opts.defaultAccountId ? { defaultAccountId: c.opts.defaultAccountId } : {}),
    });
    if (resolved.status === 'invalid') return { kind: 'invalid', reply: resolved.message, via };
    if (resolved.status === 'clarify') {
      const list = resolved.options.length ? `\n${resolved.options.map((o) => `• ${o}`).join('\n')}` : '';
      return {
        kind: 'clarify', via, reply: resolved.question + list,
        pending: { kind: 'clarify', parts, index: i, field: resolved.field, options: resolved.options, notes },
      };
    }
    inputs.push(c.opts.messageId ? { ...resolved.input, idempotencyKey: `chat:${c.opts.messageId}:${i}` } : resolved.input);
  }
  try {
    ledger.postBatch(inputs, { dryRun: true }); // surface funds/currency errors BEFORE asking the user to confirm anything
  } catch (e) {
    if (e instanceof LedgerError || e instanceof MoneyError) {
      return { kind: 'invalid', reply: lang === 'ar' ? ledgerErrAr(e.code, e.message) : e.message, via };
    }
    throw e;
  }
  const flagList = [...flags];
  const reasons = assessRisk(ledger, inputs, flagList, c);
  if (reasons.length > 0 || notes.length > 0) {
    return { ...confirmCard(ledger, inputs, flagList, notes, c), via };
  }
  return { ...executeConfirmed(ledger, { kind: 'confirm', action: 'post', inputs, flags: flagList, notes }, lang), via };
}

type Reason = RiskFlag | 'MULTI_ACCOUNT' | 'LARGE' | 'MOST_OF_BALANCE' | 'DUPLICATE';

/** Central policy: anything listed here means "show a card and wait for yes". Nothing is recorded by guessing. */
function assessRisk(ledger: Ledger, inputs: PostInput[], flags: RiskFlag[], c: { now: Date; opts: HandleOptions; currency: string }): Reason[] {
  const reasons = new Set<Reason>(flags);
  if (inputs.length > 1) reasons.add('MULTI_TX');
  for (const input of inputs) {
    if (input.type !== 'income' && input.type !== 'expense' && input.type !== 'transfer') continue;
    if (input.type === 'transfer') reasons.add('MULTI_ACCOUNT');
    const limit = c.opts.confirmAboveMinor ?? 500000n;
    if (input.amount.currency === c.currency && input.amount.minor >= limit) reasons.add('LARGE');
    if (input.type === 'expense' || input.type === 'transfer') {
      const srcId = input.type === 'expense' ? input.accountId : input.fromAccountId;
      const bal = ledger.balanceOf(srcId).minor;
      const pct = c.opts.confirmShareOfBalancePct ?? 80n;
      if (bal > 0n && input.amount.minor * 100n >= bal * pct) reasons.add('MOST_OF_BALANCE');
    }
    const dups = ledger.findNearDuplicates(input, { now: c.now }).filter((t) => !input.idempotencyKey || t.idempotencyKey !== input.idempotencyKey);
    if (dups.length > 0) reasons.add('DUPLICATE');
  }
  return [...reasons];
}

const REASON_AR: Record<Reason, string> = {
  MULTI_AMOUNT: 'فيه أكتر من مبلغ في رسالتك',
  AMBIGUOUS_AMOUNT: 'مش متأكد أنهي مبلغ',
  MULTI_TX: 'الرسالة فيها أكتر من معاملة',
  UNGROUNDED_AMOUNT: 'المبلغ مش مكتوب في رسالتك',
  MULTI_ACCOUNT: 'العملية بتأثر على أكتر من حساب',
  LARGE: 'المبلغ كبير',
  MOST_OF_BALANCE: 'المبلغ ده معظم رصيد الحساب',
  DUPLICATE: 'فيه معاملة شبه دي اتسجلت من أقل من 10 دقايق، ممكن تكون تكرار',
};
const REASON_EN: Record<Reason, string> = {
  MULTI_AMOUNT: 'your message has more than one amount',
  AMBIGUOUS_AMOUNT: 'I am not sure which amount applies',
  MULTI_TX: 'your message describes more than one entry',
  UNGROUNDED_AMOUNT: 'the amount is not written in your message',
  MULTI_ACCOUNT: 'this touches more than one account',
  LARGE: 'this is a large amount',
  MOST_OF_BALANCE: 'this is most of the account balance',
  DUPLICATE: 'a similar entry was recorded in the last 10 minutes, it may be a duplicate',
};

function itemLine(ledger: Ledger, input: PostInput, lang: Lang): string {
  const ar = lang === 'ar';
  if (input.type !== 'income' && input.type !== 'expense' && input.type !== 'transfer') return input.type;
  const amt = formatMoney(input.amount, { lang });
  if (input.type === 'transfer') {
    const f = ledger.getAccount(input.fromAccountId).name;
    const t = ledger.getAccount(input.toAccountId).name;
    return ar ? `تحويل ${amt} من ${f} إلى ${t}` : `Transfer ${amt} from ${f} to ${t}`;
  }
  const acct = ledger.getAccount(input.accountId).name;
  const cat = catLabel(input.category ?? null, lang);
  const what = input.type === 'income' ? (ar ? 'دخل' : 'Income') : ar ? 'مصروف' : 'Expense';
  return ar ? `${what} ${amt} — ${cat} — ${input.type === 'income' ? 'إلى' : 'من'} ${acct}` : `${what} ${amt} — ${cat} — ${input.type === 'income' ? 'to' : 'from'} ${acct}`;
}

function confirmCard(
  ledger: Ledger, inputs: PostInput[], flags: RiskFlag[], notes: string[],
  c: { lang: Lang; now: Date; opts: HandleOptions; currency?: string },
): ChatResult {
  const { lang } = c;
  const ar = lang === 'ar';
  const reasons = assessRisk(ledger, inputs, flags, { now: c.now, opts: c.opts, currency: c.currency ?? c.opts.defaultCurrency ?? 'EGP' });
  const R = ar ? REASON_AR : REASON_EN;
  const lines = [
    ar ? 'راجع قبل التسجيل (لسه مسجلتش حاجة):' : 'Please review (nothing recorded yet):',
    ...inputs.map((i) => `• ${itemLine(ledger, i, lang)}`),
    ...(notes.length ? ['', ...notes] : []),
    ...(reasons.length ? ['', (ar ? 'سبب السؤال: ' : 'Why I am asking: ') + reasons.map((r) => R[r]).join(ar ? '، ' : '; ')] : []),
    '',
    ar ? 'اكتب "نعم" للتسجيل، "لا" للإلغاء، أو صحّح المبلغ (مثلاً: "لا، المبلغ 150 مش 120").' : 'Reply "yes" to record, "no" to cancel, or correct the amount (e.g. "no, it was 150 not 120").',
  ];
  return { kind: 'confirm', reply: lines.join('\n'), pending: { kind: 'confirm', action: 'post', inputs, flags, notes } };
}

const WRONG_MARK = new Set(['مش', 'بدل', 'بدلا', 'وليس', 'مش', 'not', 'instead']);
const CORR_START = /^(لا|لأ|لا،|no|اقصد|قصدي|المبلغ|بل|غلط)(\s|$)/;

/** "لا، المبلغ كان 150 مش 120" → swaps 120 for 150 in the proposal. Returns null when it is not a clear amount correction. */
function applyCorrection(ledger: Ledger, p: Extract<Pending, { kind: 'confirm'; action: 'post' }>, text: string, now: Date): { inputs: PostInput[]; flags: RiskFlag[]; notes: string[] } | null {
  const norm = normText(text);
  const money = extractAmountTokens(text).filter((t) => t.isMoney);
  if (money.length === 0) return null;
  const prevWord = (idx: number): string => norm.slice(0, idx).trim().split(' ').pop() ?? '';
  const wrong = money.filter((t) => WRONG_MARK.has(prevWord(t.index)));
  const right = money.filter((t) => !WRONG_MARK.has(prevWord(t.index)));
  if (right.length !== 1) return null;
  if (wrong.length > 1) return null;
  if (wrong.length === 0 && !(CORR_START.test(norm) && parseUtteranceRules(text, now, []) === null)) return null;
  const to = right[0]!.amount;
  const matches = (i: PostInput): boolean => {
    if (i.type !== 'income' && i.type !== 'expense' && i.type !== 'transfer') return false;
    if (wrong.length === 0) return true;
    try {
      return parseAmount(wrong[0]!.amount, i.amount.currency).minor === i.amount.minor;
    } catch {
      return false;
    }
  };
  const targets = p.inputs.filter(matches);
  if (targets.length !== 1) return null; // several candidates: do not guess which entry to change
  let next: PostInput[];
  try {
    next = p.inputs.map((i) => {
      if (i !== targets[0] || (i.type !== 'income' && i.type !== 'expense' && i.type !== 'transfer')) return i;
      const amount = parseAmount(to, i.amount.currency);
      if (amount.minor <= 0n) throw new MoneyError('INVALID_AMOUNT', 'amount');
      return { ...i, amount };
    });
    ledger.postBatch(next, { dryRun: true });
  } catch (e) {
    if (e instanceof MoneyError || e instanceof LedgerError) return null;
    throw e;
  }
  return { inputs: next, flags: p.flags, notes: p.notes };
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
    const txs = ledger.postBatch(p.inputs);
    const reply = txs.length === 1 ? describeTx(ledger, txs[0]!, lang) : [lang === 'ar' ? `تم تسجيل ${txs.length} معاملات:` : `Recorded ${txs.length} entries:`, ...txs.map((t) => describeTx(ledger, t, lang))].join('\n\n');
    return { kind: 'recorded', tx: txs[0]!, txs, reply };
  } catch (e) {
    if (e instanceof LedgerError || e instanceof MoneyError) {
      return { kind: 'invalid', reply: lang === 'ar' ? ledgerErrAr(e.code, e.message) : e.message };
    }
    throw e;
  }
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
function fillPending(ledger: Ledger, pending: Extract<Pending, { kind: 'clarify' }>, text: string, now: Date): { parts: RecordIntent[]; notes: string[] } | null {
  const answer = text.trim();
  if (!answer) return null;
  const part = pending.parts[pending.index]!;
  let patched: RecordIntent | null = null;
  if (pending.field === 'account' || pending.field === 'toAccount') {
    const found = ledger.findAccount(answer);
    if (found.length === 1) patched = { ...part, [pending.field]: found[0]!.name };
  } else if (pending.field === 'amount') {
    // a plain amount answer ("120", "120 جنيه"); a whole new sentence with a verb is a new message instead
    const money = extractAmountTokens(answer).filter((t) => t.isMoney);
    if (money.length === 1 && parseUtteranceRules(answer, now, []) === null) {
      const flags = (part.flags ?? []).filter((f) => f !== 'AMBIGUOUS_AMOUNT' && f !== 'UNGROUNDED_AMOUNT');
      patched = { ...part, amount: money[0]!.amount, amountCandidates: [money[0]!.amount], flags };
    }
  }
  if (!patched) return null;
  return { parts: pending.parts.map((p, i) => (i === pending.index ? patched! : p)), notes: pending.notes };
}
