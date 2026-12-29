// onlyhaven-web front-end. Vanilla ES module, no build step, no innerHTML anywhere.

const $ = (s, r = document) => r.querySelector(s);

/** Tiny DOM builder. Strings become text nodes (never HTML). */
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

function setKids(el, ...kids) { el.replaceChildren(...kids.flat(Infinity).filter((k) => k != null && k !== false)); }

const state = {
  cfg: null,
  jobs: [],
  bookmarks: { creators: [], items: [] },
  sel: new Map(), // key -> { kind, service, creatorId, id, title }
  token: 0,
};

const enc = encodeURIComponent;
const fmtSize = (n) => {
  if (n == null) return '';
  const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${i ? n.toFixed(1) : n} ${u[i]}`;
};
const fmtWhen = (v) => {
  if (!v) return '';
  if (typeof v === 'number' && Number.isFinite(v)) return new Date(v > 1e12 ? v : v * 1000).toISOString().slice(0, 10);
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : String(v).slice(0, 10);
};
const fmtDur = (ms) => {
  if (!ms || ms <= 0) return '';
  const s = Math.round(ms / 1000);
  const m = Math.floor(s / 60), rem = s % 60;
  const hr = Math.floor(m / 60);
  return hr ? `${hr}:${String(m % 60).padStart(2, '0')}:${String(rem).padStart(2, '0')}` : `${m}:${String(rem).padStart(2, '0')}`;
};
const itemKey = (it) => `${it.kind || 'post'}/${it.service}/${it.creatorId}/${it.id}`;

async function api(path, opts = {}) {
  const init = { ...opts };
  if (opts.body !== undefined) { init.body = JSON.stringify(opts.body); init.headers = { 'Content-Type': 'application/json' }; }
  const r = await fetch(path, init);
  const data = await r.json().catch(() => null);
  if (!r.ok) throw new Error(data?.error || `HTTP ${r.status}`);
  return data;
}

function toast(msg, kind = '') {
  const t = h('div', { class: `toast ${kind}` }, msg);
  $('#toasts').append(t);
  setTimeout(() => t.remove(), kind === 'err' ? 6500 : 3500);
}

const loading = (msg = 'Loading…') => h('div', { class: 'muted' }, h('span', { class: 'spinner' }), ' ', msg);
const errorPanel = (e) => h('div', { class: 'notice err' }, h('strong', null, 'Error: '), e.message || String(e));

function avatarEl(service, id, name, lg = false) {
  const img = h('img', { src: `/api/avatar/${enc(service)}/${enc(id)}`, loading: 'lazy', alt: '' });
  img.addEventListener('error', () => img.remove());
  return h('div', { class: `avatar${lg ? ' lg' : ''}` },
    h('span', null, String(name || id || '?').trim().slice(0, 1).toUpperCase()), img);
}

// ---------------------------------------------------------------- allow-list HTML sanitiser
const DROP = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'NOSCRIPT', 'TEMPLATE', 'FORM', 'INPUT', 'BUTTON', 'SVG', 'MATH', 'LINK', 'META', 'BASE', 'TEXTAREA', 'SELECT', 'VIDEO', 'AUDIO', 'SOURCE', 'CANVAS', 'FRAME', 'FRAMESET', 'APPLET']);
const KEEP = new Set(['P', 'BR', 'A', 'STRONG', 'B', 'EM', 'I', 'U', 'S', 'DEL', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HR', 'PRE', 'CODE', 'SPAN', 'DIV', 'SUB', 'SUP', 'SMALL']);

function safeHref(raw) {
  try {
    const u = new URL(String(raw), 'https://invalid.local/');
    if (u.hostname === 'invalid.local') return null;
    return ['http:', 'https:', 'mailto:'].includes(u.protocol) ? u.href : null;
  } catch { return null; }
}

function renderSafeHtml(rawHtml) {
  const doc = new DOMParser().parseFromString(String(rawHtml || ''), 'text/html');
  function walk(node) {
    if (node.nodeType === Node.TEXT_NODE) return document.createTextNode(node.nodeValue);
    if (node.nodeType !== Node.ELEMENT_NODE) return null;
    const tag = node.tagName.toUpperCase();
    if (DROP.has(tag)) return null;
    const kids = [...node.childNodes].map(walk).filter(Boolean);
    if (!KEEP.has(tag)) {
      const frag = document.createDocumentFragment();
      frag.append(...kids);
      return frag;
    }
    const el = document.createElement(tag.toLowerCase());
    if (tag === 'A') {
      const href = safeHref(node.getAttribute('href'));
      if (href) { el.href = href; el.target = '_blank'; el.rel = 'noopener noreferrer'; }
    }
    el.append(...kids);
    return el;
  }
  const wrap = h('div', { class: 'prose' });
  for (const child of doc.body.childNodes) {
    const w = walk(child);
    if (w) wrap.append(w);
  }
  return wrap;
}

function openLightbox(src) {
  const lb = h('div', { class: 'lightbox', onclick: () => lb.remove() }, h('img', { src, alt: '' }));
  document.body.append(lb);
}

// ---------------------------------------------------------------- selection & jobs
function updateSelbar() {
  const bar = $('#selbar');
  const n = state.sel.size;
  if (!n) { bar.hidden = true; setKids(bar); return; }
  bar.hidden = false;
  setKids(bar,
    h('span', { class: 'pill ok' }, `${n} selected`),
    h('button', { class: 'btn small primary', type: 'button', onclick: downloadSelectedZip }, 'Download ZIP'),
    h('button', { class: 'btn small', type: 'button', onclick: saveSelectedToLibrary }, 'Save to Library'),
    h('button', { class: 'btn small ghost', type: 'button', onclick: () => { state.sel.clear(); updateSelbar(); document.querySelectorAll('.card.sel').forEach((c) => c.classList.remove('sel')); document.querySelectorAll('.pcard-chk input').forEach((c) => { c.checked = false; }); } }, 'Clear'),
  );
}

async function downloadSelectedZip() {
  const items = [...state.sel.values()].map(({ kind, service, creatorId, id }) => ({ kind, service, creatorId, id }));
  await triggerZip(items, `onlyhaven-${items.length}-items.zip`);
}

async function triggerZip(items, name) {
  try {
    const r = await fetch('/api/zip', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items, name }),
    });
    if (!r.ok) {
      const err = await r.json().catch(() => null);
      throw new Error(err?.error || `HTTP ${r.status}`);
    }
    const blob = await r.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    toast(`ZIP downloaded (${items.length} item${items.length === 1 ? '' : 's'})`, 'ok');
  } catch (e) { toast(e.message, 'err'); }
}

async function saveSelectedToLibrary() {
  const items = [...state.sel.values()].map(({ kind, service, creatorId, id }) => ({ kind, service, creatorId, id }));
  try {
    await api('/api/jobs', { method: 'POST', body: { kind: 'items', items, label: `${items.length} selected items` } });
    toast(`Queued ${items.length} item(s) to Library`, 'ok');
    openDrawer();
  } catch (e) { toast(e.message, 'err'); }
}

function renderJobs() {
  const list = $('#dl-list');
  const active = state.jobs.filter((j) => j.status === 'running' || j.status === 'queued').length;
  const badge = $('#dl-badge');
  badge.hidden = !active;
  badge.textContent = String(active);

  if (!state.jobs.length) {
    setKids(list, h('div', { class: 'muted' }, 'No download jobs yet.'));
    return;
  }
  setKids(list, state.jobs.map((j) => {
    const pct = j.totalFiles > 0 ? Math.round((j.doneFiles / j.totalFiles) * 100) : (j.status === 'done' ? 100 : 0);
    return h('div', { class: 'job' },
      h('div', { class: 'row spread' },
        h('strong', null, j.label),
        h('span', { class: `pill ${j.status === 'done' ? 'ok' : ''}` }, j.status)),
      h('div', { class: 'bar' }, h('i', { style: `width:${pct}%` })),
      h('div', { class: 'row spread muted', style: 'font-size:.8rem' },
        h('span', null, `${j.doneFiles}/${j.totalFiles} files (${fmtSize(j.bytesDone)})`),
        h('span', null, j.failedFiles ? `${j.failedFiles} failed` : '')),
      j.current ? h('div', { class: 'faint mono', style: 'font-size:.76rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, j.current) : null,
      j.error ? h('div', { class: 'red', style: 'font-size:.8rem' }, j.error) : null,
      h('div', { class: 'row' },
        (j.status === 'running' || j.status === 'queued')
          ? h('button', { class: 'btn small danger', type: 'button', onclick: () => api(`/api/jobs/${enc(j.id)}/cancel`, { method: 'POST' }).catch((e) => toast(e.message, 'err')) }, 'Cancel')
          : null,
        j.failedList?.length
          ? h('button', { class: 'btn small', type: 'button', onclick: () => api(`/api/jobs/${enc(j.id)}/retry`, { method: 'POST' }).catch((e) => toast(e.message, 'err')) }, 'Retry failed')
          : null),
    );
  }));
}

function openDrawer() { $('#drawer').hidden = false; $('#dl-toggle').setAttribute('aria-expanded', 'true'); }
function closeDrawer() { $('#drawer').hidden = true; $('#dl-toggle').setAttribute('aria-expanded', 'false'); }

function connectEvents() {
  const es = new EventSource('/api/jobs/events');
  es.addEventListener('hello', (ev) => { state.jobs = JSON.parse(ev.data).jobs || []; renderJobs(); });
  es.addEventListener('clear', () => { state.jobs = state.jobs.filter((j) => j.status === 'running' || j.status === 'queued'); renderJobs(); });
  es.addEventListener('job', (ev) => {
    const j = JSON.parse(ev.data);
    const idx = state.jobs.findIndex((x) => x.id === j.id);
    if (idx >= 0) state.jobs[idx] = j; else state.jobs.unshift(j);
    renderJobs();
  });
}

// ---------------------------------------------------------------- shared cards
function creatorCard(c) {
  const href = `#/creator/${enc(c.service)}/${enc(c.id)}`;
  const tags = (c.creatorTags || []).slice(0, 6);
  const banner = h('img', { class: 'ccard-bg', src: `/api/header/${enc(c.service)}/${enc(c.id)}`, loading: 'lazy', alt: '' });
  banner.addEventListener('error', () => banner.remove());
  return h('div', { class: 'card ccard' },
    banner,
    h('div', { class: 'ccard-scrim' }),
    h('div', { class: 'ccard-top' },
      avatarEl(c.service, c.id, c.displayName || c.name),
      h('div', { class: 'ccard-meta' },
        h('a', { class: 'ccard-name', href }, c.displayName || c.name || c.id),
        h('div', { class: 'row', style: 'gap:6px;margin-top:2px' },
          h('span', { class: 'pill svc' }, c.service),
          c.gender ? h('span', { class: 'pill' }, c.gender) : null,
          c.name && c.displayName && c.name !== c.displayName ? h('span', { class: 'faint', style: 'font-size:.8rem' }, `@${c.name}`) : null))),
    h('div', { class: 'ccard-stats' },
      h('span', null, `${c.postCount ?? 0} posts`),
      c.dmCount ? h('span', null, `${c.dmCount} DMs`) : null,
      c.videoCount ? h('span', null, `${c.videoCount} videos`) : null,
      c.imageCount ? h('span', null, `${c.imageCount} images`) : null,
      h('span', { class: 'yellow' }, `★ ${c.bookmarked ?? 0}`)),
    tags.length ? h('div', { class: 'ccard-tags' }, tags.map((t) =>
      h('a', { class: 'pill tag', href: `#/?tag=${enc(t)}` }, t))) : null,
  );
}

function itemCard(it, { showCreator = true } = {}) {
  const key = itemKey(it);
  const href = `#/${it.kind === 'dm' ? 'dm' : 'post'}/${enc(it.service)}/${enc(it.creatorId)}/${enc(it.id)}`;
  const checked = state.sel.has(key);
  const card = h('div', { class: `card${checked ? ' sel' : ''}` });

  const mediaBox = h('a', { class: 'pcard-media', href });
  if (it.thumb) {
    const img = h('img', { src: it.thumb, loading: 'lazy', alt: '' });
    img.addEventListener('error', () => img.remove());
    mediaBox.append(img);
  } else {
    mediaBox.append(h('span', { class: 'faint' }, it.fileCount ? `${it.fileCount} file(s)` : 'Text only'));
  }
  mediaBox.append(h('span', { class: 'pcard-kind' }, it.kind === 'dm' ? 'DM' : 'Post'));
  if (it.fileCount) mediaBox.append(h('span', { class: 'pcard-badge' }, `${it.fileCount} file${it.fileCount === 1 ? '' : 's'}`));

  const chk = h('input', {
    type: 'checkbox',
    checked,
    'aria-label': 'Select item',
    onchange: (e) => {
      if (e.target.checked) { state.sel.set(key, it); card.classList.add('sel'); }
      else { state.sel.delete(key); card.classList.remove('sel'); }
      updateSelbar();
    },
  });
  const chkWrap = h('label', { class: 'pcard-chk', onclick: (e) => e.stopPropagation() }, chk);
  mediaBox.append(chkWrap);

  const body = h('div', { class: 'pcard-body' },
    showCreator ? h('div', { class: 'row', style: 'gap:6px;font-size:.82rem' },
      h('span', { class: 'pill svc' }, it.service),
      h('a', { href: `#/creator/${enc(it.service)}/${enc(it.creatorId)}` }, it.creatorName || it.creatorId)) : null,
    it.title ? h('a', { class: 'pcard-title', href }, it.title) : null,
    it.text ? h('div', { class: 'pcard-text' }, it.text) : null,
    h('div', { class: 'pcard-foot' },
      h('span', null, fmtWhen(it.published || it.added)),
      h('span', { class: 'yellow' }, `★ ${it.score ?? it.bookmarked ?? 0}`)),
  );
  card.append(mediaBox, body);
  return card;
}

// ---------------------------------------------------------------- views
async function viewCreators(app, sp) {
  const tok = ++state.token;
  let params = {
    q: sp.get('q') || '',
    service: sp.get('service') || 'all',
    gender: sp.get('gender') || '',
    tag: sp.get('tag') || '',
    content: sp.get('content') || '',
    sort: sp.get('sort') || 'bookmarked',
    o: Number.parseInt(sp.get('o') || '0', 10) || 0,
  };

  const qInput = h('input', { type: 'search', class: 'grow', value: params.q, placeholder: 'Search creators (min 3 chars) or paste service/id or cum.st URL…' });
  const tagInput = h('input', { type: 'text', value: params.tag, placeholder: 'Community tags (comma-sep)' });
  const genderSel = h('select', null,
    ['', 'woman', 'man', 'trans_woman', 'trans_man', 'nonbinary', 'group', 'uncategorized'].map((g) =>
      h('option', { value: g, selected: params.gender === g }, g || 'All genders')));
  const contentSel = h('select', null,
    [['', 'All content'], ['imported', 'Has imported content'], ['empty', 'Empty']].map(([v, l]) =>
      h('option', { value: v, selected: params.content === v }, l)));
  const sortSel = h('select', null,
    [['bookmarked', 'Most bookmarked'], ['updated', 'Recently updated'], ['indexed', 'Recently indexed'], ['post_count', 'Most posts'], ['dm_count', 'Most DMs'], ['name', 'Name']].map(([v, l]) =>
      h('option', { value: v, selected: params.sort === v }, l)));

  const svcChips = h('div', { class: 'chips' },
    ['all', 'onlyfans', 'fansly', 'patreon'].map((s) =>
      h('button', {
        type: 'button',
        class: `chip${params.service === s ? ' on' : ''}`,
        onclick: () => { params.service = s; params.o = 0; apply(); },
      }, s)));

  const results = h('div', { style: 'margin-top:16px' });

  function apply() {
    const u = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v && !(k === 'service' && v === 'all') && !(k === 'sort' && v === 'bookmarked') && !(k === 'o' && v === 0)) u.set(k, String(v));
    }
    const qs = u.toString();
    location.hash = `#/${qs ? `?${qs}` : ''}`;
  }

  function submit(e) {
    e?.preventDefault();
    const raw = qInput.value.trim();
    // Quick-jump: service/id or cum.st URL
    const mUrl = /(?:onlyfans|fansly|patreon)\/(?:user\/)?([\w\-:.]{1,64})/i.exec(raw);
    const mPair = /^(onlyfans|fansly|patreon)\/([\w\-:.]{1,64})$/i.exec(raw);
    if (mPair) { location.hash = `#/creator/${enc(mPair[1].toLowerCase())}/${enc(mPair[2])}`; return; }
    if (mUrl && raw.includes('cum.st')) {
      const svc = /(onlyfans|fansly|patreon)/i.exec(raw)[1].toLowerCase();
      location.hash = `#/creator/${enc(svc)}/${enc(mUrl[1])}`;
      return;
    }
    params.q = raw;
    params.tag = tagInput.value.trim();
    params.gender = genderSel.value;
    params.content = contentSel.value;
    params.sort = sortSel.value;
    params.o = 0;
    apply();
  }

  const form = h('form', { class: 'panel', onsubmit: submit },
    h('div', { class: 'row' }, qInput, h('button', { class: 'btn primary', type: 'submit' }, 'Search')),
    h('div', { class: 'row', style: 'margin-top:10px' }, svcChips, genderSel, contentSel, sortSel, tagInput),
  );

  setKids(app, h('h1', { style: 'margin-bottom:14px' }, 'Creators'), form, results);
  setKids(results, loading('Loading creators…'));

  try {
    const q = new URLSearchParams({ n: '24', o: String(params.o), sort: params.sort });
    if (params.q) q.set('q', params.q);
    if (params.service !== 'all') q.set('service', params.service);
    if (params.gender) q.set('gender', params.gender);
    if (params.tag) q.set('tag', params.tag);
    if (params.content) q.set('content', params.content);

    const data = await api(`/api/creators?${q}`);
    if (tok !== state.token) return;

    const list = data.creators || [];
    const pager = h('div', { class: 'row spread', style: 'margin-top:16px' },
      h('span', { class: 'muted' }, `Showing ${params.o + 1}–${params.o + list.length} of ${data.total ?? 0}`),
      h('div', { class: 'row' },
        h('button', { class: 'btn small', type: 'button', disabled: params.o <= 0, onclick: () => { params.o = Math.max(0, params.o - 24); apply(); } }, '← Prev'),
        h('button', { class: 'btn small', type: 'button', disabled: params.o + list.length >= (data.total ?? 0), onclick: () => { params.o += 24; apply(); } }, 'Next →')));

    setKids(results,
      list.length ? h('div', { class: 'grid creators' }, list.map(creatorCard)) : h('div', { class: 'notice' }, 'No creators matched.'),
      pager);
  } catch (e) {
    if (tok !== state.token) return;
    setKids(results, errorPanel(e));
  }
}

async function viewFeed(app, kind, sp) {
  const tok = ++state.token;
  const isDm = kind === 'dm';
  const baseHash = isDm ? '#/dms' : '#/posts';
  const params = {
    mode: sp.get('mode') || 'feed', // feed | popular
    period: sp.get('period') || 'day',
    date: sp.get('date') || '',
    q: sp.get('q') || '',
    exact: sp.get('exact') || '',
    service: sp.get('service') || 'all',
    type: sp.get('type') || '',
    tag: sp.get('tag') || '',
    creator_tag: sp.get('creator_tag') || '',
    sort: sp.get('sort') || 'recent',
    o: Number.parseInt(sp.get('o') || '0', 10) || 0,
  };

  const qInput = h('input', { type: 'search', class: 'grow', value: params.q, placeholder: `Search ${isDm ? 'DMs' : 'posts'} (min 3 chars)…` });
  const exactChk = h('input', { type: 'checkbox', checked: params.exact === '1' });
  const typeSel = h('select', null,
    [['', 'All media'], ['media', 'Has media'], ['photos', 'Photos'], ['videos', 'Videos'], ['audio', 'Audio'], ['text', 'Text only']].map(([v, l]) =>
      h('option', { value: v, selected: params.type === v }, l)));
  const svcSel = h('select', null,
    ['all', 'onlyfans', 'fansly', 'patreon'].map((s) => h('option', { value: s, selected: params.service === s }, s === 'all' ? 'All services' : s)));
  const sortSel = h('select', null,
    (isDm ? ['recent', 'oldest', 'popular', 'attachments', 'videos'] : ['recent', 'oldest', 'popular', 'attachments', 'videos', 'imported']).map((s) =>
      h('option', { value: s, selected: params.sort === s }, `Sort: ${s}`)));
  const tagInput = !isDm ? h('input', { type: 'text', value: params.tag, placeholder: 'Post tags (comma-sep)' }) : null;
  const ctagInput = h('input', { type: 'text', value: params.creator_tag, placeholder: 'Creator tags (comma-sep)' });
  const periodSel = h('select', null, ['day', 'week', 'month'].map((p) => h('option', { value: p, selected: params.period === p }, p)));
  const dateInput = h('input', { type: 'date', value: params.date });

  function apply() {
    const u = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v && !(k === 'mode' && v === 'feed') && !(k === 'service' && v === 'all') && !(k === 'sort' && v === 'recent') && !(k === 'o' && v === 0)) u.set(k, String(v));
    }
    const qs = u.toString();
    location.hash = `${baseHash}${qs ? `?${qs}` : ''}`;
  }

  function submit(e) {
    e?.preventDefault();
    params.q = qInput.value.trim();
    params.exact = exactChk.checked ? '1' : '';
    params.type = typeSel.value;
    params.service = svcSel.value;
    params.sort = sortSel.value;
    if (tagInput) params.tag = tagInput.value.trim();
    params.creator_tag = ctagInput.value.trim();
    params.period = periodSel.value;
    params.date = dateInput.value;
    params.o = 0;
    apply();
  }

  const modeChips = h('div', { class: 'chips', style: 'margin-bottom:10px' },
    h('button', { type: 'button', class: `chip${params.mode === 'feed' ? ' on' : ''}`, onclick: () => { params.mode = 'feed'; params.o = 0; apply(); } }, 'Feed'),
    h('button', { type: 'button', class: `chip${params.mode === 'popular' ? ' on' : ''}`, onclick: () => { params.mode = 'popular'; params.o = 0; apply(); } }, 'Popular Leaderboard'));

  const form = h('form', { class: 'panel', onsubmit: submit },
    modeChips,
    params.mode === 'feed'
      ? h('div', { class: 'row' }, qInput, h('label', { class: 'row', style: 'gap:5px' }, exactChk, 'Exact'), h('button', { class: 'btn primary', type: 'submit' }, 'Apply'))
      : h('div', { class: 'row' }, periodSel, dateInput, h('button', { class: 'btn primary', type: 'submit' }, 'Load leaderboard')),
    h('div', { class: 'row', style: 'margin-top:10px' }, svcSel, typeSel, params.mode === 'feed' ? sortSel : null, tagInput, ctagInput),
  );

  const results = h('div', { style: 'margin-top:16px' });
  setKids(app, h('h1', { style: 'margin-bottom:14px' }, isDm ? 'DMs' : 'Posts'), form, results);
  setKids(results, loading());

  try {
    const q = new URLSearchParams({ n: '24', o: String(params.o) });
    if (params.service !== 'all') q.set('service', params.service);
    if (params.type) q.set('type', params.type);
    if (params.tag) q.set('tag', params.tag);
    if (params.creator_tag) q.set('creator_tag', params.creator_tag);

    let endpoint;
    if (params.mode === 'popular') {
      endpoint = isDm ? '/api/dms/popular' : '/api/posts/popular';
      q.set('period', params.period);
      if (params.date) q.set('date', params.date);
    } else {
      endpoint = isDm ? '/api/dms' : '/api/posts';
      if (params.q) q.set('q', params.q);
      if (params.exact) q.set('exact', params.exact);
      if (params.sort) q.set('sort', params.sort);
    }

    const data = await api(`${endpoint}?${q}`);
    if (tok !== state.token) return;

    const list = isDm ? (data.dms || []) : (data.posts || []);
    const pager = h('div', { class: 'row spread', style: 'margin-top:16px' },
      h('span', { class: 'muted' }, `Showing ${params.o + 1}–${params.o + list.length} of ${data.total ?? 0}${data.approximate ? '+' : ''}`),
      h('div', { class: 'row' },
        h('button', { class: 'btn small', type: 'button', disabled: params.o <= 0, onclick: () => { params.o = Math.max(0, params.o - 24); apply(); } }, '← Prev'),
        h('button', { class: 'btn small', type: 'button', disabled: list.length < 24, onclick: () => { params.o += 24; apply(); } }, 'Next →')));

    setKids(results,
      list.length ? h('div', { class: 'grid' }, list.map((it) => itemCard(it))) : h('div', { class: 'notice' }, 'No items found.'),
      pager);
  } catch (e) {
    if (tok !== state.token) return;
    setKids(results, errorPanel(e));
  }
}

async function viewTags(app, sp) {
  const tok = ++state.token;
  const params = {
    kind: sp.get('kind') || '', // '' = post tags, 'creator' = community creator tags
    service: sp.get('service') || '',
    q: sp.get('q') || '',
    sort: sp.get('sort') || 'count',
    o: Number.parseInt(sp.get('o') || '0', 10) || 0,
  };
  const qInput = h('input', { type: 'search', class: 'grow', value: params.q, placeholder: 'Filter tags…' });
  const svcSel = h('select', null, [['', 'All services'], ['onlyfans', 'onlyfans'], ['fansly', 'fansly'], ['patreon', 'patreon']].map(([v, l]) => h('option', { value: v, selected: params.service === v }, l)));
  const sortSel = h('select', null, [['count', 'Most used'], ['alpha', 'Alphabetical']].map(([v, l]) => h('option', { value: v, selected: params.sort === v }, l)));

  function apply() {
    const u = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v && !(k === 'sort' && v === 'count') && !(k === 'o' && v === 0)) u.set(k, String(v));
    location.hash = `#/tags${u.toString() ? `?${u}` : ''}`;
  }

  const form = h('form', {
    class: 'panel',
    onsubmit: (e) => { e.preventDefault(); params.q = qInput.value.trim(); params.service = svcSel.value; params.sort = sortSel.value; params.o = 0; apply(); },
  },
    h('div', { class: 'chips', style: 'margin-bottom:10px' },
      h('button', { type: 'button', class: `chip${!params.kind ? ' on' : ''}`, onclick: () => { params.kind = ''; params.o = 0; apply(); } }, 'Post Tags'),
      h('button', { type: 'button', class: `chip${params.kind === 'creator' ? ' on' : ''}`, onclick: () => { params.kind = 'creator'; params.o = 0; apply(); } }, 'Creator Community Tags')),
    h('div', { class: 'row' }, qInput, svcSel, sortSel, h('button', { class: 'btn primary', type: 'submit' }, 'Filter')),
  );

  const results = h('div', { style: 'margin-top:16px' });
  setKids(app, h('h1', { style: 'margin-bottom:14px' }, 'Tag Directory'), form, results);
  setKids(results, loading());

  try {
    const q = new URLSearchParams({ n: '100', o: String(params.o), sort: params.sort });
    if (params.kind) q.set('kind', params.kind);
    if (params.service) q.set('service', params.service);
    if (params.q) q.set('q', params.q);
    const data = await api(`/api/tags?${q}`);
    if (tok !== state.token) return;

    const tags = data.tags || [];
    setKids(results,
      h('div', { class: 'panel' },
        h('div', { class: 'muted', style: 'margin-bottom:10px' }, `${data.total ?? 0} tags`),
        h('div', { class: 'chips' }, tags.map((t) => {
          const cnt = t.creators ?? t.posts ?? 0;
          const href = params.kind === 'creator' ? `#/?tag=${enc(t.slug)}` : `#/posts?tag=${enc(t.slug)}`;
          return h('a', { class: 'pill tag', href }, `${t.label || t.slug} (${cnt})`);
        })),
      ));
  } catch (e) {
    if (tok !== state.token) return;
    setKids(results, errorPanel(e));
  }
}

async function viewCreator(app, service, id, sp) {
  const tok = ++state.token;
  const tab = sp.get('tab') || 'posts';
  const o = Number.parseInt(sp.get('o') || '0', 10) || 0;
  const q = sp.get('q') || '';
  const type = sp.get('type') || '';
  const tag = sp.get('tag') || '';

  setKids(app, loading('Loading creator…'));
  try {
    const { profile: p, tags } = await api(`/api/creator/${enc(service)}/${enc(id)}`);
    if (tok !== state.token) return;

    const isBm = state.bookmarks.creators.some((c) => c.service === service && c.id === id);
    const bmBtn = h('button', {
      class: 'btn small',
      type: 'button',
      onclick: async () => {
        const res = await api('/api/bookmarks/creator', { method: 'POST', body: { service, id, name: p.name, displayName: p.displayName } });
        state.bookmarks = await api('/api/bookmarks');
        bmBtn.textContent = res.bookmarked ? '★ Bookmarked' : '☆ Bookmark';
        toast(res.bookmarked ? 'Creator bookmarked' : 'Bookmark removed', 'ok');
      },
    }, isBm ? '★ Bookmarked' : '☆ Bookmark');

    const banner = h('div', { class: 'hero-banner' });
    const bImg = h('img', { src: `/api/header/${enc(service)}/${enc(id)}`, alt: '' });
    bImg.addEventListener('error', () => bImg.remove());
    banner.append(bImg);

    const hero = h('div', { class: 'hero' },
      banner,
      h('div', { class: 'hero-body' },
        avatarEl(service, id, p.displayName || p.name, true),
        h('div', { class: 'hero-info' },
          h('div', { class: 'row', style: 'gap:8px' },
            h('h1', null, p.displayName || p.name || id),
            h('span', { class: 'pill svc' }, service),
            p.gender ? h('span', { class: 'pill' }, p.gender) : null),
          h('div', { class: 'muted', style: 'margin-top:4px' }, `@${p.name} · Indexed ${fmtWhen(p.indexed)} · Updated ${fmtWhen(p.contentUpdated || p.updated)} · ★ ${p.bookmarked ?? 0}`)),
        h('div', { class: 'row' },
          bmBtn,
          h('button', {
            class: 'btn small primary',
            type: 'button',
            onclick: async () => {
              await api('/api/jobs', { method: 'POST', body: { kind: 'creator', service, creatorId: id, creatorName: p.displayName || p.name, contentKinds: ['post', 'dm'] } });
              toast('Queued full creator archive to Library', 'ok');
              openDrawer();
            },
          }, 'Archive All')),
      ),
      p.communityTags?.length ? h('div', { class: 'chips', style: 'padding:0 18px 14px' },
        p.communityTags.map((t) => h('a', { class: 'pill tag', href: `#/?tag=${enc(t.slug)}` }, `${t.label} (+${t.score})`))) : null,
    );

    const mkTab = (k, label) => h('a', {
      class: `chip${tab === k ? ' on' : ''}`,
      href: `#/creator/${enc(service)}/${enc(id)}?tab=${k}`,
    }, label);
    const tabs = h('div', { class: 'chips', style: 'margin-bottom:14px' },
      mkTab('posts', 'Posts'),
      mkTab('dms', 'DMs'),
      mkTab('similar', 'Similar Creators'),
      mkTab('tags', `Post Tags (${tags.length})`),
    );

    const body = h('div');
    setKids(app, hero, tabs, body);

    if (tab === 'tags') {
      setKids(body, tags.length
        ? h('div', { class: 'panel chips' }, tags.map((t) => h('a', { class: 'pill tag', href: `#/creator/${enc(service)}/${enc(id)}?tab=posts&tag=${enc(t.slug)}` }, `${t.label} (${t.count})`)))
        : h('div', { class: 'notice' }, 'No post tags for this creator.'));
      return;
    }

    if (tab === 'similar') {
      setKids(body, loading('Finding similar creators…'));
      const sim = await api(`/api/creator/${enc(service)}/${enc(id)}/similar?o=${o}&n=24`);
      if (tok !== state.token) return;
      const list = sim.creators || [];
      setKids(body, list.length ? h('div', { class: 'grid creators' }, list.map(creatorCard)) : h('div', { class: 'notice' }, 'No similar creators found.'));
      return;
    }

    const isDm = tab === 'dms';
    const qIn = h('input', { type: 'search', class: 'grow', value: q, placeholder: `Search ${isDm ? 'DMs' : 'posts'}…` });
    const tSel = h('select', null, [['', 'All media'], ['media', 'Has media'], ['photos', 'Photos'], ['videos', 'Videos'], ['audio', 'Audio']].map(([v, l]) => h('option', { value: v, selected: type === v }, l)));
    const fBar = h('form', {
      class: 'panel row',
      style: 'margin-bottom:14px',
      onsubmit: (e) => {
        e.preventDefault();
        const u = new URLSearchParams({ tab });
        if (qIn.value.trim()) u.set('q', qIn.value.trim());
        if (tSel.value) u.set('type', tSel.value);
        location.hash = `#/creator/${enc(service)}/${enc(id)}?${u}`;
      },
    }, qIn, tSel, h('button', { class: 'btn primary', type: 'submit' }, 'Filter'));

    const resBox = h('div', null, loading());
    setKids(body, fBar, resBox);

    const qp = new URLSearchParams({ o: String(o), n: '24' });
    if (q) qp.set('q', q);
    if (type) qp.set('type', type);
    if (tag && !isDm) qp.set('tag', tag);

    const feed = await api(`/api/creator/${enc(service)}/${enc(id)}/${isDm ? 'dms' : 'posts'}?${qp}`);
    if (tok !== state.token) return;
    const items = isDm ? (feed.dms || []) : (feed.posts || []);

    const pager = h('div', { class: 'row spread', style: 'margin-top:16px' },
      h('span', { class: 'muted' }, `Showing ${o + 1}–${o + items.length} of ${feed.total ?? 0}`),
      h('div', { class: 'row' },
        h('button', { class: 'btn small', type: 'button', disabled: o <= 0, onclick: () => { const u = new URLSearchParams(sp); u.set('tab', tab); u.set('o', String(Math.max(0, o - 24))); location.hash = `#/creator/${enc(service)}/${enc(id)}?${u}`; } }, '← Prev'),
        h('button', { class: 'btn small', type: 'button', disabled: o + items.length >= (feed.total ?? 0), onclick: () => { const u = new URLSearchParams(sp); u.set('tab', tab); u.set('o', String(o + 24)); location.hash = `#/creator/${enc(service)}/${enc(id)}?${u}`; } }, 'Next →')));

    setKids(resBox, items.length ? h('div', { class: 'grid' }, items.map((it) => itemCard(it, { showCreator: false }))) : h('div', { class: 'notice' }, 'Nothing here.'), pager);
  } catch (e) {
    if (tok !== state.token) return;
    setKids(app, errorPanel(e));
  }
}

async function viewDetail(app, kind, service, creatorId, itemId) {
  const tok = ++state.token;
  setKids(app, loading('Loading detail…'));
  try {
    const d = await api(`/api/${kind}/${enc(service)}/${enc(creatorId)}/${enc(itemId)}`);
    if (tok !== state.token) return;

    const itemMeta = { kind, service, creatorId, creatorName: d.creator?.displayName || d.creator?.name || creatorId, id: itemId, title: d.title || '', text: d.caption || '', thumb: d.attachments?.[0]?.thumb || null };
    const isBm = state.bookmarks.items.some((x) => x.kind === kind && x.service === service && x.creatorId === creatorId && x.id === itemId);
    const bmBtn = h('button', {
      class: 'btn small',
      type: 'button',
      onclick: async () => {
        const res = await api('/api/bookmarks/item', { method: 'POST', body: itemMeta });
        state.bookmarks = await api('/api/bookmarks');
        bmBtn.textContent = res.bookmarked ? '★ Bookmarked' : '☆ Bookmark';
      },
    }, isBm ? '★ Bookmarked' : '☆ Bookmark');

    const rawPre = h('pre', { class: 'pre mono', hidden: true }, JSON.stringify(d, null, 2));
    const head = h('div', { class: 'panel' },
      h('div', { class: 'row spread' },
        h('div', { class: 'row' },
          h('span', { class: 'pill svc' }, service),
          h('a', { href: `#/creator/${enc(service)}/${enc(creatorId)}` }, d.creator?.displayName || d.creator?.name || creatorId),
          h('span', { class: 'muted' }, `· ${kind.toUpperCase()} #${itemId} · ${fmtWhen(d.published || d.added)}`)),
        h('div', { class: 'row' },
          d.prev?.id ? h('a', { class: 'btn small', href: `#/${kind}/${enc(service)}/${enc(creatorId)}/${enc(d.prev.id)}` }, '← Prev') : null,
          d.next?.id ? h('a', { class: 'btn small', href: `#/${kind}/${enc(service)}/${enc(creatorId)}/${enc(d.next.id)}` }, 'Next →') : null)),
      d.title ? h('h1', { style: 'margin-top:10px' }, d.title) : null,
      d.captionHtml ? h('div', { style: 'margin-top:12px' }, renderSafeHtml(d.captionHtml)) : (d.caption ? h('p', { class: 'prose', style: 'margin-top:12px' }, d.caption) : null),
      d.tags?.length ? h('div', { class: 'chips', style: 'margin-top:12px' }, d.tags.map((t) => h('a', { class: 'pill tag', href: `#/posts?tag=${enc(t.slug)}` }, t.label || t.slug))) : null,
      h('div', { class: 'row', style: 'margin-top:14px' },
        bmBtn,
        h('button', { class: 'btn small primary', type: 'button', onclick: () => triggerZip([{ kind, service, creatorId, id: itemId }], `${service}_${creatorId}_${kind}_${itemId}.zip`) }, 'Download ZIP'),
        h('button', {
          class: 'btn small',
          type: 'button',
          onclick: async () => {
            await api('/api/jobs', { method: 'POST', body: { kind: 'items', items: [{ kind, service, creatorId, id: itemId }], label: `${kind} ${service}/${itemId}` } });
            toast('Queued to Library', 'ok');
            openDrawer();
          },
        }, 'Save to Library'),
        h('button', { class: 'btn small ghost', type: 'button', onclick: () => { rawPre.hidden = !rawPre.hidden; } }, 'Raw JSON')),
      rawPre,
    );

    const gallery = h('div', { class: 'gallery' }, (d.attachments || []).map((a) => {
      const stage = h('div', { class: 'mitem-stage' });
      const heatWrap = h('div');
      if (a.kind === 'image' || a.kind === 'gif') {
        stage.append(h('img', { src: a.url, loading: 'lazy', alt: a.name, onclick: () => openLightbox(a.url) }));
      } else if (a.kind === 'video') {
        const vid = h('video', { src: a.url, controls: true, preload: 'metadata', poster: a.thumb || '' });
        stage.append(vid);
        if (a.id) {
          api(`/api/media/${enc(a.id)}/heatmap`).then((hm) => {
            if (!Array.isArray(hm?.v)) return;
            setKids(heatWrap, h('div', { class: 'heatmap', title: 'Viewer attention heatmap' },
              hm.v.map((v) => h('div', { class: 'heatmap-bar', style: `height:${Math.max(8, Math.round(v * 100))}%` }))));
          }).catch(() => {});
        }
      } else if (a.kind === 'audio') {
        stage.append(h('audio', { src: a.url, controls: true, preload: 'metadata' }));
      } else {
        stage.append(h('span', { class: 'muted' }, a.name));
      }

      return h('div', { class: 'mitem' },
        stage,
        heatWrap,
        h('div', { class: 'mitem-foot' },
          h('div', { class: 'row spread' },
            h('strong', { style: 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, a.name),
            a.download ? h('a', { class: 'btn small', href: a.download }, 'Download') : null),
          h('div', { class: 'row spread faint', style: 'font-size:.78rem' },
            h('span', null, [a.width && a.height ? `${a.width}×${a.height}` : '', fmtDur(a.durationMs), fmtSize(a.bytes)].filter(Boolean).join(' · ')),
            a.sha256 ? h('a', { class: 'mono', href: `#/hash?sha256=${a.sha256}` }, a.sha256.slice(0, 12)) : null)),
      );
    }));

    const extras = [];
    if (d.revisions?.length) {
      const revBox = h('div', { class: 'panel', style: 'margin-top:14px' },
        h('h2', { style: 'margin-bottom:8px' }, `Revisions (${d.revisions.length})`),
        h('div', { class: 'chips' }, d.revisions.map((r) =>
          h('button', {
            type: 'button',
            class: 'chip',
            onclick: async () => {
              const snap = await api(`/api/post/${enc(service)}/${enc(creatorId)}/${enc(itemId)}/revisions/${r.revision}`);
              toast(`Revision #${r.revision}: ${snap.attachments?.length ?? 0} files`, 'ok');
            },
          }, `Rev ${r.revision} (${fmtWhen(r.capturedAt)})`))));
      extras.push(revBox);
    }

    if (d.comments?.length) {
      extras.push(h('div', { class: 'panel', style: 'margin-top:14px' },
        h('h2', { style: 'margin-bottom:8px' }, `Comments (${d.comments.length})`),
        d.comments.map((c) => h('div', { class: 'comment' },
          h('div', { class: 'comment-head' }, h('strong', null, c.author || 'Anonymous'), h('span', null, fmtWhen(c.posted))),
          h('div', { class: 'comment-body' }, c.body || '')))));
    }

    setKids(app, head, gallery, extras);
  } catch (e) {
    if (tok !== state.token) return;
    setKids(app, errorPanel(e));
  }
}

function updateSessionDot() {
  const dot = $('#session-dot');
  if (dot) dot.hidden = !state.cfg?.session?.set;
}

function openSessionModal() {
  const s = state.cfg?.session || {};
  const inp = h('input', { type: 'text', class: 'mono', placeholder: 'Paste session token or Cookie value (e.g. oh.session_token=...)' });
  const statusEl = h('div', { class: 'muted', style: 'font-size:.86rem' },
    s.set ? `Current: ${s.masked} (${s.source || 'saved'})` : 'No session token set. Stored locally in data/session.txt and only sent to cum.st.');
  const back = h('div', { class: 'modal-back', onclick: (e) => { if (e.target === back) back.remove(); } },
    h('div', { class: 'modal' },
      h('div', { class: 'row spread' },
        h('h2', null, 'OnlyHaven Session Token'),
        h('button', { class: 'btn small ghost', type: 'button', onclick: () => back.remove() }, '✕')),
      h('div', { class: 'muted', style: 'font-size:.88rem' },
        'Log in to cum.st in your browser, open DevTools → Application/Storage → Cookies → cum.st, copy the value of the "oh.session_token" cookie (it may show as __Secure-oh.session_token), and paste it here — the value or the full name=value pair both work.'),
      statusEl,
      inp,
      h('div', { class: 'row spread' },
        s.set ? h('button', {
          class: 'btn small danger',
          type: 'button',
          onclick: async () => {
            const res = await api('/api/session', { method: 'POST', body: { session: '' } });
            state.cfg.session = res;
            updateSessionDot();
            toast('Session token cleared', 'ok');
            back.remove();
            if (location.hash.startsWith('#/bookmarks')) route();
          },
        }, 'Clear') : h('span'),
        h('div', { class: 'row' },
          h('button', { class: 'btn small ghost', type: 'button', onclick: () => back.remove() }, 'Cancel'),
          h('button', {
            class: 'btn small primary',
            type: 'button',
            onclick: async () => {
              const res = await api('/api/session', { method: 'POST', body: { session: inp.value.trim() } });
              state.cfg.session = res;
              updateSessionDot();
              toast(res.set ? 'Session token saved' : 'Session token cleared', 'ok');
              back.remove();
              if (location.hash.startsWith('#/bookmarks')) route();
            },
          }, 'Save'))),
    ));
  document.body.append(back);
  if (window.matchMedia('(hover: hover)').matches) inp.focus();
}

async function viewBookmarks(app) {
  const tok = ++state.token;
  state.bookmarks = await api('/api/bookmarks');
  if (tok !== state.token) return;
  const { creators, items } = state.bookmarks;
  const acctBox = h('div', { style: 'margin-bottom:24px' });

  async function pullAccount() {
    setKids(acctBox, loading('Pulling bookmarks from your OnlyHaven account…'));
    try {
      const data = await api('/api/account/bookmarks');
      if (tok !== state.token) return;
      const ac = data.creators || [];
      const ap = data.posts || [];
      const ad = data.dms || [];
      if (!ac.length && !ap.length && !ad.length) {
        setKids(acctBox, h('div', { class: 'notice' }, 'No account bookmarks returned.'));
        return;
      }
      setKids(acctBox,
        ac.length ? [h('h3', { style: 'margin:10px 0 8px' }, `Account Creators (${ac.length})`), h('div', { class: 'grid creators' }, ac.map(creatorCard))] : null,
        ap.length ? [h('h3', { style: 'margin:14px 0 8px' }, `Account Posts (${ap.length})`), h('div', { class: 'grid' }, ap.map((it) => itemCard(it)))] : null,
        ad.length ? [h('h3', { style: 'margin:14px 0 8px' }, `Account DMs (${ad.length})`), h('div', { class: 'grid' }, ad.map((it) => itemCard(it)))] : null,
      );
    } catch (e) {
      if (tok !== state.token) return;
      setKids(acctBox, errorPanel(e));
    }
  }

  const acctHead = h('div', { class: 'row spread', style: 'margin-bottom:10px' },
    h('h1', null, 'Account Bookmarks'),
    h('div', { class: 'row' },
      h('button', { class: 'btn small', type: 'button', onclick: openSessionModal }, state.cfg?.session?.set ? 'Update Session' : 'Set Session Token'),
      state.cfg?.session?.set ? h('button', { class: 'btn small primary', type: 'button', onclick: pullAccount }, 'Pull from Account') : null));

  setKids(app,
    acctHead,
    acctBox,
    h('h2', { style: 'margin:20px 0 8px' }, `Local Bookmarks — Creators (${creators.length})`),
    creators.length ? h('div', { class: 'grid creators' }, creators.map(creatorCard)) : h('div', { class: 'notice' }, 'No local bookmarked creators yet.'),
    h('h2', { style: 'margin:20px 0 8px' }, `Local Bookmarks — Posts & DMs (${items.length})`),
    items.length ? h('div', { class: 'grid' }, items.map((it) => itemCard({ ...it, fileCount: 0 }))) : h('div', { class: 'notice' }, 'No local bookmarked posts or DMs yet.'),
  );

  if (state.cfg?.session?.set) pullAccount();
  else setKids(acctBox, h('div', { class: 'notice' }, 'Set your OnlyHaven session token to pull bookmarks from your account.'));
}

async function viewLibrary(app, sp) {
  const tok = ++state.token;
  const rel = sp.get('path') || '';
  setKids(app, loading('Reading library…'));
  try {
    const data = await api(`/api/library?path=${enc(rel)}`);
    if (tok !== state.token) return;
    const parts = rel ? rel.split('/') : [];
    const crumbs = h('div', { class: 'row', style: 'margin-bottom:12px' },
      h('a', { href: '#/library' }, 'Library'),
      parts.map((part, i) => {
        const sub = parts.slice(0, i + 1).join('/');
        return [h('span', { class: 'faint' }, '/'), h('a', { href: `#/library?path=${enc(sub)}` }, part)];
      }));

    const rows = data.entries.map((e) => h('tr', null,
      h('td', null, e.dir
        ? h('a', { href: `#/library?path=${enc(e.path)}` }, `📁 ${e.name}`)
        : h('a', { href: `/api/library/file?path=${enc(e.path)}`, target: '_blank' }, e.name)),
      h('td', { class: 'muted' }, e.dir ? 'Folder' : fmtSize(e.size)),
      h('td', { class: 'muted' }, fmtWhen(e.mtime)),
      h('td', { class: 'row' },
        e.dir
          ? h('a', { class: 'btn small', href: `/api/library/zip?path=${enc(e.path)}` }, 'ZIP')
          : h('a', { class: 'btn small', href: `/api/library/file?path=${enc(e.path)}&dl=1` }, 'Download'),
        h('button', {
          class: 'btn small danger',
          type: 'button',
          onclick: async () => {
            await api(`/api/library?path=${enc(e.path)}`, { method: 'DELETE' });
            toast(`Deleted ${e.name}`, 'ok');
            viewLibrary(app, sp);
          },
        }, 'Delete')),
    ));

    setKids(app,
      h('div', { class: 'row spread', style: 'margin-bottom:12px' },
        h('h1', null, 'Library'),
        rel ? h('a', { class: 'btn small primary', href: `/api/library/zip?path=${enc(rel)}` }, 'Download Folder ZIP') : null),
      crumbs,
      data.entries.length
        ? h('div', { class: 'panel table-wrap' },
            h('table', { class: 'table' },
              h('thead', null, h('tr', null, h('th', null, 'Name'), h('th', null, 'Size'), h('th', null, 'Modified'), h('th', null, 'Actions'))),
              h('tbody', null, rows)))
        : h('div', { class: 'notice' }, 'This folder is empty.'),
    );
  } catch (e) {
    if (tok !== state.token) return;
    setKids(app, errorPanel(e));
  }
}

async function viewHash(app, sp) {
  const tok = ++state.token;
  const sha = sp.get('sha256') || '';
  const inp = h('input', { type: 'text', class: 'grow mono', value: sha, placeholder: 'Enter 64-char SHA-256 hex…' });
  const resBox = h('div', { style: 'margin-top:16px' });
  const form = h('form', {
    class: 'panel row',
    onsubmit: (e) => { e.preventDefault(); location.hash = `#/hash?sha256=${enc(inp.value.trim().toLowerCase())}`; },
  }, inp, h('button', { class: 'btn primary', type: 'submit' }, 'Lookup'));

  setKids(app, h('h1', { style: 'margin-bottom:14px' }, 'Media SHA-256 Lookup'), form, resBox);
  if (!sha) return;

  setKids(resBox, loading('Looking up hash…'));
  try {
    const data = await api(`/api/hash?sha256=${enc(sha)}`);
    if (tok !== state.token) return;
    const matches = data.matches || [];
    setKids(resBox, matches.length
      ? h('div', { class: 'panel table-wrap' },
          h('table', { class: 'table' },
            h('thead', null, h('tr', null, h('th', null, 'Kind'), h('th', null, 'Service'), h('th', null, 'Creator'), h('th', null, 'Item'))),
            h('tbody', null, matches.map((m) => h('tr', null,
              h('td', null, m.kind.toUpperCase()),
              h('td', null, m.service),
              h('td', null, h('a', { href: `#/creator/${enc(m.service)}/${enc(m.creatorId)}` }, m.creatorId)),
              h('td', null, h('a', { href: `#/${m.kind}/${enc(m.service)}/${enc(m.creatorId)}/${enc(m.ownerId)}` }, m.ownerId)),
            )))))
      : h('div', { class: 'notice' }, 'No matching post or DM found for this SHA-256.'));
  } catch (e) {
    if (tok !== state.token) return;
    setKids(resBox, errorPanel(e));
  }
}

async function viewApi(app) {
  const tok = ++state.token;
  setKids(app, h('h1', { style: 'margin-bottom:14px' }, 'OnlyHaven OpenAPI Spec Check'), loading('Fetching live /swagger/openapi.yaml…'));
  try {
    const data = await api('/api/spec-check');
    if (tok !== state.token) return;
    setKids(app,
      h('h1', { style: 'margin-bottom:14px' }, 'OnlyHaven OpenAPI Spec Check'),
      h('div', { class: 'panel', style: 'margin-bottom:14px' },
        h('div', null, h('strong', null, 'Spec URL: '), h('span', { class: 'mono' }, data.specUrl)),
        h('div', { class: 'muted' }, `Version ${data.version} · ${data.upstreamPaths} paths in upstream OpenAPI spec`)),
      h('div', { class: 'panel table-wrap' },
        h('table', { class: 'table' },
          h('thead', null, h('tr', null, h('th', null, 'Endpoint'), h('th', null, 'Path'), h('th', null, 'Status'))),
          h('tbody', null, data.endpoints.map((ep) => h('tr', null,
            h('td', null, ep.label),
            h('td', { class: 'mono' }, ep.path),
            h('td', null, h('span', { class: `pill ${ep.present ? 'ok' : ''}` }, ep.present ? 'matched' : 'missing')),
          ))))),
    );
  } catch (e) {
    if (tok !== state.token) return;
    setKids(app, h('h1', { style: 'margin-bottom:14px' }, 'OnlyHaven OpenAPI Spec Check'), errorPanel(e));
  }
}

// ---------------------------------------------------------------- header nav strip
/** Fade hint while the nav strip (narrow screens) still has links hidden off-screen. */
function updateNavFade() {
  const nav = $('#nav');
  nav.parentElement.classList.toggle('can-more', nav.scrollLeft + nav.clientWidth < nav.scrollWidth - 2);
}

/** Scroll the nav strip just enough to show the active link (it may live off-screen on phones). */
function revealActiveNav() {
  const nav = $('#nav');
  const active = $('#nav a.on');
  updateNavFade();
  if (!active || nav.scrollWidth <= nav.clientWidth) return;
  const r = active.getBoundingClientRect(), n = nav.getBoundingClientRect();
  if (r.left >= n.left + 8 && r.right <= n.right - 8) return;
  nav.scrollTo({ left: nav.scrollLeft + r.left - n.left - (n.width - r.width) / 2, behavior: 'smooth' });
}

// ---------------------------------------------------------------- router
async function route() {
  const raw = location.hash.slice(1) || '/';
  const [pathPart, queryPart] = raw.split('?');
  const sp = new URLSearchParams(queryPart || '');
  const segs = pathPart.split('/').filter(Boolean).map(decodeURIComponent);
  const app = $('#app');

  const navKey = segs[0] || 'creators';
  document.querySelectorAll('#nav a').forEach((a) => {
    a.classList.toggle('on', a.dataset.nav === navKey);
  });
  revealActiveNav();
  // Every view renders from its top; without this, a view change while scrolled down leaves the
  // user looking at the middle or end of the new page.
  window.scrollTo(0, 0);

  if (!segs.length) return viewCreators(app, sp);
  if (segs[0] === 'posts') return viewFeed(app, 'post', sp);
  if (segs[0] === 'dms') return viewFeed(app, 'dm', sp);
  if (segs[0] === 'tags') return viewTags(app, sp);
  if (segs[0] === 'bookmarks') return viewBookmarks(app);
  if (segs[0] === 'library') return viewLibrary(app, sp);
  if (segs[0] === 'hash') return viewHash(app, sp);
  if (segs[0] === 'api') return viewApi(app);
  if (segs[0] === 'creator' && segs[1] && segs[2]) return viewCreator(app, segs[1], segs[2], sp);
  if ((segs[0] === 'post' || segs[0] === 'dm') && segs[1] && segs[2] && segs[3]) return viewDetail(app, segs[0], segs[1], segs[2], segs[3]);
  setKids(app, h('div', { class: 'notice' }, 'Page not found.'));
}

async function boot() {
  $('#session-btn').addEventListener('click', openSessionModal);
  $('#dl-toggle').addEventListener('click', () => ($('#drawer').hidden ? openDrawer() : closeDrawer()));
  $('#dl-close').addEventListener('click', closeDrawer);
  $('#dl-clear').addEventListener('click', () => api('/api/jobs/clear', { method: 'POST' }).catch((e) => toast(e.message, 'err')));
  $('#nav').addEventListener('scroll', updateNavFade, { passive: true });
  window.addEventListener('resize', updateNavFade);
  window.addEventListener('hashchange', route);

  // Dismiss overlays: click outside the downloads drawer, or Escape for any overlay.
  document.addEventListener('click', (e) => {
    const drawer = $('#drawer');
    if (drawer.hidden || drawer.contains(e.target) || $('#dl-toggle').contains(e.target)) return;
    closeDrawer();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const overlay = $('.lightbox') || $('.modal-back') || ($('#drawer').hidden ? null : $('#drawer'));
    if (!overlay) return;
    if (overlay.id === 'drawer') closeDrawer(); else overlay.remove();
  });
  try {
    const [cfg, bm] = await Promise.all([api('/api/config'), api('/api/bookmarks')]);
    state.cfg = cfg;
    state.bookmarks = bm;
    updateSessionDot();
  } catch (e) { toast(e.message, 'err'); }
  connectEvents();
  route();
}

boot();
