import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { Store } from '../dist/store.js';
import { initializeDatabase } from '../dist/tenancy.js';
import { Worker } from '../dist/ai.js';
import { body, OAuth } from '../dist/oauth.js';
import { authorize } from '../dist/auth.js';
import { Capacity, AuthenticationAdmission, RateLimit } from '../dist/limits.js';

const owner = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const day = { key: '2026-11-13', timeZoneID: 'Asia/Ho_Chi_Minh' };
const digest = (s) => createHash('sha256').update(s).digest('hex');
function fixture(env = {}) {
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const path = mkdtempSync(tmpdir() + '/libnutri-security-');
  const store = new Store(path, randomBytes(32), owner);
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return {
    path,
    store,
    close() {
      store.db.close();
      rmSync(path, { recursive: true, force: true });
    },
  };
}

test('request bodies preserve fragmented UTF-8 and reject excessive byte lengths', async () => {
  const input = Buffer.from(JSON.stringify({ input: 'Яблоко 🍎' }));
  const stream = Readable.from([...input].map((byte) => Buffer.from([byte])));
  stream.headers = {};
  assert.equal(await body(stream, input.length), input.toString());
  const oversized = Readable.from([input]);
  oversized.headers = {};
  await assert.rejects(body(oversized, input.length - 1), { code: 'payload_too_large' });
  const declared = Readable.from([]);
  declared.headers = { 'content-length': '1000000' };
  await assert.rejects(body(declared, 65536), { status: 413 });
});

test('authentication admission bounds upstream calls and releases slots after errors', async () => {
  const admission = new AuthenticationAdmission(2, 1, 100, 100);
  const config = {
    issuer: 'https://libauth.avx.so',
    introspectionURL: 'https://auth.invalid/introspect',
    clientId: 'test',
    clientSecret: 'mock-secret',
    ownerId: owner,
  };
  const req = (peer) => ({
    headers: { authorization: 'Bearer ' + 'x'.repeat(24), 'x-forwarded-for': randomUUID() },
    socket: { remoteAddress: peer },
  });
  let calls = 0;
  const release = [];
  const send = async () => {
    calls++;
    await new Promise((resolve) => release.push(resolve));
    throw Error('mock outage');
  };
  const first = authorize(req('a'), 'resource', 'nutrition:read', config, send, admission).catch(
    (e) => e,
  );
  const second = authorize(req('b'), 'resource', 'nutrition:read', config, send, admission).catch(
    (e) => e,
  );
  await assert.rejects(authorize(req('a'), 'resource', 'nutrition:read', config, send, admission), {
    status: 429,
  });
  await assert.rejects(authorize(req('c'), 'resource', 'nutrition:read', config, send, admission), {
    status: 429,
  });
  assert.equal(calls, 2);
  release.forEach((resolve) => resolve());
  assert.equal((await first).code, 'auth_unavailable');
  assert.equal((await second).code, 'auth_unavailable');
  await assert.rejects(
    authorize(
      req('a'),
      'resource',
      'nutrition:read',
      config,
      async () => {
        calls++;
        throw Error('mock');
      },
      admission,
    ),
    { code: 'auth_unavailable' },
  );
  assert.equal(calls, 3);
});

test('rotating rate-limit keys cannot evict live buckets; expired capacity is reusable', () => {
  let now = 0;
  const rate = new RateLimit(1, 10, 2, () => now);
  rate.take('a');
  rate.take('b');
  assert.throws(() => rate.take('c'), { status: 429 });
  assert.throws(() => rate.take('a'), { status: 429 });
  now = 11;
  rate.take('c');
  rate.take('a');
});

test('source rate and concurrency rejections do not consume authentication budgets', () => {
  const rate = new AuthenticationAdmission(2, 1, 3, 1);
  rate.take('a')();
  for (let i = 0; i < 20; i++) assert.throws(() => rate.take('a'), { status: 429 });
  rate.take('b')();
  rate.take('c')();
  assert.throws(() => rate.take('d'), { status: 429 });

  const concurrency = new AuthenticationAdmission(2, 1, 3, 3);
  const release = concurrency.take('a');
  for (let i = 0; i < 20; i++) assert.throws(() => concurrency.take('a'), { status: 429 });
  const second = concurrency.take('b');
  for (let i = 0; i < 20; i++) assert.throws(() => concurrency.take('c'), { status: 429 });
  release();
  release();
  concurrency.take('c')();
  second();
  assert.throws(() => concurrency.take('d'), { status: 429 });
});

test('compound rate admission commits all budgets or none, including key capacity and expiry', () => {
  let now = 0;
  const account = new RateLimit(2, 10, 1, () => now);
  const global = new RateLimit(1, 10, 1, () => now);
  RateLimit.takeAll([
    [account, 'a'],
    [global, 'all'],
  ]);
  assert.throws(
    () =>
      RateLimit.takeAll([
        [account, 'a'],
        [global, 'all'],
      ]),
    { status: 429 },
  );
  account.take('a'); // The rejected compound request did not consume a's second slot.
  now = 11;
  RateLimit.takeAll([
    [account, 'b'],
    [global, 'all'],
  ]);
  const otherGlobal = new RateLimit(1, 10, 1, () => now);
  assert.throws(
    () =>
      RateLimit.takeAll([
        [otherGlobal, 'all'],
        [account, 'c'],
      ]),
    { status: 429 },
  );
  otherGlobal.take('all'); // A later key-capacity failure also leaves earlier budgets untouched.
});

test('tenant and global AI limits preserve idempotency and reject before operation creation', async () => {
  const f = fixture();
  const second = new Store(f.path, randomBytes(32), other);
  const budget = new Capacity(2, 12);
  let calls = 0;
  const send = async (_url, { signal }) => {
    calls++;
    return new Promise((_resolve, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
    );
  };
  const a = new Worker(f.store, send, undefined, undefined, budget, 1);
  const b = new Worker(second, send, undefined, undefined, budget, 2);
  try {
    f.store.setKey('mock-key');
    second.setKey('mock-key');
    const entries = [f.store, f.store, second, second].map((store) =>
      store.create({ input: 'Meal', day }),
    );
    const input = (entry) => ({
      operationID: randomUUID(),
      expectedVersion: entry.version,
      input: 'Meal',
    });
    const firstInput = input(entries[0]);
    const first = a.start(entries[0].id, 'analysis', firstInput);
    assert.equal(a.start(entries[0].id, 'analysis', firstInput).operation.id, first.operation.id);
    const rejected = input(entries[1]);
    assert.throws(() => a.start(entries[1].id, 'analysis', rejected), { status: 429 });
    assert.equal(f.store.operation(rejected.operationID), undefined);
    assert.equal(f.store.get(entries[1].id).version, 1);
    b.start(entries[2].id, 'transcription', input(entries[2]), Buffer.alloc(10));
    assert.throws(() => b.checkCapacity(randomUUID(), 3), { status: 429 });
    assert.throws(() => b.start(entries[3].id, 'analysis', input(entries[3])), { status: 429 });
    assert.equal(calls, 2);
    a.cancel(first.operation.id);
    while (a.busy) await new Promise((resolve) => setImmediate(resolve));
    assert.throws(() => b.checkCapacity(randomUUID(), 3), { status: 429 });
    a.start(entries[1].id, 'analysis', rejected);
    assert.equal(calls, 3);
  } finally {
    a.clearAll();
    b.clearAll();
    while (a.busy || b.busy) await new Promise((resolve) => setImmediate(resolve));
    second.db.close();
    f.close();
  }
});

test('storage quotas roll back entire writes, isolate tenants, and clear auxiliary records', () => {
  const f = fixture({ TENANT_STORAGE_ROWS: '6', TENANT_STORAGE_BYTES: '6000' });
  const b = new Store(f.path, randomBytes(32), other);
  try {
    const entry = f.store.create({ input: 'Meal', day });
    f.store.cancel(randomUUID());
    f.store.audit('test', entry.id);
    const before = f.store.db.prepare('SELECT * FROM storage_usage WHERE user_id=?').get(owner);
    assert.equal(before.rows, 5);
    assert.throws(() => f.store.create({ input: 'Another meal', day }), { code: 'storage_quota' });
    assert.equal(f.store.list().length, 1);
    assert.deepEqual(
      f.store.db.prepare('SELECT * FROM storage_usage WHERE user_id=?').get(owner),
      before,
    );
    assert.throws(() => f.store.draft(entry.id, 'я'.repeat(5000), entry.version), {
      code: 'storage_quota',
    });
    assert.equal(f.store.get(entry.id).draftInput, 'Meal');
    b.create({ input: 'Other account', day });
    // A disk-pressure rejection must still allow clearing the account.
    f.store.db.function('nutri_disk_available', () => 0);
    assert.throws(() => f.store.draft(entry.id, 'Larger meal', entry.version), {
      code: 'storage_unavailable',
    });
    f.store.remove(entry.id, entry.version);
    assert.equal(f.store.list().length, 0);
    f.store.clear();
    for (const table of [
      'entries',
      'operations',
      'receipts',
      'imports',
      'audit',
      'cancelled_operations',
    ])
      assert.equal(
        f.store.db.prepare(`SELECT count(*) AS n FROM ${table} WHERE user_id=?`).get(owner).n,
        0,
      );
    assert.equal(
      f.store.db.prepare('SELECT rows FROM storage_usage WHERE user_id=?').get(owner).rows,
      1,
    );
    assert.equal(b.list().length, 1);
  } finally {
    b.db.close();
    f.close();
  }
});

test('orphan cancellation reservations are bounded without preventing real cancellation', () => {
  const f = fixture({ CANCELLATION_RESERVATIONS: '2' });
  try {
    const early = randomUUID();
    f.store.cancel(early);
    f.store.cancel(randomUUID());
    assert.throws(() => f.store.cancel(randomUUID()), { status: 429 });
    f.store.cancel(early);
    const entry = f.store.create({ input: 'Meal', day });
    assert.throws(
      () =>
        f.store.start(
          entry.id,
          'analysis',
          { operationID: early, input: 'Meal', expectedVersion: 1 },
          'mock',
        ),
      { code: 'cancelled' },
    );
    const { operation } = f.store.start(
      entry.id,
      'analysis',
      { operationID: randomUUID(), input: 'Meal', expectedVersion: 1 },
      'mock',
    );
    f.store.cancel(operation.id);
    assert.equal(f.store.operation(operation.id).phase, 'cancelled');
    f.store.db.prepare('UPDATE cancelled_operations SET created=0 WHERE user_id=?').run(owner);
    const reopened = new Store(f.path, randomBytes(32), owner);
    try {
      reopened.cancel(randomUUID());
      assert.equal(
        reopened.db
          .prepare('SELECT count(*) AS n FROM cancelled_operations WHERE user_id=?')
          .get(owner).n,
        1,
      );
    } finally {
      reopened.db.close();
    }
  } finally {
    f.close();
  }
});

test('legacy invalid-token traffic cannot consume valid refresh or revocation capacity', async () => {
  const path = mkdtempSync(tmpdir() + '/libnutri-legacy-security-');
  let oauth = new OAuth('https://nutri.avx.so', path);
  const family = randomUUID(),
    token = 'r'.repeat(43),
    expires = Math.floor(Date.now() / 1000) + 86400;
  oauth.db.prepare('INSERT INTO families(id,expires) VALUES (?,?)').run(family, expires);
  oauth.db
    .prepare(
      'INSERT INTO tokens(digest,kind,client,family,scope,resource,expires) VALUES (?,?,?,?,?,?,?)',
    )
    .run(
      digest(token),
      'refresh',
      'nutrition-ios',
      family,
      'nutrition:read offline_access',
      'https://nutri.avx.so',
      expires,
    );
  const request = async (route, data) => {
    const req = Readable.from([new URLSearchParams(data).toString()]);
    req.headers = {};
    req.method = 'POST';
    req.socket = { remoteAddress: 'mock-peer' };
    let status, result;
    const res = {
      setHeader() {},
      writeHead(code) {
        status = code;
      },
      end(raw) {
        result = JSON.parse(raw);
      },
    };
    await oauth.handle(req, res, new URL(route, 'https://nutri.avx.so'));
    return { status, ...result };
  };
  try {
    for (let i = 0; i < 610; i++)
      await request('/oauth/revoke', { client_id: 'nutrition-ios', token: 'bogus' + i });
    const refreshed = await request('/oauth/token', {
      grant_type: 'refresh_token',
      client_id: 'nutrition-ios',
      refresh_token: token,
    });
    assert.equal(refreshed.status, 200);
    assert.equal(
      (
        await request('/oauth/revoke', {
          client_id: 'nutrition-ios',
          token: refreshed.refresh_token,
        })
      ).status,
      200,
    );
    assert.equal(oauth.verify(refreshed.access_token), false);
    oauth.db.close();
    oauth = new OAuth('https://nutri.avx.so', path);
    assert.equal(oauth.db.prepare('SELECT count(*) AS n FROM tokens').get().n, 0);
  } finally {
    oauth.db.close();
    rmSync(path, { recursive: true, force: true });
  }
});

test('legacy refresh limits survive restart, preserve replay detection and prune expired access', async () => {
  const path = mkdtempSync(tmpdir() + '/libnutri-rotation-security-');
  const previous = process.env.OAUTH_FAMILY_REFRESHES;
  process.env.OAUTH_FAMILY_REFRESHES = '3';
  let oauth = new OAuth('https://nutri.avx.so', path);
  try {
    const family = randomUUID();
    const initial = oauth.issue(
      'nutrition-ios',
      'nutrition:read offline_access',
      'https://nutri.avx.so',
      family,
    );
    oauth.db.prepare("UPDATE tokens SET expires=0 WHERE kind='access'").run();
    oauth.db.close();
    oauth = new OAuth('https://nutri.avx.so', path);
    assert.equal(
      oauth.db.prepare("SELECT count(*) AS n FROM tokens WHERE kind='access'").get().n,
      0,
    );
    assert.equal(oauth.db.prepare('SELECT issued FROM families WHERE id=?').get(family).issued, 1);
    // The persisted used digest must remain available for replay revocation.
    oauth.db.prepare('UPDATE tokens SET used=1 WHERE digest=?').run(digest(initial.refresh_token));
    assert.equal(
      oauth.db.prepare('SELECT used FROM tokens WHERE digest=?').get(digest(initial.refresh_token))
        .used,
      1,
    );
    oauth.issue('nutrition-ios', 'nutrition:read offline_access', 'https://nutri.avx.so', family);
    assert.equal(oauth.db.prepare('SELECT issued FROM families WHERE id=?').get(family).issued, 2);
    oauth.issue('nutrition-ios', 'nutrition:read offline_access', 'https://nutri.avx.so', family);
    assert.throws(
      () =>
        oauth.issue(
          'nutrition-ios',
          'nutrition:read offline_access',
          'https://nutri.avx.so',
          family,
        ),
      /temporarily_unavailable/,
    );
    oauth.db.prepare('UPDATE families SET expires=0 WHERE id=?').run(family);
    oauth.db.close();
    oauth = new OAuth('https://nutri.avx.so', path);
    assert.equal(oauth.db.prepare('SELECT count(*) AS n FROM families').get().n, 0);
    assert.equal(oauth.db.prepare('SELECT count(*) AS n FROM tokens').get().n, 0);
  } finally {
    if (previous === undefined) delete process.env.OAUTH_FAMILY_REFRESHES;
    else process.env.OAUTH_FAMILY_REFRESHES = previous;
    oauth.db.close();
    rmSync(path, { recursive: true, force: true });
  }
});

test('legacy renewal rate persists across restart and throttling does not burn the token', async () => {
  const path = mkdtempSync(tmpdir() + '/libnutri-legacy-rate-');
  let oauth = new OAuth('https://nutri.avx.so', path);
  const initial = oauth.issue(
    'nutrition-ios',
    'nutrition:read offline_access',
    'https://nutri.avx.so',
  );
  let token = initial.refresh_token;
  const renew = async () => {
    const req = Readable.from([
      new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: 'nutrition-ios',
        refresh_token: token,
      }).toString(),
    ]);
    req.method = 'POST';
    req.headers = {};
    let status, payload;
    const res = {
      setHeader() {},
      writeHead(value) {
        status = value;
      },
      end(raw) {
        payload = JSON.parse(raw);
      },
    };
    await oauth.handle(req, res, new URL('https://nutri.avx.so/oauth/token'));
    if (status === 200) token = payload.refresh_token;
    return status;
  };
  try {
    for (let i = 0; i < 6; i++) assert.equal(await renew(), 200);
    assert.equal(await renew(), 429);
    assert.equal(
      oauth.db.prepare('SELECT used FROM tokens WHERE digest=?').get(digest(token)).used,
      0,
    );
    oauth.db.close();
    oauth = new OAuth('https://nutri.avx.so', path);
    assert.equal(await renew(), 429);
    oauth.db.prepare('UPDATE families SET refresh_window=0').run();
    assert.equal(await renew(), 200);
  } finally {
    oauth.db.close();
    rmSync(path, { recursive: true, force: true });
  }
});

test('a future database version fails closed without downgrading the schema', () => {
  const f = fixture();
  try {
    f.store.db.exec('PRAGMA user_version=4');
    assert.throws(
      () => initializeDatabase(f.store.db, randomBytes(32), owner),
      /Unsupported database schema/,
    );
    assert.equal(f.store.db.prepare('PRAGMA user_version').get().user_version, 4);
  } finally {
    f.close();
  }
});
