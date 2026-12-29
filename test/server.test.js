import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createApp, loadConfig } from '../server.js';
import { makeMockFetch, SAMPLE_BYTES, SAMPLE_SHA, SAMPLE_UUID } from './mock.js';

async function withServer(fn, extraEnv = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'onlyhaven-test-'));
  const cfg = loadConfig({ PORT: '0', HOST: '127.0.0.1', DATA_DIR: dir, API_DELAY_MS: '0', LOG: '0', ...extraEnv });
  const { server } = createApp(cfg, { fetchImpl: makeMockFetch() });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    await fn(base, dir);
  } finally {
    await new Promise((r) => server.close(r));
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('API endpoints, spec-check, and detail routes', async () => {
  await withServer(async (base) => {
    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.ok, true);

    const spec = await (await fetch(`${base}/api/spec-check`)).json();
    assert.equal(spec.version, '1.0.0');
    assert.ok(spec.endpoints.every((e) => e.present));

    const creators = await (await fetch(`${base}/api/creators`)).json();
    assert.equal(creators.total, 1);
    assert.equal(creators.creators[0].name, 'testcreator');

    const posts = await (await fetch(`${base}/api/posts`)).json();
    assert.equal(posts.posts[0].attachments[0].url, `/m/${SAMPLE_SHA}/original.jpg`);

    const popPosts = await (await fetch(`${base}/api/posts/popular`)).json();
    assert.equal(popPosts.posts[0].score, 5);

    const dms = await (await fetch(`${base}/api/dms`)).json();
    assert.equal(dms.dms[0].id, '2001');

    const popDms = await (await fetch(`${base}/api/dms/popular`)).json();
    assert.equal(popDms.dms[0].score, 3);

    const tags = await (await fetch(`${base}/api/tags`)).json();
    assert.equal(tags.tags[0].slug, 'cosplay');

    const hash = await (await fetch(`${base}/api/hash?sha256=${SAMPLE_SHA}`)).json();
    assert.equal(hash.matches[0].ownerId, '1001');

    const hm = await (await fetch(`${base}/api/media/${SAMPLE_UUID}/heatmap`)).json();
    assert.equal(hm.v.length, 100);

    const creator = await (await fetch(`${base}/api/creator/onlyfans/30340311`)).json();
    assert.equal(creator.profile.name, 'testcreator');
    assert.equal(creator.tags[0].slug, 'cosplay');

    const sim = await (await fetch(`${base}/api/creator/onlyfans/30340311/similar`)).json();
    assert.equal(sim.creators.length, 1);

    const post = await (await fetch(`${base}/api/post/onlyfans/30340311/1001`)).json();
    assert.equal(post.revisions.length, 1);

    const rev = await (await fetch(`${base}/api/post/onlyfans/30340311/1001/revisions/1`)).json();
    assert.equal(rev.caption, 'Old caption');

    const dm = await (await fetch(`${base}/api/dm/onlyfans/30340311/2001`)).json();
    assert.equal(dm.id, '2001');
  });
});

test('media, thumbnail, avatar proxies, Range requests, and ZIP streaming', async () => {
  await withServer(async (base) => {
    const rFull = await fetch(`${base}/m/${SAMPLE_SHA}/original.jpg`);
    assert.equal(rFull.status, 200);
    assert.equal(rFull.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(Buffer.from(await rFull.arrayBuffer()), SAMPLE_BYTES);

    const rRange = await fetch(`${base}/m/${SAMPLE_SHA}/original.jpg`, { headers: { Range: 'bytes=0-4' } });
    assert.equal(rRange.status, 206);
    assert.deepEqual(Buffer.from(await rRange.arrayBuffer()), SAMPLE_BYTES.subarray(0, 5));

    const rThumb = await fetch(`${base}/t/${SAMPLE_SHA}`);
    assert.equal(rThumb.status, 200);

    const rAvatar = await fetch(`${base}/api/avatar/onlyfans/30340311`);
    assert.equal(rAvatar.status, 200);

    const rZip = await fetch(`${base}/api/zip`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: [{ kind: 'post', service: 'onlyfans', creatorId: '30340311', id: '1001' }], name: 'test.zip' }),
    });
    assert.equal(rZip.status, 200);
    const zbuf = Buffer.from(await rZip.arrayBuffer());
    assert.equal(zbuf.readUInt32LE(0), 0x04034b50);
    assert.ok(zbuf.includes(SAMPLE_BYTES));
  });
});

test('bookmarks, download job, and library management', async () => {
  await withServer(async (base) => {
    const bmRes = await (await fetch(`${base}/api/bookmarks/creator`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ service: 'onlyfans', id: '30340311', name: 'testcreator', displayName: 'Test Creator' }),
    })).json();
    assert.equal(bmRes.bookmarked, true);

    const job = await (await fetch(`${base}/api/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'items', items: [{ kind: 'post', service: 'onlyfans', creatorId: '30340311', id: '1001' }], label: 'Test job' }),
    })).json();
    assert.ok(job.id);

    // Poll until done
    let final;
    for (let i = 0; i < 40; i++) {
      const list = await (await fetch(`${base}/api/jobs`)).json();
      final = list.jobs.find((j) => j.id === job.id);
      if (final?.status === 'done') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(final.status, 'done');
    assert.equal(final.doneFiles, 1);

    const lib = await (await fetch(`${base}/api/library`)).json();
    assert.equal(lib.entries[0].name, 'onlyfans');
  });
});

test('security: Basic auth, host check, and path traversal', async () => {
  await withServer(async (base) => {
    const r401 = await fetch(`${base}/api/config`);
    assert.equal(r401.status, 401);

    const auth = 'Basic ' + Buffer.from('alice:secret').toString('base64');
    const r200 = await fetch(`${base}/api/config`, { headers: { Authorization: auth } });
    assert.equal(r200.status, 200);

    const rTrav = await fetch(`${base}/api/library?path=../../etc`, { headers: { Authorization: auth } });
    assert.equal(rTrav.status, 403);
  }, { AUTH_USER: 'alice', AUTH_PASS: 'secret' });
});

test('session token and account bookmarks', async () => {
  await withServer(async (base) => {
    const r401 = await fetch(`${base}/api/account/bookmarks`);
    assert.equal(r401.status, 401);

    const saved = await (await fetch(`${base}/api/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session: 'secret-token' }),
    })).json();
    assert.equal(saved.set, true);
    assert.equal(saved.source, 'saved');

    const acct = await (await fetch(`${base}/api/account/bookmarks`)).json();
    assert.equal(acct.creators.length, 1);
    assert.equal(acct.posts.length, 1);
    assert.equal(acct.dms.length, 1);

    const cleared = await (await fetch(`${base}/api/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session: '' }),
    })).json();
    assert.equal(cleared.set, false);
  });
});

test('session normalization: cookie pairs, prefixes, and encoded tokens', async () => {
  const { normSessionValue, SESSION_COOKIE } = await import('../server.js');
  // The site's better-auth cookie name must be the __Secure- prefixed one.
  assert.equal(SESSION_COOKIE, ['__Secure-', 'oh', '.', 'session_', 'token'].join(''));
  // Bare token passes through untouched (percent-encoding preserved byte-for-byte).
  const enc = 'abc%2Bdef%2Fghi%3D';
  assert.equal(normSessionValue(enc), enc);
  // Full cookie pairs (any known name) reduce to the bare value.
  assert.equal(normSessionValue(`${SESSION_COOKIE}=${enc}`), enc);
  assert.equal(normSessionValue(`oh.session_token=${enc}`), enc);
  assert.equal(normSessionValue(`session=${enc}`), enc);
  // Legacy conveniences still work.
  assert.equal(normSessionValue(`cookie: ${enc}`), enc);
  assert.equal(normSessionValue(`"${enc}"`), enc);
  assert.equal(normSessionValue('  secret-token  '), 'secret-token');
  assert.equal(normSessionValue(''), '');
});
