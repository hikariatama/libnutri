import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { service } from '../dist/server.js';

const origin = 'https://libnutri.avx.so';
const ids = {
  a: '11111111-1111-4111-8111-111111111111',
  b: '22222222-2222-4222-8222-222222222222',
  c: '33333333-3333-4333-8333-333333333333',
};
async function fixture(env = {}) {
  const dir = mkdtempSync(tmpdir() + '/libnutri-admission-routing-');
  const revoked = new Set();
  const introspection = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const token = new URLSearchParams(Buffer.concat(chunks).toString()).get('token');
    res.setHeader('Content-Type', 'application/json');
    res.end(
      JSON.stringify({
        active: !revoked.has(token),
        iss: 'https://auth.invalid',
        sub: ids[token?.[0]],
        username: token?.[0] === 'a' ? 'alice' : 'bob',
        aud: origin + (token?.includes('mcp') ? '/mcp' : ''),
        scope: token?.includes('readonly') ? 'nutrition:read' : 'nutrition:read nutrition:write',
      }),
    );
  });
  await new Promise((resolve) => introspection.listen(0, '127.0.0.1', resolve));
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  let app;
  try {
    Object.assign(process.env, env);
    app = service(
      origin,
      dir,
      randomBytes(32),
      () => {
        throw Error('Unexpected provider call');
      },
      {
        issuer: 'https://auth.invalid',
        introspectionURL: 'http://127.0.0.1:' + introspection.address().port,
        clientId: 'synthetic',
        clientSecret: 'synthetic',
        ownerId: ids.a,
      },
    );
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const token = (who = 'a', mcp = false, readonly = false) =>
    who.repeat(24) + (mcp ? 'mcp' : '') + (readonly ? 'readonly' : '');
  const send = (path, bearer = token(), input, host = 'libnutri.avx.so') =>
    new Promise((resolve, reject) => {
      const payload = input === undefined ? undefined : JSON.stringify(input);
      const req = request(
        {
          hostname: '127.0.0.1',
          port: app.server.address().port,
          path,
          method: payload === undefined ? 'GET' : 'POST',
          headers: {
            host,
            authorization: 'Bearer ' + bearer,
            Accept: 'application/json, text/event-stream',
            'Content-Type': 'application/json',
            ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
          },
        },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () =>
            resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }),
          );
        },
      );
      req.on('error', reject);
      req.end(payload);
    });
  return {
    app,
    revoked,
    token,
    send,
    async close() {
      for (const c of app.contexts.values()) {
        c.worker.cancelAll();
        c.store.db.close();
      }
      app.legacyOAuth.db.close();
      app.server.closeAllConnections();
      introspection.closeAllConnections();
      await Promise.all([
        new Promise((r) => app.server.close(r)),
        new Promise((r) => introspection.close(r)),
      ]);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
const meal = () => ({
  id: randomUUID(),
  input: 'Synthetic meal',
  day: { key: '2026-11-14', timeZoneID: 'UTC' },
  nutrition: { calories: 100, protein: 5, fiber: 2 },
});
const tool = (name, args = {}) => ({
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  params: { name, arguments: args },
});

test('absolute-form and normalized MCP paths require MCP audience at entry and tool authorization', async () => {
  const f = await fixture();
  try {
    for (const path of ['/mcp?x=1', origin + '/mcp?x=1', origin + '/api/../mcp?x=1']) {
      assert.equal((await f.send(path, f.token(), tool('get_profile'))).status, 401);
      const profile = await f.send(path, f.token('a', true), tool('get_profile'));
      assert.equal(profile.status, 200);
      assert.equal(profile.body.result.structuredContent.id, ids.a);
      const denied = await f.send(path, f.token('a', true, true), tool('add_meal', meal()));
      assert.equal(denied.body.result.isError, true);
      assert.equal(JSON.parse(denied.body.result.content[0].text).error, 'insufficient_scope');
    }
    assert.equal((await f.send(origin + '/api/v1/me', f.token())).status, 200);
    assert.equal((await f.send(origin + '/api/v1/me', f.token('a', true))).status, 401);

    // The same normalized target must select the legacy MCP resource too.
    const legacy = 'https://nutri.avx.so';
    const family = randomUUID(),
      expires = Math.floor(Date.now() / 1000) + 900;
    f.app.legacyOAuth.db
      .prepare('INSERT INTO families(id,expires) VALUES (?,?)')
      .run(family, expires);
    for (const mcp of [false, true]) {
      const bearer = 'legacy'.repeat(6) + (mcp ? 'mcp' : '');
      f.app.legacyOAuth.db
        .prepare(
          'INSERT INTO tokens(digest,kind,client,family,scope,resource,expires) VALUES (?,?,?,?,?,?,?)',
        )
        .run(
          createHash('sha256').update(bearer).digest('hex'),
          'access',
          'synthetic',
          family,
          'nutrition:read nutrition:write',
          legacy + (mcp ? '/mcp' : ''),
          expires,
        );
      const response = await f.send(
        legacy + '/mcp?x=1',
        bearer,
        tool('get_profile'),
        'nutri.avx.so',
      );
      assert.equal(response.status, mcp ? 200 : 401);
      if (mcp) assert.equal(response.body.result.structuredContent.id, ids.a);
    }
  } finally {
    await f.close();
  }
});

test('account-rejected REST writes leave global budget available to MCP writes', async () => {
  const f = await fixture({
    WRITE_REQUESTS_PER_MINUTE: '2',
    GLOBAL_WRITE_REQUESTS_PER_MINUTE: '4',
  });
  try {
    for (let i = 0; i < 2; i++)
      assert.equal((await f.send('/api/v1/entries', f.token(), meal())).status, 201);
    for (let i = 0; i < 8; i++)
      assert.equal((await f.send('/api/v1/entries', f.token(), meal())).status, 429);
    for (let i = 0; i < 2; i++) {
      const result = await f.send('/mcp', f.token('b', true), tool('add_meal', meal()));
      assert.equal(result.status, 200);
      assert.notEqual(result.body.result.isError, true);
    }
    assert.equal(f.app.context(ids.a).store.list().length, 2);
    assert.equal(f.app.context(ids.b).store.list().length, 2);
    assert.equal((await f.send('/api/v1/entries', f.token('c'), meal())).status, 429);
  } finally {
    await f.close();
  }
});

test('shared long-poll snapshots still reauthorize each waiting credential independently', async () => {
  const f = await fixture();
  try {
    const baseline = await f.send('/api/v1/changes');
    const revokedToken = f.token('a') + 'other';
    const path = '/api/v1/changes?after=' + baseline.body.cursor;
    const valid = f.send(path);
    const invalid = f.send(path, revokedToken);
    // Wait for actual admission rather than relying on a network timing assumption.
    const deadline = Date.now() + 3000;
    while (f.app.context(ids.a).changes.pending < 2) {
      assert.ok(Date.now() < deadline, 'long-poll requests were not admitted');
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    f.revoked.add(revokedToken);
    f.app.context(ids.a).store.create(meal());
    assert.equal((await valid).status, 200);
    assert.equal((await invalid).status, 401);
  } finally {
    await f.close();
  }
});

test('unified service accepts a bounded import larger than the former proxy 1 MiB limit', async () => {
  const f = await fixture();
  try {
    const now = Date.now();
    const entries = Array.from({ length: 500 }, () => ({
      id: randomUUID(),
      originalInput: 'Meal description. '.repeat(150),
      draftInput: null,
      inputSource: 'text',
      nutrition: null,
      day: { key: '2026-11-21', timeZoneID: 'UTC' },
      consumedAt: now,
      createdAt: now,
      updatedAt: now,
    }));
    const input = { id: randomUUID(), entries };
    assert.ok(Buffer.byteLength(JSON.stringify(input)) > 1024 * 1024);
    assert.equal((await f.send('/api/v1/import', f.token(), input)).status, 200);
    assert.equal(f.app.context(ids.a).store.list().length, 500);
  } finally {
    await f.close();
  }
});
