import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Ledger } from '../src/engine/ledger.ts';
import { parseAmount as p } from '../src/engine/money.ts';
import { handleMessage } from '../src/chat/handle.ts';
import { extractAmountTokens, isGrounded, parseUtteranceRules } from '../src/ai/rules.ts';

const NOW = new Date('2026-12-13T12:00:00Z');

function setup() {
  let n = 0;
  const ledger = new Ledger({ now: () => NOW, newId: () => `id${++n}` });
  const cash = ledger.addAccount({ name: 'كاش', kind: 'cash', currency: 'EGP', aliases: ['Cash'] });
  const wallet = ledger.addAccount({ name: 'المحفظة', kind: 'wallet', currency: 'EGP', aliases: [] });
  ledger.post({ type: 'opening_balance', accountId: cash.id, amount: p('1000', 'EGP') });
  ledger.post({ type: 'opening_balance', accountId: wallet.id, amount: p('1000', 'EGP') });
  return { ledger, cash, wallet };
}
const names = ['كاش', 'المحفظة'];

test('extractAmountTokens: finds every amount, ignores durations/quantities', () => {
  const t = extractAmountTokens('كان معايا 500 جنيه واشتريت حاجات بـ120 من 3 ايام').filter((x) => x.isMoney);
  assert.deepEqual(t.map((x) => x.amount), ['500', '120']);
  assert.deepEqual(extractAmountTokens('2 الف و99.50').filter((x) => x.isMoney).map((x) => x.amount), ['2000', '99.50']);
  assert.ok(isGrounded('صرفت 120 اكل', '120', 'EGP'));
  assert.ok(!isGrounded('صرفت 120 اكل', '75.5', 'EGP'));
});

test('REGRESSION 1: "كان معايا 500 واشتريت حاجات للبيت بـ120" never records 500', async () => {
  const { ledger, cash } = setup();
  const text = 'كان معايا 500 جنيه واشتريت حاجات للبيت بـ120';
  const r = await handleMessage(ledger, text, { now: NOW, messageId: 'm1' });
  assert.equal(ledger.balanceOf(cash.id).minor, 100000n, 'nothing may be recorded without confirmation');
  assert.equal(r.kind === 'confirm' || r.kind === 'clarify', true);
  let res = r;
  if (res.kind === 'clarify') res = await handleMessage(ledger, 'كاش', { now: NOW, pending: res.pending });
  assert.equal(res.kind, 'confirm');
  assert.match(res.reply, /120\.00/);
  assert.doesNotMatch(res.reply.split('\n').filter((l) => l.startsWith('•')).join(' '), /500/);
  const done = await handleMessage(ledger, 'نعم', { now: NOW, pending: res.pending });
  assert.equal(done.kind, 'recorded');
  assert.equal(done.tx?.category, 'home');
  assert.equal(ledger.balanceOf(cash.id).minor, 88000n); // 1000 - 120
});

test('REGRESSION 2: expense + sale in one sentence becomes two entries needing confirmation', async () => {
  const { ledger, wallet } = setup();
  const r = await handleMessage(ledger, 'دفعت 1000 للمورد من المحفظة وبعت بـ 1500 من المحفظة', { now: NOW, messageId: 'm2' });
  assert.equal(r.kind, 'confirm');
  assert.equal(ledger.history().length, 2, 'nothing recorded yet');
  const pending = r.pending!;
  assert.equal(pending.kind === 'confirm' && pending.action === 'post' && pending.inputs.length, 2);
  const done = await handleMessage(ledger, 'نعم', { now: NOW, pending });
  assert.equal(done.kind, 'recorded');
  assert.equal(done.txs?.length, 2);
  assert.equal(ledger.balanceOf(wallet.id).minor, 150000n); // 1000 - 1000 + 1500
});

test('batch is all-or-nothing: a failing second entry records nothing', async () => {
  const { ledger } = setup();
  const before = ledger.history().length;
  const r = await handleMessage(ledger, 'صرفت 900 من كاش وصرفت 900 من كاش', { now: NOW });
  assert.equal(r.kind, 'invalid'); // second one lacks funds
  assert.equal(ledger.history().length, before);
});

test('two amounts in one clause: ask which one, never pick the first', async () => {
  const { ledger, cash } = setup();
  const r = await handleMessage(ledger, 'صرفت 50 او 80 اكل من كاش', { now: NOW });
  assert.equal(r.kind, 'clarify');
  assert.match(r.reply, /50/);
  assert.match(r.reply, /80/);
  const c = await handleMessage(ledger, '80', { now: NOW, pending: r.pending });
  assert.equal(c.kind, 'confirm'); // multi-amount sentences are always confirmed
  assert.equal(ledger.balanceOf(cash.id).minor, 100000n);
  const done = await handleMessage(ledger, 'نعم', { now: NOW, pending: c.pending });
  assert.equal(ledger.balanceOf(cash.id).minor, 92000n);
  assert.equal(done.kind, 'recorded');
});

test('correction before execution: "لا، المبلغ كان 150 مش 120"', async () => {
  const { ledger, cash } = setup();
  const r = await handleMessage(ledger, 'حوّلت 120 من كاش للمحفظة', { now: NOW });
  assert.equal(r.kind, 'confirm');
  const fixed = await handleMessage(ledger, 'لا، المبلغ كان 150 مش 120', { now: NOW, pending: r.pending });
  assert.equal(fixed.kind, 'confirm');
  assert.match(fixed.reply, /150\.00/);
  assert.equal(ledger.balanceOf(cash.id).minor, 100000n);
  const done = await handleMessage(ledger, 'نعم', { now: NOW, pending: fixed.pending });
  assert.equal(done.kind, 'recorded');
  assert.equal(ledger.balanceOf(cash.id).minor, 85000n);
});

test('single clear expense is still recorded directly (no needless friction)', async () => {
  const { ledger, cash } = setup();
  const r = await handleMessage(ledger, 'صرفت 50 اكل من كاش', { now: NOW, messageId: 'a' });
  assert.equal(r.kind, 'recorded');
  assert.equal(ledger.balanceOf(cash.id).minor, 95000n);
});

test('balance statement alone is not a transaction', () => {
  assert.equal(parseUtteranceRules('معايا 500 جنيه', NOW, names), null);
});

test('budget with two amounts is not guessed', () => {
  assert.equal(parseUtteranceRules('ميزانية الاكل 2000 بدل 1500', NOW, names), null);
});

test('duplicate protection: identical entry within minutes needs confirmation', async () => {
  const { ledger, cash } = setup();
  const a = await handleMessage(ledger, 'صرفت 50 اكل من كاش', { now: NOW, messageId: 'a' });
  assert.equal(a.kind, 'recorded');
  const b = await handleMessage(ledger, 'صرفت 50 اكل من كاش', { now: NOW, messageId: 'b' });
  assert.equal(b.kind, 'confirm');
  assert.match(b.reply, /تكرار/);
  assert.equal(ledger.balanceOf(cash.id).minor, 95000n);
  const c = await handleMessage(ledger, 'نعم', { now: NOW, pending: b.pending });
  assert.equal(c.kind, 'recorded');
  assert.equal(ledger.balanceOf(cash.id).minor, 90000n);
});

test('same messageId retried is idempotent', async () => {
  const { ledger, cash } = setup();
  await handleMessage(ledger, 'صرفت 50 اكل من كاش', { now: NOW, messageId: 'same' });
  await handleMessage(ledger, 'صرفت 50 اكل من كاش', { now: NOW, messageId: 'same' });
  assert.equal(ledger.balanceOf(cash.id).minor, 95000n);
});

test('findNearDuplicates ignores reversed entries and old ones', () => {
  const { ledger, cash } = setup();
  const input = { type: 'expense' as const, accountId: cash.id, amount: p('20', 'EGP'), category: 'food' };
  const tx = ledger.post(input);
  assert.equal(ledger.findNearDuplicates(input, { now: NOW }).length, 1);
  assert.equal(ledger.findNearDuplicates(input, { now: new Date(NOW.getTime() + 11 * 60_000) }).length, 0);
  ledger.reverse(tx.id, 'test');
  assert.equal(ledger.findNearDuplicates(input, { now: NOW }).length, 0);
});
