import { DatabaseSync } from 'node:sqlite';
import { type SqlDriver, type SqlValue } from '../src/store/sql.ts';

/** node:sqlite adapter implementing the same SqlDriver the phone's expo-sqlite adapter implements. */
export function nodeDriver(path = ':memory:'): SqlDriver & { raw: DatabaseSync; close(): void } {
  const db = new DatabaseSync(path);
  db.exec('pragma foreign_keys = on');
  let depth = 0;
  return {
    raw: db,
    exec: (sql) => db.exec(sql),
    run: (sql, params = []) => {
      db.prepare(sql).run(...(params as SqlValue[]));
    },
    all: <T>(sql: string, params: SqlValue[] = []) => db.prepare(sql).all(...params) as T[],
    transaction: <T>(fn: () => T): T => {
      if (depth > 0) return fn();
      db.exec('begin');
      depth++;
      try {
        const r = fn();
        db.exec('commit');
        return r;
      } catch (e) {
        db.exec('rollback');
        throw e;
      } finally {
        depth--;
      }
    },
    close: () => db.close(),
  };
}
