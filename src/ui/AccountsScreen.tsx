import React, { useState } from 'react';
import { Alert, FlatList, Pressable, View } from 'react-native';
import { type AccountKind, type Account } from '../engine/ledger.ts';
import { type Money } from '../engine/money.ts';
import { type NeoService } from '../app/service.ts';
import { Btn, Card, Chip, ChipRow, Empty, Field, Header, Sheet, T } from './components.tsx';
import { C, S } from './theme.ts';
import { ROW } from './rtl.ts';
import { KIND_AR, fmt } from './format.ts';

const ASSET_KINDS: AccountKind[] = ['cash', 'wallet', 'bank', 'crypto', 'other_asset'];
const DEBT_KINDS: AccountKind[] = ['debt', 'loan', 'installment'];
const isDebt = (k: AccountKind) => DEBT_KINDS.includes(k);

function errText(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  if (/DUPLICATE|already exists/i.test(m)) return 'فيه حساب بنفس الاسم.';
  if (/Cannot read amount|INVALID_AMOUNT/i.test(m)) return 'المبلغ مش مفهوم. اكتب أرقام بس، مثال: 1500 أو 99.50';
  if (/at most 2 decimal/i.test(m)) return 'الجنيه بيقبل رقمين بعد العلامة العشرية بس.';
  return m;
}

export function AccountsScreen(props: { svc: NeoService; rev: number; bump: () => void }) {
  const { svc } = props;
  const [adding, setAdding] = useState(false);
  const [sel, setSel] = useState<{ account: Account; balance: Money } | null>(null);

  const rows = svc.balances();
  const assets = rows.filter((r) => !isDebt(r.account.kind));
  const debts = rows.filter((r) => isDebt(r.account.kind));

  const renderRow = (r: { account: Account; balance: Money }) => (
    <Pressable key={r.account.id} onPress={() => setSel(r)}>
      <Card style={{ flexDirection: ROW, justifyContent: 'space-between', alignItems: 'center' }}>
        <View style={{ flex: 1 }}>
          <T size={16} bold>{r.account.name}</T>
          <T size={12} color={C.muted}>{KIND_AR[r.account.kind]}</T>
        </View>
        <T size={17} bold color={isDebt(r.account.kind) ? C.red : r.balance.minor < 0n ? C.red : C.text}>
          {fmt(isDebt(r.account.kind) ? { ...r.balance, minor: -r.balance.minor } : r.balance)}
        </T>
      </Card>
    </Pressable>
  );

  return (
    <View style={{ flex: 1 }}>
      <Header title="الحسابات" sub="كل فلوسك في مكان واحد" right={<Btn small label="+ حساب" onPress={() => setAdding(true)} />} />
      <FlatList
        data={[{ k: 'a' }]}
        keyExtractor={(x) => x.k}
        contentContainerStyle={{ padding: S.lg, gap: S.md }}
        renderItem={() => (
          <View style={{ gap: S.md }}>
            {rows.length === 0 ? <Empty title="مفيش حسابات لسه" hint="اضغط «+ حساب» أو ارجع للمحادثة وأنشئ الحسابات الأساسية." /> : null}
            {assets.length > 0 ? <T size={13} color={C.muted}>الأصول</T> : null}
            {assets.map(renderRow)}
            {debts.length > 0 ? <T size={13} color={C.muted} style={{ marginTop: S.md }}>الديون (المتبقي عليك)</T> : null}
            {debts.map(renderRow)}
          </View>
        )}
      />

      <AddAccount svc={svc} visible={adding} onClose={() => setAdding(false)} onDone={() => { setAdding(false); props.bump(); }} />
      <AccountSheet svc={svc} sel={sel} onClose={() => setSel(null)} onChanged={() => { setSel(null); props.bump(); }} />
    </View>
  );
}

function AddAccount(props: { svc: NeoService; visible: boolean; onClose: () => void; onDone: () => void }) {
  const [name, setName] = useState('');
  const [kind, setKind] = useState<AccountKind>('cash');
  const [opening, setOpening] = useState('');
  const debt = isDebt(kind);

  const save = () => {
    try {
      props.svc.createAccount({ name, kind, openingBalance: opening });
      setName(''); setOpening(''); setKind('cash');
      props.onDone();
    } catch (e) {
      Alert.alert('مقدرتش أنشئ الحساب', errText(e));
    }
  };

  return (
    <Sheet visible={props.visible} title="حساب جديد" onClose={props.onClose}>
      <Field label="اسم الحساب" value={name} onChangeText={setName} placeholder="مثال: كاش، فودافون كاش، بنك مصر" />
      <View style={{ gap: 6 }}>
        <T size={13} color={C.muted}>النوع</T>
        <ChipRow>
          {[...ASSET_KINDS, ...DEBT_KINDS].map((k) => (
            <Chip key={k} label={KIND_AR[k] ?? k} active={kind === k} onPress={() => setKind(k)} />
          ))}
        </ChipRow>
      </View>
      <Field
        label={debt ? 'المبلغ المتبقي عليك (اختياري)' : 'الرصيد الحالي (اختياري)'}
        value={opening} onChangeText={setOpening} numeric placeholder="0"
      />
      <T size={12} color={C.muted}>
        الرصيد ده بيتسجل كـ«رصيد افتتاحي» مش دخل. الحسابات بالجنيه المصري.
      </T>
      <Btn label="حفظ الحساب" onPress={save} disabled={name.trim() === ''} />
    </Sheet>
  );
}

function AccountSheet(props: { svc: NeoService; sel: { account: Account; balance: Money } | null; onClose: () => void; onChanged: () => void }) {
  const { svc, sel } = props;
  const [counted, setCounted] = useState('');
  const [rename, setRename] = useState('');
  if (!sel) return null;
  const a = sel.account;

  const doReconcile = () => {
    try {
      const t = svc.reconcile(a.id, counted, 'تسوية: الرصيد الفعلي بعد العدّ');
      setCounted('');
      Alert.alert(t ? 'تمت التسوية' : 'الرصيد مطابق', t ? 'اتسجل قيد تسوية. التاريخ القديم ما اتغيرش.' : 'مفيش فرق.');
      props.onChanged();
    } catch (e) {
      Alert.alert('خطأ', errText(e));
    }
  };
  const doRename = () => {
    try {
      svc.updateAccount(a.id, { name: rename });
      setRename('');
      props.onChanged();
    } catch (e) {
      Alert.alert('خطأ', errText(e));
    }
  };
  const doArchive = () =>
    Alert.alert('أرشفة الحساب', `هتخفي "${a.name}" من القوائم. لازم رصيده يكون صفر. السجل التاريخي بيفضل محفوظ.`, [
      { text: 'إلغاء', style: 'cancel' },
      {
        text: 'أرشفة', style: 'destructive',
        onPress: () => {
          try { svc.archiveAccount(a.id); props.onChanged(); } catch (e) { Alert.alert('مينفعش', 'الرصيد لازم يبقى صفر قبل الأرشفة. حوّل الباقي أو سدّده الأول.'); }
        },
      },
    ]);

  return (
    <Sheet visible title={a.name} onClose={props.onClose}>
      <Card>
        <T size={13} color={C.muted}>{KIND_AR[a.kind]}</T>
        <T size={26} bold>{fmt(isDebt(a.kind) ? { ...sel.balance, minor: -sel.balance.minor } : sel.balance)}</T>
        {isDebt(a.kind) ? <T size={12} color={C.muted}>ده المتبقي عليك. التسديد بيتسجل تحويل من حساب فلوسك لحساب الدين.</T> : null}
      </Card>
      <Card>
        <T size={15} bold>تسوية الرصيد</T>
        <T size={12} color={C.muted}>لو عدّيت الفلوس الفعلية واختلفت عن NEO، اكتب الرصيد الصح وهيتسجل قيد تسوية (من غير ما يتغير التاريخ).</T>
        <Field label="الرصيد الفعلي" value={counted} onChangeText={setCounted} numeric />
        <Btn kind="ghost" label="تسوية" onPress={doReconcile} disabled={counted.trim() === ''} />
      </Card>
      <Card>
        <T size={15} bold>تغيير الاسم</T>
        <Field label="الاسم الجديد" value={rename} onChangeText={setRename} />
        <Btn kind="ghost" label="حفظ الاسم" onPress={doRename} disabled={rename.trim() === ''} />
      </Card>
      <Btn kind="danger" label="أرشفة الحساب" onPress={doArchive} />
    </Sheet>
  );
}
