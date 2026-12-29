import crypto from 'node:crypto';
import { SESSION_COOKIE } from '../server.js';

export const SAMPLE_BYTES = Buffer.from('hello onlyhaven media content');
export const SAMPLE_SHA = crypto.createHash('sha256').update(SAMPLE_BYTES).digest('hex');
export const SAMPLE_UUID = '785029e3-806a-467f-9a79-6b1b33cec1f3';
export const SAMPLE_THUMB = Buffer.from('RIFF\x00\x00\x00\x00WEBPVP8 ');

export function makeMockFetch() {
  const creator = {
    id: '30340311',
    name: 'testcreator',
    displayName: 'Test Creator',
    service: 'onlyfans',
    indexed: 1700000000,
    updated: 1700001000,
    contentUpdated: 1700001000,
    bookmarked: 42,
    dmCount: 1,
    postCount: 1,
    videoCount: 0,
    imageCount: 1,
    avatarThumbhash: null,
    headerThumbhash: null,
    gender: 'woman',
    creatorTags: ['cosplay'],
  };
  const att = {
    position: 0,
    id: SAMPLE_UUID,
    sha256: SAMPLE_SHA,
    kind: 'image',
    mimeType: 'image/jpeg',
    width: 800,
    height: 600,
    durationMs: null,
    bytes: SAMPLE_BYTES.length,
    storageKey: SAMPLE_SHA,
    variants: [{ name: 'original.jpg', bytes: SAMPLE_BYTES.length }],
    previewThumbhash: null,
    hasPreview: true,
    originalFilename: 'photo.jpg',
  };
  const postRow = {
    id: '1001',
    service: 'onlyfans',
    creatorId: '30340311',
    creatorName: 'testcreator',
    title: 'First Post',
    captionText: 'Hello world',
    added: 1700000500,
    published: 1700000400,
    bookmarked: 5,
    attachments: [att],
    tags: ['cosplay'],
    creatorTags: ['cosplay'],
  };
  const dmRow = {
    id: '2001',
    service: 'onlyfans',
    creatorId: '30340311',
    creatorName: 'testcreator',
    contentText: 'Hello DM',
    bookmarked: 3,
    attachments: [att],
    creatorTags: ['cosplay'],
  };

  return async function mockFetch(url, opts = {}) {
    const u = new URL(url);
    const p = u.pathname;

    if (p === '/swagger/openapi.yaml') {
      return new Response([
        'openapi: 3.0.3',
        'info:',
        '  version: 1.0.0',
        'paths:',
        '  /api/v1/creators:',
        '  /api/v1/posts:',
        '  /api/v1/posts/popular:',
        '  /api/v1/dms:',
        '  /api/v1/dms/popular:',
        '  /api/v1/tags:',
        '  /api/v1/media/lookup:',
        '  /api/v1/media/{id}/heatmap:',
        '  /api/v1/{service}/user/{id}/profile:',
        '  /api/v1/{service}/user/{id}/posts:',
        '  /api/v1/{service}/user/{id}/dms:',
        '  /api/v1/{service}/user/{id}/similar:',
        '  /api/v1/{service}/user/{id}/tags:',
        '  /api/v1/{service}/user/{id}/post/{postId}:',
        '  /api/v1/{service}/user/{id}/dm/{dmId}:',
        '  /api/v1/{service}/user/{id}/post/{postId}/revisions:',
        '  /api/v1/{service}/user/{id}/post/{postId}/revisions/{rev}:',
        '  /api/v1/{service}/user/{id}/post/{postId}/dms:',
        '  /api/v1/{service}/user/{id}/dm/{dmId}/posts:',
      ].join('\n'), { status: 200, headers: { 'content-type': 'text/yaml' } });
    }

    // cum.st reality: the combined /api/v1/bookmarks endpoint is gone; account
    // bookmarks come from scope=bookmarks on the three feed endpoints, gated by
    // the __Secure-prefixed better-auth session cookie.
    if (p === '/api/v1/bookmarks') {
      return Response.json({ error: 'Use scope=bookmarks on /api/v1/{creators,posts,dms}' }, { status: 400 });
    }
    const scope = u.searchParams.get('scope');
    if (scope === 'bookmarks') {
      const cookie = opts.headers?.Cookie || opts.headers?.cookie || '';
      if (!cookie.includes(`${SESSION_COOKIE}=secret-token`)) {
        return Response.json({ error: 'Unauthorized' }, { status: 401 });
      }
      if (p === '/api/v1/creators') return Response.json({ total: 1, creators: [creator] });
      if (p === '/api/v1/posts') return Response.json({ total: 1, posts: [postRow] });
      if (p === '/api/v1/dms') return Response.json({ total: 1, dms: [dmRow] });
    }
    if (p === '/api/v1/creators') return Response.json({ total: 1, creators: [creator] });
    if (p === '/api/v1/posts') return Response.json({ total: 1, posts: [postRow] });
    if (p === '/api/v1/posts/popular') return Response.json({ total: 1, uncapped: 1, period: 'day', date: '2026-12-28', start: 1700000000, end: 1700086400, bounds: { min: '2026-01-01', max: '2026-12-28' }, posts: [{ ...postRow, score: 5 }] });
    if (p === '/api/v1/dms') return Response.json({ total: 1, dms: [dmRow] });
    if (p === '/api/v1/dms/popular') return Response.json({ total: 1, uncapped: 1, period: 'day', date: '2026-12-28', start: 1700000000, end: 1700086400, bounds: { min: '2026-01-01', max: '2026-12-28' }, dms: [{ ...dmRow, score: 3 }] });
    if (p === '/api/v1/tags') return Response.json({ total: 1, tags: [{ slug: 'cosplay', label: 'cosplay', posts: 10 }] });
    if (p === '/api/v1/media/lookup') return Response.json([{ kind: 'post', service: 'onlyfans', creatorId: '30340311', ownerId: '1001' }]);
    if (p === `/api/v1/media/${SAMPLE_UUID}/heatmap`) return Response.json({ v: Array(100).fill(0.5) });

    if (p === '/api/v1/onlyfans/user/30340311/profile') return Response.json({ ...creator, hasTags: true, communityTags: [{ slug: 'cosplay', label: 'cosplay', score: 10 }] });
    if (p === '/api/v1/onlyfans/user/30340311/tags') return Response.json({ tags: [{ slug: 'cosplay', label: 'cosplay', count: 1 }] });
    if (p === '/api/v1/onlyfans/user/30340311/posts') return Response.json({ total: 1, posts: [postRow] });
    if (p === '/api/v1/onlyfans/user/30340311/dms') return Response.json({ total: 1, dms: [dmRow] });
    if (p === '/api/v1/onlyfans/user/30340311/similar') return Response.json({ creators: [creator], hasMore: false });

    if (p === '/api/v1/onlyfans/user/30340311/post/1001') {
      return Response.json({
        id: '1001', service: 'onlyfans', caption: 'Hello world', captionHtml: '<p>Hello <b>world</b><script>alert(1)</script></p>',
        title: 'First Post', added: 1700000500, published: 1700000400,
        attachments: [att], links: [], tags: [{ slug: 'cosplay', label: 'cosplay' }],
        comments: [{ id: 'c1', parentId: null, author: 'Fan', body: 'Nice!', posted: 1700000600 }],
        prev: null, next: null, creator: { name: 'testcreator', displayName: 'Test Creator' },
        linked: [], revisions: [{ revision: 1, capturedAt: 1700000450, attachmentCount: 1, isOpened: true }],
      });
    }
    if (p === '/api/v1/onlyfans/user/30340311/post/1001/revisions/1') {
      return Response.json({ revision: 1, capturedAt: 1700000450, caption: 'Old caption', captionHtml: '<p>Old caption</p>', isOpened: true, attachments: [att] });
    }
    if (p === '/api/v1/onlyfans/user/30340311/dm/2001') {
      return Response.json({
        id: '2001', service: 'onlyfans', caption: 'Hello DM', captionHtml: '<p>Hello DM</p>',
        added: 1700000500, published: 1700000500, attachments: [att],
        prev: null, next: null, creator: { name: 'testcreator', displayName: 'Test Creator' }, linked: [],
      });
    }

    if (p === `/media/${SAMPLE_SHA}/original.jpg`) {
      const range = opts.headers?.Range || opts.headers?.range;
      if (range === 'bytes=0-4') {
        return new Response(SAMPLE_BYTES.subarray(0, 5), {
          status: 206,
          headers: { 'content-type': 'image/jpeg', 'content-length': '5', 'content-range': `bytes 0-4/${SAMPLE_BYTES.length}` },
        });
      }
      return new Response(SAMPLE_BYTES, {
        status: 200,
        headers: { 'content-type': 'image/jpeg', 'content-length': String(SAMPLE_BYTES.length), 'accept-ranges': 'bytes' },
      });
    }
    if (p === `/thumbnail/${SAMPLE_SHA}/preview.webp` || p.startsWith('/creator/')) {
      return new Response(SAMPLE_THUMB, { status: 200, headers: { 'content-type': 'image/webp', 'content-length': String(SAMPLE_THUMB.length) } });
    }

    return Response.json({ error: 'not found' }, { status: 404 });
  };
}
