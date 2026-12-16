import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseUtteranceRules } from '../src/ai/rules.ts';
import type { Intent } from '../src/ai/intent.ts';

const NOW = new Date('2026-12-13T12:00:00Z');
const NAMES = ['كاش', 'cash', 'المحفظة', 'محفظة', 'wallet', 'البنك', 'bank'];
const rec = (t: string): Extract<Intent, { kind: 'record' }> => {
  const i = parseUtteranceRules(t, NOW, NAMES);
  assert.ok(i && i.kind === 'record', `expected a record intent for: ${t} (got ${JSON.stringify(i)})`);
  return i;
};

test('the three phrases from the product brief', () => {
  const a = rec('دخل لي 500 جنيه');
  assert.deepEqual([a.txType, a.amount], ['income', '500']);
  const b = rec('دفعت 120 مواصلات');
  assert.deepEqual([b.txType, b.amount, b.category], ['expense', '120', 'transport']);
  const c = rec('حوّلت 300 من الكاش للمحفظة');
  assert.deepEqual([c.txType, c.amount, c.account, c.toAccount], ['transfer', '300', 'كاش', 'المحفظة']);
});

test('transfer direction is read from من / إلى / ل, in either word order', () => {
  const x = rec('حولت 100 للمحفظة من البنك');
  assert.deepEqual([x.account, x.toAccount], ['البنك', 'المحفظة']);
  const y = rec('حولت 100 من المحفظة الى الكاش');
  assert.deepEqual([y.account, y.toAccount], ['المحفظة', 'كاش']);
  const z = rec('transfer 50 from bank to cash');
  assert.deepEqual([z.txType, z.account, z.toAccount], ['transfer', 'bank', 'cash']);
});

test('cash withdrawal is a transfer into cash, not an expense', () => {
  const w = rec('سحبت 500 جنيه من البنك');
  assert.equal(w.txType, 'transfer');
  assert.equal(w.account, 'البنك');
  assert.equal(w.toAccount, 'كاش');
});

test('income and expense mention an account', () => {
  const i = rec('دخل لي 2000 جنيه في البنك');
  assert.deepEqual([i.txType, i.account], ['income', 'البنك']);
  const e = rec('اشتريت أكل بـ 90 من المحفظة');
  assert.deepEqual([e.txType, e.account, e.category], ['expense', 'المحفظة', 'food']);
});

test('"الف" multiplies exactly, with no floating point', () => {
  assert.equal(rec('قبضت 2 الف جنيه').amount, '2000');
  assert.equal(rec('قبضت 1.5 الف').amount, '1500');
  assert.equal(rec('قبضت 0.25 الف').amount, '250');
});

test('decimal amounts keep their decimals (regression: "99.50" must not become 99)', () => {
  assert.equal(rec('صرفت 99.50 اكل').amount, '99.50');
  assert.equal(rec('spent 12.75 on coffee.').amount, '12.75');
  assert.equal(rec('دخل لي ١٢٫٥ جنيه').amount, '12.5');
  assert.equal(rec('دفعت 1,250.50 ايجار').amount, '1250.50');
});

test('Arabic-Indic digits are understood', () => {
  assert.equal(rec('صرفت ٢٥٠ جنيه').amount, '250');
});

test('queries and budgets', () => {
  assert.deepEqual(parseUtteranceRules('رصيدي كام؟', NOW, NAMES), { kind: 'query', topic: 'balance', text: 'رصيدي كام؟' });
  const b = parseUtteranceRules('ميزانية الأكل 2000', NOW, NAMES);
  assert.deepEqual(b, { kind: 'set_budget', category: 'food', amount: '2000', currency: null });
  const q = parseUtteranceRules('ميزانية المواصلات؟', NOW, NAMES);
  assert.ok(q && q.kind === 'query' && q.topic === 'budget');
});

test('what it does NOT understand it refuses to guess', () => {
  assert.equal(parseUtteranceRules('النهارده الجو حلو', NOW, NAMES), null);
  assert.equal(parseUtteranceRules('كلمني بكره الساعة 5', NOW, NAMES), null); // number but no money verb
  assert.equal(parseUtteranceRules('', NOW, NAMES), null);
});

test('an account name inside a longer word is not mistaken for the account', () => {
  const i = rec('دفعت 40 بنزين');
  assert.equal(i.account, null);
  assert.equal(i.category, 'transport');
});
