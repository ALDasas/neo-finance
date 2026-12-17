import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Ledger } from '../src/engine/ledger.ts';
import { parseAmount as p } from '../src/engine/money.ts';
import { handleMessage, type Pending } from '../src/chat/handle.ts';
import { parseIntent, IntentError } from '../src/ai/intent.ts';
import { parseUtteranceRules } from '../src/ai/rules.ts';
import { OpenAICompatibleProvider, type LlmProvider } from '../src/ai/provider.ts';

const NOW = new Date('2026-12-13T12:00:00Z');

function setup(opts: { twoAccounts?: boolean } = {}) {
  let n = 0;
  const ledger = new Ledger({ now: () => NOW, newId: () => `id${++n}` });
  const cash = ledger.addAccount({ name: 'Cash', kind: 'cash', currency: 'EGP', aliases: ['كاش'] });
  const wallet = opts.twoAccounts
    ? ledger.addAccount({ name: 'Vodafone Cash', kind: 'wallet', currency: 'EGP', aliases: ['المحفظة'] })
    : undefined;
  ledger.post({ type: 'opening_balance', accountId: cash.id, amount: p('1000', 'EGP') });
  if (wallet) ledger.post({ type: 'opening_balance', accountId: wallet.id, amount: p('2000', 'EGP') });
  return { ledger, cash, wallet };
}

test('Egyptian Arabic expense is recorded via the engine and reply reflects verified balance', async () => {
  const { ledger, cash } = setup();
  const r = await handleMessage(ledger, 'اشتريت أكل بـ 120 جنيه', { now: NOW });
  assert.equal(r.kind, 'recorded');
  assert.equal(r.tx?.category, 'food');
  assert.equal(ledger.balanceOf(cash.id).minor, 88000n);
  assert.match(r.reply, /120\.00 جنيه/);
  assert.match(r.reply, /880\.00 جنيه/);
});

test('Arabic-Indic digits and income phrasing', async () => {
  const { ledger, cash } = setup();
  const r = await handleMessage(ledger, 'دخل لي ١٥٠٠ جنيه من شغل', { now: NOW });
  assert.equal(r.kind, 'recorded');
  assert.equal(r.tx?.type, 'income');
  assert.equal(ledger.balanceOf(cash.id).minor, 250000n);
});

test('ambiguous account → asks, records nothing, then completes from the answer', async () => {
  const { ledger, cash, wallet } = setup({ twoAccounts: true });
  const first = await handleMessage(ledger, 'صرفت 150 جنيه النهارده', { now: NOW });
  assert.equal(first.kind, 'clarify');
  assert.ok(first.pending);
  assert.equal(ledger.history().length, 2); // only the opening balances
  assert.match(first.reply, /Cash/);

  const second = await handleMessage(ledger, 'المحفظة', { now: NOW, pending: first.pending as Pending });
  assert.equal(second.kind, 'recorded');
  assert.equal(ledger.balanceOf(wallet!.id).minor, 185000n);
  assert.equal(ledger.balanceOf(cash.id).minor, 100000n);
});

test('withdrawal is a transfer, never an expense', async () => {
  const { ledger, cash, wallet } = setup({ twoAccounts: true });
  const q = await handleMessage(ledger, 'سحبت 500 جنيه من المحفظة', { now: NOW });
  assert.equal(q.kind, 'confirm'); // Phase 0: every transfer touches 2 accounts, so it is confirmed first
  assert.equal(ledger.balanceOf(wallet!.id).minor, 200000n); // nothing moved yet
  const r = await handleMessage(ledger, 'نعم', { now: NOW, pending: q.pending });
  assert.equal(r.kind, 'recorded');
  assert.equal(r.tx?.type, 'transfer');
  assert.equal(ledger.balanceOf(wallet!.id).minor, 150000n);
  assert.equal(ledger.balanceOf(cash.id).minor, 150000n);
  assert.equal(ledger.summarize('EGP').expense.minor, 0n);
});

test('insufficient funds: no record, honest reply', async () => {
  const { ledger, cash } = setup();
  const r = await handleMessage(ledger, 'صرفت 5000 جنيه', { now: NOW });
  assert.equal(r.kind, 'invalid');
  assert.match(r.reply, /مسجلتش/);
  assert.equal(ledger.balanceOf(cash.id).minor, 100000n);
});

test('English phrasing and undo with audit trail', async () => {
  const { ledger, cash } = setup();
  const r = await handleMessage(ledger, 'spent 60 on coffee', { now: NOW });
  assert.equal(r.kind, 'recorded');
  assert.equal(r.tx?.category, 'food');
  const ask = await handleMessage(ledger, 'undo last', { now: NOW });
  assert.equal(ask.kind, 'confirm');
  assert.equal(ledger.statusOf(r.tx!.id), 'posted'); // nothing changes until the user confirms
  const u = await handleMessage(ledger, 'yes', { now: NOW, pending: ask.pending });
  assert.equal(u.kind, 'reversed');
  assert.equal(ledger.balanceOf(cash.id).minor, 100000n);
  assert.equal(ledger.statusOf(r.tx!.id), 'reversed');
});

test('retrying the same message id does not double-post', async () => {
  const { ledger, cash } = setup();
  await handleMessage(ledger, 'spent 100', { now: NOW, messageId: 'abc' });
  await handleMessage(ledger, 'spent 100', { now: NOW, messageId: 'abc' });
  assert.equal(ledger.balanceOf(cash.id).minor, 90000n);
});

test('balance and spending questions are answered from engine data', async () => {
  const { ledger } = setup();
  await handleMessage(ledger, 'اشتريت أكل بـ 120 جنيه', { now: NOW });
  const b = await handleMessage(ledger, 'رصيدي كام؟', { now: NOW });
  assert.equal(b.kind, 'answer');
  assert.match(b.reply, /880\.00/);
  const s = await handleMessage(ledger, 'فلوسي راحت فين؟', { now: NOW });
  assert.match(s.reply, /120\.00/);
});

test('unclear text is not guessed into a transaction', async () => {
  const { ledger } = setup();
  const r = await handleMessage(ledger, 'النهارده الجو حلو', { now: NOW });
  assert.equal(r.kind, 'unsupported');
  assert.equal(ledger.history().length, 1);
});

test('malformed LLM output is rejected and rules take over', async () => {
  const { ledger } = setup();
  const bad: LlmProvider = { name: 'bad', extractIntent: async () => ({ kind: 'record', txType: 'expense' /* no amount */ }) };
  const r = await handleMessage(ledger, 'spent 20', { now: NOW, provider: bad });
  assert.equal(r.via, 'rules');
  assert.equal(r.kind, 'recorded');
  assert.throws(() => parseIntent({ kind: 'record', txType: 'expense' }), IntentError);
});

test('LLM intent still goes through validation and the engine', async () => {
  const { ledger, cash } = setup();
  const llm: LlmProvider = {
    name: 'fake',
    extractIntent: async () => ({ kind: 'record', txType: 'expense', amount: '75.5', currency: 'EGP', account: 'Cash', category: 'transport', description: 'uber' }),
  };
  const r = await handleMessage(ledger, 'uber 75.5', { now: NOW, provider: llm });
  assert.equal(r.via, 'llm');
  assert.equal(ledger.balanceOf(cash.id).minor, 92450n);
  // Phase 0: an amount that is NOT in the user's words is never recorded; we ask instead
  const ungrounded = await handleMessage(ledger, 'whatever', { now: NOW, provider: llm });
  assert.equal(ungrounded.kind, 'clarify');
  assert.equal(ledger.balanceOf(cash.id).minor, 92450n);
  // an LLM that claims a huge amount cannot bypass the funds rule
  const greedy: LlmProvider = { name: 'g', extractIntent: async () => ({ kind: 'record', txType: 'expense', amount: '99999', account: 'Cash' }) };
  const r2 = await handleMessage(ledger, 'spent 99999 cash', { now: NOW, provider: greedy });
  assert.equal(r2.kind, 'invalid');
});

test('OpenAI-compatible provider: request shape and parsing (mock transport)', async () => {
  let seen: { url: string; body: string; auth: string | undefined } | undefined;
  const provider = new OpenAICompatibleProvider({
    baseUrl: 'https://llm.example/v1/', apiKey: 'sk-test', model: 'm',
    fetchImpl: async (url, init) => {
      seen = { url, body: init.body, auth: init.headers.authorization };
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '{"kind":"reverse_last"}' } }] }) };
    },
  });
  const out = await provider.extractIntent({ text: 'undo', now: NOW.toISOString(), lang: 'en', accounts: [] });
  assert.deepEqual(out, { kind: 'reverse_last' });
  assert.equal(seen?.url, 'https://llm.example/v1/chat/completions');
  assert.equal(seen?.auth, 'Bearer sk-test');
  assert.throws(() => new OpenAICompatibleProvider({ baseUrl: '', apiKey: '', model: '' }), /No LLM provider/);
});

test('rules parser: yesterday date and category hints', () => {
  const i = parseUtteranceRules('دفعت 300 جنيه لأمي امبارح', NOW);
  assert.ok(i && i.kind === 'record');
  if (i.kind === 'record') {
    assert.equal(i.category, 'family');
    assert.equal(i.occurredAt, '2026-12-12T12:00:00.000Z');
  }
});
