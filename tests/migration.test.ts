import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { NeoService } from '../src/app/service.ts';
import { MigrationError, buildMigrations, readVersion, runMigrations } from '../src/store/migrations.ts';
import { SCHEMA, SCHEMA_VERSION } from '../src/store/sql.ts';
import { parseBackup } from '../src/store/backup.ts';
import { nodeDriver } from './helpers.ts';

const FIX = new URL('./fixtures/', import.meta.url).pathname;
const expected = JSON.parse(readFileSync(FIX + 'v1.expected.json', 'utf8'));
const NOW = new Date('2026-12-13T12:00:00Z');

function copyOfV1() {
  const dir = mkdtempSync(join(tmpdir(), 'neo-mig-'));
  const path = join(dir, 'neo.db');
  copyFileSync(FIX + 'v1.db', path);
  return path;
}

test('fixture is the genuine, untouched v1 database', () => {
  const sha = createHash('sha256').update(readFileSync(FIX + 'v1.db')).digest('hex');
  assert.equal(sha, '3f38bef6e1602fca324cdbc1ad7e831a1e13e57fc2325dd89169b1c8dda61181');
});

test('upgrading a real v1 database preserves every balance, transaction, audit entry, budget and chat message', () => {
  const path = copyOfV1();
  const drv = nodeDriver(path);
  assert.equal(readVersion(drv), 1);
  const svc = new NeoService(drv, { now: () => NOW });

  const pre = svc.preMigrationBackup();
  assert.ok(pre, 'a safety backup must be produced before migrating existing data');
  assert.equal(pre.fromVersion, 1);
  assert.equal(pre.toVersion, SCHEMA_VERSION);
  assert.equal(parseBackup(pre.json).transactions.length, expected.txCount); // the safety backup itself is valid

  svc.init();
  assert.equal(readVersion(drv), SCHEMA_VERSION);
  const bals = Object.fromEntries(svc.balances().map((r) => [r.account.id, { name: r.account.name, minor: r.balance.minor.toString() }]));
  assert.deepEqual(bals, expected.balances);
  assert.deepEqual(svc.engine.history().map((t) => t.id), expected.txIds);
  assert.equal(svc.engine.auditLog().length, expected.auditCount);
  assert.deepEqual(svc.budgets().map((b) => [b.category, b.limitMinor.toString()]), expected.budgets);
  assert.equal(svc.chatHistory(1000).length, expected.chatCount);
  assert.equal(svc.engine.verifyIntegrity().ok, expected.integrityOk);
  const hist = drv.all<{ version: number }>('select version from schema_migrations order by version').map((r) => r.version);
  assert.deepEqual(hist, [1, 2]);
  drv.close();
});

test('the upgraded database keeps working and a second start changes nothing', async () => {
  const path = copyOfV1();
  const a = new NeoService(nodeDriver(path), { now: () => NOW });
  a.init();
  await a.send('صرفت 10 اكل من كاش');
  const countAfter = a.engine.history().length;
  const b = new NeoService(nodeDriver(path), { now: () => NOW });
  assert.equal(b.preMigrationBackup(), null, 'no migration pending → no backup noise');
  b.init();
  assert.equal(b.engine.history().length, countAfter);
  assert.equal(b.engine.verifyIntegrity().ok, true);
});

test('a brand-new database needs no backup and reaches the latest version', () => {
  const drv = nodeDriver(':memory:');
  const svc = new NeoService(drv, { now: () => NOW });
  assert.equal(svc.preMigrationBackup(), null);
  svc.init();
  assert.equal(readVersion(drv), SCHEMA_VERSION);
});

test('a failing migration rolls back completely and leaves the data and version untouched', () => {
  const path = copyOfV1();
  const drv = nodeDriver(path);
  const migs = [
    ...buildMigrations(SCHEMA),
    { version: 3, note: 'broken', up: (d: typeof drv) => { d.exec('create table half_done (x integer)'); d.exec('this is not sql'); } },
  ];
  runMigrations(drv, migs.slice(0, 2)); // bring to v2 first
  assert.throws(() => runMigrations(drv, migs), (e: unknown) => e instanceof MigrationError && e.code === 'MIGRATION_FAILED');
  assert.equal(readVersion(drv), 2);
  assert.equal(drv.all("select name from sqlite_master where name='half_done'").length, 0, 'partial DDL rolled back');
  const svc = new NeoService(drv, { now: () => NOW });
  svc.init();
  assert.equal(svc.engine.history().length, expected.txCount);
});

test('a database from a NEWER app version is refused and not modified', () => {
  const drv = nodeDriver(':memory:');
  runMigrations(drv, buildMigrations(SCHEMA));
  drv.run("update meta set value='99' where key='schema_version'");
  assert.throws(() => runMigrations(drv, buildMigrations(SCHEMA)), (e: unknown) => e instanceof MigrationError && e.code === 'DB_NEWER');
  assert.equal(readVersion(drv), 99);
});

test('backup recovery: the pre-upgrade safety backup restores into an empty app with identical data', () => {
  const drv = nodeDriver(copyOfV1());
  const old = new NeoService(drv, { now: () => NOW });
  const pre = old.preMigrationBackup();
  assert.ok(pre);

  const fresh = new NeoService(nodeDriver(':memory:'), { now: () => NOW });
  fresh.init();
  fresh.importBackup(pre.json);
  const bals = Object.fromEntries(fresh.balances().map((r) => [r.account.id, { name: r.account.name, minor: r.balance.minor.toString() }]));
  assert.deepEqual(bals, expected.balances);
  assert.deepEqual(fresh.engine.history().map((t) => t.id), expected.txIds);
  assert.equal(fresh.engine.auditLog().length, expected.auditCount);
  assert.equal(fresh.engine.verifyIntegrity().ok, true);
});

test('backup recovery: a tampered safety backup is rejected, never half-restored', () => {
  const pre = new NeoService(nodeDriver(copyOfV1()), { now: () => NOW }).preMigrationBackup()!;
  const bad = pre.json.replace('\\"amount\\":\\"200000\\"', '\\"amount\\":\\"900000\\"');
  assert.notEqual(bad, pre.json);
  const target = new NeoService(nodeDriver(':memory:'), { now: () => NOW });
  target.init();
  assert.throws(() => target.importBackup(bad));
  assert.equal(target.engine.history().length, 0);
});

test('self-test isolation: the in-app self-test can only ever open throw-away databases', () => {
  const src = readFileSync(new URL('../src/platform/selfTest.ts', import.meta.url), 'utf8');
  assert.match(src, /neo-selftest-/);
  assert.doesNotMatch(src, /['"`]neo\.db['"`]/);
  assert.doesNotMatch(src, /openExpoDriver\(\)/); // default name would be the real database
  const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
  assert.match(app, /openExpoDriver\(\)/); // only the app itself opens the default (real) database
});
