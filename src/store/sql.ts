/**
 * Local persistence on SQLite. Synchronous driver interface so the same code runs on
 * expo-sqlite (phone) and node:sqlite (tests). Amounts are stored as TEXT (exact bigint, no float).
 */
import { LATEST_VERSION, buildMigrations, readVersion, runMigrations, type MigrationReport } from './migrations.ts';
import {
  type Account, type AccountKind, type AuditEntry, type LedgerEvent, type Posting, type Transaction, type TxSource, type TxType,
  Ledger, type LedgerOptions,
} from '../engine/ledger.ts';

export type SqlValue = string | number | null;

export interface SqlDriver {
  exec(sql: string): void;
  run(sql: string, params?: SqlValue[]): void;
  all<T = Record<string, SqlValue>>(sql: string, params?: SqlValue[]): T[];
  /** Runs fn atomically: commit if it returns, roll back if it throws. */
  transaction<T>(fn: () => T): T;
}

export const SCHEMA_VERSION = LATEST_VERSION;

export const SCHEMA = `
create table if not exists meta (key text primary key, value text not null);
insert or ignore into meta (key, value) values ('purge', 'off');

create table if not exists accounts (
  seq integer primary key autoincrement,
  id text not null unique,
  name text not null,
  kind text not null,
  currency text not null,
  allow_negative integer not null default 0,
  aliases text not null default '[]',
  archived integer not null default 0
);

create table if not exists transactions (
  seq integer primary key autoincrement,
  id text not null unique,
  type text not null,
  category text,
  description text not null default '',
  note text,
  occurred_at text not null,
  created_at text not null,
  reverses_id text unique references transactions(id),
  corrects_id text references transactions(id),
  idempotency_key text unique,
  source text not null default 'manual',
  attachment text
);
create index if not exists tx_time on transactions (occurred_at);

create table if not exists postings (
  id integer primary key autoincrement,
  tx_id text not null references transactions(id),
  idx integer not null,
  account_id text not null references accounts(id),
  amount_minor text not null,
  check (amount_minor <> '0')
);
create index if not exists postings_tx on postings (tx_id);
create index if not exists postings_acct on postings (account_id);

create table if not exists audit_log (
  seq integer primary key,
  at text not null,
  action text not null,
  tx_id text,
  detail text not null default ''
);

create table if not exists budgets (
  id text primary key,
  category text not null unique,
  currency text not null,
  limit_minor text not null,
  created_at text not null
);

create table if not exists settings (key text primary key, value text not null);

create table if not exists chat_messages (
  seq integer primary key autoincrement,
  role text not null,
  content text not null,
  kind text,
  at text not null
);

-- The ledger is append-only. restore/purge flips meta.purge to 'on' inside its own transaction.
create trigger if not exists transactions_no_update before update on transactions
  when (select value from meta where key = 'purge') <> 'on'
  begin select raise(abort, 'ledger is append-only'); end;
create trigger if not exists transactions_no_delete before delete on transactions
  when (select value from meta where key = 'purge') <> 'on'
  begin select raise(abort, 'ledger is append-only'); end;
create trigger if not exists postings_no_update before update on postings
  when (select value from meta where key = 'purge') <> 'on'
  begin select raise(abort, 'ledger is append-only'); end;
create trigger if not exists postings_no_delete before delete on postings
  when (select value from meta where key = 'purge') <> 'on'
  begin select raise(abort, 'ledger is append-only'); end;
create trigger if not exists audit_no_update before update on audit_log
  when (select value from meta where key = 'purge') <> 'on'
  begin select raise(abort, 'ledger is append-only'); end;
create trigger if not exists audit_no_delete before delete on audit_log
  when (select value from meta where key = 'purge') <> 'on'
  begin select raise(abort, 'ledger is append-only'); end;
`;

export interface Budget {
  id: string;
  category: string;
  currency: string;
  limitMinor: bigint;
  createdAt: string;
}

export interface ChatRow {
  role: 'user' | 'assistant';
  content: string;
  kind: string | null;
  at: string;
}

export interface StoredData {
  accounts: Account[];
  transactions: Transaction[];
  audit: AuditEntry[];
  budgets: Budget[];
  settings: Record<string, string>;
}

type Row = Record<string, SqlValue>;
const s = (v: SqlValue | undefined): string => String(v ?? '');
const sn = (v: SqlValue | undefined): string | null => (v === null || v === undefined ? null : String(v));

export class Repository {
  private db: SqlDriver;
  constructor(db: SqlDriver) {
    this.db = db;
  }

  /** Version stored on disk (0 = brand-new empty database). */
  schemaVersion(): number {
    return readVersion(this.db);
  }

  /** True when the database already holds user data that a pending migration would pass over. */
  needsMigrationOfExistingData(): boolean {
    const v = this.schemaVersion();
    return v >= 1 && v < SCHEMA_VERSION;
  }

  migrate(now: () => Date = () => new Date()): MigrationReport {
    return runMigrations(this.db, buildMigrations(SCHEMA), now);
  }

  // ----- ledger -----
  readAll(): StoredData {
    const accounts = this.db.all<Row>('select * from accounts order by seq').map(
      (r): Account => ({
        id: s(r.id), name: s(r.name), kind: s(r.kind) as AccountKind, currency: s(r.currency),
        allowNegative: r.allow_negative === 1, aliases: JSON.parse(s(r.aliases)) as string[], archived: r.archived === 1,
      }),
    );
    const postingRows = this.db.all<Row>('select tx_id, account_id, amount_minor from postings order by id');
    const byTx = new Map<string, Posting[]>();
    for (const p of postingRows) {
      const list = byTx.get(s(p.tx_id)) ?? [];
      list.push({ accountId: s(p.account_id), amountMinor: BigInt(s(p.amount_minor)) });
      byTx.set(s(p.tx_id), list);
    }
    const transactions = this.db.all<Row>('select * from transactions order by seq').map(
      (r): Transaction => ({
        id: s(r.id), type: s(r.type) as TxType, postings: byTx.get(s(r.id)) ?? [], category: sn(r.category),
        description: s(r.description), note: sn(r.note), occurredAt: s(r.occurred_at), createdAt: s(r.created_at),
        reversesId: sn(r.reverses_id), correctsId: sn(r.corrects_id), idempotencyKey: sn(r.idempotency_key),
        source: s(r.source) as TxSource, attachment: sn(r.attachment),
      }),
    );
    const audit = this.db.all<Row>('select * from audit_log order by seq').map(
      (r): AuditEntry => ({
        seq: Number(r.seq), at: s(r.at), action: s(r.action) as AuditEntry['action'], txId: sn(r.tx_id), detail: s(r.detail),
      }),
    );
    const budgets = this.listBudgets();
    const settings = this.allSettings();
    return { accounts, transactions, audit, budgets, settings };
  }

  loadLedger(opts?: LedgerOptions): Ledger {
    const d = this.readAll();
    const ledger = new Ledger(opts);
    ledger.restoreFrom({ accounts: d.accounts, transactions: d.transactions, audit: d.audit });
    return ledger;
  }

  /** Writes committed ledger events in ONE SQL transaction. */
  applyEvents(events: LedgerEvent[]): void {
    if (events.length === 0) return;
    this.db.transaction(() => {
      for (const e of events) {
        if (e.kind === 'account') this.upsertAccount(e.account);
        else if (e.kind === 'tx') this.insertTx(e.tx);
        else this.insertAudit(e.entry);
      }
    });
  }

  private upsertAccount(a: Account): void {
    this.db.run(
      `insert into accounts (id, name, kind, currency, allow_negative, aliases, archived) values (?,?,?,?,?,?,?)
       on conflict(id) do update set name=excluded.name, allow_negative=excluded.allow_negative,
         aliases=excluded.aliases, archived=excluded.archived`,
      [a.id, a.name, a.kind, a.currency, a.allowNegative ? 1 : 0, JSON.stringify(a.aliases), a.archived ? 1 : 0],
    );
  }

  private insertTx(t: Transaction): void {
    this.db.run(
      `insert into transactions (id,type,category,description,note,occurred_at,created_at,reverses_id,corrects_id,idempotency_key,source,attachment)
       values (?,?,?,?,?,?,?,?,?,?,?,?)`,
      [t.id, t.type, t.category, t.description, t.note, t.occurredAt, t.createdAt, t.reversesId, t.correctsId, t.idempotencyKey, t.source, t.attachment],
    );
    t.postings.forEach((p, i) =>
      this.db.run('insert into postings (tx_id, idx, account_id, amount_minor) values (?,?,?,?)', [t.id, i, p.accountId, p.amountMinor.toString()]),
    );
  }

  private insertAudit(e: AuditEntry): void {
    this.db.run('insert into audit_log (seq, at, action, tx_id, detail) values (?,?,?,?,?)', [e.seq, e.at, e.action, e.txId, e.detail]);
  }

  // ----- budgets -----
  listBudgets(): Budget[] {
    return this.db.all<Row>('select * from budgets order by category').map((r) => ({
      id: s(r.id), category: s(r.category), currency: s(r.currency), limitMinor: BigInt(s(r.limit_minor)), createdAt: s(r.created_at),
    }));
  }
  upsertBudget(b: Budget): void {
    this.db.run(
      `insert into budgets (id, category, currency, limit_minor, created_at) values (?,?,?,?,?)
       on conflict(category) do update set limit_minor = excluded.limit_minor, currency = excluded.currency`,
      [b.id, b.category, b.currency, b.limitMinor.toString(), b.createdAt],
    );
  }
  removeBudget(category: string): void {
    this.db.run('delete from budgets where category = ?', [category]);
  }

  // ----- settings & chat -----
  getSetting(key: string): string | null {
    const r = this.db.all<Row>('select value from settings where key = ?', [key])[0];
    return r ? s(r.value) : null;
  }
  setSetting(key: string, value: string): void {
    this.db.run('insert into settings (key, value) values (?,?) on conflict(key) do update set value = excluded.value', [key, value]);
  }
  allSettings(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const r of this.db.all<Row>('select key, value from settings')) out[s(r.key)] = s(r.value);
    return out;
  }
  addChat(row: ChatRow): void {
    this.db.run('insert into chat_messages (role, content, kind, at) values (?,?,?,?)', [row.role, row.content, row.kind, row.at]);
  }
  recentChat(limit = 200): ChatRow[] {
    const rows = this.db.all<Row>('select role, content, kind, at from chat_messages order by seq desc limit ?', [limit]);
    return rows.reverse().map((r) => ({ role: s(r.role) as ChatRow['role'], content: s(r.content), kind: sn(r.kind), at: s(r.at) }));
  }
  clearChat(): void {
    this.db.run('delete from chat_messages');
  }

  /** Replaces ALL data atomically (restore). Caller must have validated `data` first. */
  replaceAll(data: StoredData): void {
    this.db.transaction(() => {
      this.db.run(`update meta set value = 'on' where key = 'purge'`);
      for (const t of ['postings', 'audit_log', 'transactions', 'budgets', 'settings', 'accounts', 'chat_messages']) {
        this.db.run(`delete from ${t}`);
      }
      this.db.run(`update meta set value = 'off' where key = 'purge'`);
      for (const a of data.accounts) this.upsertAccount(a);
      for (const t of data.transactions) this.insertTx(t);
      for (const e of data.audit) this.insertAudit(e);
      for (const b of data.budgets) this.upsertBudget(b);
      for (const [k, v] of Object.entries(data.settings)) this.setSetting(k, v);
    });
  }
}
