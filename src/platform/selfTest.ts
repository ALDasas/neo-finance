import { Platform } from 'react-native';
import * as SQLite from 'expo-sqlite';
import { type CheckResult, runDriverConformance } from '../store/driverConformance.ts';
import { openExpoDriver } from './expoDriver.ts';

/** Runs the shared conformance suite on the REAL expo-sqlite, each check on a throw-away database (user data is never touched). */
export function runInAppSelfTest(): { env: string; results: CheckResult[] } {
  const made: string[] = [];
  const results = runDriverConformance(() => {
    const name = `neo-selftest-${Date.now()}-${made.length}.db`;
    made.push(name);
    return openExpoDriver(name);
  });
  for (const n of made) {
    try { SQLite.deleteDatabaseSync(n); } catch { /* best effort cleanup */ }
  }
  const env = `${Platform.OS} ${String(Platform.Version)}`;
  return { env, results };
}
