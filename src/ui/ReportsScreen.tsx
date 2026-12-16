import React, { useMemo, useState } from 'react';
import { Alert, ScrollView, View } from 'react-native';
import { parseAmount } from '../engine/money.ts';
import { type NeoService } from '../app/service.ts';
import { catLabel } from '../chat/handle.ts';
import { Bar, Btn, Card, Chip, ChipRow, Empty, Field, Header, Sheet, T } from './components.tsx';
import { C, S } from './theme.ts';
import { ROW } from './rtl.ts';
import { EXPENSE_CATS, fmt } from './format.ts';

const CONF_AR = { low: 'ضعيفة', medium: 'متوسطة', high: 'عالية' } as const;

export function ReportsScreen(props: { svc: NeoService; rev: number; bump: () => void }) {
  const { svc } = props;
  const [adding, setAdding] = useState(false);
  const report = useMemo(() => svc.monthReport(), [svc, props.rev]);
  const budgets = useMemo(() => svc.budgetStatus(), [svc, props.rev]);
  const p = report.projection;
  const empty = report.income.minor === 0n && report.expense.minor === 0n;

  return (
    <View style={{ flex: 1 }}>
      <Header title="التقارير" sub="الشهر الحالي · من بياناتك الفعلية بس" />
      <ScrollView contentContainerStyle={{ padding: S.lg, gap: S.md, paddingBottom: 40 }}>
        <View style={{ flexDirection: ROW, gap: S.md }}>
          <Card tone="green" style={{ flex: 1 }}><T size={12} color={C.muted}>الدخل</T><T size={16} bold color={C.green}>{fmt(report.income)}</T></Card>
          <Card tone="red" style={{ flex: 1 }}><T size={12} color={C.muted}>المصروف</T><T size={16} bold color={C.red}>{fmt(report.expense)}</T></Card>
        </View>
        <Card>
          <T size={12} color={C.muted}>الصافي (دخل − مصروف)</T>
          <T size={22} bold color={report.net.minor < 0n ? C.red : C.text}>{fmt(report.net)}</T>
          <T size={11} color={C.muted}>التحويلات بين حساباتك مش محسوبة هنا.</T>
        </Card>

        {empty ? <Empty title="لسه مفيش بيانات الشهر ده" hint="سجّل معاملات وهتظهر هنا التحليلات." /> : (
          <>
            <Card>
              <T size={15} bold>فلوسي راحت فين؟</T>
              {report.categories.length === 0 ? <T size={13} color={C.muted}>مفيش مصروفات متسجلة.</T> : null}
              {report.categories.map((c) => (
                <View key={c.category} style={{ gap: 4 }}>
                  <View style={{ flexDirection: ROW, justifyContent: 'space-between' }}>
                    <T size={14}>{c.label}</T>
                    <T size={13} color={C.muted}>{fmt(c.expense)} · {c.share}%</T>
                  </View>
                  <Bar pct={c.share} />
                </View>
              ))}
            </Card>

            {report.notes.length > 0 ? (
              <Card tone="amber">
                <T size={15} bold>ملاحظات NEO</T>
                {report.notes.map((n, i) => <T key={i} size={13}>• {n}</T>)}
              </Card>
            ) : null}

            <Card>
              <T size={15} bold>توقع آخر الشهر (تقدير)</T>
              <T size={22} bold color={p.shortfall ? C.red : C.text}>{fmt(p.projectedEndBalance)}</T>
              <T size={12} color={C.muted}>درجة الثقة: {CONF_AR[p.confidence]} · متوسط الصرف اليومي {fmt(p.avgDailySpend)} · باقي {p.remainingDays} يوم</T>
              {p.assumptions.map((a, i) => <T key={i} size={11} color={C.muted}>– {a}</T>)}
              <T size={11} color={C.amber}>ده تقدير مش مضمون، وبيتغير مع كل عملية جديدة.</T>
            </Card>
          </>
        )}

        <View style={{ flexDirection: ROW, justifyContent: 'space-between', alignItems: 'center', marginTop: S.md }}>
          <T size={18} bold>الميزانيات</T>
          <Btn small kind="ghost" label="+ ميزانية" onPress={() => setAdding(true)} />
        </View>
        {budgets.length === 0 ? <Empty title="مفيش ميزانيات" hint="مثال في المحادثة: «ميزانية الأكل 2000»" /> : null}
        {budgets.map((b) => (
          <Card key={b.category} tone={b.state === 'over' ? 'red' : 'default'}>
            <View style={{ flexDirection: ROW, justifyContent: 'space-between' }}>
              <T size={15} bold>{b.label}</T>
              <T size={13} color={b.state === 'over' ? C.red : b.state === 'warn' ? C.amber : C.green}>
                {b.state === 'over' ? 'عدّيت الميزانية' : b.state === 'warn' ? 'قربت تخلص' : 'تمام'} · {b.pct}%
              </T>
            </View>
            <Bar pct={b.pct} color={b.state === 'over' ? C.red : b.state === 'warn' ? C.amber : C.green} />
            <T size={12} color={C.muted}>صرفت {fmt(b.spent)} من {fmt(b.limit)} · المتبقي {fmt(b.remaining)}</T>
            <Btn small kind="ghost" label="حذف الميزانية" onPress={() =>
              Alert.alert('حذف الميزانية', `حذف ميزانية ${b.label}؟ المعاملات مش هتتأثر.`, [
                { text: 'إلغاء', style: 'cancel' },
                { text: 'حذف', style: 'destructive', onPress: () => { svc.removeBudget(b.category); props.bump(); } },
              ])
            } />
          </Card>
        ))}
      </ScrollView>
      <AddBudget svc={svc} visible={adding} onClose={() => setAdding(false)} onDone={() => { setAdding(false); props.bump(); }} />
    </View>
  );
}

function AddBudget(props: { svc: NeoService; visible: boolean; onClose: () => void; onDone: () => void }) {
  const [cat, setCat] = useState<string | null>(null);
  const [limit, setLimit] = useState('');
  const save = () => {
    try {
      if (!cat) throw new Error('اختار التصنيف.');
      props.svc.setBudget(cat, parseAmount(limit, props.svc.currency));
      setCat(null); setLimit('');
      props.onDone();
    } catch (e) {
      Alert.alert('خطأ', /Cannot read amount|INVALID_AMOUNT/.test(String(e)) ? 'اكتب مبلغ صحيح أكبر من صفر.' : e instanceof Error ? e.message : String(e));
    }
  };
  return (
    <Sheet visible={props.visible} title="ميزانية شهرية" onClose={props.onClose}>
      <View style={{ gap: 6 }}>
        <T size={13} color={C.muted}>التصنيف</T>
        <ChipRow>{EXPENSE_CATS.filter((c) => c !== 'uncategorized').map((c) => <Chip key={c} label={catLabel(c, 'ar')} active={cat === c} onPress={() => setCat(c)} />)}</ChipRow>
      </View>
      <Field label="الحد الشهري" value={limit} onChangeText={setLimit} numeric placeholder="2000" />
      <Btn label="حفظ" onPress={save} disabled={!cat || limit.trim() === ''} />
    </Sheet>
  );
}
