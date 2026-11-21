import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { Store } from '../dist/store.js';
import { OAuth } from '../dist/oauth.js';
import { businessDigest, rollbackV3ToV2 } from '../dist/rollback.js';

const owner = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const options = {
  writerStopped: true,
  verifiedBackup: 'synthetic-backup-verified-by-test',
  confirm: 'rollback-v3-to-v2',
};
const input = (text) => ({
  id: randomUUID(),
  input: text,
  day: { key: '2026-11-15', timeZoneID: 'UTC' },
  nutrition: { calories: 100, protein: 5, fiber: 2 },
});
function fixture() {
  const directory = mkdtempSync(tmpdir() + '/libnutri-rollback-');
  const key = randomBytes(32);
  const store = new Store(directory, key, owner);
  const second = new Store(directory, key, other);
  const firstEntry = store.create(input('Before v3 operational update'));
  const secondEntry = second.create(input('Independent account'));
  store.setKey('synthetic-provider-key');
  second.setKey('synthetic-other-key');
  store.receipt(randomUUID(), 'analysis', 0.123456789);
  second.receipt(randomUUID(), 'transcription', 0.0000001);
  // Records accepted after v3 startup must survive, not just a pre-update backup.
  const newer = store.create(input('New write accepted in v3'));
  store.receipt(randomUUID(), 'transcription', 0.003);
  const pending = store.create(input('Operation accepted in v3'));
  const operation = store.start(
    pending.id,
    'analysis',
    {
      operationID: randomUUID(),
      expectedVersion: pending.version,
      input: pending.originalInput,
    },
    'synthetic-model',
  );
  store.complete(operation.operation, { calories: 120, protein: 6, fiber: 3 });
  store.db.prepare('INSERT INTO imports VALUES (?,?,?)').run(owner, randomUUID(), Date.now());
  const cancelled = randomUUID();
  const removed = randomUUID();
  store.cancel(cancelled);
  store.cancel(removed);
  const created = Date.now() - 86400000;
  store.db.prepare('UPDATE cancelled_operations SET created=? WHERE user_id=?').run(created, owner);
  const cipher = store.setting('openrouter');
  const spending = store.spending().total;
  store.db.close();
  second.db.close();
  return {
    directory,
    filename: directory + '/nutri.sqlite',
    key,
    firstEntry,
    secondEntry,
    newer,
    cancelled,
    removed,
    created,
    cipher,
    spending,
  };
}
function state(db) {
  return {
    version: db.prepare('PRAGMA user_version').get().user_version,
    schema: db.prepare('SELECT * FROM sqlite_schema ORDER BY type,name').all(),
    digest: businessDigest(db),
  };
}
function oldSQLWrites(db, f) {
  db.prepare('INSERT INTO cancelled_operations VALUES (?,?)').run(owner, randomUUID());
  db.prepare('DELETE FROM cancelled_operations WHERE user_id=? AND id=?').run(owner, f.removed);
  db.prepare('INSERT INTO settings VALUES (?,?,?)').run(owner, 'oldVersionWrite', 'preserved');
  db.prepare('INSERT INTO receipts VALUES (?,?,?,?,?)').run(
    owner,
    randomUUID(),
    'analysis',
    '0.2',
    Date.now(),
  );
  const entry = { ...f.newer, id: randomUUID(), originalInput: 'Accepted during v2 rollback' };
  db.prepare('INSERT INTO entries VALUES (?,?,?,0)').run(owner, entry.id, JSON.stringify(entry));
  return entry;
}
async function roundTrip(OldStore) {
  const f = fixture();
  let db;
  let current;
  let second;
  try {
    db = new DatabaseSync(f.filename);
    const before = businessDigest(db);
    const usage = db.prepare('SELECT * FROM storage_usage ORDER BY user_id').all();
    rollbackV3ToV2(db, options);
    assert.equal(businessDigest(db), before);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
    assert.equal(
      db.prepare("SELECT count(*) AS n FROM _nutri_rollback_v3 WHERE kind='usage'").get().n,
      usage.length,
    );
    assert.equal(
      db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='trigger'").get().n,
      0,
    );
    assert.equal(db.prepare('PRAGMA table_info(cancelled_operations)').all().length, 2);
    let oldEntry;
    if (OldStore) {
      db.close();
      const old = new OldStore(f.directory, f.key, owner);
      const otherOld = new OldStore(f.directory, f.key, other);
      try {
        assert.equal(old.key(), 'synthetic-provider-key');
        assert.equal(otherOld.key(), 'synthetic-other-key');
        assert.equal(old.spending().total, f.spending);
        assert.deepEqual(old.get(f.newer.id), f.newer);
        assert.deepEqual(otherOld.get(f.secondEntry.id), f.secondEntry);
        assert.throws(() => otherOld.get(f.newer.id));
        oldEntry = old.create(input('Accepted during exact old Store rollback'));
        old.setSetting('oldVersionWrite', 'preserved');
        old.receipt(randomUUID(), 'analysis', 0.2);
        old.cancel(randomUUID());
        old.db
          .prepare('DELETE FROM cancelled_operations WHERE user_id=? AND id=?')
          .run(owner, f.removed);
      } finally {
        old.db.close();
        otherOld.db.close();
      }
      db = new DatabaseSync(f.filename);
    } else oldEntry = oldSQLWrites(db, f);
    const beforeUpgrade = businessDigest(db);
    const archivedUsage = db
      .prepare("SELECT value FROM _nutri_rollback_v3 WHERE kind='usage' ORDER BY owner")
      .all();
    db.close();
    current = new Store(f.directory, f.key, owner);
    second = new Store(f.directory, f.key, other);
    assert.equal(businessDigest(current.db), beforeUpgrade);
    assert.deepEqual(current.get(oldEntry.id), oldEntry);
    assert.deepEqual(current.get(f.newer.id), f.newer);
    assert.equal(current.setting('openrouter'), f.cipher);
    assert.equal(current.key(), 'synthetic-provider-key');
    assert.equal(second.key(), 'synthetic-other-key');
    assert.equal(current.spending().total, '0.326456789');
    assert.equal(current.setting('oldVersionWrite'), 'preserved');
    assert.equal(
      current.db
        .prepare('SELECT created FROM cancelled_operations WHERE user_id=? AND id=?')
        .get(owner, f.cancelled).created,
      f.created,
    );
    assert.equal(
      current.db
        .prepare('SELECT 1 FROM cancelled_operations WHERE user_id=? AND id=?')
        .get(owner, f.removed),
      undefined,
    );
    assert.deepEqual(
      current.db
        .prepare("SELECT value FROM _nutri_rollback_v3 WHERE kind='usage' ORDER BY owner")
        .all(),
      archivedUsage,
    );
    // Recomputed usage must count rows written while v3 triggers were absent.
    const counted = Object.fromEntries(
      current.db
        .prepare('SELECT user_id,rows FROM storage_usage')
        .all()
        .map((r) => [r.user_id, r.rows]),
    );
    for (const account of [owner, other]) {
      let rows = 0;
      for (const table of [
        'entries',
        'operations',
        'receipts',
        'settings',
        'cancelled_operations',
        'imports',
        'audit',
      ])
        rows += current.db
          .prepare(`SELECT count(*) AS n FROM ${table} WHERE user_id=?`)
          .get(account).n;
      assert.equal(counted[account], rows);
    }
    assert.equal(
      current.db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='trigger'").get().n,
      21,
    );
    assert.equal(current.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.deepEqual(current.db.prepare('PRAGMA foreign_key_check').all(), []);
    // Another complete cycle appends metadata instead of erasing prior archives.
    const unchanged = businessDigest(current.db);
    current.db.close();
    current = undefined;
    second.db.close();
    second = undefined;
    db = new DatabaseSync(f.filename);
    rollbackV3ToV2(db, options);
    assert.equal(businessDigest(db), unchanged);
    db.close();
    current = new Store(f.directory, f.key, owner);
    assert.equal(businessDigest(current.db), unchanged);
    assert.equal(
      current.db.prepare("SELECT count(*) AS n FROM _nutri_rollback_v3 WHERE kind='manifest'").get()
        .n,
      2,
    );
  } finally {
    try {
      db?.close();
    } catch {}
    current?.db.close();
    second?.db.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
}
test('lossless v3 rollback, compatible v2 writes and reupgrade preserve timestamps and recalculate usage', () =>
  roundTrip());
test(
  'exact historical Store accepts post-v3 data and writes before lossless reupgrade',
  {
    skip: !process.env.LIBNUTRI_ROLLBACK_OLD_DIST,
  },
  async () => {
    const { Store: OldStore } = await import(
      pathToFileURL(process.env.LIBNUTRI_ROLLBACK_OLD_DIST + '/store.js').href
    );
    await roundTrip(OldStore);
  },
);
test('rollback refuses missing attestations and unknown or partially downgraded schemas without writes', () => {
  for (const mutation of [
    '',
    'PRAGMA user_version=2',
    'PRAGMA user_version=4',
    'DROP TRIGGER storage_entries_insert',
    'ALTER TABLE entries ADD COLUMN unexpected TEXT',
    'CREATE TABLE unexpected(id TEXT)',
  ]) {
    const f = fixture();
    const db = new DatabaseSync(f.filename);
    try {
      if (mutation) db.exec(mutation);
      const before = state(db);
      assert.throws(() =>
        rollbackV3ToV2(db, mutation ? options : { ...options, writerStopped: false }),
      );
      assert.deepEqual(state(db), before);
      assert.equal(
        db.prepare("SELECT 1 FROM sqlite_schema WHERE name='_nutri_rollback_v3'").get(),
        undefined,
      );
    } finally {
      db.close();
      rmSync(f.directory, { recursive: true, force: true });
    }
  }
});
test('archive failure rolls back its own DDL and data atomically', () => {
  const f = fixture();
  const db = new DatabaseSync(f.filename);
  try {
    db.exec('UPDATE storage_usage SET rows=-1');
    const before = state(db);
    assert.throws(() => rollbackV3ToV2(db, options));
    assert.deepEqual(state(db), before);
    assert.equal(
      db.prepare("SELECT 1 FROM sqlite_schema WHERE name='_nutri_rollback_v3'").get(),
      undefined,
    );
  } finally {
    db.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});
test('partial or corrupted rollback archives fail before reupgrade writes', () => {
  for (const corruption of [
    "UPDATE _nutri_rollback_v3 SET value='0' WHERE kind='cancelled'",
    "DELETE FROM _nutri_rollback_v3 WHERE kind='manifest'",
    'ALTER TABLE cancelled_operations ADD COLUMN unexpected TEXT',
  ]) {
    const f = fixture();
    const db = new DatabaseSync(f.filename);
    try {
      rollbackV3ToV2(db, options);
      db.exec(corruption);
      const before = state(db);
      assert.throws(() => new Store(f.directory, f.key, owner));
      assert.deepEqual(state(db), before);
    } finally {
      db.close();
      rmSync(f.directory, { recursive: true, force: true });
    }
  }
});
test('CLI rejects missing flags without creating a database or exposing arguments', () => {
  const directory = mkdtempSync(tmpdir() + '/libnutri-rollback-cli-');
  try {
    const filename = directory + '/not-created.sqlite';
    const cli = new URL('../dist/rollback-cli.js', import.meta.url);
    const result = spawnSync(process.execPath, [cli.pathname, '--database', filename], {
      encoding: 'utf8',
    });
    assert.equal(result.status, 1);
    assert.equal(existsSync(filename), false);
    assert.equal(result.stdout.includes(filename) || result.stderr.includes(filename), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
test('packaged CLI commits a confirmed downgrade without exposing database or backup references', () => {
  const f = fixture();
  let db = new DatabaseSync(f.filename);
  try {
    const before = businessDigest(db);
    db.close();
    const cli = new URL('../dist/rollback-cli.js', import.meta.url);
    const reference = 'private-synthetic-backup-reference';
    const oauth = new OAuth('https://synthetic.invalid', f.directory + '/oauth');
    oauth.db.close();
    const result = spawnSync(
      process.execPath,
      [
        cli.pathname,
        '--database',
        f.filename,
        '--oauth-database',
        f.directory + '/oauth/state.sqlite',
        '--writer-stopped',
        '--verified-backup',
        reference,
        '--confirm',
        'rollback-v3-to-v2',
      ],
      { encoding: 'utf8' },
    );
    assert.equal(result.status, 0);
    assert.match(result.stdout, /Rollback complete/);
    for (const privateValue of [reference, f.filename, owner, f.cipher])
      assert.equal((result.stdout + result.stderr).includes(privateValue), false);
    db = new DatabaseSync(f.filename);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
    assert.equal(businessDigest(db), before);
  } finally {
    try {
      db.close();
    } catch {}
    rmSync(f.directory, { recursive: true, force: true });
  }
});
