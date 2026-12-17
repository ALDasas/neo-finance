import React, { useMemo, useState } from 'react';
import { Alert, FlatList, Pressable, TextInput, View } from 'react-native';
import { type PostInput, type Transaction } from '../engine/ledger.ts';
import { money, parseAmount } from '../engine/money.ts';
import { type NeoService } from '../app/service.ts';
import { uuid } from '../engine/uuid.ts';
import { catLabel } from '../chat/handle.ts';
import { Btn, Card, Chip, ChipRow, Empty, Field, Header, Sheet, T } from './components.tsx';
import { C, R, S } from './theme.ts';
import { ROW, TEXT } from './rtl.ts';
import { EXPENSE_CATS, INCOME_CATS, TYPE_AR, fmt, fmtDateTime } from './format.ts';

type Filter = 'all' | 'income' | 'expense' | 'transfer';

function amountOf(svc: NeoService, t: Transaction) {
  const p = t.postings[0]!;
  const cur = svc.engine.getAccount(p.accountId).currency;
  return money(p.amountMinor < 0n ? -p.amountMinor : p.amountMinor, cur);
}

export function TransactionsScreen(props: { svc: NeoService; rev: number; bump: () => void }) {
  const { svc } = props;
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [showReversed, setShowReversed] = useState(false);
  const [adding, setAdding] = useState(false);
  const [open, setOpen] = useState<Transaction | null>(null);

  const rows = useMemo(
    () => svc.transactions({ ...(q.trim() ? { text: q } : {}), ...(filter !== 'all' ? { type: filter } : {}), includeReversed: showReversed })
      .filter((t) => showReversed || t.type !== 'reversal'),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [svc, q, filter, showReversed, props.rev],
  );

  return (
    <View style={{ flex: 1 }}>
      <Header title="المعاملات" sub={`${rows.length} معاملة`} right={<Btn small label="+ معاملة" onPress={() => setAdding(true)} />} />
      <View style={{ paddingHorizontal: S.lg, gap: S.sm }}>
        <TextInput
          value={q} onChangeText={setQ} placeholder="ابحث في الوصف أو التصنيف…" placeholderTextColor={C.muted}
          style={[TEXT, { backgroundColor: C.card, borderRadius: R.md, borderWidth: 1, borderColor: C.border, color: C.text, paddingHorizontal: 14, paddingVertical: 10, fontSize: 15 }]}
        />
        <ChipRow>
          {(['all', 'income', 'expense', 'transfer'] as Filter[]).map((f) => (
            <Chip key={f} label={f === 'all' ? 'الكل' : TYPE_AR[f]!} active={filter === f} onPress={() => setFilter(f)} />
          ))}
          <Chip label={showReversed ? 'إخفاء الملغي' : 'إظهار الملغي'} active={showReversed} onPress={() => setShowReversed(!showReversed)} />
        </ChipRow>
      </View>
      <FlatList
        data={rows}
        keyExtractor={(t) => t.id}
        contentContainerStyle={{ padding: S.lg, gap: S.sm }}
        ListEmptyComponent={<Empty title="مفيش معاملات" hint="سجّل أول عملية من المحادثة أو من زر «+ معاملة»." />}
        renderItem={({ item: t }) => {
          const reversed = svc.isReversed(t.id);
          const color = reversed ? C.muted : t.type === 'income' ? C.green : t.type === 'expense' ? C.red : C.text;
          const sign = t.type === 'income' ? '+' : t.type === 'expense' ? '−' : '';
          return (
            <Pressable onPress={() => setOpen(t)}>
              <Card style={{ flexDirection: ROW, justifyContent: 'space-between', alignItems: 'center', opacity: reversed ? 0.6 : 1 }}>
                <View style={{ flex: 1 }}>
                  <T size={15} bold lines={1}>{t.description || TYPE_AR[t.type]}</T>
                  <T size={12} color={C.muted}>
                    {TYPE_AR[t.type]}{t.category ? ` · ${catLabel(t.category, 'ar')}` : ''} · {svc.accountName(t.postings[0]!.accountId)}
                    {t.type === 'transfer' ? ` ← ${svc.accountName(t.postings[1]!.accountId)}` : ''}
                  </T>
                  <T size={11} color={C.muted}>{fmtDateTime(t.occurredAt)}{reversed ? '  ·  ملغاة' : ''}</T>
                </View>
                <T size={16} bold color={color} style={reversed ? { textDecorationLine: 'line-through' } : undefined}>
                  {sign}{fmt(amountOf(svc, t))}
                </T>
              </Card>
            </Pressable>
          );
        }}
      />
      <TxForm svc={svc} visible={adding} onClose={() => setAdding(false)} onDone={() => { setAdding(false); props.bump(); }} />
      <TxDetail svc={svc} tx={open} onClose={() => setOpen(null)} onChanged={() => { setOpen(null); props.bump(); }} />
    </View>
  );
}

function TxForm(props: { svc: NeoService; visible: boolean; onClose: () => void; onDone: () => void }) {
  const { svc } = props;
  const [type, setType] = useState<'expense' | 'income' | 'transfer'>('expense');
  const [amount, setAmount] = useState('');
  const [desc, setDesc] = useState('');
  const [cat, setCat] = useState<string | null>(null);
  const [from, setFrom] = useState<string | null>(null);
  const [to, setTo] = useState<string | null>(null);
  const accounts = svc.accounts();

  // One key per form session: a double-tap on "save" can never create two entries.
  const [formKey, setFormKey] = useState(() => `manual:${uuid()}`);
  const reset = () => { setAmount(''); setDesc(''); setCat(null); setFrom(null); setTo(null); setFormKey(`manual:${uuid()}`); };
  const save = (force = false) => {
    try {
      if (!from) throw new Error('اختار الحساب.');
      const acct = svc.engine.getAccount(from);
      const amt = parseAmount(amount, acct.currency);
      let input: PostInput;
      if (type === 'transfer') {
        if (!to) throw new Error('اختار الحساب اللي هتحوّل ليه.');
        input = { type: 'transfer', fromAccountId: from, toAccountId: to, amount: amt, description: desc, source: 'manual', idempotencyKey: formKey };
      } else {
        input = { type, accountId: from, amount: amt, description: desc, ...(cat ? { category: cat } : {}), source: 'manual', idempotencyKey: formKey };
      }
      const dups = force ? [] : svc.findDuplicates(input);
      if (dups.length > 0) {
        Alert.alert('معاملة شبه دي اتسجلت من شوية', 'فيه معاملة بنفس المبلغ والحساب اتسجلت من أقل من 10 دقايق. تسجل تاني؟', [
          { text: 'لا', style: 'cancel' },
          { text: 'سجّل برضه', onPress: () => save(true) },
        ]);
        return;
      }
      svc.post(input);
      reset();
      props.onDone();
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      const code = (e as { code?: string }).code;
      Alert.alert('اتلغت العملية، ومسجلتش حاجة',
        code === 'INSUFFICIENT_FUNDS' ? 'الرصيد مش كفاية في الحساب ده.'
        : code === 'OVERPAYMENT' ? 'المبلغ أكبر من المتبقي على الدين.'
        : code === 'INVALID_AMOUNT' || /Cannot read amount/.test(m) ? 'اكتب مبلغ صحيح أكبر من صفر.'
        : m);
    }
  };

  const cats = type === 'income' ? INCOME_CATS : EXPENSE_CATS;
  return (
    <Sheet visible={props.visible} title="معاملة جديدة" onClose={props.onClose}>
      <ChipRow>
        {(['expense', 'income', 'transfer'] as const).map((t) => (
          <Chip key={t} label={TYPE_AR[t]!} active={type === t} onPress={() => { setType(t); setCat(null); }} />
        ))}
      </ChipRow>
      <Field label="المبلغ" value={amount} onChangeText={setAmount} numeric placeholder="0" />
      <View style={{ gap: 6 }}>
        <T size={13} color={C.muted}>{type === 'income' ? 'داخل على حساب' : type === 'expense' ? 'اتدفع من حساب' : 'من حساب'}</T>
        <ChipRow>{accounts.map((a) => <Chip key={a.id} label={a.name} active={from === a.id} onPress={() => setFrom(a.id)} />)}</ChipRow>
      </View>
      {type === 'transfer' ? (
        <View style={{ gap: 6 }}>
          <T size={13} color={C.muted}>إلى حساب</T>
          <ChipRow>{accounts.filter((a) => a.id !== from).map((a) => <Chip key={a.id} label={a.name} active={to === a.id} onPress={() => setTo(a.id)} />)}</ChipRow>
          <T size={12} color={C.muted}>التحويل بين حساباتك مش بيتحسب دخل ولا مصروف.</T>
        </View>
      ) : (
        <View style={{ gap: 6 }}>
          <T size={13} color={C.muted}>التصنيف</T>
          <ChipRow>{cats.map((c) => <Chip key={c} label={catLabel(c, 'ar')} active={cat === c} onPress={() => setCat(c)} />)}</ChipRow>
        </View>
      )}
      <Field label="وصف (اختياري)" value={desc} onChangeText={setDesc} />
      <Btn label="تسجيل" onPress={() => save()} disabled={amount.trim() === '' || !from} />
    </Sheet>
  );
}

function TxDetail(props: { svc: NeoService; tx: Transaction | null; onClose: () => void; onChanged: () => void }) {
  const { svc, tx } = props;
  if (!tx) return null;
  const reversed = svc.isReversed(tx.id);
  const canReverse = tx.type !== 'reversal' && !reversed;
  const audit = svc.engine.auditLog().filter((a) => a.txId === tx.id);
  const row = (k: string, v: string) => (
    <View style={{ flexDirection: ROW, justifyContent: 'space-between', gap: S.md }}>
      <T size={13} color={C.muted}>{k}</T>
      <T size={14} style={{ flex: 1 }}>{v}</T>
    </View>
  );

  const reverse = () =>
    Alert.alert('عكس العملية', 'هتتسجل عملية عكسية، والعملية الأصلية هتفضل في السجل. متأكد؟', [
      { text: 'إلغاء', style: 'cancel' },
      {
        text: 'عكس', style: 'destructive',
        onPress: () => {
          try { svc.reverse(tx.id, 'عكس يدوي من شاشة المعاملات'); props.onChanged(); }
          catch (e) { Alert.alert('خطأ', e instanceof Error ? e.message : String(e)); }
        },
      },
    ]);

  return (
    <Sheet visible title={TYPE_AR[tx.type] ?? tx.type} onClose={props.onClose}>
      <Card>
        {row('المبلغ', fmt(amountOf(svc, tx)))}
        {row('الوصف', tx.description || '—')}
        {tx.category ? row('التصنيف', catLabel(tx.category, 'ar')) : null}
        {row('الحساب', tx.postings.map((p) => `${svc.accountName(p.accountId)} (${p.amountMinor < 0n ? '−' : '+'})`).join('  ←  '))}
        {row('التاريخ', fmtDateTime(tx.occurredAt))}
        {row('المصدر', tx.source === 'chat' ? 'المحادثة' : tx.source === 'manual' ? 'يدوي' : 'النظام')}
        {row('الحالة', reversed ? 'ملغاة (معكوسة)' : 'سارية')}
      </Card>
      {audit.length > 0 ? (
        <Card>
          <T size={14} bold>سجل المراجعة</T>
          {audit.map((a) => <T key={a.seq} size={12} color={C.muted}>{fmtDateTime(a.at)} · {a.detail}</T>)}
        </Card>
      ) : null}
      {canReverse ? <Btn kind="danger" label="عكس العملية" onPress={reverse} /> : null}
    </Sheet>
  );
}
