import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes, createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { OAuth } from '../dist/oauth.js';
import { Store } from '../dist/store.js';
import { businessDigest, rollbackV3ToV2 } from '../dist/rollback.js';
import { oauthBusinessDigest, rollbackOAuthToV2 } from '../dist/rollback-oauth.js';

const origin = 'https://synthetic.invalid';
const options = {
  writerStopped: true,
  verifiedBackup: 'both-synthetic-backups-verified',
  confirm: 'rollback-v3-to-v2',
};
const hash = (value) => createHash('sha256').update(value).digest('hex');
function fixture() {
  const directory = mkdtempSync(tmpdir() + '/libnutri-oauth-rollback-');
  const oauth = new OAuth(origin, directory + '/oauth');
  const issued = oauth.issue('nutrition-ios', 'nutrition:read offline_access', origin);
  oauth.issue('nutrition-ios', 'nutrition:read', origin);
  const family = oauth.db
    .prepare('SELECT family FROM tokens WHERE digest=?')
    .get(hash(issued.access_token)).family;
  const window = Math.floor(Date.now() / 1000) + 60;
  oauth.db
    .prepare('UPDATE families SET issued=7,refresh_window=?,refresh_requests=2 WHERE id=?')
    .run(window, family);
  oauth.db.close();
  return { directory, filename: directory + '/oauth/state.sqlite', issued, family, window };
}
async function endpoint(oauth, callback) {
  const server = createServer((req, res) => {
    void oauth.handle(req, res, new URL(req.url, origin));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    return await callback(async (body) => {
      const response = await fetch('http://127.0.0.1:' + server.address().port + '/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(body),
      });
      assert.equal(response.status, 200);
      return response.json();
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}
async function roundTrip(OldOAuth) {
  const f = fixture();
  let db;
  let oauth;
  try {
    db = new DatabaseSync(f.filename);
    const before = oauthBusinessDigest(db);
    rollbackOAuthToV2(db, options);
    assert.equal(oauthBusinessDigest(db), before);
    assert.equal(db.prepare('PRAGMA table_info(families)').all().length, 3);
    // Retry is a no-op, with the same durable backup reference.
    rollbackOAuthToV2(db, options);
    assert.equal(oauthBusinessDigest(db), before);
    assert.throws(() => rollbackOAuthToV2(db, { ...options, verifiedBackup: 'another-run' }));
    db.close();
    let refresh;
    let created;
    if (OldOAuth) {
      oauth = new OldOAuth(origin, f.directory + '/oauth');
      assert.equal(oauth.verify(f.issued.access_token), true);
      const verifier = 'a'.repeat(43),
        code = 'synthetic-code-after-downgrade';
      oauth.db.prepare('INSERT INTO codes VALUES (?,?)').run(
        hash(code),
        JSON.stringify({
          client: 'nutrition-ios',
          redirect: 'nutritiontracker://oauth/callback',
          challenge: createHash('sha256').update(verifier).digest('base64url'),
          scope: 'nutrition:read offline_access',
          resource: origin,
          expires: Math.floor(Date.now() / 1000) + 120,
        }),
      );
      await endpoint(oauth, async (post) => {
        refresh = await post({
          grant_type: 'refresh_token',
          client_id: 'nutrition-ios',
          refresh_token: f.issued.refresh_token,
          resource: origin,
        });
        created = await post({
          grant_type: 'authorization_code',
          client_id: 'nutrition-ios',
          code,
          code_verifier: verifier,
          redirect_uri: 'nutritiontracker://oauth/callback',
          resource: origin,
        });
      });
      assert.equal(oauth.verify(refresh.access_token), true);
      assert.equal(oauth.verify(created.access_token), true);
      oauth.db.close();
      oauth = undefined;
      db = new DatabaseSync(f.filename);
    } else {
      db = new DatabaseSync(f.filename);
      // The v2 issuer stores new families positionally and retains all token rows.
      db.prepare('UPDATE tokens SET used=1 WHERE digest=?').run(hash(f.issued.refresh_token));
      const insert = db.prepare(
        'INSERT INTO tokens(digest,kind,client,family,scope,resource,expires) VALUES (?,?,?,?,?,?,?)',
      );
      const expiry = Math.floor(Date.now() / 1000) + 900;
      insert.run(
        hash('old-access'),
        'access',
        'nutrition-ios',
        f.family,
        'nutrition:read',
        origin,
        expiry,
      );
      db.prepare('INSERT INTO families VALUES (?,0,?)').run('old-family', expiry + 1000);
      insert.run(
        hash('old-family-access'),
        'access',
        'nutrition-ios',
        'old-family',
        'nutrition:read',
        origin,
        expiry,
      );
    }
    const priorUpgrade = oauthBusinessDigest(db);
    const archived = db
      .prepare("SELECT * FROM _nutri_oauth_rollback_v3 WHERE kind='family' ORDER BY id")
      .all();
    db.close();
    oauth = new OAuth(origin, f.directory + '/oauth');
    assert.equal(oauthBusinessDigest(oauth.db), priorUpgrade);
    assert.deepEqual(
      oauth.db
        .prepare("SELECT * FROM _nutri_oauth_rollback_v3 WHERE kind='family' ORDER BY id")
        .all(),
      archived,
    );
    assert.deepEqual(
      {
        ...oauth.db
          .prepare('SELECT issued,refresh_window,refresh_requests FROM families WHERE id=?')
          .get(f.family),
      },
      { issued: 8, refresh_window: f.window, refresh_requests: 3 },
    );
    const newFamily = OldOAuth
      ? oauth.db.prepare('SELECT family FROM tokens WHERE digest=?').get(hash(created.access_token))
          .family
      : 'old-family';
    assert.equal(
      oauth.db.prepare('SELECT issued FROM families WHERE id=?').get(newFamily).issued,
      1,
    );
    if (OldOAuth) {
      assert.equal(oauth.verify(created.access_token), true);
      await endpoint(oauth, async (post) => {
        const next = await post({
          grant_type: 'refresh_token',
          client_id: 'nutrition-ios',
          refresh_token: refresh.refresh_token,
          resource: origin,
        });
        assert.equal(oauth.verify(next.access_token), true);
      });
    }
    assert.equal(oauth.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally {
    try {
      db?.close();
    } catch {}
    oauth?.db.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
}
test('OAuth rollback preserves token rows and reupgrade retains counters plus v2 issuances', () =>
  roundTrip());
test(
  'exact historical OAuth creates families and refreshes post-v3 tokens across rollback and reupgrade',
  {
    skip: !process.env.LIBNUTRI_ROLLBACK_OLD_DIST,
  },
  async () => {
    const { OAuth: OldOAuth } = await import(
      pathToFileURL(process.env.LIBNUTRI_ROLLBACK_OLD_DIST + '/oauth.js').href
    );
    await roundTrip(OldOAuth);
  },
);
test('OAuth unknown schemas and corrupt archived counters refuse writes', () => {
  for (const mutation of [
    'ALTER TABLE families ADD COLUMN unexpected TEXT',
    'DROP INDEX tokens_expiry',
    'PRAGMA user_version=1',
  ]) {
    const f = fixture();
    const db = new DatabaseSync(f.filename);
    try {
      db.exec(mutation);
      const before = oauthBusinessDigest(db);
      assert.throws(() => rollbackOAuthToV2(db, options));
      assert.equal(oauthBusinessDigest(db), before);
      assert.equal(
        db.prepare("SELECT 1 FROM sqlite_schema WHERE name='_nutri_oauth_rollback_v3'").get(),
        undefined,
      );
    } finally {
      db.close();
      rmSync(f.directory, { recursive: true, force: true });
    }
  }
  const f = fixture();
  const db = new DatabaseSync(f.filename);
  try {
    rollbackOAuthToV2(db, options);
    db.exec("UPDATE _nutri_oauth_rollback_v3 SET value='{}' WHERE kind='family'");
    const before = oauthBusinessDigest(db);
    assert.throws(() => new OAuth(origin, f.directory + '/oauth'));
    assert.equal(oauthBusinessDigest(db), before);
    assert.equal(db.prepare('PRAGMA table_info(families)').all().length, 3);
  } finally {
    db.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});
test('OAuth archive failure rolls back atomically and unsupported token deletion refuses reupgrade', () => {
  const f = fixture();
  const db = new DatabaseSync(f.filename);
  try {
    db.exec('UPDATE families SET issued=-1');
    const before = oauthBusinessDigest(db);
    assert.throws(() => rollbackOAuthToV2(db, options));
    assert.equal(oauthBusinessDigest(db), before);
    assert.equal(
      db.prepare("SELECT 1 FROM sqlite_schema WHERE name='_nutri_oauth_rollback_v3'").get(),
      undefined,
    );
    assert.equal(db.prepare('PRAGMA table_info(families)').all().length, 6);
    db.exec('UPDATE families SET issued=7');
    rollbackOAuthToV2(db, options);
    db.prepare('DELETE FROM tokens WHERE digest=?').run(hash(f.issued.access_token));
    const changed = oauthBusinessDigest(db);
    assert.throws(() => new OAuth(origin, f.directory + '/oauth'));
    assert.equal(oauthBusinessDigest(db), changed);
    assert.equal(db.prepare('PRAGMA table_info(families)').all().length, 3);
  } finally {
    db.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});
test('two-database CLI prevalidates both and resumes an earlier committed nutrition step', () => {
  const f = fixture();
  const store = new Store(f.directory, randomBytes(32), '11111111-1111-4111-8111-111111111111');
  store.db.close();
  const db = new DatabaseSync(f.directory + '/nutri.sqlite');
  const oauth = new DatabaseSync(f.filename);
  const cli = new URL('../dist/rollback-cli.js', import.meta.url);
  const invoke = () =>
    spawnSync(
      process.execPath,
      [
        cli.pathname,
        '--database',
        f.directory + '/nutri.sqlite',
        '--oauth-database',
        f.filename,
        '--writer-stopped',
        '--verified-backup',
        options.verifiedBackup,
        '--confirm',
        options.confirm,
      ],
      { encoding: 'utf8' },
    );
  try {
    const before = businessDigest(db),
      tokens = oauthBusinessDigest(oauth);
    oauth.exec('CREATE TABLE unexpected(id TEXT)');
    assert.equal(invoke().status, 1);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 3);
    assert.equal(businessDigest(db), before);
    oauth.exec('DROP TABLE unexpected');
    // Simulate interruption between the two separate atomic commits.
    rollbackV3ToV2(db, options);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
    assert.equal(oauth.prepare('PRAGMA table_info(families)').all().length, 6);
    assert.equal(invoke().status, 0);
    assert.equal(invoke().status, 0);
    assert.equal(businessDigest(db), before);
    assert.equal(oauthBusinessDigest(oauth), tokens);
    assert.equal(oauth.prepare('PRAGMA table_info(families)').all().length, 3);
  } finally {
    db.close();
    oauth.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});
test('known baseline schemas allow rollback after only one database upgraded during failed startup', () => {
  for (const baseline of ['nutrition', 'oauth', 'both']) {
    const f = fixture();
    const store = new Store(f.directory, randomBytes(32), '11111111-1111-4111-8111-111111111111');
    store.db.close();
    const db = new DatabaseSync(f.directory + '/nutri.sqlite');
    const oauth = new DatabaseSync(f.filename);
    try {
      // Exact old-schema fixtures: no v3-specific metadata ever needs restoring here.
      if (baseline !== 'oauth') {
        rollbackV3ToV2(db, options);
        db.exec('DROP TABLE _nutri_rollback_v3');
      }
      if (baseline !== 'nutrition') {
        rollbackOAuthToV2(oauth, options);
        oauth.exec('DROP TABLE _nutri_oauth_rollback_v3');
      }
      const before = businessDigest(db),
        tokens = oauthBusinessDigest(oauth);
      const cli = new URL('../dist/rollback-cli.js', import.meta.url);
      const run = spawnSync(
        process.execPath,
        [
          cli.pathname,
          '--database',
          f.directory + '/nutri.sqlite',
          '--oauth-database',
          f.filename,
          '--writer-stopped',
          '--verified-backup',
          options.verifiedBackup,
          '--confirm',
          options.confirm,
        ],
        { encoding: 'utf8' },
      );
      assert.equal(run.status, 0);
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
      assert.equal(oauth.prepare('PRAGMA table_info(families)').all().length, 3);
      assert.equal(businessDigest(db), before);
      assert.equal(oauthBusinessDigest(oauth), tokens);
    } finally {
      db.close();
      oauth.close();
      rmSync(f.directory, { recursive: true, force: true });
    }
  }
});
