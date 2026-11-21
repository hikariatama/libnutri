import { DatabaseSync } from 'node:sqlite';
import { statSync, realpathSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { rollbackV3ToV2, nutritionRollbackStatus } from './rollback.js';
import { rollbackOAuthToV2, oauthRollbackStatus } from './rollback-oauth.js';

let db: DatabaseSync | undefined;
let oauth: DatabaseSync | undefined;
try {
  const { values } = parseArgs({
    options: {
      database: { type: 'string' },
      'oauth-database': { type: 'string' },
      'writer-stopped': { type: 'boolean' },
      'verified-backup': { type: 'string' },
      confirm: { type: 'string' },
    },
    allowPositionals: false,
  });
  if (
    !values.database ||
    !values['oauth-database'] ||
    !values['writer-stopped'] ||
    !values['verified-backup']?.trim() ||
    values.confirm !== 'rollback-v3-to-v2' ||
    !statSync(values.database).isFile() ||
    !statSync(values['oauth-database']).isFile() ||
    realpathSync(values.database) === realpathSync(values['oauth-database']) ||
    (statSync(values.database).ino === statSync(values['oauth-database']).ino &&
      statSync(values.database).dev === statSync(values['oauth-database']).dev)
  )
    throw Error('Missing rollback prerequisites');
  db = new DatabaseSync(values.database);
  oauth = new DatabaseSync(values['oauth-database']);
  // Both preflights precede the first write. Separate WAL databases commit separately.
  nutritionRollbackStatus(db, values['verified-backup']);
  oauthRollbackStatus(oauth, values['verified-backup']);
  rollbackV3ToV2(db, {
    writerStopped: values['writer-stopped'],
    verifiedBackup: values['verified-backup'],
    confirm: values.confirm,
  });
  rollbackOAuthToV2(oauth, {
    writerStopped: values['writer-stopped'],
    verifiedBackup: values['verified-backup'],
    confirm: values.confirm,
  });
  console.log(
    'Rollback complete: both databases compatible with v2, business records preserved. Keep the writer stopped for verification.',
  );
} catch {
  console.error(
    'Rollback incomplete or refused. Keep the writer stopped; verify both schemas and backups. Earlier steps may be committed; retry only with the same backup reference.',
  );
  process.exitCode = 1;
} finally {
  db?.close();
  oauth?.close();
}
