/**
 * Backup = one JSON text file. Restore validates everything (shape, checksum, ledger integrity)
 * in memory BEFORE touching the database, then swaps data in one SQL transaction.
 * The checksum catches accidental corruption/truncation; it is not a security signature.
 */
import { type Account, type AuditEntry, type Transaction, Ledger, LedgerError } from '../engine/ledger.ts';
import { isSupportedCurrency } from '../engine/money.ts';
import { type Budget, type Repository, type StoredData } from './sql.ts';

export const BACKUP_FORMAT = 1;

export class BackupError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'BackupError';
    this.code = code;
  }
}

/** FNV-1a 64-bit over UTF-16 code units. Deterministic on every JS engine. */
export function checksum(text: string): string {
  let h = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < text.length; i++) {
    h ^= BigInt(text.charCodeAt(i));
    h = (h * prime) & mask;
  }
  return h.toString(16).padStart(16, '0');
}

interface Payload {
  app: 'NEO';
  format: number;
  createdAt: string;
  accounts: Account[];
  transactions: { [K in keyof Transaction]: K extends 'postings' ? { accountId: string; amount: string }[] : Transaction[K] }[];
  audit: AuditEntry[];
  budgets: { id: string; category: string; currency: string; limit: string; createdAt: string }[];
  settings: Record<string, string>;
}

function toPayload(d: StoredData, createdAt: string): Payload {
  return {
    app: 'NEO',
    format: BACKUP_FORMAT,
    createdAt,
    accounts: d.accounts.map((a) => ({ ...a, aliases: [...a.aliases] })),
    transactions: d.transactions.map((t) => ({
      ...t, postings: t.postings.map((p) => ({ accountId: p.accountId, amount: p.amountMinor.toString() })),
    })),
    audit: d.audit,
    budgets: d.budgets.map((b) => ({ id: b.id, category: b.category, currency: b.currency, limit: b.limitMinor.toString(), createdAt: b.createdAt })),
    settings: d.settings,
  };
}

export function createBackup(repo: Repository, now: Date): string {
  const body = JSON.stringify(toPayload(repo.readAll(), now.toISOString()));
  return JSON.stringify({ checksum: checksum(body), body });
}

const isStr = (v: unknown): v is string => typeof v === 'string';
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const KINDS = new Set(['cash', 'bank', 'wallet', 'crypto', 'other_asset', 'loan', 'debt', 'installment']);
const TYPES = new Set(['income', 'expense', 'transfer', 'adjustment', 'reversal', 'opening_balance']);

/** Parses and fully validates a backup. Throws BackupError; never returns partially valid data. */
export function parseBackup(text: string): StoredData {
  let outer: unknown;
  try {
    outer = JSON.parse(text);
  } catch {
    throw new BackupError('NOT_JSON', 'الملف مش نسخة احتياطية صالحة (مش JSON).');
  }
  if (!isObj(outer) || !isStr(outer.body) || !isStr(outer.checksum)) throw new BackupError('BAD_SHAPE', 'شكل الملف غير معروف.');
  if (checksum(outer.body) !== outer.checksum) throw new BackupError('CHECKSUM', 'الملف تالف أو اتعدّل (الـ checksum مش مطابق).');
  let p: unknown;
  try {
    p = JSON.parse(outer.body);
  } catch {
    throw new BackupError('NOT_JSON', 'محتوى النسخة تالف.');
  }
  if (!isObj(p) || p.app !== 'NEO') throw new BackupError('BAD_SHAPE', 'الملف ده مش نسخة NEO.');
  if (p.format !== BACKUP_FORMAT) throw new BackupError('VERSION', `إصدار النسخة (${String(p.format)}) غير مدعوم.`);
  if (!Array.isArray(p.accounts) || !Array.isArray(p.transactions) || !Array.isArray(p.audit) || !Array.isArray(p.budgets) || !isObj(p.settings)) {
    throw new BackupError('BAD_SHAPE', 'بيانات ناقصة في النسخة.');
  }

  const accounts: Account[] = p.accounts.map((a: unknown): Account => {
    if (!isObj(a) || !isStr(a.id) || !isStr(a.name) || !isStr(a.kind) || !KINDS.has(a.kind) || !isStr(a.currency) || !isSupportedCurrency(a.currency)) {
      throw new BackupError('BAD_ACCOUNT', 'حساب غير صالح في النسخة.');
    }
    return {
      id: a.id, name: a.name, kind: a.kind as Account['kind'], currency: a.currency,
      allowNegative: a.allowNegative === true, archived: a.archived === true,
      aliases: Array.isArray(a.aliases) ? a.aliases.filter(isStr) : [],
    };
  });

  const transactions: Transaction[] = p.transactions.map((t: unknown): Transaction => {
    if (!isObj(t) || !isStr(t.id) || !isStr(t.type) || !TYPES.has(t.type) || !isStr(t.occurredAt) || !isStr(t.createdAt) || !Array.isArray(t.postings) || t.postings.length === 0) {
      throw new BackupError('BAD_TX', 'معاملة غير صالحة في النسخة.');
    }
    const postings = t.postings.map((x: unknown) => {
      if (!isObj(x) || !isStr(x.accountId) || !isStr(x.amount) || !/^-?\d+$/.test(x.amount) || BigInt(x.amount) === 0n) {
        throw new BackupError('BAD_TX', 'قيد غير صالح في النسخة.');
      }
      return { accountId: x.accountId, amountMinor: BigInt(x.amount) };
    });
    const nz = (v: unknown): string | null => (isStr(v) ? v : null);
    return {
      id: t.id, type: t.type as Transaction['type'], postings, category: nz(t.category), description: isStr(t.description) ? t.description : '',
      note: nz(t.note), occurredAt: t.occurredAt, createdAt: t.createdAt, reversesId: nz(t.reversesId), correctsId: nz(t.correctsId),
      idempotencyKey: nz(t.idempotencyKey), source: (['chat', 'manual', 'system'].includes(String(t.source)) ? t.source : 'manual') as Transaction['source'],
      attachment: nz(t.attachment),
    };
  });

  const audit: AuditEntry[] = p.audit.map((e: unknown, i: number): AuditEntry => {
    if (!isObj(e) || !isStr(e.at) || !isStr(e.action)) throw new BackupError('BAD_AUDIT', 'سجل مراجعة غير صالح.');
    return { seq: typeof e.seq === 'number' ? e.seq : i + 1, at: e.at, action: e.action as AuditEntry['action'], txId: isStr(e.txId) ? e.txId : null, detail: isStr(e.detail) ? e.detail : '' };
  });

  const budgets: Budget[] = p.budgets.map((b: unknown): Budget => {
    if (!isObj(b) || !isStr(b.id) || !isStr(b.category) || !isStr(b.currency) || !isStr(b.limit) || !/^\d+$/.test(b.limit) || !isStr(b.createdAt)) {
      throw new BackupError('BAD_BUDGET', 'ميزانية غير صالحة.');
    }
    return { id: b.id, category: b.category, currency: b.currency, limitMinor: BigInt(b.limit), createdAt: b.createdAt };
  });

  const settings: Record<string, string> = {};
  for (const [k, v] of Object.entries(p.settings)) if (isStr(v)) settings[k] = v;

  // The ledger itself must reproduce: balances == sum of postings, reversals exact, accounts exist.
  try {
    new Ledger().restoreFrom({ accounts, transactions, audit });
  } catch (e) {
    if (e instanceof LedgerError) throw new BackupError('INTEGRITY', `النسخة فشلت في فحص السلامة: ${e.message}`);
    throw e;
  }
  return { accounts, transactions, audit, budgets, settings };
}

export function restoreBackup(repo: Repository, text: string): StoredData {
  const data = parseBackup(text); // throws before any write
  repo.replaceAll(data);
  return data;
}
