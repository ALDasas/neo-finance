import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NeoService } from '../src/app/service.ts';
import { BackupError, checksum, parseBackup } from '../src/store/backup.ts';
import { parseAmount as p } from '../src/engine/money.ts';
import { nodeDriver } from './helpers.ts';

const NOW = new Date('2026-12-13T12:00:00Z');
const clock = () => NOW;

function fresh(path = ':memory:') {
  const drv = nodeDriver(path);
  const svc = new NeoService(drv, { now: clock });
  svc.init();
  return { svc, drv };
}
const bal = (svc: NeoService, name: string) => svc.balances().find((r) => r.account.name === name)!.balance.minor;

test('the spec phrases: income, expense with category, transfer — all through chat, all persisted', async () => {
  const { svc } = fresh();
  svc.ensureDefaultAccounts();

  assert.equal((await svc.send('دخل لي 500 جنيه في كاش')).kind, 'recorded');
  assert.equal(bal(svc, 'كاش'), 50000n);

  const exp = await svc.send('دفعت 120 مواصلات');
  assert.equal(exp.kind, 'clarify'); // 3 accounts: must ask which one
  const done = await svc.send('كاش');
  assert.equal(done.kind, 'recorded');
  assert.equal(done.tx?.category, 'transport');
  assert.equal(bal(svc, 'كاش'), 38000n);

  const ask = await svc.send('حوّلت 300 من الكاش للمحفظة');
  assert.equal(ask.kind, 'confirm');
  assert.equal(bal(svc, 'كاش'), 38000n); // not moved before confirmation
  const tr = await svc.send('نعم');
  assert.equal(tr.kind, 'recorded');
  assert.equal(tr.tx?.type, 'transfer');
  assert.equal(bal(svc, 'كاش'), 8000n);
  assert.equal(bal(svc, 'المحفظة'), 30000n);

  const rep = svc.monthReport();
  assert.equal(rep.income.minor, 50000n);
  assert.equal(rep.expense.minor, 12000n); // the 300 transfer is NOT spending
  assert.ok(svc.engine.verifyIntegrity().ok);
});

test('data survives closing and reopening the app (file-backed SQLite)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'neo-'));
  const file = join(dir, 'neo.db');
  try {
    let { svc, drv } = fresh(file);
    svc.ensureDefaultAccounts();
    await svc.send('دخل لي 1500 جنيه في البنك');
    await svc.send('صرفت 200 اكل من البنك');
    svc.setBudget('food', p('2000', 'EGP'));
    const before = svc.balances().map((r) => [r.account.name, r.balance.minor.toString()]);
    const txCount = svc.engine.history().length;
    drv.close();

    ({ svc, drv } = fresh(file)); // "reopen"
    assert.deepEqual(svc.balances().map((r) => [r.account.name, r.balance.minor.toString()]), before);
    assert.equal(svc.engine.history().length, txCount);
    assert.equal(svc.budgets().length, 1);
    assert.ok(svc.chatHistory().length >= 4);
    assert.ok(svc.engine.verifyIntegrity().ok);
    drv.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('large amounts and "most of the balance" need confirmation; "لا" records nothing', async () => {
  const { svc } = fresh();
  svc.createAccount({ name: 'كاش', kind: 'cash', openingBalance: '10000' });
  const r = await svc.send('صرفت 6000 جنيه');
  assert.equal(r.kind, 'confirm');
  assert.equal(bal(svc, 'كاش'), 1000000n);
  const no = await svc.send('لا');
  assert.equal(no.kind, 'cancelled');
  assert.equal(bal(svc, 'كاش'), 1000000n);

  const r2 = await svc.send('صرفت 6000 جنيه');
  assert.equal(r2.kind, 'confirm');
  const yes = await svc.send('نعم');
  assert.equal(yes.kind, 'recorded');
  assert.equal(bal(svc, 'كاش'), 400000n);
});

test('undo asks first, then reverses with an audit trail', async () => {
  const { svc } = fresh();
  svc.createAccount({ name: 'كاش', kind: 'cash', openingBalance: '1000' });
  const e = await svc.send('صرفت 50 اكل');
  assert.equal(e.kind, 'recorded');
  const ask = await svc.send('الغي اخر عملية');
  assert.equal(ask.kind, 'confirm');
  assert.equal(bal(svc, 'كاش'), 95000n);
  await svc.send('نعم');
  assert.equal(bal(svc, 'كاش'), 100000n);
  assert.ok(svc.isReversed(e.tx!.id));
  assert.ok(svc.engine.auditLog().some((a) => a.action === 'reverse'));
});

test('budgets: set via chat, tracked against real spending, state flips to over', async () => {
  const { svc } = fresh();
  svc.createAccount({ name: 'كاش', kind: 'cash', openingBalance: '5000' });
  const set = await svc.send('ميزانية الأكل 1000');
  assert.equal(set.kind, 'answer');
  await svc.send('صرفت 850 اكل');
  let b = svc.budgetStatus()[0]!;
  assert.equal(b.state, 'warn');
  assert.equal(b.pct, 85);
  await svc.send('صرفت 200 اكل');
  b = svc.budgetStatus()[0]!;
  assert.equal(b.state, 'over');
  assert.equal(b.remaining.minor, -5000n);
  assert.match((await svc.send('حالة الميزانية؟')).reply, /🔴/);
});

test('debts and assets: borrowing and repaying never touch income/expense', () => {
  const { svc } = fresh();
  const cash = svc.createAccount({ name: 'كاش', kind: 'cash', openingBalance: '1000' });
  const loan = svc.createAccount({ name: 'قرض صاحبي', kind: 'debt', openingBalance: '2000' });
  svc.createAccount({ name: 'ذهب', kind: 'other_asset', openingBalance: '5000' });
  let pos = svc.position();
  assert.equal(pos.totalAssets.minor, 600000n);
  assert.equal(pos.totalDebts.minor, 200000n);
  assert.equal(pos.netWorth.minor, 400000n);

  svc.post({ type: 'transfer', fromAccountId: cash.id, toAccountId: loan.id, amount: p('300', 'EGP'), description: 'سداد' });
  pos = svc.position();
  assert.equal(pos.debts[0]!.owed.minor, 170000n);
  assert.equal(pos.netWorth.minor, 400000n);
  assert.equal(svc.monthReport().expense.minor, 0n);
});

test('reconcile creates an adjustment, not a silent edit', () => {
  const { svc } = fresh();
  const a = svc.createAccount({ name: 'كاش', kind: 'cash', openingBalance: '100' });
  const t = svc.reconcile(a.id, '92.50', 'عدّيت الكاش');
  assert.equal(t?.type, 'adjustment');
  assert.equal(bal(svc, 'كاش'), 9250n);
  assert.equal(svc.reconcile(a.id, '92.50', 'again'), null);
  assert.equal(svc.monthReport().expense.minor, 0n);
});

test('backup → wipe → restore reproduces every balance, budget and the audit log', async () => {
  const a = fresh();
  a.svc.ensureDefaultAccounts();
  await a.svc.send('دخل لي 3000 جنيه في البنك');
  await a.svc.send('حولت 500 من البنك للمحفظة');
  await a.svc.send('نعم');
  a.svc.setBudget('food', p('1500', 'EGP'));
  const backup = a.svc.exportBackup();
  const expected = a.svc.balances().map((r) => [r.account.name, r.balance.minor.toString()]);

  const b = fresh(); // a brand-new phone
  b.svc.importBackup(backup);
  assert.deepEqual(b.svc.balances().map((r) => [r.account.name, r.balance.minor.toString()]), expected);
  assert.equal(b.svc.budgets().length, 1);
  assert.equal(b.svc.engine.auditLog().length, a.svc.engine.auditLog().length);
  assert.ok(b.svc.engine.verifyIntegrity().ok);
  // and the restored app keeps working
  assert.equal((await b.svc.send('صرفت 10 اكل من المحفظة')).kind, 'recorded');
});

test('restore rejects corrupt, tampered and wrong-version files WITHOUT touching existing data', async () => {
  const { svc } = fresh();
  svc.createAccount({ name: 'كاش', kind: 'cash', openingBalance: '777' });
  const good = svc.exportBackup();
  const before = bal(svc, 'كاش');

  const tamper = (s: string) => {
    const o = JSON.parse(s) as { body: string; checksum: string };
    return JSON.stringify({ ...o, body: o.body.replace('77700', '99900') });
  };
  const cases: [string, string, string][] = [
    ['not json', 'hello', 'NOT_JSON'],
    ['truncated', good.slice(0, good.length - 40), 'NOT_JSON'],
    ['tampered amount', tamper(good), 'CHECKSUM'],
    ['wrong shape', JSON.stringify({ a: 1 }), 'BAD_SHAPE'],
  ];
  for (const [name, text, code] of cases) {
    assert.throws(() => svc.importBackup(text), (e: BackupError) => e.code === code, name);
  }
  // valid checksum but an internally inconsistent ledger (a posting to an unknown account)
  const o = JSON.parse(good) as { body: string };
  const body = JSON.parse(o.body) as { transactions: { postings: { accountId: string }[] }[] };
  body.transactions[0]!.postings[0]!.accountId = 'ghost';
  const bodyText = JSON.stringify(body);
  const forged = JSON.stringify({ checksum: checksum(bodyText), body: bodyText });
  assert.throws(() => parseBackup(forged), (e: BackupError) => e.code === 'INTEGRITY');
  assert.throws(() => svc.importBackup(forged));
  assert.equal(bal(svc, 'كاش'), before);
  assert.equal(svc.engine.history().length, 1);
});

test('the database itself refuses to rewrite or delete ledger rows', () => {
  const { svc, drv } = fresh();
  svc.createAccount({ name: 'كاش', kind: 'cash', openingBalance: '10' });
  assert.throws(() => drv.raw.exec(`update transactions set description = 'x'`), /append-only/);
  assert.throws(() => drv.raw.exec(`delete from postings`), /append-only/);
  assert.throws(() => drv.raw.exec(`delete from audit_log`), /append-only/);
});

test('a failed disk write rolls memory back: the screen never shows unsaved money', () => {
  const { svc, drv } = fresh();
  const a = svc.createAccount({ name: 'كاش', kind: 'cash', openingBalance: '100' });
  drv.raw.exec(`create trigger boom before insert on postings when new.amount_minor = '-500' begin select raise(abort, 'disk full'); end`);
  assert.throws(() => svc.post({ type: 'expense', accountId: a.id, amount: p('5', 'EGP') }), /disk full/);
  assert.equal(bal(svc, 'كاش'), 10000n);
  assert.equal(svc.engine.history().length, 1);
  assert.equal(svc.post({ type: 'expense', accountId: a.id, amount: p('6', 'EGP') }).type, 'expense'); // still usable
  assert.equal(bal(svc, 'كاش'), 9400n);
});

test('a database damaged outside the app is detected on startup, not silently loaded', () => {
  const dir = mkdtempSync(join(tmpdir(), 'neo-'));
  const file = join(dir, 'neo.db');
  try {
    const { svc, drv } = fresh(file);
    const a = svc.createAccount({ name: 'كاش', kind: 'cash', openingBalance: '100' });
    const b = svc.createAccount({ name: 'بنك', kind: 'bank', openingBalance: '100' });
    svc.post({ type: 'transfer', fromAccountId: a.id, toAccountId: b.id, amount: p('10', 'EGP') });
    // someone edits the file with another tool, bypassing the guard: the transfer no longer nets to zero
    drv.raw.exec(`update meta set value='on' where key='purge'`);
    drv.raw.exec(`update postings set amount_minor='5000' where amount_minor='1000'`);
    drv.raw.exec(`update meta set value='off' where key='purge'`);
    drv.close();

    const drv2 = nodeDriver(file);
    const svc2 = new NeoService(drv2, { now: clock });
    assert.throws(() => svc2.init(), /Integrity check failed|net to zero/);
    drv2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('month report numbers are explained from real data only', async () => {
  const { svc } = fresh();
  assert.match(svc.monthReport().notes[0]!, /مفيش معاملات/);
  svc.createAccount({ name: 'كاش', kind: 'cash', openingBalance: '0' });
  const r = svc.monthReport();
  assert.equal(r.income.minor, 0n);
  assert.equal(r.categories.length, 0);
});

test('double-tap: two identical messages sent at once never create two entries silently', async () => {
  const { svc } = fresh();
  svc.createAccount({ name: 'كاش', kind: 'cash', openingBalance: '1000' });
  const [a, b] = await Promise.all([svc.send('صرفت 50 اكل من كاش'), svc.send('صرفت 50 اكل من كاش')]);
  assert.equal(a.kind, 'recorded');
  assert.equal(b.kind, 'confirm'); // second is held as a possible duplicate
  assert.equal(bal(svc, 'كاش'), 95000n);
});
