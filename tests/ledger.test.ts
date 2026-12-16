import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Ledger, LedgerError } from '../src/engine/ledger.ts';
import { parseAmount as p, money } from '../src/engine/money.ts';

function setup() {
  let n = 0;
  let t = Date.parse('2026-12-10T10:00:00Z');
  const ledger = new Ledger({ now: () => new Date((t += 1000)), newId: () => `id${++n}` });
  const cash = ledger.addAccount({ name: 'Cash', kind: 'cash', currency: 'EGP', aliases: ['كاش'] });
  const bank = ledger.addAccount({ name: 'CIB', kind: 'bank', currency: 'EGP' });
  const wallet = ledger.addAccount({ name: 'Vodafone Cash', kind: 'wallet', currency: 'EGP', aliases: ['المحفظة'] });
  const loan = ledger.addAccount({ name: 'Car loan', kind: 'loan', currency: 'EGP' });
  return { ledger, cash, bank, wallet, loan };
}

test('income and expense update balances exactly', () => {
  const { ledger, cash } = setup();
  ledger.post({ type: 'income', accountId: cash.id, amount: p('2000', 'EGP') });
  ledger.post({ type: 'expense', accountId: cash.id, amount: p('150', 'EGP'), category: 'food' });
  assert.equal(ledger.balanceOf(cash.id).minor, 185000n);
  assert.ok(ledger.verifyIntegrity().ok);
});

test('transfers are not income or expense and conserve money', () => {
  const { ledger, cash, bank } = setup();
  ledger.post({ type: 'income', accountId: bank.id, amount: p('1000', 'EGP') });
  ledger.post({ type: 'transfer', fromAccountId: bank.id, toAccountId: cash.id, amount: p('500', 'EGP') });
  const s = ledger.summarize('EGP');
  assert.equal(s.income.minor, 100000n);
  assert.equal(s.expense.minor, 0n);
  assert.equal(ledger.liquid('EGP').minor, 100000n); // total unchanged by the transfer
  assert.equal(ledger.balanceOf(cash.id).minor, 50000n);
});

test('cannot spend more than the account holds; nothing is recorded on failure', () => {
  const { ledger, cash } = setup();
  ledger.post({ type: 'income', accountId: cash.id, amount: p('100', 'EGP') });
  assert.throws(() => ledger.post({ type: 'expense', accountId: cash.id, amount: p('100.01', 'EGP') }), (e: LedgerError) => e.code === 'INSUFFICIENT_FUNDS');
  assert.equal(ledger.history().length, 1);
  assert.equal(ledger.balanceOf(cash.id).minor, 10000n);
});

test('allowNegative accounts may overdraw', () => {
  const { ledger } = setup();
  const od = ledger.addAccount({ name: 'Overdraft', kind: 'bank', currency: 'EGP', allowNegative: true });
  ledger.post({ type: 'expense', accountId: od.id, amount: p('50', 'EGP') });
  assert.equal(ledger.balanceOf(od.id).minor, -5000n);
});

test('reversal restores balance, keeps history, and is audited', () => {
  const { ledger, cash } = setup();
  ledger.post({ type: 'income', accountId: cash.id, amount: p('500', 'EGP') });
  const e = ledger.post({ type: 'expense', accountId: cash.id, amount: p('120', 'EGP'), category: 'food' });
  const rev = ledger.reverse(e.id, 'typo');
  assert.equal(ledger.balanceOf(cash.id).minor, 50000n);
  assert.equal(ledger.history().length, 3);
  assert.equal(ledger.statusOf(e.id), 'reversed');
  assert.equal(rev.reversesId, e.id);
  assert.equal(ledger.summarize('EGP').expense.minor, 0n);
  assert.throws(() => ledger.reverse(e.id, 'again'), (x: LedgerError) => x.code === 'ALREADY_REVERSED');
  assert.throws(() => ledger.reverse(rev.id, 'x'), (x: LedgerError) => x.code === 'CANNOT_REVERSE_REVERSAL');
  assert.ok(ledger.auditLog().some((a) => a.action === 'reverse' && a.txId === rev.id));
  assert.ok(ledger.verifyIntegrity().ok);
});

test('correction is atomic: a bad replacement leaves everything untouched', () => {
  const { ledger, cash } = setup();
  ledger.post({ type: 'income', accountId: cash.id, amount: p('100', 'EGP') });
  const e = ledger.post({ type: 'expense', accountId: cash.id, amount: p('40', 'EGP') });
  const before = ledger.history().length;
  assert.throws(() => ledger.correct(e.id, { type: 'expense', accountId: cash.id, amount: p('999', 'EGP') }, 'wrong amount'));
  assert.equal(ledger.history().length, before);
  assert.equal(ledger.statusOf(e.id), 'posted');
  assert.equal(ledger.balanceOf(cash.id).minor, 6000n);

  const { replacement } = ledger.correct(e.id, { type: 'expense', accountId: cash.id, amount: p('45', 'EGP') }, 'wrong amount');
  assert.equal(replacement.correctsId, e.id);
  assert.equal(ledger.balanceOf(cash.id).minor, 5500n);
  assert.equal(ledger.summarize('EGP').expense.minor, 4500n);
  assert.ok(ledger.verifyIntegrity().ok);
});

test('idempotency key prevents double posting on retry', () => {
  const { ledger, cash } = setup();
  ledger.post({ type: 'income', accountId: cash.id, amount: p('100', 'EGP') });
  const a = ledger.post({ type: 'expense', accountId: cash.id, amount: p('10', 'EGP'), idempotencyKey: 'm1' });
  const b = ledger.post({ type: 'expense', accountId: cash.id, amount: p('10', 'EGP'), idempotencyKey: 'm1' });
  assert.equal(a.id, b.id);
  assert.equal(ledger.balanceOf(cash.id).minor, 9000n);
});

test('liabilities: paying a loan is a transfer; net worth = assets - debt', () => {
  const { ledger, cash, loan } = setup();
  ledger.post({ type: 'opening_balance', accountId: cash.id, amount: p('10000', 'EGP') });
  ledger.post({ type: 'opening_balance', accountId: loan.id, amount: p('4000', 'EGP') });
  let nw = ledger.netWorth('EGP');
  assert.equal(nw.assets.minor, 1000000n);
  assert.equal(nw.liabilities.minor, 400000n);
  assert.equal(nw.net.minor, 600000n);

  ledger.post({ type: 'transfer', fromAccountId: cash.id, toAccountId: loan.id, amount: p('1000', 'EGP'), description: 'installment' });
  nw = ledger.netWorth('EGP');
  assert.equal(nw.liabilities.minor, 300000n);
  assert.equal(nw.net.minor, 600000n); // paying debt from cash does not change net worth
  assert.equal(ledger.summarize('EGP').expense.minor, 0n);
  assert.throws(() => ledger.post({ type: 'transfer', fromAccountId: cash.id, toAccountId: loan.id, amount: p('3000.01', 'EGP') }), (e: LedgerError) => e.code === 'OVERPAYMENT');
});

test('net worth never guesses exchange rates', () => {
  const { ledger, cash } = setup();
  const usd = ledger.addAccount({ name: 'USD stash', kind: 'cash', currency: 'USD' });
  ledger.post({ type: 'opening_balance', accountId: cash.id, amount: p('1000', 'EGP') });
  ledger.post({ type: 'opening_balance', accountId: usd.id, amount: p('10', 'USD') });
  const without = ledger.netWorth('EGP');
  assert.equal(without.net.minor, 100000n);
  assert.equal(without.excluded.length, 1);
  const withRate = ledger.netWorth('EGP', { USD: '50' });
  assert.equal(withRate.net.minor, 150000n);
  assert.equal(withRate.excluded.length, 0);
});

test('cross-currency transfer demands the received amount', () => {
  const { ledger, cash } = setup();
  const usd = ledger.addAccount({ name: 'USD', kind: 'bank', currency: 'USD' });
  ledger.post({ type: 'opening_balance', accountId: cash.id, amount: p('1000', 'EGP') });
  assert.throws(() => ledger.post({ type: 'transfer', fromAccountId: cash.id, toAccountId: usd.id, amount: p('500', 'EGP') }), (e: LedgerError) => e.code === 'TO_AMOUNT_REQUIRED');
  ledger.post({ type: 'transfer', fromAccountId: cash.id, toAccountId: usd.id, amount: p('500', 'EGP'), toAmount: p('10', 'USD') });
  assert.equal(ledger.balanceOf(usd.id).minor, 1000n);
  assert.ok(ledger.verifyIntegrity().ok);
});

test('input validation', () => {
  const { ledger, cash, bank } = setup();
  assert.throws(() => ledger.post({ type: 'income', accountId: cash.id, amount: money(0n, 'EGP') }), (e: LedgerError) => e.code === 'INVALID_AMOUNT');
  assert.throws(() => ledger.post({ type: 'income', accountId: cash.id, amount: p('5', 'USD') }));
  assert.throws(() => ledger.post({ type: 'transfer', fromAccountId: cash.id, toAccountId: cash.id, amount: p('5', 'EGP') }), (e: LedgerError) => e.code === 'SAME_ACCOUNT');
  assert.throws(() => ledger.post({ type: 'adjustment', accountId: bank.id, delta: p('5', 'EGP'), reason: ' ' }), (e: LedgerError) => e.code === 'REASON_REQUIRED');
  assert.throws(() => ledger.post({ type: 'income', accountId: cash.id, amount: p('5', 'EGP'), occurredAt: 'nope' }), (e: LedgerError) => e.code === 'INVALID_DATE');
  assert.throws(() => ledger.addAccount({ name: 'cash', kind: 'cash', currency: 'EGP' }), (e: LedgerError) => e.code === 'DUPLICATE_ACCOUNT');
});

test('adjustment is the only way to fix drift after activity', () => {
  const { ledger, cash } = setup();
  ledger.post({ type: 'opening_balance', accountId: cash.id, amount: p('100', 'EGP') });
  assert.throws(() => ledger.post({ type: 'opening_balance', accountId: cash.id, amount: p('1', 'EGP') }), (e: LedgerError) => e.code === 'OPENING_BALANCE_TOO_LATE');
  ledger.post({ type: 'adjustment', accountId: cash.id, delta: p('-7.5', 'EGP'), reason: 'counted cash' });
  assert.equal(ledger.balanceOf(cash.id).minor, 9250n);
  assert.equal(ledger.summarize('EGP').expense.minor, 0n); // adjustments are not spending
});

test('history objects are frozen', () => {
  const { ledger, cash } = setup();
  const tx = ledger.post({ type: 'income', accountId: cash.id, amount: p('1', 'EGP') });
  assert.throws(() => { (tx as { description: string }).description = 'hacked'; }, TypeError);
});

test('alias lookup tolerates Arabic variants and "ال"', () => {
  const { ledger, wallet } = setup();
  assert.equal(ledger.findAccount('محفظة')[0]?.id, wallet.id);
  assert.equal(ledger.findAccount('المحفظة')[0]?.id, wallet.id);
  assert.equal(ledger.findAccount('الكاش')[0]?.name, 'Cash');
});
