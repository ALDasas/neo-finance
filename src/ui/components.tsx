import React from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, TextInput, View, KeyboardAvoidingView, Platform } from 'react-native';
import { C, R, S } from './theme.ts';
import { ROW, TEXT } from './rtl.ts';

export function T(props: { children?: React.ReactNode; size?: number; color?: string; bold?: boolean; style?: object; lines?: number }) {
  return (
    <Text
      numberOfLines={props.lines}
      style={[TEXT, { color: props.color ?? C.text, fontSize: props.size ?? 15, fontWeight: props.bold ? '700' : '400' }, props.style]}
    >
      {props.children}
    </Text>
  );
}

export function Card(props: { children?: React.ReactNode; style?: object; tone?: 'default' | 'green' | 'red' | 'amber' }) {
  const bg = props.tone === 'green' ? C.greenDim : props.tone === 'red' ? C.redDim : props.tone === 'amber' ? C.amberDim : C.card;
  return <View style={[styles.card, { backgroundColor: bg }, props.style]}>{props.children}</View>;
}

export function Btn(props: { label: string; onPress: () => void; kind?: 'primary' | 'ghost' | 'danger'; disabled?: boolean; small?: boolean }) {
  const k = props.kind ?? 'primary';
  const bg = k === 'primary' ? C.green : k === 'danger' ? C.redDim : C.card2;
  const fg = k === 'primary' ? '#06150D' : k === 'danger' ? C.red : C.text;
  return (
    <Pressable
      accessibilityRole="button"
      onPress={props.onPress}
      disabled={props.disabled}
      style={({ pressed }) => [
        styles.btn, { backgroundColor: bg, opacity: props.disabled ? 0.4 : pressed ? 0.8 : 1, paddingVertical: props.small ? 8 : 13 },
        k === 'ghost' && { borderWidth: 1, borderColor: C.border },
      ]}
    >
      <Text style={{ color: fg, fontWeight: '700', fontSize: props.small ? 13 : 15, textAlign: 'center' }}>{props.label}</Text>
    </Pressable>
  );
}

export function Chip(props: { label: string; onPress: () => void; active?: boolean; tone?: 'default' | 'green' | 'red' }) {
  const active = props.active;
  return (
    <Pressable
      onPress={props.onPress}
      style={[
        styles.chip,
        { backgroundColor: active ? C.greenDim : C.card2, borderColor: active ? C.green : C.border },
        props.tone === 'red' && { borderColor: C.red },
      ]}
    >
      <Text style={{ color: active ? C.green : props.tone === 'red' ? C.red : C.text, fontSize: 13, fontWeight: '600' }}>{props.label}</Text>
    </Pressable>
  );
}

export function ChipRow(props: { children?: React.ReactNode }) {
  return <View style={{ flexDirection: ROW, flexWrap: 'wrap', gap: S.sm }}>{props.children}</View>;
}

export function Field(props: {
  label: string; value: string; onChangeText: (s: string) => void; placeholder?: string; numeric?: boolean; multiline?: boolean;
}) {
  return (
    <View style={{ gap: 6 }}>
      <T size={13} color={C.muted}>{props.label}</T>
      <TextInput
        value={props.value}
        onChangeText={props.onChangeText}
        placeholder={props.placeholder}
        placeholderTextColor={C.muted}
        keyboardType={props.numeric ? 'decimal-pad' : 'default'}
        multiline={props.multiline}
        style={[styles.input, TEXT]}
      />
    </View>
  );
}

export function Bar(props: { pct: number; color?: string }) {
  const w = Math.max(0, Math.min(100, props.pct));
  return (
    <View style={styles.barTrack}>
      <View style={{ width: `${w}%`, height: 8, borderRadius: 4, backgroundColor: props.color ?? C.green, alignSelf: ROW === 'row' ? 'flex-start' : 'flex-end' }} />
    </View>
  );
}

export function Sheet(props: { visible: boolean; title: string; onClose: () => void; children?: React.ReactNode }) {
  return (
    <Modal visible={props.visible} animationType="slide" transparent onRequestClose={props.onClose}>
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={styles.sheetBackdrop}>
        <Pressable style={{ flex: 1 }} onPress={props.onClose} />
        <View style={styles.sheet}>
          <View style={{ flexDirection: ROW, justifyContent: 'space-between', alignItems: 'center', marginBottom: S.md }}>
            <T size={18} bold>{props.title}</T>
            <Pressable onPress={props.onClose} hitSlop={12}><Text style={{ color: C.muted, fontSize: 22 }}>✕</Text></Pressable>
          </View>
          <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: S.lg, paddingBottom: S.xl }}>
            {props.children}
          </ScrollView>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

export function Empty(props: { title: string; hint?: string }) {
  return (
    <View style={{ alignItems: 'center', padding: S.xl, gap: S.sm }}>
      <T size={16} bold style={{ textAlign: 'center' }}>{props.title}</T>
      {props.hint ? <T size={13} color={C.muted} style={{ textAlign: 'center' }}>{props.hint}</T> : null}
    </View>
  );
}

export function Header(props: { title: string; sub?: string; right?: React.ReactNode }) {
  return (
    <View style={{ flexDirection: ROW, justifyContent: 'space-between', alignItems: 'center', paddingHorizontal: S.lg, paddingTop: S.lg, paddingBottom: S.md }}>
      <View style={{ flex: 1 }}>
        <T size={24} bold>{props.title}</T>
        {props.sub ? <T size={12} color={C.muted}>{props.sub}</T> : null}
      </View>
      {props.right}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderRadius: R.lg, padding: S.lg, borderWidth: 1, borderColor: C.border, gap: S.sm },
  btn: { borderRadius: R.md, paddingHorizontal: S.lg, justifyContent: 'center' },
  chip: { borderRadius: R.pill, borderWidth: 1, paddingHorizontal: 14, paddingVertical: 8 },
  input: { backgroundColor: C.card2, borderRadius: R.md, borderWidth: 1, borderColor: C.border, color: C.text, paddingHorizontal: 14, paddingVertical: 12, fontSize: 16 },
  barTrack: { height: 8, borderRadius: 4, backgroundColor: C.card2, overflow: 'hidden', width: '100%' },
  sheetBackdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.6)' },
  sheet: { backgroundColor: C.card, borderTopLeftRadius: 26, borderTopRightRadius: 26, padding: S.lg, maxHeight: '88%', borderWidth: 1, borderColor: C.border },
});
