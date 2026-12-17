/**
 * One suite, two engines: run by `npm test` against node:sqlite and, on the phone, against expo-sqlite
 * (More → "فحص قاعدة البيانات"). Passing here is the only evidence that the Android SQLite behaves like the tested one.
 */
import { parseAmount } from '../engine/money.ts';
import { NeoService } from '../app/service.ts';
import { readVersion } from './migrations.ts';
import { SCHEMA_VERSION, type SqlDriver } from './sql.ts';

export interface CheckResult { name: string; ok: boolean; detail: string }

export function runDriverConformance(make: () => SqlDriver): CheckResult[] {
  const out: CheckResult[] = [];
  const check = (name: string, fn: () => string | void): void => {
    try {
      out.push({ name, ok: true, detail: fn() ?? 'ok' });
    } catch (e) {
      out.push({ name, ok: false, detail: e instanceof Error ? e.message : String(e) });
    }
  };
  const need = (cond: boolean, msg: string): void => { if (!cond) throw new Error(msg); };

  check('exec/run/all + Arabic text round-trip', () => {
    const d = make();
    d.exec('create table t (k integer primary key, v text)');
    d.run('insert into t (v) values (?)', ['قرض صاحبي ٢٥٠٠']);
    need(d.all<{ v: string }>('select v from t')[0]?.v === 'قرض صاحبي ٢٥٠٠', 'text mismatch');
  });
  check('exact big amounts stored as text (no float loss)', () => {
    const d = make();
    d.exec('create table t (v text)');
    const big = '9007199254740993123';
    d.run('insert into t values (?)', [big]);
    need(d.all<{ v: string }>('select v from t')[0]?.v === big, 'lost precision');
  });
  check('transaction commits', () => {
    const d = make();
    d.exec('create table t (v integer)');
    d.transaction(() => d.run('insert into t values (1)'));
    need(d.all('select * from t').length === 1, 'not committed');
  });
  check('transaction rolls back on error', () => {
    const d = make();
    d.exec('create table t (v integer)');
    try { d.transaction(() => { d.run('insert into t values (1)'); throw new Error('x'); }); } catch { /* expected */ }
    need(d.all('select * from t').length === 0, 'not rolled back');
  });
  check('nested transaction joins the outer one', () => {
    const d = make();
    d.exec('create table t (v integer)');
    try { d.transaction(() => { d.transaction(() => d.run('insert into t values (1)')); throw new Error('x'); }); } catch { /* expected */ }
    need(d.all('select * from t').length === 0, 'inner leaked');
  });
  check('triggers can abort statements (ledger immutability)', () => {
    const d = make();
    d.exec(`create table t (v integer);
      create trigger no_upd before update on t begin select raise(abort,'immutable'); end;`);
    d.run('insert into t values (1)');
    let blocked = false;
    try { d.run('update t set v=2'); } catch { blocked = true; }
    need(blocked, 'update was not blocked');
  });
  check('full app: migrate, post, reload, integrity', () => {
    const d = make();
    const svc = new NeoService(d);
    svc.init();
    need(readVersion(d) === SCHEMA_VERSION, 'version not latest');
    const acc = svc.createAccount({ name: 'كاش', kind: 'cash', currency: 'EGP', openingBalance: '1000' });
    svc.post({ type: 'expense', accountId: acc.id, amount: parseAmount('120.50', 'EGP'), category: 'food' });
    const again = new NeoService(d);
    again.init();
    const bal = again.balances().find((r) => r.account.name === 'كاش')?.balance.minor;
    need(bal === 87950n, `balance ${String(bal)}`);
    need(again.engine.verifyIntegrity().ok, 'integrity failed');
    return `balance ${String(bal)}`;
  });
  return out;
}
