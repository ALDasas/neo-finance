/**
 * The AI layer only EXTRACTS intent. It never touches balances.
 * Flow: LLM/rules -> parseIntent (validate shape) -> resolveIntent (accounts, currency,
 * clarification) -> Ledger.post (the only thing that changes money).
 */
import { type Account, type Ledger, type PostInput, isLiability } from '../engine/ledger.ts';
import { MoneyError, isSupportedCurrency, parseAmount } from '../engine/money.ts';

export type Lang = 'ar' | 'en';

/**
 * Why an interpretation must NOT be recorded silently.
 * MULTI_AMOUNT: the sentence contains more than one money amount.
 * AMBIGUOUS_AMOUNT: we cannot tell which amount belongs to the transaction (ask the user).
 * MULTI_TX: the sentence describes more than one transaction.
 * UNGROUNDED_AMOUNT: the amount does not appear in the user's own words (model output only).
 */
export type RiskFlag = 'MULTI_AMOUNT' | 'AMBIGUOUS_AMOUNT' | 'MULTI_TX' | 'UNGROUNDED_AMOUNT';

export interface RecordIntent {
  kind: 'record';
  txType: 'income' | 'expense' | 'transfer';
  amount: string;
  currency: string | null;
  account: string | null;
  toAccount: string | null;
  category: string | null;
  description: string;
  occurredAt: string | null;
  /** Every money amount found in this part's text (display + clarification options). */
  amountCandidates?: string[];
  flags?: RiskFlag[];
  /** Plain-language notes about parts of the sentence that were understood but NOT recorded (e.g. a balance statement). */
  notes?: string[];
}

export type Intent =
  | RecordIntent
  | { kind: 'batch'; parts: RecordIntent[]; notes: string[]; flags: RiskFlag[] }
  | { kind: 'reverse_last' }
  | { kind: 'set_budget'; category: string | null; amount: string; currency: string | null }
  | { kind: 'query'; topic: 'balance' | 'spending' | 'budget' | 'other'; text: string }
  | { kind: 'other'; text: string };

export class IntentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IntentError';
  }
}

const str = (v: unknown, field: string, required = false): string | null => {
  if (v === undefined || v === null || v === '') {
    if (required) throw new IntentError(`Missing field: ${field}`);
    return null;
  }
  if (typeof v !== 'string' && typeof v !== 'number') throw new IntentError(`Field ${field} must be a string`);
  return String(v);
};

/** Validates untrusted model output. Anything malformed is rejected, never "repaired" by guessing. */
export function parseIntent(raw: unknown): Intent {
  if (typeof raw !== 'object' || raw === null) throw new IntentError('Intent must be an object');
  const o = raw as Record<string, unknown>;
  switch (o.kind) {
    case 'record': {
      const txType = o.txType;
      if (txType !== 'income' && txType !== 'expense' && txType !== 'transfer') throw new IntentError('Bad txType');
      const currency = str(o.currency, 'currency');
      return {
        kind: 'record',
        txType,
        amount: str(o.amount, 'amount', true)!,
        currency: currency ? currency.toUpperCase() : null,
        account: str(o.account, 'account'),
        toAccount: str(o.toAccount, 'toAccount'),
        category: str(o.category, 'category'),
        description: str(o.description, 'description') ?? '',
        occurredAt: str(o.occurredAt, 'occurredAt'),
      };
    }
    case 'reverse_last':
      return { kind: 'reverse_last' };
    case 'set_budget': {
      const cur = str(o.currency, 'currency');
      return { kind: 'set_budget', category: str(o.category, 'category'), amount: str(o.amount, 'amount', true)!, currency: cur ? cur.toUpperCase() : null };
    }
    case 'query': {
      const topic = o.topic === 'balance' || o.topic === 'spending' || o.topic === 'budget' ? o.topic : 'other';
      return { kind: 'query', topic, text: str(o.text, 'text') ?? '' };
    }
    case 'other':
      return { kind: 'other', text: str(o.text, 'text') ?? '' };
    default:
      throw new IntentError('Unknown intent kind');
  }
}

export type Clarification = {
  status: 'clarify';
  field: 'account' | 'toAccount' | 'amount' | 'currency' | 'date';
  question: string;
  options: string[];
};
export type Resolved = { status: 'ready'; input: PostInput } | Clarification | { status: 'invalid'; message: string };

const T = {
  ar: {
    whichAccount: 'من أنهي حساب؟',
    whichFrom: 'التحويل من أنهي حساب؟',
    whichTo: 'والتحويل إلى أنهي حساب؟',
    amount: 'المبلغ مش واضح، كام المبلغ بالظبط؟',
    noAccounts: 'مفيش حسابات لسه. اعمل حساب الأول (كاش، بنك، محفظة).',
    futureDate: 'التاريخ ده في المستقبل. تقصد تاريخ تاني؟',
    sameAccount: 'مينفعش التحويل يكون لنفس الحساب.',
    currencyMismatch: (a: string, c: string) => `حساب "${a}" بعملة ${c}.`,
    positive: 'المبلغ لازم يكون أكبر من صفر.',
    unknownAccount: (n: string) => `مش لاقي حساب اسمه "${n}".`,
    badCurrency: (c: string) => `العملة ${c} مش مدعومة.`,
  },
  en: {
    whichAccount: 'Which account?',
    whichFrom: 'Transfer from which account?',
    whichTo: 'And to which account?',
    amount: "I couldn't read the amount. How much exactly?",
    noAccounts: 'No accounts yet. Create one first (cash, bank, wallet).',
    futureDate: 'That date is in the future. Did you mean a different date?',
    sameAccount: 'A transfer needs two different accounts.',
    currencyMismatch: (a: string, c: string) => `Account "${a}" holds ${c}.`,
    positive: 'Amount must be greater than zero.',
    unknownAccount: (n: string) => `I couldn't find an account called "${n}".`,
    badCurrency: (c: string) => `Currency ${c} is not supported.`,
  },
} as const;

const spendable = (a: Account): boolean => !isLiability(a.kind);

/**
 * Turns a record-intent into a validated PostInput, or asks ONE short question.
 * An omitted account is only auto-filled when exactly one candidate exists; otherwise we ask.
 */
export function resolveIntent(
  intent: Extract<Intent, { kind: 'record' }>,
  ledger: Ledger,
  ctx: { lang: Lang; now: Date; defaultAccountId?: string; source?: 'chat' | 'manual' },
): Resolved {
  const t = T[ctx.lang];
  const accounts = ledger.listAccounts();
  if (accounts.length === 0) return { status: 'invalid', message: t.noAccounts };

  const pick = (name: string | null, field: 'account' | 'toAccount', question: string, exclude?: string): Account | Clarification | { status: 'invalid'; message: string } => {
    if (name) {
      const found = ledger.findAccount(name);
      if (found.length === 1) return found[0]!;
      if (found.length === 0) {
        const opts = (field === 'account' && intent.txType === 'expense' ? accounts : accounts.filter(spendable)).map((a) => a.name);
        return { status: 'clarify', field, question: t.unknownAccount(name), options: opts };
      }
    }
    let candidates = accounts.filter(spendable);
    if (field === 'account' && intent.txType === 'expense') candidates = accounts; // expenses may charge a debt account
    if (exclude) candidates = candidates.filter((a) => a.id !== exclude);
    if (!name && ctx.defaultAccountId && field === 'account') {
      const d = candidates.find((a) => a.id === ctx.defaultAccountId);
      if (d) return d;
    }
    if (!name && candidates.length === 1) return candidates[0]!;
    return { status: 'clarify', field, question, options: candidates.map((a) => a.name) };
  };

  let from: Account;
  let to: Account | undefined;
  if (intent.txType === 'transfer') {
    const f = pick(intent.account, 'account', t.whichFrom);
    if ('status' in f) return f;
    from = f;
    const g = pick(intent.toAccount, 'toAccount', t.whichTo, from.id);
    if ('status' in g) return g;
    to = g;
    if (to.id === from.id) return { status: 'invalid', message: t.sameAccount };
  } else {
    const f = pick(intent.account, 'account', t.whichAccount);
    if ('status' in f) return f;
    from = f;
  }

  const currency = intent.currency ?? from.currency;
  if (!isSupportedCurrency(currency)) return { status: 'invalid', message: t.badCurrency(currency) };
  if (currency !== from.currency) return { status: 'invalid', message: t.currencyMismatch(from.name, from.currency) };

  let amount;
  try {
    amount = parseAmount(intent.amount, currency);
  } catch (e) {
    if (e instanceof MoneyError) return { status: 'clarify', field: 'amount', question: t.amount, options: [] };
    throw e;
  }
  if (amount.minor <= 0n) return { status: 'invalid', message: t.positive };

  let occurredAt = ctx.now.toISOString();
  if (intent.occurredAt) {
    const ms = Date.parse(intent.occurredAt);
    if (Number.isNaN(ms)) return { status: 'clarify', field: 'date', question: t.futureDate, options: [] };
    if (ms > ctx.now.getTime() + 86_400_000) return { status: 'clarify', field: 'date', question: t.futureDate, options: [] };
    occurredAt = new Date(ms).toISOString();
  }

  const meta = {
    description: intent.description,
    occurredAt,
    source: ctx.source ?? 'chat',
    ...(intent.category ? { category: intent.category } : {}),
  };

  if (intent.txType === 'transfer') {
    if (to!.currency !== from.currency) {
      return { status: 'invalid', message: `${from.currency}→${to!.currency} transfers need the received amount; use the manual transfer form.` };
    }
    return { status: 'ready', input: { type: 'transfer', fromAccountId: from.id, toAccountId: to!.id, amount, ...meta } };
  }
  return { status: 'ready', input: { type: intent.txType, accountId: from.id, amount, ...meta } };
}
