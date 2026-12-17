import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runDriverConformance } from '../src/store/driverConformance.ts';
import { nodeDriver } from './helpers.ts';

test('SQL driver conformance suite passes on node:sqlite (same suite runs in-app on expo-sqlite)', () => {
  const res = runDriverConformance(() => nodeDriver(':memory:'));
  const bad = res.filter((r) => !r.ok);
  assert.deepEqual(bad, []);
  assert.ok(res.length >= 7);
});
