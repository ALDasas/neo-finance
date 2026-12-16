/** SQLite driver for the phone (expo-sqlite sync API). Same SqlDriver contract the tests exercise through node:sqlite. */
import * as SQLite from 'expo-sqlite';
import { type SqlDriver, type SqlValue } from '../store/sql.ts';

export function openExpoDriver(name = 'neo.db'): SqlDriver {
  const db = SQLite.openDatabaseSync(name);
  db.execSync('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  let depth = 0;
  return {
    exec: (sql) => db.execSync(sql),
    run: (sql, params = []) => {
      db.runSync(sql, params as SqlValue[]);
    },
    all: <T>(sql: string, params: SqlValue[] = []) => db.getAllSync(sql, params) as T[],
    transaction: <T>(fn: () => T): T => {
      if (depth > 0) return fn();
      db.execSync('BEGIN');
      depth++;
      try {
        const r = fn();
        db.execSync('COMMIT');
        return r;
      } catch (e) {
        db.execSync('ROLLBACK');
        throw e;
      } finally {
        depth--;
      }
    },
  };
}
