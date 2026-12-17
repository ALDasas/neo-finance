import React, { useCallback, useEffect, useState } from 'react';
import { Alert, Pressable, SafeAreaView, StatusBar, Text, View } from 'react-native';
import { NeoService } from './src/app/service.ts';
import { openExpoDriver } from './src/platform/expoDriver.ts';
import { pickBackupText, saveSnapshot } from './src/platform/files.ts';
import { AccountsScreen } from './src/ui/AccountsScreen.tsx';
import { ChatScreen } from './src/ui/ChatScreen.tsx';
import { MoreScreen } from './src/ui/MoreScreen.tsx';
import { ReportsScreen } from './src/ui/ReportsScreen.tsx';
import { TransactionsScreen } from './src/ui/TransactionsScreen.tsx';
import { Btn, Card, T } from './src/ui/components.tsx';
import { C, S } from './src/ui/theme.ts';
import { ROW } from './src/ui/rtl.ts';

type Tab = 'chat' | 'accounts' | 'tx' | 'reports' | 'more';
const TABS: { id: Tab; label: string; icon: string }[] = [
  { id: 'chat', label: 'NEO', icon: '💬' },
  { id: 'accounts', label: 'الحسابات', icon: '🏦' },
  { id: 'tx', label: 'المعاملات', icon: '🧾' },
  { id: 'reports', label: 'التقارير', icon: '📊' },
  { id: 'more', label: 'المزيد', icon: '⚙️' },
];

type Boot = { state: 'loading' } | { state: 'ready'; svc: NeoService } | { state: 'error'; message: string; svc: NeoService | null };

export default function App() {
  const [boot, setBoot] = useState<Boot>({ state: 'loading' });
  const [tab, setTab] = useState<Tab>('chat');
  const [rev, setRev] = useState(0);
  const bump = useCallback(() => setRev((r) => r + 1), []);

  const open = useCallback(() => {
    void (async () => {
    let svc: NeoService | null = null;
    try {
      svc = new NeoService(openExpoDriver());
      // Updating the app must never put the user's data at risk: if the database needs an upgrade,
      // a verified backup file is written FIRST. If that fails, we stop and do not migrate.
      const pre = svc.preMigrationBackup();
      if (pre) await saveSnapshot(pre.json, `neo-before-upgrade-v${pre.fromVersion}-to-v${pre.toVersion}.json`);
      svc.init();
      setBoot({ state: 'ready', svc });
    } catch (e) {
      setBoot({ state: 'error', message: e instanceof Error ? e.message : String(e), svc });
    }
    })();
  }, []);
  useEffect(open, [open]);

  if (boot.state === 'loading') {
    return <View style={{ flex: 1, backgroundColor: C.bg }} />;
  }

  if (boot.state === 'error') {
    const restore = async () => {
      try {
        const text = await pickBackupText();
        if (text === null || !boot.svc) return;
        boot.svc.importBackup(text);
        open();
      } catch (e) {
        Alert.alert('النسخة مرفوضة', e instanceof Error ? e.message : String(e));
      }
    };
    return (
      <SafeAreaView style={{ flex: 1, backgroundColor: C.bg, padding: S.lg, justifyContent: 'center' }}>
        <StatusBar barStyle="light-content" backgroundColor={C.bg} />
        <Card tone="red">
          <T size={18} bold>NEO مقدرش يفتح بياناتك بأمان</T>
          <T size={13}>{boot.message}</T>
          <T size={12} color={C.muted}>
            مش هنكمل عشان منعرضش أرصدة ممكن تكون غلط. بياناتك الأصلية ما اتمسحتش. لو عندك نسخة احتياطية تقدر تستعيدها.
          </T>
          <Btn label="استعادة من نسخة احتياطية" onPress={() => void restore()} />
          <Btn kind="ghost" label="إعادة المحاولة" onPress={open} />
        </Card>
      </SafeAreaView>
    );
  }

  const { svc } = boot;
  const common = { svc, rev, bump };
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: C.bg }}>
      <StatusBar barStyle="light-content" backgroundColor={C.bg} />
      <View style={{ flex: 1 }}>
        {tab === 'chat' ? <ChatScreen {...common} /> : null}
        {tab === 'accounts' ? <AccountsScreen {...common} /> : null}
        {tab === 'tx' ? <TransactionsScreen {...common} /> : null}
        {tab === 'reports' ? <ReportsScreen {...common} /> : null}
        {tab === 'more' ? <MoreScreen {...common} /> : null}
      </View>
      <View style={{ flexDirection: ROW, borderTopWidth: 1, borderTopColor: C.border, backgroundColor: C.card }}>
        {TABS.map((t) => {
          const active = tab === t.id;
          return (
            <Pressable key={t.id} onPress={() => { setTab(t.id); bump(); }} style={{ flex: 1, alignItems: 'center', paddingVertical: 8, gap: 2 }}>
              <Text style={{ fontSize: 19, opacity: active ? 1 : 0.55 }}>{t.icon}</Text>
              <Text style={{ fontSize: 11, color: active ? C.green : C.muted, fontWeight: active ? '700' : '400' }}>{t.label}</Text>
            </Pressable>
          );
        })}
      </View>
    </SafeAreaView>
  );
}
