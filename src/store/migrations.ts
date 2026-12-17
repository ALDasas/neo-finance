/**
 * Versioned, additive-only database migrations.
 *
 * Rules (they protect the user's money data across app updates):
 *  1. A migration may CREATE tables/indexes/columns-with-defaults. It never drops, renames or rewrites existing data.
 *  2. Every migration runs inside one SQL transaction together with its version bump: all-or-nothing.
 *  3. A database written by a NEWER app version is never touched (the app refuses to open it).
 *  4. Before the first migration of a database that already has data, the app writes a verified backup file
 *     (see NeoService.preMigrationBackup) so the user can always roll back.
 */
import type { SqlDriver } from './sql.ts';

export interface Migration {
  version: number;
  note: string;
  up(db: SqlDriver): void;
}

export class MigrationError extends Error {
  readonly code: 'DB_NEWER' | 'MIGRATION_FAILED';
  constructor(code: 'DB_NEWER' | 'MIGRATION_FAILED', message: string) {
    super(message);
    this.name = 'MigrationError';
    this.code = code;
  }
}

/** `baselineSql` is the frozen, idempotent v1 schema ("create table if not exists ..."). */
export function buildMigrations(baselineSql: string): Migration[] {
  return [
    { version: 1, note: 'baseline: accounts, transactions, postings, audit, budgets, chat, settings', up: (db) => db.exec(baselineSql) },
    {
      version: 2,
      note: 'schema_migrations history table (additive; foundation for later phases)',
      up: (db) =>
        db.exec(`create table if not exists schema_migrations (
          version integer primary key,
          applied_at text not null,
          note text not null
        );`),
    },
  ];
}

export const LATEST_VERSION = 2;

export function readVersion(db: SqlDriver): number {
  const t = db.all<{ name: string }>(`select name from sqlite_master where type='table' and name='meta'`);
  if (t.length === 0) return 0;
  const r = db.all<{ value: string }>(`select value from meta where key='schema_version'`);
  const n = Number(r[0]?.value ?? 0);
  return Number.isInteger(n) && n >= 0 ? n : 0;
}

export interface MigrationReport {
  from: number;
  to: number;
  applied: number[];
}

export function runMigrations(db: SqlDriver, migrations: Migration[], now: () => Date = () => new Date()): MigrationReport {
  const latest = Math.max(...migrations.map((m) => m.version));
  const from = readVersion(db);
  if (from > latest) {
    throw new MigrationError('DB_NEWER', `Database version ${from} is newer than this app supports (${latest}). Update the app; your data was not touched.`);
  }
  const applied: number[] = [];
  for (const m of migrations.filter((x) => x.version > from).sort((a, b) => a.version - b.version)) {
    try {
      db.transaction(() => {
        m.up(db);
        db.exec(`create table if not exists meta (key text primary key, value text not null);`);
        db.run(`insert into meta (key, value) values ('schema_version', ?) on conflict(key) do update set value = excluded.value`, [String(m.version)]);
        const hasHistory = db.all(`select name from sqlite_master where type='table' and name='schema_migrations'`).length > 0;
        if (hasHistory) {
          // v2 creates the table; record everything applied so far (including the v1 baseline) once it exists
          for (const x of migrations.filter((y) => y.version <= m.version)) {
            db.run(`insert or ignore into schema_migrations (version, applied_at, note) values (?, ?, ?)`, [x.version, now().toISOString(), x.note]);
          }
        }
      });
      applied.push(m.version);
    } catch (e) {
      throw new MigrationError('MIGRATION_FAILED', `Migration ${m.version} failed and was rolled back; your data is unchanged. ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { from, to: readVersion(db), applied };
}
