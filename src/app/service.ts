/**
 * NeoService: the single object the UI talks to. Owns the in-memory Ledger (fast reads) and writes every
 * committed change through to SQLite in one SQL transaction. If a disk write fails, memory is reloaded from disk,
 * so the screen can never show a balance that was not saved.
 */
import {
  type Account, type AccountKind, type LedgerEvent, type PostInput, type Transaction, Ledger, LedgerError,
} from '../engine/ledger.ts';
import { type Money, MoneyError, formatMoney, money, parseAmount } from '../engine/money.ts';
import { projectMonthEnd, type MonthProjection } from '../engine/insights.ts';
import { type ChatResult, type Pending, type BudgetPort, catLabel, handleMessage } from '../chat/handle.ts';
import { type Lang } from '../ai/intent.ts';
import { type Budget, type ChatRow, type Repository, type SqlDriver, Repository as Repo, SCHEMA_VERSION } from '../store/sql.ts';
import { createBackup, parseBackup, restoreBackup } from '../store/backup.ts';
import { uuid } from '../engine/uuid.ts';

export const DEFAULT_ACCOUNTS: { name: string; kind: AccountKind; aliases: string[] }[] = [
  { name: 'كاش', kind: 'cash', aliases: ['cash', 'نقدي', 'الكاش'] },
  { name: 'المحفظة', kind: 'wallet', aliases: ['محفظة', 'wallet', 'فودافون كاش', 'vodafone cash'] },
  { name: 'البنك', kind: 'bank', aliases: ['bank', 'حساب البنك', 'الحساب'] },
];

export interface BudgetLine {
  category: string;
  label: string;
  limit: Money;
  spent: Money;
  remaining: Money;
  pct: number; // 0..N (display only)
  state: 'ok' | 'warn' | 'over';
}

export interface MonthReport {
  currency: string;
  from: string;
  to: string;
  income: Money;
  expense: Money;
  net: Money;
  categories: { category: string; label: string; expense: Money; share: number }[];
  notes: string[]; // plain-language observations computed from real data
  projection: MonthProjection;
}

export interface Position {
  currency: string;
  assets: { account: Account; balance: Money }[];
  debts: { account: Account; owed: Money }[];
  totalAssets: Money;
  totalDebts: Money;
  netWorth: Money;
  liquid: Money;
  excludedForeign: number;
}

const pctOf = (part: bigint, whole: bigint): number => (whole <= 0n ? 0 : Number((part * 1000n) / whole) / 10);

export class NeoService {
  readonly repo: Repository;
  private ledger!: Ledger;
  private pendingEvents: LedgerEvent[] = [];
  private unsub: (() => void) | null = null;
  private pending: Pending | undefined;
  private clock: () => Date;
  lang: Lang = 'ar';
  currency = 'EGP';

  constructor(driver: SqlDriver, opts: { now?: () => Date } = {}) {
    this.repo = new Repo(driver);
    this.clock = opts.now ?? (() => new Date());
  }

  /** Opens the database, applies migrations, loads and verifies the ledger. Throws CORRUPT_DATA if disk data is inconsistent. */
  /**
   * Call BEFORE init(). If the database on disk is older than this app, returns a verified JSON backup of it
   * (the caller must save it to a file first). Returns null when no migration is pending.
   */
  preMigrationBackup(): { json: string; fromVersion: number; toVersion: number } | null {
    if (!this.repo.needsMigrationOfExistingData()) return null;
    const json = createBackup(this.repo, this.clock());
    parseBackup(json); // the snapshot must itself be restorable, otherwise we refuse to proceed
    return { json, fromVersion: this.repo.schemaVersion(), toVersion: SCHEMA_VERSION };
  }

  init(): void {
    this.repo.migrate(this.clock);
    this.attach(this.repo.loadLedger({ now: this.clock }));
    this.currency = this.repo.getSetting('currency') ?? 'EGP';
  }

  private attach(l: Ledger): void {
    this.unsub?.();
    this.ledger = l;
    this.pendingEvents = [];
    this.unsub = l.subscribe((e) => this.pendingEvents.push(e));
  }

  /** Persists everything committed since the last flush; on failure reloads memory from disk and rethrows. */
  private flush(): void {
    const events = this.pendingEvents;
    this.pendingEvents = [];
    try {
      this.repo.applyEvents(events);
    } catch (e) {
      this.attach(this.repo.loadLedger({ now: this.clock }));
      throw e;
    }
  }

  private mutate<T>(fn: () => T): T {
    try {
      const r = fn();
      this.flush();
      return r;
    } catch (e) {
      if (this.pendingEvents.length) {
        // an engine error after partial commits (cannot happen for single ops, but stay safe): resync with disk
        this.attach(this.repo.loadLedger({ now: this.clock }));
      }
      throw e;
    }
  }

  get timeZoneOffsetMinutes(): number {
    return -this.clock().getTimezoneOffset();
  }

  // ---------- read model ----------
  accounts(): Account[] {
    return this.ledger.listAccounts();
  }
  balances(): { account: Account; balance: Money }[] {
    return this.ledger.balances().filter((r) => !r.account.archived);
  }
  transactions(filter: { text?: string; accountId?: string; type?: Transaction['type']; includeReversed?: boolean } = {}): Transaction[] {
    return this.ledger.list(filter).slice().reverse();
  }
  tx(id: string): Transaction | undefined {
    return this.ledger.getTransaction(id);
  }
  isReversed(id: string): boolean {
    return this.ledger.statusOf(id) === 'reversed';
  }
  accountName(id: string): string {
    return this.ledger.getAccount(id).name;
  }
  get engine(): Ledger {
    return this.ledger;
  }

  // ---------- accounts ----------
  createAccount(input: { name: string; kind: AccountKind; currency?: string; openingBalance?: string; aliases?: string[]; allowNegative?: boolean }): Account {
    return this.mutate(() => {
      const cur = input.currency ?? this.currency;
      const acct = this.ledger.addAccount({
        name: input.name, kind: input.kind, currency: cur,
        ...(input.aliases ? { aliases: input.aliases } : {}), ...(input.allowNegative ? { allowNegative: true } : {}),
      });
      if (input.openingBalance && input.openingBalance.trim() !== '') {
        const amt = parseAmount(input.openingBalance, cur);
        if (amt.minor > 0n) this.ledger.post({ type: 'opening_balance', accountId: acct.id, amount: amt, source: 'manual' });
        else if (amt.minor < 0n) throw new LedgerError('INVALID_AMOUNT', 'Opening balance cannot be negative');
      }
      return acct;
    });
  }

  ensureDefaultAccounts(): Account[] {
    return DEFAULT_ACCOUNTS.filter((d) => this.ledger.findAccount(d.name).length === 0).map((d) =>
      this.createAccount({ name: d.name, kind: d.kind, aliases: d.aliases }),
    );
  }

  updateAccount(id: string, patch: { name?: string; aliases?: string[]; allowNegative?: boolean }): Account {
    return this.mutate(() => this.ledger.updateAccount(id, patch));
  }
  archiveAccount(id: string): Account {
    return this.mutate(() => this.ledger.archiveAccount(id));
  }

  // ---------- transactions ----------
  post(input: PostInput): Transaction {
    return this.mutate(() => this.ledger.post({ ...input, source: input.source ?? 'manual' }));
  }
  /** Reverse with a reason. */
  /** Live entries that look identical to `input` and were created in the last 10 minutes (read-only). */
  findDuplicates(input: PostInput): Transaction[] {
    return this.ledger.findNearDuplicates(input, { now: this.clock() });
  }

  reverse(txId: string, reason: string): Transaction {
    return this.mutate(() => this.ledger.reverse(txId, reason, { source: 'manual' }));
  }
  /** Set an account to a counted real-world balance via an adjustment (never rewrites history). */
  reconcile(accountId: string, actual: string, reason: string): Transaction | null {
    return this.mutate(() => {
      const a = this.ledger.getAccount(accountId);
      const target = parseAmount(actual, a.currency);
      const delta = target.minor - this.ledger.balanceOf(accountId).minor;
      if (delta === 0n) return null;
      return this.ledger.post({ type: 'adjustment', accountId, delta: money(delta, a.currency), reason, source: 'manual' });
    });
  }

  // ---------- budgets ----------
  budgetPort(): BudgetPort {
    return {
      set: (category, amount, lang) => {
        this.setBudget(category, amount);
        return lang === 'ar'
          ? `تم ضبط ميزانية ${catLabel(category, lang)} على ${formatMoney(amount, { lang })} شهرياً.`
          : `Budget for ${catLabel(category, lang)} set to ${formatMoney(amount, { lang })} per month.`;
      },
      status: (lang) => {
        const lines = this.budgetStatus();
        if (lines.length === 0) return lang === 'ar' ? 'مفيش ميزانيات لسه. جرّب: "ميزانية الأكل 2000".' : 'No budgets yet. Try: "food budget 2000".';
        return lines
          .map((b) => {
            const icon = b.state === 'over' ? '🔴' : b.state === 'warn' ? '🟠' : '🟢';
            return `${icon} ${catLabel(b.category, lang)}: ${formatMoney(b.spent, { lang })} / ${formatMoney(b.limit, { lang })} (${b.pct}%)`;
          })
          .join('\n');
      },
    };
  }

  setBudget(category: string, amount: Money): void {
    if (amount.minor <= 0n) throw new MoneyError('INVALID_AMOUNT', 'Budget must be greater than zero');
    const existing = this.repo.listBudgets().find((b) => b.category === category);
    this.repo.upsertBudget({ id: existing?.id ?? uuid(), category, currency: amount.currency, limitMinor: amount.minor, createdAt: existing?.createdAt ?? this.clock().toISOString() });
  }
  removeBudget(category: string): void {
    this.repo.removeBudget(category);
  }
  budgets(): Budget[] {
    return this.repo.listBudgets();
  }

  monthRange(now = this.clock()): { from: string; to: string } {
    const off = this.timeZoneOffsetMinutes;
    const l = new Date(now.getTime() + off * 60_000);
    const startLocal = Date.UTC(l.getUTCFullYear(), l.getUTCMonth(), 1);
    return { from: new Date(startLocal - off * 60_000).toISOString(), to: now.toISOString() };
  }

  budgetStatus(): BudgetLine[] {
    const range = this.monthRange();
    const lang = this.lang;
    return this.repo.listBudgets().map((b) => {
      const sum = this.ledger.summarize(b.currency, range);
      const spent = sum.byCategory[b.category]?.expense ?? 0n;
      const limit = money(b.limitMinor, b.currency);
      const pct = pctOf(spent, b.limitMinor);
      return {
        category: b.category, label: catLabel(b.category, lang), limit, spent: money(spent, b.currency),
        remaining: money(b.limitMinor - spent, b.currency), pct, state: spent > b.limitMinor ? 'over' : pct >= 80 ? 'warn' : 'ok',
      };
    });
  }

  // ---------- reports ----------
  monthReport(): MonthReport {
    const range = this.monthRange();
    const lang = this.lang;
    const s = this.ledger.summarize(this.currency, range);
    const cats = Object.entries(s.byCategory)
      .filter(([, v]) => v.expense > 0n)
      .sort((a, b) => (a[1].expense < b[1].expense ? 1 : -1))
      .map(([category, v]) => ({
        category, label: catLabel(category, lang), expense: money(v.expense, this.currency), share: pctOf(v.expense, s.expense.minor),
      }));
    const projection = projectMonthEnd(this.ledger, { currency: this.currency, asOf: this.clock(), timeZoneOffsetMinutes: this.timeZoneOffsetMinutes });
    const notes: string[] = [];
    if (s.count === 0) notes.push(lang === 'ar' ? 'لسه مفيش معاملات الشهر ده، فمفيش تحليل.' : 'No transactions this month yet, so no analysis.');
    else {
      const top = cats[0];
      if (top && cats.length > 1) notes.push(lang === 'ar' ? `أكبر بند صرف: ${top.label} (${top.share}% من المصروف).` : `Biggest spending category: ${top.label} (${top.share}% of spending).`);
      if (s.income.minor > 0n) notes.push(lang === 'ar' ? `معدل الادخار الشهر ده: ${pctOf(s.net.minor > 0n ? s.net.minor : 0n, s.income.minor)}% من الدخل.` : `Savings rate this month: ${pctOf(s.net.minor > 0n ? s.net.minor : 0n, s.income.minor)}% of income.`);
      if (s.net.minor < 0n) notes.push(lang === 'ar' ? 'صرفت أكتر من اللي دخل الشهر ده.' : 'You spent more than you earned this month.');
      notes.push(
        lang === 'ar'
          ? `توقع نهاية الشهر (تقدير ثقته ${projection.confidence === 'low' ? 'ضعيفة' : projection.confidence === 'medium' ? 'متوسطة' : 'عالية'}): ${formatMoney(projection.projectedEndBalance, { lang })} بافتراض نفس معدل الصرف وبدون دخل جديد.`
          : `Month-end estimate (${projection.confidence} confidence): ${formatMoney(projection.projectedEndBalance, { lang })}, assuming the same pace and no new income.`,
      );
    }
    return { currency: this.currency, ...range, income: s.income, expense: s.expense, net: s.net, categories: cats, notes, projection };
  }

  position(): Position {
    const rows = this.balances().filter((r) => r.account.currency === this.currency);
    const nw = this.ledger.netWorth(this.currency);
    const assets = rows.filter((r) => r.account.kind !== 'loan' && r.account.kind !== 'debt' && r.account.kind !== 'installment');
    const debts = rows
      .filter((r) => r.account.kind === 'loan' || r.account.kind === 'debt' || r.account.kind === 'installment')
      .map((r) => ({ account: r.account, owed: money(-r.balance.minor, r.balance.currency) }));
    return {
      currency: this.currency, assets, debts, totalAssets: nw.assets, totalDebts: nw.liabilities, netWorth: nw.net,
      liquid: this.ledger.liquid(this.currency), excludedForeign: nw.excluded.length,
    };
  }

  // ---------- chat ----------
  private sendQueue: Promise<unknown> = Promise.resolve();

  /** Messages are processed strictly one at a time, so a double-tap can never race into two postings. */
  send(text: string): Promise<ChatResult> {
    const run = this.sendQueue.then(() => this.sendNow(text));
    this.sendQueue = run.catch(() => undefined);
    return run;
  }

  private async sendNow(text: string): Promise<ChatResult> {
    const clean = text.trim();
    if (!clean) throw new MoneyError('EMPTY', 'empty message');
    const at = this.clock().toISOString();
    this.repo.addChat({ role: 'user', content: clean, kind: null, at });
    let res: ChatResult;
    try {
      res = await this.mutateAsync(() =>
        handleMessage(this.ledger, clean, {
          now: this.clock(), budgets: this.budgetPort(), defaultCurrency: this.currency, timeZoneOffsetMinutes: this.timeZoneOffsetMinutes,
          messageId: uuid(), ...(this.pending ? { pending: this.pending } : {}),
        }),
      );
    } catch (e) {
      const msg = this.lang === 'ar' ? 'حصلت مشكلة وأنا بحفظ البيانات، ومسجلتش حاجة. جرّب تاني.' : 'Something went wrong while saving. Nothing was recorded. Try again.';
      this.repo.addChat({ role: 'assistant', content: msg, kind: 'error', at: this.clock().toISOString() });
      this.pending = undefined;
      return { kind: 'invalid', reply: msg };
    }
    this.pending = res.pending;
    this.repo.addChat({ role: 'assistant', content: res.reply, kind: res.kind, at: this.clock().toISOString() });
    return res;
  }

  private async mutateAsync<T>(fn: () => Promise<T>): Promise<T> {
    try {
      const r = await fn();
      this.flush();
      return r;
    } catch (e) {
      this.attach(this.repo.loadLedger({ now: this.clock }));
      throw e;
    }
  }

  get hasPending(): boolean {
    return this.pending !== undefined;
  }
  get pendingState(): Pending | undefined {
    return this.pending;
  }
  chatHistory(limit = 200): ChatRow[] {
    return this.repo.recentChat(limit);
  }
  clearChat(): void {
    this.repo.clearChat();
    this.pending = undefined;
  }

  // ---------- backup ----------
  exportBackup(): string {
    return createBackup(this.repo, this.clock());
  }
  /** Validates fully, then swaps all data atomically. Throws BackupError and changes nothing on any problem. */
  importBackup(text: string): void {
    restoreBackup(this.repo, text);
    this.attach(this.repo.loadLedger({ now: this.clock }));
    this.pending = undefined;
    this.currency = this.repo.getSetting('currency') ?? 'EGP';
  }

  setCurrency(c: string): void {
    this.repo.setSetting('currency', c);
    this.currency = c;
  }
}
