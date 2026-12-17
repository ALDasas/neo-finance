import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { NeoService } from '../src/app/service.ts';
import { MigrationError, buildMigrations, readVersion, runMigrations } from '../src/store/migrations.ts';
import { SCHEMA, SCHEMA_VERSION } from '../src/store/sql.ts';
import { BackupError, checksum, parseBackup } from '../src/store/backup.ts';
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

// ---- tamper detection -------------------------------------------------------------------------------------
// Stored format (verified): file = {"checksum": <FNV-1a64 of body>, "body": "<JSON string>"};
// body.transactions[i].postings[j].amount is a decimal string of minor units, e.g. {"accountId":"3dad…","amount":"200000"}.

/** Edits the first posting amount of the first transaction by parsing the real structure (no string matching). */
function editAmount(json: string, to: string, opts: { fixChecksum: boolean; txType?: string }): { json: string; from: string } {
  const outer = JSON.parse(json) as { checksum: string; body: string };
  const body = JSON.parse(outer.body) as { transactions: { type: string; postings: { amount: string }[] }[] };
  const tx = opts.txType ? body.transactions.find((t) => t.type === opts.txType)! : body.transactions[0]!;
  const posting = tx.postings[0]!;
  const from = posting.amount;
  assert.notEqual(from, to, 'the edit must really change the stored amount');
  posting.amount = to;
  const newBody = JSON.stringify(body);
  assert.notEqual(newBody, outer.body, 'the body must really differ');
  return { json: JSON.stringify({ checksum: opts.fixChecksum ? checksum(newBody) : outer.checksum, body: newBody }), from };
}

/** Everything observable about the destination app: if this is identical, nothing was written. */
function snapshot(svc: NeoService, drv: ReturnType<typeof nodeDriver>) {
  const tables = ['accounts', 'transactions', 'postings', 'audit_log', 'budgets', 'chat_messages', 'settings', 'meta'];
  const rows: Record<string, string> = {};
  for (const t of tables) {
    try {
      rows[t] = createHash('sha256').update(JSON.stringify(drv.all(`select * from ${t} order by 1, 2`), (_k, v) => (typeof v === 'bigint' ? v.toString() : v))).digest('hex');
    } catch { rows[t] = 'n/a'; }
  }
  return {
    rows,
    balances: svc.balances().map((r) => [r.account.id, r.balance.minor.toString()]),
    txIds: svc.engine.history().map((t) => t.id),
    audit: svc.engine.auditLog().length,
  };
}

/** A destination that already holds real data (the migrated v1 database), so "unchanged" is a meaningful claim. */
function destinationWithData() {
  const drv = nodeDriver(copyOfV1());
  const svc = new NeoService(drv, { now: () => NOW });
  svc.init();
  return { drv, svc };
}

test('tamper detection: amount edited inside the backup file without fixing the checksum is rejected (CHECKSUM)', () => {
  const pre = new NeoService(nodeDriver(copyOfV1()), { now: () => NOW }).preMigrationBackup()!;
  const { json: tampered, from } = editAmount(pre.json, '900000', { fixChecksum: false });
  assert.equal(from, '200000'); // proves we edited the real stored amount of the real fixture

  const dest = destinationWithData();
  const before = snapshot(dest.svc, dest.drv);
  assert.throws(() => dest.svc.importBackup(tampered), (e: unknown) => e instanceof BackupError && e.code === 'CHECKSUM');
  assert.deepEqual(snapshot(dest.svc, dest.drv), before, 'destination must be byte-for-byte unchanged');
  assert.equal(dest.svc.engine.verifyIntegrity().ok, true);
});

test('tamper detection: one leg of a transfer edited AND checksum re-computed is still rejected (INTEGRITY)', () => {
  const pre = new NeoService(nodeDriver(copyOfV1()), { now: () => NOW }).preMigrationBackup()!;
  const { json: forged, from } = editAmount(pre.json, '99999', { fixChecksum: true, txType: 'transfer' });
  assert.equal(from, '-30000'); // the real stored first leg of the first transfer in the fixture
  const outer = JSON.parse(forged) as { checksum: string; body: string };
  assert.equal(outer.checksum, checksum(outer.body), 'checksum is VALID: only ledger validation can catch this');

  const dest = destinationWithData();
  const before = snapshot(dest.svc, dest.drv);
  assert.throws(() => dest.svc.importBackup(forged), (e: unknown) => e instanceof BackupError && e.code === 'INTEGRITY');
  assert.deepEqual(snapshot(dest.svc, dest.drv), before, 'no partial restore');
});

test('KNOWN LIMIT (documented): a self-consistent edit with a re-computed checksum cannot be detected by a keyless checksum', () => {
  const pre = new NeoService(nodeDriver(copyOfV1()), { now: () => NOW }).preMigrationBackup()!;
  const { json: forged } = editAmount(pre.json, '900000', { fixChecksum: true }); // opening balance 2000.00 -> 9000.00, ledger stays consistent
  const dest = new NeoService(nodeDriver(':memory:'), { now: () => NOW });
  dest.init();
  dest.importBackup(forged); // accepted: the file is internally valid. The checksum guards against corruption/accidental edits, not a deliberate forger.
  assert.equal(dest.engine.verifyIntegrity().ok, true);
});

test('tamper detection: one leg of a transfer edited directly in the SQLite file is detected on startup (CORRUPT_DATA)', () => {
  const path = copyOfV1();
  const raw = nodeDriver(path);
  // valid database-level update of a real stored amount (append-only triggers lifted exactly like a restore does)
  raw.run(`update meta set value='on' where key='purge'`);
  raw.run(`update postings set amount_minor='-99999' where id=9`); // transfer leg, was -30000
  raw.run(`update meta set value='off' where key='purge'`);
  assert.equal(raw.all<{ amount_minor: string }>('select amount_minor from postings where id=9')[0]!.amount_minor, '-99999');
  raw.close();

  const svc = new NeoService(nodeDriver(path), { now: () => NOW });
  assert.throws(() => svc.init(), (e: unknown) => (e as { code?: string }).code === 'CORRUPT_DATA');
});

test('the SQL triggers refuse the same edit when the purge switch is off (normal operation)', () => {
  const drv = nodeDriver(copyOfV1());
  assert.throws(() => drv.run(`update postings set amount_minor='-99999' where id=9`));
  assert.equal(drv.all<{ amount_minor: string }>('select amount_minor from postings where id=9')[0]!.amount_minor, '-30000');
});

test('the original v1 fixture is never modified by any of the tamper tests', () => {
  const sha = createHash('sha256').update(readFileSync(FIX + 'v1.db')).digest('hex');
  assert.equal(sha, '3f38bef6e1602fca324cdbc1ad7e831a1e13e57fc2325dd89169b1c8dda61181');
});

test('self-test isolation: the in-app self-test can only ever open throw-away databases', () => {
  const src = readFileSync(new URL('../src/platform/selfTest.ts', import.meta.url), 'utf8');
  assert.match(src, /neo-selftest-/);
  assert.doesNotMatch(src, /['"`]neo\.db['"`]/);
  assert.doesNotMatch(src, /openExpoDriver\(\)/); // default name would be the real database
  const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
  assert.match(app, /openExpoDriver\(\)/); // only the app itself opens the default (real) database
});
