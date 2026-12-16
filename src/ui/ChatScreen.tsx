import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, FlatList, KeyboardAvoidingView, Platform, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { type NeoService } from '../app/service.ts';
import { type ChatRow } from '../store/sql.ts';
import { Btn, Card, Chip, T } from './components.tsx';
import { C, R, S } from './theme.ts';
import { LEFT_SIDE, RIGHT_SIDE, ROW, TEXT } from './rtl.ts';

const EXAMPLES = ['دخل لي 500 جنيه', 'دفعت 120 مواصلات', 'حوّلت 300 من الكاش للمحفظة', 'رصيدي كام؟', 'صرفت كام الشهر ده؟', 'ميزانية الأكل 2000'];

function bubbleStyle(row: ChatRow) {
  if (row.role === 'user') return { bg: C.greenDim, border: '#1D5A3A', align: RIGHT_SIDE };
  if (row.kind === 'recorded' || row.kind === 'reversed') return { bg: C.card, border: C.green, align: LEFT_SIDE };
  if (row.kind === 'invalid' || row.kind === 'error') return { bg: C.redDim, border: C.red, align: LEFT_SIDE };
  if (row.kind === 'confirm') return { bg: C.amberDim, border: C.amber, align: LEFT_SIDE };
  return { bg: C.card, border: C.border, align: LEFT_SIDE };
}

export function ChatScreen(props: { svc: NeoService; rev: number; bump: () => void }) {
  const { svc } = props;
  const [rows, setRows] = useState<ChatRow[]>(() => svc.chatHistory());
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [, force] = useState(0);
  const list = useRef<FlatList<ChatRow>>(null);

  const reload = useCallback(() => setRows(svc.chatHistory()), [svc]);
  useEffect(() => reload(), [props.rev, reload]);
  useEffect(() => {
    const t = setTimeout(() => list.current?.scrollToEnd({ animated: true }), 60);
    return () => clearTimeout(t);
  }, [rows.length]);

  const send = useCallback(
    async (msg: string) => {
      const m = msg.trim();
      if (!m || busy) return;
      setText('');
      setBusy(true);
      try {
        await svc.send(m);
      } finally {
        setBusy(false);
        reload();
        props.bump();
        force((x) => x + 1);
      }
    },
    [busy, svc, reload, props],
  );

  const accounts = svc.accounts();
  const pending = svc.pendingState;

  let chips: string[] = [];
  if (pending?.kind === 'confirm') chips = ['نعم', 'لا'];
  else if (pending?.kind === 'clarify' && (pending.field === 'account' || pending.field === 'toAccount')) chips = accounts.map((a) => a.name);
  else if (accounts.length > 0) chips = EXAMPLES;

  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <View style={styles.top}>
        <View style={{ flexDirection: ROW, alignItems: 'center', gap: S.sm }}>
          <View style={styles.dot} />
          <T size={22} bold>NEO</T>
        </View>
        <T size={11} color={C.muted}>مساعدك المالي · بيشتغل على موبايلك بدون إنترنت · فهم محلي بالقواعد (مش ذكاء اصطناعي توليدي)</T>
      </View>

      {accounts.length === 0 ? (
        <View style={{ padding: S.lg }}>
          <Card>
            <T size={17} bold>ابدأ بحساباتك</T>
            <T size={13} color={C.muted}>
              NEO بيسجل فلوسك على حسابات (كاش، محفظة، بنك). تقدر تعمل الحسابات الأساسية بضغطة، وتحط رصيدك الافتتاحي بعدين من شاشة الحسابات.
            </T>
            <Btn
              label="إنشاء كاش + محفظة + بنك"
              onPress={() => {
                svc.ensureDefaultAccounts();
                props.bump();
                force((x) => x + 1);
              }}
            />
          </Card>
        </View>
      ) : null}

      <FlatList
        ref={list}
        data={rows}
        keyExtractor={(_, i) => String(i)}
        contentContainerStyle={{ padding: S.lg, gap: S.md, flexGrow: 1 }}
        ListEmptyComponent={
          accounts.length > 0 ? (
            <Card>
              <T size={15}>أهلاً! اكتب عمليتك زي ما بتتكلم، وأنا هسجلها وأحدّث رصيدك.</T>
              <T size={13} color={C.muted}>أمثلة: «دخل لي 500 جنيه» · «دفعت 120 مواصلات» · «حوّلت 300 من الكاش للمحفظة»</T>
            </Card>
          ) : null
        }
        renderItem={({ item }) => {
          const b = bubbleStyle(item);
          return (
            <View style={[styles.bubble, { backgroundColor: b.bg, borderColor: b.border, alignSelf: b.align }]}>
              <Text selectable style={[TEXT, { color: C.text, fontSize: 15, lineHeight: 23 }]}>{item.content}</Text>
            </View>
          );
        }}
        ListFooterComponent={busy ? <ActivityIndicator color={C.green} style={{ margin: S.md }} /> : null}
      />

      {chips.length > 0 ? (
        <View style={{ maxHeight: 54 }}>
          <FlatList
            horizontal
            data={chips}
            keyExtractor={(c) => c}
            inverted={ROW === 'row'}
            contentContainerStyle={{ paddingHorizontal: S.lg, gap: S.sm, alignItems: 'center' }}
            showsHorizontalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
            renderItem={({ item }) => <Chip label={item} onPress={() => void send(item)} tone={item === 'لا' ? 'red' : 'default'} active={item === 'نعم'} />}
          />
        </View>
      ) : null}

      <View style={styles.inputBar}>
        <Pressable
          accessibilityLabel="إرسال"
          disabled={busy || text.trim() === ''}
          onPress={() => void send(text)}
          style={[styles.send, { opacity: busy || text.trim() === '' ? 0.4 : 1 }]}
        >
          <Text style={{ color: '#06150D', fontSize: 20, fontWeight: '800' }}>↑</Text>
        </Pressable>
        <TextInput
          value={text}
          onChangeText={setText}
          placeholder="اكتب عمليتك هنا…"
          placeholderTextColor={C.muted}
          multiline
          onSubmitEditing={() => void send(text)}
          style={[styles.input, TEXT]}
        />
      </View>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  top: { paddingHorizontal: S.lg, paddingTop: S.lg, paddingBottom: S.sm, gap: 2 },
  dot: { width: 10, height: 10, borderRadius: 5, backgroundColor: C.green },
  bubble: { maxWidth: '86%', borderRadius: R.lg, borderWidth: 1, paddingHorizontal: 14, paddingVertical: 10 },
  inputBar: { flexDirection: ROW, alignItems: 'flex-end', gap: S.sm, padding: S.md, borderTopWidth: 1, borderTopColor: C.border, backgroundColor: C.bg },
  input: { flex: 1, minHeight: 46, maxHeight: 120, backgroundColor: C.card, borderRadius: 23, borderWidth: 1, borderColor: C.border, color: C.text, paddingHorizontal: 16, paddingVertical: 10, fontSize: 16 },
  send: { width: 46, height: 46, borderRadius: 23, backgroundColor: C.green, alignItems: 'center', justifyContent: 'center' },
});
