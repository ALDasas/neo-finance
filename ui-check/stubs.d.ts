// Type-check stubs: third-party packages are loosely typed, so this validates OUR code
// (UI -> service/engine calls, props between our components, imports/exports).
declare module 'react' {
  const React: any;
  export default React;
  export function useState<T>(i: T | (() => T)): [T, (v: T | ((p: T) => T)) => void];
  export function useEffect(f: () => void | (() => void), d?: readonly unknown[]): void;
  export function useMemo<T>(f: () => T, d: readonly unknown[]): T;
  export function useCallback<T>(f: T, d: readonly unknown[]): T;
  export function useRef<T>(i?: T | null): { current: T | null };
  export type ReactNode = any;
}
declare module 'react-native' {
  export const View: any, Text: any, TextInput: any, ScrollView: any, Pressable: any, Modal: any, KeyboardAvoidingView: any,
    ActivityIndicator: any, SafeAreaView: any, StatusBar: any, StyleSheet: { create<T>(s: T): T }, Alert: { alert(...a: any[]): void },
    Platform: { OS: string; Version: string | number }, I18nManager: { isRTL: boolean };
  export const FlatList: any;
  export type FlatList<T> = any;
}
declare module 'expo-sqlite' { export function openDatabaseSync(n: string): any; export function deleteDatabaseSync(n: string): void; }
declare module 'expo-file-system';
declare module 'expo-sharing';
declare module 'expo-document-picker';
declare module 'expo' { export function registerRootComponent(c: any): void; }
declare function setTimeout(f: () => void, ms: number): number;
declare function clearTimeout(id: number): void;
declare namespace JSX { interface IntrinsicElements { [k: string]: any } interface IntrinsicAttributes { key?: any } interface ElementChildrenAttribute { children: {} } }
declare namespace React { type ReactNode = any; }
