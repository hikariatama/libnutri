import type { DatabaseSync } from 'node:sqlite';
import { statfsSync } from 'node:fs';
import { dirname } from 'node:path';
import { setting } from './limits.js';

const columns: Record<string, string[]> = {
  entries: ['id', 'data'],
  operations: ['id', 'entry_id', 'data'],
  receipts: ['id', 'kind', 'cost'],
  settings: ['id', 'value'],
  cancelled_operations: ['id'],
  imports: ['id'],
  audit: ['id', 'action', 'entry_id'],
};
// Byte accounting includes UTF-8 content and a fixed index/row allowance. SQLite pages,
// WAL and free pages are covered separately by the filesystem admission threshold.
const size = (table: string, prefix = '') =>
  '256' + columns[table].map((c) => `+coalesce(length(CAST(${prefix}${c} AS BLOB)),0)`).join('');

export function storageGuards(db: DatabaseSync) {
  const rows = setting('TENANT_STORAGE_ROWS', 200000),
    bytes = setting('TENANT_STORAGE_BYTES', 128 * 1024 * 1024),
    minimumFree = setting('STORAGE_MIN_FREE_BYTES', 64 * 1024 * 1024);
  const filename = (db.prepare('PRAGMA database_list').get() as { file: string }).file;
  db.function('nutri_row_limit', () => rows);
  db.function('nutri_byte_limit', () => bytes);
  db.function('nutri_disk_available', () => {
    try {
      const fs = statfsSync(dirname(filename));
      return fs.bavail * fs.bsize >= minimumFree ? 1 : 0;
    } catch {
      return 0;
    }
  });
  const exists = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='storage_usage'")
    .get();
  if (exists) return;
  db.exec(
    `CREATE TABLE storage_usage(user_id TEXT PRIMARY KEY,rows INTEGER NOT NULL,bytes INTEGER NOT NULL)`,
  );
  for (const table of Object.keys(columns)) {
    db.exec(`INSERT INTO storage_usage
      SELECT user_id,count(*),sum(${size(table)}) FROM ${table} GROUP BY user_id
      ON CONFLICT(user_id) DO UPDATE SET rows=rows+excluded.rows,bytes=bytes+excluded.bytes;`);
    for (const event of ['INSERT', 'UPDATE', 'DELETE']) {
      const insert = event === 'INSERT',
        remove = event === 'DELETE',
        owner = remove ? 'old.user_id' : 'new.user_id',
        delta = insert
          ? size(table, 'new.')
          : remove
            ? `-(${size(table, 'old.')})`
            : `(${size(table, 'new.')})-(${size(table, 'old.')})`;
      // A small settlement allowance preserves billing for already-admitted AI jobs.
      const extraRows = table === 'receipts' ? 32 : 0,
        extraBytes =
          table === 'receipts'
            ? 1024 * 1024
            : table === 'operations' && event === 'UPDATE'
              ? 65536
              : 0;
      db.exec(`CREATE TRIGGER storage_${table}_${event.toLowerCase()} AFTER ${event} ON ${table} BEGIN
        INSERT INTO storage_usage VALUES (${owner},${insert ? 1 : remove ? -1 : 0},${delta})
        ON CONFLICT(user_id) DO UPDATE SET rows=rows+excluded.rows,bytes=bytes+excluded.bytes;
        ${
          remove
            ? ''
            : `SELECT CASE WHEN
          (${insert ? '1' : '0'}=1 AND (SELECT rows FROM storage_usage WHERE user_id=${owner})>nutri_row_limit()+${extraRows}) OR
          ((${delta})>0 AND (SELECT bytes FROM storage_usage WHERE user_id=${owner})>nutri_byte_limit()+${extraBytes})
          THEN RAISE(ABORT,'tenant_storage_quota') END;
        SELECT CASE WHEN ${table === 'receipts' || (table === 'operations' && event === 'UPDATE') ? '0' : `(${delta})>0`} AND nutri_disk_available()=0
          THEN RAISE(ABORT,'storage_unavailable') END;`
        }
      END;`);
    }
  }
}
