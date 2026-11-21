import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { storageGuards } from './storage.js';

const archive = '_nutri_rollback_v3';
const archiveSQL = `CREATE TABLE ${archive}(generation INTEGER NOT NULL,kind TEXT NOT NULL,
  owner TEXT NOT NULL,id TEXT NOT NULL,value TEXT NOT NULL,
  PRIMARY KEY(generation,kind,owner,id))`;
// The exact supported v2 contract. Unknown additions require a new reviewed migration.
const tables: Record<string, string> = {
  entries: 'id TEXT NOT NULL,data TEXT NOT NULL,deleted INTEGER NOT NULL DEFAULT 0',
  operations:
    'id TEXT NOT NULL,entry_id TEXT NOT NULL,data TEXT NOT NULL,FOREIGN KEY(user_id,entry_id) REFERENCES entries(user_id,id)',
  receipts: 'id TEXT NOT NULL,kind TEXT NOT NULL,cost TEXT,created INTEGER NOT NULL',
  settings: 'id TEXT NOT NULL,value TEXT NOT NULL',
  cancelled_operations: 'id TEXT NOT NULL',
  imports: 'id TEXT NOT NULL,created INTEGER NOT NULL',
  audit: 'id TEXT NOT NULL,action TEXT,entry_id TEXT,created INTEGER NOT NULL',
};
type Schema = { type: string; name: string; tbl_name: string; sql: string }[];
const normalize = (sql: string) => sql.replace(/\s+/g, ' ').trim();
function schema(db: DatabaseSync): Schema {
  const count = db
    .prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'")
    .get() as { n: number };
  if (count.n > 64) throw Error('Unknown rollback schema');
  return (
    db
      .prepare(
        "SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name",
      )
      .all() as Schema
  ).map((row) => ({ ...row, sql: normalize(row.sql) }));
}
function expected(version: 2 | 3, metadata: boolean): Schema {
  const db = new DatabaseSync(':memory:');
  try {
    for (const [name, columns] of Object.entries(tables))
      db.exec(`CREATE TABLE ${name}(user_id TEXT NOT NULL,${columns},PRIMARY KEY(user_id,id))`);
    if (version === 3) {
      db.exec('ALTER TABLE cancelled_operations ADD COLUMN created INTEGER NOT NULL DEFAULT 0');
      storageGuards(db);
    }
    db.exec('CREATE INDEX IF NOT EXISTS operations_tenant_entry ON operations(user_id,entry_id)');
    if (version === 3)
      db.exec(`CREATE INDEX IF NOT EXISTS audit_tenant_created ON audit(user_id,created);
        CREATE INDEX IF NOT EXISTS cancelled_tenant_created ON cancelled_operations(user_id,created)`);
    if (metadata) db.exec(archiveSQL);
    return schema(db);
  } finally {
    db.close();
  }
}
function hasArchive(db: DatabaseSync) {
  return Boolean(db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?').get(archive));
}
function assertSchema(db: DatabaseSync, version: 2 | 3) {
  const current = (db.prepare('PRAGMA user_version').get() as { user_version: number })
    .user_version;
  if (
    current !== version ||
    JSON.stringify(schema(db)) !== JSON.stringify(expected(version, hasArchive(db)))
  )
    throw Error('Unknown or partial rollback schema');
}
function healthy(db: DatabaseSync) {
  const check = db.prepare('PRAGMA integrity_check').iterate();
  const first = check.next();
  if (first.done || Object.values(first.value)[0] !== 'ok' || !check.next().done)
    throw Error('Database integrity check failed');
  if (!db.prepare('PRAGMA foreign_key_check').iterate().next().done)
    throw Error('Database foreign key check failed');
}
function hashRow(hash: ReturnType<typeof createHash>, row: object) {
  hash.update(
    JSON.stringify(Object.values(row), (_key, value) =>
      typeof value === 'bigint'
        ? ['integer', String(value)]
        : value instanceof Uint8Array
          ? ['blob', Buffer.from(value).toString('hex')]
          : value,
    ) + '\n',
  );
}
// Streaming comparison includes every business column except the archived v3 timestamp.
export function businessDigest(db: DatabaseSync) {
  const hash = createHash('sha256');
  for (const table of Object.keys(tables)) {
    hash.update(table + '\n');
    const columns = table === 'cancelled_operations' ? 'user_id,id' : '*';
    const query = db.prepare(`SELECT ${columns} FROM ${table} ORDER BY user_id,id`);
    query.setReadBigInts(true);
    for (const row of query.iterate()) hashRow(hash, row);
  }
  return hash.digest('hex');
}
type Manifest = {
  format: 1;
  state: 'downgraded' | 'reupgraded';
  created: number;
  backupReference: string;
  schema: Schema;
  archiveHash: string;
};
export type RollbackArchive = { generation: number; manifest: Manifest };
export { schema as rollbackSchema, healthy as rollbackIntegrity, hashRow as rollbackHashRow };
function archiveHash(db: DatabaseSync, generation: number) {
  const hash = createHash('sha256');
  for (const row of db
    .prepare(
      `SELECT kind,owner,id,value FROM ${archive} WHERE generation=? AND kind!='manifest'
       ORDER BY kind,owner,id`,
    )
    .iterate(generation)) {
    if (row.kind === 'cancelled') {
      if (!/^\d+$/.test(String(row.value)) || !Number.isSafeInteger(Number(row.value)))
        throw Error('Invalid rollback timestamp archive');
    } else if (row.kind === 'usage') {
      const value = JSON.parse(String(row.value));
      if (
        row.id !== '' ||
        Object.keys(value).sort().join(',') !== 'bytes,rows' ||
        ![value.rows, value.bytes].every((v) => Number.isSafeInteger(v) && v >= 0)
      )
        throw Error('Invalid rollback usage archive');
    } else throw Error('Unknown rollback archive record');
    hashRow(hash, row);
  }
  return hash.digest('hex');
}
// Called before initialization writes: malformed archives and partial schemas fail closed.
export function inspectRollbackArchive(db: DatabaseSync): RollbackArchive | undefined {
  if (!hasArchive(db)) return;
  const version = (db.prepare('PRAGMA user_version').get() as { user_version: number })
    .user_version;
  if (version !== 2 && version !== 3) throw Error('Unknown rollback archive version');
  assertSchema(db, version);
  let last: RollbackArchive | undefined;
  for (const row of db
    .prepare(
      `SELECT generation,kind,owner,id,value FROM ${archive} WHERE kind='manifest' ORDER BY generation`,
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
      throw Error('Invalid rollback archive manifest');
    const manifest = JSON.parse(row.value) as Manifest;
    if (
      Object.keys(manifest).sort().join(',') !==
        'archiveHash,backupReference,created,format,schema,state' ||
      manifest.format !== 1 ||
      !['downgraded', 'reupgraded'].includes(manifest.state) ||
      !Number.isSafeInteger(manifest.created) ||
      manifest.created <= 0 ||
      typeof manifest.backupReference !== 'string' ||
      !manifest.backupReference.trim() ||
      manifest.backupReference.length > 1024 ||
      JSON.stringify(manifest.schema) !== JSON.stringify(expected(3, false)) ||
      manifest.archiveHash !== archiveHash(db, generation) ||
      (last && last.manifest.state !== 'reupgraded')
    )
      throw Error('Invalid rollback archive contents');
    last = { generation, manifest };
  }
  if (
    !last ||
    last.manifest.state !== (version === 2 ? 'downgraded' : 'reupgraded') ||
    db
      .prepare(
        `SELECT 1 FROM ${archive} a WHERE NOT EXISTS (
         SELECT 1 FROM ${archive} m WHERE m.kind='manifest' AND m.generation=a.generation) LIMIT 1`,
      )
      .get()
  )
    throw Error('Incomplete rollback archive');
  return version === 2 ? last : undefined;
}
// Runs only inside initializeDatabase's transaction, before storage_usage is rebuilt.
export function restoreRollbackTimestamps(db: DatabaseSync, saved?: RollbackArchive) {
  if (!saved) return;
  db.prepare(
    `UPDATE cancelled_operations SET created=CAST((SELECT value FROM ${archive} a
     WHERE a.generation=? AND a.kind='cancelled' AND a.owner=cancelled_operations.user_id
     AND a.id=cancelled_operations.id) AS INTEGER)
     WHERE EXISTS (SELECT 1 FROM ${archive} a WHERE a.generation=? AND a.kind='cancelled'
     AND a.owner=cancelled_operations.user_id AND a.id=cancelled_operations.id)`,
  ).run(saved.generation, saved.generation);
  db.prepare(`UPDATE ${archive} SET value=? WHERE generation=? AND kind='manifest'`).run(
    JSON.stringify({ ...saved.manifest, state: 'reupgraded' }),
    saved.generation,
  );
}
export type RollbackOptions = { writerStopped: boolean; verifiedBackup: string; confirm: string };
export function assertRollbackOptions(options: RollbackOptions) {
  if (
    options.writerStopped !== true ||
    typeof options.verifiedBackup !== 'string' ||
    !options.verifiedBackup.trim() ||
    options.verifiedBackup.length > 1024 ||
    options.confirm !== 'rollback-v3-to-v2'
  )
    throw Error('Stopped writer and verified backup attestation are required');
}
export function rollbackV3ToV2(db: DatabaseSync, options: RollbackOptions) {
  assertRollbackOptions(options);
  if (nutritionRollbackStatus(db, options.verifiedBackup) === 'complete') return;
  db.exec('PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; BEGIN IMMEDIATE');
  try {
    assertSchema(db, 3);
    inspectRollbackArchive(db);
    const before = businessDigest(db);
    const original = schema(db).filter((row) => row.name !== archive);
    if (!hasArchive(db)) db.exec(archiveSQL);
    const generation = Number(
      (
        db.prepare(`SELECT coalesce(max(generation),0)+1 AS n FROM ${archive}`).get() as {
          n: number;
        }
      ).n,
    );
    db.prepare(
      `INSERT INTO ${archive} SELECT ?,'cancelled',user_id,id,CAST(created AS TEXT) FROM cancelled_operations`,
    ).run(generation);
    db.prepare(
      `INSERT INTO ${archive} SELECT ?,'usage',user_id,'',json_object('rows',rows,'bytes',bytes) FROM storage_usage`,
    ).run(generation);
    const manifest: Manifest = {
      format: 1,
      state: 'downgraded',
      created: Date.now(),
      backupReference: options.verifiedBackup,
      schema: original,
      archiveHash: archiveHash(db, generation),
    };
    db.prepare(`INSERT INTO ${archive} VALUES (?,'manifest','','',?)`).run(
      generation,
      JSON.stringify(manifest),
    );
    for (const row of original) if (row.type === 'trigger') db.exec(`DROP TRIGGER "${row.name}"`);
    db.exec(`DROP INDEX audit_tenant_created; DROP INDEX cancelled_tenant_created;
      ALTER TABLE cancelled_operations DROP COLUMN created;
      DROP TABLE storage_usage; PRAGMA user_version=2`);
    assertSchema(db, 2);
    inspectRollbackArchive(db);
    healthy(db);
    if (businessDigest(db) !== before) throw Error('Rollback changed business records');
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function nutritionRollbackStatus(db: DatabaseSync, backupReference: string) {
  const version = (db.prepare('PRAGMA user_version').get() as { user_version: number })
    .user_version;
  if (version === 2) {
    // Startup may have upgraded only OAuth before nutrition initialization failed.
    if (!hasArchive(db)) {
      assertSchema(db, 2);
      healthy(db);
      return 'complete' as const;
    }
    const saved = inspectRollbackArchive(db);
    if (!saved || saved.manifest.backupReference !== backupReference)
      throw Error('Rollback reference does not match the completed nutrition step');
    healthy(db);
    return 'complete' as const;
  }
  assertSchema(db, 3);
  inspectRollbackArchive(db);
  healthy(db);
  return 'pending' as const;
}
