import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import {
  rollbackSchema as schema,
  rollbackIntegrity as healthy,
  rollbackHashRow as hashRow,
  assertRollbackOptions,
  type RollbackOptions,
} from './rollback.js';

const archive = '_nutri_oauth_rollback_v3';
const archiveSQL = `CREATE TABLE ${archive}(generation INTEGER NOT NULL,kind TEXT NOT NULL,
  owner TEXT NOT NULL,id TEXT NOT NULL,value TEXT NOT NULL,
  PRIMARY KEY(generation,kind,owner,id))`;
const baseSQL = `CREATE TABLE IF NOT EXISTS clients(id TEXT PRIMARY KEY, metadata TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS codes(digest TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS families(id TEXT PRIMARY KEY, revoked INTEGER NOT NULL DEFAULT 0, expires INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS tokens(digest TEXT PRIMARY KEY, kind TEXT, client TEXT, family TEXT, scope TEXT, resource TEXT, expires INTEGER, used INTEGER DEFAULT 0);
  CREATE INDEX IF NOT EXISTS tokens_family ON tokens(family)`;
const counters = ['issued', 'refresh_window', 'refresh_requests'] as const;
function hasArchive(db: DatabaseSync) {
  return Boolean(db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?').get(archive));
}
function expected(upgraded: boolean, metadata: boolean) {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(baseSQL);
    if (upgraded) {
      for (const name of counters)
        db.exec(`ALTER TABLE families ADD COLUMN ${name} INTEGER NOT NULL DEFAULT 0`);
      db.exec('CREATE INDEX IF NOT EXISTS tokens_expiry ON tokens(kind,expires)');
    }
    if (metadata) db.exec(archiveSQL);
    return schema(db);
  } finally {
    db.close();
  }
}
function assertSchema(db: DatabaseSync, upgraded: boolean) {
  if (
    (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version !== 0 ||
    JSON.stringify(schema(db)) !== JSON.stringify(expected(upgraded, hasArchive(db)))
  )
    throw Error('Unknown or partial OAuth rollback schema');
}
export function oauthBusinessDigest(db: DatabaseSync) {
  const hash = createHash('sha256');
  for (const [table, columns, order] of [
    ['clients', '*', 'id'],
    ['codes', '*', 'digest'],
    ['families', 'id,revoked,expires', 'id'],
    ['tokens', '*', 'digest'],
  ]) {
    hash.update(table + '\n');
    const query = db.prepare(`SELECT ${columns} FROM ${table} ORDER BY ${order}`);
    query.setReadBigInts(true);
    for (const row of query.iterate()) hashRow(hash, row);
  }
  return hash.digest('hex');
}
type Family = {
  issued: number;
  refresh_window: number;
  refresh_requests: number;
  access: number;
  used: number;
};
type Manifest = {
  format: 1;
  state: 'downgraded' | 'reupgraded';
  backupReference: string;
  schema: ReturnType<typeof schema>;
  archiveHash: string;
};
type Saved = { generation: number; manifest: Manifest };
function archiveHash(db: DatabaseSync, generation: number) {
  const hash = createHash('sha256');
  for (const row of db
    .prepare(
      `SELECT kind,owner,id,value FROM ${archive} WHERE generation=? AND kind!='manifest' ORDER BY kind,owner,id`,
    )
    .iterate(generation)) {
    const value = JSON.parse(String(row.value));
    if (
      row.kind !== 'family' ||
      row.owner !== '' ||
      Object.keys(value).sort().join(',') !==
        'access,issued,refresh_requests,refresh_window,used' ||
      !Object.values(value).every((v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0)
    )
      throw Error('Invalid OAuth rollback counters');
    hashRow(hash, row);
  }
  return hash.digest('hex');
}
export function inspectOAuthRollback(db: DatabaseSync): Saved | undefined {
  if (!hasArchive(db)) return;
  const upgraded = Boolean(
    db.prepare("SELECT 1 FROM pragma_table_info('families') WHERE name='issued'").get(),
  );
  assertSchema(db, upgraded);
  let last: Saved | undefined;
  for (const row of db
    .prepare(
      `SELECT generation,owner,id,value FROM ${archive} WHERE kind='manifest' ORDER BY generation`,
    )
    .iterate()) {
    const generation = Number(row.generation);
    if (
      !Number.isSafeInteger(generation) ||
      generation !== (last?.generation ?? 0) + 1 ||
      row.owner !== '' ||
      row.id !== '' ||
      typeof row.value !== 'string' ||
      row.value.length > 128 * 1024
    )
      throw Error('Invalid OAuth rollback manifest');
    const manifest = JSON.parse(row.value) as Manifest;
    if (
      Object.keys(manifest).sort().join(',') !==
        'archiveHash,backupReference,format,schema,state' ||
      manifest.format !== 1 ||
      !['downgraded', 'reupgraded'].includes(manifest.state) ||
      typeof manifest.backupReference !== 'string' ||
      !manifest.backupReference.trim() ||
      manifest.backupReference.length > 1024 ||
      JSON.stringify(manifest.schema) !== JSON.stringify(expected(true, false)) ||
      manifest.archiveHash !== archiveHash(db, generation) ||
      (last && last.manifest.state !== 'reupgraded')
    )
      throw Error('Invalid OAuth rollback archive');
    last = { generation, manifest };
  }
  if (
    !last ||
    last.manifest.state !== (upgraded ? 'reupgraded' : 'downgraded') ||
    db
      .prepare(
        `SELECT 1 FROM ${archive} a WHERE NOT EXISTS (SELECT 1 FROM ${archive} m WHERE m.kind='manifest' AND m.generation=a.generation) LIMIT 1`,
      )
      .get()
  )
    throw Error('Incomplete OAuth rollback archive');
  if (!upgraded) {
    // Reject unsupported token deletion before initialization changes any schema.
    for (const row of db
      .prepare(`SELECT id,value FROM ${archive} WHERE generation=? AND kind='family'`)
      .iterate(last.generation)) {
      if (!db.prepare('SELECT 1 FROM families WHERE id=?').get(row.id)) continue;
      const old = JSON.parse(String(row.value)) as Family;
      const current = tokenCounts(db, String(row.id));
      if (current.access < old.access || current.used < old.used)
        throw Error('OAuth tokens changed outside the supported old writer');
    }
  }
  return upgraded ? undefined : last;
}
function tokenCounts(db: DatabaseSync, id: string) {
  return db
    .prepare(
      "SELECT coalesce(sum(kind='access'),0) AS access,coalesce(sum(kind='refresh' AND used=1),0) AS used FROM tokens WHERE family=?",
    )
    .get(id) as { access: number; used: number };
}
export function restoreOAuthCounters(db: DatabaseSync, saved?: Saved) {
  if (!saved) return;
  const get = db.prepare(
    `SELECT value FROM ${archive} WHERE generation=? AND kind='family' AND id=?`,
  );
  const update = db.prepare(
    'UPDATE families SET issued=?,refresh_window=?,refresh_requests=? WHERE id=?',
  );
  const now = Math.floor(Date.now() / 1000);
  for (const row of db.prepare('SELECT id FROM families').iterate()) {
    const id = String(row.id);
    const prior = get.get(saved.generation, id) as { value: string } | undefined;
    const current = tokenCounts(db, id);
    const old: Family = prior
      ? JSON.parse(prior.value)
      : { issued: 0, refresh_window: 0, refresh_requests: 0, access: 0, used: 0 };
    // Old OAuth retains token rows. Deltas account for its new issuances and refreshes.
    if (current.access < old.access || current.used < old.used)
      throw Error('OAuth tokens changed outside the supported old writer');
    const issued = old.issued + current.access - old.access;
    const refreshes = current.used - old.used;
    const window = refreshes && old.refresh_window <= now ? now + 60 : old.refresh_window;
    const requests = old.refresh_requests + refreshes;
    if (![issued, window, requests].every(Number.isSafeInteger))
      throw Error('OAuth counter overflow');
    update.run(issued, window, requests, id);
  }
  db.prepare(`UPDATE ${archive} SET value=? WHERE generation=? AND kind='manifest'`).run(
    JSON.stringify({ ...saved.manifest, state: 'reupgraded' }),
    saved.generation,
  );
}
export function oauthRollbackStatus(db: DatabaseSync, backupReference: string) {
  const saved = inspectOAuthRollback(db);
  if (saved) {
    if (saved.manifest.backupReference !== backupReference)
      throw Error('OAuth rollback reference mismatch');
    healthy(db);
    return 'complete' as const;
  }
  if (!hasArchive(db) && JSON.stringify(schema(db)) === JSON.stringify(expected(false, false))) {
    assertSchema(db, false);
    healthy(db);
    return 'complete' as const;
  }
  assertSchema(db, true);
  healthy(db);
  return 'pending' as const;
}
export function rollbackOAuthToV2(db: DatabaseSync, options: RollbackOptions) {
  assertRollbackOptions(options);
  const backupReference = options.verifiedBackup;
  if (oauthRollbackStatus(db, backupReference) === 'complete') return;
  db.exec('PRAGMA synchronous=FULL; BEGIN IMMEDIATE');
  try {
    assertSchema(db, true);
    inspectOAuthRollback(db);
    const before = oauthBusinessDigest(db);
    const original = schema(db).filter((row) => row.name !== archive);
    if (!hasArchive(db)) db.exec(archiveSQL);
    const generation = Number(
      (
        db.prepare(`SELECT coalesce(max(generation),0)+1 AS n FROM ${archive}`).get() as {
          n: number;
        }
      ).n,
    );
    const insert = db.prepare(`INSERT INTO ${archive} VALUES (?,'family','',?,?)`);
    for (const row of db
      .prepare('SELECT id,issued,refresh_window,refresh_requests FROM families')
      .iterate()) {
      const id = String(row.id);
      insert.run(
        generation,
        id,
        JSON.stringify({
          issued: row.issued,
          refresh_window: row.refresh_window,
          refresh_requests: row.refresh_requests,
          ...tokenCounts(db, id),
        }),
      );
    }
    const manifest: Manifest = {
      format: 1,
      state: 'downgraded',
      backupReference,
      schema: original,
      archiveHash: archiveHash(db, generation),
    };
    db.prepare(`INSERT INTO ${archive} VALUES (?,'manifest','','',?)`).run(
      generation,
      JSON.stringify(manifest),
    );
    db.exec('DROP INDEX tokens_expiry');
    for (const name of [...counters].reverse()) db.exec(`ALTER TABLE families DROP COLUMN ${name}`);
    assertSchema(db, false);
    inspectOAuthRollback(db);
    healthy(db);
    if (oauthBusinessDigest(db) !== before) throw Error('OAuth rollback changed business records');
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
