import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Ledger } from '../src/engine/ledger.ts';
import { parseAmount as p, money } from '../src/engine/money.ts';
import { projectMonthEnd, roundUpSaving, simulateSaving, monthsToGoal } from '../src/engine/insights.ts';

test('round-up: 43 with step 10 saves 7; exact multiples save 0', () => {
  assert.equal(roundUpSaving(p('43', 'EGP'), p('10', 'EGP')).minor, 700n);
  assert.equal(roundUpSaving(p('50', 'EGP'), p('10', 'EGP')).minor, 0n);
  assert.equal(roundUpSaving(p('43.25', 'EGP'), p('5', 'EGP')).minor, 175n);
});

test('wealth simulator is deterministic and labelled as a projection', () => {
  const d = simulateSaving({ kind: 'daily', amount: p('20', 'EGP') });
  assert.deepEqual(d.results.map((r) => r.total.minor), [
    p('20', 'EGP').minor * 91n, p('20', 'EGP').minor * 182n, p('20', 'EGP').minor * 365n, p('20', 'EGP').minor * 730n,
  ]);
  assert.match(d.disclaimer, /not a guarantee/);
  const pct = simulateSaving({ kind: 'percent_of_income', monthlyIncome: p('10000', 'EGP'), bps: 1500n }, [12]);
  assert.equal(pct.results[0]!.total.minor, p('18000', 'EGP').minor);
  const w = simulateSaving({ kind: 'weekly', amount: p('500', 'EGP') }, [12]);
  assert.equal(w.results[0]!.total.minor, p('500', 'EGP').minor * 52n);
});

test('goal ETA rounds up and handles bad rates', () => {
  assert.equal(monthsToGoal(p('5000', 'EGP'), p('500', 'EGP'), p('1000', 'EGP')), 5);
  assert.equal(monthsToGoal(p('5000', 'EGP'), p('5000', 'EGP'), p('1', 'EGP')), 0);
  assert.equal(monthsToGoal(p('5000', 'EGP'), p('0', 'EGP'), money(0n, 'EGP')), null);
});

function fixture() {
  let n = 0;
  let clock = new Date('2026-12-01T08:00:00Z');
  const ledger = new Ledger({ now: () => clock, newId: () => `i${++n}` });
  const cash = ledger.addAccount({ name: 'Cash', kind: 'cash', currency: 'EGP' });
  ledger.post({ type: 'opening_balance', accountId: cash.id, amount: p('5000', 'EGP'), occurredAt: '2026-12-01T08:00:00Z' });
  return { ledger, cash, setClock: (d: string) => (clock = new Date(d)) };
}

test('month-end projection: pace x remaining days, with assumptions and confidence', () => {
  const { ledger, cash } = fixture();
  // 10 days of spending, 100 EGP/day
  for (let d = 1; d <= 10; d++) {
    ledger.post({ type: 'expense', accountId: cash.id, amount: p('100', 'EGP'), category: 'food', occurredAt: `2026-12-${String(d).padStart(2, '0')}T12:00:00Z` });
  }
  const asOf = new Date('2026-12-10T20:00:00Z');
  const pr = projectMonthEnd(ledger, { currency: 'EGP', asOf });
  assert.equal(pr.monthToDateSpend.minor, p('1000', 'EGP').minor);
  assert.equal(pr.observedDays, 10);
  assert.equal(pr.avgDailySpend.minor, p('100', 'EGP').minor);
  assert.equal(pr.remainingDays, 21);
  // 4000 now - 100*21
  assert.equal(pr.projectedEndBalance.minor, p('1900', 'EGP').minor);
  assert.equal(pr.confidence, 'medium');
  assert.equal(pr.shortfall, false);
  assert.equal(pr.isEstimate, true);
  assert.ok(pr.assumptions.length >= 3);

  const withBills = projectMonthEnd(ledger, { currency: 'EGP', asOf, knownUpcoming: p('2000', 'EGP') });
  assert.equal(withBills.projectedEndBalance.minor, p('-100', 'EGP').minor);
  assert.equal(withBills.shortfall, true);
});

test('a new user with almost no data gets LOW confidence, not a confident number', () => {
  const { ledger, cash } = fixture();
  ledger.post({ type: 'expense', accountId: cash.id, amount: p('300', 'EGP'), occurredAt: '2026-12-12T12:00:00Z' });
  const pr = projectMonthEnd(ledger, { currency: 'EGP', asOf: new Date('2026-12-13T12:00:00Z') });
  assert.equal(pr.confidence, 'low');
  assert.ok(pr.assumptions.some((a) => /weak estimate/.test(a)));
});
