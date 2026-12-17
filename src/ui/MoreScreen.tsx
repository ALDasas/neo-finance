import React, { useMemo, useState } from 'react';
import { ActivityIndicator, Alert, ScrollView, View } from 'react-native';
import { type NeoService } from '../app/service.ts';
import { BackupError } from '../store/backup.ts';
import { pickBackupText, shareBackup } from '../platform/files.ts';
import { runInAppSelfTest } from '../platform/selfTest.ts';
import { Btn, Card, Header, T } from './components.tsx';
import { C, S } from './theme.ts';
import { ROW } from './rtl.ts';
import { KIND_AR, fmt } from './format.ts';

export function MoreScreen(props: { svc: NeoService; rev: number; bump: () => void }) {
  const { svc } = props;
  const [busy, setBusy] = useState(false);
  const pos = useMemo(() => svc.position(), [svc, props.rev]);

  const doExport = async () => {
    setBusy(true);
    try {
      await shareBackup(svc.exportBackup(), new Date());
    } catch (e) {
      Alert.alert('مقدرتش أعمل النسخة', e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const doRestore = async () => {
    try {
      const text = await pickBackupText();
      if (text === null) return;
      Alert.alert(
        'استعادة نسخة احتياطية',
        'ده هيستبدل كل بياناتك الحالية بمحتوى النسخة. لو مش متأكد، اعمل نسخة احتياطية من الوضع الحالي الأول. نكمل؟',
        [
          { text: 'إلغاء', style: 'cancel' },
          {
            text: 'استبدال واستعادة', style: 'destructive',
            onPress: () => {
              try {
                svc.importBackup(text);
                props.bump();
                Alert.alert('تمت الاستعادة', 'اتحققت من سلامة النسخة قبل الاستبدال.');
              } catch (e) {
                Alert.alert('النسخة مرفوضة — بياناتك الحالية ما اتغيرتش', e instanceof BackupError ? e.message : e instanceof Error ? e.message : String(e));
              }
            },
          },
        ],
      );
    } catch (e) {
      Alert.alert('مقدرتش أقرأ الملف', e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <View style={{ flex: 1 }}>
      <Header title="المزيد" sub="الثروة · الديون · النسخ الاحتياطي" />
      <ScrollView contentContainerStyle={{ padding: S.lg, gap: S.md, paddingBottom: 40 }}>
        <Card tone="green">
          <T size={13} color={C.muted}>صافي ثروتك (أصول − ديون)</T>
          <T size={28} bold>{fmt(pos.netWorth)}</T>
          <View style={{ flexDirection: ROW, gap: S.lg }}>
            <View style={{ flex: 1 }}><T size={11} color={C.muted}>الأصول</T><T size={15} bold color={C.green}>{fmt(pos.totalAssets)}</T></View>
            <View style={{ flex: 1 }}><T size={11} color={C.muted}>الديون</T><T size={15} bold color={C.red}>{fmt(pos.totalDebts)}</T></View>
            <View style={{ flex: 1 }}><T size={11} color={C.muted}>سيولة متاحة</T><T size={15} bold>{fmt(pos.liquid)}</T></View>
          </View>
        </Card>

        <T size={16} bold>الأصول</T>
        {pos.assets.length === 0 ? <T size={13} color={C.muted}>لا يوجد أصول مسجلة. أضف حساب من شاشة الحسابات.</T> : null}
        {pos.assets.map((r) => (
          <Card key={r.account.id} style={{ flexDirection: ROW, justifyContent: 'space-between' }}>
            <View style={{ flex: 1 }}><T size={15}>{r.account.name}</T><T size={11} color={C.muted}>{KIND_AR[r.account.kind]}</T></View>
            <T size={15} bold>{fmt(r.balance)}</T>
          </Card>
        ))}

        <T size={16} bold style={{ marginTop: S.md }}>الديون</T>
        {pos.debts.length === 0 ? <T size={13} color={C.muted}>مفيش ديون مسجلة.</T> : null}
        {pos.debts.map((r) => (
          <Card key={r.account.id} tone="red" style={{ flexDirection: ROW, justifyContent: 'space-between' }}>
            <View style={{ flex: 1 }}><T size={15}>{r.account.name}</T><T size={11} color={C.muted}>{KIND_AR[r.account.kind]} · المتبقي عليك</T></View>
            <T size={15} bold color={C.red}>{fmt(r.owed)}</T>
          </Card>
        ))}
        {pos.excludedForeign > 0 ? <T size={11} color={C.amber}>فيه حسابات بعملة تانية مش محسوبة (مفيش سعر صرف).</T> : null}

        <T size={16} bold style={{ marginTop: S.lg }}>النسخ الاحتياطي</T>
        <Card>
          <T size={13} color={C.muted}>
            بياناتك محفوظة على موبايلك بس. لو مسحت التطبيق أو غيرت الموبايل هتضيع، فاعمل نسخة احتياطية بشكل دوري واحفظها في Drive أو ابعتها لنفسك.
          </T>
          {busy ? <ActivityIndicator color={C.green} /> : null}
          <Btn label="تصدير نسخة احتياطية" onPress={() => void doExport()} disabled={busy} />
          <Btn kind="ghost" label="استعادة من نسخة" onPress={() => void doRestore()} disabled={busy} />
        </Card>

        <T size={16} bold style={{ marginTop: S.lg }}>فحص قاعدة البيانات</T>
        <Card>
          <T size={13} color={C.muted}>بيجرّب قاعدة SQLite على موبايلك بقاعدة مؤقتة منفصلة، ومبيلمسش بياناتك.</T>
          <Btn kind="ghost" label="شغّل الفحص" onPress={() => {
            try {
              const r = runInAppSelfTest();
              const bad = r.results.filter((x) => !x.ok);
              Alert.alert(bad.length === 0 ? 'الفحص نجح ✅' : 'الفحص فشل ❌', `${r.env}\n` + r.results.map((x) => `${x.ok ? '✓' : '✗'} ${x.name}${x.ok ? '' : ': ' + x.detail}`).join('\n'));
            } catch (e) {
              Alert.alert('الفحص وقف', e instanceof Error ? e.message : String(e));
            }
          }} />
        </Card>

        <T size={16} bold style={{ marginTop: S.lg }}>عن NEO</T>
        <Card>
          <T size={13}>• NEO بيشتغل كله على الموبايل، من غير إنترنت ومن غير اشتراكات.</T>
          <T size={13}>• فهم الكلام محلي بالقواعد (كلمات وأنماط مصرية وعربية وإنجليزية)، مش ذكاء اصطناعي توليدي. لو الجملة مش واضحة بيسألك أو بيقولك إنه مفهمش، ومبيخمنش.</T>
          <T size={13}>• كل الحسابات المالية بتتعمل بأرقام صحيحة دقيقة، والسجل مبيتعدلش؛ التصحيح بيتم بعملية عكسية.</T>
          <T size={13}>• التوقعات تقديرية وبتوضح افتراضاتها.</T>
          <Btn kind="ghost" label="مسح سجل المحادثة" onPress={() =>
            Alert.alert('مسح المحادثة', 'ده بيمسح الرسائل بس. حساباتك ومعاملاتك مش هتتأثر.', [
              { text: 'إلغاء', style: 'cancel' },
              { text: 'مسح', style: 'destructive', onPress: () => { svc.clearChat(); props.bump(); } },
            ])
          } />
        </Card>
      </ScrollView>
    </View>
  );
}
