/**
 * NEO ledger: append-only, double-entry-lite.
 *
 * - Every transaction is a set of signed postings (bigint minor units) on accounts.
 * - Liability accounts (loan/debt/installment) carry NEGATIVE balances ("you owe").
 *   Therefore net worth = sum of all balances, and paying a loan from cash is a
 *   transfer (cash -x, loan +x) that is neither income nor expense.
 * - History is never edited. Corrections are a reversal (exact negation) plus a new tx.
 */
import { type Money, MoneyError, money, convert, scaleOf, normalizeDigits } from './money.ts';
import { uuid } from './uuid.ts';

export class LedgerError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'LedgerError';
    this.code = code;
  }
}

export type AccountKind = 'cash' | 'bank' | 'wallet' | 'crypto' | 'other_asset' | 'loan' | 'debt' | 'installment';
const LIABILITY: ReadonlySet<AccountKind> = new Set(['loan', 'debt', 'installment']);
export const isLiability = (k: AccountKind): boolean => LIABILITY.has(k);
const LIQUID: ReadonlySet<AccountKind> = new Set(['cash', 'bank', 'wallet']);

export interface Account {
  readonly id: string;
  readonly name: string;
  readonly kind: AccountKind;
  readonly currency: string;
  readonly allowNegative: boolean;
  readonly aliases: readonly string[];
  readonly archived: boolean;
}

export type LedgerEvent =
  | { kind: 'account'; account: Account }
  | { kind: 'tx'; tx: Transaction }
  | { kind: 'audit'; entry: AuditEntry };

export type TxType = 'income' | 'expense' | 'transfer' | 'adjustment' | 'reversal' | 'opening_balance';
export type TxSource = 'chat' | 'manual' | 'system';

export interface Posting {
  readonly accountId: string;
  readonly amountMinor: bigint; // in the account's currency
}

export interface Transaction {
  readonly id: string;
  readonly type: TxType;
  readonly postings: readonly Posting[];
  readonly category: string | null;
  readonly description: string;
  readonly note: string | null;
  readonly occurredAt: string; // ISO-8601
  readonly createdAt: string;
  readonly reversesId: string | null;
  readonly correctsId: string | null;
  readonly idempotencyKey: string | null;
  readonly source: TxSource;
  readonly attachment: string | null;
}

export type TxStatus = 'posted' | 'reversed';

export interface Meta {
  category?: string;
  description?: string;
  note?: string;
  occurredAt?: string;
  idempotencyKey?: string;
  source?: TxSource;
  attachment?: string;
}

export type PostInput =
  | ({ type: 'income'; accountId: string; amount: Money } & Meta)
  | ({ type: 'expense'; accountId: string; amount: Money } & Meta)
  | ({ type: 'transfer'; fromAccountId: string; toAccountId: string; amount: Money; toAmount?: Money } & Meta)
  | ({ type: 'adjustment'; accountId: string; delta: Money; reason: string } & Meta)
  | ({ type: 'opening_balance'; accountId: string; amount: Money } & Meta);

export interface AuditEntry {
  readonly seq: number;
  readonly at: string;
  readonly action: 'account_created' | 'post' | 'reverse' | 'correct';
  readonly txId: string | null;
  readonly detail: string;
}

export interface LedgerOptions {
  now?: () => Date;
  newId?: () => string;
}

export interface TxFilter {
  accountId?: string;
  type?: TxType;
  from?: string;
  to?: string;
  text?: string;
  includeReversed?: boolean;
}

export interface NetWorth {
  currency: string;
  assets: Money;
  liabilities: Money; // positive number owed
  net: Money;
  excluded: { accountId: string; currency: string; reason: string }[];
}

export interface Summary {
  currency: string;
  income: Money;
  expense: Money;
  net: Money;
  byCategory: Record<string, { income: bigint; expense: bigint }>;
  count: number;
}

/** Name matching that tolerates case, spacing, Arabic alef/yaa/taa variants and a leading "ال". */
const normName = (s: string): string =>
  normalizeDigits(s)
    .trim()
    .toLowerCase()
    .replace(/[ً-ٟـ]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/\s+/g, ' ')
    .replace(/(^| )ال(?=\S)/g, '$1');

export class Ledger {
  private accounts = new Map<string, Account>();
  private txs: Transaction[] = [];
  private txIndex = new Map<string, Transaction>();
  private reversedBy = new Map<string, string>();
  private idem = new Map<string, string>();
  private bal = new Map<string, bigint>();
  private audit: AuditEntry[] = [];
  private now: () => Date;
  private newId: () => string;
  private listeners = new Set<(e: LedgerEvent) => void>();

  constructor(opts: LedgerOptions = {}) {
    this.now = opts.now ?? (() => new Date());
    this.newId = opts.newId ?? uuid;
  }

  /** Observe every committed change (used for write-through persistence). Returns an unsubscribe fn. */
  subscribe(fn: (e: LedgerEvent) => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  private emit(e: LedgerEvent): void {
    for (const l of this.listeners) l(e);
  }

  /**
   * Rebuilds an EMPTY ledger from stored rows (order = original commit order) and verifies integrity.
   * Throws CORRUPT_DATA instead of loading a ledger whose balances can't be reproduced from its postings.
   */
  restoreFrom(data: { accounts: Account[]; transactions: Transaction[]; audit?: AuditEntry[] }): void {
    if (this.txs.length || this.accounts.size) throw new LedgerError('NOT_EMPTY', 'restoreFrom needs an empty ledger');
    for (const a of data.accounts) {
      this.accounts.set(a.id, Object.freeze({ ...a, aliases: Object.freeze([...a.aliases]) }));
      this.bal.set(a.id, 0n);
    }
    for (const t of data.transactions) {
      for (const p of t.postings) {
        if (!this.accounts.has(p.accountId)) throw new LedgerError('CORRUPT_DATA', `Transaction ${t.id} references a missing account`);
        this.bal.set(p.accountId, (this.bal.get(p.accountId) ?? 0n) + p.amountMinor);
      }
      const frozen = this.freeze(t);
      this.txs.push(frozen);
      this.txIndex.set(frozen.id, frozen);
      if (frozen.reversesId) this.reversedBy.set(frozen.reversesId, frozen.id);
      if (frozen.idempotencyKey) this.idem.set(frozen.idempotencyKey, frozen.id);
    }
    for (const e of data.audit ?? []) this.audit.push(Object.freeze({ ...e }));
    const v = this.verifyIntegrity();
    if (!v.ok) throw new LedgerError('CORRUPT_DATA', `Integrity check failed: ${v.problems.join('; ')}`);
  }

  // ---------- accounts ----------
  addAccount(input: {
    id?: string; name: string; kind: AccountKind; currency: string; allowNegative?: boolean; aliases?: string[];
  }): Account {
    scaleOf(input.currency);
    const name = input.name.trim();
    if (!name) throw new LedgerError('INVALID_ACCOUNT', 'Account name is required');
    for (const a of this.accounts.values()) {
      if (normName(a.name) === normName(name)) throw new LedgerError('DUPLICATE_ACCOUNT', `Account "${name}" already exists`);
    }
    const acct: Account = Object.freeze({
      id: input.id ?? this.newId(),
      name,
      kind: input.kind,
      currency: input.currency,
      allowNegative: input.allowNegative ?? false,
      aliases: Object.freeze([...(input.aliases ?? [])]),
      archived: false,
    });
    this.accounts.set(acct.id, acct);
    this.bal.set(acct.id, 0n);
    this.emit({ kind: 'account', account: acct });
    this.log('account_created', null, `${acct.name} (${acct.kind}, ${acct.currency})`);
    return acct;
  }

  /** Rename / change aliases / overdraft flag. Currency and kind are fixed once money has moved. */
  updateAccount(id: string, patch: { name?: string; aliases?: string[]; allowNegative?: boolean }): Account {
    const a = this.getAccount(id);
    const name = patch.name?.trim() ?? a.name;
    if (!name) throw new LedgerError('INVALID_ACCOUNT', 'Account name is required');
    for (const o of this.accounts.values()) {
      if (o.id !== id && normName(o.name) === normName(name)) throw new LedgerError('DUPLICATE_ACCOUNT', `Account "${name}" already exists`);
    }
    const next: Account = Object.freeze({
      ...a, name,
      aliases: Object.freeze([...(patch.aliases ?? a.aliases)]),
      allowNegative: patch.allowNegative ?? a.allowNegative,
    });
    this.accounts.set(id, next);
    this.emit({ kind: 'account', account: next });
    return next;
  }

  /** Archiving hides an account from lists; it must hold exactly zero so no money disappears from view. */
  archiveAccount(id: string): Account {
    const a = this.getAccount(id);
    if ((this.bal.get(id) ?? 0n) !== 0n) throw new LedgerError('NONZERO_BALANCE', 'Move or settle the balance before archiving this account');
    const next: Account = Object.freeze({ ...a, archived: true });
    this.accounts.set(id, next);
    this.emit({ kind: 'account', account: next });
    return next;
  }

  getAccount(id: string): Account {
    const a = this.accounts.get(id);
    if (!a) throw new LedgerError('ACCOUNT_NOT_FOUND', `Unknown account: ${id}`);
    return a;
  }

  listAccounts(opts: { includeArchived?: boolean } = {}): Account[] {
    return [...this.accounts.values()].filter((a) => opts.includeArchived || !a.archived);
  }

  /** Finds an account by name or alias (case/space-insensitive). */
  findAccount(query: string): Account[] {
    const q = normName(query);
    return this.listAccounts().filter(
      (a) => normName(a.name) === q || a.aliases.some((x) => normName(x) === q),
    );
  }

  // ---------- posting ----------
  /** Runs every rule that post() would run, without committing. Throws LedgerError/MoneyError if the input is invalid. */
  validate(input: PostInput): Transaction {
    return this.build(input, this.bal);
  }

  post(input: PostInput): Transaction {
    const key = input.idempotencyKey;
    if (key) {
      const existing = this.idem.get(key);
      if (existing) return this.mustGet(existing);
    }
    const tx = this.build(input, this.bal);
    this.commit(tx, 'post', `${tx.type} ${tx.description}`.trim());
    return tx;
  }

  /** Reverses a transaction by appending its exact negation. Always allowed (history repair must not be blocked). */
  reverse(txId: string, reason: string, meta: Meta = {}): Transaction {
    if (!reason.trim()) throw new LedgerError('REASON_REQUIRED', 'A reason is required to reverse a transaction');
    const rev = this.buildReversal(txId, reason, meta, null);
    this.commit(rev, 'reverse', `reverses ${txId}: ${reason}`);
    return rev;
  }

  /** Reverse + repost atomically. If the replacement is invalid, nothing changes. */
  correct(txId: string, replacement: PostInput, reason: string): { reversal: Transaction; replacement: Transaction } {
    if (!reason.trim()) throw new LedgerError('REASON_REQUIRED', 'A reason is required to correct a transaction');
    const rev = this.buildReversal(txId, reason, {}, txId);
    const scratch = new Map(this.bal);
    for (const p of rev.postings) scratch.set(p.accountId, (scratch.get(p.accountId) ?? 0n) + p.amountMinor);
    const next = this.build({ ...replacement, idempotencyKey: undefined }, scratch, txId);
    this.commit(rev, 'reverse', `reverses ${txId}: ${reason}`);
    this.commit(next, 'correct', `corrects ${txId}`);
    return { reversal: rev, replacement: next };
  }

  /**
   * Posts several transactions all-or-nothing: each is validated against the balances left by the previous ones,
   * and nothing is committed unless every one is valid. Per-input idempotency keys are honoured
   * (an already-posted key is returned as-is and skipped).
   */
  postBatch(inputs: PostInput[], opts: { dryRun?: boolean } = {}): Transaction[] {
    const scratch = new Map(this.bal);
    const plan: { tx: Transaction | null; existing: Transaction | null }[] = [];
    for (const input of inputs) {
      const existingId = input.idempotencyKey ? this.idem.get(input.idempotencyKey) : undefined;
      if (existingId) {
        plan.push({ tx: null, existing: this.mustGet(existingId) });
        continue;
      }
      const tx = this.build(input, scratch);
      for (const p of tx.postings) scratch.set(p.accountId, (scratch.get(p.accountId) ?? 0n) + p.amountMinor);
      plan.push({ tx, existing: null });
    }
    const out: Transaction[] = [];
    if (opts.dryRun) return plan.map((s) => (s.existing ?? s.tx)!);
    for (const step of plan) {
      if (step.existing) {
        out.push(step.existing);
        continue;
      }
      this.commit(step.tx!, 'post', `${step.tx!.type} ${step.tx!.description}`.trim());
      out.push(step.tx!);
    }
    return out;
  }

  /**
   * Read-only: live (not reversed) transactions created within `windowMs` before `now` that have the same
   * type, the same postings (accounts and amounts) and the same category as `input` would produce.
   * Used to warn "this looks like something you just recorded" instead of silently recording it twice.
   */
  findNearDuplicates(input: PostInput, opts: { windowMs?: number; now?: Date } = {}): Transaction[] {
    const windowMs = opts.windowMs ?? 10 * 60_000;
    const nowMs = (opts.now ?? this.now()).getTime();
    const probe = this.build({ ...input, idempotencyKey: undefined }, this.bal);
    const key = (t: { type: string; postings: readonly Posting[]; category: string | null }): string =>
      `${t.type}|${t.category ?? ''}|${t.postings.map((p) => `${p.accountId}:${p.amountMinor}`).join(',')}`;
    const want = key(probe);
    const hits: Transaction[] = [];
    for (let i = this.txs.length - 1; i >= 0; i--) {
      const t = this.txs[i]!;
      const age = nowMs - Date.parse(t.createdAt);
      if (age > windowMs) break; // txs are in creation order; older ones cannot match
      if (this.reversedBy.has(t.id) || t.type === 'reversal') continue;
      if (key(t) === want) hits.push(t);
    }
    return hits;
  }

  // ---------- queries ----------
  getTransaction(id: string): Transaction | undefined {
    return this.txIndex.get(id);
  }

  statusOf(id: string): TxStatus {
    this.mustGet(id);
    return this.reversedBy.has(id) ? 'reversed' : 'posted';
  }

  history(): readonly Transaction[] {
    return this.txs;
  }

  auditLog(): readonly AuditEntry[] {
    return this.audit;
  }

  list(filter: TxFilter = {}): Transaction[] {
    const text = filter.text ? normName(filter.text) : null;
    return this.txs.filter((t) => {
      if (!filter.includeReversed && (this.reversedBy.has(t.id) || t.type === 'reversal')) return false;
      if (filter.type && t.type !== filter.type) return false;
      if (filter.accountId && !t.postings.some((p) => p.accountId === filter.accountId)) return false;
      if (filter.from && t.occurredAt < filter.from) return false;
      if (filter.to && t.occurredAt > filter.to) return false;
      if (text && !normName(`${t.description} ${t.category ?? ''} ${t.note ?? ''}`).includes(text)) return false;
      return true;
    });
  }

  lastReversible(): Transaction | undefined {
    for (let i = this.txs.length - 1; i >= 0; i--) {
      const t = this.txs[i]!;
      if (t.type !== 'reversal' && !this.reversedBy.has(t.id)) return t;
    }
    return undefined;
  }

  balanceOf(accountId: string): Money {
    const a = this.getAccount(accountId);
    return money(this.bal.get(accountId) ?? 0n, a.currency);
  }

  balances(): { account: Account; balance: Money }[] {
    return this.listAccounts().map((account) => ({ account, balance: this.balanceOf(account.id) }));
  }

  /** Spendable money in one currency: cash + bank + wallet. */
  liquid(currency: string): Money {
    let total = 0n;
    for (const a of this.accounts.values()) {
      if (a.currency === currency && LIQUID.has(a.kind)) total += this.bal.get(a.id) ?? 0n;
    }
    return money(total, currency);
  }

  /**
   * Net worth in `base`. Other currencies are included only when the caller supplies
   * an explicit rate (decimal string, units of base per 1 unit of that currency).
   * Accounts without a rate are listed in `excluded`, never guessed.
   */
  netWorth(base: string, rates: Record<string, string> = {}): NetWorth {
    let assets = 0n;
    let liabilities = 0n;
    const excluded: NetWorth['excluded'] = [];
    for (const a of this.accounts.values()) {
      const raw = money(this.bal.get(a.id) ?? 0n, a.currency);
      let m: Money;
      if (a.currency === base) m = raw;
      else {
        const rate = rates[a.currency];
        if (!rate) {
          excluded.push({ accountId: a.id, currency: a.currency, reason: `no ${a.currency}→${base} rate supplied` });
          continue;
        }
        m = convert(raw, base, rate);
      }
      if (isLiability(a.kind)) liabilities += -m.minor;
      else assets += m.minor;
    }
    return {
      currency: base,
      assets: money(assets, base),
      liabilities: money(liabilities, base),
      net: money(assets - liabilities, base),
      excluded,
    };
  }

  /** Income/expense for a period. Transfers, adjustments, opening balances and reversed pairs are excluded. */
  summarize(currency: string, range: { from?: string; to?: string } = {}): Summary {
    let income = 0n;
    let expense = 0n;
    let count = 0;
    const byCategory: Summary['byCategory'] = {};
    for (const t of this.txs) {
      if ((t.type !== 'income' && t.type !== 'expense') || this.reversedBy.has(t.id)) continue;
      if (range.from && t.occurredAt < range.from) continue;
      if (range.to && t.occurredAt > range.to) continue;
      const p = t.postings[0]!;
      if (this.getAccount(p.accountId).currency !== currency) continue;
      const cat = t.category ?? 'uncategorized';
      const slot = (byCategory[cat] ??= { income: 0n, expense: 0n });
      count++;
      if (t.type === 'income') {
        income += p.amountMinor;
        slot.income += p.amountMinor;
      } else {
        expense += -p.amountMinor;
        slot.expense += -p.amountMinor;
      }
    }
    return {
      currency,
      income: money(income, currency),
      expense: money(expense, currency),
      net: money(income - expense, currency),
      byCategory,
      count,
    };
  }

  /** Recompute balances from postings and verify invariants. Used by tests and a nightly job. */
  verifyIntegrity(): { ok: boolean; problems: string[] } {
    const problems: string[] = [];
    const re = new Map<string, bigint>();
    for (const t of this.txs) {
      for (const p of t.postings) re.set(p.accountId, (re.get(p.accountId) ?? 0n) + p.amountMinor);
      if (t.type === 'transfer') {
        const cur = new Set(t.postings.map((p) => this.getAccount(p.accountId).currency));
        if (cur.size === 1 && t.postings.reduce((s, p) => s + p.amountMinor, 0n) !== 0n) {
          problems.push(`transfer ${t.id} does not net to zero`);
        }
      }
      if (t.type === 'reversal') {
        const orig = t.reversesId ? this.txIndex.get(t.reversesId) : undefined;
        const ok = orig && orig.postings.length === t.postings.length &&
          orig.postings.every((p, i) => t.postings[i]!.accountId === p.accountId && t.postings[i]!.amountMinor === -p.amountMinor);
        if (!ok) problems.push(`reversal ${t.id} is not the exact negation of its original`);
      }
    }
    for (const a of this.accounts.values()) {
      if ((re.get(a.id) ?? 0n) !== (this.bal.get(a.id) ?? 0n)) problems.push(`balance drift on ${a.name}`);
    }
    return { ok: problems.length === 0, problems };
  }

  // ---------- internals ----------
  private mustGet(id: string): Transaction {
    const t = this.txIndex.get(id);
    if (!t) throw new LedgerError('TX_NOT_FOUND', `Unknown transaction: ${id}`);
    return t;
  }

  private log(action: AuditEntry['action'], txId: string | null, detail: string): void {
    const entry = Object.freeze({ seq: this.audit.length + 1, at: this.now().toISOString(), action, txId, detail });
    this.audit.push(entry);
    this.emit({ kind: 'audit', entry });
  }

  private commit(tx: Transaction, action: AuditEntry['action'], detail: string): void {
    this.txs.push(tx);
    this.txIndex.set(tx.id, tx);
    for (const p of tx.postings) this.bal.set(p.accountId, (this.bal.get(p.accountId) ?? 0n) + p.amountMinor);
    if (tx.reversesId) this.reversedBy.set(tx.reversesId, tx.id);
    if (tx.idempotencyKey) this.idem.set(tx.idempotencyKey, tx.id);
    this.emit({ kind: 'tx', tx });
    this.log(action, tx.id, detail);
  }

  private buildReversal(txId: string, reason: string, meta: Meta, correctsId: string | null): Transaction {
    const orig = this.mustGet(txId);
    if (orig.type === 'reversal') throw new LedgerError('CANNOT_REVERSE_REVERSAL', 'A reversal cannot be reversed; post a new transaction instead');
    if (this.reversedBy.has(txId)) throw new LedgerError('ALREADY_REVERSED', 'This transaction was already reversed');
    return this.freeze({
      id: this.newId(),
      type: 'reversal',
      postings: orig.postings.map((p) => ({ accountId: p.accountId, amountMinor: -p.amountMinor })),
      category: orig.category,
      description: `Reversal: ${reason}`,
      note: meta.note ?? null,
      occurredAt: meta.occurredAt ?? this.now().toISOString(),
      createdAt: this.now().toISOString(),
      reversesId: txId,
      correctsId,
      idempotencyKey: null,
      source: meta.source ?? 'system',
      attachment: null,
    });
  }

  private freeze(t: Transaction): Transaction {
    return Object.freeze({ ...t, postings: Object.freeze(t.postings.map((p) => Object.freeze({ ...p }))) });
  }

  private positive(m: Money, what: string): void {
    if (m.minor <= 0n) throw new LedgerError('INVALID_AMOUNT', `${what} must be greater than zero`);
  }

  private build(input: PostInput, bal: Map<string, bigint>, correctsId: string | null = null): Transaction {
    const occurredAt = input.occurredAt ?? this.now().toISOString();
    if (Number.isNaN(Date.parse(occurredAt))) throw new LedgerError('INVALID_DATE', `Invalid date: ${occurredAt}`);

    let postings: Posting[];
    let category: string | null = input.category ?? null;
    let description = input.description?.trim() ?? '';

    switch (input.type) {
      case 'income': {
        const a = this.getAccount(input.accountId);
        if (isLiability(a.kind)) throw new LedgerError('INVALID_ACCOUNT', 'Income cannot be posted to a liability account');
        this.checkCurrency(input.amount, a);
        this.positive(input.amount, 'Amount');
        postings = [{ accountId: a.id, amountMinor: input.amount.minor }];
        category ??= 'other_income';
        break;
      }
      case 'expense': {
        const a = this.getAccount(input.accountId);
        this.checkCurrency(input.amount, a);
        this.positive(input.amount, 'Amount');
        postings = [{ accountId: a.id, amountMinor: -input.amount.minor }];
        category ??= 'uncategorized';
        break;
      }
      case 'transfer': {
        if (input.fromAccountId === input.toAccountId) throw new LedgerError('SAME_ACCOUNT', 'Cannot transfer to the same account');
        const from = this.getAccount(input.fromAccountId);
        const to = this.getAccount(input.toAccountId);
        this.checkCurrency(input.amount, from);
        this.positive(input.amount, 'Amount');
        let received = input.amount;
        if (from.currency !== to.currency) {
          if (!input.toAmount) throw new LedgerError('TO_AMOUNT_REQUIRED', `Transfer between ${from.currency} and ${to.currency} needs the received amount`);
          received = input.toAmount;
        } else if (input.toAmount && input.toAmount.minor !== input.amount.minor) {
          throw new LedgerError('AMOUNT_MISMATCH', 'Same-currency transfer must receive exactly what was sent');
        }
        this.checkCurrency(received, to);
        this.positive(received, 'Received amount');
        postings = [
          { accountId: from.id, amountMinor: -input.amount.minor },
          { accountId: to.id, amountMinor: received.minor },
        ];
        category = null;
        break;
      }
      case 'adjustment': {
        const a = this.getAccount(input.accountId);
        this.checkCurrency(input.delta, a);
        if (input.delta.minor === 0n) throw new LedgerError('INVALID_AMOUNT', 'Adjustment cannot be zero');
        if (!input.reason.trim()) throw new LedgerError('REASON_REQUIRED', 'An adjustment needs a reason');
        postings = [{ accountId: a.id, amountMinor: input.delta.minor }];
        description = description || input.reason.trim();
        category = null;
        break;
      }
      case 'opening_balance': {
        const a = this.getAccount(input.accountId);
        this.checkCurrency(input.amount, a);
        this.positive(input.amount, 'Opening balance');
        if (this.txs.some((t) => t.postings.some((p) => p.accountId === a.id))) {
          throw new LedgerError('OPENING_BALANCE_TOO_LATE', 'Opening balance can only be set before other activity; use an adjustment instead');
        }
        postings = [{ accountId: a.id, amountMinor: isLiability(a.kind) ? -input.amount.minor : input.amount.minor }];
        description = description || 'Opening balance';
        category = null;
        break;
      }
    }

    // Funds rules: assets may not go below zero; liabilities may not be overpaid (go above zero).
    if (input.type !== 'adjustment') {
      const projected = new Map(bal);
      for (const p of postings) projected.set(p.accountId, (projected.get(p.accountId) ?? 0n) + p.amountMinor);
      for (const p of postings) {
        const a = this.getAccount(p.accountId);
        if (a.allowNegative) continue;
        const after = projected.get(a.id) ?? 0n;
        if (!isLiability(a.kind) && p.amountMinor < 0n && after < 0n) {
          throw new LedgerError('INSUFFICIENT_FUNDS', `Not enough in "${a.name}"`);
        }
        if (isLiability(a.kind) && p.amountMinor > 0n && after > 0n) {
          throw new LedgerError('OVERPAYMENT', `Payment exceeds what is owed on "${a.name}"`);
        }
      }
    }

    return this.freeze({
      id: this.newId(),
      type: input.type,
      postings,
      category,
      description,
      note: input.note ?? null,
      occurredAt,
      createdAt: this.now().toISOString(),
      reversesId: null,
      correctsId,
      idempotencyKey: input.idempotencyKey ?? null,
      source: input.source ?? 'manual',
      attachment: input.attachment ?? null,
    });
  }

  private checkCurrency(m: Money, a: Account): void {
    if (m.currency !== a.currency) {
      throw new MoneyError('CURRENCY_MISMATCH', `"${a.name}" holds ${a.currency}, not ${m.currency}`);
    }
  }
}
