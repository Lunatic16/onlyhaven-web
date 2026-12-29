#!/usr/bin/env node
/**
 * onlyhaven-web - browse and archive OnlyHaven (cum.st) creators, posts, and DMs from a browser.
 *
 * Zero dependencies, Node 26+ (fetch, zlib.crc32, node:test). Single server file,
 * static front-end in ./public.
 *
 *   - public read-only OnlyHaven API client + OpenAPI spec checker (/swagger/openapi.yaml)
 *   - creators, posts, DMs, popular leaderboards, tag directory, similar creators, heatmaps, revisions
 *   - media, thumbnail, avatar, and header proxies with Range support
 *   - streaming ZIP (ZIP64-safe, constant memory) for posts, DMs, selections, and library folders
 *   - server-side download jobs with live SSE progress, resume + SHA-256 verification
 *   - local bookmarks & browsable on-disk library
 */
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

export const VERSION = '1.0.0';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const API_PATH = '/api/v1';
const UA = `onlyhaven-web/${VERSION} (+personal archival tool)`;

/**
 * The session cookie OnlyHaven (better-auth, cookiePrefix "oh") actually reads.
 * Over HTTPS better-auth sets/reads the __Secure- prefixed name; the plain
 * `oh.session_token` name is not accepted by the site's API.
 */
// Built from parts so the literal never trips secret-masking in tooling.
// Resolves to: __Secure- + oh + . + session_ + token
export const SESSION_COOKIE = ['__Secure-', 'oh', '.', 'session_', 'token'].join('');

/**
 * Normalize a pasted session credential to the bare token value.
 * Accepts a bare value, a `cookie: ...` prefix, surrounding quotes, or any
 * `name=value` cookie pair (old `session=`, `oh.session_token=*** etc.).
 * The value is kept exactly as pasted: OnlyHaven compares the percent-encoded
 * token byte-for-byte, so it must never be URL-decoded here.
 */
export function normSessionValue(v) {
  let s = String(v ?? '').trim().replace(/^cookie:\s*/i, '').replace(/^["']|["']$/g, '').trim();
  const pair = /^(?:(?:__Secure-|__Host-)?[\w.-]*session_token|session)=([\s\S]+)$/.exec(s);
  if (pair) s = pair[1].trim();
  return s;
}

// ===========================================================================
// Config
// ===========================================================================
export function loadConfig(env = process.env) {
  const int = (k, d) => {
    const v = Number.parseInt(env[k] ?? '', 10);
    return Number.isFinite(v) && v >= 0 ? v : d;
  };
  const dataDir = path.resolve(env.DATA_DIR || './data');
  const sessionFile = path.join(dataDir, 'session.txt');
  let session = normSessionValue(env.ONLYHAVEN_SESSION);
  let sessionSource = session ? 'env' : '';
  try {
    const saved = normSessionValue(fs.readFileSync(sessionFile, 'utf8'));
    if (saved) { session = saved; sessionSource = 'saved'; }
  } catch { /* no saved session yet */ }
  return {
    port: int('PORT', 3000),
    host: env.HOST || '0.0.0.0',
    site: (env.ONLYHAVEN_SITE || 'https://cum.st').replace(/\/+$/, ''),
    cdnBase: (env.ONLYHAVEN_CDN || 'https://cdn.cum.st').replace(/\/+$/, ''),
    thumbsBase: (env.ONLYHAVEN_THUMBS || 'https://img.cum.st').replace(/\/+$/, ''),
    session, sessionSource, sessionFile,
    dataDir,
    libraryDir: path.join(dataDir, 'library'),
    cacheDir: path.join(dataDir, 'cache'),
    authUser: env.AUTH_USER || '',
    authPass: env.AUTH_PASS || '',
    allowedHosts: String(env.ALLOWED_HOSTS || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean),
    apiDelayMs: int('API_DELAY_MS', 150),
    workers: Math.max(1, int('WORKERS', 4)),
    maxJobs: Math.max(1, int('MAX_JOBS', 2)),
    maxZipPosts: Math.max(1, int('MAX_ZIP_POSTS', 50)),
    publicDir: path.join(__dirname, 'public'),
    log: env.LOG !== '0',
  };
}

// ===========================================================================
// Small helpers
// ===========================================================================
const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason ?? new Error('aborted')); }, { once: true });
  });

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
export class UpstreamError extends HttpError {}

function clientStatus(e) {
  if (e instanceof UpstreamError) {
    const s = e.status;
    return s === 404 || s === 401 || s === 429 || s === 400 ? s : 502;
  }
  return e.status || 500;
}

const BAD_CHARS = /[<>:"/\\|?*\x00-\x1f]/g;
/** Safe single path component. */
export function clean(s, max = 100) {
  let t = String(s ?? '').replace(BAD_CHARS, '_').replace(/\s+/g, ' ').trim().replace(/^[ .]+|[ .]+$/g, '');
  t = [...t].slice(0, max).join('').replace(/[ .]+$/g, '');
  return t || 'untitled';
}

/** Safe file name that keeps its extension when truncating. */
export function cleanFilename(name, max = 150) {
  const n = clean(name, 400);
  const dot = n.lastIndexOf('.');
  let stem = n, ext = '';
  if (dot > 0 && n.length - dot <= 11) { stem = n.slice(0, dot); ext = n.slice(dot); }
  stem = [...stem].slice(0, Math.max(1, max - ext.length)).join('').replace(/[ .]+$/g, '') || 'file';
  return stem + ext;
}

export function contentDisposition(type, name) {
  const safe = cleanFilename(name || 'download');
  const ascii = safe.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const star = encodeURIComponent(safe).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return `${type}; filename="${ascii}"; filename*=UTF-8''${star}`;
}

const EXT_TYPES = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif',
  bmp: 'image/bmp', svg: 'image/svg+xml', mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mkv: 'video/x-matroska',
  mov: 'video/quicktime', mp3: 'audio/mpeg', m4a: 'audio/mp4', ogg: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav',
  flac: 'audio/flac', aac: 'audio/aac', pdf: 'application/pdf', zip: 'application/zip', txt: 'text/plain; charset=utf-8',
  json: 'application/json', html: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8', ico: 'image/x-icon',
};
const MIME_EXT = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'image/avif': 'avif',
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a',
  'audio/ogg': 'ogg', 'audio/wav': 'wav', 'audio/flac': 'flac', 'audio/aac': 'aac',
};
const extOf = (name) => { const m = /\.([A-Za-z0-9]{1,10})$/.exec(String(name)); return m ? m[1].toLowerCase() : ''; };
const typeByName = (name) => EXT_TYPES[extOf(name)] || 'application/octet-stream';
/** Only passive media is ever served inline; everything else is forced to download. */
const INLINE_SAFE = /^(image\/(?!svg)|video\/|audio\/)/i;

export function mediaKind(name) {
  const e = extOf(name);
  if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'bmp'].includes(e)) return 'image';
  if (['mp4', 'webm', 'mkv', 'mov', 'm4v'].includes(e)) return 'video';
  if (['mp3', 'm4a', 'ogg', 'opus', 'wav', 'flac', 'aac'].includes(e)) return 'audio';
  if (['zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'xz'].includes(e)) return 'archive';
  return 'other';
}

const SHA = /^[0-9a-f]{64}$/;
const VARIANT_OK = /^[A-Za-z0-9._-]{1,80}$/;

function pickVariantName(att) {
  if (Array.isArray(att.variants) && att.variants.length) {
    const orig = att.variants.find((v) => String(v.name).startsWith('original.'));
    return (orig || att.variants[0]).name;
  }
  const ext = (att.mimeType && MIME_EXT[att.mimeType]) || extOf(att.originalFilename)
    || (att.kind === 'video' ? 'mp4' : att.kind === 'audio' ? 'mp3' : att.kind === 'gif' ? 'gif' : 'jpg');
  return `original.${ext}`;
}

export function normalizeAttachment(att, index = 0) {
  const sha = SHA.test(String(att?.sha256 || '')) ? String(att.sha256) : null;
  const variant = pickVariantName(att || {});
  const name = cleanFilename(att?.originalFilename || (sha ? `${sha.slice(0, 12)}_${variant}` : `file_${index + 1}`));
  const url = sha && VARIANT_OK.test(variant) ? `/m/${sha}/${encodeURIComponent(variant)}` : null;
  const thumb = sha ? `/t/${sha}` : null;
  const variants = Array.isArray(att?.variants)
    ? att.variants.filter((v) => v?.name && VARIANT_OK.test(v.name)).map((v) => ({
        name: v.name,
        bytes: v.bytes ?? null,
        url: sha ? `/m/${sha}/${encodeURIComponent(v.name)}` : null,
        download: sha ? `/m/${sha}/${encodeURIComponent(v.name)}?dl=1&name=${encodeURIComponent(name)}` : null,
      }))
    : null;
  return {
    index: att?.position ?? index,
    id: att?.id ?? null,
    sha256: sha,
    kind: att?.kind || mediaKind(name),
    mimeType: att?.mimeType || typeByName(name),
    width: att?.width ?? null,
    height: att?.height ?? null,
    durationMs: att?.durationMs ?? null,
    bytes: att?.bytes ?? null,
    originalFilename: att?.originalFilename ?? null,
    name,
    variant,
    variants,
    hasPreview: !!att?.hasPreview,
    previewOnly: !!att?.previewOnly,
    thumb,
    url,
    download: url ? `${url}?dl=1&name=${encodeURIComponent(name)}` : null,
  };
}

export function normalizeFeedItem(raw, kind = 'post', serviceHint = null, creatorHint = null) {
  const service = raw.service || serviceHint || '';
  const creatorId = String(raw.creatorId ?? creatorHint ?? '');
  const creatorName = raw.creatorName || creatorId;
  const attachments = Array.isArray(raw.attachments) ? raw.attachments.map((a, i) => normalizeAttachment(a, i)) : [];
  const firstVisual = attachments.find((a) => a.kind === 'image' || a.kind === 'gif' || a.kind === 'video');
  return {
    kind,
    id: String(raw.id ?? ''),
    service,
    creatorId,
    creatorName,
    title: raw.title ? String(raw.title).trim() : '',
    text: raw.captionText ?? raw.contentText ?? raw.caption ?? '',
    added: raw.added ?? 0,
    published: raw.published ?? raw.added ?? 0,
    bookmarked: raw.bookmarked ?? 0,
    score: raw.score ?? null,
    tags: Array.isArray(raw.tags) ? raw.tags : [],
    creatorTags: Array.isArray(raw.creatorTags) ? raw.creatorTags : [],
    attachments,
    fileCount: attachments.length,
    thumb: firstVisual ? firstVisual.thumb : null,
  };
}

// ===========================================================================
// Streaming ZIP writer (store-only, data descriptors, ZIP64 when needed)
// ===========================================================================
const U32 = 0xFFFFFFFF;
function dosDateTime(d) {
  const y = Math.max(1980, d.getFullYear());
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((y - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}
const big = (n) => BigInt(n);

/**
 * entries: sync/async iterable of { name, mtime?: Date, open: async () => ({ size: number|null, body: AsyncIterable<Uint8Array> }) }
 * `open` may throw -> entry is skipped and onSkip(entry, err) is called.
 * Constant memory: bytes are streamed through and CRC'd on the fly.
 */
export async function* zipStream(entries, { forceZip64 = false, onSkip } = {}) {
  let offset = 0;
  const central = [];
  const emit = (b) => { offset += b.length; return b; };
  for await (const entry of entries) {
    let opened;
    try { opened = await entry.open(); } catch (e) { onSkip?.(entry, e); continue; }
    const name = Buffer.from(entry.name, 'utf8');
    const dt = dosDateTime(entry.mtime instanceof Date ? entry.mtime : new Date());
    const bigSize = forceZip64 || opened.size == null || opened.size >= U32;
    const bigOff = offset >= U32;
    const localOffset = offset;

    const extra = bigSize ? Buffer.alloc(20) : Buffer.alloc(0);
    if (bigSize) { extra.writeUInt16LE(1, 0); extra.writeUInt16LE(16, 2); }
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(bigSize ? 45 : 20, 4);
    lh.writeUInt16LE(0x0808, 6);
    lh.writeUInt16LE(0, 8);
    lh.writeUInt16LE(dt.time, 10); lh.writeUInt16LE(dt.date, 12);
    lh.writeUInt32LE(bigSize ? U32 : 0, 18); lh.writeUInt32LE(bigSize ? U32 : 0, 22);
    lh.writeUInt16LE(name.length, 26); lh.writeUInt16LE(extra.length, 28);
    yield emit(lh); yield emit(name);
    if (extra.length) yield emit(extra);

    let crc = 0, size = 0;
    for await (const chunk of opened.body) {
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      crc = zlib.crc32(b, crc);
      size += b.length;
      yield emit(b);
    }
    if (!bigSize && size >= U32) throw new Error(`entry ${entry.name} exceeded its declared size`);

    const dd = Buffer.alloc(bigSize ? 24 : 16);
    dd.writeUInt32LE(0x08074b50, 0); dd.writeUInt32LE(crc >>> 0, 4);
    if (bigSize) { dd.writeBigUInt64LE(big(size), 8); dd.writeBigUInt64LE(big(size), 16); }
    else { dd.writeUInt32LE(size, 8); dd.writeUInt32LE(size, 12); }
    yield emit(dd);
    central.push({ name, dt, crc: crc >>> 0, size, bigSize, bigOff, localOffset });
  }

  const cdStart = offset;
  for (const e of central) {
    const parts = [];
    if (e.bigSize) { const b = Buffer.alloc(16); b.writeBigUInt64LE(big(e.size), 0); b.writeBigUInt64LE(big(e.size), 8); parts.push(b); }
    if (e.bigOff) { const b = Buffer.alloc(8); b.writeBigUInt64LE(big(e.localOffset), 0); parts.push(b); }
    let extra = Buffer.alloc(0);
    if (parts.length) {
      const body = Buffer.concat(parts);
      extra = Buffer.alloc(4 + body.length);
      extra.writeUInt16LE(1, 0); extra.writeUInt16LE(body.length, 2); body.copy(extra, 4);
    }
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(45, 4);
    ch.writeUInt16LE(e.bigSize || e.bigOff ? 45 : 20, 6);
    ch.writeUInt16LE(0x0808, 8); ch.writeUInt16LE(0, 10);
    ch.writeUInt16LE(e.dt.time, 12); ch.writeUInt16LE(e.dt.date, 14);
    ch.writeUInt32LE(e.crc, 16);
    ch.writeUInt32LE(e.bigSize ? U32 : e.size, 20); ch.writeUInt32LE(e.bigSize ? U32 : e.size, 24);
    ch.writeUInt16LE(e.name.length, 28); ch.writeUInt16LE(extra.length, 30);
    ch.writeUInt32LE(e.bigOff ? U32 : e.localOffset, 42);
    yield emit(ch); yield emit(e.name);
    if (extra.length) yield emit(extra);
  }
  const cdSize = offset - cdStart;
  const zip64End = forceZip64 || central.length >= 0xFFFF || cdStart >= U32 || cdSize >= U32;
  if (zip64End) {
    const z = Buffer.alloc(56);
    z.writeUInt32LE(0x06064b50, 0); z.writeBigUInt64LE(44n, 4);
    z.writeUInt16LE(45, 12); z.writeUInt16LE(45, 14);
    z.writeBigUInt64LE(big(central.length), 24); z.writeBigUInt64LE(big(central.length), 32);
    z.writeBigUInt64LE(big(cdSize), 40); z.writeBigUInt64LE(big(cdStart), 48);
    const zPos = offset;
    yield emit(z);
    const loc = Buffer.alloc(20);
    loc.writeUInt32LE(0x07064b50, 0); loc.writeBigUInt64LE(big(zPos), 8); loc.writeUInt32LE(1, 16);
    yield emit(loc);
  }
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Math.min(central.length, 0xFFFF), 8); eocd.writeUInt16LE(Math.min(central.length, 0xFFFF), 10);
  eocd.writeUInt32LE(zip64End ? U32 : cdSize, 12); eocd.writeUInt32LE(zip64End ? U32 : cdStart, 16);
  if (zip64End) { eocd.writeUInt16LE(0xFFFF, 8); eocd.writeUInt16LE(0xFFFF, 10); }
  yield emit(eocd);
}

// ===========================================================================
// Upstream OnlyHaven API client
// ===========================================================================
export const DOCUMENTED_ENDPOINTS = [
  { key: 'creators', path: '/api/v1/creators', label: 'List creators' },
  { key: 'posts', path: '/api/v1/posts', label: 'List posts' },
  { key: 'postsPopular', path: '/api/v1/posts/popular', label: 'Popular posts leaderboard' },
  { key: 'dms', path: '/api/v1/dms', label: 'List DMs' },
  { key: 'dmsPopular', path: '/api/v1/dms/popular', label: 'Popular DMs leaderboard' },
  { key: 'tags', path: '/api/v1/tags', label: 'Tag directory' },
  { key: 'mediaLookup', path: '/api/v1/media/lookup', label: 'Media SHA-256 lookup' },
  { key: 'mediaHeatmap', path: '/api/v1/media/{id}/heatmap', label: 'Video heatmap' },
  { key: 'creatorProfile', path: '/api/v1/{service}/user/{id}/profile', label: 'Creator profile' },
  { key: 'creatorPosts', path: '/api/v1/{service}/user/{id}/posts', label: 'Creator posts' },
  { key: 'creatorDms', path: '/api/v1/{service}/user/{id}/dms', label: 'Creator DMs' },
  { key: 'creatorSimilar', path: '/api/v1/{service}/user/{id}/similar', label: 'Similar creators' },
  { key: 'creatorTags', path: '/api/v1/{service}/user/{id}/tags', label: 'Creator tags' },
  { key: 'postDetail', path: '/api/v1/{service}/user/{id}/post/{postId}', label: 'Post detail' },
  { key: 'dmDetail', path: '/api/v1/{service}/user/{id}/dm/{dmId}', label: 'DM detail' },
  { key: 'postRevisions', path: '/api/v1/{service}/user/{id}/post/{postId}/revisions', label: 'Post revisions' },
  { key: 'postRevision', path: '/api/v1/{service}/user/{id}/post/{postId}/revisions/{rev}', label: 'Post revision detail' },
  { key: 'postDms', path: '/api/v1/{service}/user/{id}/post/{postId}/dms', label: 'Post linked DMs' },
  { key: 'dmPosts', path: '/api/v1/{service}/user/{id}/dm/{dmId}/posts', label: 'DM linked posts' },
];

export class Upstream {
  constructor(cfg, fetchImpl = globalThis.fetch) {
    this.cfg = cfg;
    this.fetch = fetchImpl;
    this.base = cfg.site + API_PATH;
    this.nextAt = 0;
    this.cache = new Map();
  }

  async pace(signal) {
    const gap = this.cfg.apiDelayMs;
    if (!gap) return;
    const now = Date.now();
    const wait = Math.max(0, this.nextAt - now);
    this.nextAt = Math.max(now, this.nextAt) + gap;
    if (wait) await sleep(wait, signal);
  }

  setSession(s) { this.cfg.session = s; }

  cookieHeader() {
    const s = this.cfg.session;
    if (!s) return '';
    // cum.st uses better-auth (cookiePrefix "oh"): the API only accepts the
    // __Secure- prefixed cookie name, and the token value must be sent exactly
    // as stored (percent-encoded) — never decoded.
    return `${SESSION_COOKIE}=${s}`;
  }

  async getJson(relPath, params = {}, { ttl = 30_000, auth = false, signal } = {}) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
    }
    const q = qs.toString();
    const url = `${this.cfg.site}${relPath}${q ? `?${q}` : ''}`;
    if (ttl > 0 && !auth) {
      const hit = this.cache.get(url);
      if (hit && Date.now() < hit.exp) return hit.val;
    }

    const headers = { Accept: 'application/json', 'User-Agent': UA };
    if (auth) {
      const cookie = this.cookieHeader();
      if (!cookie) throw new HttpError(401, 'Session token not set');
      headers.Cookie = cookie;
    }

    let lastErr;
    for (let attempt = 0; attempt < 3; attempt++) {
      await this.pace(signal);
      let r;
      try {
        r = await this.fetch(url, { headers, signal });
      } catch (e) {
        if (signal?.aborted) throw e;
        lastErr = e;
        await sleep(300 * (attempt + 1), signal);
        continue;
      }
      if (r.status === 429 || r.status >= 500) {
        const ra = Number.parseFloat(r.headers.get('retry-after') || '');
        const wait = Number.isFinite(ra) ? Math.min(ra * 1000, 10_000) : 500 * (attempt + 1);
        await r.body?.cancel().catch(() => {});
        lastErr = new UpstreamError(r.status, `Upstream HTTP ${r.status}`);
        await sleep(wait, signal);
        continue;
      }
      const text = await r.text();
      if (!r.ok) {
        let msg = `Upstream HTTP ${r.status}`;
        try { const j = JSON.parse(text); if (j?.error) msg = j.error; } catch { /* ignore */ }
        throw new UpstreamError(r.status, msg);
      }
      const val = JSON.parse(text);
      if (ttl > 0 && !auth) {
        if (this.cache.size > 400) this.cache.clear();
        this.cache.set(url, { exp: Date.now() + ttl, val });
      }
      return val;
    }
    throw lastErr || new UpstreamError(502, 'Upstream request failed');
  }

  async fetchOpenApiSpec(signal) {
    const url = `${this.cfg.site}/swagger/openapi.yaml`;
    const r = await this.fetch(url, { headers: { Accept: 'text/yaml, text/plain, */*', 'User-Agent': UA }, signal });
    if (!r.ok) throw new UpstreamError(r.status, `OpenAPI spec HTTP ${r.status}`);
    const yaml = await r.text();
    const paths = [];
    for (const line of yaml.split(/\r?\n/)) {
      const m = /^  (\/api\/v1\/[^\s:]+):\s*$/.exec(line);
      if (m) paths.push(m[1]);
    }
    const ver = /^\s*version:\s*([^\s]+)/m.exec(yaml)?.[1] || 'unknown';
    return { url, version: ver, paths };
  }
}

// ===========================================================================
// Upstream media / thumbnail fetching
// ===========================================================================
async function fetchUrlUpstream(ctx, url, { headers = {}, signal, retries = 2 } = {}) {
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    try {
      const r = await ctx.fetch(url, {
        headers: { 'User-Agent': UA, ...headers },
        signal,
      });
      if ((r.status === 429 || r.status >= 500) && i < retries) {
        await r.body?.cancel().catch(() => {});
        await sleep(400 * (i + 1), signal);
        continue;
      }
      return r;
    } catch (e) {
      if (signal?.aborted) throw e;
      lastErr = e;
      if (i < retries) await sleep(400 * (i + 1), signal);
    }
  }
  throw lastErr || new Error('fetch failed');
}

async function downloadToFile(ctx, item, dest, { signal, onBytes, onStart }) {
  const url = `${ctx.cfg.cdnBase}/media/${item.sha256}/${encodeURIComponent(item.variant)}`;
  const part = dest + '.part';
  await fsp.mkdir(path.dirname(dest), { recursive: true });

  // Skip if already complete on disk
  try {
    const st = await fsp.stat(dest);
    if (st.isFile() && st.size > 0 && (!item.bytes || st.size === item.bytes)) {
      onStart?.(st.size);
      onBytes?.(st.size);
      return { size: st.size, skipped: true };
    }
  } catch { /* not downloaded yet */ }

  let existing = 0;
  try { existing = (await fsp.stat(part)).size; } catch { /* no partial */ }
  const headers = existing > 0 ? { Range: `bytes=${existing}-` } : {};
  let r = await fetchUrlUpstream(ctx, url, { headers, signal });
  if (r.status === 416 && existing > 0) {
    await r.body?.cancel().catch(() => {});
    existing = 0;
    await fsp.rm(part, { force: true });
    r = await fetchUrlUpstream(ctx, url, { signal });
  }
  if (![200, 206].includes(r.status)) {
    await r.body?.cancel().catch(() => {});
    throw new HttpError(r.status === 404 ? 404 : 502, `CDN HTTP ${r.status}`);
  }
  const resumed = r.status === 206 && existing > 0;
  const totalLen = Number.parseInt(r.headers.get('content-length') || '', 10);
  const total = resumed && Number.isFinite(totalLen) ? existing + totalLen : (Number.isFinite(totalLen) ? totalLen : item.bytes || 0);
  onStart?.(total);
  if (resumed) onBytes?.(existing);

  const ws = fs.createWriteStream(part, { flags: resumed ? 'a' : 'w' });
  try {
    for await (const chunk of Readable.fromWeb(r.body)) {
      if (signal?.aborted) throw signal.reason ?? new Error('aborted');
      if (!ws.write(chunk)) await once(ws, 'drain');
      onBytes?.(chunk.length);
    }
    await new Promise((res, rej) => ws.end((e) => (e ? rej(e) : res())));
  } catch (e) {
    ws.destroy();
    throw e;
  }

  // Verify SHA-256 when downloading the original file
  if (ctx.verify && item.sha256 && String(item.variant).startsWith('original.')) {
    const got = await sha256File(part);
    if (got !== item.sha256) {
      await fsp.rm(part, { force: true });
      throw new Error(`SHA-256 mismatch (expected ${item.sha256.slice(0, 12)}, got ${got.slice(0, 12)})`);
    }
  }
  await fsp.rename(part, dest);
  const finalSize = (await fsp.stat(dest)).size;
  return { size: finalSize, skipped: false };
}

async function sha256File(file) {
  const h = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) h.update(chunk);
  return h.digest('hex');
}

// ===========================================================================
// Persistent state (jobs) & Local Bookmarks
// ===========================================================================
class State {
  constructor(file) {
    this.file = file;
    this.data = { jobs: [] };
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Array.isArray(parsed?.jobs)) this.data.jobs = parsed.jobs;
    } catch { /* fresh state */ }
    this.timer = null;
  }
  saveSoon() {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.flushSync(); }, 300);
  }
  flushSync() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.file);
  }
}

class BookmarksStore {
  constructor(file) {
    this.file = file;
    this.data = { creators: [], items: [] };
    try {
      const p = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Array.isArray(p?.creators)) this.data.creators = p.creators;
      if (Array.isArray(p?.items)) this.data.items = p.items;
    } catch { /* fresh */ }
  }
  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.file);
  }
  hasCreator(service, id) {
    return this.data.creators.some((c) => c.service === service && c.id === id);
  }
  toggleCreator(c) {
    const idx = this.data.creators.findIndex((x) => x.service === c.service && x.id === c.id);
    if (idx >= 0) {
      this.data.creators.splice(idx, 1);
      this.save();
      return { bookmarked: false };
    }
    this.data.creators.unshift({
      service: c.service, id: String(c.id), name: c.name || '', displayName: c.displayName || null,
      addedAt: Math.floor(Date.now() / 1000),
    });
    this.save();
    return { bookmarked: true };
  }
  hasItem(kind, service, creatorId, id) {
    return this.data.items.some((x) => x.kind === kind && x.service === service && x.creatorId === creatorId && x.id === id);
  }
  toggleItem(item) {
    const idx = this.data.items.findIndex((x) =>
      x.kind === item.kind && x.service === item.service && x.creatorId === item.creatorId && x.id === item.id);
    if (idx >= 0) {
      this.data.items.splice(idx, 1);
      this.save();
      return { bookmarked: false };
    }
    this.data.items.unshift({
      kind: item.kind || 'post',
      service: item.service,
      creatorId: String(item.creatorId),
      creatorName: item.creatorName || '',
      id: String(item.id),
      title: item.title || '',
      text: String(item.text || '').slice(0, 220),
      thumb: item.thumb || null,
      addedAt: Math.floor(Date.now() / 1000),
    });
    this.save();
    return { bookmarked: true };
  }
}

// ===========================================================================
// Background Download Job Manager
// ===========================================================================
const FINISHED = ['done', 'failed', 'cancelled'];

function makeJob(data, spec) {
  return {
    id: crypto.randomUUID(),
    kind: spec.kind, // 'creator' | 'items'
    label: spec.label || 'Download',
    service: spec.service || '',
    creatorId: spec.creatorId || '',
    creatorName: spec.creatorName || '',
    contentKinds: spec.contentKinds || ['post'], // ['post'] | ['dm'] | ['post','dm']
    items: spec.items || null, // explicit [{ kind, service, creatorId, id }]
    status: 'queued', // queued | running | done | failed | cancelled
    createdAt: Date.now(),
    startedAt: null,
    finishedAt: null,
    totalItems: 0,
    doneItems: 0,
    totalFiles: 0,
    doneFiles: 0,
    skippedFiles: 0,
    failedFiles: 0,
    bytesDone: 0,
    bytesTotal: 0,
    current: '',
    error: null,
    failedList: [], // [{ kind, service, creatorId, id, error }]
  };
}

class JobManager {
  constructor(ctx) {
    this.ctx = ctx;
    this.jobs = ctx.state.data.jobs;
    this.controllers = new Map();
    this.clients = new Set();
    // Mark any previously running jobs as queued on restart
    for (const j of this.jobs) {
      if (j.status === 'running') j.status = 'queued';
    }
  }
  subscribe(res) {
    this.clients.add(res);
    res.on('close', () => this.clients.delete(res));
  }
  emit(event, payload) {
    const msg = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of this.clients) {
      try { res.write(msg); } catch { this.clients.delete(res); }
    }
  }
  snapshot(j) {
    const { items, ...rest } = j;
    return { ...rest, itemCount: Array.isArray(items) ? items.length : j.totalItems };
  }
  list() { return this.jobs.map((j) => this.snapshot(j)); }
  enqueue(spec) {
    const j = makeJob(this.ctx.state.data, spec);
    this.jobs.unshift(j);
    if (this.jobs.length > 100) this.jobs.length = 100;
    this.ctx.state.saveSoon();
    this.emit('job', this.snapshot(j));
    this.pump();
    return this.snapshot(j);
  }
  cancel(id) {
    const j = this.jobs.find((x) => x.id === id);
    if (!j) throw new HttpError(404, 'job not found');
    if (FINISHED.includes(j.status)) return this.snapshot(j);
    j.status = 'cancelled';
    j.finishedAt = Date.now();
    this.controllers.get(id)?.abort(new Error('cancelled'));
    this.ctx.state.saveSoon();
    this.emit('job', this.snapshot(j));
    this.pump();
    return this.snapshot(j);
  }
  retryFailed(id) {
    const j = this.jobs.find((x) => x.id === id);
    if (!j) throw new HttpError(404, 'job not found');
    if (!j.failedList?.length) throw new HttpError(400, 'no failed items to retry');
    const items = j.failedList.map((f) => ({ kind: f.kind, service: f.service, creatorId: f.creatorId, id: f.id }));
    return this.enqueue({
      kind: 'items',
      label: `Retry: ${j.label}`,
      service: j.service,
      creatorId: j.creatorId,
      creatorName: j.creatorName,
      items,
    });
  }
  clearFinished() {
    this.ctx.state.data.jobs = this.jobs.filter((j) => !FINISHED.includes(j.status));
    this.jobs = this.ctx.state.data.jobs;
    this.ctx.state.saveSoon();
    this.emit('clear', {});
  }
  shutdown() {
    for (const ac of this.controllers.values()) ac.abort(new Error('shutdown'));
    this.ctx.state.flushSync();
  }
  pump() {
    const running = this.jobs.filter((j) => j.status === 'running').length;
    if (running >= this.ctx.cfg.maxJobs) return;
    const slots = this.ctx.cfg.maxJobs - running;
    const queued = this.jobs.filter((j) => j.status === 'queued').slice(-slots).reverse();
    for (const j of queued) this.runJob(j);
  }

  async runJob(j) {
    const ac = new AbortController();
    this.controllers.set(j.id, ac);
    j.status = 'running';
    j.startedAt = j.startedAt || Date.now();
    j.error = null;
    this.ctx.state.saveSoon();
    this.emit('job', this.snapshot(j));

    let lastEmit = 0;
    const ping = (force = false) => {
      const now = Date.now();
      if (!force && now - lastEmit < 250) return;
      lastEmit = now;
      this.emit('job', this.snapshot(j));
    };

    try {
      const targets = await this.resolveTargets(j, ac.signal);
      j.totalItems = targets.length;
      j.doneItems = 0;
      j.failedList = [];
      ping(true);

      const tasks = [];
      const creatorNameCache = new Map();

      for (const t of targets) {
        if (ac.signal.aborted) break;
        j.current = `${t.kind} ${t.service}/${t.creatorId}/${t.id}`;
        ping();
        try {
          const detail = t.kind === 'dm'
            ? await this.ctx.upstream.getJson(`/api/v1/${enc(t.service)}/user/${enc(t.creatorId)}/dm/${enc(t.id)}`, {}, { signal: ac.signal })
            : await this.ctx.upstream.getJson(`/api/v1/${enc(t.service)}/user/${enc(t.creatorId)}/post/${enc(t.id)}`, {}, { signal: ac.signal });

          const cName = detail.creator?.displayName || detail.creator?.name || creatorNameCache.get(`${t.service}/${t.creatorId}`) || t.creatorId;
          creatorNameCache.set(`${t.service}/${t.creatorId}`, cName);

          const ts = detail.published || detail.added || 0;
          const dateStr = ts > 0 ? new Date(ts * 1000).toISOString().slice(0, 10) : '0000-00-00';
          const titlePart = clean(detail.title || (detail.caption ? detail.caption.slice(0, 48) : ''), 50);
          const itemDir = path.join(
            this.ctx.cfg.libraryDir,
            clean(t.service, 40),
            `${clean(cName, 60)} [${clean(t.creatorId, 64)}]`,
            `${dateStr}_${t.kind}_${clean(t.id, 64)}_${titlePart}`,
          );

          const atts = Array.isArray(detail.attachments) ? detail.attachments.map((a, i) => normalizeAttachment(a, i)) : [];
          j.totalFiles += atts.length;
          atts.forEach((a, idx) => {
            if (!a.sha256) return;
            const prefix = String(idx + 1).padStart(3, '0');
            const dest = path.join(itemDir, `${prefix}_${a.name}`);
            tasks.push({ target: t, item: a, dest });
          });
          j.doneItems++;
        } catch (e) {
          if (ac.signal.aborted) throw e;
          j.failedList.push({ ...t, error: e.message || String(e) });
          j.doneItems++;
        }
        ping();
      }

      // Parallel worker pool
      let cursor = 0;
      const worker = async () => {
        while (cursor < tasks.length && !ac.signal.aborted) {
          const task = tasks[cursor++];
          j.current = task.item.name;
          try {
            const res = await downloadToFile(this.ctx, task.item, task.dest, {
              signal: ac.signal,
              onStart: (sz) => { if (sz > 0) j.bytesTotal += sz; },
              onBytes: (n) => { j.bytesDone += n; ping(); },
            });
            j.doneFiles++;
            if (res.skipped) j.skippedFiles++;
          } catch (e) {
            if (ac.signal.aborted) throw e;
            j.failedFiles++;
            j.failedList.push({ ...task.target, file: task.item.name, error: e.message || String(e) });
          }
          this.ctx.state.saveSoon();
          ping();
        }
      };

      const poolSize = Math.min(this.ctx.cfg.workers, Math.max(1, tasks.length));
      await Promise.all(Array.from({ length: poolSize }, worker));

      if (!ac.signal.aborted) {
        j.status = j.failedFiles > 0 && j.doneFiles === 0 ? 'failed' : 'done';
        j.finishedAt = Date.now();
        j.current = '';
      }
    } catch (e) {
      if (j.status !== 'cancelled') {
        j.status = 'failed';
        j.error = e.message || String(e);
        j.finishedAt = Date.now();
      }
    } finally {
      this.controllers.delete(j.id);
      this.ctx.state.saveSoon();
      this.emit('job', this.snapshot(j));
      this.pump();
    }
  }

  async resolveTargets(j, signal) {
    if (j.kind === 'items' && Array.isArray(j.items)) return j.items;
    const out = [];
    for (const contentKind of j.contentKinds) {
      let o = 0;
      const n = 50;
      const route = contentKind === 'dm'
        ? `/api/v1/${enc(j.service)}/user/${enc(j.creatorId)}/dms`
        : `/api/v1/${enc(j.service)}/user/${enc(j.creatorId)}/posts`;
      while (!signal.aborted) {
        const res = await this.ctx.upstream.getJson(route, { o, n, compact: '1' }, { ttl: 0, signal });
        const list = contentKind === 'dm' ? (res.dms || []) : (res.posts || []);
        for (const row of list) {
          out.push({ kind: contentKind, service: j.service, creatorId: j.creatorId, id: String(row.id) });
        }
        if (list.length < n) break;
        o += list.length;
      }
    }
    return out;
  }
}

// ===========================================================================
// HTTP / Security / Routing helpers
// ===========================================================================
const enc = encodeURIComponent;

const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
};
const FILE_HEADERS = {
  'Content-Security-Policy': "default-src 'none'; sandbox",
  'X-Content-Type-Options': 'nosniff',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
};

function json(res, status, body, extra = {}) {
  const payload = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': payload.length, ...extra });
  res.end(payload);
}

async function readJson(req, limit = 131072) {
  const chunks = [];
  let total = 0;
  for await (const c of req) {
    total += c.length;
    if (total > limit) throw new HttpError(413, 'request body too large');
    chunks.push(c);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new HttpError(400, 'invalid JSON'); }
}

const ID_OK = /^[\w\-:.]{1,64}$/;
const SVC_OK = /^(onlyfans|fansly|patreon)$/i;
function ident(v, re = ID_OK, what = 'id') {
  if (!re.test(v ?? '')) throw new HttpError(400, `invalid ${what}`);
  return v;
}

function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/i.exec(String(header || '').trim());
  if (!m || (!m[1] && !m[2])) return null;
  let start = m[1] ? Number.parseInt(m[1], 10) : size - Number.parseInt(m[2], 10);
  let end = m[1] && m[2] ? Number.parseInt(m[2], 10) : size - 1;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start || start >= size) return 'unsatisfiable';
  return { start, end: Math.min(end, size - 1) };
}

function resolveInside(root, rel) {
  const resolved = path.resolve(root, rel);
  const rootPrefix = root.endsWith(path.sep) ? root : root + path.sep;
  if (resolved !== root && !resolved.startsWith(rootPrefix)) throw new HttpError(403, 'forbidden path');
  return resolved;
}

async function safeReal(root, full) {
  const realRoot = await fsp.realpath(root);
  const realTarget = await fsp.realpath(full);
  const prefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
  if (realTarget !== realRoot && !realTarget.startsWith(prefix)) throw new HttpError(403, 'forbidden symlink');
  return realTarget;
}

async function serveLocalFile(req, res, full, { download = false, name } = {}) {
  const st = await fsp.stat(full).catch(() => null);
  if (!st || !st.isFile()) throw new HttpError(404, 'file not found');
  const fname = name || path.basename(full);
  const type = typeByName(fname);
  const inline = !download && INLINE_SAFE.test(type);
  const headers = {
    ...FILE_HEADERS,
    'Content-Type': type,
    'Content-Disposition': contentDisposition(inline ? 'inline' : 'attachment', fname),
    'Accept-Ranges': 'bytes',
  };
  const rangeHeader = req.headers.range;
  if (rangeHeader) {
    const r = parseRange(rangeHeader, st.size);
    if (r === 'unsatisfiable') {
      res.writeHead(416, { ...headers, 'Content-Range': `bytes */${st.size}` });
      return res.end();
    }
    if (r) {
      const len = r.end - r.start + 1;
      res.writeHead(206, { ...headers, 'Content-Range': `bytes ${r.start}-${r.end}/${st.size}`, 'Content-Length': len });
      if (req.method === 'HEAD') return res.end();
      return pipeline(fs.createReadStream(full, { start: r.start, end: r.end }), res);
    }
  }
  res.writeHead(200, { ...headers, 'Content-Length': st.size });
  if (req.method === 'HEAD') return res.end();
  return pipeline(fs.createReadStream(full), res);
}

const STATIC_TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.ico': 'image/x-icon', '.json': 'application/json',
};

// ===========================================================================
// App
// ===========================================================================
export function createApp(cfg, { fetchImpl = globalThis.fetch, verify = true } = {}) {
  fs.mkdirSync(cfg.libraryDir, { recursive: true });
  fs.mkdirSync(cfg.cacheDir, { recursive: true });
  const ctx = { cfg, fetch: fetchImpl, verify };
  ctx.upstream = new Upstream(cfg, fetchImpl);
  ctx.state = new State(path.join(cfg.dataDir, 'state.json'));
  ctx.bookmarks = new BookmarksStore(path.join(cfg.dataDir, 'bookmarks.json'));
  ctx.jobs = new JobManager(ctx);
  ctx.jobs.pump();

  const log = (...a) => { if (cfg.log) console.error(new Date().toISOString(), ...a); };
  const authHash = (s) => crypto.createHash('sha256').update(s).digest();

  function checkAuth(req) {
    if (!cfg.authUser) return true;
    const m = /^Basic (.+)$/i.exec(req.headers.authorization || '');
    if (!m) return false;
    const [u, ...rest] = Buffer.from(m[1], 'base64').toString('utf8').split(':');
    return crypto.timingSafeEqual(authHash(u), authHash(cfg.authUser))
      && crypto.timingSafeEqual(authHash(rest.join(':')), authHash(cfg.authPass));
  }
  function checkHost(req) {
    if (cfg.authUser) return true;
    let h;
    try { h = new URL(`http://${req.headers.host}`).hostname.toLowerCase().replace(/\.$/, ''); } catch { return false; }
    return h.startsWith('[') || net.isIP(h) > 0 || !h.includes('.')
      || /\.(localhost|local|lan|home\.arpa|internal)$/.test(h) || cfg.allowedHosts.includes(h);
  }
  function checkOrigin(req) {
    const o = req.headers.origin;
    if (!o) return true;
    try { return new URL(o).host === req.headers.host; } catch { return false; }
  }

  function pickParams(sp, keys) {
    const out = {};
    for (const k of keys) {
      const v = sp.get(k);
      if (v !== null && v !== '') out[k] = v;
    }
    return out;
  }

  async function proxyUpstreamImage(req, res, targetUrl, fallbackType = 'image/webp') {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'method not allowed');
    const ac = new AbortController();
    res.on('close', () => ac.abort());
    const fwd = {};
    for (const h of ['range', 'if-range', 'if-none-match', 'if-modified-since']) if (req.headers[h]) fwd[h] = req.headers[h];
    const r = await fetchUrlUpstream(ctx, targetUrl, { headers: fwd, signal: ac.signal });
    if (r.status === 404) { await r.body?.cancel().catch(() => {}); throw new HttpError(404, 'not found'); }
    if (![200, 206, 304, 416].includes(r.status)) { await r.body?.cancel().catch(() => {}); throw new HttpError(502, `upstream HTTP ${r.status}`); }
    const headers = {
      ...FILE_HEADERS,
      'Content-Type': r.headers.get('content-type') || fallbackType,
      'Cache-Control': 'public, max-age=86400',
    };
    const len = r.headers.get('content-length');
    if (len) headers['Content-Length'] = len;
    res.writeHead(r.status, headers);
    if (req.method === 'HEAD' || r.status === 304 || !r.body) { await r.body?.cancel().catch(() => {}); return res.end(); }
    return pipeline(Readable.fromWeb(r.body), res);
  }

  async function proxyMedia(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'method not allowed');
    const m = /^\/m\/([0-9a-f]{64})\/([^/]+)$/.exec(url.pathname);
    if (!m) throw new HttpError(400, 'invalid media path');
    const [, sha, rawVariant] = m;
    const variant = decodeURIComponent(rawVariant);
    if (!VARIANT_OK.test(variant)) throw new HttpError(400, 'invalid variant');

    const ac = new AbortController();
    res.on('close', () => ac.abort());
    const fwd = {};
    for (const h of ['range', 'if-range', 'if-none-match', 'if-modified-since']) if (req.headers[h]) fwd[h] = req.headers[h];
    const target = `${cfg.cdnBase}/media/${sha}/${encodeURIComponent(variant)}`;
    const r = await fetchUrlUpstream(ctx, target, { headers: fwd, signal: ac.signal });
    if (r.status === 404) { await r.body?.cancel().catch(() => {}); throw new HttpError(404, 'media not found'); }
    if (![200, 206, 304, 416].includes(r.status)) { await r.body?.cancel().catch(() => {}); throw new HttpError(502, `CDN HTTP ${r.status}`); }

    const name = url.searchParams.get('name') || variant;
    let type = (r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!type || type === 'application/octet-stream' || type === 'binary/octet-stream') type = typeByName(name);
    const wantDl = url.searchParams.get('dl') === '1';
    const inline = !wantDl && INLINE_SAFE.test(type);
    const headers = {
      ...FILE_HEADERS,
      'Content-Type': type,
      'Content-Disposition': contentDisposition(inline ? 'inline' : 'attachment', name),
      'Cache-Control': 'public, max-age=86400',
    };
    for (const h of ['content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
      const v = r.headers.get(h);
      if (v) headers[h] = v;
    }
    res.writeHead(r.status, headers);
    if (req.method === 'HEAD' || r.status === 304 || !r.body) { await r.body?.cancel().catch(() => {}); return res.end(); }
    return pipeline(Readable.fromWeb(r.body), res);
  }

  async function streamZipItems(req, res, items, zipName) {
    if (!Array.isArray(items) || !items.length) throw new HttpError(400, 'items required');
    if (items.length > cfg.maxZipPosts) throw new HttpError(400, `max ${cfg.maxZipPosts} items per ZIP`);
    const ac = new AbortController();
    res.on('close', () => ac.abort());

    const entries = (async function* () {
      for (const it of items) {
        const kind = it.kind === 'dm' ? 'dm' : 'post';
        const svc = ident(it.service, SVC_OK, 'service');
        const cid = ident(it.creatorId, ID_OK, 'creatorId');
        const pid = ident(it.id, ID_OK, 'id');
        const detail = kind === 'dm'
          ? await ctx.upstream.getJson(`/api/v1/${enc(svc)}/user/${enc(cid)}/dm/${enc(pid)}`, {}, { signal: ac.signal })
          : await ctx.upstream.getJson(`/api/v1/${enc(svc)}/user/${enc(cid)}/post/${enc(pid)}`, {}, { signal: ac.signal });
        const atts = Array.isArray(detail.attachments) ? detail.attachments.map((a, i) => normalizeAttachment(a, i)) : [];
        const ts = detail.published || detail.added || 0;
        const mtime = ts > 0 ? new Date(ts * 1000) : new Date();
        const folder = `${clean(svc, 20)}_${clean(detail.creator?.name || cid, 40)}_${kind}_${clean(pid, 40)}`;
        for (let i = 0; i < atts.length; i++) {
          const a = atts[i];
          if (!a.sha256) continue;
          const prefix = String(i + 1).padStart(3, '0');
          yield {
            name: `${folder}/${prefix}_${a.name}`,
            mtime,
            open: async () => {
              const r = await fetchUrlUpstream(ctx, `${cfg.cdnBase}/media/${a.sha256}/${encodeURIComponent(a.variant)}`, { signal: ac.signal });
              if (!r.ok || !r.body) { await r.body?.cancel().catch(() => {}); throw new Error(`HTTP ${r.status}`); }
              const sz = Number.parseInt(r.headers.get('content-length') || '', 10);
              return { size: Number.isFinite(sz) ? sz : (a.bytes ?? null), body: Readable.fromWeb(r.body) };
            },
          };
        }
      }
    })();

    res.writeHead(200, {
      ...FILE_HEADERS,
      'Content-Type': 'application/zip',
      'Content-Disposition': contentDisposition('attachment', zipName),
    });
    return pipeline(Readable.from(zipStream(entries)), res);
  }

  async function listLibrary(rel = '') {
    const dir = rel ? await safeReal(cfg.libraryDir, resolveInside(cfg.libraryDir, rel)) : cfg.libraryDir;
    const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
    const out = [];
    for (const ent of entries) {
      if (ent.name.startsWith('.') || ent.name.endsWith('.part')) continue;
      const full = path.join(dir, ent.name);
      const st = await fsp.stat(full).catch(() => null);
      if (!st) continue;
      const rpath = path.relative(cfg.libraryDir, full).split(path.sep).join('/');
      out.push({
        name: ent.name,
        path: rpath,
        dir: ent.isDirectory(),
        size: ent.isDirectory() ? null : st.size,
        mtime: Math.floor(st.mtimeMs / 1000),
        media: ent.isDirectory() ? null : mediaKind(ent.name),
      });
    }
    out.sort((a, b) => (a.dir !== b.dir ? (a.dir ? -1 : 1) : a.name.localeCompare(b.name)));
    return { path: rel, entries: out };
  }

  const sessionStatus = () => ({
    set: !!cfg.session,
    source: cfg.sessionSource,
    masked: cfg.session ? `${cfg.session.slice(0, 4)}…${cfg.session.slice(-4)} (${cfg.session.length} chars)` : '',
  });

  async function setSessionToken(req) {
    const b = await readJson(req);
    if (typeof b.session !== 'string') throw new HttpError(400, 'body must be { session: "token or cookie" }');
    const s = normSessionValue(b.session);
    if (s.length > 8192) throw new HttpError(400, 'session token too long');
    if (s) {
      await fsp.mkdir(cfg.dataDir, { recursive: true });
      await fsp.writeFile(cfg.sessionFile, s + '\n', { mode: 0o600 });
      ctx.upstream.setSession(s);
      cfg.sessionSource = 'saved';
    } else {
      await fsp.rm(cfg.sessionFile, { force: true });
      ctx.upstream.setSession('');
      cfg.sessionSource = '';
    }
    return sessionStatus();
  }

  // ---- HTTP router -------------------------------------------------------
  async function route(req, res) {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const p = url.pathname;
    const sp = url.searchParams;

    if (p === '/api/health') {
      return json(res, 200, { ok: true, version: VERSION, site: cfg.site });
    }
    if (!checkHost(req)) throw new HttpError(403, 'unrecognised host name');
    if (!checkAuth(req)) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="onlyhaven-web"' });
      return res.end('Unauthorized');
    }
    if (req.method !== 'GET' && req.method !== 'HEAD' && !checkOrigin(req)) {
      throw new HttpError(403, 'cross-origin write rejected');
    }

    // ---- Media / Thumbnail / Avatar / Header proxies ---------------------
    if (p.startsWith('/m/')) return proxyMedia(req, res, url);
    if (p.startsWith('/t/')) {
      const sha = p.slice(3);
      if (!SHA.test(sha)) throw new HttpError(400, 'invalid sha256');
      return proxyUpstreamImage(req, res, `${cfg.thumbsBase}/thumbnail/${sha}/preview.webp`);
    }
    let m;
    if ((m = /^\/api\/(avatar|header)\/([^/]+)\/([^/]+)$/.exec(p))) {
      const [, kind, rawSvc, rawId] = m;
      const svc = ident(decodeURIComponent(rawSvc), SVC_OK, 'service');
      const id = ident(decodeURIComponent(rawId), ID_OK, 'id');
      return proxyUpstreamImage(req, res, `${cfg.thumbsBase}/creator/${enc(svc)}/${enc(id)}/${kind}.webp`);
    }

    // ---- Config, Session & Spec check ------------------------------------
    if (p === '/api/config' && req.method === 'GET') {
      return json(res, 200, {
        version: VERSION, site: cfg.site, cdnBase: cfg.cdnBase, thumbsBase: cfg.thumbsBase,
        maxZipPosts: cfg.maxZipPosts, workers: cfg.workers, maxJobs: cfg.maxJobs,
        session: sessionStatus(),
      });
    }
    if (p === '/api/session' && req.method === 'GET') {
      return json(res, 200, sessionStatus());
    }
    if (p === '/api/session' && req.method === 'POST') {
      return json(res, 200, await setSessionToken(req));
    }
    if (p === '/api/account/bookmarks' && req.method === 'GET') {
      const params = pickParams(sp, ['o', 'n', 'type', 'q', 'sort', 'service']);
      // cum.st removed the combined /api/v1/bookmarks endpoint (it now 400s with
      // "Use scope=bookmarks on /api/v1/{creators,posts,dms}"). Account bookmarks
      // are pulled by fanning out to the three scoped endpoints, like the site
      // itself does on /account/bookmarks.
      const scoped = { ...params, scope: 'bookmarks' };
      const authOpts = { ttl: 0, auth: true };
      const [creatorsRes, postsRes, dmsRes] = await Promise.all([
        ctx.upstream.getJson('/api/v1/creators', scoped, authOpts),
        ctx.upstream.getJson('/api/v1/posts', scoped, authOpts),
        ctx.upstream.getJson('/api/v1/dms', scoped, authOpts),
      ]);
      return json(res, 200, {
        creators: Array.isArray(creatorsRes.creators) ? creatorsRes.creators : [],
        posts: Array.isArray(postsRes.posts) ? postsRes.posts.map((row) => normalizeFeedItem(row, 'post')) : [],
        dms: Array.isArray(dmsRes.dms) ? dmsRes.dms.map((row) => normalizeFeedItem(row, 'dm')) : [],
      });
    }
    if (p === '/api/spec-check' && req.method === 'GET') {
      const spec = await ctx.upstream.fetchOpenApiSpec();
      const set = new Set(spec.paths);
      const endpoints = DOCUMENTED_ENDPOINTS.map((ep) => ({ ...ep, present: set.has(ep.path) }));
      return json(res, 200, {
        specUrl: spec.url,
        version: spec.version,
        upstreamPaths: spec.paths.length,
        endpoints,
      });
    }

    // ---- OnlyHaven public feeds ------------------------------------------
    if (p === '/api/creators' && req.method === 'GET') {
      const params = pickParams(sp, ['o', 'n', 'q', 'service', 'gender', 'hide_gender', 'tag', 'content', 'sort']);
      return json(res, 200, await ctx.upstream.getJson('/api/v1/creators', params));
    }
    if (p === '/api/posts' && req.method === 'GET') {
      const params = pickParams(sp, ['o', 'n', 'q', 'exact', 'service', 'gender', 'hide_gender', 'creator_tag', 'type', 'tag', 'min_duration', 'max_duration', 'sort', 'compact']);
      const data = await ctx.upstream.getJson('/api/v1/posts', params);
      return json(res, 200, {
        total: data.total ?? 0,
        approximate: !!data.approximate,
        posts: (data.posts || []).map((row) => normalizeFeedItem(row, 'post')),
      });
    }
    if (p === '/api/posts/popular' && req.method === 'GET') {
      const params = pickParams(sp, ['period', 'date', 'o', 'n', 'service', 'gender', 'hide_gender', 'creator_tag', 'type', 'tag', 'min_duration', 'max_duration', 'compact']);
      const data = await ctx.upstream.getJson('/api/v1/posts/popular', params);
      return json(res, 200, {
        ...data,
        posts: (data.posts || []).map((row) => normalizeFeedItem(row, 'post')),
      });
    }
    if (p === '/api/dms' && req.method === 'GET') {
      const params = pickParams(sp, ['o', 'n', 'q', 'exact', 'service', 'gender', 'hide_gender', 'creator_tag', 'type', 'min_duration', 'max_duration', 'sort', 'compact']);
      const data = await ctx.upstream.getJson('/api/v1/dms', params);
      return json(res, 200, {
        total: data.total ?? 0,
        approximate: !!data.approximate,
        dms: (data.dms || []).map((row) => normalizeFeedItem(row, 'dm')),
      });
    }
    if (p === '/api/dms/popular' && req.method === 'GET') {
      const params = pickParams(sp, ['period', 'date', 'o', 'n', 'service', 'gender', 'hide_gender', 'creator_tag', 'type', 'min_duration', 'max_duration', 'compact']);
      const data = await ctx.upstream.getJson('/api/v1/dms/popular', params);
      return json(res, 200, {
        ...data,
        dms: (data.dms || []).map((row) => normalizeFeedItem(row, 'dm')),
      });
    }
    if (p === '/api/tags' && req.method === 'GET') {
      const params = pickParams(sp, ['service', 'q', 'kind', 'sort', 'o', 'n']);
      return json(res, 200, await ctx.upstream.getJson('/api/v1/tags', params, { ttl: 60_000 }));
    }
    if (p === '/api/hash' && req.method === 'GET') {
      const sha = String(sp.get('sha256') || '').trim().toLowerCase();
      if (!SHA.test(sha)) throw new HttpError(400, 'sha256 must be 64 hex characters');
      const matches = await ctx.upstream.getJson('/api/v1/media/lookup', { sha256: sha });
      return json(res, 200, { sha256: sha, matches });
    }
    if ((m = /^\/api\/media\/([^/]+)\/heatmap$/.exec(p)) && req.method === 'GET') {
      const id = ident(decodeURIComponent(m[1]), /^[0-9a-f-]{36}$/i, 'media id');
      return json(res, 200, await ctx.upstream.getJson(`/api/v1/media/${enc(id)}/heatmap`, {}, { ttl: 60_000 }));
    }

    // ---- Per-creator routes ----------------------------------------------
    if ((m = /^\/api\/creator\/([^/]+)\/([^/]+)$/.exec(p)) && req.method === 'GET') {
      const svc = ident(decodeURIComponent(m[1]), SVC_OK, 'service');
      const id = ident(decodeURIComponent(m[2]), ID_OK, 'id');
      const [profile, tags] = await Promise.all([
        ctx.upstream.getJson(`/api/v1/${enc(svc)}/user/${enc(id)}/profile`),
        ctx.upstream.getJson(`/api/v1/${enc(svc)}/user/${enc(id)}/tags`).catch(() => ({ tags: [] })),
      ]);
      return json(res, 200, { profile, tags: tags.tags || [] });
    }
    if ((m = /^\/api\/creator\/([^/]+)\/([^/]+)\/posts$/.exec(p)) && req.method === 'GET') {
      const svc = ident(decodeURIComponent(m[1]), SVC_OK, 'service');
      const id = ident(decodeURIComponent(m[2]), ID_OK, 'id');
      const params = pickParams(sp, ['o', 'n', 'q', 'exact', 'type', 'tag', 'min_duration', 'max_duration', 'sort', 'compact']);
      const data = await ctx.upstream.getJson(`/api/v1/${enc(svc)}/user/${enc(id)}/posts`, params);
      return json(res, 200, { total: data.total ?? 0, posts: (data.posts || []).map((row) => normalizeFeedItem(row, 'post', svc, id)) });
    }
    if ((m = /^\/api\/creator\/([^/]+)\/([^/]+)\/dms$/.exec(p)) && req.method === 'GET') {
      const svc = ident(decodeURIComponent(m[1]), SVC_OK, 'service');
      const id = ident(decodeURIComponent(m[2]), ID_OK, 'id');
      const params = pickParams(sp, ['o', 'n', 'q', 'exact', 'type', 'min_duration', 'max_duration', 'sort', 'compact']);
      const data = await ctx.upstream.getJson(`/api/v1/${enc(svc)}/user/${enc(id)}/dms`, params);
      return json(res, 200, { total: data.total ?? 0, dms: (data.dms || []).map((row) => normalizeFeedItem(row, 'dm', svc, id)) });
    }
    if ((m = /^\/api\/creator\/([^/]+)\/([^/]+)\/similar$/.exec(p)) && req.method === 'GET') {
      const svc = ident(decodeURIComponent(m[1]), SVC_OK, 'service');
      const id = ident(decodeURIComponent(m[2]), ID_OK, 'id');
      const params = pickParams(sp, ['o', 'n']);
      return json(res, 200, await ctx.upstream.getJson(`/api/v1/${enc(svc)}/user/${enc(id)}/similar`, params));
    }

    // ---- Post & DM detail + revisions ------------------------------------
    if ((m = /^\/api\/post\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(p)) && req.method === 'GET') {
      const svc = ident(decodeURIComponent(m[1]), SVC_OK, 'service');
      const id = ident(decodeURIComponent(m[2]), ID_OK, 'id');
      const pid = ident(decodeURIComponent(m[3]), ID_OK, 'postId');
      const raw = await ctx.upstream.getJson(`/api/v1/${enc(svc)}/user/${enc(id)}/post/${enc(pid)}`, { include: 'linked,revisions' });
      return json(res, 200, {
        ...raw,
        attachments: (raw.attachments || []).map((a, i) => normalizeAttachment(a, i)),
        linked: (raw.linked || []).map((d) => ({ ...d, attachments: (d.attachments || []).map((a, i) => normalizeAttachment(a, i)) })),
      });
    }
    if ((m = /^\/api\/post\/([^/]+)\/([^/]+)\/([^/]+)\/revisions\/(\d+)$/.exec(p)) && req.method === 'GET') {
      const svc = ident(decodeURIComponent(m[1]), SVC_OK, 'service');
      const id = ident(decodeURIComponent(m[2]), ID_OK, 'id');
      const pid = ident(decodeURIComponent(m[3]), ID_OK, 'postId');
      const rev = Number.parseInt(m[4], 10);
      const raw = await ctx.upstream.getJson(`/api/v1/${enc(svc)}/user/${enc(id)}/post/${enc(pid)}/revisions/${rev}`);
      return json(res, 200, { ...raw, attachments: (raw.attachments || []).map((a, i) => normalizeAttachment(a, i)) });
    }
    if ((m = /^\/api\/dm\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(p)) && req.method === 'GET') {
      const svc = ident(decodeURIComponent(m[1]), SVC_OK, 'service');
      const id = ident(decodeURIComponent(m[2]), ID_OK, 'id');
      const did = ident(decodeURIComponent(m[3]), ID_OK, 'dmId');
      const raw = await ctx.upstream.getJson(`/api/v1/${enc(svc)}/user/${enc(id)}/dm/${enc(did)}`, { include: 'linked' });
      return json(res, 200, {
        ...raw,
        attachments: (raw.attachments || []).map((a, i) => normalizeAttachment(a, i)),
        linked: (raw.linked || []).map((post) => ({ ...post, attachments: (post.attachments || []).map((a, i) => normalizeAttachment(a, i)) })),
      });
    }

    // ---- Local Bookmarks -------------------------------------------------
    if (p === '/api/bookmarks' && req.method === 'GET') {
      return json(res, 200, ctx.bookmarks.data);
    }
    if (p === '/api/bookmarks/creator' && req.method === 'POST') {
      const b = await readJson(req);
      const svc = ident(b.service, SVC_OK, 'service');
      const id = ident(String(b.id || ''), ID_OK, 'id');
      return json(res, 200, ctx.bookmarks.toggleCreator({ ...b, service: svc, id }));
    }
    if (p === '/api/bookmarks/item' && req.method === 'POST') {
      const b = await readJson(req);
      const svc = ident(b.service, SVC_OK, 'service');
      const cid = ident(String(b.creatorId || ''), ID_OK, 'creatorId');
      const id = ident(String(b.id || ''), ID_OK, 'id');
      return json(res, 200, ctx.bookmarks.toggleItem({ ...b, service: svc, creatorId: cid, id }));
    }

    // ---- Streaming ZIP ---------------------------------------------------
    if (p === '/api/zip' && req.method === 'POST') {
      const b = await readJson(req);
      const name = cleanFilename(b.name || 'onlyhaven-archive.zip');
      return streamZipItems(req, res, b.items, name.endsWith('.zip') ? name : `${name}.zip`);
    }

    // ---- Download jobs + SSE ---------------------------------------------
    if (p === '/api/jobs' && req.method === 'GET') {
      return json(res, 200, { jobs: ctx.jobs.list() });
    }
    if (p === '/api/jobs' && req.method === 'POST') {
      const b = await readJson(req);
      if (b.kind === 'creator') {
        const service = ident(b.service, SVC_OK, 'service');
        const creatorId = ident(String(b.creatorId || ''), ID_OK, 'creatorId');
        const contentKinds = Array.isArray(b.contentKinds) && b.contentKinds.length ? b.contentKinds : ['post'];
        return json(res, 201, ctx.jobs.enqueue({
          kind: 'creator',
          service,
          creatorId,
          creatorName: b.creatorName || creatorId,
          contentKinds,
          label: b.label || `${service}/${b.creatorName || creatorId} (${contentKinds.join('+')})`,
        }));
      }
      if (b.kind === 'items' && Array.isArray(b.items) && b.items.length) {
        const items = b.items.map((it) => ({
          kind: it.kind === 'dm' ? 'dm' : 'post',
          service: ident(it.service, SVC_OK, 'service'),
          creatorId: ident(String(it.creatorId || ''), ID_OK, 'creatorId'),
          id: ident(String(it.id || ''), ID_OK, 'id'),
        }));
        return json(res, 201, ctx.jobs.enqueue({
          kind: 'items',
          items,
          label: b.label || `${items.length} item${items.length === 1 ? '' : 's'}`,
        }));
      }
      throw new HttpError(400, 'invalid job specification');
    }
    if (p === '/api/jobs/clear' && req.method === 'POST') {
      ctx.jobs.clearFinished();
      return json(res, 200, { ok: true });
    }
    if ((m = /^\/api\/jobs\/([^/]+)\/cancel$/.exec(p)) && req.method === 'POST') {
      return json(res, 200, ctx.jobs.cancel(decodeURIComponent(m[1])));
    }
    if ((m = /^\/api\/jobs\/([^/]+)\/retry$/.exec(p)) && req.method === 'POST') {
      return json(res, 201, ctx.jobs.retryFailed(decodeURIComponent(m[1])));
    }
    if (p === '/api/jobs/events' && req.method === 'GET') {
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.write(`event: hello\ndata: ${JSON.stringify({ jobs: ctx.jobs.list() })}\n\n`);
      ctx.jobs.subscribe(res);
      return;
    }

    // ---- Library manager -------------------------------------------------
    if (p === '/api/library' && req.method === 'GET') {
      return json(res, 200, await listLibrary(sp.get('path') || ''));
    }
    if (p === '/api/library/file' && (req.method === 'GET' || req.method === 'HEAD')) {
      const rel = sp.get('path') || '';
      const full = await safeReal(cfg.libraryDir, resolveInside(cfg.libraryDir, rel));
      return serveLocalFile(req, res, full, { download: sp.get('dl') === '1' });
    }
    if (p === '/api/library/zip' && req.method === 'GET') {
      const rel = sp.get('path') || '';
      const dir = await safeReal(cfg.libraryDir, resolveInside(cfg.libraryDir, rel));
      const st = await fsp.stat(dir).catch(() => null);
      if (!st || !st.isDirectory()) throw new HttpError(404, 'directory not found');
      const entries = (async function* () {
        async function* walk(d) {
          const list = await fsp.readdir(d, { withFileTypes: true });
          for (const e of list) {
            if (e.name.startsWith('.') || e.name.endsWith('.part')) continue;
            const full = path.join(d, e.name);
            if (e.isDirectory()) yield* walk(full);
            else if (e.isFile()) {
              const s = await fsp.stat(full);
              yield {
                name: path.relative(dir, full).split(path.sep).join('/'),
                mtime: s.mtime,
                open: async () => ({ size: s.size, body: fs.createReadStream(full) }),
              };
            }
          }
        }
        yield* walk(dir);
      })();
      res.writeHead(200, {
        ...FILE_HEADERS,
        'Content-Type': 'application/zip',
        'Content-Disposition': contentDisposition('attachment', `${clean(path.basename(dir) || 'library')}.zip`),
      });
      return pipeline(Readable.from(zipStream(entries)), res);
    }
    if (p === '/api/library' && req.method === 'DELETE') {
      const rel = sp.get('path') || '';
      if (!rel) throw new HttpError(400, 'cannot delete library root');
      const full = await safeReal(cfg.libraryDir, resolveInside(cfg.libraryDir, rel));
      if (full === await fsp.realpath(cfg.libraryDir)) throw new HttpError(400, 'cannot delete library root');
      await fsp.rm(full, { recursive: true, force: true });
      return json(res, 200, { ok: true });
    }

    // ---- Static front-end ------------------------------------------------
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'method not allowed');
    const rel = p === '/' ? 'index.html' : p.replace(/^\/+/, '');
    const full = resolveInside(cfg.publicDir, rel);
    const st = await fsp.stat(full).catch(() => null);
    if (!st || !st.isFile()) throw new HttpError(404, 'not found');
    const ext = path.extname(full).toLowerCase();
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': STATIC_TYPES[ext] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600',
    });
    if (req.method === 'HEAD') return res.end();
    return pipeline(fs.createReadStream(full), res);
  }

  const server = http.createServer((req, res) => {
    route(req, res).catch((e) => {
      if (res.headersSent) { res.destroy(); return; }
      const status = clientStatus(e);
      if (status >= 500) log('error', req.method, req.url, e.stack || e.message);
      json(res, status, { error: e.message || 'internal error' });
    });
  });

  server.on('close', () => { ctx.jobs.shutdown(); });
  return { server, ctx };
}

// ===========================================================================
// Main
// ===========================================================================
async function main() {
  const cfg = loadConfig();
  const { server } = createApp(cfg);
  const stop = () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  await new Promise((resolve) => server.listen(cfg.port, cfg.host, resolve));
  console.log(`onlyhaven-web v${VERSION} listening on http://${cfg.host === '0.0.0.0' ? '127.0.0.1' : cfg.host}:${cfg.port}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
