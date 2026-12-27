/* AICDB Analog Hub — single-page catalog over aicdb-hub/2 component exports. Content blocks: blocks.js */
'use strict';

const STAGES = ['pre', 'partial', 'full'];
const STAGE_LABEL = { pre: 'Pre-PEX', partial: 'Partial post-PEX', full: 'Full post-PEX' };
const STAGE_SHORT = { pre: 'pre', partial: 'part', full: 'full' };
const GLOBAL_KEYS = ['tech', 'stage', 'fb', 'vdd', 'ver', 'q'];
const DEFAULTS = { tech: '', stage: 'full', fb: '1', vdd: '', ver: '', q: '', view: 'matrix', fam: '', sort: '', fig: '', page: '', mm: '', tm: '' };
const DEFAULT_THIN_GATE_VDD = { gf180mcuD: 3.3, sky130A: 1.8, ihp130: 1.2, icsprout55: 1.2, asap7: 0.7 };
const TOP_PAGES = new Set(['', 'home', 'hierarchy', 'summary']);
const isCompTab = (tab = S.tab) => Boolean(tab && !TOP_PAGES.has(tab));
const PAGE = 60;

let CAT = null;                 // data/catalog.json
let HIER_PRE = null;            // data/hierarchy.json (CI-precalculated optimized spline layouts)
let HOME_STORY = null;          // data/home_story.json (hierarchical Home scroll showcase data)
let homeStoryCleanup = null;    // teardown callback for Home scroll listeners / rAF
const COMPS = new Map();        // id -> component (loaded lazily)
let S = {};                     // current route state
let limit = PAGE;
let vddRangeMode = null;        // null until initialized from URL; false = single-point, true = dual-thumb range
let vddLastSpec = null;         // last S.vdd seen by renderGlobals
let vddPendingSpec = null;      // S.vdd target committed by our own slider (preserves range mode across drag)
let vddSplitDrag = null;        // { anchor, el } when dragging a stacked lo===hi thumb outward in either direction

const $ = (sel, el = document) => el.querySelector(sel);
const GLYPH_RE = /[\u2022\u2197\u2198\u21BA\u21BB\u21C9\u222E\u223F\u229E\u22A2\u22A3\u22EE\u22EF\u2300-\u23FF\u24D8\u2500-\u25FF\u2600-\u27BF\u27F3\u2913\u2B00-\u2BFF\uFE0E\uFE0F]|\p{Extended_Pictographic}/gu;
const LEADING_DIV_RE = /(^|[\n\r]\s*|\*\*|__|\[)\u00F7\s+/gu;
function cleanText(s) {
  const raw = String(s ?? '');
  const hit = raw.includes('/\u25A1') || LEADING_DIV_RE.test(raw) || GLYPH_RE.test(raw);
  LEADING_DIV_RE.lastIndex = 0;
  GLYPH_RE.lastIndex = 0;
  if (!hit) return raw;
  return raw
    .replace(/\/\u25A1/g, '/sq')
    .replace(LEADING_DIV_RE, '$1')
    .replace(GLYPH_RE, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/(\*\*|__|\[)\s+/g, '$1')
    .replace(/^[ \t]+|[ \t]+$/gm, '');
}
const esc = (s) => cleanText(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ------------------------------------------------------------------ formatting */
const PREFIX = [[1e12, 'T'], [1e9, 'G'], [1e6, 'M'], [1e3, 'k'], [1, ''], [1e-3, 'm'], [1e-6, 'µ'], [1e-9, 'n'], [1e-12, 'p'], [1e-15, 'f'], [1e-18, 'a']];
function num(v, digits = 3) {
  if (!isFinite(v)) return String(v);
  const a = Math.abs(v);
  if (Number.isInteger(v) && a < 1e15) return v.toLocaleString('en-US');
  if (a >= 10 ** Math.max(digits, 1)) return Math.round(v).toLocaleString('en-US');
  if (a >= 1e4) return (+v.toPrecision(digits)).toLocaleString('en-US', { maximumFractionDigits: 20 });
  if (a === 0) return '0';
  return String(+v.toPrecision(digits));
}
function fmt(v, m, withUnit = true) {
  if (v === null || v === undefined || (typeof v === 'number' && isNaN(v))) return '—';
  if (typeof v !== 'number') return esc(v);
  const unit = m?.unit || '';
  if (m?.si) {
    const a = Math.abs(v);
    let p = PREFIX.find(([f]) => a >= f * 0.9995) || PREFIX[PREFIX.length - 1];
    if (a === 0) p = [1, ''];
    return `${num(v / p[0], m.digits || 3)}${withUnit ? ` ${p[1]}${unit}` : p[1]}`;
  }
  return `${num(v, m?.digits || 3)}${withUnit && unit ? (unit === '%' || unit === '°' ? unit : ` ${unit}`) : ''}`;
}
const fmtV = (v) => (v === null || v === undefined ? '—' : `${num(v, 3)} V`);
const techLabel = (t) => (Array.isArray(t) ? t.map((x) => CAT.technologies?.[x] || x).filter(Boolean).join(' · ') : CAT.technologies?.[t] || t || '—');
const techShort = (t) => techLabel(t).replace(/\s*\([^)]*\)\s*/g, '');
const compTechs = (c, ds = c.designs) => {
  const order = Object.keys(CAT.technologies || {});
  const set = new Set((ds.length ? ds : c.designs).map((d) => d.technology || c.technology).filter(Boolean));
  if (!set.size && c.technology) set.add(c.technology);
  return [...set].sort((a, b) => (order.indexOf(a) + 1 || 99) - (order.indexOf(b) + 1 || 99));
};

/* ------------------------------------------------------------------ routing */
function parseHash() {
  const h = location.hash.replace(/^#\/?/, '');
  const [path, query = ''] = h.split('?');
  const parts = path.split('/').filter(Boolean).map(decodeURIComponent);
  const qp = new URLSearchParams(query);
  const st = { ...DEFAULTS, tab: parts[0] || '', design: parts.slice(1).join('/') || '', f: {}, tabs: {} };
  for (const [k, v] of qp) {
    if (k.startsWith('f.')) st.f[k.slice(2)] = v;
    else if (k.startsWith('t.')) st.tabs[k.slice(2)] = v;
    else st[k] = v;
  }
  if (!STAGES.includes(st.stage)) st.stage = DEFAULTS.stage;
  if (st.tab === 'aux-cml_ro') { st.tab = 'aux-ro'; if (!st.fam) st.fam = 'cml_ro'; }
  if (st.tab === 'aux-cml_dco_vco') { st.tab = 'aux-dco_vco'; if (!st.fam) st.fam = 'cml_dco_vco'; }
  return st;
}
function hashFor(st) {
  const qp = new URLSearchParams();
  for (const k of [...GLOBAL_KEYS, 'view', 'fam', 'sort', 'fig', 'page', 'mm', 'tm']) if (st[k] !== undefined && st[k] !== DEFAULTS[k]) qp.set(k, st[k]);
  for (const [k, v] of Object.entries(st.f || {})) if (v) qp.set(`f.${k}`, v);
  for (const [k, v] of Object.entries(st.tabs || {})) if (v !== undefined && v !== '') qp.set(`t.${k}`, v);
  const path = [st.tab, st.design].filter(Boolean).map(encodeURIComponent).join('/');
  const q = qp.toString();
  return `#/${path}${q ? `?${q}` : ''}`;
}
function go(patch, { keepLocal = true } = {}) {
  const next = { ...S, ...patch };
  if (!keepLocal) { next.view = S.view; next.fam = ''; next.sort = ''; next.f = {}; }
  const h = hashFor(next);
  if (h !== location.hash) location.hash = h; else render();
}
const tabHref = (tab, design = '', page = '') => {
  const st = { ...S, tab, design, page };
  if (tab !== S.tab) { st.fam = ''; st.sort = ''; st.f = {}; st.mm = ''; }
  st.fig = ''; st.tabs = {};
  return hashFor(st);
};

/* ------------------------------------------------------------------ data */
async function getJSON(url) {
  const r = await fetch(url, { cache: 'no-cache' });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.json();
}
async function getPack(url) {
  const immutable = /_pack_[0-9a-f]{16}\.bin$/.test(url);
  const r = await fetch(url, { cache: immutable ? 'force-cache' : 'no-cache' });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return new Response(r.body.pipeThrough(new DecompressionStream('gzip'))).json();
}
async function getGalleryPack(url) {
  const immutable = /_gpack_[0-9a-f]{16}\.bin$/.test(url);
  const r = await fetch(url, { cache: immutable ? 'force-cache' : 'no-cache' });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.arrayBuffer();
}
async function loadComp(id) {
  if (!COMPS.has(id)) {
    const c = await getJSON(`data/components/${id}.json`);
    c._metric = Object.fromEntries(c.metrics.map((m) => [m.key, m]));
    c._fam = Object.fromEntries((c.families || []).map((f) => [f.id, f]));
    c._axisLabel = {};
    for (const [ak, a] of Object.entries(c.axes || {})) {
      c._axisLabel[ak] = Object.fromEntries(a.values.map((v, i) => [v.id, { label: v.label, i }]));
    }
    c._packOf = {};
    (c.packs || []).forEach((pk, i) => (pk.files || pk).forEach((p) => { c._packOf[p] = pk.id ?? i; }));
    c.designs.forEach((d, i) => { d._i = i; });
    COMPS.set(id, c);
  }
  return COMPS.get(id);
}
const SHARD_ORIGIN = 'https://aicdb.github.io';
const SHARD_PREFIX = '/hub-gemini4-assets-1/';
const assetBase = (base) => {
  if (!base) return '';
  const local = location.hostname === '127.0.0.1' || location.hostname === 'localhost';
  if (local && base.startsWith(`${SHARD_ORIGIN}/`)) return base.slice(SHARD_ORIGIN.length);
  if (!local && location.hostname !== 'aicdb.github.io' && base.startsWith(SHARD_PREFIX)) {
    return SHARD_ORIGIN + base;
  }
  return base;
};
const asset = (c, p) => {
  if (!p) return '';
  if (c._packOf?.[p] !== undefined) return `#pack:${c.id}:${p}`;
  return assetBase(c.base) + p.split('/').map(encodeURIComponent).join('/');
};
const JSON_CACHE = new Map();
const BLOB_CACHE = new Map();
function normalizeSvgIntrinsic(svgText) {
  return svgText.replace(/<svg\b([^>]*)>/i, (full, attrs) => {
    let next = attrs.replace(/\bpreserveAspectRatio\s*=\s*["']\s*none\s*["']/i, 'preserveAspectRatio="xMidYMid meet"');
    const vb = next.match(/\bviewBox\s*=\s*["']\s*[+-]?[\d.eE+-]+[\s,]+[+-]?[\d.eE+-]+[\s,]+([\d.eE+-]+)[\s,]+([\d.eE+-]+)\s*["']/i);
    if (!vb) return `<svg${next}>`;
    const w = parseFloat(vb[1]), h = parseFloat(vb[2]);
    if (!(w > 0 && h > 0)) return `<svg${next}>`;
    const badW = !/\bwidth\s*=/i.test(next) || /\bwidth\s*=\s*["'][^"']*(%|auto)[^"']*["']/i.test(next);
    const badH = !/\bheight\s*=/i.test(next) || /\bheight\s*=\s*["'][^"']*(%|auto)[^"']*["']/i.test(next);
    if (badW) next = /\bwidth\s*=/i.test(next) ? next.replace(/\bwidth\s*=\s*["'][^"']*["']/i, `width="${w}"`) : `${next} width="${w}"`;
    if (badH) next = /\bheight\s*=/i.test(next) ? next.replace(/\bheight\s*=\s*["'][^"']*["']/i, `height="${h}"`) : `${next} height="${h}"`;
    return `<svg${next}>`;
  });
}
async function resolvePackBlob(cid, p) {
  const key = `${cid}:${p}`;
  if (BLOB_CACHE.has(key)) return BLOB_CACHE.get(key);
  const c = await loadComp(cid);
  const raw = await ctxFor(c).json(p);
  let blob;
  if (/\.webp$/i.test(p) && typeof raw === 'string') {
    const bin = atob(raw), u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    blob = new Blob([u8], { type: 'image/webp' });
  } else {
    const isSvg = /\.svg$/i.test(p);
    let text = typeof raw === 'string' ? raw : JSON.stringify(raw);
    if (isSvg) text = normalizeSvgIntrinsic(text);
    const type = isSvg ? 'image/svg+xml' : 'application/json';
    blob = new Blob([text], { type });
  }
  const url = URL.createObjectURL(blob);
  BLOB_CACHE.set(key, url);
  return url;
}
function hydratePacks(root = document) {
  if (!root?.querySelectorAll) return;
  const els = [...root.querySelectorAll('img[src^="#pack:"], a[href^="#pack:"]')];
  if (root.matches?.('img[src^="#pack:"], a[href^="#pack:"]')) els.unshift(root);
  els.forEach(async (el) => {
    const attr = el.tagName === 'IMG' ? 'src' : 'href';
    const val = el.getAttribute(attr);
    if (!val || !val.startsWith('#pack:')) return;
    const [, cid, ...rest] = val.split(':');
    const p = rest.join(':');
    if (el.tagName === 'A' && el.hasAttribute('download') && !el.getAttribute('download')) {
      el.setAttribute('download', p.split('/').pop());
    }
    try {
      const url = await resolvePackBlob(cid, p);
      if (el.getAttribute(attr) === val) el.setAttribute(attr, url);
    } catch (e) { /* ignore */ }
  });
}
if (typeof MutationObserver !== 'undefined') {
  new MutationObserver((muts) => {
    for (const m of muts) {
      if (m.type === 'attributes') hydratePacks(m.target);
      else for (const n of m.addedNodes) if (n.nodeType === 1) hydratePacks(n);
    }
  }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'href'] });
}
let plotlyP = null;
function loadPlotly() {
  if (window.Plotly) return Promise.resolve(window.Plotly);
  if (!plotlyP) plotlyP = new Promise((res, rej) => {
    const sc = document.createElement('script');
    sc.src = 'https://cdn.jsdelivr.net/npm/plotly.js-dist-min@2.35.2/plotly.min.js';
    sc.onload = () => res(window.Plotly);
    sc.onerror = () => { plotlyP = null; rej(new Error('could not load the plotting library')); };
    document.head.appendChild(sc);
  });
  return plotlyP;
}
/** add the current global options to an internal "#/comp/…" link that has none */
function keepGlobals(h) {
  if (!/^#\//.test(h)) return h;
  const [path, q = ''] = h.split('?');
  const qp = new URLSearchParams(q);
  for (const k of GLOBAL_KEYS) if (!qp.has(k) && S[k] !== undefined && S[k] !== DEFAULTS[k] && k !== 'q') qp.set(k, S[k]);
  const out = qp.toString();
  return `${path}${out ? `?${out}` : ''}`;
}
document.addEventListener('click', (e) => {
  const a = e.target.closest && e.target.closest('a[href^="#/"]');
  if (!a || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey) return;
  const h = keepGlobals(a.getAttribute('href'));
  if (h !== a.getAttribute('href')) { e.preventDefault(); location.hash = h; }
});
const repoUrl = (c, f) => {
  if (!f) return '#';
  const enc = f.split('/').map(encodeURIComponent).join('/');
  if ((location.hostname === '127.0.0.1' || location.hostname === 'localhost') && c.repo) {
    return `/local-raw/${c.repo.split('/').pop()}/docs/${enc}`;
  }
  return c.repo_raw ? c.repo_raw + enc : '#';
};
const thumbFor = (c, g, cell) => (g ? c.thumbs?.[`${g}|${cell || ''}`] || null : null);
/** context handed to Blocks.render: global options + URL resolvers for this component */
function ctxFor(c) {
  if (!c._ids) c._ids = new Set(c.designs.map((d) => d.id));
  const techVdds = {};
  for (const x of CAT.components) for (const r of x.rows) if (r[0] && r[1] != null) (techVdds[r[0]] ||= new Set()).add(String(r[1]));
  return {
    stage: S.stage, fb: S.fb === '1', vdd: S.vdd, tech: S.tech,
    thinGateVdd: thinGateMap(),
    compTech: c.technology || '',
    techs: Object.keys(CAT.technologies || {}),
    techVdds: Object.fromEntries(Object.entries(techVdds).map(([k, s]) => [k, [...s]])),
    vdds: [...new Set(CAT.components.flatMap((x) => x.rows.map((r) => r[1])).filter((v) => v != null).map(String))],
    src: (p) => asset(c, p),
    repo: (f) => repoUrl(c, f),
    thumb: (g, cell) => thumbFor(c, g, cell),
    json: (p) => {
      if (c._packOf?.[p] !== undefined) {
        const u = asset(c, `_pack_${c._packOf[p]}.bin`);
        if (!JSON_CACHE.has(u)) JSON_CACHE.set(u, getPack(u).catch((e) => { JSON_CACHE.delete(u); throw e; }));
        return JSON_CACHE.get(u).then((pk) => {
          if (!(p in pk)) throw new Error(`${p}: not found in pack`);
          return pk[p];
        });
      }
      const u = asset(c, p);
      if (!JSON_CACHE.has(u)) JSON_CACHE.set(u, getJSON(u).catch((e) => { JSON_CACHE.delete(u); throw e; }));
      return JSON_CACHE.get(u);
    },
    designHref: (id) => (c._ids.has(id) ? tabHref(c.id, id) : null),
    compDesignHref: (cid, did) => tabHref(cid, did),
    hydratePacks,
    plotly: loadPlotly,
    tabGet: (id) => (S.tabs?.[id] !== undefined ? S.tabs[id] : null),
    tabSet: (id, i) => { S.tabs = { ...(S.tabs || {}), [id]: String(i) }; history.replaceState(null, '', hashFor(S)); },
    keepGlobals,
  };
}

/* stage resolution: Full post-PEX > Partial post-PEX > Pre-PEX.
   Exact stage first, then nearest higher-fidelity stage, then (when "fill" is on) nearest earlier stage. */
function stageOrder(stage = S.stage, fb = S.fb === '1') {
  const idx = STAGES.indexOf(stage);
  const ord = [];
  for (let i = idx; i < STAGES.length; i++) ord.push(i);
  if (fb) for (let i = idx - 1; i >= 0; i--) ord.push(i);
  return ord;
}
function resolve(d, stage = S.stage, fb = S.fb === '1') {
  const idx = STAGES.indexOf(stage);
  for (const i of stageOrder(stage, fb)) {
    const r = d.results?.[STAGES[i]];
    if (r) return { r, st: STAGES[i], fallback: i < idx, higher: i > idx };
  }
  return null;
}
function resolveMask(mask, robustMask, verMask = mask, ord = stageOrder()) {
  for (let k = 0; k < ord.length; k++) {
    const i = ord[k];
    if (!(mask & (1 << i))) continue;
    for (let m = k; m < ord.length; m++) {
      const j = ord[m];
      if (verMask & (1 << j)) return { i, robust: !!(robustMask & (1 << j)), verdictStage: j };
    }
    return { i, robust: false };
  }
  return null;
}
const physOk = (d) => !!(d.physical?.drc && d.physical?.lvs);
/** metric value using stageOrder (exact -> higher-fidelity -> earlier fallback when "fill" is on) */
function mval(d, k, r = resolve(d)) {
  const idx = STAGES.indexOf(S.stage);
  if (r && r.r.metrics?.[k] != null) return { v: r.r.metrics[k], st: r.st, fb: r.fallback, higher: r.higher };
  for (const i of stageOrder(S.stage, S.fb === '1')) {
    const x = d.results?.[STAGES[i]]?.metrics?.[k];
    if (x != null) return { v: x, st: STAGES[i], fb: i < idx, higher: i > idx };
  }
  return null;
}
/** verification fields (robust / pvt / mc) using the same stageOrder */
function vinfo(d, r = resolve(d)) {
  const out = {};
  const ord = stageOrder(S.stage, S.fb === '1');
  for (const f of ['robust', 'pvt', 'mc']) {
    if (r && r.r[f] != null) { out[f] = r.r[f]; out[`${f}St`] = r.st; continue; }
    for (const i of ord) {
      const x = d.results?.[STAGES[i]]?.[f];
      if (x != null) { out[f] = x; out[`${f}St`] = STAGES[i]; break; }
    }
  }
  return out;
}
const stTag = (st) => (st && st !== S.stage ? ` <span class="vfb" title="from ${STAGE_LABEL[st]}">${STAGE_SHORT[st]}</span>` : '');
const fmtM = (d, m, r) => { const x = mval(d, m.key, r); return x ? `${fmt(x.v, m)}${x.st !== (r?.st || S.stage) ? stTag(x.st) : ''}` : '—'; };

/* global filters shared by every tab */
function thinGateMap() {
  return CAT?.thin_gate_vdd && Object.keys(CAT.thin_gate_vdd).length ? CAT.thin_gate_vdd : DEFAULT_THIN_GATE_VDD;
}
function passThinGate(v, tech) {
  if (v === null || v === undefined || v === '') return true;
  const cap = thinGateMap()[tech];
  if (cap === undefined || cap === null) return true;
  const nv = Number(v);
  return !Number.isNaN(nv) && nv <= Number(cap) + 1e-6;
}
function parseVddRange(spec) {
  if (!spec || spec === 'all') return null;
  const m = String(spec).trim().match(/^([0-9]+(?:\.[0-9]+)?)(?:-([0-9]+(?:\.[0-9]+)?))?$/);
  if (!m) return null;
  const a = Number(m[1]), b = m[2] !== undefined ? Number(m[2]) : a;
  if (Number.isNaN(a) || Number.isNaN(b)) return null;
  return { lo: Math.min(a, b), hi: Math.max(a, b) };
}
function passVddVal(v, spec, tech = '') {
  if (spec === 'all') return true;
  if (!spec) return passThinGate(v, tech);
  const rng = parseVddRange(spec);
  if (!rng) return true;
  if (v === null || v === undefined || v === '') return false;
  const nv = Number(v);
  return !Number.isNaN(nv) && nv >= rng.lo - 1e-6 && nv <= rng.hi + 1e-6;
}
function vddRangeIndices(spec, vdds) {
  if (!vdds.length) return [0, 0];
  const maxIdx = vdds.length - 1;
  const rng = parseVddRange(spec);
  if (!rng) return [0, maxIdx];
  const nearest = (val) => {
    let best = 0, bestD = Infinity;
    for (let i = 0; i < vdds.length; i++) {
      const d = Math.abs(vdds[i] - val);
      if (d < bestD) { bestD = d; best = i; }
    }
    return best;
  };
  let lo = nearest(rng.lo), hi = nearest(rng.hi);
  if (lo > hi) [lo, hi] = [hi, lo];
  return [lo, hi];
}
function formatVddSpec(loIdx, hiIdx, vdds) {
  if (!vdds.length || (loIdx <= 0 && hiIdx >= vdds.length - 1)) return 'all';
  return loIdx === hiIdx ? String(vdds[loIdx]) : `${vdds[loIdx]}-${vdds[hiIdx]}`;
}
function isVddRangeFilter(spec) {
  if (spec === 'all') return true;
  const rng = parseVddRange(spec);
  return !!(rng && rng.hi - rng.lo > 1e-6);
}
function passGlobalRowNoVdd(row) {
  const [tech, , , mask, phys, robust, verMask = mask] = row;
  if (CAT.technologies && tech && !(tech in CAT.technologies)) return false;
  if (S.tech && tech !== S.tech) return false;
  if (S.ver === 'clean' && !phys) return false;
  const r = resolveMask(mask, robust, verMask);
  if (!r) return false;
  if (S.ver === 'robust' && !r.robust) return false;
  return true;
}
function passGlobalNoVdd(c, d) {
  if (CAT.technologies && d.technology && !(d.technology in CAT.technologies)) return false;
  if (S.tech && d.technology !== S.tech) return false;
  if (S.ver === 'clean' && !physOk(d)) return false;
  const r = resolve(d);
  if (!r) return false;
  if (S.ver === 'robust' && !vinfo(d, r).robust) return false;
  if (S.q) {
    const t = designText(c, d);
    if (!S.q.toLowerCase().split(/\s+/).filter(Boolean).every((w) => t.includes(w))) return false;
  }
  return true;
}
function designText(c, d) {
  if (!d._txt) {
    const ax = Object.entries(d.axes || {}).map(([k, v]) => c._axisLabel[k]?.[v]?.label || v);
    d._txt = [d.id, d.title, ...(d.tags || []), ...ax, c.name, c.title, c.group || '', String(d.summary || '').replace(/[*_`#>|]/g, ' ')].join(' ').toLowerCase();
  }
  return d._txt;
}
function passGlobal(c, d) {
  if (CAT.technologies && d.technology && !(d.technology in CAT.technologies)) return false;
  if (S.tech && d.technology !== S.tech) return false;
  if (!passVddVal(d.vdd, S.vdd, d.technology || c.technology)) return false;
  if (S.ver === 'clean' && !physOk(d)) return false;
  if (S.ver === 'robust' && !vinfo(d).robust) return false;
  if (S.q) {
    const t = designText(c, d);
    if (!S.q.toLowerCase().split(/\s+/).filter(Boolean).every((w) => t.includes(w))) return false;
  }
  return true;
}

/* ------------------------------------------------------------------ globals bar */
function segButtons(el, opts, cur, key) {
  el.innerHTML = opts.map(([v, l, title, dim]) => `<button type="button" data-v="${esc(v)}" class="${v === cur ? 'on' : ''}${dim ? ' dim' : ''}"${title ? ` title="${esc(title)}"` : ''}>${l}</button>`).join('');
  el.onclick = (e) => { const b = e.target.closest('button'); if (b) go({ [key]: b.dataset.v }); };
}
function renderGlobals() {
  const techs = [...new Set(CAT.components.flatMap((c) => c.rows.map((r) => r[0])))].filter(Boolean).sort();
  const sel = $('#g-tech');
  sel.innerHTML = `<option value="">All technologies</option>` + techs.map((t) => `<option value="${esc(t)}">${esc(techLabel(t))}</option>`).join('');
  sel.value = S.tech;
  sel.onchange = () => go({ tech: sel.value });

  const scope = isCompTab(S.tab) ? CAT.components.filter((c) => c.id === S.tab) : CAT.components;
  const exactPresent = STAGES.map((_, i) => scope.some((c) => c.rows.some((r) => r[3] & (1 << i))));
  const present = STAGES.map((_, i) => scope.some((c) => c.rows.some((r) => (r[3] >> i) !== 0)));
  const STAGE_TIP = {
    pre: 'Schematic simulation, ideal wiring (post-PEX results also satisfy Pre-PEX)',
    partial: 'Part of the layout extracted, rest ideal (Full post-PEX also satisfies Partial)',
    full: 'Complete layout extracted and simulated',
  };
  segButtons($('#g-stage'), STAGES.map((s, i) => [s, STAGE_LABEL[s],
    `${STAGE_TIP[s]}${!present[i] ? ` — no design in ${isCompTab(S.tab) ? 'this tab' : 'the hub'} has results at this stage or higher` : !exactPresent[i] ? ' — shown via higher-fidelity post-PEX results' : ''}`, !present[i]]), S.stage, 'stage');
  const fb = $('#g-fb');
  fb.checked = S.fb === '1';
  fb.onchange = () => go({ fb: fb.checked ? '1' : '0' });

  // VDD selector: unchecked = single-point (0=Thin-gate, 1..N=vdds), checked = dual-thumb range (0..N-1=vdds, full span=All)
  const used = new Map();
  for (const c of CAT.components) for (const v of new Set(c.rows.map((r) => r[1]))) if (v !== null) used.set(v, (used.get(v) || 0) + 1);
  const vdds = [...used.keys()].sort((a, b) => a - b);
  const commonSet = new Set(vdds.filter((v) => used.get(v) >= 2 || CAT.components.length < 2));
  const validVals = [];
  let validThinGate = false;
  for (const c of scope) {
    const loaded = S.q ? COMPS.get(c.id) : null;
    if (loaded) {
      for (const d of loaded.designs) {
        if (!passGlobalNoVdd(loaded, d)) continue;
        if (d.vdd != null) validVals.push(Number(d.vdd));
        if (passThinGate(d.vdd, d.technology || loaded.technology)) validThinGate = true;
      }
    } else {
      for (const r of c.rows) {
        if (!passGlobalRowNoVdd(r)) continue;
        if (r[1] != null) validVals.push(Number(r[1]));
        if (passThinGate(r[1], r[0])) validThinGate = true;
      }
    }
  }
  const hasVdd = (v) => validVals.some((x) => Math.abs(x - v) <= 1e-6);
  const maxIdx = Math.max(0, vdds.length - 1);
  const maxPt = vdds.length;

  const isRangeSpec = isVddRangeFilter(S.vdd);
  if (vddRangeMode === null) {
    vddRangeMode = isRangeSpec;
  } else if (S.vdd !== vddLastSpec) {
    if (isRangeSpec) vddRangeMode = true;
    else if (vddPendingSpec !== S.vdd) vddRangeMode = false;
  }
  vddPendingSpec = null;
  vddLastSpec = S.vdd;

  const sliderEl = $('#g-vdd-slider');
  const fillEl = $('#g-vdd-fill');
  const ptEl = $('#g-vdd-pt');
  const loEl = $('#g-vdd-lo');
  const hiEl = $('#g-vdd-hi');
  const rngEl = $('#g-vdd-rng');
  const valEl = $('#g-vdd-val');
  const ticksEl = $('#g-vdd-ticks');
  const labelsEl = $('#g-vdd-labels');

  rngEl.checked = vddRangeMode;
  rngEl.disabled = vdds.length <= 1;
  sliderEl.classList.toggle('ranged', vddRangeMode);
  ptEl.hidden = vddRangeMode;
  loEl.hidden = !vddRangeMode;
  hiEl.hidden = !vddRangeMode;

  let [loIdx, hiIdx] = vddRangeIndices(S.vdd, vdds);
  const parsedRng = parseVddRange(S.vdd);
  let ptIdx = parsedRng && vdds.length ? loIdx + 1 : 0;

  if (ptEl.max !== String(maxPt)) { ptEl.min = '0'; ptEl.max = String(maxPt); ptEl.step = '1'; }
  if (loEl.max !== String(maxIdx)) {
    loEl.min = '0'; loEl.max = String(maxIdx); loEl.step = '1';
    hiEl.min = '0'; hiEl.max = String(maxIdx); hiEl.step = '1';
  }
  ptEl.disabled = vdds.length === 0;
  loEl.disabled = vdds.length <= 1;
  hiEl.disabled = vdds.length <= 1;
  if (ptEl.value !== String(ptIdx)) ptEl.value = String(ptIdx);
  if (!vddSplitDrag) {
    if (loEl.value !== String(loIdx)) loEl.value = String(loIdx);
    if (hiEl.value !== String(hiIdx)) hiEl.value = String(hiIdx);
  }

  // Pick well-spaced non-overlapping tick labels (endpoints + highest-usage key standard voltages)
  const nMax = vddRangeMode ? maxIdx : maxPt;
  const labelIdxs = [];
  const keyStd = new Set([0.5, 0.7, 0.9, 1.0, 1.2, 1.8, 2.5, 3.3, 5, 6]);
  if (nMax === 0) {
    labelIdxs.push(0);
  } else {
    const picked = [0, nMax];
    const minGap = 0.17;
    const minGapFirst = vddRangeMode ? 0.17 : 0.34; // extra clearance for "Thin-gate" label at stop 0
    const cands = [];
    for (let s = 1; s < nMax; s++) {
      const v = vdds[vddRangeMode ? s : s - 1];
      cands.push([s, (used.get(v) || 0) * 10 + (keyStd.has(v) ? 5 : 0)]);
    }
    cands.sort((a, b) => b[1] - a[1] || a[0] - b[0]);
    for (const [s] of cands) {
      const f = s / nMax;
      if (picked.every((p) => Math.abs(f - p / nMax) >= (p === 0 ? minGapFirst : minGap))) picked.push(s);
    }
    picked.sort((a, b) => a - b);
    labelIdxs.push(...picked);
  }
  const validStops = Array.from({ length: nMax + 1 }, (_, s) => {
    if (!vddRangeMode && s === 0) return validThinGate;
    const v = vdds[vddRangeMode ? s : s - 1];
    return v !== undefined && hasVdd(v);
  });
  const validSig = validStops.map((b) => (b ? '1' : '0')).join('');
  const tickSig = `${vddRangeMode ? 'R' : 'P'}|${vdds.join(',')}|${labelIdxs.join(',')}|${validSig}`;
  if (ticksEl.dataset.sig !== tickSig) {
    ticksEl.dataset.sig = tickSig;
    const labelSet = new Set(labelIdxs);
    ticksEl.innerHTML = Array.from({ length: nMax + 1 }, (_, s) => {
      const pct = nMax > 0 ? (100 * s) / nMax : 0;
      const v = vddRangeMode ? vdds[s] : (s === 0 ? null : vdds[s - 1]);
      const maj = s === 0 || s === nMax || (v !== null && commonSet.has(v)) || labelSet.has(s);
      const valid = validStops[s];
      const cls = [maj ? 'maj' : '', valid ? 'valid' : 'dim'].filter(Boolean).join(' ');
      return `<i${cls ? ` class="${cls}"` : ''} style="left:${pct.toFixed(2)}%"></i>`;
    }).join('');
    labelsEl.innerHTML = labelIdxs.map((s) => {
      const pct = nMax > 0 ? (100 * s) / nMax : 0;
      const pos = s === 0 ? 'first' : s === nMax ? 'last' : '';
      const txt = !vddRangeMode && s === 0 ? 'Thin-gate' : String(vdds[vddRangeMode ? s : s - 1]);
      const cls = [pos, validStops[s] ? 'valid' : 'dim'].filter(Boolean).join(' ');
      return `<span data-i="${s}"${cls ? ` class="${cls}"` : ''} style="left:${pct.toFixed(2)}%">${esc(txt)}</span>`;
    }).join('');
  }

  const paintSingle = (idx) => {
    const active = idx > 0 && idx <= vdds.length;
    const txt = active ? `${vdds[idx - 1]}V` : 'Thin-gate';
    valEl.innerHTML = `V<sub>DD</sub>: <b>${esc(txt)}</b>`;
    valEl.classList.toggle('active', active);
    sliderEl.classList.toggle('active', active);
    sliderEl.classList.remove('lo-top');
    ptEl.setAttribute('aria-valuetext', active ? `${vdds[idx - 1]} V` : 'Thin-gate');
    ptEl.title = `VDD: ${active ? `${vdds[idx - 1]} V` : 'Thin-gate (per-PDK thin-gate cutoff)'}`;
    ticksEl.querySelectorAll('i').forEach((el, s) => {
      el.classList.toggle('on', active && s === idx);
      el.classList.remove('in');
    });
    labelsEl.querySelectorAll('span').forEach((el) => {
      const s = parseInt(el.dataset.i, 10);
      el.classList.toggle('on', active && s === idx);
      el.classList.remove('in');
      el.classList.toggle('out', active && s !== idx);
    });
  };
  const paintRange = (lo, hi) => {
    const isFull = !vdds.length || (lo <= 0 && hi >= maxIdx);
    const active = !isFull;
    const txt = isFull ? 'All' : lo === hi ? `${vdds[lo]}V` : `${vdds[lo]}–${vdds[hi]}V`;
    const loPct = maxIdx > 0 ? (100 * lo) / maxIdx : 0;
    const hiPct = maxIdx > 0 ? (100 * hi) / maxIdx : 100;
    valEl.innerHTML = `V<sub>DD</sub>: <b>${esc(txt)}</b>`;
    valEl.classList.toggle('active', active);
    sliderEl.classList.toggle('active', active);
    sliderEl.classList.toggle('lo-top', lo === hi && lo > maxIdx / 2);
    fillEl.style.left = `${loPct.toFixed(2)}%`;
    fillEl.style.width = `${Math.max(0, hiPct - loPct).toFixed(2)}%`;
    loEl.setAttribute('aria-valuetext', vdds.length ? `${vdds[lo]} V` : 'All');
    hiEl.setAttribute('aria-valuetext', vdds.length ? `${vdds[hi]} V` : 'All');
    loEl.title = `Min VDD: ${vdds.length ? `${vdds[lo]} V` : 'All'}`;
    hiEl.title = `Max VDD: ${vdds.length ? `${vdds[hi]} V` : 'All'}`;
    ticksEl.querySelectorAll('i').forEach((el, i) => {
      el.classList.toggle('on', active && (i === lo || i === hi));
      el.classList.toggle('in', active && i > lo && i < hi);
    });
    labelsEl.querySelectorAll('span').forEach((el) => {
      const i = parseInt(el.dataset.i, 10);
      el.classList.toggle('on', active && (i === lo || i === hi));
      el.classList.toggle('in', active && i > lo && i < hi);
      el.classList.toggle('out', active && (i < lo || i > hi));
    });
  };
  if (vddRangeMode) paintRange(loIdx, hiIdx); else paintSingle(ptIdx);

  const commitSingle = (idx) => {
    ptIdx = Math.max(0, Math.min(maxPt, idx));
    ptEl.value = String(ptIdx);
    paintSingle(ptIdx);
    const nextV = ptIdx > 0 ? String(vdds[ptIdx - 1]) : '';
    if (nextV !== S.vdd) {
      vddPendingSpec = nextV;
      go({ vdd: nextV });
    }
  };
  const commitRange = (lo, hi, syncInputs = true) => {
    loIdx = lo; hiIdx = hi;
    if (syncInputs) {
      loEl.value = String(lo);
      hiEl.value = String(hi);
    }
    paintRange(lo, hi);
    const nextV = formatVddSpec(lo, hi, vdds);
    if (nextV !== S.vdd) {
      vddPendingSpec = nextV;
      go({ vdd: nextV });
    }
  };
  const finishSplitDrag = () => {
    if (!vddSplitDrag) return;
    vddSplitDrag = null;
    loEl.value = String(loIdx);
    hiEl.value = String(hiIdx);
  };
  const onPt = () => commitSingle(parseInt(ptEl.value, 10) || 0);
  const onLo = (ev) => {
    const raw = Math.max(0, Math.min(maxIdx, parseInt(loEl.value, 10) || 0));
    if (vddSplitDrag && vddSplitDrag.el === loEl) {
      const a = vddSplitDrag.anchor;
      hiEl.value = String(a);
      commitRange(Math.min(raw, a), Math.max(raw, a), false);
      if (ev.type === 'change') finishSplitDrag();
      return;
    }
    vddSplitDrag = null;
    if (loIdx === hiIdx && raw > hiIdx && ev.type === 'input') {
      vddSplitDrag = { anchor: hiIdx, el: loEl };
      hiEl.value = String(hiIdx);
      commitRange(hiIdx, raw, false);
      return;
    }
    commitRange(Math.min(raw, hiIdx), hiIdx);
  };
  const onHi = (ev) => {
    const raw = Math.max(0, Math.min(maxIdx, parseInt(hiEl.value, 10) || 0));
    if (vddSplitDrag && vddSplitDrag.el === hiEl) {
      const a = vddSplitDrag.anchor;
      loEl.value = String(a);
      commitRange(Math.min(raw, a), Math.max(raw, a), false);
      if (ev.type === 'change') finishSplitDrag();
      return;
    }
    vddSplitDrag = null;
    if (loIdx === hiIdx && raw < loIdx && ev.type === 'input') {
      vddSplitDrag = { anchor: loIdx, el: hiEl };
      loEl.value = String(loIdx);
      commitRange(raw, loIdx, false);
      return;
    }
    commitRange(loIdx, Math.max(raw, loIdx));
  };
  ptEl.oninput = onPt;
  ptEl.onchange = onPt;
  loEl.oninput = onLo;
  loEl.onchange = onLo;
  loEl.onpointerup = finishSplitDrag;
  loEl.onblur = finishSplitDrag;
  hiEl.oninput = onHi;
  hiEl.onchange = onHi;
  hiEl.onpointerup = finishSplitDrag;
  hiEl.onblur = finishSplitDrag;
  sliderEl.onpointerdown = (e) => {
    if (!vddRangeMode) {
      if (vdds.length === 0 || e.target === ptEl) return;
      const rect = sliderEl.getBoundingClientRect();
      const span = Math.max(1, rect.width - 12);
      const frac = Math.max(0, Math.min(1, (e.clientX - rect.left - 6) / span));
      commitSingle(Math.round(frac * maxPt));
      return;
    }
    if (vdds.length <= 1 || e.target === loEl || e.target === hiEl) return;
    const rect = sliderEl.getBoundingClientRect();
    const span = Math.max(1, rect.width - 12);
    const frac = Math.max(0, Math.min(1, (e.clientX - rect.left - 6) / span));
    const idx = Math.round(frac * maxIdx);
    const dLo = Math.abs(idx - loIdx), dHi = Math.abs(idx - hiIdx);
    if (idx < loIdx || (idx <= hiIdx && dLo < dHi) || (dLo === dHi && idx < loIdx)) {
      commitRange(Math.min(idx, hiIdx), hiIdx);
    } else {
      commitRange(loIdx, Math.max(idx, loIdx));
    }
  };
  rngEl.onchange = () => {
    vddSplitDrag = null;
    vddRangeMode = rngEl.checked;
    if (vddRangeMode) {
      if (!S.vdd) {
        vddPendingSpec = 'all';
        go({ vdd: 'all' });
        return;
      }
    } else if (loIdx < hiIdx && S.vdd) {
      vddPendingSpec = '';
      go({ vdd: '' });
      return;
    }
    renderGlobals();
  };
  segButtons($('#g-ver'), [['', 'All'], ['clean', 'DRC+LVS', 'DRC and LVS clean layout'],
    ['robust', 'PVT-robust', "Meets the generator's PVT/MC criterion. Earlier verdicts are used only when enabled and no verdict is available at the selected or higher stages."]], S.ver, 'ver');

  const q = $('#g-q');
  if (document.activeElement !== q) q.value = S.q;
  q.oninput = debounce(() => go({ q: q.value.trim() }), 250);
}
function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }

/** the one design count used everywhere (nav badges, overview cards, hierarchy nodes) */
const shownRows = (c) => c.rows.filter((r) => passVddVal(r[1], S.vdd, r[0]) && passGlobalRowNoVdd(r));
const HIER_EXPANDED_GROUPS = new Set(['Aux blocks']);
const HIER_MERGED_GROUPS = {
  'aux-dco_vco': 'DCOs & VCOs',
  'aux-ro': 'DCOs & VCOs',
  'cml-cells': 'DCOs & VCOs',
  'rf-pa': 'RF PAs',
  'hstx': 'RF PAs',
  'aux-tcap': 'Tunable R/C',
  'aux-tres': 'Tunable R/C',
  'aux-bm_iref': 'I/V Reference',
  'aux-vref_2t': 'I/V Reference',
};
const HIER_MERGED_LEAD = {
  'DCOs & VCOs': 'aux-dco_vco',
  'RF PAs': 'rf-pa',
  'Tunable R/C': 'aux-tcap',
  'I/V Reference': 'aux-bm_iref',
};
const isDemotedModule = (k) => k === 'g:SerDes Cores' || k.startsWith('serdes-core-');
const isDemotedBlock = (k) => k === 'ctle';
const hierNodeGroup = (c) => {
  if (!c) return null;
  if (HIER_MERGED_GROUPS[c.id]) return HIER_MERGED_GROUPS[c.id];
  return c.group && !HIER_EXPANDED_GROUPS.has(c.group) ? c.group : null;
};
const TIER_TITLES = { 3: 'Tier 3 · IP', 2: 'Tier 2 · Module', 1: 'Tier 1 · Building blocks' };
function catalogComponentTiers() {
  const comps = CAT.components || [];
  const byId = Object.fromEntries(comps.map((c) => [c.id, c]));
  const nKey = (id) => { const g = hierNodeGroup(byId[id]); return g ? `g:${g}` : id; };
  const keys = new Set(comps.map((c) => nKey(c.id)));
  const outs = new Map([...keys].map((k) => [k, new Set()]));
  for (const g of CAT.graph || []) {
    const a = nKey(g.from), b = nKey(g.to);
    if (a !== b && outs.has(a) && outs.has(b)) outs.get(a).add(b);
  }
  const lvl = new Map();
  const calc = (k, seen = new Set()) => {
    if (lvl.has(k)) return lvl.get(k);
    if (seen.has(k)) return 0;
    const nextSeen = new Set(seen);
    nextSeen.add(k);
    const ds = [...(outs.get(k) || [])];
    const v = ds.length ? 1 + Math.max(...ds.map((x) => calc(x, nextSeen))) : 0;
    lvl.set(k, v);
    return v;
  };
  for (const k of keys) calc(k);
  const tierOf = new Map();
  for (const c of comps) {
    const k = nKey(c.id);
    const tv = isDemotedBlock(k) ? 0 : Math.min(isDemotedModule(k) ? 1 : 2, lvl.get(k) || 0);
    tierOf.set(c.id, tv + 1);
  }
  return tierOf;
}
function renderTabs() {
  const tabsEl = $('#tabs');
  const counts = Object.fromEntries(CAT.components.map((c) => [c.id, shownRows(c).length]));
  if (!tabsEl.dataset.built) {
    const pageLinks = [
      `<a data-tab="" href="${tabHref('')}">Home</a>`,
      `<a data-tab="hierarchy" href="${tabHref('hierarchy')}">Hierarchy</a>`,
      `<a data-tab="summary" href="${tabHref('summary')}">Summary</a>`,
    ].join('');
    const tierOf = catalogComponentTiers();
    const byTier = new Map();
    for (const c of CAT.components) {
      const tn = tierOf.get(c.id) || 1;
      if (!byTier.has(tn)) byTier.set(tn, []);
      byTier.get(tn).push(c);
    }
    const tierNums = [...byTier.keys()].sort((a, b) => b - a);
    const renderTierLinks = (list) => {
      const ungrouped = list.filter((c) => !c.group);
      const grouped = list.filter((c) => c.group);
      return [...ungrouped, ...grouped].map((c) => {
        const nw = Math.max(1, String(c.rows.length).length);
        return `<a data-tab="${esc(c.id)}" href="${tabHref(c.id)}">${esc(c.name)}<span class="n" data-cid="${esc(c.id)}" style="width:calc(${nw}ch + 1px)">${counts[c.id]}</span></a>`;
      }).join('');
    };
    const tierRows = tierNums.map((tn) => {
      const lbl = `<span class="ttier-lbl" title="${esc(TIER_TITLES[tn] || `Tier ${tn}`)}">TIER ${tn}</span>`;
      return `<div class="ttier ttier-comp">${lbl}${renderTierLinks(byTier.get(tn))}</div>`;
    }).join('');
    tabsEl.innerHTML =
      `<div class="ttier ttier-top">${pageLinks}<span class="nav-hier-hint"><span class="nav-sep" aria-hidden="true">|</span><span class="nav-hint">Click a block to see the details</span></span></div>` +
      `<div class="nav-expand"><div class="nav-expand-inner">${tierRows}</div></div>`;
    tabsEl.dataset.built = '1';
  }
  const activeTab = S.tab || '';
  const expanded = Boolean(S.tab && S.tab !== 'hierarchy');
  tabsEl.classList.toggle('is-expanded', expanded);
  tabsEl.classList.toggle('is-hier', S.tab === 'hierarchy');
  tabsEl.querySelectorAll('a[data-tab]').forEach((a) => {
    const id = a.dataset.tab;
    a.classList.toggle('on', id === activeTab);
    a.setAttribute('href', tabHref(id));
  });
  tabsEl.querySelectorAll('span.n[data-cid]').forEach((sp) => {
    const v = String(counts[sp.dataset.cid] ?? 0);
    if (sp.textContent !== v) sp.textContent = v;
  });
}


/* ------------------------------------------------------------------ block hierarchy (overview) */
/* Layered stack: one full-width band per tier (systems … building blocks) above the foundation tier, the
   technology libraries (PDK PCells, standard cells) drawn as a platform. An arrow A → B means "A is built
   from B". Connectors are smooth flowing splines that leave and enter vertically on ports spread along the
   boxes, weave through free gaps when skipping a tier, and merge tangentially per provider into progressively
   widening organic rivers. Pointing at or focusing a block traces its links and spells them out in the caption
   under the drawing. */
const HIER = { ctx: null, font: '', avail: 0, info: new Map(), hint: '', quiet: false };
const HIER_SUB_FONT = "'Inter', 'IBM Plex Sans', 'Roboto', 'Segoe UI', system-ui, sans-serif";
/** Deterministic dual 32-bit FNV-1a hash matching tools/hierarchy_opt.py:sig_hash */
function hierSigHash(sig) {
  const b = new TextEncoder().encode(sig);
  let h1 = 0x811c9dc5 >>> 0, h2 = 0x050c5d1f >>> 0;
  for (let i = 0; i < b.length; i++) {
    const c = b[i];
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + 17), 0x01000193) >>> 0;
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}
const HIER_FIXED_WIDTH = 1354;
/** Fixed desktop width for the block hierarchy so narrow mobile viewports scroll horizontally without weird redraws */
function hierAvail() {
  return HIER_FIXED_WIDTH;
}
/** rendered text width (px) in the page font (or an explicit font/tracking), so boxes are sized before the SVG exists */
function hierTextW(s, px, wt = 400, font = null, lsEm = 0) {
  if (!HIER.ctx) { HIER.ctx = document.createElement('canvas').getContext('2d'); HIER.font = getComputedStyle(document.body).fontFamily; }
  HIER.ctx.font = `${wt} ${px}px ${font || HIER.font}`;
  const str = String(s);
  return HIER.ctx.measureText(str).width + (lsEm && str.length > 1 ? (str.length - 1) * px * lsEm : 0);
}
const hierSubTextW = (s, px) => hierTextW(s, px, 500, HIER_SUB_FONT, 0.01);
function hierFit(s, px, wt, max, font = null, lsEm = 0) {
  s = String(s);
  if (hierTextW(s, px, wt, font, lsEm) <= max) return s;
  while (s.length > 1 && hierTextW(`${s}…`, px, wt, font, lsEm) > max) s = s.slice(0, -1);
  return `${s.trimEnd()}…`;
}
function hierWrap(s, px, wt, max, lines = 2) {
  // words; one too long for a line breaks at its camel-case humps / digits, as a last resort anywhere
  const parts = [];
  for (const w of String(s).split(/\s+/).filter(Boolean)) {
    if (hierTextW(w, px, wt) <= max) { parts.push([w, ' ']); continue; }
    w.replace(/([a-z])(?=[A-Z0-9])|([A-Za-z])(?=[0-9])/g, '$1$2\u0000').split('\u0000').forEach((p, i) => {
      for (let q = p; q;) {
        let k = q.length;
        while (k > 1 && hierTextW(q.slice(0, k), px, wt) > max) k--;
        parts.push([q.slice(0, k), i || q !== p ? '' : ' ']);
        q = q.slice(k);
      }
    });
  }
  const out = [];
  let cur = '';
  for (const [w, sp] of parts) {
    const t = cur ? `${cur}${sp}${w}` : w;
    if (!cur || hierTextW(t, px, wt) <= max) cur = t; else { out.push(cur); cur = w; }
  }
  if (cur) out.push(cur);
  if (out.length > lines) out.splice(lines - 1, out.length, out.slice(lines - 1).join(' '));
  return out.map((l) => hierFit(l, px, wt, max));
}
/** narrowest width (4 px steps) at which s wraps onto `lines` lines between whole words without being cut */
function hierWrapW(s, px, wt, lines) {
  const full = Math.ceil(hierTextW(s, px, wt)), word = Math.max(...String(s).split(/\s+/).map((w) => Math.ceil(hierTextW(w, px, wt))));
  for (let w = Math.max(word, Math.ceil(full / lines)); w < full; w += 4) if (!hierWrap(s, px, wt, w, lines).some((l) => l.endsWith('…'))) return w;
  return full;
}
/** span of a horizontal run in an inter-tier gap. A run has upper legs (ups: x where it comes down from the tier
    above) and lower legs (downs: x where it continues to the tier below); a trunk shared by several links is one
    run with several upper legs. s.src / s.dst: the block of each upper / lower leg (none for a pass-through),
    s.from / s.to: the blocks the run leaves from / goes into */
function hierSpan(s) {
  const all = s.ups.concat(s.downs);
  s.lo = Math.min(...all); s.hi = Math.max(...all);
  s.u = s.ups.reduce((x, y) => x + y, 0) / s.ups.length; s.d = s.downs.reduce((x, y) => x + y, 0) / s.downs.length;
  return s;
}
const hierNear = (a, b, m) => a.lo < b.hi + m && b.lo < a.hi + m;
/** crossings when run a lies on a track above run b: b's upper legs / a's lower legs cut through the other run.
    Cutting a leg of the block the run itself leaves from (or goes into) counts double: next to the box it reads as
    a bus joining those ports. An arriving leg right beside a departing one costs extra (they read as one line). */
function hierRunCost(a, b) {
  if (!hierNear(a, b, 2)) return 0;
  const inside = (x, s) => x > s.lo + 0.5 && x < s.hi - 0.5;
  let c = 0;
  for (const x of b.ups) if (inside(x, a)) c += a.from?.has(b.src?.get(x)) ? 2 : 1;
  for (const x of a.downs) { if (inside(x, b)) c += b.to?.has(a.dst?.get(x)) ? 2 : 1; for (const y of b.ups) if (Math.abs(x - y) < 10) c += 3; }
  return c;
}
/** order the horizontal runs of one inter-tier gap so few connectors cross, then pack them on tracks.
    Sets s.lv on every run that moves sideways, segs.cost (the crossings), and returns the number of tracks. */
function hierTracks(segs) {
  segs.forEach(hierSpan);
  const T = segs.filter((s) => s.hi - s.lo > 0.5);
  const near = hierNear, cost = hierRunCost;
  const total = (o) => { let c = 0; for (let i = 0; i < o.length; i++) for (let j = i + 1; j < o.length; j++) c += cost(o[i], o[j]); return c; };
  const improve = (ord) => {
    for (let it = 0, moved = true; moved && it < 40; it++) {
      moved = false;
      for (let i = 0; i < ord.length; i++) {
        const s = ord[i], rest = ord.slice(0, i).concat(ord.slice(i + 1));
        let c = rest.reduce((t, r) => t + cost(s, r), 0), cur = c, best = 0, bestC = c;
        for (let p = 1; p <= rest.length; p++) {
          c += cost(rest[p - 1], s) - cost(s, rest[p - 1]);
          if (p === i) cur = c;
          if (c < bestC) { bestC = c; best = p; }
        }
        if (bestC < cur) { rest.splice(best, 0, s); ord.splice(0, ord.length, ...rest); moved = true; }
      }
    }
    return ord;
  };
  // a few deterministic starts (local search alone can stall), keep the order with the fewest crossings
  let seed = 7;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  const dir = (s) => (s.d > s.u ? -s.u : s.u - 1e6);
  const starts = [(a, b) => dir(a) - dir(b), (a, b) => a.u - b.u, (a, b) => b.u - a.u, (a, b) => a.d - b.d, (a, b) => b.d - a.d,
    (a, b) => (a.hi - a.lo) - (b.hi - b.lo)].map((f) => T.slice().sort(f));
  for (let k = 0; k < 8; k++) starts.push(T.map((x) => [rnd(), x]).sort((a, b) => a[0] - b[0]).map((x) => x[1]));
  // pack: a run takes the first track below every earlier run it overlaps (28 px apart, so runs never read as one line)
  const pack = (o) => { o.forEach((s, i) => { s.lv = 0; for (let j = 0; j < i; j++) if (near(o[j], s, 28)) s.lv = Math.max(s.lv, o[j].lv + 1); }); return o.length ? 1 + Math.max(...o.map((s) => s.lv)) : 0; };
  let ord = [], score = Infinity;
  for (const st of starts) { const o = improve(st), sc = total(o) * 100 + pack(o); if (sc < score) { score = sc; ord = o; } }
  segs.cost = total(ord);
  return pack(ord);
}

function hierarchyHtml() {
  const FD = (CAT.foundations || []).filter((f) => f && f.id);
  if (!(CAT.graph || []).length && !FD.length) return '';
  const comps = CAT.components;
  const byId = Object.fromEntries(comps.map((c) => [c.id, c]));
  const nodeKey = (id) => { const g = hierNodeGroup(byId[id]); return g ? `g:${g}` : id; };
  const fmtN = (v) => v.toLocaleString('en-US');
  const plural = (n, w, pl = `${w}s`) => `${fmtN(n)} ${n === 1 ? w : pl}`;
  const and = (a) => (a.length < 3 ? a.join(' and ') : `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}`);
  const cut = (s, n) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
  const names = (ids) => ids.map((id) => byId[id]?.name || id);
  const f1 = (v) => +v.toFixed(1);

  /* ---- model: component nodes (a group collapses into one), "built from" edges, foundation tier */
  const allTechs = Object.keys(CAT.technologies || {});
  const shownById = new Map(comps.map((c) => [c.id, shownRows(c)]));
  const N = new Map();
  comps.forEach((c, i) => {
    if (!shownById.get(c.id).length) return;
    const k = nodeKey(c.id);
    const g = hierNodeGroup(c);
    if (!N.has(k)) N.set(k, { key: k, kind: 'c', label: g || c.name, group: g, ids: [], ord: i });
    N.get(k).ids.push(c.id);
  });
  if (!N.size) return '';
  for (const n of N.values()) {
    const lead = HIER_MERGED_LEAD[n.group];
    if (lead) {
      const li = n.ids.indexOf(lead);
      if (li > 0) { n.ids.splice(li, 1); n.ids.unshift(lead); }
    }
    const rows = n.ids.flatMap((id) => shownById.get(id));
    n.count = rows.length;
    n.byTech = Object.fromEntries(allTechs.map((t) => [t, 0]));
    for (const r of rows) if (r[0] in n.byTech) n.byTech[r[0]]++;
  }
  const E = [], EK = new Map();
  const edgeOf = (a, b, kind) => {
    const k = `${a}>${b}`;
    if (!EK.has(k)) { const e = { a, b, kind, roles: new Set(), users: 0, targets: 0, byFrom: new Map(), mem: new Map(), xs: {}, lv: {} }; EK.set(k, e); E.push(e); }
    return EK.get(k);
  };
  for (const g of CAT.graph || []) {
    const a = nodeKey(g.from), b = nodeKey(g.to);
    if (a === b || !N.has(a) || !N.has(b) || !shownById.get(g.from)?.length || !shownById.get(g.to)?.length) continue;
    const e = edgeOf(a, b, 'c');
    (g.roles || []).forEach((r) => e.roles.add(r));
    const maxFrom = byId[g.from]?.rows?.length || Infinity;
    e.byFrom.set(g.from, Math.min(maxFrom, Math.max(e.byFrom.get(g.from) || 0, g.users || 0)));
    e.users = [...e.byFrom.values()].reduce((s, v) => s + v, 0);
    e.targets += g.targets || 0;
  }
  const CE = E.slice();
  // level = longest "built from" chain below a block (0 = cells)
  const lvl = new Map();
  const level = (k, seen = new Set()) => {
    if (lvl.has(k)) return lvl.get(k);
    if (seen.has(k)) return 0;
    seen.add(k);
    const d = CE.filter((e) => e.a === k).map((e) => e.b);
    const v = d.length ? 1 + Math.max(...d.map((x) => level(x, seen))) : 0;
    lvl.set(k, v);
    return v;
  };
  [...N.keys()].forEach((k) => level(k));
  for (let i = CE.length - 1; i >= 0; i--) {     // a cycle in the data would point a link upwards: leave it out of the drawing
    const e = CE[i];
    if (lvl.get(e.a) <= lvl.get(e.b)) { CE.splice(i, 1); E.splice(E.indexOf(e), 1); EK.delete(`${e.a}>${e.b}`); }
  }
  const L = Math.max(0, ...lvl.values());
  let RL = L, FL = L + 1;              // last component row, foundation row (a tier that wraps adds a row)
  const F = [];
  for (const [i, f] of FD.entries()) {
    const fn = { key: `f:${f.id}`, kind: 'f', label: f.name || f.id, f, ord: i, use: new Map(), t: FL };
    for (const u of fn.f.users || []) {
      const ids = byId[u.component] ? [u.component] : comps.filter((c) => c.source === u.component).map((c) => c.id);
      for (const id of ids) {
        if (!shownById.get(id)?.length || !N.has(nodeKey(id))) continue;
        if (!fn.use.has(id)) fn.use.set(id, new Set());
        if (u.role) fn.use.get(id).add(u.role);
        const e = edgeOf(nodeKey(id), fn.key, 'f');
        if (!e.mem.has(id)) e.mem.set(id, new Set());
        if (u.role) { e.mem.get(id).add(u.role); e.roles.add(u.role); }
      }
    }
    if (fn.use.size) F.push(fn);
  }
  const FE = E.filter((e) => e.kind === 'f');
  E.forEach((e, i) => { e.id = `e${i}`; });
  let tiers = L + 1 + (F.length ? 1 : 0);            // rows, foundation included
  const byKey = (k) => N.get(k) || F.find((f) => f.key === k);
  for (const fn of F) {           // what a library slab says: short title, users and their designs (global options)
    const used = [...fn.use.keys()];
    fn.designs = used.reduce((a, id) => a + shownById.get(id).length, 0);
    fn.desc = String(fn.f.title || '').split(' — ')[0];
    fn.cnt = fn.f.id === 'stdcell' ? '5 Libraries' : (used.length ? `${plural(used.length, 'generator')} · ${plural(fn.designs, 'design')}` : 'not used yet');
    fn.who = used.length && used.length <= 3 ? `used by ${and(names(used))}` : '';
  }

  const tierLv = (k) => (isDemotedBlock(k) ? 0 : Math.min(isDemotedModule(k) ? 1 : 2, lvl.get(k)));
  const maxTierLv = Math.max(0, ...[...N.keys()].map(tierLv));     // cap at IP (lv 2), with SerDes Cores in Module (lv 1) & CTLE in Building blocks (lv 0)
  const avail = hierAvail();
  HIER.avail = avail;
  const byProv = new Map();
  for (const e of E) { if (!byProv.has(e.b)) byProv.set(e.b, []); byProv.get(e.b).push(e); }
  const provSpan = (pk) => {
    const es = byProv.get(pk);
    return [Math.min(...es.map((e) => byKey(e.a).t)), byKey(pk).t];
  };
  const fmtDateUS = (s) => {
    if (!s) return '';
    const m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) return `${m[2]}/${m[3]}/${m[1]}`;
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('en-US', { month: '2-digit', day: '2-digit', year: 'numeric' });
  };
  const metaOf = (n) => {
    const c0 = byId[n.ids[0]];
    const sha = c0?.commit && c0.commit !== 'missing' ? String(c0.commit).slice(0, 7) : '';
    const date = fmtDateUS(c0?.commit_date || c0?.generated);
    return { sha, date, text: [sha, date].filter(Boolean).join(' · ') };
  };
  const abbrTech = (s) => String(s).replace(/GF180MCU-D/g, 'GF180-D').replace(/SkyWater SKY130/g, 'SKY130');
  const hierTechShort = (t) => abbrTech(techShort(t));
  const subPairs = (n) => {
    if (allTechs.length) {
      const ps = allTechs.filter((t) => (n.byTech[t] || 0) > 0).map((t) => [`${hierTechShort(t)}:`, fmtN(n.byTech[t])]);
      if (ps.length) return ps;
    }
    return n.count ? [['', fmtN(n.count)]] : [];
  };
  const subLines = (n) => {
    if (allTechs.length) {
      const ps = allTechs.filter((t) => (n.byTech[t] || 0) > 0).map((t) => `${hierTechShort(t)}: ${plural(n.byTech[t], 'design')}`);
      if (ps.length) return ps;
    }
    return n.count ? [plural(n.count, 'design')] : [];
  };
  const dlines = (fn) => String(fn.desc || '').split('\n').map((s) => abbrTech(s.trim())).filter(Boolean);
  const slabBody = (n) => 36 + 17 * n;               // name line + n more lines
  const cmpPair = (p, q) => (p.a < q.a ? -1 : p.a > q.a ? 1 : p.b < q.b ? -1 : p.b > q.b ? 1 : 0);
  const nSig = [...N.keys()].sort().map((k) => `${k}:${subPairs(N.get(k)).length}`).join(',');
  const ceSig = CE.slice().sort(cmpPair).map((e) => `${e.a}>${e.b}`).join(',');
  const feSig = FE.slice().sort(cmpPair).map((e) => `${e.a}>${e.b}`).join(',');
  const sigKey = hierSigHash(`N=${nSig}|CE=${ceSig}|FE=${feSig}`);
  const pre = avail >= 900 && HIER_PRE?.views?.[sigKey] ? HIER_PRE.views[sigKey] : null;

  const ALL_TOP_TIERS = [
    { lv: 3, key: 'p:soc', name: 'SOC', desc: 'System-on-chip integration', meta: '0 generators · placeholder', boxName: 'SoC placeholder', boxSub: 'Full-chip mixed-signal SoC — no generators yet' },
    { lv: 2, key: 'p:ip', name: 'IP', desc: 'Subsystem & macro IP cores', meta: '0 generators · placeholder', boxName: 'IP placeholder', boxSub: 'Multi-module analog/mixed-signal IP — no generators yet' },
  ];
  const filtered = !!(S.tech || (S.vdd && S.vdd !== 'all') || S.ver || S.stage !== DEFAULTS.stage || S.fb !== DEFAULTS.fb);
  const TOP_TIERS = filtered ? [] : ALL_TOP_TIERS.filter((tp) => tp.lv > L);

  let R, band, P, W, sx0, sx1, stageW, gapTracks = [], gapSegs = [], rowTop = [], gapH = [], H = 0, topH = 0, emptyH = 54, topBandH = 82;

  const fillSlabLines = () => {
    const fnFs = P.slabNameFs || (P.wide ? 14 : 13), fsFs = P.slabSubFs || (P.wide ? 11.5 : 11);
    for (const fn of F) {
      const tw = fn.w - 38;
      fn.lines = [];
      fn.cntFits = hierTextW(fn.label, fnFs, 700) + hierTextW(fn.cnt, fsFs) + 40 <= fn.w;
      if (!fn.cntFits) fn.lines.push({ cls: 'h-fdesc', text: hierFit(fn.cnt, fsFs, 400, tw) });
      const pairs = dlines(fn).map((s) => {
        const m = s.match(/^([^:]+:)\s*(.*)$/);
        return m ? [m[1], m[2]] : ['', s];
      });
      const kw = Math.max(0, ...pairs.map(([k]) => (k ? hierTextW(k, fsFs) : 0)));
      fn.colonX = kw ? fn.x + 16 + kw : 0;
      for (const [k, v] of pairs) {
        if (k && kw + 5 + 60 <= tw) {
          const vw = tw - kw - 5;
          const wrapped = hierTextW(v, fsFs) <= vw ? [v] : hierWrap(v, fsFs, 400, vw, 6);
          wrapped.forEach((ws, i) => fn.lines.push({ cls: 'h-fdesc', k: i === 0 ? k : '', v: ws }));
        } else {
          const full = k ? `${k} ${v}` : v;
          hierWrap(full, fsFs, 400, tw, 6).forEach((ws) => fn.lines.push({ cls: 'h-fdesc', text: ws }));
        }
      }
      if (fn.who) hierWrap(fn.who, fsFs, 400, tw, 4).forEach((s) => fn.lines.push({ cls: 'h-fwho', text: s }));
    }
  };

  if (pre) {
    /* ---- fast O(1) path: consume CI-precalculated iteratively optimized layout & spline rivers */
    P = {
      wide: true, gut: pre.gut, padL: pre.padL, padR: pre.padR,
      nodeH: 48, subLh: 10.5, nameLhAdd: 1.4, nameFs: 10.8, subFs: 8.8, metaFs: 8.4,
      slabNameFs: 14, slabSubFs: 11.5,
      minW: 77, maxW: 154, stack: 6, depth: 7, r: 7.2,
      h: pre.nodeH.slice(), slabH: pre.slabH,
    };
    P.names = (n) => (hierTextW(n.label, P.nameFs, 700) + 19.2 <= P.maxW ? [n.label] : hierWrap(n.label, P.nameFs, 700, P.maxW - 19.2, 2));
    P.subW = (n) => {
      const ps = subPairs(n), lw = Math.max(0, ...ps.map(([k]) => (k ? hierSubTextW(k, P.subFs) : 0))), rw = Math.max(0, ...ps.map(([, v]) => hierSubTextW(v, P.subFs)));
      return { ps, lw, rw, w: lw ? lw + 3.2 + rw : rw };
    };
    R = [];
    band = [];
    pre.rows.forEach((rowObj, t) => {
      const arr = [];
      for (const nd of rowObj.nodes) {
        const n = N.get(nd.key);
        if (!n) continue;
        n.t = t; n.x = nd.x; n.w = nd.w; n.cx = nd.cx;
        arr.push(n);
      }
      R.push(arr);
      band.push(rowObj.band);
    });
    RL = R.length - 1; FL = RL + 1; tiers = RL + 1 + (F.length ? 1 : 0);
    const fByK = new Map(F.map((fn) => [fn.key, fn]));
    const fOrd = [];
    for (const sl of pre.slabs || []) {
      const fn = fByK.get(sl.key);
      if (!fn) continue;
      fn.t = FL; fn.x = sl.x; fn.w = sl.w; fn.cx = sl.cx;
      fOrd.push(fn);
    }
    if (fOrd.length === F.length) { F.length = 0; F.push(...fOrd); }
    else F.forEach((fn) => { fn.t = FL; });
    fillSlabLines();
    let slabExtra = 0;
    if (F.length) {
      const needSlabH = slabBody(Math.max(1, ...F.map((fn) => fn.lines.length)));
      if (needSlabH > P.slabH) { slabExtra = needSlabH - P.slabH; P.slabH = needSlabH; }
    }
    emptyH = 44; topBandH = emptyH + 32.2; topH = TOP_TIERS.length * topBandH;
    W = pre.W;
    sx0 = P.gut + P.padL; sx1 = W - P.padR; stageW = sx1 - sx0;
    rowTop = pre.rowTop.map((v) => v + topH);
    gapH = pre.gapH.slice();
    H = Math.ceil(pre.H + topH + slabExtra);
  } else {
  /* ---- runtime fallback: tiers, crossing-minimised order, and runtime spline routing */
  R = [];
  band = [];
  for (let tv = maxTierLv; tv >= 0; tv--) {
    const tNodes = [...N.values()].filter((n) => tierLv(n.key) === tv);
    if (!tNodes.length) continue;
    const tSet = new Set(tNodes.map((n) => n.key));
    const subLvl = new Map();
    const calcSub = (k) => {
      if (subLvl.has(k)) return subLvl.get(k);
      const ds = CE.filter((e) => e.a === k && tSet.has(e.b)).map((e) => e.b);
      const v = ds.length ? 1 + Math.max(...ds.map(calcSub)) : 0;
      subLvl.set(k, v);
      return v;
    };
    tNodes.forEach((n) => calcSub(n.key));
    const maxSub = Math.max(0, ...subLvl.values());
    const bId = maxTierLv - tv;
    for (let sl = maxSub; sl >= 0; sl--) {
      const row = tNodes.filter((n) => subLvl.get(n.key) === sl).sort((a, b) => a.ord - b.ord);
      if (row.length) { R.push(row); band.push(bId); }
    }
  }
  R.forEach((row, t) => row.forEach((n) => { n.t = t; }));
  const linked = new Set(CE.flatMap((e) => [e.a, e.b]));
  const rel = () => R.forEach((row) => row.forEach((n, i) => { n.r = (i + 0.5) / row.length; }));
  const crossings = () => {
    rel();
    let c = 0;
    for (let i = 0; i < CE.length; i++) for (let j = i + 1; j < CE.length; j++) {
      const p = CE[i], q = CE[j];
      if (p.a !== q.a && p.b !== q.b && (N.get(p.a).r - N.get(q.a).r) * (N.get(p.b).r - N.get(q.b).r) < 0) c++;
    }
    return c;
  };
  const sweep = (row, up) => {
    rel();
    const key = new Map(row.map((n) => {
      const nb = CE.filter((e) => (up ? e.a === n.key : e.b === n.key)).map((e) => N.get(up ? e.b : e.a));
      return [n, !linked.has(n.key) ? 2 + n.ord / 1e4 : nb.length ? nb.reduce((s, m) => s + m.r, 0) / nb.length : n.r];
    }));
    row.sort((a, b) => key.get(a) - key.get(b) || a.ord - b.ord);
  };
  const lastR = R.length - 1;
  sweep(R[lastR], true);
  let best = crossings(), snap = R.map((r) => r.slice());
  for (let it = 0; it < 6 && best > 0; it++) {
    for (let t = 1; t <= lastR; t++) sweep(R[t], false);
    for (let t = lastR - 1; t >= 0; t--) sweep(R[t], true);
    const c = crossings();
    if (c < best) { best = c; snap = R.map((r) => r.slice()); }
  }
  snap.forEach((r, t) => { R[t] = r; });
  // blocks nobody links to go to both ends, so the shared ones sit under the tier that uses them
  R.forEach((row, t) => {
    const iso = row.filter((n) => !linked.has(n.key));
    if (!iso.length || iso.length === row.length) return;
    const core = row.filter((n) => linked.has(n.key));
    iso.forEach((n, i) => (i % 2 ? core.unshift(n) : core.push(n)));
    R[t] = core;
  });

  /* ---- sizes: wide layout with a label gutter, or a compact one (rotated tier names) for phones */
  const span = (e) => [byKey(e.a).t, byKey(e.b).t];
  let pass = [];
  const relevel = () => {
    R.forEach((row, t) => row.forEach((n) => { n.t = t; }));
    RL = R.length - 1; FL = RL + 1; tiers = RL + 1 + (F.length ? 1 : 0);
    F.forEach((fn) => { fn.t = FL; });
    for (const e of FE) e.bun = byKey(e.a).t < RL;
    pass = Array(tiers).fill(0);        // one merged trunk per provider crosses each intermediate row
    for (const pk of byProv.keys()) { const [ta, tb] = provSpan(pk); for (let t = ta + 1; t < tb; t++) pass[t]++; }
  };
  relevel();
  const MODES = {
    wide: { wide: true, gut: 188, padL: 22, padR: 20, nodeH: 48, subLh: 10.5, nameLhAdd: 1.4, nameFs: 10.8, subFs: 8.8, metaFs: 8.4, slabNameFs: 14, slabSubFs: 11.5, minW: 77, maxW: 154, stack: 6, gapMin: 30, gapMax: 144, pitch: 11.5, depth: 7, gapH: 22.4, r: 7.2 },
    medium: { wide: true, gut: 142, padL: 18, padR: 16, nodeH: 48, subLh: 10.5, nameLhAdd: 1.4, nameFs: 10.8, subFs: 8.8, metaFs: 8.4, slabNameFs: 14, slabSubFs: 11.5, minW: 74, maxW: 148, stack: 6, gapMin: 26, gapMax: 124, pitch: 11.0, depth: 7, gapH: 21, r: 7.2 },
    compact: { wide: false, gut: 34, padL: 14, padR: 14, nodeH: 44, subLh: 9.6, nameLhAdd: 1.2, nameFs: 10, subFs: 8, metaFs: 7.6, slabNameFs: 13, slabSubFs: 11, minW: 68, maxW: 132, stack: 5, gapMin: 22, gapMax: 92, pitch: 9.5, depth: 6, gapH: 19.6, r: 6 },
  };
  const mk = (mode, tight = false) => {
    const P = { ...MODES[mode] }, wide = P.wide;
    if (tight) Object.assign(P, { padL: 8, padR: 8, gapMin: P.gapMin - 6, minW: P.minW - 6 });   // to avoid a short scroll
    const room = avail - P.gut - P.padL - P.padR;
    // a name too long for the widest box wraps onto two lines (and makes its tier's boxes taller)
    P.names = (n) => (hierTextW(n.label, P.nameFs, 700) + 19.2 <= P.maxW ? [n.label] : hierWrap(n.label, P.nameFs, 700, P.maxW - 19.2, 2));
    P.subW = (n) => {
      const ps = subPairs(n), lw = Math.max(0, ...ps.map(([k]) => (k ? hierSubTextW(k, P.subFs) : 0))), rw = Math.max(0, ...ps.map(([, v]) => hierSubTextW(v, P.subFs)));
      return { ps, lw, rw, w: lw ? lw + 3.2 + rw : rw };
    };
    const need = (n) => Math.min(P.maxW, Math.max(P.minW, ...P.names(n).map((s) => hierTextW(s, P.nameFs, 700) + 19.2), P.subW(n).w + 16, hierTextW(metaOf(n).text, P.metaFs) + 14.4));
    const needH = (n) => P.nodeH + Math.max(0, subPairs(n).length - 1) * P.subLh + (P.names(n).length > 1 ? P.nameFs + P.nameLhAdd : 0);
    P.h = R.map((row) => Math.max(P.nodeH, ...row.map(needH)));
    // unify row widths only when boxes are already similar in width (<=18px spread) so saved width goes to routing channels
    P.w = R.map((row) => Math.max(P.minW, ...row.filter((n) => !n.group).map(need)));
    P.uni = R.map((row) => {
      const ws = row.filter((n) => !n.group).map(need);
      return ws.length > 0 && (Math.max(...ws) - Math.min(...ws) <= 18);
    });
    P.nw = (n) => (!P.uni[n.t] ? need(n) : n.group ? Math.max(P.w[n.t], need(n)) : P.w[n.t]);
    const stack = (row) => (row.some((n) => n.group) ? P.stack : 0);
    const capMin = Math.floor((P.gapMin - 20) / P.pitch) + 1;
    const rowW = (row, t) => row.reduce((a, n) => a + P.nw(n), 0) + (row.length - 1) * P.gapMin + stack(row) + 20 + Math.max(0, pass[t] - (row.length + 1) * capMin) * P.pitch;
    R.forEach((row, t) => { if (rowW(row, t) > room) P.uni[t] = false; });
    P.rowW = R.map(rowW);
    // a slab fits its name and counts on one line and its description / users on one line each (wrapped beyond
    // that); when the libraries are what makes the stage too wide, the counts go under the name and the texts
    // wrap onto more lines instead, keeping all foundation slabs the same width
    const fnFs = P.slabNameFs, fsFs = P.slabSubFs;
    const slabDescW = (fn, wrapLines) => {
      const pairs = dlines(fn).map((s) => { const m = s.match(/^([^:]+:)\s*(.*)$/); return m ? [m[1], m[2]] : ['', s]; });
      const kw = Math.max(0, ...pairs.map(([k]) => (k ? hierTextW(k, fsFs) : 0)));
      const vw = Math.max(0, ...pairs.map(([, v]) => (wrapLines > 1 ? hierWrapW(v, fsFs, 400, wrapLines) : hierTextW(v, fsFs))));
      return kw + (kw ? 5 : 0) + vw + 36;
    };
    const line = (s) => (s ? Math.min(hierTextW(s, fsFs), wide ? 520 : 250) + 32 : 0);
    const slabRow = (ws) => (F.length ? ws.reduce((a, b) => a + b, 0) + (F.length - 1) * 16 : 0);
    const eqSlabs = (ws) => { const m = Math.max(0, ...ws); return ws.map(() => m); };
    P.slabMin = eqSlabs(F.map((fn) => Math.max(wide ? 220 : 160, hierTextW(fn.label, fnFs, 700) + hierTextW(fn.cnt, fsFs) + 56, slabDescW(fn, 1), line(fn.who))));
    for (const nLines of [2, 3, 4]) {
      if (slabRow(P.slabMin) <= room) break;
      P.slabMin = eqSlabs(F.map((fn) => Math.max(wide ? 200 : 160, hierTextW(fn.label, fnFs, 700) + 32, hierTextW(fn.cnt, fsFs) + 32, slabDescW(fn, nLines))));
    }
    P.slabW = slabRow(P.slabMin);
    P.need = Math.max(...P.rowW, P.slabW);
    P.W = P.gut + P.padL + P.need + P.padR;
    return P;
  };
  P = mk('wide');
  if (P.W > avail) P = mk('medium');
  if (P.W > avail) { const c = mk('compact'); if (c.W <= avail) P = c; }      // smaller boxes, one row per tier
  // on a desktop a tier still too wide for the panel wraps onto 2, 3, ... balanced rows (bracketed as one tier in the gutter),
  // rather than everything shrinking and scrolling (unless the libraries alone are too wide: no wrap helps then)
  if (P.W > avail && avail >= 900 && P.slabW <= avail - P.gut - P.padL - P.padR) {
    const inDeg = new Map();
    for (const e of CE) inDeg.set(e.b, (inDeg.get(e.b) || 0) + 1);
    const sliceW = (sl, Pm) => sl.reduce((a, n) => a + Pm.nw(n), 0) + Math.max(0, sl.length - 1) * Pm.gapMin + (sl.some((n) => n.group) ? Pm.stack : 0) + 20;
    for (let wrapPass = 0; wrapPass < 2 && P.W > avail; wrapPass++) {
      const room = avail - P.gut - P.padL - P.padR;
      let split = false;
      for (let t = R.length - 1; t >= 0; t--) {
        if (P.rowW[t] <= room || R[t].length < 2) continue;
        const bId = band[t];
        let b0 = t, b1 = t;
        while (b0 > 0 && band[b0 - 1] === bId) b0--;
        while (b1 + 1 < R.length && band[b1 + 1] === bId) b1++;
        const bandNodes = R.slice(b0, b1 + 1).flat();
        const bSet = new Set(bandNodes.map((n) => n.key));
        const intraCe = CE.filter((e) => bSet.has(e.a) && bSet.has(e.b));
        const subLvl = new Map(), depLvl = new Map();
        const calcSub = (k) => {
          if (subLvl.has(k)) return subLvl.get(k);
          const ds = intraCe.filter((e) => e.a === k).map((e) => e.b);
          const v = ds.length ? 1 + Math.max(...ds.map(calcSub)) : 0;
          subLvl.set(k, v);
          return v;
        };
        const calcDep = (k) => {
          if (depLvl.has(k)) return depLvl.get(k);
          const ps = intraCe.filter((e) => e.b === k).map((e) => e.a);
          const v = ps.length ? 1 + Math.max(...ps.map(calcDep)) : 0;
          depLvl.set(k, v);
          return v;
        };
        bandNodes.forEach((n) => { calcSub(n.key); calcDep(n.key); });
        const minRows = Math.max(2, Math.max(0, ...subLvl.values()) + 1);
        const origIdx = new Map(bandNodes.map((n, i) => [n, i]));
        const constrainedSet = new Set(bandNodes.filter((n) => subLvl.get(n.key) > 0 || depLvl.get(n.key) > 0));
        const constrained = [...constrainedSet].sort((a, b) =>
          depLvl.get(a.key) - depLvl.get(b.key)
          || subLvl.get(b.key) - subLvl.get(a.key)
          || (inDeg.get(b.key) || 0) - (inDeg.get(a.key) || 0)
          || origIdx.get(a) - origIdx.get(b));
        const freeNodes = bandNodes.filter((n) => !constrainedSet.has(n)).sort((a, b) =>
          (inDeg.get(b.key) || 0) - (inDeg.get(a.key) || 0) || origIdx.get(a) - origIdx.get(b));
        let chosen = null;
        for (let nSplit = minRows; nSplit <= bandNodes.length; nSplit++) {
          const base = Math.floor(bandNodes.length / nSplit), rem = bandNodes.length % nSplit;
          const targets = Array.from({ length: nSplit }, (_, si) => base + (si < rem ? 1 : 0));
          const slices = Array.from({ length: nSplit }, () => []);
          const assigned = new Map();
          for (const n of constrained) {
            let lo = depLvl.get(n.key);
            for (const e of intraCe) if (e.b === n.key && assigned.has(e.a)) lo = Math.max(lo, assigned.get(e.a) + 1);
            const hi = nSplit - 1 - subLvl.get(n.key);
            let bestS = lo, bestScore = -Infinity;
            for (let s = lo; s <= hi; s++) {
              const sc = (targets[s] - slices[s].length) * 100 - s;
              if (sc > bestScore) { bestScore = sc; bestS = s; }
            }
            slices[bestS].push(n);
            assigned.set(n.key, bestS);
          }
          let curS = 0;
          for (const n of freeNodes) {
            while (curS < nSplit - 1 && slices[curS].length >= targets[curS]) curS++;
            slices[curS].push(n);
          }
          const orderedSlices = slices.filter((sl) => sl.length).map((sl) => sl.sort((a, b) => origIdx.get(a) - origIdx.get(b)));
          chosen = orderedSlices;
          if (orderedSlices.every((sl) => sliceW(sl, P) <= room)) break;
        }
        if (chosen) {
          R.splice(b0, b1 - b0 + 1, ...chosen);
          band.splice(b0, b1 - b0 + 1, ...chosen.map(() => bId));
          split = true;
          t = b0;
        }
      }
      if (!split) break;
      relevel();
      P = mk('wide');
      if (P.W > avail) P = mk('medium');
    }
  }
  if (P.W > avail) P = mk('compact');
  if (P.W > avail && P.W - avail < 80) { const c = mk('compact', true); if (c.W <= avail) P = c; }
  W = Math.max(avail, Math.ceil(P.W));
  sx0 = P.gut + P.padL; sx1 = W - P.padR; stageW = sx1 - sx0;

  /* ---- x: turn saved horizontal block width into wider inter-node routing channels */
  const stOff = P.stack;
  R.forEach((row) => {
    const n = row.length, sw = row.reduce((a, nd) => a + P.nw(nd) + (nd.group ? stOff : 0), 0);
    const g = n > 1 ? Math.max(P.gapMin, Math.min(P.gapMax, (stageW - sw) / Math.max(1, n - 0.35))) : 0;
    let x = sx0 + (stageW - (sw + (n - 1) * g)) / 2;
    row.forEach((nd) => { nd.w = P.nw(nd); nd.x = x; nd.cx = x + nd.w / 2; x += nd.w + (nd.group ? stOff : 0) + g; });
  });
  // foundation slabs: one platform across the stage; order and boundaries chosen so most links drop straight down
  // cost of one slab: sideways jogs (a link arriving beside it; any jog costs, a small one looks like a mistake),
  // a jogging link landing right next to a straight one, and a trunk that finds no free gap above the slab
  const rowGaps = (dx) => {              // free x ranges of the tier right above the slabs, where a trunk can pass
    const out = [];
    let l = sx0 - P.padL + 10;
    for (const nd of R[RL]) { out.push([l, nd.x + dx - 10]); l = nd.x + dx + nd.w + (nd.group ? stOff : 0) + 10; }
    out.push([l, sx1 + P.padR - 10]);
    return out.filter(([g0, g1]) => g1 >= g0);
  };
  const slabUsers = (fn, dx = 0) => {    // where its links arrive from: the blocks right above, and the trunk (if any)
    const es = FE.filter((e) => e.b === fn.key), bun = es.filter((e) => e.bun);
    return { us: es.filter((e) => !e.bun).map((e) => byKey(e.a).cx + dx), trunk: bun.length ? bun.reduce((a, e) => a + byKey(e.a).cx, 0) / bun.length : null, dx };
  };
  const slabCost = (lo, hi, { us, trunk, dx }, perPx = 1) => {
    const jogL = us.some((u) => u < lo), jogR = us.some((u) => u > hi);
    let c = 0;
    for (const u of us) {
      const off = Math.max(0, lo - u, u - hi);
      if (off > 0) c += 20 + off * perPx;
      else if ((jogL && u < lo + 26) || (jogR && u > hi - 26)) c += 12;
    }
    if (trunk !== null) {
      let best = Infinity;
      for (const [g0, g1] of rowGaps(dx)) {
        const l = Math.max(g0, lo + 6), r = Math.min(g1, hi - 6);       // the part of this gap over the slab
        const run = 0.1 * Math.max(0, g0 - trunk, trunk - g1);           // the trunk's run sideways to the gap
        best = Math.min(best, run + (l <= r ? 0 : 20 + (l - r) * perPx));
      }
      c += best;
    }
    return c;
  };
  const placeSlabs = () => {
    const gap = 16, k = F.length;
    const users = F.map((fn) => slabUsers(fn));
    const wEach = (stageW - (k - 1) * gap) / k;
    const ws = F.map(() => wEach);
    const cost = (order) => {
      let x = sx0, c = 0;
      for (const i of order) { c += slabCost(x + 16, x + ws[i] - 16, users[i]); x += ws[i] + gap; }
      return c;
    };
    const perms = (a) => (a.length <= 1 ? [a] : a.flatMap((v, i) => perms(a.filter((_, j) => j !== i)).map((q) => [v, ...q])));
    let pick = null;
    for (const o of k <= 4 ? perms(F.map((_, i) => i)) : [F.map((_, i) => i)]) {
      const c = cost(o);
      if (!pick || c < pick.c - 0.5) pick = { o, c };
    }
    let x = sx0;
    for (const i of pick.o) { F[i].x = x; F[i].w = ws[i]; F[i].cx = x + F[i].w / 2; x += F[i].w + gap; }
  };
  // the tier right above the slabs may also slide sideways (within the stage, only as far as it removes a jog or a
  // cramped landing) so its blocks sit over their slab
  const slideRow = () => {
    const row = R[RL], last = row[row.length - 1];
    const d0 = sx0 - row[0].x, d1 = sx1 - (last.x + last.w + (last.group ? stOff : 0));
    let bestD = 0, bestC = Infinity;
    for (let d = Math.ceil(d0); d <= d1; d += 2) {
      const c = F.reduce((a, fn) => a + slabCost(fn.x + 16, fn.x + fn.w - 16, slabUsers(fn, d), 0.1), 0) + 0.3 * Math.abs(d);
      if (c < bestC - 1e-6) { bestC = c; bestD = d; }
    }
    row.forEach((nd) => { nd.x += bestD; nd.cx += bestD; });
  };
  if (F.length) for (let round = 0; round < 2; round++) { placeSlabs(); slideRow(); }
  // a link that skips a tier joins its provider's shared trunk (one pass-through per provider per skipped row)
  const PG = [];                         // row -> its gaps, with one pass-through per provider trunk
  for (let t = 1; t <= RL; t++) {
    const row = R[t];
    const gaps = (PG[t] = []);
    let prevR = sx0 - P.padL;
    row.forEach((nd, idx) => {
      const rawW = nd.x - prevR;
      const clr = idx > 0 ? Math.min(15, Math.max(10, rawW * 0.2)) : 10;
      gaps.push({ l: prevR + clr, r: nd.x - clr, used: [], inner: idx > 0 });
      prevR = nd.x + nd.w + (nd.group ? stOff : 0);
    });
    gaps.push({ l: prevR + 10, r: sx1 + P.padR - 10, used: [], inner: false });
    gaps.forEach((g) => { g.cap = Math.max(0, Math.floor((g.r - g.l) / P.pitch) + 1); });
    const items = [];
    for (const [pk, es] of byProv) {
      const [ta, tb] = provSpan(pk);
      if (!(ta < t && t < tb)) continue;
      const b = byKey(pk), active = es.filter((e) => byKey(e.a).t < t);
      const from = [...new Set(active.map((e) => (byKey(e.a).t === t - 1 ? byKey(e.a).cx : e.xs[t - 1])))];
      const avgFrom = from.reduce((a, v) => a + v, 0) / from.length;
      if (b.kind === 'f') {
        items.push({ es: active, want: avgFrom, lo: b.x + 22, hi: b.x + b.w - 22, o: 100 + b.ord });
      } else {
        const w = avgFrom + (b.cx - avgFrom) / (tb - (t - 1));
        items.push({ es: active, want: w, lo: b.cx - 8, hi: b.cx + 8, o: b.ord });
      }
    }
    items.forEach((it) => { it.aim = Math.min(it.hi, Math.max(it.lo, it.want)); });
    items.sort((p, q) => p.want - q.want || p.aim - q.aim || p.o - q.o);
    const dist = (g, x) => (x < g.l ? g.l - x : x > g.r ? x - g.r : 0);
    for (const it of items) {
      const cost = (g) => dist(g, it.want) + 2 * Math.max(0, it.lo - g.r, g.l - it.hi);
      const g = gaps.filter((x) => x.used.length < x.cap).sort((p, q) => cost(p) - cost(q) || dist(p, it.want) - dist(q, it.want))[0] || gaps[0];
      g.used.push(it);
    }
    for (const g of gaps) {
      if (!g.used.length) continue;
      // straight through where the link is aimed; otherwise mid-gap (an outer gap: near the aim), within the target's span
      const at = (it) => {
        const want = it.aim >= g.l && it.aim <= g.r ? it.aim : g.inner ? (g.l + g.r) / 2 : Math.min(g.r - 14, Math.max(g.l + 14, it.aim));
        const l = Math.max(g.l, it.lo), r = Math.min(g.r, it.hi);
        return l <= r ? Math.min(r, Math.max(l, want)) : Math.min(g.r, Math.max(g.l, want));
      };
      // left to right in the order of where they head (a trunk bound for a slab on the left passes left of one
      // bound for a slab further right, so the two do not cross under the gap)
      const u = g.used.map((it) => ({ it, x: at(it) })).sort((p, q) => p.it.aim - q.it.aim || p.x - q.x || p.it.want - q.it.want || p.it.o - q.it.o);
      const mU = u.length, spanG = Math.max(0, g.r - g.l);
      let effPitch = mU > 1 ? Math.min(18, Math.max(P.pitch, spanG / (mU + 0.5))) : P.pitch;
      if (mU > 1 && (mU - 1) * effPitch > spanG) effPitch = spanG / (mU - 1);
      if (mU > 1 && g.inner) {
        const bundleW = (mU - 1) * effPitch, meanAim = u.reduce((a, p) => a + p.x, 0) / mU, chanMid = (g.l + g.r) / 2;
        const ctr = 0.55 * meanAim + 0.45 * chanMid;
        const x0b = Math.max(g.l, Math.min(g.r - bundleW, ctr - bundleW / 2));
        u.forEach((p, i) => { p.x = x0b + i * effPitch; });
      } else {
        for (let i = 1; i < mU; i++) u[i].x = Math.max(u[i].x, u[i - 1].x + effPitch);
        if (u[mU - 1].x > g.r) { u[mU - 1].x = g.r; for (let i = mU - 2; i >= 0; i--) u[i].x = Math.min(u[i].x, u[i + 1].x - effPitch); }
      }
      u.forEach(({ it, x }) => it.es.forEach((e) => { e.xs[t] = x; }));
    }
  }

  /* ---- ports, links and tracks: out-links leave from ports spread along the bottom of a block, in-links arrive on
     ports spread along its top, each ordered by where it goes; then the runs in every gap are put on tracks */
  const spread = (list, n, inset) => {
    const k = list.length;
    const sp = k > 1 ? Math.min(22, (n.w - 2 * inset) / (k - 1)) : 0;
    list.forEach((it, i) => { it.e.xs[n.t] = n.cx + (i - (k - 1) / 2) * sp; });
  };
  const clampF = (fn, x) => Math.min(fn.x + fn.w - 16, Math.max(fn.x + 16, x));
  const xs0 = new Map(E.map((e) => [e, { ...e.xs }]));      // pass-throughs only, before any port is placed
  gapTracks = []; gapSegs = [];
  // a straight link (no run in a gap) crosses every run that spans it
  const straightCost = (segs) => {
    let c = 0;
    for (const s of segs) {
      if (s.hi - s.lo > 0.5) continue;
      for (const r of segs) if (r.hi - r.lo > 0.5 && s.ups[0] > r.lo + 0.5 && s.ups[0] < r.hi - 0.5) c += r.from.has(s.src.get(s.ups[0])) ? 2 : 1;
    }
    return c;
  };
  /** place every port, then the tracks; returns the crossings. order: block key -> its out-links, left to right */
  const route = (order = new Map()) => {
    E.forEach((e) => { e.xs = { ...xs0.get(e) }; e.lv = {}; });
    for (const n of N.values()) {
      const outs = E.filter((e) => e.a === n.key).map((e) => {
        const b = byKey(e.b);
        const nx = b.t === n.t + 1 ? (e.kind === 'f' ? clampF(b, n.cx) : b.cx) : e.xs[n.t + 1];
        return { e, k: nx, o: b.ord + (e.kind === 'f' ? 100 : 0) };
      }).sort((p, q) => p.k - q.k || p.o - q.o);
      const o = order.get(n.key);
      if (o) outs.sort((p, q) => o.indexOf(p.e) - o.indexOf(q.e));
      spread(outs, n, 12.8);
    }
    for (const n of N.values()) {
      const ins = byProv.get(n.key);
      if (ins) ins.forEach((e) => { e.xs[n.t] = n.cx; });
    }
    // a pass-through must not run on top of another link's leg: keep it a pitch away from the legs that come down
    // to the gap right above it (ports of the tier above, other pass-throughs) and go on from the gap right below
    // it (ports of the tier below); the ports were spread after the gaps were filled, so nudge it within its gap
    for (let t = 1; t <= RL; t++) {
      for (const g of PG[t]) {
        const its = g.used.map((it) => {
          const own = new Set(it.es), legs = [];
          for (const e of E) {
            if (own.has(e)) continue;
            const [ta, tb] = span(e);
            if (ta <= t - 1 && tb > t - 1) legs.push(e.xs[t - 1]);
            if (t + 1 <= RL && ta < t + 1 && tb >= t + 1) legs.push(e.xs[t + 1]);
          }
          return { it, x: it.es[0].xs[t], ok: (x) => legs.every((b) => Math.abs(b - x) >= P.pitch) };
        }).sort((p, q) => p.x - q.x);
        if (its.every((u) => u.ok(u.x))) continue;
        // nearest free spot for each, left to right; right to left if that runs out of room
        const place = (list, dir) => {
          let prev = dir * -Infinity;
          for (const u of list) {
            const lo = dir > 0 ? Math.max(g.l, prev + P.pitch) : g.l, hi = dir > 0 ? g.r : Math.min(g.r, prev - P.pitch);
            if (lo > hi) return false;
            let best = Math.min(hi, Math.max(lo, u.x));
            for (let d = 0; d <= g.r - g.l; d++) {
              const c = [u.x - d, u.x + d].find((x) => x >= lo && x <= hi && u.ok(x));
              if (c !== undefined) { best = c; break; }
            }
            u.nx = best; prev = best;
          }
          return true;
        };
        if (place(its, 1) || place(its.slice().reverse(), -1)) its.forEach((u) => u.it.es.forEach((e) => { e.xs[t] = u.nx; }));
      }
    }
    // each foundation slab receives one merged trunk aligned with its arriving trunk (or avg user x)
    for (const fn of F) {
      const es = byProv.get(fn.key) || [];
      if (!es.length) continue;
      const lo = fn.x + 24, hi = fn.x + fn.w - 24;
      const upper = es.filter((e) => byKey(e.a).t < RL);
      const aim = upper.length ? upper[0].xs[RL] : es.reduce((s, e) => s + e.xs[RL], 0) / es.length;
      const p = Math.min(hi, Math.max(lo, aim));
      es.forEach((e) => { e.xs[FL] = p; });
    }
    // a link arriving on a block must not run down right beside another link leaving the tier above (the two read
    // as one line that seems to flow into the wrong block): slide the block's ports along its top, together if that
    // clears them, else one by one in order, until every arriving leg is a pitch clear of the departing ones; a
    // small jog of a link onto its own departure line is straightened while at it
    for (let t = 0; t < tiers - 1; t++) {
      const thru = E.filter((e) => { const [ta, tb] = span(e); return ta <= t && tb >= t + 1; });
      for (const n of t + 1 === FL ? F : R[t + 1]) {
        const slab = n.kind === 'f', lo = n.x + (slab ? 16 : 10), hi = n.x + n.w - (slab ? 16 : 10), gap = slab ? 16 : P.pitch;
        const ports = [];                  // links on one port (a library trunk) move together
        for (const e of thru.filter((x) => x.b === n.key)) {
          let p = ports.find((q) => Math.abs(q.x - e.xs[t + 1]) < 0.5);
          if (!p) ports.push((p = { x: e.xs[t + 1], es: [] }));
          p.es.push(e);
        }
        if (!ports.length) continue;
        ports.sort((a, b) => a.x - b.x);
        for (const p of ports) {
          p.deps = thru.filter((e) => !p.es.includes(e)).map((e) => e.xs[t]);
          p.own = p.es.length === 1 ? p.es[0].xs[t] : p.x;
        }
        const clear = (p, x) => p.deps.every((d) => Math.abs(d - x) >= P.pitch);
        const snap = (p) => Math.abs(p.own - p.x) < P.pitch && clear(p, p.own);
        if (ports.every((p) => clear(p, p.x) && (Math.abs(p.own - p.x) < 0.5 || Math.abs(p.own - p.x) >= P.pitch))) continue;
        // together: the smallest shift that clears every port (a straight port is not bent)
        let best = null;
        for (let d = 0; d <= 26 && !best; d += 0.5) {
          for (const s of d ? [-d, d] : [0]) {
            const xs = ports.map((p) => p.x + s);
            if (xs[0] < lo || xs[xs.length - 1] > hi) continue;
            if (ports.every((p, i) => clear(p, xs[i]) && (!s || Math.abs(p.own - p.x) >= 0.5))) { best = xs; break; }
          }
        }
        if (best) ports.forEach((p, i) => { p.x = best[i]; });
        else {                             // one by one, nearest clear spot, keeping the order and a gap between ports
          let prev = -Infinity;
          ports.forEach((p, i) => {
            const a = Math.max(lo, prev + gap), b = hi - (ports.length - 1 - i) * gap;
            let x = Math.min(b, Math.max(a, p.x));
            for (let d = 0; d <= hi - lo; d += 0.5) {
              const c = [p.x - d, p.x + d].find((v) => v >= a && v <= b && clear(p, v));
              if (c !== undefined) { x = c; break; }
            }
            p.x = x; prev = x;
          });
        }
        ports.forEach((p, i) => {           // straighten a small jog when its own line is clear and in order
          if (snap(p) && (i === 0 || p.own - ports[i - 1].x >= gap) && (i === ports.length - 1 || ports[i + 1].x - p.own >= gap) && p.own >= lo && p.own <= hi) p.x = p.own;
          p.es.forEach((e) => { e.xs[t + 1] = p.x; });
        });
      }
    }
    gapTracks = []; gapSegs = [];
    for (let t = 0; t < tiers - 1; t++) {
      const groups = new Map();          // one shared collector bus per provider per gap
      for (const e of E) {
        const [ta, tb] = span(e);
        if (ta > t || tb < t + 1) continue;
        const k = `p:${e.b}`;
        if (!groups.has(k)) groups.set(k, { key: k, es: [], ups: [], downs: [], src: new Map(), dst: new Map() });
        const g = groups.get(k);
        g.es.push(e);
        if (!g.ups.some((x) => Math.abs(x - e.xs[t]) < 0.5)) { g.ups.push(e.xs[t]); if (ta === t) g.src.set(e.xs[t], e.a); }
        if (!g.downs.some((x) => Math.abs(x - e.xs[t + 1]) < 0.5)) { g.downs.push(e.xs[t + 1]); if (tb === t + 1) g.dst.set(e.xs[t + 1], e.b); }
      }
      const segs = [...groups.values()];
      segs.forEach((s) => { s.from = new Set(s.src.values()); s.to = new Set(s.dst.values()); });
      gapTracks.push(hierTracks(segs));
      segs.forEach((s) => { if (s.lv !== undefined) s.es.forEach((e) => { e.lv[t] = s.lv; }); });
      gapSegs.push(segs);
    }
    return gapSegs.reduce((a, segs) => a + segs.cost + straightCost(segs), 0);
  };
  // second pass: re-order each block's out-ports by the tracks their runs took (a run on a high track should leave
  // from the end of the row it heads for, not pass right under the box through its siblings' legs); kept only if
  // the drawing crosses less overall
  const crossed = route(), order = new Map();
  for (const n of N.values()) {
    const t = n.t, segs = gapSegs[t] || [];
    const outs = E.filter((e) => e.a === n.key).sort((p, q) => p.xs[t] - q.xs[t]);
    const segOf = new Map(outs.map((e) => [e, segs.find((s) => s.es.includes(e))]));
    const mov = outs.filter((e) => segOf.get(e)?.lv !== undefined);       // links that run sideways in this gap
    if (mov.length < 2 || mov.length > 6) continue;
    const slots = mov.map((e) => e.xs[t]);
    const costOf = (perm) => {
      const mod = new Map();
      perm.forEach((e, i) => {
        const s0 = segOf.get(e);
        if (!mod.has(s0)) mod.set(s0, { ...s0, ups: s0.ups.slice(), src: new Map(s0.src) });
        const m = mod.get(s0), j = m.ups.findIndex((x) => Math.abs(x - e.xs[t]) < 0.5);
        if (j < 0) return;
        m.src.delete(m.ups[j]); m.ups[j] = slots[i]; m.src.set(slots[i], n.key);
      });
      mod.forEach(hierSpan);
      const all = segs.map((x) => mod.get(x) || x), done = new Set();
      let c = 0;
      for (const a of mod.values()) {
        done.add(a);
        for (const b of all) {
          if (done.has(b)) continue;
          if (b.lv === undefined) { if (b.hi - b.lo <= 0.5 && b.ups[0] > a.lo + 0.5 && b.ups[0] < a.hi - 0.5) c += a.from.has(b.src.get(b.ups[0])) ? 2 : 1; continue; }
          c += a.lv < b.lv ? hierRunCost(a, b) : b.lv < a.lv ? hierRunCost(b, a) : 0;
        }
      }
      return c;
    };
    const perms = (a) => (a.length <= 1 ? [a] : a.flatMap((v, i) => perms(a.filter((_, j) => j !== i)).map((q) => [v, ...q])));
    let best = mov, bestC = costOf(mov);
    for (const pm of perms(mov)) { const c = costOf(pm); if (c < bestC) { bestC = c; best = pm; } }
    if (best !== mov) { let i = 0; order.set(n.key, outs.map((e) => (segOf.get(e)?.lv !== undefined ? best[i++] : e))); }
  }
  if (order.size && route(order) > crossed) route();
  // slab text: name (+ counts when they fit beside it), description lines (one per PDK), users when only a few
  fillSlabLines();
  P.slabH = slabBody(Math.max(1, ...F.map((fn) => fn.lines.length)));

  /* ---- y: rows and 30%-tightened routing gaps (0.7x across padding, intra-tier & inter-tier gaps) */
  emptyH = P.wide ? 44 : 40;
  topBandH = P.wide ? emptyH + 32.2 : emptyH + 16.8;
  topH = TOP_TIERS.length * topBandH;
  const rowHrt = (t) => (t === FL ? P.slabH + P.depth : P.h[t] + (R[t].some((n) => n.group) ? P.stack : 0));
  const top = topH + (P.wide ? 16.8 : 11.2), bot = P.wide ? 16.8 : 11.2;
  rowTop = []; gapH = [];
  let y = top;
  for (let t = 0; t < tiers; t++) {
    rowTop[t] = y; y += rowHrt(t);
    if (t < tiers - 1) {
      const nl = gapTracks[t];
      const minG = P.wide ? 28 : 25.2, maxG = P.wide ? 47.6 : 42, step = P.wide ? 1.96 : 1.75;
      const isInter = t + 1 === FL || band[t] !== band[t + 1];
      const interExtra = isInter ? (P.wide ? 22.4 : 16.8) : 0;
      gapH[t] = Math.min(maxG, Math.max(minG, (P.wide ? 23.1 : 21) + Math.max(0, nl - 1) * step)) + interExtra;
      y += gapH[t];
    }
  }
  H = Math.ceil(y + bot);
  } /* end else runtime fallback */
  const rowH = (t) => (t === FL ? P.slabH + P.depth : P.h[t] + (R[t].some((n) => n.group) ? P.stack : 0));
  const yIn = (k) => rowTop[byKey(k).t];
  const yOut = (n) => rowTop[n.t] + P.h[n.t] + (n.group ? P.stack : 0);

  /* ---- texts shared by tooltips, the caption and the list */
  const lvOf = (t) => maxTierLv - band[t];
  const tierNum = (t) => (t === FL ? 0 : lvOf(t) + 1);
  const tierName = (t) => (t === FL ? 'Foundation' : L === 0 ? 'Generators' : lvOf(t) === 0 ? 'Building blocks' : lvOf(t) === 1 ? 'Module' : lvOf(t) === 2 ? 'IP' : 'SOC');
  const techs = [...new Set(F.flatMap((fn) => [fn.f.technology].flat()).filter(Boolean))].map(hierTechShort).join(', ');
  const tierDesc = (t) => (t === FL ? 'Technology libraries' : L === 0 ? 'Standalone generators' : lvOf(t) === 0 ? 'Reusable analog cells' : lvOf(t) === 1 ? 'Built from blocks below' : lvOf(t) === 2 ? 'Subsystem & macro IP cores' : 'System-on-chip integration');
  const tierMeta = (t) => {
    if (t === FL) return `${techs ? `${techs} · ` : ''}${plural(F.length, 'library', 'libraries')}`;
    const ns = R.filter((_, r) => band[r] === band[t]).flat(), gens = ns.reduce((a, n) => a + n.ids.length, 0);
    return `${plural(gens, 'generator')} · ${plural(ns.reduce((a, n) => a + n.count, 0), 'design')}`;
  };
  // roles of library links, grouped role -> component ids (the members of a group may differ)
  const byRole = (use) => {
    const m = new Map();
    for (const [id, s] of use) for (const r of s.size ? s : ['no role given']) { if (!m.has(r)) m.set(r, []); m.get(r).push(id); }
    return m;
  };
  const why = (e) => {             // how A is built from B, in one line
    if (e.kind === 'c') return `${e.users ? `${plural(e.users, 'design')} reuse ${fmtN(e.targets)}` : 'reused'}${e.roles.size ? ` — ${[...e.roles].join('; ')}` : ''}`;
    const a = byKey(e.a), m = byRole(e.mem);
    const roles = [...m].map(([r, ids]) => (a.group && m.size > 1 ? `${names(ids).join(', ')}: ${r}` : r)).join('; ');
    return a.group ? `${e.mem.size === a.ids.length ? 'all' : `${e.mem.size} of`} ${plural(a.ids.length, 'generator')}: ${roles}` : roles;
  };
  const edgeTip = (e) => {
    const a = byKey(e.a), b = byKey(e.b);
    if (e.kind === 'c') {
      const roles = [...e.roles];
      return `${a.label} · built from ${b.label}${e.users ? `: ${plural(e.users, 'design')} reuse ${plural(e.targets, `${b.label} design`)} (whole catalog)` : ''}${roles.length ? `\nroles: ${roles.join('; ')}` : ''}`;
    }
    const mem = [...e.mem.entries()], roleTxt = (s) => ([...s].length ? [...s].join('; ') : 'no role given');
    if (a.group) return `${a.label} · built from ${b.label} (${mem.length} of ${plural(a.ids.length, 'generator')})\n${mem.map(([id, s]) => `- ${byId[id]?.name || id}: ${roleTxt(s)}`).join('\n')}`;
    return `${a.label} · built from ${b.label}${mem.length ? `\nrole: ${roleTxt(mem[0][1])}` : ''}`;
  };
  const info = (HIER.info = new Map());   // caption per block / link / trunk (shown on hover and keyboard focus)
  const item = (label, txt) => `<b>${esc(label)}</b>${txt ? `: ${esc(txt)}` : ''}`;
  const items = (list, max = 600) => {     // " · "-joined caption items, cut (whole items) when they get long
    let out = '', n = 0;
    for (const [label, txt] of list) {
      if (n && n + label.length + txt.length > max) return `${out} · …`;
      out += `${n ? ' · ' : ''}${item(label, txt)}`; n += label.length + txt.length + 3;
    }
    return out;
  };

  /* ---- markup: bands and tier labels (the gutter is its own SVG, pinned while the panel scrolls sideways) */
  const edgeY = (t) => rowTop[t] + rowH(t) + gapH[t] / 2;
  const bandTop = (t) => (t === 0 ? topH : edgeY(t - 1));
  const bandBot = (t) => (t === tiers - 1 ? H : edgeY(t));
  const groups = [];                    // bands: [first row, last row] of each tier
  for (let t = 0; t < tiers; t++) {
    if (t && t < FL && band[t] === band[t - 1]) groups[groups.length - 1][1] = t; else groups.push([t, t]);
  }
  const bands = (sfx, hatch) => {
    let s = F.length && hatch ? `<defs><pattern id="h-hatch-${sfx}" class="h-hatch" width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><path d="M0,0 V7"/></pattern></defs>` : '';
    TOP_TIERS.forEach((_, i) => {
      const y0 = i * topBandH, y1 = (i + 1) * topBandH, box = `x="0" y="${f1(y0)}" width="${W}" height="${f1(y1 - y0)}"`;
      s += `<rect class="h-band${i % 2 ? ' alt' : ''}" ${box}/>`;
      if (i) s += `<line class="h-sep" x1="0" x2="${W}" y1="${f1(y0)}" y2="${f1(y0)}"/>`;
    });
    groups.forEach(([t, t1], gi) => {
      const i = TOP_TIERS.length + gi;
      const y0 = bandTop(t), y1 = bandBot(t1), box = `x="0" y="${f1(y0)}" width="${W}" height="${f1(y1 - y0)}"`;
      s += `<rect class="h-band${t === FL ? ' base' : i % 2 ? ' alt' : ''}" ${box}/>`;
      if (t === FL && hatch) s += `<rect fill="url(#h-hatch-${sfx})" ${box}/>`;      // faint substrate hatch under the libraries
      if (i) s += `<line class="h-sep" x1="0" x2="${W}" y1="${f1(y0)}" y2="${f1(y0)}"/>`;
    });
    return s;
  };
  const gutterBlock = (y0, y1, cy, tNum, name, descStr, meta) => {
    const tLabel = `TIER ${tNum}`;
    if (P.wide) {
      const gw = P.gut - 32;
      const desc = hierWrap(descStr, 12, 400, gw, 2);
      const metas = hierTextW(meta, 11) <= gw ? [meta] : meta.split(' · ').map((m) => hierFit(m, 11, 400, gw));
      const lines = [
        [tLabel, 'h-tnum'],
        [hierFit(name, 11, 700, gw - 10), 'h-tier'],
        ...desc.map((d) => [d, 'h-tdesc']),
        ...metas.map((m) => [m, 'h-tmeta']),
      ];
      const step = (cls) => (cls === 'h-tnum' ? 16 : cls === 'h-tier' ? 17 : 15);
      const bandH = y1 - y0;
      const pad = Math.min(8, Math.max(4, (bandH - 13) * 0.08));
      let rawSpan = 0;
      for (let i = 0; i < lines.length - 1; i++) rawSpan += step(lines[i][1]);
      const scale = rawSpan > 0 && rawSpan + 13 + 2 * pad > bandH
        ? Math.max(0.76, (bandH - 13 - 2 * pad) / rawSpan)
        : 1;
      const visH = rawSpan * scale + 13;
      const maxTop = y1 - pad - visH;
      const visTop = maxTop >= y0 + pad
        ? Math.max(y0 + pad, Math.min(maxTop, cy - visH / 2))
        : (y0 + y1 - visH) / 2;
      let yy = visTop + 10.5;
      return lines.map((l) => { const s = `<text class="${l[1]}" x="20" y="${f1(yy)}">${esc(l[0])}</text>`; yy += step(l[1]) * scale; return s; }).join('');
    }
    const sep = ' · ';
    const availLen = Math.max(24, y1 - y0 - 12);
    const prefixW = hierTextW(tLabel, 12, 800) * 1.08 + hierTextW(sep, 10.5, 700);
    const fitName = availLen - prefixW > 20 ? hierFit(name, 10.5, 700, (availLen - prefixW) * 0.9) : '';
    return `<text class="h-tier" transform="translate(${P.gut / 2 + 4},${f1((y0 + y1) / 2)}) rotate(-90)" text-anchor="middle"><tspan class="h-tnum">${tLabel}</tspan>${fitName ? `${esc(sep)}${esc(fitName)}` : ''}</text>`;
  };
  let gutter = '';
  TOP_TIERS.forEach((tp, i) => {
    const y0 = i * topBandH, y1 = (i + 1) * topBandH;
    gutter += gutterBlock(y0, y1, (y0 + y1) / 2, tp.lv + 1, tp.name, tp.desc, tp.meta);
  });
  for (const [t, t1] of groups) {
    const y0 = bandTop(t), y1 = bandBot(t1), cy = (rowTop[t] + rowTop[t1] + (t === FL ? P.slabH : P.h[t1])) / 2;
    gutter += gutterBlock(y0, y1, cy, tierNum(t), tierName(t), tierDesc(t), tierMeta(t));
    // a tier wrapped onto several rows: a bracket spans its rows, so the lower one does not read as a deeper tier
    if (t1 > t && t !== FL) {
      const bx = P.wide ? 9 : 5, b0 = rowTop[t] - 2, b1 = rowTop[t1] + rowH(t1) + 2;
      gutter += `<path class="h-brace" d="M${bx + 4},${f1(b0)} H${bx} V${f1(b1)} H${bx + 4}"/>`;
    }
  }
  gutter += `<line class="h-gline" x1="${P.gut - 0.5}" x2="${P.gut - 0.5}" y1="${P.wide ? 14 : 10}" y2="${H - (P.wide ? 14 : 10)}"/>`;

  // unified original color scheme: generator-built arrows in hub accent orange, foundation arrows in neutral slate
  const portInfo = new Map();
  let edgesSvg = '';
  if (pre) {
    const preTrunkSvg = (tr) => {
      const pk = tr.pk, es = byProv.get(pk) || [], b = byKey(pk);
      if (!b || !es.length) return '';
      portInfo.set(pk, { x: tr.xe, y: tr.ye + topH, w: tr.portW });
      const tid = `t:${pk}`;
      const users = tr.users || [...new Set(es.map((e) => e.a))];
      const who = users.map((k) => byKey(k)?.label || k);
      if (es.length === 1) {
        info.set(tid, `<b>${esc(byKey(es[0].a).label)}</b> · built from <b>${esc(b.label)}</b>: ${esc(why(es[0]))}`);
      } else {
        info.set(tid, `<b>${esc(and(who))}</b> are built from <b>${esc(b.label)}</b> (${es.length} blocks merged)<br>${items(es.map((e) => [byKey(e.a).label, cut(why(e), 110)]))}`);
      }
      const tip = es.length === 1
        ? edgeTip(es[0])
        : `${and(who)} are built from ${b.label} (${es.length} blocks merged)\n${es.map((e) => `- ${byKey(e.a).label}: ${why(e)}`).join('\n')}`;
      const halos = tr.shapes.map((d) => `<path class="h-halo" d="${d}"/>`).join('') + `<path class="h-halo" d="${tr.ahD}"/>`;
      const ribs = tr.shapes.map((d) => `<path class="h-rib" d="${d}"/>`).join('');
      const pins = tr.pins.map(([px, py]) => `<circle class="h-pin" cx="${px}" cy="${py}" r="2.3"/>`).join('');
      const hits = tr.hits.map((d) => `<path class="h-hit" d="${d}"/>`).join('');
      return `<g class="h-trunk${tr.isF ? ' f' : ''}" data-id="${esc(tid)}" data-b="${esc(pk)}" data-as="${esc(users.join('|'))}"><title>${esc(tip)}</title><g class="h-halos">${halos}</g><g class="h-paint">${ribs}${pins}<path class="h-ah" d="${tr.ahD}"/></g>${hits}</g>`;
    };
    const preEdgeSvg = (ed) => {
      const e = EK.get(`${ed.a}>${ed.b}`);
      if (!e) return '';
      const a = byKey(ed.a), b = byKey(ed.b), tipY = ed.ye - 2.2;
      const sw = ed.isF ? 1.6 : 2.1;
      info.set(e.id, `<b>${esc(a.label)}</b> · built from <b>${esc(b.label)}</b>: ${esc(why(e))}`);
      return `<g class="h-edge${ed.isF ? ' f' : ''}" data-id="${e.id}" data-a="${esc(ed.a)}" data-b="${esc(ed.b)}" style="--sw:${f1(sw)}px"><title>${esc(edgeTip(e))}</title>
        <path class="h-halo" d="${ed.d}"/><path class="h-e" d="${ed.d}"/><circle class="h-pin" cx="${ed.x0}" cy="${ed.y0}" r="2.4"/>
        <path class="h-ah" d="M${f1(ed.xe - 4)},${f1(tipY - 7.5)} Q${f1(ed.xe)},${f1(tipY - 5.8)} ${f1(ed.xe + 4)},${f1(tipY - 7.5)} L${f1(ed.xe)},${f1(tipY)} Z"/></g>`;
    };
    edgesSvg = `<g class="h-trunks">${(pre.trunks || []).map(preTrunkSvg).join('')}</g><g class="h-elinks">${(pre.edges || []).map(preEdgeSvg).join('')}</g>`;
  } else {
  const compProvs = [...N.values()].filter((n) => byProv.has(n.key)).sort((a, b) => a.t - b.t || a.cx - b.cx);

  // edges: smooth organic tapered cubic-Bézier spline rivers that merge tangentially per provider;
  // individual edge centerlines are recorded during trunk construction for crisp single-user highlighting
  const swOf = (cnt, isF) => (isF
    ? Math.min(4.6, 1.05 + 0.72 * Math.sqrt(Math.max(0, cnt - 1)))
    : Math.min(5.0, 1.3 + 1.08 * Math.sqrt(Math.max(0, cnt - 1))));
  const smoothstep = (e0, e1, x) => {
    if (e1 <= e0) return x >= e1 ? 1 : 0;
    const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)));
    return t * t * (3 - 2 * t);
  };
  const cubicEval = (c, t) => {
    const [p0, p1, p2, p3] = c, mt = 1 - t, mt2 = mt * mt, t2 = t * t;
    const x = mt2 * mt * p0[0] + 3 * mt2 * t * p1[0] + 3 * mt * t2 * p2[0] + t2 * t * p3[0];
    const y = mt2 * mt * p0[1] + 3 * mt2 * t * p1[1] + 3 * mt * t2 * p2[1] + t2 * t * p3[1];
    const dx = 3 * mt2 * (p1[0] - p0[0]) + 6 * mt * t * (p2[0] - p1[0]) + 3 * t2 * (p3[0] - p2[0]);
    const dy = 3 * mt2 * (p1[1] - p0[1]) + 6 * mt * t * (p2[1] - p1[1]) + 3 * t2 * (p3[1] - p2[1]);
    const ddx = 6 * mt * (p2[0] - 2 * p1[0] + p0[0]) + 6 * t * (p3[0] - 2 * p2[0] + p1[0]);
    const ddy = 6 * mt * (p2[1] - 2 * p1[1] + p0[1]) + 6 * t * (p3[1] - 2 * p2[1] + p1[1]);
    return { x, y, dx, dy, ddx, ddy };
  };
  const splitCubic = (c, t) => {
    const [p0, p1, p2, p3] = c;
    const lp = (a, b) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    const a = lp(p0, p1), b = lp(p1, p2), d = lp(p2, p3);
    const e = lp(a, b), f = lp(b, d), g = lp(e, f);
    return { left: [p0, a, e, g], right: [g, f, d, p3] };
  };
  /** build a C1-smooth vertical-in / vertical-out organic S-spline from (x0,y0) to (x1,y1) with vertical bias u in (0,1).
      Uses a 2-cubic glide through the inflection point for wide sweeps with generous turning radii
      proportional to vertical leg heights and gentle inflection shift matching u. */
  const makeSpine = (x0, y0, x1, y1, u, yClear = y0, converge = false) => {
    const dx = x1 - x0, adx = Math.abs(dx), dy = y1 - y0;
    if (dy <= 0.5) return [[[x0, y0], [x0, y0], [x1, y1], [x1, y1]]];
    const pad = Math.min(22, dy * 0.26);
    const ymLo = Math.max(yClear + 4, y0 + pad), ymHi = y1 - pad;
    const ym = ymLo <= ymHi ? Math.max(ymLo, Math.min(ymHi, y0 + u * dy)) : (y0 + y1) / 2;
    if (adx < 28) {
      const y1c = Math.max(yClear, y0 + (ym - y0) * 0.85);
      const y2c = y1 - (y1 - ym) * (converge ? 0.58 : 0.85);
      return [[[x0, y0], [x0, y1c], [x1, y2c], [x1, y1]]];
    }
    const dir = dx >= 0 ? 1 : -1;
    const uEff = (ym - y0) / dy;
    const xFrac = Math.max(0.32, Math.min(0.68, 0.5 + 0.40 * (uEff - 0.5)));
    const xm = x0 + dx * xFrac;
    const span1 = Math.abs(xm - x0), span2 = Math.abs(x1 - xm);
    const topDrop = Math.max(4, ym - y0), botDrop = Math.max(4, y1 - ym);
    const y1c = Math.max(yClear, y0 + topDrop * 0.86);
    const y2c = y1 - botDrop * (converge ? 0.78 : 0.86);
    const d1 = Math.max(2, y1c - y0), d2 = Math.max(2, y1 - y2c);
    const turn1 = Math.min(span1 * 0.62, Math.max(6, d1 * 1.55));
    const turn2 = Math.min(span2 * 0.62, Math.max(6, d2 * (converge ? 1.45 : 1.55)));
    const tx1 = Math.max(2, span1 - turn1), tx2 = Math.max(2, span2 - turn2);
    const slope = (dy * 0.28) / Math.max(adx, 1);
    const ty1Max = Math.min(topDrop * 0.72, Math.max(1, ym - y0 - 2));
    const ty2Max = Math.min(botDrop * 0.72, Math.max(1, y1 - ym - 2));
    const r = Math.max(0.01, Math.min(slope, ty1Max / tx1, ty2Max / tx2));
    const ty1 = tx1 * r, ty2 = tx2 * r;
    return [
      [[x0, y0], [x0, y1c], [xm - dir * tx1, ym - ty1], [xm, ym]],
      [[xm, ym], [xm + dir * tx2, ym + ty2], [x1, y2c], [x1, y1]],
    ];
  };
  const evalSpline = (cubics, s) => {
    const n = cubics.length;
    const scaled = Math.max(0, Math.min(n, s * n));
    const idx = Math.min(n - 1, Math.floor(scaled));
    const t = scaled - idx;
    return { idx, t, ...cubicEval(cubics[idx], t) };
  };
  const tailSpline = (cubics, s) => {
    const n = cubics.length;
    if (s >= 1 - 1e-4) return [];
    if (s <= 1e-4) return cubics.slice();
    const scaled = s * n, idx = Math.min(n - 1, Math.floor(scaled)), t = scaled - idx;
    const out = [splitCubic(cubics[idx], t).right];
    for (let i = idx + 1; i < n; i++) out.push(cubics[i]);
    return out;
  };
  /** find parameter s on spine where x has moved past targetX in direction dir AND y >= minY */
  const findSpineJoin = (cubics, targetX, minY, dir) => {
    let lo = 0, hi = 1;
    for (let it = 0; it < 14; it++) {
      const mid = (lo + hi) / 2;
      const p = evalSpline(cubics, mid);
      if ((p.x - targetX) * dir >= 0 && p.y >= minY) hi = mid; else lo = mid;
    }
    return hi;
  };
  /** smooth cubic tributary leaving (x0,y0) vertically and arriving strictly tangent to unit vector (ux,uy) at J */
  const makeTribCubic = (x0, y0, J, ux, uy, yClear = y0) => {
    const dx = J[0] - x0, dy = J[1] - y0;
    const dist = Math.hypot(dx, dy);
    if (dist < 0.5 || dy <= 0.5) return [[x0, y0], [x0, y0], J, J];
    const d1 = Math.min(dy * 0.94, Math.max(yClear - y0, Math.min(dy * 0.94, Math.max(dy * 0.76, dist * 0.22))));
    let d2 = Math.min(dist * 0.54, (dy * 0.92) / Math.max(0.18, uy));
    if (Math.abs(ux) > 1e-4) d2 = Math.min(d2, (Math.abs(dx) * 0.94) / Math.abs(ux));
    if (uy > 1e-4) d2 = Math.min(d2, (dy * 0.92) / uy);
    d2 = Math.max(2, d2);
    return [[x0, y0], [x0, y0 + d1], [J[0] - d2 * ux, J[1] - d2 * uy], J];
  };
  /** convert a sequence of cubics + smoothly varying half-width h(s) (with derivative dh/ds) into a closed C1 Hermite
      filled ribbon outline using exact analytical normal offsets (preserving true perpendicular thickness everywhere) */
  const ribbonFromCubics = (cubics, halfWAt, segsPer = 6) => {
    const n = cubics.length;
    if (!n) return '';
    const eps = 1e-3;
    const sample = (ci, t) => {
      const s = (ci + t) / n;
      const p = cubicEval(cubics[ci], t);
      const len = Math.hypot(p.dx, p.dy) || 1e-6;
      const ux = p.dx / len, uy = p.dy / len;
      const nx = uy, ny = -ux;
      // derivative of unit normal wrt cubic local t
      const adot = p.ddx * ux + p.ddy * uy;
      const dux = (p.ddx - adot * ux) / len, duy = (p.ddy - adot * uy) / len;
      const dnx = duy, dny = -dux;
      const h = halfWAt(s);
      const dhds = (halfWAt(Math.min(1, s + eps)) - halfWAt(Math.max(0, s - eps))) / (Math.min(1, s + eps) - Math.max(0, s - eps) || 1);
      const dhdt = dhds / n;
      // right & left points and tangents wrt local t (clamped along flow so tight bends never self-intersect)
      const rx = p.x + h * nx, ry = p.y + h * ny;
      const lx = p.x - h * nx, ly = p.y - h * ny;
      const clampTan = (tx, ty) => {
        const fwd = tx * ux + ty * uy, lat = tx * nx + ty * ny;
        const mf = Math.max(fwd, len * 0.28);
        return [mf * ux + lat * nx, mf * uy + lat * ny];
      };
      const [rdx, rdy] = clampTan(p.dx + dhdt * nx + h * dnx, p.dy + dhdt * ny + h * dny);
      const [ldx, ldy] = clampTan(p.dx - dhdt * nx - h * dnx, p.dy - dhdt * ny - h * dny);
      return { rx, ry, rdx, rdy, lx, ly, ldx, ldy };
    };
    const rSegs = [], lSegs = [];
    for (let ci = 0; ci < n; ci++) {
      const dt = 1 / segsPer;
      const pts = [];
      for (let k = 0; k <= segsPer; k++) pts.push(sample(ci, k * dt));
      for (let k = 0; k < segsPer; k++) {
        const a = pts[k], b = pts[k + 1], f = dt / 3;
        rSegs.push([[a.rx, a.ry], [a.rx + a.rdx * f, a.ry + a.rdy * f], [b.rx - b.rdx * f, b.ry - b.rdy * f], [b.rx, b.ry]]);
        lSegs.push([[b.lx, b.ly], [b.lx - b.ldx * f, b.ly - b.ldy * f], [a.lx + a.ldx * f, a.ly + a.ldy * f], [a.lx, a.ly]]);
      }
    }
    lSegs.reverse();
    let d = `M${f1(rSegs[0][0][0])},${f1(rSegs[0][0][1])}`;
    for (const [, c1, c2, p3] of rSegs) d += ` C${f1(c1[0])},${f1(c1[1])} ${f1(c2[0])},${f1(c2[1])} ${f1(p3[0])},${f1(p3[1])}`;
    d += ` L${f1(lSegs[0][0][0])},${f1(lSegs[0][0][1])}`;
    for (const [, c1, c2, p3] of lSegs) d += ` C${f1(c1[0])},${f1(c1[1])} ${f1(c2[0])},${f1(c2[1])} ${f1(p3[0])},${f1(p3[1])}`;
    return `${d} Z`;
  };
  const vRibbon = (x, y1, y2, w1, w2) => {
    const len = y2 - y1;
    if (len < 0.15) return '';
    const h1 = w1 / 2, h2 = w2 / 2;
    if (Math.abs(h1 - h2) < 0.05) {
      return `M${f1(x - h1)},${f1(y1)} L${f1(x - h1)},${f1(y2)} L${f1(x + h1)},${f1(y2)} L${f1(x + h1)},${f1(y1)} Z`;
    }
    const yc = (y1 + y2) / 2;
    return `M${f1(x - h1)},${f1(y1)} C${f1(x - h1)},${f1(yc)} ${f1(x - h2)},${f1(yc)} ${f1(x - h2)},${f1(y2)} L${f1(x + h2)},${f1(y2)} C${f1(x + h2)},${f1(yc)} ${f1(x + h1)},${f1(yc)} ${f1(x + h1)},${f1(y1)} Z`;
  };
  const cubicsToD = (cubics) => {
    if (!cubics.length) return '';
    let d = `M${f1(cubics[0][0][0])},${f1(cubics[0][0][1])}`;
    for (const [, c1, c2, p3] of cubics) d += ` C${f1(c1[0])},${f1(c1[1])} ${f1(c2[0])},${f1(c2[1])} ${f1(p3[0])},${f1(p3[1])}`;
    return d;
  };

  const edgePaths = new Map();
  const edgeSvg = (e) => {
    const a = byKey(e.a), xe = e.xs[byKey(e.b).t], ye = yIn(e.b), tipY = ye - 2.2;
    const x0 = e.xs[a.t], y0 = yOut(a);
    const segs = edgePaths.get(e) || [];
    const d = segs.length ? `${segs.join(' ')} L${f1(xe)},${f1(tipY - 5.2)}` : `M${f1(x0)},${f1(y0)} L${f1(xe)},${f1(tipY - 5.2)}`;
    const sw = e.kind === 'f' ? 1.6 : 2.1;
    info.set(e.id, `<b>${esc(a.label)}</b> · built from <b>${esc(byKey(e.b).label)}</b>: ${esc(why(e))}`);
    return `<g class="h-edge${e.kind === 'f' ? ' f' : ''}" data-id="${e.id}" data-a="${esc(e.a)}" data-b="${esc(e.b)}" style="--sw:${f1(sw)}px"><title>${esc(edgeTip(e))}</title>
      <path class="h-halo" d="${d}"/><path class="h-e" d="${d}"/><circle class="h-pin" cx="${f1(x0)}" cy="${f1(y0)}" r="2.4"/>
      <path class="h-ah" d="M${f1(xe - 4)},${f1(tipY - 7.5)} Q${f1(xe)},${f1(tipY - 5.8)} ${f1(xe + 4)},${f1(tipY - 7.5)} L${f1(xe)},${f1(tipY)} Z"/></g>`;
  };
  const trunkSvg = (pk) => {
    const es = byProv.get(pk);
    if (!es || !es.length) return '';
    const b = byKey(pk), isF = b.kind === 'f', [tMin, tb] = provSpan(pk);
    const xe = es[0].xs[tb], ye = yIn(pk), tipY = ye - 2.2;
    const swEnd = swOf(es.length, isF);
    const ahW = Math.max(4.0, swEnd * 1.15 + 2.0), ahH = Math.max(7.5, swEnd * 1.35 + 4.5), notch = Math.min(2.2, ahH * 0.24);
    portInfo.set(pk, { x: xe, y: ye, w: Math.max(12, Math.min(28, ahW * 1.9)) });
    const shapes = [], hits = [], pins = [];
    const addShape = (d, hitD) => {
      if (d) shapes.push(d);
      if (hitD) hits.push(`<path class="h-hit" d="${hitD}"/>`);
    };
    const appendEdgeSeg = (list, segD) => {
      for (const e of list) {
        if (!edgePaths.has(e)) edgePaths.set(e, []);
        const arr = edgePaths.get(e);
        arr.push(arr.length ? segD.replace(/^M[^ ]+/, '') : segD);
      }
    };
    for (let t = tMin; t < tb; t++) {
      const cont = es.filter((e) => byKey(e.a).t < t);
      const fresh = es.filter((e) => byKey(e.a).t === t);
      const gapTop = rowTop[t] + rowH(t);
      const raw = [];
      if (cont.length) {
        const cx = cont[0].xs[t], wC = swOf(cont.length, isF);
        // keep continuing trunk cleanly vertical inside row t's inter-node gutter so it never clips a box
        addShape(vRibbon(cx, rowTop[t] - 0.3, gapTop + 0.3, wC, wC), `M${f1(cx)},${f1(rowTop[t])} L${f1(cx)},${f1(gapTop)}`);
        appendEdgeSeg(cont, `M${f1(cx)},${f1(rowTop[t])} L${f1(cx)},${f1(gapTop)}`);
        raw.push({ x: cx, yTop: gapTop, w: cont.length, es: cont.slice() });
      }
      for (const e of fresh) {
        const y0 = yOut(byKey(e.a));
        raw.push({ x: e.xs[t], yTop: y0, w: 1, es: [e] });
        pins.push(`<circle class="h-pin" cx="${f1(e.xs[t])}" cy="${f1(y0)}" r="2.3"/>`);
      }
      const streams = [];
      for (const u of raw) {
        const ex = streams.find((q) => Math.abs(q.x - u.x) < 0.5);
        if (ex) { ex.w += u.w; ex.yTop = Math.min(ex.yTop, u.yTop); ex.es.push(...u.es); }
        else streams.push({ ...u, es: u.es.slice() });
      }
      const totalW = cont.length + fresh.length, wTot = swOf(totalW, isF);
      const xDown = (cont[0] || fresh[0]).xs[t + 1];
      const isFinal = t + 1 === tb;
      const yBot = isFinal ? tipY - ahH + notch + 0.6 : rowTop[t + 1] + 0.4;
      const s = gapSegs[t].find((q) => q.key === `p:${pk}`);
      const nl = gapTracks[t] || 1;
      const lv = s && s.lv !== undefined ? s.lv : (nl - 1) / 2;
      // spread inflection vertically across [0.27, 0.73] according to crossing-minimized lv; symmetric 0.5 when uncrowded
      const uFlex = nl <= 1 ? 0.5 : 0.5 + (lv / (nl - 1) - 0.5) * Math.min(0.46, 0.14 * (nl - 1));

      // pure vertical drop (single aligned stream)
      if (streams.length === 1 && Math.abs(streams[0].x - xDown) <= 0.5) {
        const st = streams[0], w0 = swOf(st.w, isF);
        addShape(vRibbon(xDown, st.yTop, yBot, w0, wTot), `M${f1(xDown)},${f1(st.yTop)} L${f1(xDown)},${f1(yBot)}`);
        appendEdgeSeg(st.es, `M${f1(xDown)},${f1(st.yTop)} L${f1(xDown)},${f1(yBot)}`);
        continue;
      }

      const neck = isFinal ? Math.min(8, Math.max(3.5, (yBot - gapTop) * 0.16)) : (streams.length > 1 ? 4 : 0);
      const yMerge = yBot - neck;
      const left = streams.filter((u) => u.x < xDown - 0.5).sort((a, q) => a.x - q.x);
      const right = streams.filter((u) => u.x > xDown + 0.5).sort((a, q) => q.x - a.x);
      const mid = streams.filter((u) => Math.abs(u.x - xDown) <= 0.5);
      const midW = mid.reduce((a, u) => a + u.w, 0);
      const wM = midW ? swOf(midW, isF) : 0;
      const multiSide = (left.length > 0 && right.length > 0) || mid.length > 0;
      const neckSeg = (xFrom) => {
        if (neck <= 0.2) return Math.abs(xFrom - xDown) > 0.15 ? ` L${f1(xDown)},${f1(yBot)}` : '';
        if (Math.abs(xFrom - xDown) <= 0.15) return ` L${f1(xDown)},${f1(yBot)}`;
        const ym = (yMerge + yBot) / 2;
        return ` C${f1(xFrom)},${f1(ym)} ${f1(xDown)},${f1(ym)} ${f1(xDown)},${f1(yBot)}`;
      };

      const buildRiverSide = (side, dir) => {
        if (!side.length) return 0;
        const sideCnt = side.reduce((a, u) => a + u.w, 0);
        const wSideEnd = swOf(sideCnt, isF);
        // align this river's outer wall flush with the merged downward trunk's outer wall at yMerge
        const xTarget = multiSide ? xDown - dir * Math.max(0, (wTot - wSideEnd) / 2) : xDown;
        const outer = side[0];
        const uSide = side.length > 1 ? Math.max(0.32, uFlex) : uFlex;
        const spine = makeSpine(outer.x, outer.yTop, xTarget, yMerge, uSide, gapTop, multiSide);
        // collect tributary merges along this river spine so width widens smoothly at every confluence
        const ramps = [];
        let cum = outer.w;
        const w0 = swOf(cum, isF);
        appendEdgeSeg(outer.es, cubicsToD(spine) + neckSeg(xTarget));
        for (let i = 1; i < side.length; i++) {
          const u = side[i], wU = swOf(u.w, isF);
          const rem = (xTarget - u.x) * dir;
          const cumNext = cum + u.w, wPrev = swOf(cum, isF), wNext = swOf(cumNext, isF);
          let sJoin = 1;
          if (rem > 28) {
            const xAim = u.x + dir * Math.min(rem * 0.62, Math.max(34, rem * 0.42));
            const minDrop = Math.min(28, (yMerge - u.yTop) * 0.48);
            sJoin = findSpineJoin(spine, xAim, u.yTop + minDrop, dir);
          }
          const jp = evalSpline(spine, sJoin);
          const jLen = Math.hypot(jp.dx, jp.dy) || 1;
          const ux = jp.dx / jLen, uy = jp.dy / jLen;
          const tribC = sJoin >= 0.98
            ? makeSpine(u.x, u.yTop, xTarget, yMerge, Math.min(0.73, uFlex + 0.08), gapTop, true)
            : [makeTribCubic(u.x, u.yTop, [jp.x, jp.y], ux, uy, gapTop)];
          const hStart = wU / 2, hEnd = Math.min(wU, wNext) / 2;
          const tribRib = ribbonFromCubics(tribC, (s) => hStart + (hEnd - hStart) * smoothstep(0.15, 0.95, s), 6);
          const tribD = cubicsToD(tribC);
          addShape(tribRib, tribD);
          const tail = sJoin >= 0.98 ? [] : tailSpline(spine, sJoin);
          const tailD = tail.length ? cubicsToD(tail).replace(/^M[^ ]+/, '') : '';
          appendEdgeSeg(u.es, tribD + tailD + neckSeg(xTarget));
          ramps.push({ s: sJoin, dw: (wNext - wPrev) / 2 });
          cum = cumNext;
        }
        // evaluate smooth half-width along the main river spine (widening organically around each join point)
        const halfWAt = (sv) => {
          let h = w0 / 2;
          for (const rm of ramps) h += rm.dw * smoothstep(Math.max(0, rm.s - 0.09), Math.min(1, rm.s + 0.07), sv);
          return h;
        };
        const segsPer = Math.abs(xTarget - outer.x) > 160 ? 8 : 6;
        addShape(ribbonFromCubics(spine, halfWAt, segsPer), cubicsToD(spine));
        return wSideEnd;
      };

      buildRiverSide(left, 1);
      buildRiverSide(right, -1);

      if (mid.length) {
        const yTopM = Math.min(...mid.map((u) => u.yTop));
        // if mid merges with only one side, flare its opposite edge smoothly into wTot
        if (!left.length || !right.length) {
          const dir = left.length ? 1 : -1;
          const hM = wM / 2, hT = wTot / 2;
          const yFlare = Math.max(yTopM, yMerge - Math.min(20, (yMerge - yTopM) * 0.55));
          const yc = (yFlare + yMerge) / 2;
          const xL0 = xDown - hM, xR0 = xDown + hM;
          const xL1 = dir > 0 ? xDown - hM : xDown - hT;
          const xR1 = dir > 0 ? xDown + hT : xDown + hM;
          addShape(`M${f1(xL0)},${f1(yTopM)} L${f1(xL0)},${f1(yFlare)} C${f1(xL0)},${f1(yc)} ${f1(xL1)},${f1(yc)} ${f1(xL1)},${f1(yMerge)} L${f1(xR1)},${f1(yMerge)} C${f1(xR1)},${f1(yc)} ${f1(xR0)},${f1(yc)} ${f1(xR0)},${f1(yFlare)} L${f1(xR0)},${f1(yTopM)} Z`, `M${f1(xDown)},${f1(yTopM)} L${f1(xDown)},${f1(yMerge)}`);
        } else {
          addShape(vRibbon(xDown, yTopM, yMerge + 0.4, wM, wM), `M${f1(xDown)},${f1(yTopM)} L${f1(xDown)},${f1(yMerge)}`);
        }
        appendEdgeSeg(mid.flatMap((u) => u.es), `M${f1(xDown)},${f1(yTopM)} L${f1(xDown)},${f1(yBot)}`);
      }
      if (neck > 0.2) {
        addShape(vRibbon(xDown, yMerge - 0.4, yBot, wTot, wTot), `M${f1(xDown)},${f1(yMerge)} L${f1(xDown)},${f1(yBot)}`);
      }
    }
    const tid = `t:${pk}`;
    const users = [...new Set(es.map((e) => e.a))];
    const who = users.map((k) => byKey(k).label);
    if (es.length === 1) {
      info.set(tid, `<b>${esc(byKey(es[0].a).label)}</b> · built from <b>${esc(b.label)}</b>: ${esc(why(es[0]))}`);
    } else {
      info.set(tid, `<b>${esc(and(who))}</b> are built from <b>${esc(b.label)}</b> (${es.length} blocks merged)<br>${items(es.map((e) => [byKey(e.a).label, cut(why(e), 110)]))}`);
    }
    const tip = es.length === 1
      ? edgeTip(es[0])
      : `${and(who)} are built from ${b.label} (${es.length} blocks merged)\n${es.map((e) => `- ${byKey(e.a).label}: ${why(e)}`).join('\n')}`;
    const ahD = `M${f1(xe - ahW)},${f1(tipY - ahH)} Q${f1(xe)},${f1(tipY - ahH + notch)} ${f1(xe + ahW)},${f1(tipY - ahH)} L${f1(xe)},${f1(tipY)} Z`;
    const halos = shapes.map((d) => `<path class="h-halo" d="${d}"/>`).join('') + `<path class="h-halo" d="${ahD}"/>`;
    const ribs = shapes.map((d) => `<path class="h-rib" d="${d}"/>`).join('');
    return `<g class="h-trunk${isF ? ' f' : ''}" data-id="${esc(tid)}" data-b="${esc(pk)}" data-as="${esc(users.join('|'))}"><title>${esc(tip)}</title><g class="h-halos">${halos}</g><g class="h-paint">${ribs}${pins.join('')}<path class="h-ah" d="${ahD}"/></g>${hits.join('')}</g>`;
  };
  // paint foundation trunks underneath, then larger multi-user trunks, then compact local trunks on top
  const provOrder = [
    ...F.map((fn) => fn.key).filter((pk) => byProv.has(pk)),
    ...compProvs.map((n) => n.key).sort((a, b) => byProv.get(b).length - byProv.get(a).length),
  ];
  edgesSvg = `<g class="h-trunks">${provOrder.map(trunkSvg).join('')}</g><g class="h-elinks">${[...FE, ...CE].map(edgeSvg).join('')}</g>`;
  } /* end else runtime edgesSvg */

  // component nodes (links to their tab; a group opens its first member, the caption and list name them all)
  const outsOf = (k) => E.filter((e) => e.a === k);
  const insOf = (k) => E.filter((e) => e.b === k);
  const nodeSvg = (n) => {
    const c0 = byId[n.ids[0]], m = metaOf(n), subs = subLines(n), y0 = rowTop[n.t], h = P.h[n.t], w = n.w, x = n.x;
    const from = outsOf(n.key), usedE = insOf(n.key), used = usedE.map((e) => byKey(e.a).label);
    const tip = (n.group ? `${n.label}: ${plural(n.ids.length, 'generator')}\n${names(n.ids).join(', ')}` : `${n.label} — ${c0.title}`) +
      (m.text ? `\ncommit: ${m.sha}${m.date ? ` (updated ${m.date})` : ''}` : '') +
      `\n${subs.join('\n')}` + (from.length ? `\nbuilt from: ${from.map((e) => byKey(e.b).label).join(', ')}` : '') + (used.length ? `\nused in: ${used.join(', ')}` : '');
    // the screen-reader label carries what the link tooltips show on hover (reuse counts, roles)
    const fromTxt = from.map((e) => `${byKey(e.b).label} (${why(e)})`);
    const aria = `${n.label}, ${tierName(n.t)} tier: ${subs.join(', ')}${n.group ? `, ${n.ids.length} generators (${names(n.ids).join(', ')})` : ''}${m.text ? `, commit ${m.sha}${m.date ? `, updated ${m.date}` : ''}` : ''}.` +
      (fromTxt.length ? ` Built from ${fromTxt.join('; ')}.` : '') + (used.length ? ` Used in ${and(used)}.` : '');
    info.set(n.key, [`<b>${esc(n.label)}</b> · ${n.group ? `${plural(n.ids.length, 'generator')} (${esc(names(n.ids).join(', '))}) · ` : ''}${subs.map(esc).join(' · ')}${m.text ? ` · <code>${esc(m.sha)}</code>${m.date ? ` (${esc(m.date)})` : ''}` : ''}`,
      from.length ? `Built from ${items(from.map((e) => [byKey(e.b).label, cut(why(e), 120)]))}` : '',
      used.length ? `Used in ${items(usedE.map((e) => [byKey(e.a).label, cut(why(e), 80)]))}` : ''].filter(Boolean).join('<br>'));
    const st = P.stack, stHalf = st / 2, boxR = P.r, ringR = boxR + 2.4;
    const stack = n.group ? `<rect class="h-stack" x="${f1(x + st)}" y="${f1(y0 + st)}" width="${f1(w)}" height="${f1(h)}" rx="${f1(boxR)}"/><rect class="h-stack" x="${f1(x + stHalf)}" y="${f1(y0 + stHalf)}" width="${f1(w)}" height="${f1(h)}" rx="${f1(boxR)}"/>` : '';
    const nm = P.names(n), lh = P.nameFs + P.nameLhAdd, slh = P.subLh;
    const { ps, lw, rw } = P.subW(n), colonX = n.cx + (lw - 3.2 - rw) / 2;
    const topPad = P.wide ? 15.5 : 14.2, botPad = P.wide ? 9.5 : 8.8;
    const ny = y0 + topPad;
    const my = y0 + h - botPad;
    const titleBot = ny + (nm.length - 1) * lh + 1.4;
    const subCap = P.subFs * 0.73, metaCap = P.metaFs * 0.73;
    const zoneBot = m.text ? my - metaCap : y0 + h - (P.wide ? 8.5 : 7.5);
    const sy = (titleBot + zoneBot) / 2 + subCap / 2 - (Math.max(0, ps.length - 1) * slh) / 2;
    const pi = portInfo.get(n.key);
    const portEl = pi ? `<rect class="h-port" x="${f1(pi.x - pi.w / 2)}" y="${f1(pi.y - 2)}" width="${f1(pi.w)}" height="4" rx="2"/>` : '';
    return `<a class="h-node t${band[n.t] === 0 && L > 0 ? ' top' : ''}" data-k="${esc(n.key)}" href="${tabHref(n.ids[0])}" aria-label="${esc(aria)}"><title>${esc(tip)}</title>
      <rect class="h-ring" x="${f1(x - 3.5)}" y="${f1(y0 - 3.5)}" width="${f1(w + 7 + (n.group ? st : 0))}" height="${f1(h + 7 + (n.group ? st : 0))}" rx="${f1(ringR)}"/>${stack}
      <rect class="h-box" x="${f1(x)}" y="${f1(y0)}" width="${f1(w)}" height="${f1(h)}" rx="${f1(boxR)}"/>${portEl}
      ${nm.map((s, i) => `<text class="h-name" x="${f1(n.cx)}" y="${f1(ny + i * lh)}">${esc(hierFit(s, P.nameFs, 700, w - 14))}</text>`).join('')}
      ${ps.map(([k, v], i) => (k ? `<text class="h-sub-k" x="${f1(colonX)}" y="${f1(sy + i * slh)}">${esc(k)}</text><text class="h-sub-v" x="${f1(colonX + 3.2)}" y="${f1(sy + i * slh)}">${esc(v)}</text>` : `<text class="h-sub" x="${f1(n.cx)}" y="${f1(sy + i * slh)}">${esc(hierFit(v, P.subFs, 500, w - 12, HIER_SUB_FONT, 0.01))}</text>`)).join('')}
      ${m.text ? `<text class="h-meta" x="${f1(n.cx)}" y="${f1(my)}">${esc(hierFit(m.text, P.metaFs, 400, w - 11))}</text>` : ''}</a>`;
  };
  // foundation slabs (not tabs: focusable for the trace, tooltip and caption list the users and their roles)
  const slabSvg = (fn) => {
    const y0 = rowTop[FL], h = P.slabH, x = fn.x, w = fn.w, used = [...fn.use.keys()], ds = dlines(fn);
    const tech = fn.f.technology ? techLabel(fn.f.technology) : '';
    const tip = `${fn.label}${tech ? ` (${tech})` : ''}${ds.length ? `\n${ds.join('\n')}` : ''}\n` +
      (used.length ? `used by ${plural(used.length, 'generator')}, which ${used.length === 1 ? 'has' : 'have'} ${plural(fn.designs, 'design')} with the current options:\n${[...fn.use].map(([id, s]) => `- ${byId[id]?.name || id}${byId[id]?.group ? ` (${byId[id].group})` : ''}: ${[...s].join('; ') || 'no role given'}`).join('\n')}` : 'not used by any generator yet');
    const aria = `${fn.label}, foundation library${tech ? ` (${tech})` : ''}${ds.length ? `: ${ds.join('; ')}` : ''}. ${used.length ? `Used by ${plural(used.length, 'generator')} with ${plural(fn.designs, 'design')}: ${[...fn.use].map(([id, s]) => `${byId[id]?.name || id}${s.size ? ` as ${[...s].join('; ')}` : ''}`).join(', ')}` : 'Not used by any generator yet'}.`;
    info.set(fn.key, `<b>${esc(fn.label)}</b> · ${used.length ? `used by ${plural(used.length, 'generator')} (${plural(fn.designs, 'design')})` : 'not used by any generator yet'}${ds.length ? `<br>${ds.map(esc).join(' · ')}` : ''}${used.length ? `<br>${items([...byRole(fn.use)].map(([r, ids]) => [names(ids).join(', '), r]), 420)}` : ''}`);
    let yy = y0 + 23 + (h - slabBody(fn.lines.length)) / 2;
    const fnFs = P.slabNameFs || (P.wide ? 14 : 13);
    let txt = `<text class="h-fname" x="${f1(x + 16)}" y="${f1(yy)}">${esc(hierFit(fn.label, fnFs, 700, w - 32))}</text>`;
    if (fn.cntFits) txt += `<text class="h-fcount" x="${f1(x + w - 16)}" y="${f1(yy)}">${esc(fn.cnt)}</text>`;
    for (const ln of fn.lines) {
      yy += 17;
      if (ln.v !== undefined) {
        if (ln.k) txt += `<text class="h-fsub-k" x="${f1(fn.colonX)}" y="${f1(yy)}">${esc(ln.k)}</text>`;
        txt += `<text class="${ln.cls}" x="${f1(fn.colonX + 5)}" y="${f1(yy)}">${esc(ln.v)}</text>`;
      } else {
        txt += `<text class="${ln.cls}" x="${f1(x + 16)}" y="${f1(yy)}">${esc(ln.text)}</text>`;
      }
    }
    const pi = portInfo.get(fn.key);
    const portEl = pi ? `<rect class="h-port" x="${f1(pi.x - pi.w / 2)}" y="${f1(pi.y - 2)}" width="${f1(pi.w)}" height="4" rx="2"/>` : '';
    return `<g class="h-node h-found${used.length ? '' : ' unused'}" data-k="${esc(fn.key)}" tabindex="0" role="graphics-symbol" aria-label="${esc(aria)}"><title>${esc(tip)}</title>
      <rect class="h-ring" x="${f1(x - 4)}" y="${f1(y0 - 4)}" width="${f1(w + 8)}" height="${h + P.depth + 8}" rx="12"/>
      <rect class="h-slab-side" x="${f1(x)}" y="${f1(y0 + P.depth)}" width="${f1(w)}" height="${h}" rx="8"/>
      <rect class="h-slab" x="${f1(x)}" y="${f1(y0)}" width="${f1(w)}" height="${h}" rx="8"/>${portEl}${txt}</g>`;
  };
  const emptySvg = (tp, i) => {
    const h = emptyH, y0 = i * topBandH + (topBandH - h) / 2, boxR = P.r, ringR = boxR + 2.4;
    const w = Math.min(stageW - 20, Math.max(P.minW, hierTextW(tp.boxName, P.nameFs, 700) + 28, hierSubTextW(tp.boxSub, P.subFs) + 26));
    const x = sx0 + (stageW - w) / 2, cx = x + w / 2, ny = y0 + h / 2 - 2, sy = ny + 12.8;
    const tip = `${tp.name} tier — ${tp.desc}\n${tp.boxSub}`;
    const aria = `${tp.name} tier (${tp.desc}): ${tp.boxSub}.`;
    info.set(tp.key, `<b>${esc(tp.name)} tier</b> · ${esc(tp.desc)} — ${esc(tp.boxSub)}`);
    return `<g class="h-node empty" data-k="${esc(tp.key)}" tabindex="0" role="graphics-symbol" aria-label="${esc(aria)}"><title>${esc(tip)}</title>
      <rect class="h-ring" x="${f1(x - 3.5)}" y="${f1(y0 - 3.5)}" width="${f1(w + 7)}" height="${h + 7}" rx="${f1(ringR)}"/>
      <rect class="h-box" x="${f1(x)}" y="${f1(y0)}" width="${f1(w)}" height="${h}" rx="${f1(boxR)}"/>
      <text class="h-name" x="${f1(cx)}" y="${f1(ny)}">${esc(hierFit(tp.boxName, P.nameFs, 700, w - 14))}</text>
      <text class="h-sub" x="${f1(cx)}" y="${f1(sy)}">${esc(hierFit(tp.boxSub, P.subFs, 500, w - 12, HIER_SUB_FONT, 0.01))}</text></g>`;
  };
  const nodesSvg = TOP_TIERS.map(emptySvg).join('') + R.flat().map(nodeSvg).join('') + F.map(slabSvg).join('');

  /* ---- legend and caption */
  const key = (cls) => `<svg class="h-key${cls}" viewBox="0 0 30 10" width="30" height="10" aria-hidden="true"><path class="h-e" d="M3,5 H22"/><circle class="h-pin" cx="3" cy="5" r="2.3"/><path class="h-ah" d="M22,1.4 L29,5 L22,8.6 Z"/></svg>`;
  const widths = `<svg class="h-key${CE.length ? '' : ' f'}" viewBox="0 0 30 10" width="30" height="10" aria-hidden="true"><path class="h-e" d="M2,2.5 H28" style="--sw:1.25px"/><path class="h-e" d="M2,7.5 H28" style="--sw:3.25px"/></svg>`;
  const legend = (CE.length ? `<span>${key('')}built from a generator</span>` : '') +
    ([...byProv.values()].some((es) => es.length > 1) ? `<span>${widths}wider: more blocks merged</span>` : '') +
    (FE.length ? `<span>${key(' f')}built from a foundation library</span>` : '');
  HIER.hint = `${W > avail + 1 ? 'Scroll sideways for the whole diagram. ' : ''}Point at a block or a link, or Tab to a block, to trace it and read how it is built here; click a block to open its tab. Design counts follow the global options${CE.length ? '; reuse counts on links cover the whole catalog' : ''}.`;
  const tierRows = groups.filter(([t]) => t !== FL).map(([t, t1]) => [tierNum(t), tierName(t), R.slice(t, t1 + 1).flat()]);
  const label = `Block hierarchy diagram, ${TOP_TIERS.length + groups.length} tiers from top to bottom: ${TOP_TIERS.map((tp) => `Tier ${tp.lv + 1} ${tp.name} (placeholder)`).join('; ')}; ${tierRows.map(([tn, name, ns]) => `Tier ${tn} ${name} (${ns.map((n) => n.label).join(', ')})`).join('; ')}${F.length ? `; Tier 0 Foundation (${F.map((f) => f.label).join(', ')})` : ''}. Arrows point from a block to what it is built from; focus a block for details.`;
  const edgeTf = pre && topH > 0 ? ` transform="translate(0,${f1(topH)})"` : '';
  const wrapStyle = `width:${W}px${W < avail ? ';margin:0 auto' : ''}`;
  return `<section class="panel hier" data-hier-mode="${pre ? 'precomputed' : 'runtime'}" data-hier-key="${esc(sigKey)}"><div class="section-head"><h2>Block hierarchy</h2><span class="subtle h-legend">${legend}</span></div>
    <div class="table-scroll h-scroll" style="scroll-padding-left:${P.gut}px"><div class="h-wrap" style="${wrapStyle}">
      <svg class="h-gsvg${P.wide ? '' : ' compact'}" viewBox="0 0 ${P.gut} ${H}" width="${P.gut}" height="${H}" aria-hidden="true" focusable="false">${bands('g', false)}${gutter}</svg>
      <svg class="hsvg${P.wide ? '' : ' compact'}" viewBox="${P.gut} 0 ${W - P.gut} ${H}" width="${W - P.gut}" height="${H}" role="group" aria-label="${esc(label)}">${bands('m', true)}<g class="h-edges"${edgeTf}>${edgesSvg}</g><g class="h-lit"${edgeTf} aria-hidden="true"></g>${nodesSvg}</svg>
    </div></div>
    <p class="h-info">${HIER.hint}</p></section>`;
}
/* hover / keyboard focus on a block, link or trunk highlights its links and neighbours and fills the caption;
   re-layout on width changes */
(function hierInit() {
  let hov = null, foc = null;
  const pick = (el) => (el && el.closest ? el.closest('svg.hsvg .h-node, svg.hsvg .h-trunk, svg.hsvg .h-edge') : null);
  const paint = () => {
    for (const svg of document.querySelectorAll('svg.hsvg')) {
      const el = hov && svg.contains(hov) ? hov : foc && svg.contains(foc) ? foc : null;
      svg.querySelectorAll('.on, .nb').forEach((x) => x.classList.remove('on', 'nb'));
      svg.classList.toggle('hl', !!el);
      const cap = svg.closest('.hier')?.querySelector('.h-info'), top = svg.querySelector('.h-lit');
      if (cap) {
        const html = (el && HIER.info.get(el.dataset.k || el.dataset.id)) || HIER.hint;
        if (cap._h !== html) { cap._h = html; cap.innerHTML = html; cap.scrollTop = 0; }
      }
      top?.replaceChildren();
      if (!el) continue;
      el.classList.add('on');
      const edges = [...svg.querySelectorAll('.h-edges .h-elinks .h-edge')];
      const trunks = [...svg.querySelectorAll('.h-edges .h-trunks .h-trunk')];
      const node = (k) => svg.querySelector(`.h-node[data-k="${CSS.escape(k)}"]`);
      const show = [];
      if (el.classList.contains('h-trunk')) {
        show.push(el);
        node(el.dataset.b)?.classList.add('nb');
        (el.dataset.as || '').split('|').filter(Boolean).forEach((k) => node(k)?.classList.add('nb'));
      } else if (el.classList.contains('h-edge')) {
        show.push(el);
        node(el.dataset.a)?.classList.add('nb');
        node(el.dataset.b)?.classList.add('nb');
      } else {
        const k = el.dataset.k;
        const inc = trunks.find((tr) => tr.dataset.b === k);
        if (inc) {
          show.push(inc);
          (inc.dataset.as || '').split('|').filter(Boolean).forEach((ak) => node(ak)?.classList.add('nb'));
        }
        edges.forEach((g) => {
          if (g.dataset.a !== k) return;
          show.push(g);
          node(g.dataset.b)?.classList.add('nb');
        });
      }
      // the whole link layer dims at once and the traced trunks/paths are drawn cleanly on top of it
      top?.replaceChildren(...show.map((g) => {
        const c = g.cloneNode(true);
        c.classList.add('on');
        c.querySelectorAll('title, .h-hit').forEach((x) => x.remove());
        return c;
      }));
    }
  };
  document.addEventListener('mouseover', (e) => { const t = pick(e.target); if (t !== hov) { hov = t; paint(); } });
  document.addEventListener('mouseout', (e) => { if (!e.relatedTarget && hov) { hov = null; paint(); } });
  document.addEventListener('focusin', (e) => {
    const t = pick(e.target);
    // the browser scrolls a focused SVG element into view only when it is completely hidden: bring a block that the
    // panel's sideways scroll cuts off fully into view (the scroll padding keeps it clear of the pinned gutter)
    const sc = t && !HIER.quiet && t.closest('.h-scroll');
    // a block wider than the visible part shows its left end (its name) rather than its right end
    if (sc) t.scrollIntoView({ block: 'nearest', inline: t.getBoundingClientRect().width > sc.clientWidth - 40 ? 'start' : 'nearest' });
    if (t !== foc) { foc = t; paint(); }
  });
  document.addEventListener('focusout', (e) => { if (!e.relatedTarget && foc) { foc = null; paint(); } });
  const relayout = debounce(() => {
    const sec = document.querySelector('section.hier');
    if (!sec || !CAT || Math.abs(hierAvail() - HIER.avail) < 1) return;
    const sl = sec.querySelector('.h-scroll')?.scrollLeft || 0;
    const fk = sec.contains(document.activeElement) ? document.activeElement.dataset?.k : null;
    sec.outerHTML = hierarchyHtml();
    const ns = document.querySelector('section.hier');
    if (!ns) return;
    const sc = ns.querySelector('.h-scroll');
    if (sc) sc.scrollLeft = sl;
    HIER.quiet = true;                    // put focus back where it was, without scrolling
    if (fk) ns.querySelector(`.h-node[data-k="${CSS.escape(fk)}"]`)?.focus({ preventScroll: true });
    HIER.quiet = false;
  }, 80);
  try { new ResizeObserver(relayout).observe($('#main')); } catch (e) { window.addEventListener('resize', relayout); }
  document.fonts?.ready?.then(() => {
    const sec = document.querySelector('section.hier');
    if (sec && CAT) { HIER.ctx = null; HIER.font = ''; sec.outerHTML = hierarchyHtml(); }
  });
})();

/* ------------------------------------------------------------------ home & summary */
// Physical checks, simulation coverage and PVT verdicts are independent.
// A higher stage can satisfy a filter, but it is not a result at a lower stage.
function verificationStats(rows, stage, fallback) {
  const order = stageOrder(stage, fallback);
  const perStage = STAGES.map(() => 0);
  let clean = 0, assessed = 0, robust = 0, earlier = 0;
  for (const [, , , mask, physical, robustMask, verdictMask] of rows) {
    if (physical) clean++;
    for (let i = 0; i < STAGES.length; i++) if (mask & (1 << i)) perStage[i]++;
    const result = resolveMask(mask, robustMask, verdictMask ?? mask, order);
    if (result?.verdictStage != null) assessed++;
    if (result?.robust) {
      robust++;
      if (result.verdictStage < order[0]) earlier++;
    }
  }
  return { total: rows.length, clean, full: perStage[STAGES.indexOf('full')], assessed, robust, earlier, perStage };
}

function overviewStatsHtml(rows) {
  const { total, clean, full, assessed, robust, earlier } = verificationStats(rows, S.stage, S.fb === '1');
  const fallbackNote = earlier
    ? ` ${earlier.toLocaleString('en-US')} PVT ${earlier === 1 ? 'pass uses' : 'passes use'} an earlier stage.`
    : '';
  const missingNote = assessed < total
    ? ` ${(total - assessed).toLocaleString('en-US')} ${total - assessed === 1 ? 'design has' : 'designs have'} no PVT verdict at the eligible stages.`
    : '';
  return `<div class="stats stats-4">
    <div class="stat"><b>${total.toLocaleString('en-US')}</b><span>designs shown</span></div>
    <div class="stat"><b>${clean.toLocaleString('en-US')}</b><span>DRC + LVS clean</span></div>
    <div class="stat"><b>${full.toLocaleString('en-US')}</b><span>full post-PEX results</span></div>
    <div class="stat"><b>${robust.toLocaleString('en-US')}</b><span>PVT-robust</span></div>
  </div>
  <p class="verification-note">Full post-PEX includes designs with passing or failing simulation results. PVT criteria vary by generator.${fallbackNote}${missingNote}</p>`;
}

function cleanupHomeStory() {
  if (homeStoryCleanup) {
    try { homeStoryCleanup(); } catch (e) { /* ignore */ }
    homeStoryCleanup = null;
  }
}

function hsClamp01(x) { return x <= 0 ? 0 : x >= 1 ? 1 : x; }
function hsSmooth(a, b, x) {
  const t = hsClamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
}
function hsSmoother(a, b, x) {
  const t = hsClamp01((x - a) / (b - a));
  return t * t * t * (t * (t * 6 - 15) + 10);
}
function hsEnvelope(p, inA, inB, outA, outB) {
  if (p <= inA || p >= outB) return 0;
  if (p < inB) return hsSmooth(inA, inB, p);
  if (p > outA) return 1 - hsSmooth(outA, outB, p);
  return 1;
}

function hsNiceTicks(minVal, maxVal, count = 4) {
  const span = Math.max(1e-9, maxVal - minVal);
  const rawStep = span / Math.max(1, count);
  const mag = 10 ** Math.floor(Math.log10(rawStep));
  const norm = rawStep / mag;
  const step = (norm <= 1.2 ? 1 : norm <= 2.2 ? 2 : norm <= 5.2 ? 5 : 10) * mag;
  const lo = Math.floor(minVal / step) * step;
  const hi = Math.ceil(maxVal / step) * step;
  const ticks = [];
  for (let v = lo; v <= hi + step * 1e-6 && ticks.length < 12; v += step) {
    ticks.push(Math.abs(v) < step * 1e-6 ? 0 : +v.toPrecision(6));
  }
  return { lo, hi, ticks };
}

function hsFmtTick(v) {
  if (Math.abs(v) < 1e-9) return '0';
  if (Math.abs(v) >= 100) return String(Math.round(v));
  if (Math.abs(v) >= 10) return Number(v.toFixed(1)).toString();
  return Number(v.toFixed(2)).toString();
}

const HOME_POOL_URLS = new Map(); // packUrl -> Promise<string[]>

async function hydrateHomePool(pool, gridEl, featHeroSrc) {
  if (!pool || !Array.isArray(pool.items) || !pool.items.length || !gridEl) return;
  const imgs = [...gridEl.querySelectorAll('.hs-tile img')];
  if (!pool.pack) {
    pool.items.forEach((it, idx) => {
      if (imgs[idx]) imgs[idx].src = (it.featured && featHeroSrc) ? featHeroSrc : (it.src || '');
    });
    return;
  }
  let p = HOME_POOL_URLS.get(pool.pack);
  if (!p) {
    p = fetch(pool.pack, { cache: 'force-cache' })
      .then((r) => {
        if (!r.ok) throw new Error(`${pool.pack}: HTTP ${r.status}`);
        return r.arrayBuffer();
      })
      .then((buf) => pool.items.map((it) => {
        const slice = buf.slice(it.off, it.off + it.len);
        return URL.createObjectURL(new Blob([slice], { type: 'image/jpeg' }));
      }))
      .catch((e) => {
        HOME_POOL_URLS.delete(pool.pack);
        throw e;
      });
    HOME_POOL_URLS.set(pool.pack, p);
  }
  const urls = await p;
  const decodes = [];
  pool.items.forEach((it, idx) => {
    const img = imgs[idx];
    if (!img) return;
    img.src = (it.featured && featHeroSrc) ? featHeroSrc : urls[idx];
    if (img.decode) decodes.push(img.decode().catch(() => {}));
  });
  if (decodes.length) {
    await Promise.race([
      Promise.all(decodes),
      new Promise((res) => setTimeout(res, 220)),
    ]);
  }
}

function hsSpotlightEnvelope(t) {
  // Ramp in quickly as zoom-out begins, hold strong mid-zoom, fade cleanly to 0 near completion
  return hsEnvelope(t, 0.0, 0.14, 0.68, 0.96);
}

function hsBuildSeriesPath(xs, ys, mx, my, shape) {
  const pts = [];
  const n = Math.min(xs.length, ys.length);
  let hasPrev = false;
  let px = 0, py = 0;
  for (let i = 0; i < n; i++) {
    const rx = xs[i], ry = ys[i];
    if (rx == null || ry == null || !Number.isFinite(rx) || !Number.isFinite(ry)) {
      hasPrev = false;
      continue;
    }
    const x = mx(rx);
    const y = my(ry);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      hasPrev = false;
      continue;
    }
    if (!hasPrev) {
      pts.push(`M${x.toFixed(1)},${y.toFixed(1)}`);
      px = x; py = y; hasPrev = true;
      continue;
    }
    if (shape === 'hv') {
      pts.push(`L${x.toFixed(1)},${py.toFixed(1)}L${x.toFixed(1)},${y.toFixed(1)}`);
    } else if (shape === 'vh') {
      pts.push(`L${px.toFixed(1)},${y.toFixed(1)}L${x.toFixed(1)},${y.toFixed(1)}`);
    } else if (shape === 'hvh') {
      const midX = (px + x) / 2;
      pts.push(`L${midX.toFixed(1)},${py.toFixed(1)}L${midX.toFixed(1)},${y.toFixed(1)}L${x.toFixed(1)},${y.toFixed(1)}`);
    } else if (shape === 'vhv') {
      const midY = (py + y) / 2;
      pts.push(`L${px.toFixed(1)},${midY.toFixed(1)}L${x.toFixed(1)},${midY.toFixed(1)}L${x.toFixed(1)},${y.toFixed(1)}`);
    } else {
      pts.push(`L${x.toFixed(1)},${y.toFixed(1)}`);
    }
    px = x; py = y;
  }
  return pts.join('');
}

function hsRenderPlotSvg(plot) {
  if (!plot || !Array.isArray(plot.series) || !plot.series.length) return '';
  const hasY2 = plot.series.some((s) => s.yAxis === 'y2');
  const W = 540, H = 228;
  const pad = { l: 48, r: hasY2 ? 50 : 16, t: 14, b: 36 };
  const pw = W - pad.l - pad.r;
  const ph = H - pad.t - pad.b;

  let xMin = Infinity, xMax = -Infinity;
  let y1Min = Infinity, y1Max = -Infinity;
  let y2Min = Infinity, y2Max = -Infinity;
  for (const s of plot.series) {
    for (const x of s.x || []) { if (x != null && Number.isFinite(x)) { if (x < xMin) xMin = x; if (x > xMax) xMax = x; } }
    if (s.yAxis === 'y2') {
      for (const y of s.y || []) { if (y != null && Number.isFinite(y)) { if (y < y2Min) y2Min = y; if (y > y2Max) y2Max = y; } }
    } else {
      for (const y of s.y || []) { if (y != null && Number.isFinite(y)) { if (y < y1Min) y1Min = y; if (y > y1Max) y1Max = y; } }
    }
  }
  if (!isFinite(xMin) || !isFinite(y1Min)) return '';
  const y1Pad = (y1Max - y1Min) * 0.08 || 0.2;
  const xTk = hsNiceTicks(xMin, xMax, 5);
  let y10, y11, y1Ticks;
  if (Array.isArray(plot.yRange) && plot.yRange.length === 2) {
    y10 = plot.yRange[0];
    y11 = Math.max(plot.yRange[1], y10 + 1e-9);
    y1Ticks = Array.isArray(plot.yTicks) && plot.yTicks.length ? plot.yTicks : hsNiceTicks(y10, y11, 4).ticks;
  } else {
    const y1Tk = hsNiceTicks(y1Min - y1Pad * 0.5, y1Max + y1Pad * 0.5, 4);
    y10 = y1Tk.lo;
    y11 = Math.max(y1Tk.hi, y1Tk.lo + 1e-9);
    y1Ticks = y1Tk.ticks;
  }
  const x0 = xMin, x1 = Math.max(xMax, xMin + 1e-9);
  const mx = (v) => pad.l + ((v - x0) / (x1 - x0)) * pw;
  const my1 = (v) => pad.t + (1 - (v - y10) / (y11 - y10)) * ph;

  let y20 = 0, y21 = 1, y2Ticks = [];
  if (hasY2) {
    const r2 = Array.isArray(plot.y2Range) && plot.y2Range.length === 2 ? plot.y2Range : null;
    if (r2 && r2[0] === 0 && r2[1] === 255) {
      y20 = 0; y21 = 255;
      y2Ticks = [0, 64, 128, 192, 255];
    } else if (r2 && r2[0] === 0 && r2[1] === 1023) {
      y20 = 0; y21 = 1023;
      y2Ticks = [0, 256, 512, 768, 1023];
    } else if (r2 && r2[0] === 0 && r2[1] === 4095) {
      y20 = 0; y21 = 4095;
      y2Ticks = [0, 1024, 2048, 3072, 4095];
    } else if (r2) {
      y20 = r2[0]; y21 = Math.max(r2[1], r2[0] + 1e-9);
      y2Ticks = hsNiceTicks(y20, y21, 4).ticks;
    } else if (isFinite(y2Min)) {
      const y2Pad = (y2Max - y2Min) * 0.08 || 1;
      const t2 = hsNiceTicks(y2Min - y2Pad * 0.5, y2Max + y2Pad * 0.5, 4);
      y20 = t2.lo; y21 = Math.max(t2.hi, t2.lo + 1e-9);
      y2Ticks = t2.ticks;
    }
  }
  const my2 = (v) => pad.t + (1 - (v - y20) / (y21 - y20)) * ph;

  const gridLines = [];
  for (const tv of y1Ticks) {
    const yy = my1(tv);
    if (yy < pad.t - 1 || yy > pad.t + ph + 1) continue;
    gridLines.push(`<line class="hs-grid" x1="${pad.l}" y1="${yy.toFixed(1)}" x2="${pad.l + pw}" y2="${yy.toFixed(1)}"/>`);
    gridLines.push(`<text class="hs-tick hs-tick-y" x="${pad.l - 7}" y="${(yy + 3.5).toFixed(1)}">${esc(hsFmtTick(tv))}</text>`);
  }
  if (hasY2) {
    for (const tv of y2Ticks) {
      const yy = my2(tv);
      if (yy < pad.t - 1 || yy > pad.t + ph + 1) continue;
      gridLines.push(`<text class="hs-tick hs-tick-y2" x="${pad.l + pw + 7}" y="${(yy + 3.5).toFixed(1)}">${esc(hsFmtTick(tv))}</text>`);
    }
  }
  for (const tv of xTk.ticks) {
    if (tv < x0 - (x1 - x0) * 0.02 || tv > x1 + (x1 - x0) * 0.02) continue;
    const xx = mx(tv);
    gridLines.push(`<line class="hs-grid hs-grid-v" x1="${xx.toFixed(1)}" y1="${pad.t}" x2="${xx.toFixed(1)}" y2="${pad.t + ph}"/>`);
    gridLines.push(`<text class="hs-tick hs-tick-x" x="${xx.toFixed(1)}" y="${pad.t + ph + 15}">${esc(hsFmtTick(tv))}</text>`);
  }

  const paths = plot.series.map((s, idx) => {
    const xs = s.x || [], ys = s.y || [];
    const myFn = s.yAxis === 'y2' ? my2 : my1;
    const d = hsBuildSeriesPath(xs, ys, mx, myFn, s.shape || '');
    const cls = `hs-trace hs-trace-${idx % 4}`;
    const dash = idx === 2 && plot.series.length === 3 && /vcm/i.test(s.name || '') ? ' stroke-dasharray="5 4"' : '';
    return `<path class="${cls}" d="${d}"${dash}/>`;
  }).join('');

  const legend = plot.series.map((s, idx) =>
    `<span class="hs-leg-item"><i class="hs-leg-swatch hs-sw-${idx % 4}"></i>${esc(s.name)}</span>`
  ).join('');

  const rightAxisHtml = hasY2 ? `
        <line class="hs-axis" x1="${pad.l + pw}" y1="${pad.t}" x2="${pad.l + pw}" y2="${pad.t + ph}"/>
        <text class="hs-ax-lbl hs-ax-lbl-y2" x="${W - 11}" y="${(pad.t + ph / 2).toFixed(1)}" text-anchor="middle" transform="rotate(90 ${W - 11} ${(pad.t + ph / 2).toFixed(1)})">${esc(plot.y2Label || 'Code')}</text>` : '';

  return `
    <div class="hs-plot-card">
      <div class="hs-plot-head">
        <div>
          <div class="hs-plot-title">${esc(plot.title || 'Transient Simulation')}</div>
          ${plot.subtitle ? `<div class="hs-plot-sub">${esc(plot.subtitle)}</div>` : ''}
        </div>
        <div class="hs-legend">${legend}</div>
      </div>
      <svg class="hs-plot-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="${esc(plot.title || 'Transient waveform')}">
        <rect class="hs-plot-bg" x="${pad.l}" y="${pad.t}" width="${pw}" height="${ph}" rx="4"/>
        ${gridLines.join('')}
        <line class="hs-axis" x1="${pad.l}" y1="${pad.t + ph}" x2="${pad.l + pw}" y2="${pad.t + ph}"/>
        <line class="hs-axis" x1="${pad.l}" y1="${pad.t}" x2="${pad.l}" y2="${pad.t + ph}"/>
        ${rightAxisHtml}
        <g>${paths}</g>
        <text class="hs-ax-lbl" x="${(pad.l + pw / 2).toFixed(1)}" y="${H - 4}" text-anchor="middle">${esc(plot.xLabel || 'Time (ns)')}</text>
        <text class="hs-ax-lbl" x="13" y="${(pad.t + ph / 2).toFixed(1)}" text-anchor="middle" transform="rotate(-90 13 ${(pad.t + ph / 2).toFixed(1)})">${esc(plot.yLabel || 'Voltage (V)')}</text>
      </svg>
    </div>`;
}

function hsRenderSwitchSchematic(schem) {
  if (!schem) return '';
  const hasDummy = schem.hasDummy !== undefined ? Boolean(schem.hasDummy) : schem.topology !== 'boot_dnw';
  const title = schem.title || (hasDummy ? 'Bulk-Bootstrapped DNW + Q-Cancel Schematic' : 'Bulk-Bootstrapped DNW Switch Schematic');
  const sub = schem.subtitle || (hasDummy
    ? '200 fF MIM bootstrap pump · isolated DNWELL (V_SB = 0 V) · dummy Q-cancel'
    : '200 fF MIM bootstrap pump · isolated DNWELL body tie (V_SB = 0 V)');
  const vdd = schem.vdd || '1.8 V';
  const cb = schem.cb || '200 fF';
  const dummySvg = hasDummy ? `
        <!-- OUT Bus + Complementary Dummy Q-Cancel Pair (M_dum_p, M_dum_n) -->
        <line class="hs-sc-w-sig" x1="398" y1="150" x2="511" y2="150"/>
        <circle class="hs-sc-dot" cx="468" cy="150" r="2.3"/>
        <text class="hs-sc-net" x="472" y="102" text-anchor="middle">Dummy Q-cancel</text>
        <line class="hs-sc-w" x1="468" y1="150" x2="468" y2="132"/>
        <polyline class="hs-sc-w" points="468,132 468,116 474,116 474,132 468,132"/>
        <line class="hs-sc-w" x1="478" y1="117" x2="478" y2="131"/>
        <circle class="hs-sc-bub" cx="481" cy="124" r="2.2"/>
        <line class="hs-sc-w-clk" x1="483.2" y1="124" x2="491" y2="124"/>
        <text class="hs-sc-clk" x="494" y="127">CKB</text>
        <text class="hs-sc-dev" x="463" y="127" text-anchor="end">dum_p</text>
        <line class="hs-sc-w" x1="468" y1="150" x2="468" y2="168"/>
        <polyline class="hs-sc-w" points="468,168 468,184 474,184 474,168 468,168"/>
        <line class="hs-sc-w" x1="478" y1="169" x2="478" y2="183"/>
        <line class="hs-sc-w-clk" x1="478" y1="176" x2="491" y2="176"/>
        <text class="hs-sc-clk" x="494" y="179">CKB</text>
        <text class="hs-sc-dev" x="463" y="179" text-anchor="end">dum_n</text>` : `
        <!-- Direct low-Ron OUT Bus -->
        <line class="hs-sc-w-sig" x1="398" y1="150" x2="511" y2="150"/>
        <rect class="hs-sc-pill" x="444" y="120" width="60" height="18" rx="4"/>
        <text class="hs-sc-sub" x="474" y="132" text-anchor="middle">Low-R_on</text>`;
  return `
    <div class="hs-plot-card hs-schem-card">
      <div class="hs-plot-head">
        <div>
          <div class="hs-plot-title">${esc(title)}</div>
          <div class="hs-plot-sub">${esc(sub)}</div>
        </div>
        <div class="hs-legend">
          <span class="hs-leg-item"><i class="hs-leg-swatch hs-sw-1"></i><span>Bootstrapped V<sub>G</sub></span></span>
          <span class="hs-leg-item"><i class="hs-leg-swatch hs-sw-0"></i><span>Clock (CK/CKB)</span></span>
          <span class="hs-leg-item"><i class="hs-leg-swatch hs-sw-dnw"></i><span>DNWELL (V<sub>B</sub>)</span></span>
        </div>
      </div>
      <svg class="hs-schem-svg" viewBox="0 0 540 232" preserveAspectRatio="xMidYMid meet" role="img" aria-label="${esc(title)}">
        <rect class="hs-plot-bg" x="6" y="4" width="528" height="224" rx="6"/>

        <!-- VDD & VSS Power Rails -->
        <line class="hs-sc-rail" x1="18" y1="22" x2="522" y2="22"/>
        <text class="hs-sc-rail-lbl" x="20" y="16">VDD (${esc(vdd)})</text>
        <line class="hs-sc-rail" x1="18" y1="214" x2="522" y2="214"/>
        <text class="hs-sc-rail-lbl" x="20" y="225">VSS</text>

        <!-- DNWELL Isolated P-Well Enclosure -->
        <rect class="hs-sc-dnw" x="318" y="106" width="118" height="78" rx="7"/>
        <text class="hs-sc-dnw-lbl" x="325" y="118">DNWELL</text>

        <!-- Clock Driver: CK -> inv1 (CKB) -> inv2 (PH) -->
        <circle class="hs-sc-pin-clk" cx="26" cy="64" r="3"/>
        <text class="hs-sc-clk" x="26" y="54" text-anchor="middle">CK</text>
        <line class="hs-sc-w-clk" x1="29" y1="64" x2="42" y2="64"/>
        <polygon class="hs-sc-gate" points="42,54 42,74 60,64"/>
        <circle class="hs-sc-bub" cx="63" cy="64" r="2.6"/>
        <line class="hs-sc-w-clk" x1="65.6" y1="64" x2="84" y2="64"/>
        <circle class="hs-sc-dot-clk" cx="74" cy="64" r="2.2"/>
        <text class="hs-sc-clk" x="74" y="53" text-anchor="middle">CKB</text>
        <polygon class="hs-sc-gate" points="84,54 84,74 102,64"/>
        <circle class="hs-sc-bub" cx="105" cy="64" r="2.6"/>
        <line class="hs-sc-w-clk" x1="107.6" y1="64" x2="120" y2="64"/>
        <circle class="hs-sc-dot-clk" cx="120" cy="64" r="2.2"/>
        <text class="hs-sc-clk" x="120" y="53" text-anchor="middle">PH</text>
        <text class="hs-sc-dev" x="51" y="84" text-anchor="middle">inv1</text>
        <text class="hs-sc-dev" x="93" y="84" text-anchor="middle">inv2</text>

        <!-- M_pre (PMOS pre-charge VDD -> NTOP, gate VG) -->
        <line class="hs-sc-w" x1="168" y1="22" x2="168" y2="30"/>
        <circle class="hs-sc-dot" cx="168" cy="22" r="2.2"/>
        <polyline class="hs-sc-w" points="168,30 162,30 162,48 168,48 168,60"/>
        <line class="hs-sc-w" x1="158" y1="31" x2="158" y2="47"/>
        <circle class="hs-sc-bub" cx="155" cy="39" r="2.3"/>
        <line class="hs-sc-w-vg" x1="146" y1="39" x2="152.7" y2="39"/>
        <text class="hs-sc-vg" x="143" y="42" text-anchor="end">VG</text>
        <text class="hs-sc-dev" x="174" y="42">M_pre</text>

        <!-- NTOP node + Bootstrap Capacitor CB -->
        <line class="hs-sc-w" x1="168" y1="60" x2="232" y2="60"/>
        <circle class="hs-sc-dot" cx="168" cy="60" r="2.2"/>
        <circle class="hs-sc-dot" cx="198" cy="60" r="2.2"/>
        <text class="hs-sc-net" x="198" y="53" text-anchor="middle">NTOP</text>
        <line class="hs-sc-w" x1="198" y1="60" x2="198" y2="80"/>
        <line class="hs-sc-cap" x1="186" y1="80" x2="210" y2="80"/>
        <line class="hs-sc-cap" x1="186" y1="88" x2="210" y2="88"/>
        <line class="hs-sc-w" x1="198" y1="88" x2="198" y2="108"/>
        <text class="hs-sc-cap-lbl" x="181" y="83" text-anchor="end">CB</text>
        <text class="hs-sc-sub" x="181" y="93" text-anchor="end">${esc(cb)}</text>

        <!-- NBOT node + M_pd + M_bot -->
        <line class="hs-sc-w" x1="154" y1="108" x2="226" y2="108"/>
        <circle class="hs-sc-dot" cx="198" cy="108" r="2.2"/>
        <text class="hs-sc-net" x="178" y="103" text-anchor="middle">NBOT</text>
        <polyline class="hs-sc-w" points="154,108 154,114 149,114 149,129 154,129 154,136"/>
        <line class="hs-sc-w" x1="145" y1="115" x2="145" y2="128"/>
        <line class="hs-sc-w-clk" x1="136" y1="121.5" x2="145" y2="121.5"/>
        <text class="hs-sc-clk" x="134" y="124.5" text-anchor="end">CKB</text>
        <text class="hs-sc-dev" x="159" y="125">M_pd</text>
        <line class="hs-sc-w" x1="148" y1="136" x2="160" y2="136"/>
        <line class="hs-sc-w" x1="151" y1="139" x2="157" y2="139"/>
        <polyline class="hs-sc-w" points="226,108 226,120 231,120 231,136 226,136 226,150"/>
        <line class="hs-sc-w" x1="235" y1="121" x2="235" y2="135"/>
        <line class="hs-sc-w-vg" x1="235" y1="128" x2="243" y2="128"/>
        <text class="hs-sc-vg" x="246" y="131">VG</text>
        <text class="hs-sc-dev" x="220" y="131" text-anchor="end">M_bot</text>
        <circle class="hs-sc-dot" cx="226" cy="150" r="2.2"/>

        <!-- M_top (PMOS pass NTOP -> VG, gate G_P ctrl) -->
        <polyline class="hs-sc-w" points="232,60 238,60 238,66 264,66 264,60 272,60"/>
        <line class="hs-sc-w" x1="240" y1="70" x2="262" y2="70"/>
        <circle class="hs-sc-bub" cx="251" cy="73" r="2.3"/>
        <line class="hs-sc-w" x1="251" y1="75.3" x2="251" y2="83"/>
        <rect class="hs-sc-pill" x="229" y="83" width="44" height="17" rx="4"/>
        <text class="hs-sc-dev" x="251" y="94.5" text-anchor="middle">G_P ctrl</text>
        <text class="hs-sc-dev" x="251" y="52" text-anchor="middle">M_top</text>

        <!-- Bootstrapped VG Bus + M_vgpd -->
        <line class="hs-sc-w-vg" x1="272" y1="60" x2="378" y2="60"/>
        <circle class="hs-sc-dot-vg" cx="302" cy="60" r="2.3"/>
        <text class="hs-sc-vg-hero" x="344" y="51" text-anchor="middle">VG = VIN + VDD</text>
        <polyline class="hs-sc-w" points="302,60 302,75 307,75 307,93 302,93 302,103"/>
        <line class="hs-sc-w" x1="311" y1="76" x2="311" y2="92"/>
        <line class="hs-sc-w-clk" x1="311" y1="84" x2="319" y2="84"/>
        <text class="hs-sc-dev" x="321" y="77">M_vgpd</text>
        <text class="hs-sc-clk" x="321" y="88">CKB</text>
        <line class="hs-sc-w" x1="296" y1="103" x2="308" y2="103"/>
        <line class="hs-sc-w" x1="299" y1="106" x2="305" y2="106"/>

        <!-- Horizontal Signal Highway: IN -> M_sw (in DNWELL) -> OUT -->
        <circle class="hs-sc-pin-sig" cx="26" cy="150" r="3.4"/>
        <text class="hs-sc-pin-lbl" x="26" y="140" text-anchor="middle">IN</text>
        <line class="hs-sc-w-sig" x1="29.4" y1="150" x2="358" y2="150"/>
        <line class="hs-sc-w-vg" x1="378" y1="60" x2="378" y2="138"/>

        <!-- Primary Pass Switch M_sw (inside DNWELL) -->
        <polyline class="hs-sc-w-hero" points="358,150 364,150 364,144 392,144 392,150 398,150"/>
        <line class="hs-sc-w-vg" x1="364" y1="138" x2="392" y2="138"/>
        <text class="hs-sc-hero-lbl" x="400" y="135">M_sw</text>
        <line class="hs-sc-w-dnw" x1="378" y1="145" x2="378" y2="173"/>
        <polygon class="hs-sc-dnw-arr" points="378,145 374.5,152 381.5,152"/>
        <circle class="hs-sc-dot-dnw" cx="378" cy="173" r="2.3"/>
        <text class="hs-sc-dnw-lbl" x="384" y="167">V_B</text>

        <!-- Body-On Switch M_bon (V_SB = 0 V) -->
        <line class="hs-sc-w" x1="336" y1="150" x2="336" y2="173"/>
        <circle class="hs-sc-dot" cx="336" cy="150" r="2.2"/>
        <polyline class="hs-sc-w" points="336,173 345,173 345,168 366,168 366,173 378,173"/>
        <line class="hs-sc-w-vg" x1="346" y1="164" x2="365" y2="164"/>
        <text class="hs-sc-dev" x="355.5" y="160.5" text-anchor="middle">M_bon</text>

        <!-- Body-Off Pull-Down M_boff -->
        <line class="hs-sc-w-dnw" x1="378" y1="173" x2="410" y2="173"/>
        <polyline class="hs-sc-w" points="410,173 410,190 405,190 405,204 410,204 410,214"/>
        <line class="hs-sc-w" x1="401" y1="191" x2="401" y2="203"/>
        <line class="hs-sc-w-clk" x1="393" y1="197" x2="401" y2="197"/>
        <text class="hs-sc-clk" x="390" y="200" text-anchor="end">CKB</text>
        <text class="hs-sc-dev" x="415" y="200">M_boff</text>
        <circle class="hs-sc-dot" cx="410" cy="214" r="2.2"/>
        ${dummySvg}

        <!-- OUT pin -->
        <circle class="hs-sc-pin-sig" cx="514" cy="150" r="3.4"/>
        <text class="hs-sc-pin-lbl" x="514" y="140" text-anchor="middle">OUT</text>
      </svg>
    </div>`;
}

const HS_ARROW_SVG = '<svg class="hs-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8h9"/><path d="M8.8 4.2L12.6 8l-3.8 3.8"/></svg>';
const HS_CHEVRON_DOWN_SVG = '<svg class="hs-ico hs-ico-down" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.8 6.2L8 10.4l4.2-4.2"/></svg>';
const HS_CHEVRON_RIGHT_SVG = '<svg class="hs-crumb-sep" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.2 2.5L7.8 6l-3.6 3.5"/></svg>';

/* ------------------------------------------------------------------ Home intro pages
   Page 0: AICDB title hero · Page 1: human (iterative) flow · Page 2: machine (data-driven, feed-forward) flow.
   The hierarchical silicon showcase (Switch Pool -> Explore) starts at outer scroll progress HS_P0 and keeps its
   original 0..1 timeline in story progress q = (p - HS_P0) / (1 - HS_P0). */
const HS_P0 = 0.33;
function hsStoryQ(p) { return hsClamp01((p - HS_P0) / (1 - HS_P0)); }
function hsStoryP(q) { return +(HS_P0 + q * (1 - HS_P0)).toFixed(4); }

const HS_WAYPOINTS = [
  { key: 'aicdb',   label: 'Analog IC Database', p: 0.00 },
  { key: 'human',   label: 'Human Flow',   p: 0.125 },
  { key: 'machine', label: 'Machine Flow', p: 0.2425 },
  { key: 'pool',    label: 'Switch Pool',  p: hsStoryP(0.00) },
  { key: 'switch',  label: 'Switch',       p: hsStoryP(0.22) },
  { key: 'sar',     label: 'SAR Slice',    p: hsStoryP(0.42) },
  { key: 'ti',      label: 'TI-ADC',       p: hsStoryP(0.62) },
  { key: 'tipool',  label: 'TI-ADC Pool',  p: hsStoryP(0.82) },
  { key: 'explore', label: 'Explore',      p: hsStoryP(0.98) },
];

// 44x44 line icons (fi = ink stroke, fa = accent stroke, fo = on-accent stroke for the filled output block)
function hfIcon(name, onAccent = false) {
  const I = onAccent ? 'fo' : 'fi';
  const A = onAccent ? 'fo' : 'fa';
  switch (name) {
    case 'bulb': return `<path class="${I}" d="M22 5.5c-6.3 0-11 4.8-11 10.8 0 3.6 1.7 6.3 4.2 8.4 1.3 1.1 2 2.4 2 4V31h9.6v-2.3c0-1.6.7-2.9 2-4 2.5-2.1 4.2-4.8 4.2-8.4 0-6-4.7-10.8-11-10.8z"/><path class="${I}" d="M17.8 35.2h8.4M19 39h6"/><path class="${A}" d="M18.6 19.5l3.4 4.2 3.4-4.2M22 23.7V31"/>`;
    case 'schem': return `<path class="${I}" d="M13 9v26l21-13z"/><path class="${I}" d="M4 15h9M4 29h9M34 22h7"/><path class="${A}" d="M16.2 15.4h4.4M18.4 13.2v4.4M16.2 28.6h4.4"/><path class="${A}" d="M8 29v9h30V22"/>`;
    case 'step': return `<path class="${I}" d="M6 5v33h34"/><path class="fl" d="M8 16.6h32"/><path class="${A}" d="M8 35h7c2.5 0 3-21 8-21 3.2 0 3.6 5 6.4 4.2 2.6-.7 3.4-2.6 9.6-2.6"/>`;
    case 'layout': return `<rect class="${I}" x="5" y="5" width="34" height="34" rx="2.5"/><path class="${A}" d="M10 11.5h24M10 17.5h24"/><path class="${I}" d="M13 23v11M19.5 23v11M26 23v11M32.5 23v11"/>`;
    case 'drc': return `<rect class="${I}" x="8" y="8" width="23" height="31" rx="2.5"/><path class="${I}" d="M15 5h9v6h-9z"/><path class="${A}" d="M12.5 18.5l2.6 2.6 4.6-4.8M12.5 27.5l2.6 2.6 4.6-4.8"/><circle class="${I} fp" cx="31" cy="31" r="6.4"/><path class="${I}" d="M35.7 35.7L41 41"/>`;
    case 'ring': return `<path class="${I}" d="M6 5v33h34"/><path class="fl" d="M8 16.6h32"/><path class="${A}" d="M8 35h6c2.2 0 2.6-27 6.4-27 3 0 3 14 5.4 13.2 2-.7 2-6.6 4.4-6.6 2.2 0 2.4 3 4.4 2.6 1.6-.3 2.2-.9 5.4-.9"/>`;
    case 'layers': return `<path class="${A}" d="M22 7l16 8-16 8-16-8z"/><path class="${I}" d="M6 22l16 8 16-8M6 28.5l16 8 16-8"/>`;
    case 'cloud': return `<path class="${I}" d="M13.5 34h18.5a8.2 8.2 0 0 0 1.3-16.3A11.2 11.2 0 0 0 12 16.6 8.7 8.7 0 0 0 13.5 34z"/><path class="${A}" d="M14.5 26.5h4.2l2.2-4.4 3.2 8.6 2.2-4.2h4.2"/>`;
    case 'llm': return `<path class="${I}" d="M22 8L8 18l4 16h20l4-16zM22 8v14M8 18l14 4 14-4M12 34l10-12 10 12"/><circle class="fn" cx="22" cy="8" r="3.1"/><circle class="fn" cx="8" cy="18" r="3.1"/><circle class="fn" cx="36" cy="18" r="3.1"/><circle class="fn" cx="12" cy="34" r="3.1"/><circle class="fn" cx="32" cy="34" r="3.1"/><circle class="fna" cx="22" cy="22" r="4.4"/>`;
    case 'db': return `<ellipse class="${I} fp" cx="22" cy="9.5" rx="14" ry="5"/><path class="${I}" d="M8 9.5v25c0 2.8 6.3 5 14 5s14-2.2 14-5v-25"/><path class="${A}" d="M8 18c0 2.8 6.3 5 14 5s14-2.2 14-5M8 26.5c0 2.8 6.3 5 14 5s14-2.2 14-5"/>`;
    case 'chip': return `<rect class="${I}" x="10" y="10" width="24" height="24" rx="3"/><path class="${I}" d="M16 4.5V10M22 4.5V10M28 4.5V10M16 34v5.5M22 34v5.5M28 34v5.5M4.5 16H10M4.5 22H10M4.5 28H10M34 16h5.5M34 22h5.5M34 28h5.5"/><path class="${A}" d="M15.5 17h3.5M22 17h6.5M15.5 22h3.5M22 22h6.5M15.5 27h3.5M22 27h6.5"/>`;
    case 'pareto': return `<path class="${I}" d="M5 5v34h34"/><circle class="fm" cx="21" cy="14" r="1.7"/><circle class="fm" cx="27" cy="19" r="1.7"/><circle class="fm" cx="31" cy="12" r="1.7"/><circle class="fm" cx="24" cy="26" r="1.7"/><circle class="fm" cx="34" cy="24" r="1.7"/><circle class="fm" cx="18" cy="21" r="1.7"/><path class="${A}" d="M9.5 10.5c2.4 9.4 8.4 17.5 26.5 23.5"/><circle class="fna" cx="11.6" cy="17" r="2.3"/><circle class="fna" cx="17.4" cy="26.4" r="2.3"/><circle class="fna" cx="27.6" cy="31.6" r="2.3"/>`;
    case 'draft': return `<rect class="${I}" x="5" y="5" width="34" height="34" rx="2.5"/><rect class="faf" x="9" y="9" width="12" height="10" rx="1"/><rect class="${I}" x="24" y="9" width="11" height="10" rx="1"/><rect class="${I}" x="9" y="22.5" width="26" height="5.5" rx="1"/><rect class="faf" x="9" y="31" width="8" height="4.5" rx="1"/><rect class="faf" x="20" y="31" width="15" height="4.5" rx="1"/>`;
    case 'refine': return `<path class="${I}" d="M35.4 17.5A14 14 0 0 0 10 12.6M8.6 26.5A14 14 0 0 0 34 31.4"/><path class="${I}" d="M9.6 6.6v6.6h6.6M34.4 37.4v-6.6h-6.6"/><path class="${A}" d="M14.5 22h15"/><circle class="fna" cx="24.5" cy="22" r="2.7"/>`;
    default: return '';
  }
}

// Mini glyphs for the machine flow (local coordinates, centered at 0,0)
function hfSchemGlyph(k) {
  if (k === 0) return `<path class="fi fs" d="M-8 -11v22l17-11z"/><path class="fi fs" d="M-20 -5h12M-20 5h12M9 0h11"/><path class="fa fs" d="M-15 5v9h31V0"/>`;
  if (k === 1) return `<path class="fi fs" d="M-13 -12v16M13 -12v16M-13 4h26M0 4v9M-17 -7v6M17 -7v6"/><path class="fa fs" d="M-13 -12h26"/><circle class="fna" cx="0" cy="13" r="2.2"/>`;
  return `<path class="fi fs" d="M-18 -8v16l11-8zM2 -8v16l11-8z"/><circle class="fi fs fp" cx="-4.6" cy="0" r="2.3"/><circle class="fi fs fp" cx="15.4" cy="0" r="2.3"/><path class="fa fs" d="M-24 0h6M-2.3 0H2M17.7 0h6"/>`;
}
function hfLayoutGlyph(k) {
  const v = k % 2 === 0;
  const bars = v
    ? [-20, -12, -4, 4, 12].map((x) => `<rect class="fly" x="${x}" y="-9" width="5" height="18" rx="0.8"/>`).join('')
    : [-9, -3, 3].map((y) => `<rect class="fly" x="-22" y="${y}" width="44" height="4" rx="0.8"/>`).join('');
  return `<rect class="flo" x="-26" y="-12" width="52" height="24" rx="2.5"/>${bars}`;
}
function hfSimGlyph(kind) {
  const ax = '<path class="fi fs fx" d="M-27 -11v22h54"/>';
  if (kind === 'ring') return `${ax}<path class="fl" d="M-25 -5h50"/><path class="fw-bad" d="M-25 9h4c1.6 0 2-17 4-17s2.2 14 4 14 2.2-12 4-12 2.2 10 4 10 2.2-9 4-9 2.2 8 4 8 2.2-7 4-7"/>`;
  if (kind === 'slow') return `${ax}<path class="fl" d="M-25 -5h50"/><path class="fw-bad" d="M-25 9h4c9 0 18-5 46-7"/>`;
  return `${ax}<path class="fl" d="M-25 -5h50"/><path class="fw-ok" d="M-25 9h5c2 0 2.6-16 6.6-16 2.6 0 3 3 5.6 2.4 2.2-.5 3-1.4 32.8-1.4"/>`;
}

function hfMarkers(id) {
  return `<defs>
    <marker id="${id}-m" viewBox="0 0 10 10" refX="8.2" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse"><path class="hf-mk" d="M1.2 1.4L8.6 5 1.2 8.6z"/></marker>
    <marker id="${id}-a" viewBox="0 0 10 10" refX="8.2" refY="5" markerWidth="5.4" markerHeight="5.4" orient="auto-start-reverse"><path class="hf-mk-a" d="M1.2 1.4L8.6 5 1.2 8.6z"/></marker>
    <linearGradient id="${id}-g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" class="hf-g0"/><stop offset="1" class="hf-g1"/></linearGradient>
  </defs>`;
}

function hfText(x, y, lines, cls, lh, anchor = 'middle') {
  const arr = Array.isArray(lines) ? lines : [lines];
  const y0 = y - ((arr.length - 1) * lh) / 2;
  return arr.map((s, i) => `<text class="${cls}" x="${x}" y="${(y0 + i * lh).toFixed(1)}" text-anchor="${anchor}">${s}</text>`).join('');
}

function hfPulse(d, dur, begin = 0, cls = 'hf-dot', r = 3.6) {
  return `<circle class="${cls}" r="${r}" opacity="0"><animateMotion dur="${dur}s" begin="${begin}s" repeatCount="indefinite" path="${d}"/><animate attributeName="opacity" values="0;1;1;0" keyTimes="0;0.06;0.88;1" dur="${dur}s" begin="${begin}s" repeatCount="indefinite"/></circle>`;
}

function hfPill(cx, cy, w, h, label, rot = 0) {
  const tf = rot ? ` transform="rotate(${rot} ${cx} ${cy})"` : '';
  return `<g${tf}><rect class="hf-pill" x="${cx - w / 2}" y="${cy - h / 2}" width="${w}" height="${h}" rx="${h / 2}"/><text class="hf-loop-t" x="${cx}" y="${cy + 4.3}" text-anchor="middle">${label}</text></g>`;
}

const HF_HUMAN_STAGES = [
  { title: ['Design Idea'], desc: ['Pick a topology', 'for the targets'], m: 'Pick a topology', icon: 'bulb' },
  { title: ['Schematic', 'Design'], desc: ['Size devices and', 'set bias currents'], m: 'Size devices and bias', icon: 'schem' },
  { title: ['Pre-PEX Sim'], desc: ['Check gain, BW', 'and power'], m: 'Check gain, BW, power', icon: 'step' },
  { title: ['Layout'], desc: ['Place, match and', 'route by hand'], m: 'Place, match, route', icon: 'layout' },
  { title: ['DRC, LVS', '&amp; PEX'], desc: ['Verify rules, then', 'extract parasitics'], m: 'Verify, extract RC', icon: 'drc' },
  { title: ['Post-PEX Sim'], desc: ['Re-verify with', 'parasitics'], m: 'Re-verify with RC', icon: 'ring' },
  { title: ['Final GDS'], desc: ['Export once all', 'targets are met'], m: 'Export when all pass', icon: 'layers', final: true },
];

function hsHumanFlowSvg(vertical, anim) {
  const S = HF_HUMAN_STAGES;
  const id = vertical ? 'hfhv' : 'hfhh';
  const flow = anim ? ' hf-flow' : '';
  let W, H, body = '';
  if (!vertical) {
    W = 1222; H = 342;
    const CW = 148, PITCH = 177, X0 = 6, CY = 74, CH = 182;
    const cx = (i) => X0 + i * PITCH + CW / 2;
    const midY = CY + CH / 2;
    const laneT = 26, laneB = 300;
    for (let i = 0; i < S.length - 1; i++) {
      body += `<path class="hf-fwd${flow}" d="M${X0 + i * PITCH + CW + 3} ${midY}H${X0 + (i + 1) * PITCH - 4}" marker-end="url(#${id}-m)"/>`;
    }
    const dTop = `M${cx(5)} ${CY - 3}V${laneT}H${cx(0)}V${CY - 5}`;
    const dTee = `M${cx(2)} ${CY - 3}V${laneT}`;
    const dBot = `M${cx(5)} ${CY + CH + 3}V${laneB}H${cx(1)}V${CY + CH + 5}`;
    const dBotTee = `M${cx(3)} ${laneB}V${CY + CH + 5}`;
    body += `<path class="hf-loop${flow}" d="${dTee}"/><path class="hf-loop${flow}" d="${dTop}" marker-end="url(#${id}-a)"/>`;
    body += `<path class="hf-loop${flow}" d="${dBot}" marker-end="url(#${id}-a)"/><path class="hf-loop${flow}" d="${dBotTee}" marker-end="url(#${id}-a)"/>`;
    body += `<circle class="hf-junc" cx="${cx(2)}" cy="${laneT}" r="3.6"/><circle class="hf-junc" cx="${cx(3)}" cy="${laneB}" r="3.6"/>`;
    if (anim) {
      body += hfPulse(dTop, 4.2, 0) + hfPulse(`${dTee}H${cx(0)}V${CY - 5}`, 4.2, 2.1);
      body += hfPulse(dBot, 4.2, 1.0) + hfPulse(`M${cx(5)} ${CY + CH + 3}V${laneB}H${cx(3)}V${CY + CH + 5}`, 4.2, 3.1);
    }
    body += hfPill((cx(0) + cx(2)) / 2, laneT, 138, 24, 'Revise topology');
    body += hfPill((cx(3) + cx(5)) / 2, laneB, 140, 24, 'Retune &amp; repeat');
    body += `<text class="hf-loop-m" x="${(cx(3) + cx(5)) / 2}" y="${laneB + 32}" text-anchor="middle">Targets missed after extraction</text>`;
    body += S.map((st, i) => {
      const x = X0 + i * PITCH, c = x + CW / 2, fin = !!st.final;
      return `<g class="hf-node${fin ? ' hf-node-final' : ''}" style="--i:${i}">
        <rect class="hf-card${fin ? ' hf-card-final' : ''}" x="${x}" y="${CY}" width="${CW}" height="${CH}" rx="14"${fin ? ` style="fill:url(#${id}-g)"` : ''}/>
        <g transform="translate(${c - 22} ${CY + 16})">${hfIcon(st.icon, fin)}</g>
        ${hfText(c, CY + 96.5, st.title, fin ? 'hf-t hf-on' : 'hf-t', 17)}
        ${hfText(c, CY + 146, st.desc, fin ? 'hf-d hf-on-d' : 'hf-d', 15.5)}
      </g>`;
    }).join('');
  } else {
    W = 360; H = 458;
    const X = 72, CW = 214, CH = 50, PITCH = 64, Y0 = 6;
    const cy = (i) => Y0 + i * PITCH + CH / 2;
    const midX = X + CW / 2;
    const laneL = 34, laneR = 324;
    for (let i = 0; i < S.length - 1; i++) {
      body += `<path class="hf-fwd${flow}" d="M${midX} ${Y0 + i * PITCH + CH + 2}V${Y0 + (i + 1) * PITCH - 3}" marker-end="url(#${id}-m)"/>`;
    }
    const dL = `M${X - 3} ${cy(5)}H${laneL}V${cy(0)}H${X - 5}`;
    const dLTee = `M${X - 3} ${cy(2)}H${laneL}`;
    const dR = `M${X + CW + 3} ${cy(5)}H${laneR}V${cy(1)}H${X + CW + 5}`;
    const dRTee = `M${laneR} ${cy(3)}H${X + CW + 5}`;
    body += `<path class="hf-loop${flow}" d="${dLTee}"/><path class="hf-loop${flow}" d="${dL}" marker-end="url(#${id}-a)"/>`;
    body += `<path class="hf-loop${flow}" d="${dR}" marker-end="url(#${id}-a)"/><path class="hf-loop${flow}" d="${dRTee}" marker-end="url(#${id}-a)"/>`;
    body += `<circle class="hf-junc" cx="${laneL}" cy="${cy(2)}" r="3.2"/><circle class="hf-junc" cx="${laneR}" cy="${cy(3)}" r="3.2"/>`;
    if (anim) body += hfPulse(dL, 4.2, 0, 'hf-dot', 3.2) + hfPulse(dR, 4.2, 1.6, 'hf-dot', 3.2);
    body += hfPill(laneL, (cy(0) + cy(2)) / 2, 116, 21, 'Revise topology', -90);
    body += hfPill(laneR, (cy(3) + cy(5)) / 2 + 2, 112, 21, 'Retune &amp; repeat', 90);
    body += S.map((st, i) => {
      const y = Y0 + i * PITCH, fin = !!st.final;
      return `<g class="hf-node${fin ? ' hf-node-final' : ''}" style="--i:${i}">
        <rect class="hf-card${fin ? ' hf-card-final' : ''}" x="${X}" y="${y}" width="${CW}" height="${CH}" rx="11"${fin ? ` style="fill:url(#${id}-g)"` : ''}/>
        <g transform="translate(${X + 10} ${y + 10.5}) scale(0.66)">${hfIcon(st.icon, fin)}</g>
        <text class="hf-t hf-t-sm${fin ? ' hf-on' : ''}" x="${X + 48}" y="${y + 22}">${st.title.join(' ')}</text>
        <text class="hf-d hf-d-sm${fin ? ' hf-on-d' : ''}" x="${X + 48}" y="${y + 38}">${st.m}</text>
      </g>`;
    }).join('');
  }
  return `<svg class="hs-flow-svg ${vertical ? 'is-v' : 'is-h'}" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="Human analog design flow: design idea, schematic design, pre-PEX simulation, layout, DRC, LVS and PEX, post-PEX simulation, final GDS, with feedback loops to revise the topology and to retune and repeat">${hfMarkers(id)}${body}</svg>`;
}

const HF_MACHINE_PASS = [true, false, true, true, false, true];
const HF_MACHINE_SIM = ['ok', 'ring', 'ok', 'ok', 'slow', 'ok'];

function hfGate(cx, cy, ok, r = 13) {
  const s = r / 13;
  return ok
    ? `<g transform="translate(${cx} ${cy})"><g class="hf-gate-in"><circle class="hf-gate-ok" r="${r}"/><path class="hf-gate-ok-mk" d="M${-5.4 * s} ${0.2 * s}l${3.6 * s} ${3.6 * s} ${7.2 * s} ${-7.6 * s}"/></g></g>`
    : `<g transform="translate(${cx} ${cy})"><circle class="hf-gate-no" r="${r}"/><path class="hf-gate-no-mk" d="M${-4.4 * s} ${-4.4 * s}l${8.8 * s} ${8.8 * s}M${4.4 * s} ${-4.4 * s}l${-8.8 * s} ${8.8 * s}"/></g>`;
}

function hsMachineFlowSvg(vertical, anim) {
  const id = vertical ? 'hfmv' : 'hfmh';
  const flow = anim ? ' hf-flow' : '';
  const P = HF_MACHINE_PASS;
  let W, H, wires = '', dots = '', nodes = '';
  if (!vertical) {
    W = 1100; H = 488;
    const yr = (k) => 80 + 44 * k;
    const ys = (s) => (yr(2 * s) + yr(2 * s + 1)) / 2;
    const XS = 432, XL = 562, XM = 692, XG = 808, DBX = 884, DBW = 212, DBY = 62, DBH = 252;
    const LLM = { x: 180, y: 106, w: 160, h: 168 };
    const KN = { x: 0, y: 134, w: 140, h: 112 };
    const mid = 190;
    nodes += `<text class="hf-sec" x="0" y="16">OFFLINE DATABASE CONSTRUCTION</text>`;
    nodes += hfText(XS, 47, 'Schematics', 'hf-lbl', 0) + hfText(XL, 47, 'Layout variants', 'hf-lbl', 0)
      + hfText(XM, 47, 'Batch simulation', 'hf-lbl', 0) + hfText(XG, 47, 'Screening', 'hf-lbl', 0);
    wires += `<path class="hf-fwd${flow}" d="M${KN.x + KN.w + 3} ${mid}H${LLM.x - 4}" marker-end="url(#${id}-m)"/>`;
    for (let s = 0; s < 3; s++) {
      wires += `<path class="hf-wire${flow}" d="M${LLM.x + LLM.w} ${mid}C${LLM.x + LLM.w + 34} ${mid} ${XS - 70} ${ys(s)} ${XS - 36} ${ys(s)}"/>`;
    }
    for (let k = 0; k < 6; k++) {
      const s = k >> 1, y = yr(k), sy = ys(s);
      wires += `<path class="hf-wire${flow}" d="M${XS + 36} ${sy}C${XS + 62} ${sy} ${XL - 58} ${y} ${XL - 34} ${y}"/>`;
      wires += `<path class="hf-wire${flow}" d="M${XL + 34} ${y}H${XM - 40}" marker-end="url(#${id}-m)"/>`;
      wires += `<path class="hf-wire${flow}" d="M${XM + 37} ${y}H${XG - 17}" marker-end="url(#${id}-m)"/>`;
      if (P[k]) wires += `<path class="hf-wire hf-wire-acc${flow}" d="M${XG + 14} ${y}H${DBX - 4}" marker-end="url(#${id}-a)"/>`;
      if (anim) {
        const d = `M${LLM.x + LLM.w} ${mid}C${LLM.x + LLM.w + 34} ${mid} ${XS - 70} ${sy} ${XS - 36} ${sy}H${XS + 36}C${XS + 62} ${sy} ${XL - 58} ${y} ${XL - 34} ${y}H${XG}${P[k] ? `H${DBX + 10}` : ''}`;
        dots += hfPulse(d, P[k] ? 3.6 : 3.1, 0, P[k] ? 'hf-dot' : 'hf-dot hf-dot-rej', 3.4);
      }
    }
    if (anim) dots += hfPulse(`M${KN.x + KN.w} ${mid}H${LLM.x + 10}`, 1.2, 0, 'hf-dot', 3.2);
    // Feeder conduit: Valid Design Database -> Draft Design
    const BX = (i) => i * 228, BY = 392, BW = 188, BH = 90, bMid = BY + BH / 2;
    const dbCx = DBX + DBW / 2, draftCx = BX(2) + BW / 2;
    const dCond = `M${dbCx} ${DBY + DBH + 2}V346H${draftCx}V${BY - 6}`;
    wires += `<path class="hf-conduit-under" d="${dCond}"/><path class="hf-conduit${flow}" d="${dCond}" marker-end="url(#${id}-a)"/>`;
    if (anim) dots += hfPulse(dCond, 2.6, 0.4, 'hf-dot', 4);
    nodes += `<text class="hf-sec" x="0" y="374">PER-TARGET AGILE DESIGN</text>`;
    for (let i = 0; i < 4; i++) {
      wires += `<path class="hf-fwd${flow}" d="M${BX(i) + BW + 3} ${bMid}H${BX(i + 1) - 4}" marker-end="url(#${id}-m)"/>`;
    }
    if (anim) dots += hfPulse(`M${BW} ${bMid}H${BX(4) + 12}`, 4.4, 0.9, 'hf-dot', 3.4);
    // Knowledge + LLM Agents
    nodes += `<rect class="hf-card" x="${KN.x}" y="${KN.y}" width="${KN.w}" height="${KN.h}" rx="14"/>
      <g transform="translate(${KN.x + KN.w / 2 - 22} ${KN.y + 12})">${hfIcon('cloud')}</g>
      ${hfText(KN.x + KN.w / 2, KN.y + 81, ['Circuit', 'Knowledge'], 'hf-t', 17)}`;
    nodes += `<rect class="hf-card hf-card-acc" x="${LLM.x}" y="${LLM.y}" width="${LLM.w}" height="${LLM.h}" rx="14"/>
      <g transform="translate(${LLM.x + LLM.w / 2 - 22} ${LLM.y + 12})">${hfIcon('llm')}</g>
      ${hfText(LLM.x + LLM.w / 2, LLM.y + 78, 'LLM Agents', 'hf-t', 0)}
      ${hfText(LLM.x + LLM.w / 2, LLM.y + 116, ['Size and bias known', 'topologies into', 'many schematics'], 'hf-d', 15.5)}`;
    for (let s = 0; s < 3; s++) {
      nodes += `<rect class="hf-box" x="${XS - 36}" y="${ys(s) - 25}" width="72" height="50" rx="9"/><g transform="translate(${XS} ${ys(s)})">${hfSchemGlyph(s)}</g>`;
    }
    for (let k = 0; k < 6; k++) {
      const y = yr(k);
      nodes += `<rect class="hf-box" x="${XL - 34}" y="${y - 18}" width="68" height="36" rx="7"/><g transform="translate(${XL} ${y})">${hfLayoutGlyph(k)}</g>`;
      nodes += `<rect class="hf-box${P[k] ? '' : ' hf-box-rej'}" x="${XM - 37}" y="${y - 18}" width="74" height="36" rx="7"/><g transform="translate(${XM} ${y})">${hfSimGlyph(HF_MACHINE_SIM[k])}</g>`;
      nodes += `<g class="hf-gate${P[k] ? ' is-ok' : ' is-no'}" style="--k:${k}">${hfGate(XG, y, P[k])}</g>`;
    }
    nodes += `<rect class="hf-db" x="${DBX}" y="${DBY}" width="${DBW}" height="${DBH}" rx="16"/>
      <g transform="translate(${dbCx - 22} ${DBY + 26})">${hfIcon('db')}</g>
      ${hfText(dbCx, DBY + 102, ['Valid Design', 'Database'], 'hf-t hf-t-lg', 19)}
      ${hfText(dbCx, DBY + 170, ['Every passing layout,', 'stored with its schematic', 'and post-PEX results'], 'hf-d', 15.5)}`;
    const BOT = [
      { icon: 'chip', t: ['Chip Spec'], d: ['Targets &amp; corners'] },
      { icon: 'pareto', t: ['Data-Driven', 'Design'], d: [] },
      { icon: 'draft', t: ['Draft Design'], d: ['(Assembled from', 'Database Cells)'] },
      { icon: 'refine', t: ['Iterative', 'Refine'], d: [] },
      { icon: 'layers', t: ['GDS export'], d: ['For signoff'], final: true },
    ];
    nodes += BOT.map((b, i) => {
      const x = BX(i), fin = !!b.final, acc = i === 1 || i === 2;
      const tLines = b.t.length, dLines = b.d.length;
      const blockH = tLines * 17 + (dLines ? 4 + dLines * 14 : 0);
      const ty = bMid - blockH / 2 + 12;
      const tSvg = b.t.map((s, j) => `<text class="hf-t${fin ? ' hf-on' : ''}" x="${x + 62}" y="${(ty + j * 17).toFixed(1)}">${s}</text>`).join('');
      const dSvg = b.d.map((s, j) => `<text class="hf-d${fin ? ' hf-on-d' : ''}" x="${x + 62}" y="${(ty + tLines * 17 + 2 + j * 14).toFixed(1)}">${s}</text>`).join('');
      return `<g class="hf-node${fin ? ' hf-node-final' : ''}" style="--i:${i}">
        <rect class="hf-card${fin ? ' hf-card-final' : acc ? ' hf-card-acc' : ''}" x="${x}" y="${BY}" width="${BW}" height="${BH}" rx="14"${fin ? ` style="fill:url(#${id}-g)"` : ''}/>
        <g transform="translate(${x + 12} ${bMid - 19}) scale(0.86)">${hfIcon(b.icon, fin)}</g>${tSvg}${dSvg}</g>`;
    }).join('');
  } else {
    W = 360; H = 500;
    const cxk = (k) => 30 + 60 * k;
    const xs = (s) => (cxk(2 * s) + cxk(2 * s + 1)) / 2;
    const KN = { x: 0, y: 22, w: 140, h: 52 };
    const LLM = { x: 176, y: 22, w: 184, h: 52 };
    const llmBx = LLM.x + LLM.w / 2, llmBy = LLM.y + LLM.h;
    const SY = 98, SH = 34, LY = 152, LH = 26, MY = 192, MH = 26, GY = 240, GR = 10;
    const DB = { x: 18, y: 272, w: 324, h: 46 };
    nodes += `<text class="hf-sec hf-sec-sm" x="0" y="12">OFFLINE DATABASE CONSTRUCTION</text>`;
    wires += `<path class="hf-fwd${flow}" d="M${KN.x + KN.w + 3} ${KN.y + KN.h / 2}H${LLM.x - 4}" marker-end="url(#${id}-m)"/>`;
    for (let s = 0; s < 3; s++) {
      wires += `<path class="hf-wire${flow}" d="M${llmBx} ${llmBy}C${llmBx} ${llmBy + 14} ${xs(s)} ${SY - 14} ${xs(s)} ${SY}"/>`;
    }
    for (let k = 0; k < 6; k++) {
      const s = k >> 1, x = cxk(k);
      wires += `<path class="hf-wire${flow}" d="M${xs(s)} ${SY + SH}C${xs(s)} ${SY + SH + 12} ${x} ${LY - 12} ${x} ${LY}"/>`;
      wires += `<path class="hf-wire${flow}" d="M${x} ${LY + LH}V${MY - 3}" marker-end="url(#${id}-m)"/>`;
      wires += `<path class="hf-wire${flow}" d="M${x} ${MY + MH}V${GY - GR - 3}" marker-end="url(#${id}-m)"/>`;
      if (P[k]) wires += `<path class="hf-wire hf-wire-acc${flow}" d="M${x} ${GY + GR}V${DB.y - 3}" marker-end="url(#${id}-a)"/>`;
      if (anim) {
        const d = `M${llmBx} ${llmBy}C${llmBx} ${llmBy + 14} ${xs(s)} ${SY - 14} ${xs(s)} ${SY}V${SY + SH}C${xs(s)} ${SY + SH + 12} ${x} ${LY - 12} ${x} ${LY}V${GY}${P[k] ? `V${DB.y + 8}` : ''}`;
        dots += hfPulse(d, P[k] ? 3.6 : 3.1, 0, P[k] ? 'hf-dot' : 'hf-dot hf-dot-rej', 3);
      }
    }
    const R1 = 356, R2 = 440, RH = 54;
    const RX = [0, 128, 256], RW = 104;
    const draftCx = RX[2] + RW / 2;
    const dCond = `M${draftCx} ${DB.y + DB.h + 2}V${R1 - 5}`;
    wires += `<path class="hf-conduit-under" d="${dCond}"/><path class="hf-conduit${flow}" d="${dCond}" marker-end="url(#${id}-a)"/>`;
    wires += `<path class="hf-fwd${flow}" d="M${RX[0] + RW + 3} ${R1 + RH / 2}H${RX[1] - 4}" marker-end="url(#${id}-m)"/>`;
    wires += `<path class="hf-fwd${flow}" d="M${RX[1] + RW + 3} ${R1 + RH / 2}H${RX[2] - 4}" marker-end="url(#${id}-m)"/>`;
    wires += `<path class="hf-fwd${flow}" d="M${draftCx} ${R1 + RH + 3}V${R2 - 4}" marker-end="url(#${id}-m)"/>`;
    wires += `<path class="hf-fwd${flow}" d="M${RX[2] - 3} ${R2 + RH / 2}H${RX[1] + RW + 4}" marker-end="url(#${id}-m)"/>`;
    if (anim) dots += hfPulse(dCond, 2.2, 0.4, 'hf-dot', 3.4);
    nodes += `<text class="hf-sec hf-sec-sm" x="0" y="${R1 - 12}">PER-TARGET AGILE DESIGN</text>`;
    nodes += `<rect class="hf-card" x="${KN.x}" y="${KN.y}" width="${KN.w}" height="${KN.h}" rx="11"/>
      <g transform="translate(${KN.x + 9} ${KN.y + 11}) scale(0.68)">${hfIcon('cloud')}</g>
      <text class="hf-t hf-t-sm" x="${KN.x + 46}" y="${KN.y + 23}">Circuit</text><text class="hf-t hf-t-sm" x="${KN.x + 46}" y="${KN.y + 39}">Knowledge</text>`;
    nodes += `<rect class="hf-card hf-card-acc" x="${LLM.x}" y="${LLM.y}" width="${LLM.w}" height="${LLM.h}" rx="11"/>
      <g transform="translate(${LLM.x + 9} ${LLM.y + 11}) scale(0.68)">${hfIcon('llm')}</g>
      <text class="hf-t hf-t-sm" x="${LLM.x + 46}" y="${LLM.y + 23}">LLM Agents</text><text class="hf-d hf-d-sm" x="${LLM.x + 46}" y="${LLM.y + 39}">Size known topologies</text>`;
    for (let s = 0; s < 3; s++) {
      nodes += `<rect class="hf-box" x="${xs(s) - 38}" y="${SY}" width="76" height="${SH}" rx="7"/><g transform="translate(${xs(s)} ${SY + SH / 2}) scale(0.82)">${hfSchemGlyph(s)}</g>`;
    }
    for (let k = 0; k < 6; k++) {
      const x = cxk(k);
      nodes += `<rect class="hf-box" x="${x - 25}" y="${LY}" width="50" height="${LH}" rx="5"/><g transform="translate(${x} ${LY + LH / 2}) scale(0.74)">${hfLayoutGlyph(k)}</g>`;
      nodes += `<rect class="hf-box${P[k] ? '' : ' hf-box-rej'}" x="${x - 26}" y="${MY}" width="52" height="${MH}" rx="5"/><g transform="translate(${x} ${MY + MH / 2}) scale(0.78)">${hfSimGlyph(HF_MACHINE_SIM[k])}</g>`;
      nodes += `<g class="hf-gate${P[k] ? ' is-ok' : ' is-no'}" style="--k:${k}">${hfGate(x, GY, P[k], GR)}</g>`;
    }
    nodes += `<rect class="hf-db" x="${DB.x}" y="${DB.y}" width="${DB.w}" height="${DB.h}" rx="12"/>
      <g transform="translate(${DB.x + 12} ${DB.y + 8}) scale(0.68)">${hfIcon('db')}</g>
      <text class="hf-t hf-t-sm" x="${DB.x + 50}" y="${DB.y + 20}">Valid Design Database</text>
      <text class="hf-d hf-d-sm" x="${DB.x + 50}" y="${DB.y + 36}">Passing layouts + schematics + results</text>`;
    const ROWC = [
      { x: RX[0], y: R1, t: ['Chip Spec'], d: 'Targets' },
      { x: RX[1], y: R1, t: ['Data-Driven', 'Design'], d: '', acc: true },
      { x: RX[2], y: R1, t: ['Draft Design'], d: 'from DB cells', acc: true },
      { x: RX[2], y: R2, t: ['Iterative', 'Refine'], d: '' },
      { x: RX[1], y: R2, t: ['GDS export'], d: 'For signoff', final: true },
    ];
    nodes += ROWC.map((b, i) => {
      const fin = !!b.final;
      const n = b.t.length + (b.d ? 1 : 0);
      const y0 = b.y + RH / 2 - ((n - 1) * 15) / 2 + 4.5;
      const lines = [...b.t.map((s) => [s, `hf-t hf-t-sm${fin ? ' hf-on' : ''}`]), ...(b.d ? [[b.d, `hf-d hf-d-sm${fin ? ' hf-on-d' : ''}`]] : [])];
      return `<g class="hf-node${fin ? ' hf-node-final' : ''}" style="--i:${i}">
        <rect class="hf-card${fin ? ' hf-card-final' : b.acc ? ' hf-card-acc' : ''}" x="${b.x}" y="${b.y}" width="${RW}" height="${RH}" rx="11"${fin ? ` style="fill:url(#${id}-g)"` : ''}/>
        ${lines.map(([s, cls], j) => `<text class="${cls}" x="${b.x + RW / 2}" y="${(y0 + j * 15).toFixed(1)}" text-anchor="middle">${s}</text>`).join('')}</g>`;
    }).join('');
  }
  return `<svg class="hs-flow-svg ${vertical ? 'is-v' : 'is-h'}" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="Machine analog design flow: circuit knowledge feeds LLM agents that generate three schematics with two layout variants each, batch simulation and automated screening fill a valid design database; a new chip spec then goes through data-driven design, a draft assembled from database cells, iterative refinement and final GDS">${hfMarkers(id)}${wires}${dots}${nodes}</svg>`;
}

// Frustrated engineer (adapted from the project illustration): scratches their head while the simulated step response
// (solid) keeps missing the target (dashed). All colours come from the theme palette via .hs-eng classes.
function hsEngineerSvg() {
  return `<svg class="hs-eng" viewBox="-6 -4 716 336" role="img" aria-label="A frustrated engineer scratches their head while comparing a schematic with a simulated step response that misses its target">
<g id="engineer-at-workstation">
<g id="display" transform="translate(36 0) scale(1) scale(0.956 1)">
<path class="f-mut" d="M505 234H577L585 309H497Z"/>
<rect class="f-hw" x="462" y="305" width="158" height="14" rx="7"/>
<rect class="f-hw" x="387" y="43" width="309" height="221" rx="15"/>
<rect class="f-paper" x="397" y="54" width="289" height="184" rx="7"/>
<rect class="f-sf" x="397" y="54" width="289" height="21" rx="5"/>
<path class="s-key" stroke-width="2" d="M398 75L685 75"/>
<ellipse class="f-swt eg-blink" cx="413" cy="65" rx="3.5" ry="3.5"/>
<ellipse class="f-mut" cx="427" cy="65" rx="3.5" ry="3.5"/>
<ellipse class="f-dot2" cx="441" cy="65" rx="3.5" ry="3.5"/>
<ellipse class="f-dot3" cx="541" cy="251" rx="3.7" ry="3.7"/>
<path class="s-key" stroke-width="2" d="M543 91L543 221"/>
<g id="feedback-amplifier" transform="translate(410 93) scale(1)">
<path class="f-soft s-ink" stroke-width="4" d="M32 2V66L92 34Z"/>
<path class="s-ink" stroke-width="3.5" d="M40 21H51M45.5 15.5V26.5M40 47H51"/>
<path class="s-ink" stroke-width="3.5" d="M2 21H32M32 47H14V74H42M80 74H105V34M92 34H118M14 74V82M14 105V112M4 112H24M8 118H20"/>
<path class="s-acc" stroke-width="3.6" d="M42 74L46 67L52 81L58 67L64 81L70 67L76 81L80 74M14 82L9 85L19 90L9 96L19 101L14 105"/>
<ellipse class="f-ink" cx="105" cy="34" rx="4.3" ry="4.3"/>
<ellipse class="f-ink" cx="14" cy="74" rx="4.3" ry="4.3"/>
<ellipse class="f-paper s-acc" stroke-width="3" cx="2" cy="21" rx="4" ry="4"/>
<ellipse class="f-paper s-acc" stroke-width="3" cx="118" cy="34" rx="4" ry="4"/>
</g>
<g class="eg-resp" id="transient-response" transform="translate(557 100) scale(1)">
<rect class="f-band" x="0" y="26" width="113" height="15" rx="0"/>
<path class="s-ink" stroke-width="3.9" d="M0 0V106H115"/>
<path class="s-mut" stroke-width="3.5" d="M2 90H19V34H113" stroke-dasharray="5 7"/>
<path class="s-acc" stroke-width="5" d="M2 90H14C23 90 22 5 35 5C48 5 43 51 56 51C68 51 66 25 79 29S90 37 112 34" pathLength="1"/>
</g>
</g>
<g id="engineer">
<g id="right-forearm">
<path class="f-skin" d="M20 150C10 131 17 116 33 104C48 92 65 84 84 64L109 58L113 82C99 103 92 113 67 141L47 168Z"/>
</g>
<path class="f-swt" d="M86 106Q120 152 165 157L220 158C299 152 349 168 371 227Q347 249 298 257L289 318H90L104 244Q47 223 7 153Q34 121 86 106Z"/>
<path class="s-acc" stroke-width="5" d="M105 244Q118 212 108 198M297 252Q290 218 267 207"/>
<path class="s-acc" stroke-width="4" d="M24 171Q48 141 96 124M296 228Q325 204 359 209"/>
<path class="f-acc" d="M146 154Q188 141 232 157C237 206 153 198 146 154Z"/>
<path class="f-skin" d="M171 115L158 159Q164 179 197 182Q214 183 223 166L216 114Z"/>
<g class="eg-head" id="engineer-expression" transform="rotate(7 204 101)">
<path class="f-hair" d="M158 143Q118 123 125 86Q114 64 129 46Q141 27 168 31Q183 12 209 18Q220 19 230 29C257 19 282 44 267 67Q262 76 244 78L184 142Z"/>
<path class="f-skin" d="M168 85C172 45 229 39 245 63L251 98L262 112Q266 119 252 119L250 136C246 154 225 158 195 145L180 137L168 116Z"/>
<path class="f-hair" d="M143 99Q131 57 169 40Q236 10 259 66Q230 72 206 54Q204 74 182 83L177 107L156 116Z"/>
<ellipse class="f-skin" cx="165" cy="109" rx="14.5" ry="14.5"/>
<path class="s-hair" stroke-width="3" d="M159 108Q165 101 170 112"/>
<path class="s-hair" stroke-width="4.5" d="M176 102L195 98M228 96H236"/>
<ellipse class="f-white s-hair" stroke-width="4.4" cx="209" cy="99" rx="17.8" ry="17.8"/>
<ellipse class="f-white s-hair" stroke-width="4.4" cx="249" cy="98" rx="13" ry="16"/>
<ellipse class="f-hair" cx="216" cy="100" rx="3.8" ry="5.4"/>
<ellipse class="f-hair" cx="254" cy="99" rx="3.4" ry="5"/>
<path class="s-hair" stroke-width="3.9" d="M194 78L209 72M239 73L251 77M221 134Q229 127 238 131"/>
</g>
<g class="eg-scratch" id="right-hand-scratching">
<path class="f-skin2" d="M105 51L121 36L139 28L144 34L149 43C153 48 151 53 145 57L135 66L110 54Z"/>
<path class="f-skin" d="M74 74C92 56 97 43 110 34L130 21C135 18 138 18 143 20L157 25C161 27 162 29 163 33L166 42C167 49 159 50 156 45L152 37Q151 35 148 34L140 32Q137 31 134 34L124 43C127 42 131 42 134 44L144 50Q149 53 145 58Q143 61 139 62Q141 68 134 72L130 74Q129 80 123 82Q112 85 102 98Z"/>
<path class="f-hair" d="M109 49C115 45 121 42 126 42C131 41 136 45 143 49L139 48.3C134 46 130 43 126 44Q120 45 111 51Q108 52 109 49Z"/>
<path class="f-hair" d="M109 58C113 55 118 52 123 54L134 58Q138 60 139 62L136 61L123 56Q119 54.5 111 60Q108 61 109 58Z"/>
<path class="f-hair" d="M108 67Q114 62 120 65L127 69Q130 71 130 74L127 72L119 67Q115 65 110 69Q107 70 108 67Z"/>
<path class="s-glint" stroke-width="2.15" d="M175 38Q177 42 175 47M182 36Q184 40 183 44"/>
</g>
</g>
<g id="keyboard">
<path class="f-hw" d="M184 272H394L435 317H148Z"/>
<path class="" class="eg-keys" d="M190 280h11v5h-11zM207 280h11v5h-11zM224 280h11v5h-11zM241 280h11v5h-11zM258 280h11v5h-11zM275 280h11v5h-11zM292 280h11v5h-11zM309 280h11v5h-11zM326 280h11v5h-11zM343 280h11v5h-11zM360 280h11v5h-11zM377 280h11v5h-11zM181 291h11v5h-11zM198 291h11v5h-11zM215 291h11v5h-11zM232 291h11v5h-11zM249 291h11v5h-11zM266 291h11v5h-11zM283 291h11v5h-11zM300 291h11v5h-11zM317 291h11v5h-11zM334 291h11v5h-11zM351 291h11v5h-11zM368 291h11v5h-11zM385 291h11v5h-11zM172 302h11v5h-11zM189 302h11v5h-11zM206 302h11v5h-11zM223 302h11v5h-11zM240 302h11v5h-11zM257 302h11v5h-11zM274 302h11v5h-11zM291 302h11v5h-11zM308 302h11v5h-11zM325 302h11v5h-11zM342 302h11v5h-11zM359 302h11v5h-11zM376 302h11v5h-11zM393 302h11v5h-11z"/>
</g>
<g id="left-hand-on-keyboard">
<path class="f-skin2" d="M239 249L212 254Q204 255 201 259L188 274C184 280 191 286 197 281L211 272L243 263Z"/>
<path class="f-skin" d="M302 234C325 217 355 213 369 221C384 234 382 257 366 267C348 278 316 274 289 273Q272 271 264 274L258 278Q255 281 253 287C250 294 242 291 243 285L245 278L241 281Q239 282 239 286L236 294C234 301 225 299 226 292L229 277L223 284L220 296C218 302 209 302 209 294L211 279L216 270L211 274L205 286C202 293 193 290 195 282L199 270Q201 264 205 261L228 244C234 240 243 236 251 237L272 241C285 244 298 240 308 238Q304 237 302 234Z"/>
<path class="s-hair" stroke-width="2.15" d="M214.3 272Q222 262 234 259M228 278.2Q234 270 245 266M244 279Q249 273 255 272"/>
</g>
<rect class="f-hw" x="7" y="317" width="692" height="7.5" rx="3.75"/>
</g>
</svg>`;
}

function hsIntroPagesHtml(anim) {
  return `
          <div class="hs-ipage hs-hero" id="hs-hero" aria-label="Analog IC Database title">
            <div class="hs-hero-glow" aria-hidden="true"></div>
            <div class="hs-hero-inner">
              <h1 class="hs-hero-title">Analog IC Database</h1>
              <span class="hs-hero-rule" aria-hidden="true"></span>
              <p class="hs-hero-sub">LLM-Assisted Agile Analog Circuit Design Demo</p>
              <div class="hs-hero-byline">By <a href="https://www.saliganelab.com/" rel="author">ReaLLMASIC Lab</a></div>
            </div>
          </div>

          <div class="hs-ipage hs-flow" id="hs-human" aria-hidden="true">
            <div class="hs-flow-inner">
              <header class="hs-flow-head hs-flow-head-eng">
                <div class="hs-eng-wrap">${hsEngineerSvg()}</div>
                <div class="hs-flow-head-txt">
                  <div class="hs-eyebrow">Conventional Flow · Iterative</div>
                  <h2 class="hs-flow-title">Human Design Process</h2>
                  <p class="hs-flow-sub">One target at a time: every new spec walks the whole cycle by hand, and every miss sends it back.</p>
                </div>
              </header>
              <figure class="hs-flow-fig">
                <figcaption class="hs-flow-cap">Design cycle, repeated for every target</figcaption>
                ${hsHumanFlowSvg(false, anim)}
                ${hsHumanFlowSvg(true, anim)}
              </figure>
              <ul class="hs-flow-bullets cols-3">
                <li><b>Redesign per target.</b> Each new spec reopens topology selection and device sizing almost from scratch.</li>
                <li><b>Manual retuning.</b> New supplies, speeds or loads mean re-balancing bias, CMFB and compensation by hand until the loop is stable again.</li>
                <li><b>Late parasitic surprises.</b> Misses surface only after extraction, forcing repeated layout, DRC/LVS and post-PEX simulation passes.</li>
              </ul>
            </div>
          </div>

          <div class="hs-ipage hs-flow" id="hs-machine" aria-hidden="true">
            <div class="hs-flow-inner">
              <header class="hs-flow-head">
                <div class="hs-eyebrow">Analog IC Database Flow · Data-Driven · Feed-Forward</div>
                <h2 class="hs-flow-title">Machine Design Process</h2>
                <p class="hs-flow-sub">Build a verified cell database once, in parallel, then assemble any new target from it.</p>
              </header>
              <figure class="hs-flow-fig">
                ${hsMachineFlowSvg(false, anim)}
                ${hsMachineFlowSvg(true, anim)}
              </figure>
              <ul class="hs-flow-bullets cols-4">
                <li><b>Parallel generation.</b> LLM agents size known topologies into many schematics, each expanded into several layout variants at once.</li>
                <li><b>One-pass screening.</b> A single batch of post-PEX simulations checks every variant; only DRC/LVS-clean, on-spec cells enter the Valid Design Database.</li>
                <li><b>Pareto-driven assembly.</b> A new chip spec picks cells from the database Pareto front and composes them hierarchically into a draft.</li>
                <li><b>Targeted refinement.</b> The flow refines the assembled design and exports GDS for signoff checks.</li>
              </ul>
            </div>
          </div>`;
}

function hsContainBox(vw, vh, iw, ih, padPx = 10) {
  const aw = Math.max(20, vw - padPx * 2);
  const ah = Math.max(20, vh - padPx * 2);
  const ar = (iw > 0 && ih > 0) ? iw / ih : 1;
  let w = aw, h = aw / ar;
  if (h > ah) { h = ah; w = ah * ar; }
  return { x: (vw - w) / 2, y: (vh - h) / 2, w, h };
}

function hsRenderCardInner(st) {
  const cb = st.childBox;
  const staticBox = cb ? `<div class="hs-callout hs-callout-static" style="left:${(cb.x * 100).toFixed(2)}%;top:${(cb.y * 100).toFixed(2)}%;width:${(cb.w * 100).toFixed(2)}%;height:${(cb.h * 100).toFixed(2)}%;"><span class="hs-callout-tag">${esc(cb.label || '')}</span></div>` : '';
  return `
      <div class="hs-card-top">
        <span class="hs-tier-pill">${esc(st.tier)} · ${esc(st.tierLabel)}</span>
        <span class="hs-id-pill mono">${esc(st.design_id)}</span>
      </div>
      <div class="hs-card-static-layout">
        <div class="hs-static-img-wrap">
          <img src="${esc(st.image?.src || '')}" alt="${esc(st.title)} GDS layout" width="${st.image?.w || 720}" height="${st.image?.h || 720}" decoding="async">
          ${staticBox}
        </div>
        <div class="hs-static-meta">${esc(st.dimensions)} · ${esc(st.tech)}${st.vdd ? ` · ${esc(st.vdd)}` : ''}</div>
      </div>
      <h2 class="hs-card-title">${esc(st.title)}</h2>
      <p class="hs-card-desc">${esc(st.description)}</p>
      <div class="hs-specs">
        ${(st.specs || []).map((sp) => `<div class="hs-spec"><span class="hs-spec-k">${esc(sp.k)}</span><b class="hs-spec-v">${esc(sp.v)}</b></div>`).join('')}
      </div>
      ${st.schematic ? hsRenderSwitchSchematic(st.schematic) : hsRenderPlotSvg(st.plot)}
      <div class="hs-card-actions">
        <a class="hs-cta" href="${esc(st.href)}">${esc(st.ctaLabel || 'Open Design')} ${HS_ARROW_SVG}</a>
        <a class="hs-link-sub" href="${tabHref('hierarchy')}">Full hierarchy</a>
      </div>`;
}

function hsInitialCandIdx(candidates) {
  const n = candidates.length;
  if (n <= 1) return 0;
  let raw = S.cand || '';
  if (!raw) {
    try { raw = new URLSearchParams(location.search).get('cand') || ''; } catch (e) { /* ignore */ }
  }
  if (!raw) {
    try { raw = sessionStorage.getItem('aicdb_home_cand') || ''; } catch (e) { /* ignore */ }
  }
  const parsed = parseInt(raw, 10);
  if (Number.isFinite(parsed) && parsed >= 1 && parsed <= n) return parsed - 1;
  return 0;
}

async function renderHome(main) {
  cleanupHomeStory();
  if (!HOME_STORY) {
    try {
      HOME_STORY = await getJSON('data/home_story.json');
    } catch (e) {
      HOME_STORY = null;
    }
  }
  const story = HOME_STORY;
  const candidates = (story && Array.isArray(story.candidates) && story.candidates.length)
    ? story.candidates
    : (story && Array.isArray(story.steps) && story.steps.length >= 3
      ? [{ index: 1, label: '#1', tag: '', chain: story.chain || {}, steps: story.steps }]
      : []);

  if (!story || !candidates.length) {
    main.innerHTML = `<section id="home-stage" class="home-stage" aria-label="Home">
      <div class="hs-outro">
        <div class="hs-outro-inner">
          <div>
            <h2>${esc(CAT.site?.title || 'Analog IC DB')}</h2>
            <p>${esc(CAT.site?.subtitle || 'Automatically generated, layout-verified analog building blocks')}</p>
          </div>
          <div class="hs-outro-actions">
            <a class="hs-cta" href="${tabHref('hierarchy')}">Explore Block Hierarchy ${HS_ARROW_SVG}</a>
            <a class="hs-cta hs-cta-sec" href="${tabHref('summary')}">Browse All ${CAT.components.length} Generators</a>
          </div>
        </div>
      </div>
    </section>`;
    return;
  }

  let activeCandIdx = hsInitialCandIdx(candidates);
  let activeCand = candidates[activeCandIdx];
  let activeSteps = activeCand.steps;
  let [swStep, sarStep, tiStep] = activeSteps;

  const swPool = story.pool || { cols: 10, rows: 8, items: [] };
  const tiPool = story.tiPool || { cols: 8, rows: 5, items: [] };
  const poolItems = swPool.items || [];
  const tiPoolItems = tiPool.items || [];
  const totalSw = swPool.totalSwitchDesigns || swPool.totalDesigns || poolItems.length;
  const totalTi = tiPool.totalTiDesigns || tiPool.totalDesigns || tiPoolItems.length;
  // Home always describes the complete catalog, even when returning from a filtered view.
  const dbStats = story.dbStats || {};
  const coverage = verificationStats(CAT.components.flatMap((c) => c.rows), 'full', false);

  const isMobInit = typeof window !== 'undefined' && window.innerWidth <= 900;
  const swCols = isMobInit ? 8 : (swPool.cols || 10);
  const swRows = isMobInit ? Math.ceil(poolItems.length / 8) : (swPool.rows || 8);
  const swCx = (swCols - 1) / 2;
  const swCy = (swRows - 1) / 2;
  const swMinD = Math.hypot((swCols % 2 === 0 ? 0.5 : 0), (swRows % 2 === 0 ? 0.5 : 0));
  const swMaxD = Math.max(1e-6, Math.hypot(swCx, swCy) - swMinD);

  const poolHtml = poolItems.map((it, idx) => {
    const col = idx % swCols;
    const row = Math.floor(idx / swCols);
    const dist = Math.hypot(col - swCx, row - swCy);
    const r = hsClamp01((dist - swMinD) / swMaxD);
    return `
    <div class="hs-tile${it.featured ? ' is-featured' : ''}" data-idx="${idx}" data-r="${r.toFixed(4)}" style="--r:${r.toFixed(4)}">
      <div class="hs-tile-in">
        <img alt="${esc(it.title)}" width="${it.w || 200}" height="${it.h || 200}" decoding="async">
      </div>
    </div>`;
  }).join('');

  const tiPoolHtml = tiPoolItems.map((it, idx) => `
    <div class="hs-tile hs-ti-tile${it.featured ? ' is-featured' : ''}" data-idx="${idx}">
      <div class="hs-tile-in">
        <img alt="${esc(it.title)}" width="${it.w || 200}" height="${it.h || 200}" decoding="async">
      </div>
    </div>`).join('');

  const layerHtml = activeSteps.map((st) => `
      <div class="hs-layer" data-layer="${esc(st.key)}">
        <img src="${esc(st.image?.src || '')}" alt="${esc(st.title)} GDS layout" width="${st.image?.w || 720}" height="${st.image?.h || 720}" loading="eager" decoding="sync">
      </div>`).join('');

  const cardsHtml = activeSteps.map((st, idx) => `
    <article class="hs-card" data-card="${esc(st.key)}" data-step-idx="${idx}" aria-hidden="${idx === 0 ? 'false' : 'true'}">
      ${hsRenderCardInner(st)}
    </article>`).join('');

  const candBarHtml = candidates.length > 1 ? `
    <div class="hs-cand-bar" id="hs-cand-bar" role="group" aria-label="Temporary layout candidate selector">
      <span class="hs-cand-lbl">Candidate:</span>
      <div class="hs-cand-btns">
        ${candidates.map((c, i) => {
          const tip = `${c.label}: ${c.chain?.switch || ''} -> ${c.chain?.sar || ''} -> ${c.chain?.ti || ''}${c.tag ? ` (${c.tag})` : ''}`;
          return `<button type="button" class="hs-cand-btn${i === activeCandIdx ? ' on' : ''}" data-cand="${i}" title="${esc(tip)}" aria-pressed="${i === activeCandIdx ? 'true' : 'false'}">${esc(c.label)}</button>`;
        }).join('')}
      </div>
    </div>` : '';

  const waypointsHtml = HS_WAYPOINTS.map((wp, i) => `
      <button type="button" class="hs-vs-wp${i === 0 ? ' on' : ''}" data-wp="${i}" data-p="${wp.p}" style="top:${(wp.p * 100).toFixed(1)}%" aria-label="Jump to ${esc(wp.label)}" title="${esc(wp.label)}">
        <span class="hs-vs-lbl">${esc(wp.label)}</span>
        <span class="hs-vs-dot"></span>
      </button>`).join('');

  const dbStatusCards = [
    { val: dbStats.exploredDesignPoints, lbl: 'Explored Design Points' },
    { val: coverage.total, lbl: 'Catalog Entries' },
    { val: coverage.clean, lbl: 'DRC + LVS Clean Layouts' },
    { val: coverage.full, lbl: 'Full Post-PEX Results' },
    { val: coverage.robust, lbl: 'PVT-Robust at Full Post-PEX' },
  ].filter((item) => item.val != null);

  const openingSubline = (tiSt) => {
    const ch = tiSt?.mChannels || 8;
    return `Scroll to trace one verified switch into a SAR ADC slice, a ${ch}-way TI-ADC, and the full TI-ADC family.`;
  };

  const hsAnim = !(typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches);

  main.innerHTML = `
    <section id="home-stage" class="home-stage" aria-label="Analog IC Database: LLM-assisted agile analog circuit design showcase">
      <div class="hs-track" id="hs-track">
        <div class="hs-sticky" id="hs-sticky">
          ${hsIntroPagesHtml(hsAnim)}

          <!-- Pages 3..8: hierarchical silicon showcase (fades in as one layer after the intro pages) -->
          <div class="hs-story" id="hs-story">
          <div class="hs-intro" id="hs-intro">
            <div class="hs-eyebrow">Hierarchical Analog IC Synthesis · ${totalSw.toLocaleString('en-US')} Generated Switches</div>
            <h1 class="hs-headline">From Silicon Building Blocks to Full-Chip ADCs</h1>
            <p class="hs-subline" id="hs-intro-sub">${esc(openingSubline(tiStep))}</p>
          </div>

          <div class="hs-stage" id="hs-stage">
            <div class="hs-pool-wrap" id="hs-pool-wrap" aria-hidden="false">
              <div class="hs-pool-grid" id="hs-pool-grid">${poolHtml}</div>
            </div>

            <div class="hs-split" id="hs-split">
              <div class="hs-visual-col">
                <div class="hs-frame" id="hs-frame">
                  <div class="hs-viewport" id="hs-viewport">
                    ${layerHtml}
                    <div class="hs-spotlight" id="hs-spotlight" aria-hidden="true">
                      <span class="hs-spotlight-tag" id="hs-spotlight-tag"></span>
                    </div>
                  </div>
                  <div class="hs-frame-badge" id="hs-frame-badge">
                    <span class="hs-badge-dim" id="hs-badge-dim">${esc(swStep.dimensions)}</span>
                    <span class="hs-badge-sep"></span>
                    <span class="hs-badge-tech" id="hs-badge-tech">${esc(swStep.tech)} · ${esc(swStep.vdd)}</span>
                  </div>
                </div>
                <div class="hs-crumbs" id="hs-crumbs" aria-label="Hierarchy level">
                  <span class="hs-crumb" data-crumb="switch">Switch</span>
                  ${HS_CHEVRON_RIGHT_SVG}
                  <span class="hs-crumb" data-crumb="sar">SAR Slice</span>
                  ${HS_CHEVRON_RIGHT_SVG}
                  <span class="hs-crumb" data-crumb="ti">TI-ADC</span>
                </div>
              </div>

              <div class="hs-info-col" id="hs-info-col">
                ${cardsHtml}
              </div>
            </div>
          </div>

          <!-- Single crisp Switch Subject Layer for clean Opening -> 1 size-only transition -->
          <div class="hs-subject" id="hs-switch-subject" aria-hidden="true">
            <img id="hs-switch-subject-img" src="${esc(swStep.image?.src || '')}" alt="" width="${swStep.image?.w || 720}" height="${swStep.image?.h || 720}" loading="eager" decoding="sync">
          </div>

          <!-- Page 4: 8x5 TI-ADC Pool (zero full-viewport dark scrim in Light Theme!) -->
          <div class="hs-ti-pool-wrap" id="hs-ti-pool-wrap" aria-hidden="true">
            <div class="hs-ti-pool-head" id="hs-ti-pool-head">
              <div class="hs-eyebrow">Full-Chip System Pool · ${totalTi.toLocaleString('en-US')} Generated TI-ADCs</div>
              <h2 class="hs-ti-headline">Complete Time-Interleaved ADC Design Family</h2>
              <p class="hs-ti-subline">Multi-channel 2-way to 16-way hierarchical, direct, and multi-phase interleaved ADCs — DRC/LVS clean and post-PEX verified.</p>
            </div>
            <div class="hs-ti-pool-stage" id="hs-ti-pool-stage">
              <div class="hs-ti-pool-grid" id="hs-ti-pool-grid">${tiPoolHtml}</div>
            </div>
            <div class="hs-ti-pool-actions" id="hs-ti-pool-actions">
              <a class="hs-cta" href="${tabHref('ti')}">Browse All ${totalTi} TI-ADCs ${HS_ARROW_SVG}</a>
              <a class="hs-cta hs-cta-sec" href="${tabHref('hierarchy')}">Explore Full Hierarchy</a>
              <a class="hs-cta hs-cta-sec" href="${tabHref('summary')}">All ${CAT.components.length} Generators</a>
            </div>
          </div>

          <!-- Page 5: Continue Exploring Analog IC DB + Live Database Status -->
          <div class="hs-explore-wrap" id="hs-explore-wrap" aria-hidden="true">
            <div class="hs-explore-card">
              <div class="hs-eyebrow">${Object.keys(CAT.technologies || {}).length} PDKs · ${CAT.components.length} generators${dbStats.topologies ? ` · ${Number(dbStats.topologies).toLocaleString('en-US')} topologies` : ''}</div>
              <h2 class="hs-explore-title">Explore Analog IC DB</h2>
              <p class="hs-explore-sub">These counts cover the entire catalog. Each generator defines its own PVT criteria.</p>
              <div class="hs-explore-actions">
                <a class="hs-cta hs-explore-cta" href="${tabHref('hierarchy')}">Explore Block Hierarchy ${HS_ARROW_SVG}</a>
                <a class="hs-cta hs-cta-sec" href="${tabHref('summary')}">Browse All ${CAT.components.length} Generators</a>
              </div>
              <div class="hs-db-status" aria-label="Database status">
                ${dbStatusCards.map((it) => `
                  <div class="hs-db-stat">
                    <b>${Number(it.val || 0).toLocaleString('en-US')}</b>
                    <span>${esc(it.lbl)}</span>
                  </div>`).join('')}
              </div>
            </div>
          </div>
          </div>

          <div class="hs-scroll-cue" id="hs-scroll-cue" aria-hidden="true">
            <span>Scroll to explore</span>
            ${HS_CHEVRON_DOWN_SVG}
          </div>

          ${candBarHtml}

          <!-- Right-Hand Vertical Waypoint Slider -->
          <aside class="hs-vslider" id="hs-vslider" aria-label="Story chapters">
            <div class="hs-vs-track" id="hs-vs-track" role="slider" tabindex="0" aria-orientation="vertical" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" aria-label="Home showcase scroll position">
              <div class="hs-vs-rail"></div>
              <div class="hs-vs-fill" id="hs-vs-fill"></div>
              <div class="hs-vs-thumb" id="hs-vs-thumb"></div>
              ${waypointsHtml}
            </div>
          </aside>
        </div>
      </div>
    </section>`;

  const stageRoot = $('#home-stage');
  const trackEl = $('#hs-track');
  const stickyEl = $('#hs-sticky');
  const introEl = $('#hs-intro');
  const introSubEl = $('#hs-intro-sub');
  const scrollCueEl = $('#hs-scroll-cue');
  const poolWrapEl = $('#hs-pool-wrap');
  const poolGridEl = $('#hs-pool-grid');
  const featTileEl = poolGridEl.querySelector('.hs-tile.is-featured');
  const featImgEl = featTileEl ? featTileEl.querySelector('img') : null;
  const subjectEl = $('#hs-switch-subject');
  const subjectImgEl = $('#hs-switch-subject-img');
  const tiPoolWrapEl = $('#hs-ti-pool-wrap');
  const tiPoolHeadEl = $('#hs-ti-pool-head');
  const tiPoolActionsEl = $('#hs-ti-pool-actions');
  const tiPoolGridEl = $('#hs-ti-pool-grid');
  const tiFeatTileEl = tiPoolGridEl.querySelector('.hs-ti-tile.is-featured');
  const tiFeatImgEl = tiFeatTileEl ? tiFeatTileEl.querySelector('img') : null;
  const exploreWrapEl = $('#hs-explore-wrap');
  const storyEl = $('#hs-story');
  const heroEl = $('#hs-hero');
  const humanEl = $('#hs-human');
  const machineEl = $('#hs-machine');
  const introPages = [heroEl, humanEl, machineEl];
  const frameEl = $('#hs-frame');
  const viewportEl = $('#hs-viewport');
  const spotEl = $('#hs-spotlight');
  const spotTagEl = $('#hs-spotlight-tag');
  const crumbsEl = $('#hs-crumbs');
  const badgeDimEl = $('#hs-badge-dim');
  const badgeTechEl = $('#hs-badge-tech');
  const candBarEl = $('#hs-cand-bar');
  const candBtns = candBarEl ? [...candBarEl.querySelectorAll('.hs-cand-btn')] : [];
  const vsTrackEl = $('#hs-vs-track');
  const vsFillEl = $('#hs-vs-fill');
  const vsThumbEl = $('#hs-vs-thumb');
  const vsWps = [...stageRoot.querySelectorAll('.hs-vs-wp')];
  const crumbs = Object.fromEntries([...stageRoot.querySelectorAll('.hs-crumb')].map((el) => [el.dataset.crumb, el]));
  const layers = Object.fromEntries([...viewportEl.querySelectorAll('.hs-layer')].map((el) => [el.dataset.layer, el]));
  const cards = Object.fromEntries([...stageRoot.querySelectorAll('.hs-card')].map((el) => [el.dataset.card, el]));

  let disposed = false;
  const reducedMotion = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

  // Hydrate both single-request binary JPEG pools immediately; the 10x8 switch pool's inward -> outward
  // radial fade-in is deferred until the visitor scrolls into Page 3 (Switch Pool), see hsRevealPool().
  let poolHydrated = false;
  let poolRevealed = false;
  hydrateHomePool(swPool, poolGridEl, swStep.image?.src)
    .then(() => {
      if (disposed) return;
      requestAnimationFrame(() => {
        if (disposed) return;
        poolHydrated = true;
        if (!reducedMotion && document.body.contains(stageRoot)) {
          measureGeometry();
          applyFrame(getProgress());
        }
      });
    })
    .catch(() => {
      if (!disposed) {
        poolHydrated = true;
        if (!reducedMotion && document.body.contains(stageRoot)) applyFrame(getProgress());
      }
    });
  hydrateHomePool(tiPool, tiPoolGridEl, tiStep.image?.src)
    .then(() => {
      if (disposed) return;
      tiPoolGridEl.classList.add('is-ready');
      if (!reducedMotion && document.body.contains(stageRoot)) {
        measureGeometry();
        applyFrame(getProgress());
      }
    })
    .catch(() => {
      if (!disposed) tiPoolGridEl.classList.add('is-ready');
    });

  let metrics = null;
  let rafId = 0;

  function applyCandidateInPlace(newIdx) {
    if (newIdx < 0 || newIdx >= candidates.length) return;
    activeCandIdx = newIdx;
    activeCand = candidates[activeCandIdx];
    activeSteps = activeCand.steps;
    [swStep, sarStep, tiStep] = activeSteps;

    // Persist choice without resetting scroll or triggering hashchange
    try { sessionStorage.setItem('aicdb_home_cand', String(activeCandIdx + 1)); } catch (e) { /* ignore */ }
    try {
      const url = new URL(location.href);
      if (activeCandIdx === 0) url.searchParams.delete('cand');
      else url.searchParams.set('cand', String(activeCandIdx + 1));
      history.replaceState(null, '', url.pathname + url.search + url.hash);
    } catch (e) { /* ignore */ }

    candBtns.forEach((btn, i) => {
      const on = i === activeCandIdx;
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    });

    if (introSubEl) introSubEl.textContent = openingSubline(tiStep);

    // Update main switch subject & pool featured thumbnails
    if (subjectImgEl && swStep.image?.src) {
      subjectImgEl.src = swStep.image.src;
      subjectImgEl.width = swStep.image.w || 720;
      subjectImgEl.height = swStep.image.h || 720;
    }
    if (featImgEl && swStep.image?.src) {
      featImgEl.src = swStep.image.src;
      featImgEl.alt = swStep.subtitle || swStep.title || '';
    }
    if (tiFeatImgEl && tiStep.image?.src) {
      tiFeatImgEl.src = tiStep.image.src;
      tiFeatImgEl.alt = tiStep.subtitle || tiStep.title || '';
    }

    // Update 3 hero silicon layers & 3 editorial cards in place
    for (const st of activeSteps) {
      const layerImg = layers[st.key]?.querySelector('img');
      if (layerImg && st.image?.src) {
        layerImg.src = st.image.src;
        layerImg.alt = `${st.title} GDS layout`;
        layerImg.width = st.image.w || 720;
        layerImg.height = st.image.h || 720;
        if (layerImg.decode) layerImg.decode().catch(() => {});
      }
      const cardEl = cards[st.key];
      if (cardEl) cardEl.innerHTML = hsRenderCardInner(st);
    }

    if (!reducedMotion) {
      measureGeometry();
      applyFrame(getProgress());
    }
  }

  candBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = parseInt(btn.dataset.cand || '0', 10);
      if (idx !== activeCandIdx) applyCandidateInPlace(idx);
    });
  });

  if (reducedMotion) {
    stageRoot.classList.add('is-reduced');
    poolGridEl.classList.add('is-ready');
    subjectEl.classList.add('is-ready');
    tiPoolGridEl.classList.add('is-ready');
    introPages.forEach((el) => { if (el) el.setAttribute('aria-hidden', 'false'); });
    tiPoolWrapEl.setAttribute('aria-hidden', 'false');
    exploreWrapEl.setAttribute('aria-hidden', 'false');
    Object.values(cards).forEach((el) => { el.setAttribute('aria-hidden', 'false'); });
    homeStoryCleanup = () => { disposed = true; };
    return;
  }

  function measureGeometry() {
    const hdr = $('header.top');
    const hdrStyle = hdr ? getComputedStyle(hdr) : null;
    const hdrH = (hdr && hdrStyle && hdrStyle.position === 'sticky') ? Math.round(hdr.getBoundingClientRect().height) : 0;
    stageRoot.style.setProperty('--hdr-h', `${hdrH}px`);

    const stickyRect = stickyEl.getBoundingClientRect();
    const vpRect = viewportEl.getBoundingClientRect();
    const vw = vpRect.width || 480;
    const vh = vpRect.height || 480;
    const boxes = {};
    for (const st of activeSteps) {
      const box = hsContainBox(vw, vh, st.image?.w || 720, st.image?.h || 720, 10);
      boxes[st.key] = box;
      const el = layers[st.key];
      el.style.left = `${box.x.toFixed(2)}px`;
      el.style.top = `${box.y.toFixed(2)}px`;
      el.style.width = `${box.w.toFixed(2)}px`;
      el.style.height = `${box.h.toFixed(2)}px`;
    }

    // Measure Switch pool featured slot resting rect relative to stickyEl (pool grid stays static!)
    const featTileRect = featTileEl ? featTileEl.getBoundingClientRect() : poolGridEl.getBoundingClientRect();
    const featInner = hsContainBox(
      Math.max(12, featTileRect.width - 8),
      Math.max(12, featTileRect.height - 8),
      swStep.image?.w || 720,
      swStep.image?.h || 720,
      0
    );
    const startCx = (featTileRect.left - stickyRect.left) + featTileRect.width / 2;
    const startCy = (featTileRect.top - stickyRect.top) + featTileRect.height / 2;
    const swBox = boxes.switch;
    const endLeft = (vpRect.left - stickyRect.left) + swBox.x;
    const endTop = (vpRect.top - stickyRect.top) + swBox.y;
    const endCx = endLeft + swBox.w / 2;
    const endCy = endTop + swBox.h / 2;
    const startScale = swBox.w > 8 ? Math.min(featInner.w / swBox.w, featInner.h / swBox.h) : 0.18;

    // Position the single crisp Switch subject element at its exact Step 1 destination rect
    subjectEl.style.left = `${endLeft.toFixed(2)}px`;
    subjectEl.style.top = `${endTop.toFixed(2)}px`;
    subjectEl.style.width = `${swBox.w.toFixed(2)}px`;
    subjectEl.style.height = `${swBox.h.toFixed(2)}px`;

    // Measure TI-ADC pool resting rect & featured tile rect
    const prevTiTf = tiPoolGridEl.style.transform;
    tiPoolGridEl.style.transform = 'none';
    const tiGridRect = tiPoolGridEl.getBoundingClientRect();
    const tiFeatRect = tiFeatTileEl ? tiFeatTileEl.getBoundingClientRect() : tiGridRect;
    const tiFeatCx = tiFeatRect.left + tiFeatRect.width / 2;
    const tiFeatCy = tiFeatRect.top + tiFeatRect.height / 2;
    const tiInner = hsContainBox(
      Math.max(12, tiFeatRect.width - 10),
      Math.max(12, tiFeatRect.height - 10),
      tiStep.image?.w || 720,
      tiStep.image?.h || 720,
      0
    );
    tiPoolGridEl.style.transform = prevTiTf;

    const tiBox = boxes.ti;
    const targetTiCx = vpRect.left + tiBox.x + tiBox.w / 2;
    const targetTiCy = vpRect.top + tiBox.y + tiBox.h / 2;
    const tiGridCx = tiGridRect.left + tiGridRect.width / 2;
    const tiGridCy = tiGridRect.top + tiGridRect.height / 2;
    const tiStartScale = tiInner.w > 8 ? Math.min(tiBox.w / tiInner.w, tiBox.h / tiInner.h) : 4.2;

    // Precompute exact pixel-locked child -> parent zoom kinematics (supporting 90-deg rotated subcells)
    function buildZoomPair(childKey, parentKey, childBox) {
      const c = boxes[childKey];
      const p = boxes[parentKey];
      const ccx = c.x + c.w / 2, ccy = c.y + c.h / 2;
      const pcx = p.x + p.w / 2, pcy = p.y + p.h / 2;
      const cb = childBox || { x: 0.35, y: 0.35, w: 0.3, h: 0.3, rotDeg: 0 };
      const rotDeg = Number(cb.rotDeg || 0);
      const bx0 = p.x + cb.x * p.w;
      const by0 = p.y + cb.y * p.h;
      const bw0 = cb.w * p.w;
      const bh0 = cb.h * p.h;
      const tcx = bx0 + bw0 / 2;
      const tcy = by0 + bh0 / 2;
      const swapAxes = Math.abs(Math.abs(rotDeg) - 90) < 1;
      const effW = swapAxes ? c.h : c.w;
      const effH = swapAxes ? c.w : c.h;
      const sEnd = Math.min(bw0 / Math.max(1, effW), bh0 / Math.max(1, effH));
      return { ccx, ccy, pcx, pcy, tcx, tcy, sEnd, rotDeg, bx0, by0, bw0, bh0, label: cb.label || '' };
    }

    metrics = {
      hdrH,
      boxes,
      subject: {
        dx0: startCx - endCx,
        dy0: startCy - endCy,
        s0: startScale,
      },
      tiPool: {
        featOffX: tiFeatCx - tiGridCx,
        featOffY: tiFeatCy - tiGridCy,
        targetOffX: targetTiCx - tiGridCx,
        targetOffY: targetTiCy - tiGridCy,
        startScale: Math.max(1.2, tiStartScale),
      },
      swToSar: buildZoomPair('switch', 'sar', sarStep.childBox),
      sarToTi: buildZoomPair('sar', 'ti', tiStep.childBox),
    };
  }

  function applyPairTransform(childEl, parentEl, pair, u) {
    const sC = Math.pow(pair.sEnd, u);
    const f = (sC - 1) / (pair.sEnd - 1);
    const dxC = (pair.tcx - pair.ccx) * f;
    const dyC = (pair.tcy - pair.ccy) * f;
    const sP = sC / pair.sEnd;
    const dxP = (pair.ccx + dxC) - pair.pcx - (pair.tcx - pair.pcx) * sP;
    const dyP = (pair.ccy + dyC) - pair.pcy - (pair.tcy - pair.pcy) * sP;
    const rotU = pair.rotDeg ? hsSmooth(0.0, 0.38, u) : 0;
    const rot = pair.rotDeg ? ` rotate(${(pair.rotDeg * rotU).toFixed(2)}deg)` : '';
    childEl.style.transform = `translate3d(${dxC.toFixed(2)}px, ${dyC.toFixed(2)}px, 0) scale(${sC.toFixed(4)})${rot}`;
    parentEl.style.transform = `translate3d(${dxP.toFixed(2)}px, ${dyP.toFixed(2)}px, 0) scale(${sP.toFixed(4)})`;
    return {
      sx: pair.pcx + dxP + (pair.bx0 - pair.pcx) * sP,
      sy: pair.pcy + dyP + (pair.by0 - pair.pcy) * sP,
      sw: pair.bw0 * sP,
      sh: pair.bh0 * sP,
    };
  }

  function setSpotlight(el, tagEl, rect, op, label) {
    if (!el || op <= 0.002 || !rect) {
      if (el) {
        el.style.opacity = '0';
        el.style.visibility = 'hidden';
      }
      return;
    }
    el.style.visibility = 'visible';
    el.style.opacity = op.toFixed(3);
    el.style.left = `${rect.sx.toFixed(2)}px`;
    el.style.top = `${rect.sy.toFixed(2)}px`;
    el.style.width = `${rect.sw.toFixed(2)}px`;
    el.style.height = `${rect.sh.toFixed(2)}px`;
    el.classList.toggle('tag-below', rect.sy < 28);
    if (tagEl && label !== undefined && tagEl.textContent !== label) {
      tagEl.textContent = label;
    }
  }

  function getProgress() {
    const rect = trackEl.getBoundingClientRect();
    const stickyH = stickyEl.offsetHeight || window.innerHeight;
    const scrollable = Math.max(1, trackEl.offsetHeight - stickyH);
    const scrolled = (metrics?.hdrH || 0) - rect.top;
    return hsClamp01(scrolled / scrollable);
  }

  function scrollYForProgress(targetP) {
    const stickyH = stickyEl.offsetHeight || window.innerHeight;
    const scrollable = Math.max(1, trackEl.offsetHeight - stickyH);
    const trackTop = trackEl.getBoundingClientRect().top + window.scrollY;
    return Math.max(0, trackTop - (metrics?.hdrH || 0) + hsClamp01(targetP) * scrollable);
  }

  // Intro pages (0..2): opacity / drift envelopes in outer progress P; hidden pages pause their CSS + SMIL animations
  function setIntroPage(el, op, dy, scale = 1) {
    if (!el) return;
    const on = op > 0.001;
    el.style.opacity = op.toFixed(3);
    el.style.visibility = on ? 'visible' : 'hidden';
    el.style.transform = on && (Math.abs(dy) > 0.05 || scale !== 1) ? `translate3d(0, ${dy.toFixed(1)}px, 0) scale(${scale.toFixed(4)})` : '';
    const active = op > 0.5;
    el.style.pointerEvents = active ? 'auto' : 'none';
    el.setAttribute('aria-hidden', active ? 'false' : 'true');
    if (el.classList.contains('is-off') === on) {
      el.classList.toggle('is-off', !on);
      el.querySelectorAll('svg').forEach((s) => {
        try { if (on) s.unpauseAnimations(); else s.pauseAnimations(); } catch (e) { /* ignore */ }
      });
    }
  }

  function applyIntro(P) {
    //   Page 0 (AICDB):        0.000 -> 0.035, fades out 0.035 -> 0.068
    //   Page 1 (Human Flow):   in 0.058 -> 0.095, hold -> 0.155 (stationary @ 0.125), out -> 0.186
    //   Page 2 (Machine Flow): in 0.176 -> 0.212, hold -> 0.274 (stationary @ 0.2425), out -> 0.302
    //   Pages 3..8 layer:      fades in 0.292 -> 0.322; story q = 0 (Switch Pool) at HS_P0 = 0.33
    const heroOut = hsSmooth(0.035, 0.068, P);
    setIntroPage(heroEl, 1 - heroOut, -26 * heroOut, 1 - 0.035 * heroOut);
    const hIn = hsSmooth(0.058, 0.095, P);
    const hOut = hsSmooth(0.155, 0.186, P);
    setIntroPage(humanEl, hIn * (1 - hOut), 22 * (1 - hIn) - 22 * hOut);
    const mIn = hsSmooth(0.176, 0.212, P);
    const mOut = hsSmooth(0.274, 0.302, P);
    setIntroPage(machineEl, mIn * (1 - mOut), 22 * (1 - mIn) - 22 * mOut);
    const storyIn = hsSmooth(0.292, 0.322, P);
    storyEl.style.opacity = storyIn.toFixed(3);
    storyEl.style.visibility = storyIn <= 0.001 ? 'hidden' : 'visible';
    // Trigger the 10x8 switch pool's inward -> outward radial fade-in on entering Page 3 (re-armed above Page 2)
    if (poolHydrated && !poolRevealed && P >= 0.282) {
      poolRevealed = true;
      poolGridEl.classList.add('is-ready');
      subjectEl.classList.add('is-ready');
    } else if (poolRevealed && P < 0.2) {
      poolRevealed = false;
      poolGridEl.classList.remove('is-ready');
      subjectEl.classList.remove('is-ready');
    }
  }

  function applyFrame(pOuter) {
    if (!metrics) measureGeometry();
    const P = pOuter;
    applyIntro(P);
    const p = hsStoryQ(P);

    // Story timeline below is in story progress q (= p here); outer progress = HS_P0 + q * (1 - HS_P0).
    // Timeline (6 stationary showcase pages = Home Pages 3..8):
    //   Page 0 (Switch Pool): 0.000 -> 0.020
    //   Trans 0 -> 1:         0.020 -> 0.165 (uniform old bg fade-out, uniform new bg fade-in, pure subject scale)
    //   Page 1 (Switch):      0.165 -> 0.280 (stationary @ 0.22)
    //   Trans 1 -> 2:         0.280 -> 0.365 (Switch -> SAR zoom-out + clipped orange spotlight)
    //   Page 2 (SAR Slice):   0.365 -> 0.480 (stationary @ 0.42)
    //   Trans 2 -> 3:         0.480 -> 0.565 (SAR -> TI-ADC zoom-out + clipped orange spotlight)
    //   Page 3 (TI-ADC):      0.565 -> 0.680 (stationary @ 0.62)
    //   Trans 3 -> 4:         0.680 -> 0.770 (TI-ADC -> 8x5 TI-ADC Pool, zero page darkening)
    //   Page 4 (TI-ADC Pool): 0.770 -> 0.870 (stationary @ 0.82)
    //   Trans 4 -> 5:         0.870 -> 0.935 (TI-ADC Pool fade-out -> Page 5 Explore fade-in)
    //   Page 5 (Explore):     0.935 -> 1.000 (stationary @ 0.98)

    // 1. Opening -> 1: Old background uniform fade-out (pool + headline + scroll cue)
    const oldBgOp = 1 - hsSmooth(0.020, 0.130, p);
    introEl.style.opacity = oldBgOp.toFixed(3);
    introEl.style.visibility = oldBgOp <= 0.001 ? 'hidden' : 'visible';
    const cueOp = 1 - hsSmooth(0.006, 0.032, P);
    scrollCueEl.style.opacity = cueOp.toFixed(3);
    scrollCueEl.style.visibility = cueOp <= 0.001 ? 'hidden' : 'visible';

    if (oldBgOp <= 0.001) {
      poolWrapEl.style.opacity = '0';
      poolWrapEl.style.visibility = 'hidden';
    } else {
      poolWrapEl.style.visibility = 'visible';
      poolWrapEl.style.opacity = oldBgOp.toFixed(3);
    }

    // 2. Main Switch Subject: ONE crisp layer that ONLY changes size & position during 0 -> 1
    const subjU = hsSmooth(0.020, 0.165, p);
    const useSubject = p < 0.168;
    if (useSubject) {
      const sm = metrics.subject;
      const sc = sm.s0 + (1 - sm.s0) * subjU;
      const tx = sm.dx0 * (1 - subjU);
      const ty = sm.dy0 * (1 - subjU);
      subjectEl.style.visibility = 'visible';
      subjectEl.style.transform = `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale(${sc.toFixed(4)})`;
    } else {
      subjectEl.style.visibility = 'hidden';
    }

    // 3. New background (Step 1 canvas frame + crumbs): clean uniform fade-in (0->1) & fade-out (3->4)
    const newBgIn = hsSmooth(0.055, 0.165, p);
    const frameOut = 1 - hsSmooth(0.680, 0.708, p);
    const frameOp = newBgIn * frameOut;
    frameEl.style.opacity = frameOp.toFixed(3);
    frameEl.style.visibility = frameOp <= 0.001 ? 'hidden' : 'visible';
    crumbsEl.style.opacity = frameOp.toFixed(3);
    crumbsEl.style.visibility = frameOp <= 0.001 ? 'hidden' : 'visible';

    // 4. Three Silicon Layout Layers inside .hs-viewport (strictly clipped spotlight on 1->2 & 2->3)
    const t12 = hsSmooth(0.280, 0.365, p);
    const t23 = hsSmooth(0.480, 0.565, p);
    const t34 = hsSmooth(0.680, 0.770, p);

    if (p < 0.280) {
      layers.switch.style.opacity = useSubject ? '0' : '1';
      layers.switch.style.transform = 'translate3d(0,0,0) scale(1)';
      layers.sar.style.opacity = '0';
      layers.ti.style.opacity = '0';
      setSpotlight(spotEl, spotTagEl, null, 0);
    } else if (p < 0.365) {
      const sRect = applyPairTransform(layers.switch, layers.sar, metrics.swToSar, t12);
      layers.switch.style.opacity = (1 - hsSmooth(0.25, 0.85, t12)).toFixed(3);
      layers.sar.style.opacity = hsSmooth(0.02, 0.52, t12).toFixed(3);
      layers.ti.style.opacity = '0';
      setSpotlight(spotEl, spotTagEl, sRect, hsSpotlightEnvelope(t12), metrics.swToSar.label);
    } else if (p < 0.480) {
      layers.switch.style.opacity = '0';
      layers.sar.style.opacity = '1';
      layers.sar.style.transform = 'translate3d(0,0,0) scale(1)';
      layers.ti.style.opacity = '0';
      setSpotlight(spotEl, spotTagEl, null, 0);
    } else if (p < 0.565) {
      layers.switch.style.opacity = '0';
      const sRect = applyPairTransform(layers.sar, layers.ti, metrics.sarToTi, t23);
      layers.sar.style.opacity = (1 - hsSmooth(0.25, 0.85, t23)).toFixed(3);
      layers.ti.style.opacity = hsSmooth(0.02, 0.52, t23).toFixed(3);
      setSpotlight(spotEl, spotTagEl, sRect, hsSpotlightEnvelope(t23), metrics.sarToTi.label);
    } else {
      layers.switch.style.opacity = '0';
      layers.sar.style.opacity = '0';
      layers.ti.style.opacity = p < 0.715 ? '1' : '0';
      layers.ti.style.transform = 'translate3d(0,0,0) scale(1)';
      setSpotlight(spotEl, spotTagEl, null, 0);
    }

    // 5. Right-side editorial + specs + schematic/plot cards (Pages 1..3)
    const swCardOp = newBgIn * (1 - hsSmooth(0.255, 0.285, p));
    const sarCardOp = hsEnvelope(p, 0.355, 0.395, 0.455, 0.485);
    const tiCardOp = hsEnvelope(p, 0.555, 0.595, 0.655, 0.685);
    const cardOps = [['switch', swCardOp], ['sar', sarCardOp], ['ti', tiCardOp]];
    for (const [key, op] of cardOps) {
      const el = cards[key];
      el.style.opacity = op.toFixed(3);
      el.style.visibility = op <= 0.001 ? 'hidden' : 'visible';
      const active = op > 0.25;
      el.style.pointerEvents = active ? 'auto' : 'none';
      el.setAttribute('aria-hidden', active ? 'false' : 'true');
    }

    // 6. Trans 3 -> 4 & Page 4: TI-ADC Pool (ZERO dark scrim on outer Light Theme background!)
    const tiPoolIn = hsSmooth(0.678, 0.708, p);
    const tiPoolOut = 1 - hsSmooth(0.870, 0.920, p);
    const tiPoolOp = tiPoolIn * tiPoolOut;
    if (tiPoolOp <= 0.001) {
      tiPoolWrapEl.style.opacity = '0';
      tiPoolWrapEl.style.visibility = 'hidden';
      tiPoolWrapEl.style.pointerEvents = 'none';
      tiPoolWrapEl.setAttribute('aria-hidden', 'true');
    } else {
      tiPoolWrapEl.style.visibility = 'visible';
      tiPoolWrapEl.style.opacity = tiPoolOp.toFixed(3);
      tiPoolWrapEl.setAttribute('aria-hidden', 'false');
      const tm = metrics.tiPool;
      const u = t34;
      const s = Math.pow(tm.startScale, 1 - u);
      const f = (s - 1) / Math.max(1e-6, tm.startScale - 1);
      const desiredCxOff = tm.featOffX + (tm.targetOffX - tm.featOffX) * f;
      const desiredCyOff = tm.featOffY + (tm.targetOffY - tm.featOffY) * f;
      const dx = desiredCxOff - tm.featOffX * s;
      const dy = desiredCyOff - tm.featOffY * s;
      tiPoolGridEl.style.transform = `translate3d(${dx.toFixed(2)}px, ${dy.toFixed(2)}px, 0) scale(${s.toFixed(4)})`;

      // Per-tile highlight/dim strictly inside each dark tile — NEVER darkens page canvas!
      const tiSpot = p < 0.775 ? hsSpotlightEnvelope(u) : 0;
      tiPoolGridEl.style.setProperty('--ti-spot', tiSpot.toFixed(3));

      const act4Ui = hsSmooth(0.745, 0.790, p) * tiPoolOut;
      tiPoolHeadEl.style.opacity = act4Ui.toFixed(3);
      tiPoolActionsEl.style.opacity = act4Ui.toFixed(3);
      const act4Click = act4Ui > 0.35;
      tiPoolActionsEl.style.pointerEvents = act4Click ? 'auto' : 'none';
      tiPoolWrapEl.style.pointerEvents = act4Click ? 'auto' : 'none';
    }

    // 7. Trans 4 -> 5 & Page 5: Continue Exploring Analog IC DB + Live DB Status
    const expOp = hsSmooth(0.895, 0.945, p);
    if (expOp <= 0.001) {
      exploreWrapEl.style.opacity = '0';
      exploreWrapEl.style.visibility = 'hidden';
      exploreWrapEl.style.pointerEvents = 'none';
      exploreWrapEl.setAttribute('aria-hidden', 'true');
    } else {
      exploreWrapEl.style.visibility = 'visible';
      exploreWrapEl.style.opacity = expOp.toFixed(3);
      exploreWrapEl.style.pointerEvents = expOp > 0.35 ? 'auto' : 'none';
      exploreWrapEl.setAttribute('aria-hidden', expOp > 0.35 ? 'false' : 'true');
    }

    // Temporary Candidate Selector: visible only on the hierarchical layout pages (Switch Pool .. TI-ADC Pool)
    if (candBarEl) {
      const candOp = hsSmooth(0.296, 0.322, P) * (1 - hsSmooth(0.875, 0.925, p));
      candBarEl.style.opacity = candOp.toFixed(3);
      candBarEl.style.pointerEvents = candOp > 0.3 ? 'auto' : 'none';
      candBarEl.style.visibility = candOp <= 0.001 ? 'hidden' : 'visible';
    }

    // 8. Active metadata badge, breadcrumb, and Right-Hand Vertical Waypoint Slider
    const activeTier = p < 0.11 ? 'pool'
      : p < 0.32 ? 'switch'
      : p < 0.52 ? 'sar'
      : p < 0.72 ? 'ti'
      : p < 0.90 ? 'tipool'
      : 'explore';
    const metaStep = activeTier === 'ti' || activeTier === 'tipool' ? tiStep : activeTier === 'sar' ? sarStep : swStep;
    if (badgeDimEl.textContent !== metaStep.dimensions) badgeDimEl.textContent = metaStep.dimensions || '';
    const techTxt = `${metaStep.tech}${metaStep.vdd ? ` · ${metaStep.vdd}` : ''}`;
    if (badgeTechEl.textContent !== techTxt) badgeTechEl.textContent = techTxt;

    crumbs.switch.classList.toggle('on', activeTier === 'switch');
    crumbs.switch.classList.toggle('done', activeTier === 'sar' || activeTier === 'ti' || activeTier === 'tipool' || activeTier === 'explore');
    crumbs.sar.classList.toggle('on', activeTier === 'sar');
    crumbs.sar.classList.toggle('done', activeTier === 'ti' || activeTier === 'tipool' || activeTier === 'explore');
    crumbs.ti.classList.toggle('on', activeTier === 'ti');
    crumbs.ti.classList.toggle('done', activeTier === 'tipool' || activeTier === 'explore');

    // Sync Right-Hand Vertical Waypoint Slider continuously with outer scroll progress P
    const pct = (P * 100).toFixed(2);
    vsFillEl.style.height = `${pct}%`;
    vsThumbEl.style.top = `${pct}%`;
    vsTrackEl.setAttribute('aria-valuenow', String(Math.round(P * 100)));
    const activeKey = P < 0.07 ? 'aicdb' : P < 0.186 ? 'human' : P < 0.302 ? 'machine' : activeTier;
    const activeWpIdx = HS_WAYPOINTS.findIndex((w) => w.key === activeKey);
    vsWps.forEach((btn, i) => {
      const wpP = HS_WAYPOINTS[i].p;
      btn.classList.toggle('on', i === activeWpIdx);
      btn.classList.toggle('passed', P >= wpP - 0.015 && i !== activeWpIdx);
    });
  }

  function scheduleSync() {
    if (rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      applyFrame(getProgress());
    });
  }

  function onResize() {
    measureGeometry();
    applyFrame(getProgress());
  }

  // Right-Hand Vertical Slider: waypoint clicks + continuous pointer scrubbing + keyboard
  let vsDragging = false;
  let vsMoved = false;
  let vsDownY = 0;
  function scrubFromClientY(clientY) {
    const rect = vsTrackEl.getBoundingClientRect();
    const frac = hsClamp01((clientY - rect.top) / Math.max(1, rect.height));
    window.scrollTo({ top: scrollYForProgress(frac), behavior: 'auto' });
  }
  vsTrackEl.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const onWp = Boolean(e.target.closest && e.target.closest('.hs-vs-wp'));
    vsDragging = true;
    vsMoved = false;
    vsDownY = e.clientY;
    vsTrackEl.classList.add('is-dragging');
    try { vsTrackEl.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    if (!onWp) {
      vsMoved = true;
      scrubFromClientY(e.clientY);
    }
  });
  vsTrackEl.addEventListener('pointermove', (e) => {
    if (!vsDragging) return;
    if (!vsMoved && Math.abs(e.clientY - vsDownY) > 4) vsMoved = true;
    if (vsMoved) scrubFromClientY(e.clientY);
  });
  function endVsDrag(e) {
    if (!vsDragging) return;
    vsDragging = false;
    vsTrackEl.classList.remove('is-dragging');
    try { vsTrackEl.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
  }
  vsTrackEl.addEventListener('pointerup', endVsDrag);
  vsTrackEl.addEventListener('pointercancel', endVsDrag);

  vsWps.forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (vsMoved) { vsMoved = false; return; }
      const targetP = parseFloat(btn.dataset.p || '0');
      window.scrollTo({ top: scrollYForProgress(targetP), behavior: 'smooth' });
    });
  });

  vsTrackEl.addEventListener('keydown', (e) => {
    const curP = getProgress();
    let idx = 0, bestD = Infinity;
    HS_WAYPOINTS.forEach((w, i) => {
      const d = Math.abs(w.p - curP);
      if (d < bestD) { bestD = d; idx = i; }
    });
    if (e.key === 'ArrowDown' || e.key === 'PageDown') {
      e.preventDefault();
      const next = HS_WAYPOINTS[Math.min(HS_WAYPOINTS.length - 1, idx + 1)];
      window.scrollTo({ top: scrollYForProgress(next.p), behavior: 'smooth' });
    } else if (e.key === 'ArrowUp' || e.key === 'PageUp') {
      e.preventDefault();
      const prev = HS_WAYPOINTS[Math.max(0, idx - 1)];
      window.scrollTo({ top: scrollYForProgress(prev.p), behavior: 'smooth' });
    } else if (e.key === 'Home') {
      e.preventDefault();
      window.scrollTo({ top: scrollYForProgress(0), behavior: 'smooth' });
    } else if (e.key === 'End') {
      e.preventDefault();
      window.scrollTo({ top: scrollYForProgress(HS_WAYPOINTS[HS_WAYPOINTS.length - 1].p), behavior: 'smooth' });
    }
  });

  window.addEventListener('scroll', scheduleSync, { passive: true });
  window.addEventListener('resize', onResize, { passive: true });
  homeStoryCleanup = () => {
    disposed = true;
    if (rafId) cancelAnimationFrame(rafId);
    window.removeEventListener('scroll', scheduleSync);
    window.removeEventListener('resize', onResize);
  };

  measureGeometry();
  applyFrame(getProgress());
  viewportEl.querySelectorAll('img').forEach((im) => { if (im.decode) im.decode().catch(() => {}); });
  requestAnimationFrame(() => {
    if (document.body.contains(stageRoot)) {
      measureGeometry();
      applyFrame(getProgress());
    }
  });
}

async function renderHierarchy(main) {
  if (S.q) return renderSearch(main);
  const visible = CAT.components.map(shownRows).filter((rows) => rows.length);
  const techList = Object.keys(CAT.technologies || {}).map(techShort);
  const techTxt = techList.length ? ` across ${techList.length} process technologies (${techList.join(', ')})` : '';
  main.innerHTML = `
    <section class="intro intro-ov">
      <div>
        <div class="ov-head">
          <h1>${esc(CAT.site?.title || 'Analog IC DB')}</h1>
          <div class="eyebrow">${visible.length} of ${CAT.components.length} generators shown</div>
        </div>
        <p>Explore how analog and mixed-signal blocks fit together${esc(techTxt)}.
        Select a block to see its designs and verification results, or browse the <a href="${tabHref('summary')}">Summary</a>.</p>
      </div>
      ${overviewStatsHtml(visible.flat())}
    </section>
    ${hierarchyHtml()}`;
}

function splitTopLevel(text, sepRe) {
  const out = [];
  let depth = 0, cur = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    if (depth === 0) {
      const m = text.slice(i).match(sepRe);
      if (m) {
        if (cur.trim()) out.push(cur.trim());
        cur = '';
        i += m[0].length - 1;
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function summaryBullets(c) {
  let raw = cleanText(c.summary || '').replace(/\s+/g, ' ').trim();
  if (!raw) return [];
  // Normalize repetitive retired-site phrasing cleanly
  raw = raw.replace(/Primary metric on the retired site:\s*/gi, 'Primary metric: ');
  // Split into sentences outside parentheses (avoid decimals, abbrevs like incl., vs., e.g.)
  const sents = [];
  let depth = 0, cur = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    cur += ch;
    if (depth === 0 && ch === '.' && (i + 1 === raw.length || raw[i + 1] === ' ')) {
      const prev = cur.trim();
      const nextCh = raw[i + 2] || '';
      const isAbbrev = /(?:incl|vs|approx|e\.g|i\.e|fig|no|st|dr|rev|min|max)\.$/i.test(prev);
      const isDecimal = /\d\.$/.test(prev) && /^\d/.test(raw.slice(i + 1));
      if (!isAbbrev && !isDecimal && (i + 1 === raw.length || /[A-Z0-9`]/.test(nextCh))) {
        sents.push(prev.replace(/\.$/, '').trim());
        cur = '';
      }
    }
  }
  if (cur.trim()) sents.push(cur.trim().replace(/\.$/, ''));

  const bullets = [];
  const pushClean = (s) => {
    const t = s.replace(/^[,;:\s]+|[,;:\s.]+$/g, '').trim();
    if (!t || t.length < 6) return;
    const cap = t[0].toUpperCase() + t.slice(1);
    if (!bullets.some((b) => b.toLowerCase() === cap.toLowerCase())) bullets.push(cap);
  };

  for (const s of sents) {
    // Split on top-level semicolons first
    const semiParts = splitTopLevel(s, /^;\s+/);
    for (const part of semiParts) {
      if (part.length > 155) {
        // Split long sentences at clear top-level clause boundaries (verification, composition, comparison)
        const clauseParts = splitTopLevel(part, /^,\s+(?=(?:verified|closed\s+through|built\s+(?:on|from|with)|combining|composing|integrating|instantiating|comparing|with\s+closed-loop|with\s+4-gate|with\s+background|laid\s+out|re-simulated|each\s+with|and\s+unwashed)\b)/i);
        if (clauseParts.length > 1) {
          clauseParts.forEach(pushClean);
          continue;
        }
      }
      pushClean(part);
    }
  }

  // If still a single sentence, split cleanly at a natural mid-clause boundary if available
  if (bullets.length === 1 && bullets[0].length > 90) {
    const one = bullets[0];
    const parts = splitTopLevel(one, /^,\s+(?=(?:verified|closed|built|combining|composing|integrating|comparing|with\s+4-gate|with\s+closed-loop|spanning)\b)/i);
    if (parts.length > 1) {
      bullets.length = 0;
      parts.forEach(pushClean);
    } else {
      const m = splitTopLevel(one, /^\s+(?=(?:across|verified|built|combining|comparing|with\s+strictly)\b)/i);
      if (m.length === 2 && m[0].length >= 30 && m[1].length >= 24) {
        bullets.length = 0;
        m.forEach(pushClean);
      }
    }
  }
  return bullets;
}

async function renderSummary(main) {
  const tierOf = catalogComponentTiers();
  const techOrder = Object.keys(CAT.technologies || {});
  const qWords = S.q ? S.q.toLowerCase().split(/\s+/).filter(Boolean) : [];
  const visible = CAT.components.map((c) => {
    const rows = shownRows(c);
    const activeTechs = [...new Set(rows.map((r) => r[0]).filter(Boolean))]
      .sort((a, b) => (techOrder.indexOf(a) + 1 || 99) - (techOrder.indexOf(b) + 1 || 99));
    const searchBlob = [c.id, c.name, c.title, c.summary || '', c.group || '', c.repo || '', ...activeTechs.map(techLabel)].join(' ').toLowerCase();
    const matchesQ = !qWords.length || qWords.every((w) => searchBlob.includes(w));
    return { c, tier: tierOf.get(c.id) || 1, rows, activeTechs, matchesQ };
  }).filter((it) => it.matchesQ && it.rows.length);

  if (qWords.length && !visible.length) {
    return renderSearch(main);
  }

  const TIER_NAME = { 3: 'IP', 2: 'Module', 1: 'Building blocks' };
  const TIER_SUB = {
    3: 'Subsystem & macro IP cores',
    2: 'Modules built from lower-tier blocks',
    1: 'Reusable analog & mixed-signal leaf cells',
  };

  const byTier = new Map();
  for (const it of visible) {
    if (!byTier.has(it.tier)) byTier.set(it.tier, []);
    byTier.get(it.tier).push(it);
  }
  const tierNums = [...byTier.keys()].sort((a, b) => b - a);

  const fmtDateShort = (s) => {
    if (!s) return '';
    const m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})/);
    return m ? `${m[2]}/${m[3]}/${m[1]}` : '';
  };

  const renderCard = (it, idx) => {
    const { c, rows, activeTechs } = it;
    const { total, clean, assessed, robust, perStage } = verificationStats(rows, S.stage, S.fb === '1');
    const bars = STAGES.map((s, i) => `<div class="sb ${s === S.stage ? 'cur' : ''}" title="Designs with results at this stage"><span>${STAGE_LABEL[s]}</span>
      <div class="track"><div class="fill" style="width:${100 * perStage[i] / total}%"></div></div><span class="num">${perStage[i]}</span></div>`).join('');
    const techPills = activeTechs.map((t) => `<span class="badge">${esc(techShort(t))}</span>`).join('');
    const groupPill = c.group ? `<span class="badge tag">${esc(c.group)}</span>` : '';
    const sha = c.commit && c.commit !== 'missing' ? String(c.commit).slice(0, 7) : '';
    const dt = fmtDateShort(c.commit_date || c.generated);
    const metaRight = [sha, dt].filter(Boolean).join(' · ');
    const bullets = summaryBullets(c);
    const thumb = c.example_thumb;
    const thumbHtml = thumb?.path
      ? `<div class="ovthumb">
          <img loading="lazy" decoding="async" src="${esc(thumb.path)}" alt="${esc(`${c.name} example layout: ${thumb.title || thumb.design_id}`)}"${thumb.w && thumb.h ? ` width="${thumb.w}" height="${thumb.h}"` : ''}>
          <span class="ovthumb-cap">Example layout${thumb.title ? ` · ${esc(thumb.title)}` : ''}</span>
        </div>`
      : '';
    const descHtml = bullets.length
      ? `<ul class="ovbullets">${bullets.map((b) => `<li>${Blocks.inline(b)}</li>`).join('')}</ul>`
      : `<p class="ovdesc">${esc(c.summary || '')}</p>`;
    return `<a class="ovcard" style="--i:${Math.min(idx || 0, 10)}" href="${tabHref(c.id)}">
      <div class="ovbody">
        ${thumbHtml}
        <div class="ovinfo">
          <div class="ovhead">
            <h3>${esc(c.name)}<small>${esc(c.title)}</small></h3>
            <div class="ovmeta">${techPills}${groupPill}${metaRight ? `<span class="ovcommit">${esc(metaRight)}</span>` : ''}</div>
          </div>
          ${descHtml}
        </div>
      </div>
      <div class="ovfoot">
        <div class="ovnums"><div><b>${total.toLocaleString('en-US')}</b>shown</div>
          <div><b>${clean.toLocaleString('en-US')}</b>DRC + LVS clean</div>
          <div>${assessed ? `<b>${robust.toLocaleString('en-US')}</b>PVT-robust` : '<b>—</b>No PVT verdict'}</div>${c.families?.length ? `<div><b>${c.families.length}</b>families</div>` : ''}</div>
        <div class="stagebars">${bars}</div>
      </div>
    </a>`;
  };

  const sections = tierNums.map((tn) => {
    const list = byTier.get(tn);
    const ordered = [...list.filter((it) => !it.c.group), ...list.filter((it) => it.c.group)];
    const tierDesigns = ordered.reduce((a, it) => a + it.rows.length, 0);
    const gridCls = ordered.length === 1 ? 'ovgrid ovgrid-1' : ordered.length === 3 ? 'ovgrid ovgrid-3' : 'ovgrid';
    return `<section class="sum-tier">
      <div class="sum-tier-head">
        <span class="sum-tier-tag">TIER ${tn}</span>
        <h2>${esc(TIER_NAME[tn] || `Tier ${tn}`)}</h2>
        <span class="subtle">${esc(TIER_SUB[tn] || '')} · ${ordered.length} generator${ordered.length === 1 ? '' : 's'} · ${tierDesigns.toLocaleString('en-US')} shown</span>
      </div>
      <div class="${gridCls}">${ordered.map(renderCard).join('')}</div>
    </section>`;
  }).join('');

  const searchBar = qWords.length
    ? `<div class="sum-search-bar"><span>Showing <b>${visible.length}</b> generator${visible.length === 1 ? '' : 's'} matching “${esc(S.q)}”.</span><button type="button" class="plain" id="sum-deep-search">Search individual designs for “${esc(S.q)}”</button></div>`
    : '';

  main.innerHTML = `
    <section class="intro intro-ov">
      <div>
        <div class="ov-head">
          <h1>Summary</h1>
          <div class="eyebrow">${visible.length} of ${CAT.components.length} generators shown</div>
        </div>
        <p>Select a generator to explore its designs or view the <a href="${tabHref('hierarchy')}">block hierarchy</a>.
        The bars count designs with results at each stage. A design can appear in more than one bar.</p>
      </div>
      ${overviewStatsHtml(visible.flatMap((it) => it.rows))}
    </section>
    ${searchBar}
    ${sections || '<div class="panel"><div class="empty-state">No generators match the current filter options.</div></div>'}`;

  const deepBtn = $('#sum-deep-search');
  if (deepBtn) deepBtn.onclick = () => renderSearch(main);
}

async function renderSearch(main) {
  main.innerHTML = `<div class="empty-state">Searching all components…</div>`;
  const comps = await Promise.all(CAT.components.map((c) => loadComp(c.id)));
  renderGlobals();
  const hits = [];
  for (const c of comps) for (const d of c.designs) if (passGlobal(c, d)) hits.push([c, d]);
  const rows = hits.slice(0, 300).map(([c, d]) => {
    const r = resolve(d);
    const m = c._metric[(c._fam[d.family]?.card_metrics || c.card_metrics)[0]];
    return `<tr data-href="${esc(tabHref(c.id, d.id))}"><td class="l">${esc(c.name)}</td><td class="l">${esc(d.title)}</td>
      <td>${fmtV(d.vdd)}</td><td>${m ? `${esc(m.label)}: ${r ? fmtM(d, m, r) : '—'}` : ''}</td>
      <td class="l">${r ? STAGE_LABEL[r.st] : '—'}</td></tr>`;
  }).join('');
  main.innerHTML = `<div class="panel"><div class="section-head"><h2>Search results for “${esc(S.q)}”</h2>
    <span class="subtle">${hits.length} designs across ${new Set(hits.map((h) => h[0].id)).size} components${hits.length > 300 ? ' — showing 300' : ''}</span></div>
    ${hits.length ? `<div class="table-scroll"><table class="list"><thead><tr><th class="l">Component</th><th class="l">Design</th><th>V<sub>DD</sub></th><th>Headline</th><th class="l">Stage</th></tr></thead><tbody>${rows}</tbody></table></div>` : '<div class="empty-state">No matches.</div>'}</div>`;
  main.querySelector('tbody')?.addEventListener('click', (e) => { const tr = e.target.closest('tr[data-href]'); if (tr) location.hash = tr.dataset.href; });
}

/* ------------------------------------------------------------------ component tab */
function viewCfg(c) {
  const f = c._fam[S.fam] || {};
  const card = f.card_metrics || c.card_metrics;
  const mx = f.matrix || c.matrix || { rows: Object.keys(c.axes).slice(0, 1), cols: [], metrics: card.slice(0, 2) };
  let metrics = mx.metrics?.length ? mx.metrics : card.slice(0, 2);
  const presets = mx.presets || [];
  if (S.mm.startsWith('p:') && presets[+S.mm.slice(2)]) metrics = presets[+S.mm.slice(2)].metrics;
  else if (S.mm.startsWith('m:') && c._metric[S.mm.slice(2)]) metrics = [S.mm.slice(2), ...metrics.filter((k) => k !== S.mm.slice(2))].slice(0, Math.max(2, metrics.length));
  return { card, presets, mx: { rows: mx.rows || [], cols: mx.cols || [], metrics, status: mx.status || null } };
}
function axisLabel(c, ak, v) { return c._axisLabel[ak]?.[v]?.label ?? v ?? '—'; }
function axisIdx(c, ak, v) { return c._axisLabel[ak]?.[v]?.i ?? 1e9; }

function genSourceLink(c) {
  const url = c?.generator_url;
  if (!url) return '';
  const tip = [c.repo, c.generator_source].filter(Boolean).join(' · ') || url;
  return `<a class="gen-src-btn" href="${esc(url)}" target="_blank" rel="noopener" title="${esc(`${tip} (private source repository)`)}">link to generator source</a>`;
}

const RESERVED_PAGE_IDS = new Set(['', 'designs', 'catalog', 'gallery', 'chip-gallery', 'explore', 'explorer', 'dse', 'design-space', 'design_space']);
const RESERVED_PAGE_TITLE_RE = /^(?:designs?|catalog|chip\s*gallery|gallery|design[\s-]*space(?:\s*explorer)?(?:\s*\([^)]*\))?|design[\s-]*space\s*&\s*trade-?offs?)$/i;
function isReservedCompPage(p) {
  if (!p) return true;
  const id = String(p.id || '').toLowerCase();
  if (RESERVED_PAGE_IDS.has(id)) return true;
  return RESERVED_PAGE_TITLE_RE.test(cleanText(p.title || '').trim());
}
function findExistingExplorePage(c) {
  return (c.pages || []).find((p) => ['explore', 'dse', 'explorer', 'design-space', 'design_space'].includes(String(p.id || '').toLowerCase())) || null;
}

function buildCatalogExplorerBlock(c, designs) {
  const dims = [];
  const columns = { design: [], title: [] };
  const activeMetrics = [];
  const metricValues = new Map();
  for (const m of c.metrics || []) {
    const vals = designs.map((d) => {
      const x = mval(d, m.key);
      return x && typeof x.v === 'number' && Number.isFinite(x.v) ? x.v : null;
    });
    const nums = vals.filter((v) => v !== null);
    if (nums.length >= 2 || (designs.length <= 2 && nums.length >= 1)) {
      const pos = nums.filter((v) => v > 0);
      let lo = Infinity, hi = -Infinity;
      for (const v of pos) { if (v < lo) lo = v; if (v > hi) hi = v; }
      const useLog = Boolean(m.si && pos.length === nums.length && lo > 0 && hi / lo > 4) || (pos.length === nums.length && lo > 0 && hi / lo > 25);
      dims.push({
        key: m.key,
        label: m.label || m.key,
        unit: m.unit || '',
        si: !!m.si,
        digits: m.digits || 3,
        better: m.better || 'high',
        log: useLog,
        type: 'num',
      });
      columns[m.key] = vals;
      activeMetrics.push(m);
      metricValues.set(m.key, nums);
    }
  }
  for (const d of designs) {
    columns.design.push(d.id);
    columns.title.push(d.title || d.id);
  }
  const catDims = [];
  if (c.families?.length > 1) {
    const labels = Object.fromEntries(c.families.map((f) => [f.id, f.label || f.id]));
    const order = c.families.map((f) => f.id);
    columns.family = designs.map((d) => d.family || '');
    const uniq = new Set(columns.family.filter(Boolean));
    if (uniq.size > 1) {
      const dim = { key: 'family', label: 'Family', labels, order, type: 'cat' };
      dims.push(dim);
      catDims.push(dim);
    }
  }
  for (const [ak, ax] of Object.entries(c.axes || {})) {
    const vals = designs.map((d) => d.axes?.[ak] ?? null);
    const uniq = new Set(vals.filter((v) => v !== null && v !== ''));
    if (uniq.size > 1) {
      const labels = Object.fromEntries((ax.values || []).map((v) => [v.id, v.label || v.id]));
      const order = (ax.values || []).map((v) => v.id);
      columns[ak] = vals;
      const dim = { key: ak, label: ax.label || ak, labels, order, type: 'cat' };
      dims.push(dim);
      catDims.push(dim);
    }
  }
  const pdkVals = designs.map((d) => d.technology || c.technology || '');
  const pdkUniq = new Set(pdkVals.filter(Boolean));
  if (pdkUniq.size > 1) {
    const labels = Object.fromEntries([...pdkUniq].map((t) => [t, techShort(t)]));
    columns.pdk = pdkVals;
    const dim = { key: 'pdk', label: 'Process', labels, order: Object.keys(CAT.technologies || {}), type: 'cat' };
    dims.push(dim);
    catDims.push(dim);
  }
  const vddVals = designs.map((d) => (d.vdd != null ? `${num(Number(d.vdd), 3)} V` : null));
  if (new Set(vddVals.filter(Boolean)).size > 1) {
    columns.vdd_cat = vddVals;
    const dim = { key: 'vdd_cat', label: 'VDD', type: 'cat' };
    dims.push(dim);
    catDims.push(dim);
  }

  const dimByKey = Object.fromEntries(dims.map((d) => [d.key, d]));
  const preferredOrder = [...new Set([...(c.card_metrics || []), ...(c.table_metrics || []), ...activeMetrics.map((m) => m.key)])]
    .filter((k) => dimByKey[k] && dimByKey[k].type === 'num');

  // Choose clean domain-optimal X (prefer cost/power/area/low-is-better) and Y (prefer headline perf)
  const costKey = preferredOrder.find((k) => /pdc|power|idd|area|energy|iq|i_dd|ron|r_on/i.test(k))
    || preferredOrder.find((k) => dimByKey[k].better === 'low')
    || preferredOrder[0];
  const perfKey = preferredOrder.find((k) => k !== costKey && dimByKey[k].better === 'high')
    || preferredOrder.find((k) => k !== costKey)
    || costKey;

  // Synthesize up to 4 clean LNA-style presets
  const presets = [];
  const addPreset = (xk, yk) => {
    if (!xk || !yk || xk === yk || !dimByKey[xk] || !dimByKey[yk]) return;
    if (presets.some((p) => p.x === xk && p.y === yk)) return;
    presets.push({
      label: `${dimByKey[yk].label} vs ${dimByKey[xk].label}`,
      x: xk,
      y: yk,
      logx: !!dimByKey[xk].log,
      logy: !!dimByKey[yk].log,
    });
  };
  addPreset(costKey, perfKey);
  for (const k of preferredOrder) {
    if (presets.length >= 4) break;
    if (k !== costKey && k !== perfKey) addPreset(costKey, k);
  }
  if (presets.length < 4 && preferredOrder.length >= 3) {
    addPreset(preferredOrder[1], preferredOrder[2]);
    if (presets.length < 4 && preferredOrder.length >= 4) addPreset(preferredOrder[2], preferredOrder[3]);
  }

  const colorDim = catDims.find((d) => /arch|topo|family|mode|type/i.test(d.key)) || catDims[0] || null;
  const symbolDim = catDims.find((d) => d.key === 'pdk' && d.key !== colorDim?.key)
    || catDims.find((d) => d.key !== colorDim?.key && new Set(columns[d.key].filter(Boolean)).size <= 6)
    || null;
  const filters = catDims.filter((d) => new Set(columns[d.key].filter(Boolean)).size <= 16).slice(0, 4).map((d) => d.key);
  const colorCount = colorDim ? new Set(columns[colorDim.key].filter(Boolean)).size : 0;

  return {
    type: 'explorer',
    title: `${c.title} Design Space`,
    intro: `Interactive design-space exploration across ${designs.length.toLocaleString('en-US')} ${c.name} designs (${techLabel(compTechs(c, designs))}).`,
    data: { columns },
    dims,
    x: costKey,
    y: perfKey,
    color: colorDim ? colorDim.key : '',
    symbol: symbolDim ? symbolDim.key : '',
    pareto_default: colorDim && colorCount > 1 && colorCount <= 12 ? 'color' : 'all',
    filters,
    presets: presets.length >= 2 ? presets : [],
    preset_default: presets.length >= 2 ? 0 : undefined,
    design_key: 'design',
    label_key: 'title',
    hover: preferredOrder.slice(0, 5),
    stage_note: ` · ${STAGE_LABEL[S.stage]}`,
    height: 520,
    vdd_filter: false,
  };
}

function findExplorerInBlocks(blocks) {
  for (const b of blocks || []) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'explorer') return b;
    if (b.blocks) {
      const hit = findExplorerInBlocks(b.blocks);
      if (hit) return hit;
    }
    if (b.tabs) {
      for (const t of b.tabs) {
        const hit = findExplorerInBlocks(t.blocks);
        if (hit) return hit;
      }
    }
  }
  return null;
}

async function renderDesignSpaceExplorer(body, c, designs) {
  body.innerHTML = `<div class="panel ex-panel"><div class="empty-state">Loading Design Space Explorer…</div></div>`;
  const ctx = ctxFor(c);
  let block = null;
  const exPage = findExistingExplorePage(c);
  if (exPage) {
    try {
      const doc = exPage.src ? await ctx.json(exPage.src) : exPage;
      const found = findExplorerInBlocks(doc.blocks || []);
      if (found) {
        block = Object.assign({}, found, {
          title: found.title || `${c.title} Design Space`,
          intro: found.intro || doc.intro || '',
          pareto_default: found.pareto_default ?? 'color',
          height: 520,
          table: undefined,
        });
      }
    } catch (e) { /* fall back to catalog-driven explorer */ }
  }
  if (!block) {
    if (!designs.length) {
      body.innerHTML = `<div class="panel ex-panel"><div class="empty-state">No designs match the current global filters.</div></div>`;
      return;
    }
    block = buildCatalogExplorerBlock(c, designs);
    if (!block.x || !block.y) {
      body.innerHTML = `<div class="panel ex-panel"><div class="empty-state">Not enough numeric metrics available for ${esc(c.name)} at the current filter selection.</div></div>`;
      return;
    }
  }
  body.innerHTML = `<div class="panel ex-panel"></div>`;
  const host = body.querySelector('.ex-panel');
  await Blocks.render(host, [block], ctx);
}

async function renderComponent(main) {
  const meta = CAT.components.find((x) => x.id === S.tab);
  if (!meta) { main.innerHTML = `<div class="empty-state">Unknown component “${esc(S.tab)}”. <a href="#/hierarchy">Back to Hierarchy</a></div>`; return; }
  main.innerHTML = `<div class="empty-state">Loading ${esc(meta.name)}…</div>`;
  const c = await loadComp(S.tab);
  if (S.q) renderGlobals();
  if (S.design) return renderDetail(main, c);
  const pageIdRaw = String(S.page || '').toLowerCase();
  const isGallery = pageIdRaw === 'gallery' || pageIdRaw === 'chip-gallery';
  const isExplore = ['explore', 'explorer', 'dse', 'design-space', 'design_space'].includes(pageIdRaw);
  const extraPages = (c.pages || []).filter((p) => !isReservedCompPage(p));
  const page = (isGallery || isExplore) ? null : extraPages.find((p) => p.id === S.page);
  if (!isGallery && !isExplore && c.families?.length && !c._fam[S.fam]) S.fam = c.families[0].id;

  const allGlobal = c.designs.filter((d) => passGlobal(c, d));
  const famDesigns = (isGallery || isExplore) ? c.designs : c.designs.filter((d) => !c.families?.length || d.family === S.fam);
  const base = (isGallery || isExplore) ? allGlobal : famDesigns.filter((d) => passGlobal(c, d));
  // axis filters (only axes with >1 value present in this family)
  const axesUsed = (isGallery || isExplore) ? [] : Object.keys(c.axes).filter((ak) => new Set(famDesigns.map((d) => d.axes[ak]).filter((v) => v !== undefined)).size > 1);
  const list = (isGallery || isExplore) ? allGlobal : base.filter((d) => axesUsed.every((ak) => !S.f[ak] || d.axes[ak] === S.f[ak]));
  const withStage = list.filter((d) => resolve(d));
  const full = withStage.filter((d) => d.results?.full).length;
  const verdicts = withStage.map((d) => vinfo(d).robust).filter((v) => v != null);

  const fam = (isGallery || isExplore) ? null : c._fam[S.fam];
  const famTabs = c.families?.length ? `<div class="subtabs">${c.families.map((f) => {
    const n = c.designs.filter((d) => d.family === f.id && passGlobal(c, d)).length;
    return `<button class="chip ${f.id === S.fam ? 'on' : ''}" data-fam="${esc(f.id)}">${esc(f.label)}<span class="n">${n}</span></button>`;
  }).join('')}</div>` : '';
  const filters = axesUsed.map((ak) => {
    const vals = c.axes[ak].values.filter((v) => famDesigns.some((d) => d.axes[ak] === v.id));
    const cnt = (v) => base.filter((d) => d.axes[ak] === v && axesUsed.every((o) => o === ak || !S.f[o] || d.axes[o] === S.f[o])).length;
    return `<div class="frow"><span class="lbl">${esc(c.axes[ak].label)}</span><div class="chips">
      <button class="chip ${S.f[ak] ? '' : 'on'}" data-ax="${esc(ak)}" data-v="">All</button>
      ${vals.map((v) => `<button class="chip ${S.f[ak] === v.id ? 'on' : ''}" data-ax="${esc(ak)}" data-v="${esc(v.id)}">${esc(v.label)}<span class="n">${cnt(v.id)}</span></button>`).join('')}
    </div></div>`;
  }).join('');
  const short = meta.commit ? meta.commit.slice(0, 7) : '';
  const extraStats = (c.stats || []).map((s) => {
    const val = String(s.value ?? '');
    const wide = val.length > 14 ? ' stat-wide' : '';
    return `<div class="stat${wide}"><b>${esc(val)}</b><span>${esc(s.label)}</span></div>`;
  }).join('');
  const { card } = viewCfg(c);
  const sortOpts = [['', 'Generator order'], ...card.flatMap((k) => { const m = c._metric[k]; if (!m) return []; const best = m.better === 'low' ? 'asc' : 'desc'; return [[`${k}:${best}`, `Best ${m.label}`], [`${k}:${best === 'asc' ? 'desc' : 'asc'}`, `Worst ${m.label}`]]; })];
  const activePageId = isGallery ? 'gallery' : isExplore ? 'explore' : (page ? page.id : '');
  const navTabs = [
    { id: '', title: 'Catalog' },
    { id: 'gallery', title: 'Chip Gallery' },
    { id: 'explore', title: 'Design Space Explorer' },
    ...extraPages,
  ];

  main.innerHTML = `
    <section class="intro">
      <div>
        <div class="eyebrow">${c.group ? `${esc(c.group)} · ` : ''}${esc(techLabel(compTechs(c, list.length ? list : famDesigns)))}${short ? ` · ${esc(c.repo || '')}@${esc(short)}` : ''}${c.generated ? ` · exported ${esc(String(c.generated).slice(0, 10))}` : ''}</div>
        <h1>${esc(c.title)}</h1>
        <p>${esc(fam?.summary || c.summary || '')}</p>
        <div class="links">
          ${c.repo ? `<a href="https://github.com/${esc(c.repo)}" target="_blank" rel="noopener" title="Private repository; request access from the maintainers">Source repo</a>` : ''}
          <a href="data/components/${esc(c.id)}.json" download>component.json</a>
          ${genSourceLink(c)}
        </div>
        <div class="links hier-links">${(() => {
          const name = (id) => CAT.components.find((x) => x.id === id)?.name || id;
          const chip = (e, verb) => `<a class="badge acc" href="${tabHref(e.id)}" title="${esc(`${verb} ${name(e.id)}${e.users ? `: ${e.users} designs, ${e.targets} reused ${name(e.id)} designs` : ''}${e.roles.length ? ` (${e.roles.join(', ')})` : ''}`)}">${esc(name(e.id))}${e.users ? ` <span class="n">${e.users}</span>` : ''}</a>`;
          const b = (c.builds_on_resolved || []).map((e) => chip(e, 'built from'));
          const u = (c.used_in || []).map((e) => chip(e, 'used in'));
          return `${b.length ? `<span class="subtle">Built from</span> ${b.join(' ')}` : ''}${b.length && u.length ? ' <span class="subtle">·</span> ' : ''}${u.length ? `<span class="subtle">Used in</span> ${u.join(' ')}` : ''}`;
        })()}
        </div>
      </div>
      <div class="stats">
        <div class="stat"><b>${withStage.length.toLocaleString('en-US')}</b><span>designs with results</span></div>
        <div class="stat"><b>${withStage.filter(physOk).length.toLocaleString('en-US')}</b><span>DRC + LVS clean</span></div>
        <div class="stat"><b>${full.toLocaleString('en-US')}</b><span>full post-PEX results</span></div>
        <div class="stat">${verdicts.length ? `<b>${verdicts.filter(Boolean).length.toLocaleString('en-US')}</b><span>PVT-robust</span>` : '<b>—</b><span>No PVT verdict</span>'}</div>
        ${extraStats}
      </div>
    </section>
    <nav class="pagenav">${navTabs.map((p) => `<a href="${tabHref(c.id, '', p.id)}" class="${activePageId === p.id ? 'on' : ''}">${esc(p.title)}</a>`).join('')}</nav>
    <div id="pagebody">
    ${famTabs}
    <div class="panel">
      ${filters ? `<div class="filters">${filters}</div>` : ''}
      <div class="toolbar">
        <div class="seg" id="viewseg">${[['matrix', 'Matrix'], ['cards', 'Cards'], ['table', 'Table']].map(([v, l]) => `<button data-v="${v}" class="${S.view === v ? 'on' : ''}">${l}</button>`).join('')}</div>
        <span class="subtle">${withStage.length} of ${list.length} have ${S.stage === 'pre' ? `${STAGE_LABEL[S.stage]} or higher` : S.stage === 'partial' ? (S.fb === '1' ? 'any stage' : 'Partial or Full post-PEX') : (S.fb === '1' ? `${STAGE_LABEL[S.stage]} or earlier` : STAGE_LABEL[S.stage])} results</span>
        ${S.view !== 'matrix' ? `<label class="subtle">Sort <select id="sortsel">${sortOpts.map(([v, l]) => `<option value="${esc(v)}" ${v === S.sort ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>` : `<label class="subtle">Cell metric <select id="mmsel"><option value="">Default</option>${viewCfg(c).presets.map((p, i) => `<option value="p:${i}" ${S.mm === `p:${i}` ? 'selected' : ''}>${esc(p.label)}</option>`).join('')}${c.metrics.filter((m) => famDesigns.some((d) => STAGES.some((st) => d.results?.[st]?.metrics?.[m.key] != null))).map((m) => `<option value="m:${esc(m.key)}" ${S.mm === `m:${m.key}` ? 'selected' : ''}>${esc(m.label)}</option>`).join('')}</select></label>`}
      </div>
      <div id="view"></div>
    </div></div>`;

  if (isGallery) {
    renderChipGallery($('#pagebody'), c, allGlobal);
    return;
  }

  if (isExplore) {
    await renderDesignSpaceExplorer($('#pagebody'), c, allGlobal);
    return;
  }

  if (page) {
    const body = $('#pagebody');
    body.innerHTML = '<div class="empty-state">Loading…</div>';
    const doc = page.src ? await ctxFor(c).json(page.src) : page;
    body.innerHTML = doc.intro ? `<div class="panel md">${Blocks.md(doc.intro)}</div>` : '';
    await Blocks.render(body, doc.blocks || [], ctxFor(c));
    return;
  }

  main.querySelectorAll('[data-fam]').forEach((b) => b.onclick = () => go({ fam: b.dataset.fam, f: {}, sort: '', mm: '' }));
  main.querySelectorAll('[data-ax]').forEach((b) => b.onclick = () => go({ f: { ...S.f, [b.dataset.ax]: b.dataset.v } }));
  $('#viewseg').onclick = (e) => { const b = e.target.closest('button'); if (b) { limit = PAGE; go({ view: b.dataset.v }); } };
  const ss = $('#sortsel'); if (ss) ss.onchange = () => go({ sort: ss.value });
  const ms = $('#mmsel'); if (ms) ms.onchange = () => go({ mm: ms.value });

  const view = $('#view');
  if (!list.length) { view.innerHTML = `<div class="empty-state">No designs match the current options.</div>`; return; }
  if (S.view === 'cards') renderCards(view, c, sorted(c, list));
  else if (S.view === 'table') renderTable(view, c, sorted(c, list));
  else renderMatrix(view, c, list);
}

function sorted(c, list) {
  if (!S.sort) return list;
  const [k, dir] = S.sort.split(':');
  const val = (d) => mval(d, k)?.v;
  return [...list].sort((a, b) => {
    const x = val(a), y = val(b);
    if (x == null && y == null) return a._i - b._i;
    if (x == null) return 1; if (y == null) return -1;
    return dir === 'asc' ? x - y : y - x;
  });
}

function cellClass(d, r, status, c) {
  if (d.na) return 'nodata';
  if (d.physical?.drc === false || d.physical?.lvs === false) return 'bad';
  if (!r) return 'nodata';
  if (status && c._metric[status.metric]) {          // colour by metric thresholds
    const v = mval(d, status.metric, r)?.v;
    if (v == null) return 'nodata';
    const hi = (c._metric[status.metric].better || 'high') === 'high';
    const ok = (t) => (t == null ? true : hi ? v >= t : v <= t);
    return ok(status.good) ? '' : ok(status.warn) ? 'warn' : 'bad';
  }
  if (r.r.status === 'fail') return 'bad';
  const vi = vinfo(d, r);
  if (vi.robust === false) return 'warn';
  if (vi.robust === undefined && !vi.pvt) return 'noeval';
  return '';
}

function renderMatrix(view, c, list) {
  const { mx } = viewCfg(c);
  const keyOf = (d, axes) => axes.map((a) => d.axes[a] ?? '').join('\u0001');
  const sortKeys = (keys, axes) => keys.sort((p, q) => {
    const a = p.split('\u0001'), b = q.split('\u0001');
    for (let i = 0; i < axes.length; i++) { const r = axisIdx(c, axes[i], a[i]) - axisIdx(c, axes[i], b[i]); if (r) return r; }
    return 0;
  });
  const rows = sortKeys([...new Set(list.map((d) => keyOf(d, mx.rows)))], mx.rows);
  const multiTech = compTechs(c).length > 1;
  const techOrder = Object.keys(CAT.technologies || {});
  const dTech = (d) => (multiTech ? d.technology || c.technology || '' : '');
  const gMap = new Map();
  for (const d of list) {
    const gk = `${d.vdd ?? ''}\u0001${dTech(d)}`;
    if (!gMap.has(gk)) gMap.set(gk, { k: gk, v: d.vdd, t: dTech(d), ds: [] });
    gMap.get(gk).ds.push(d);
  }
  const groups = [...gMap.values()]
    .sort((a, b) => ((a.v ?? 1e9) - (b.v ?? 1e9)) || ((techOrder.indexOf(b.t) + 1 || 0) - (techOrder.indexOf(a.t) + 1 || 0)))
    .map((g) => ({ ...g, cols: sortKeys([...new Set(g.ds.map((d) => keyOf(d, mx.cols)))], mx.cols) }));
  const cellMap = new Map();
  for (const d of list) {
    const k = `${keyOf(d, mx.rows)}|${d.vdd ?? ''}\u0001${dTech(d)}|${keyOf(d, mx.cols)}`;
    if (!cellMap.has(k)) cellMap.set(k, []);
    cellMap.get(k).push(d);
  }
  const [m1, ...mRest] = mx.metrics.map((k) => c._metric[k]).filter(Boolean);
  const m2 = mRest[0];
  const colLabel = (key) => (mx.cols.length ? key.split('\u0001').map((v, i) => esc(axisLabel(c, mx.cols[i], v))).join('<br>') : 'design');
  const rowLabel = (key) => {
    const parts = key.split('\u0001').map((v, i) => axisLabel(c, mx.rows[i], v));
    return `${esc(parts[0])}${parts.length > 1 ? `<small>${parts.slice(1).map(esc).join(' · ')}</small>` : ''}`;
  };
  const grpLabel = (g) => {
    if (c.vdd_labels?.[String(g.v)]) return Blocks.inline(c.vdd_labels[String(g.v)]);
    return `V<sub>DD</sub> = ${g.v ?? '—'}${g.v != null ? ' V' : ''}${g.t ? ` · <span class="subtle">${esc(techShort(g.t))}</span>` : ''}`;
  };
  const head1 = `<tr><th></th>${groups.map((g) => `<th class="grp" colspan="${g.cols.length}">${grpLabel(g)}</th>`).join('')}</tr>`;
  const head2 = `<tr><th class="rowh">${mx.rows.map((a) => esc(c.axes[a]?.label || a)).join(' · ')}</th>${groups.map((g) => g.cols.map((k) => `<th>${colLabel(k)}</th>`).join('')).join('')}</tr>`;
  const body = rows.map((rk) => `<tr><th class="rowh">${rowLabel(rk)}</th>${groups.map((g) => g.cols.map((ck) => {
    const ds = cellMap.get(`${rk}|${g.k}|${ck}`);
    if (!ds) return '<td class="cell empty"></td>';
    const d = ds.find((x) => resolve(x)) || ds.find((x) => !x.na) || ds[0];
    const r = resolve(d);
    const vi = vinfo(d, r);
    const tip = `${d.title}${d.na ? ` — not applicable: ${d.na}` : r ? ` — ${STAGE_LABEL[r.st]}` : ` — no ${STAGE_LABEL[S.stage]} result`}${ds.length > 1 ? `\n+${ds.length - 1} more: ${ds.slice(1, 6).map((x) => x.id).join(', ')}` : ''}`;
    return `<td class="cell ${cellClass(d, r, mx.status, c)}" data-id="${esc(d.id)}" title="${esc(tip)}">
      ${r && r.st !== S.stage ? `<span class="fb">${STAGE_SHORT[r.st]}</span>` : ''}
      <div class="v1">${d.na ? 'n/a' : r ? (m1 ? fmtM(d, m1, r) : '') : 'no data'}</div>
      ${mRest.slice(0, 4).map((mm) => `<div class="v2">${r ? `${esc(mm.label)} ${fmtM(d, mm, r)}` : '&nbsp;'}</div>`).join('')}
      <div class="v2">${r && vi.pvt ? `PVT ${vi.pvt.pass}/${vi.pvt.total}${stTag(vi.pvtSt)}` : ''}${physOk(d) ? `${r && vi.pvt ? ' · ' : ''}DRC/LVS` : ''}${ds.length > 1 ? ` <span class="more">+${ds.length - 1}</span>` : ''}</div>
    </td>`;
  }).join('')).join('')}</tr>`).join('');
  view.innerHTML = `<div class="table-scroll"><table class="matrix"><thead>${head1}${head2}</thead><tbody>${body}</tbody></table></div>
    <div class="legend"><span>Cell: <b>${esc(m1?.label || '')}</b>${mRest.slice(0, 4).map((mm) => ` / ${esc(mm.label)}`).join('')} at <b>${STAGE_LABEL[S.stage]}</b></span>
      <span><i style="background:var(--goodbg)"></i>meets generator criteria</span><span><i style="background:var(--warnbg)"></i>not robust over PVT/MC</span><span><i style="background:var(--noevalbg);border:1px dashed var(--line)"></i>PVT/MC not evaluated</span>
      <span><i style="background:var(--badbg)"></i>${mx.status ? 'below threshold, ' : ''}failed screen or DRC/LVS</span><span><i style="background:var(--nonebg)"></i>no result at this stage</span>
      ${mx.status && c._metric[mx.status.metric] ? `<span>colour: ${esc(c._metric[mx.status.metric].label)} thresholds (green ${c._metric[mx.status.metric].better === 'low' ? '≤' : '≥'} ${fmt(mx.status.good, c._metric[mx.status.metric])}${mx.status.warn != null ? `, amber ${c._metric[mx.status.metric].better === 'low' ? '≤' : '≥'} ${fmt(mx.status.warn, c._metric[mx.status.metric])}` : ''})</span>` : ''}
      <span><b>PRE/PART/FULL</b> tag = value from another stage (higher-fidelity post-PEX or earlier fallback) · <b>n/a</b> = not applicable (hover for the reason)</span></div>`;
  view.querySelector('tbody').onclick = (e) => { const td = e.target.closest('td[data-id]'); if (td) location.hash = tabHref(c.id, td.dataset.id); };
}

function thumbOf(c, d) {
  const f = d.files || {};
  if (f.thumbnail) return asset(c, f.thumbnail);
  const t = thumbFor(c, f.gds);
  if (t) return Object.assign(new String(asset(c, t.src)), { dark: true });
  const p = f.schematic || d.images?.find((x) => x.src)?.src;
  return p ? asset(c, p) : '';
}
function badgesOf(d, r) {
  const p = d.physical || {};
  const b = (ok, name) => (ok === undefined || ok === null ? '' : ok === 'partial' ? `<span class="badge warn" title="only part of the layout extracted">${name} partial</span>` : `<span class="badge ${ok ? 'good' : 'bad'}">${name} ${ok ? 'pass' : 'fail'}</span>`);
  const st = d.na ? `<span class="badge" title="${esc(d.na)}">not applicable</span>` : r ? `<span class="badge ${r.fallback ? 'warn' : r.higher ? 'good' : 'acc'}"${r.higher ? ` title="Higher-fidelity stage (${STAGE_LABEL[r.st]} satisfies ${STAGE_LABEL[S.stage]})"` : r.fallback ? ' title="Filled from an earlier stage"' : ''}>${STAGE_LABEL[r.st]}</span>` : `<span class="badge">no ${STAGE_LABEL[S.stage]}</span>`;
  const vi = r ? vinfo(d, r) : {};
  const tg = (st) => (st && st !== r?.st ? ` (${STAGE_SHORT[st]})` : '');
  const rb = vi.robust === true ? `<span class="badge good">robust${tg(vi.robustSt)}</span>` : vi.robust === false ? `<span class="badge warn">not robust${tg(vi.robustSt)}</span>` : '';
  const pvt = vi.pvt ? `<span class="badge">PVT ${vi.pvt.pass}/${vi.pvt.total}${tg(vi.pvtSt)}</span>` : '';
  const fail = r?.r.status === 'fail' ? `<span class="badge bad" title="hard failure at ${STAGE_LABEL[r.st]}">failed</span>` : '';
  return st + fail + rb + pvt + b(p.drc, 'DRC') + b(p.lvs, 'LVS') + b(p.pex, 'PEX');
}
function renderCards(view, c, list) {
  const { card } = viewCfg(c);
  const gk = c._fam[S.fam]?.cards_group_by || c.cards_group_by;   // optional axis key (or array of keys)
  const gkeys = gk ? (Array.isArray(gk) ? gk : [gk]).filter((k) => c.axes[k]) : [];
  const gval = (d) => gkeys.map((k) => d.axes[k] ?? '').join('\u0001');
  if (gkeys.length) {
    const order = (d) => gkeys.map((k) => axisIdx(c, k, d.axes[k]));
    list = list.map((d, i) => [d, i]).sort((a, b) => { const x = order(a[0]), y = order(b[0]); for (let j = 0; j < x.length; j++) if (x[j] !== y[j]) return x[j] - y[j]; return a[1] - b[1]; }).map((x) => x[0]);
  }
  let lastG = null;
  const html = list.slice(0, limit).map((d) => {
    let head = '';
    if (gkeys.length && gval(d) !== lastG) {
      lastG = gval(d);
      const n = list.filter((x) => gval(x) === lastG).length;
      head = `<h3 class="cgroup">${gkeys.map((k) => `<span class="subtle">${esc(c.axes[k].label)}:</span> ${esc(axisLabel(c, k, d.axes[k]))}`).join(' · ')} <span class="n">${n}</span></h3>`;
    }
    const r = resolve(d);
    const t = thumbOf(c, d);
    const kv = card.slice(0, 12).map((k) => { const m = c._metric[k]; return m ? `<div><span>${esc(m.label)}</span><b>${r ? fmtM(d, m, r) : '—'}</b></div>` : ''; }).join('');
    return `${head}<a class="card" href="${tabHref(c.id, d.id)}">
      <div class="thumb${t?.dark ? ' dark' : ''}">${t ? `<img loading="lazy" decoding="async" src="${t}" alt="">` : '<span class="ph">no preview</span>'}</div>
      <div class="body"><h3>${esc(d.title)}</h3><div class="id">${esc(d.id)}</div>
        <div class="kv"><div><span>V<sub>DD</sub></span><b>${fmtV(d.vdd)}</b></div>${kv}</div>
        <div class="badges">${badgesOf(d, r)}${(d.tags || []).filter(Boolean).slice(0, 4).map((t) => `<span class="badge tag">${esc(t)}</span>`).join('')}</div></div></a>`;
  }).join('');
  view.innerHTML = `<div class="cards">${html}</div>${list.length > limit ? `<button class="plain more-btn" id="more">Show more (${list.length - limit} left)</button>` : ''}`;
  const mb = $('#more'); if (mb) mb.onclick = () => { limit += PAGE * 2; renderCards(view, c, list); };
}

function renderTable(view, c, list) {
  const axes = Object.keys(c.axes).filter((ak) => list.some((d) => d.axes[ak] !== undefined));
  const avail = c.metrics.filter((m) => list.some((d) => mval(d, m.key) != null));
  const tdef = c._fam[S.fam]?.table_metrics || c.table_metrics;
  const allCols = S.tm === 'all' || !tdef;
  const used = allCols ? avail : avail.filter((m) => tdef.includes(m.key));
  const [sk, sd] = (S.sort || ':').split(':');
  const head = `<tr><th class="l">Design</th><th>V<sub>DD</sub></th>${axes.map((a) => `<th class="l">${esc(c.axes[a].label)}</th>`).join('')}<th class="l">Stage</th>
    ${used.map((m) => `<th data-k="${esc(m.key)}" class="${sk === m.key ? 'sorted' : ''}" title="${esc(m.desc ? `${m.desc} — click to sort` : 'click to sort')}">${esc(m.label)}${m.unit && !m.si ? ` (${esc(m.unit)})` : m.si ? ` (${esc(m.unit)})` : ''}${sk === m.key ? (sd === 'asc' ? ' (asc)' : ' (desc)') : ''}</th>`).join('')}
    <th>PVT</th><th>MC</th><th class="l">Robust</th><th class="l">DRC/LVS</th></tr>`;
  const rows = list.map((d) => {
    const r = resolve(d);
    return `<tr data-id="${esc(d.id)}"><td class="l wrapt">${esc(d.title)}</td><td>${fmtV(d.vdd)}</td>
      ${axes.map((a) => `<td class="l wrapa">${esc(axisLabel(c, a, d.axes[a]))}</td>`).join('')}
      <td class="l ${r?.fallback ? 'fbv' : ''}">${r ? STAGE_LABEL[r.st] : '—'}</td>
      ${used.map((m) => { const x = mval(d, m.key, r); return `<td class="${x?.fb ? 'fbv' : ''}"${x?.fb ? ` title="from ${STAGE_LABEL[x.st]}"` : ''}>${x ? fmt(x.v, m) : '—'}</td>`; }).join('')}
      ${(() => { const vi = vinfo(d, r); const idx = STAGES.indexOf(S.stage); const fbc = (st) => (st && STAGES.indexOf(st) < idx ? ' class="fbv"' : ''); return `<td${fbc(vi.pvtSt)}>${vi.pvt ? `${vi.pvt.pass}/${vi.pvt.total}` : '—'}</td><td${fbc(vi.mcSt)}>${vi.mc ? `${vi.mc.pass}/${vi.mc.total}` : '—'}</td><td class="l${r?.r.status === 'fail' ? ' s-bad' : vi.robust === true ? ' s-good' : vi.robust === false ? ' s-warn' : ''}${vi.robustSt && STAGES.indexOf(vi.robustSt) < idx ? ' fbv' : ''}">${r?.r.status === 'fail' ? 'failed' : vi.robust === true ? 'pass' : vi.robust === false ? 'fail' : '—'}</td>`; })()}<td class="l">${physOk(d) ? 'pass' : d.physical?.drc === false || d.physical?.lvs === false ? 'fail' : '—'}</td></tr>`;
  }).join('');
  view.innerHTML = `<div class="toolbar"><span class="subtle">Click a column to sort · values from an earlier stage in <i>italics</i>${tdef ? ` · <label class="check"><input type="checkbox" id="tmall" ${allCols ? 'checked' : ''}> all ${avail.length} metrics</label>` : ''}</span><button class="plain" id="csv">Download CSV</button></div>
    <div class="table-scroll" style="max-height:70vh"><table class="list"><thead>${head}</thead><tbody>${rows}</tbody></table></div>`;
  view.querySelector('thead').onclick = (e) => {
    const th = e.target.closest('th[data-k]'); if (!th) return;
    const k = th.dataset.k; const m = c._metric[k];
    const first = m.better === 'low' ? 'asc' : 'desc';
    go({ sort: `${k}:${sk === k ? (sd === 'asc' ? 'desc' : 'asc') : first}` });
  };
  view.querySelector('tbody').onclick = (e) => { const tr = e.target.closest('tr[data-id]'); if (tr) location.hash = tabHref(c.id, tr.dataset.id); };
  const tma = $('#tmall'); if (tma) tma.onchange = () => go({ tm: tma.checked ? 'all' : '' });
  $('#csv').onclick = () => {
    const q = (s) => `"${String(s ?? '').replace(/"/g, '""')}"`;
    const lines = [['id', 'title', 'technology', 'vdd_V', ...axes, 'stage', ...used.map((m) => `${m.key} [${m.unit || ''}]`), 'pvt_pass', 'pvt_total', 'drc', 'lvs'].map(q).join(',')];
    for (const d of list) {
      const r = resolve(d);
      const vi = vinfo(d, r);
      lines.push([d.id, d.title, d.technology, d.vdd, ...axes.map((a) => d.axes[a]), r?.st, ...used.map((m) => mval(d, m.key, r)?.v),
        vi.pvt?.pass, vi.pvt?.total, d.physical?.drc, d.physical?.lvs].map(q).join(','));
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/csv' }));
    a.download = `${c.id}${S.fam ? `-${S.fam}` : ''}-${S.stage}.csv`; a.click();
  };
}

/* ------------------------------------------------------------------ chip gallery */
const CGAL = { gen: 0, io: null, raf: 0, urls: [], packs: new Map(), hoverCleanup: null, onImgLoad: null };
function cleanupGallery() {
  CGAL.gen++;
  if (CGAL.hoverCleanup) { CGAL.hoverCleanup(); CGAL.hoverCleanup = null; }
  CGAL.onImgLoad = null;
  if (CGAL.io) { CGAL.io.disconnect(); CGAL.io = null; }
  if (CGAL.raf) { cancelAnimationFrame(CGAL.raf); CGAL.raf = 0; }
  for (const u of CGAL.urls) URL.revokeObjectURL(u);
  CGAL.urls.length = 0;
  CGAL.packs.clear();
}

function renderChipGallery(body, c, list) {
  cleanupGallery();
  const myGen = CGAL.gen;
  if (!list.length) {
    body.innerHTML = `<div class="panel"><div class="empty-state">No designs match the current options.</div></div>`;
    return;
  }
  const gal = c.gallery || null;
  const galItems = gal?.items || null;
  const galPacks = gal?.packs || [];
  const techOrder = Object.keys(CAT.technologies || {});
  const byTech = new Map();
  for (const d of list) {
    const t = d.technology || c.technology || '';
    if (!byTech.has(t)) byTech.set(t, []);
    byTech.get(t).push(d);
  }
  const groups = [...byTech.entries()]
    .sort(([a], [b]) => {
      const ia = techOrder.indexOf(a), ib = techOrder.indexOf(b);
      if (ia !== -1 || ib !== -1) return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
      return a.localeCompare(b);
    })
    .map(([tech, designs]) => {
      const withLayout = designs.filter((d) => Boolean(galItems?.[d.id] || thumbFor(c, d.files?.gds))).length;
      return { tech, label: techLabel(tech), shortLabel: techShort(tech), designs, withLayout };
    });

  const totalLayouts = groups.reduce((s, g) => s + g.withLayout, 0);
  const missingLayouts = list.length - totalLayouts;
  const jumpsHtml = groups.length > 1 ? `<div class="cgal-jumps" aria-label="Jump to technology">${groups.map((g) => `<button type="button" class="chip" data-jump="${esc(g.tech)}">${esc(g.shortLabel)}<span class="n">${g.designs.length.toLocaleString('en-US')}</span></button>`).join('')}</div>` : '';

  body.innerHTML = `<div class="panel cgal-panel">
    <div class="cgal-bar">
      <div class="cgal-summary">
        <b>${list.length.toLocaleString('en-US')}</b> design${list.length === 1 ? '' : 's'}
        ${groups.length > 1 ? `across <b>${groups.length}</b> technologies` : `in <b>${esc(groups[0].label)}</b>`}
        <span class="subtle">· ${totalLayouts.toLocaleString('en-US')} pre-rendered layouts${missingLayouts ? ` · ${missingLayouts.toLocaleString('en-US')} without layout` : ''} · click any chip to inspect</span>
      </div>
      ${jumpsHtml}
    </div>
    <div class="cgal-sections">${groups.map((g) => `<section class="cgal-sec" data-tech="${esc(g.tech)}">
      <div class="cgal-head">
        <h2>${esc(g.label)}</h2>
        <span class="badge acc">${g.designs.length.toLocaleString('en-US')} design${g.designs.length === 1 ? '' : 's'}</span>
        ${g.withLayout < g.designs.length ? `<span class="subtle">${g.withLayout.toLocaleString('en-US')} with layout · ${(g.designs.length - g.withLayout).toLocaleString('en-US')} without layout</span>` : ''}
      </div>
      <div class="cgal-grid"></div>
    </section>`).join('')}</div>
  </div>`;

  const fetchPack = (pidx) => {
    const fname = galPacks[pidx];
    if (!fname) return Promise.reject(new Error('missing gallery pack'));
    const url = asset(c, fname);
    if (!CGAL.packs.has(url)) {
      CGAL.packs.set(url, getGalleryPack(url).catch((e) => { CGAL.packs.delete(url); throw e; }));
    }
    return CGAL.packs.get(url);
  };

  const makeQuarterThumb = (blob, fullUrl, tw, th) => {
    const drawToBlob = (src, sw, sh, cleanup) => new Promise((resolve) => {
      if (CGAL.gen !== myGen) { cleanup?.(); resolve(null); return; }
      const maxDim = Math.max(sw, sh);
      const dw = tw || (maxDim > 200 ? Math.max(1, Math.round(sw / 2)) : sw);
      const dh = th || (maxDim > 200 ? Math.max(1, Math.round(sh / 2)) : sh);
      if (dw >= sw && dh >= sh) { cleanup?.(); resolve(fullUrl); return; }
      const cv = document.createElement('canvas');
      cv.width = dw;
      cv.height = dh;
      const ctx = cv.getContext('2d');
      if (!ctx) { cleanup?.(); resolve(fullUrl); return; }
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(src, 0, 0, dw, dh);
      cleanup?.();
      cv.toBlob((smallBlob) => {
        cv.width = 0;
        cv.height = 0;
        if (!smallBlob || CGAL.gen !== myGen) {
          resolve(CGAL.gen === myGen ? fullUrl : null);
          return;
        }
        const su = URL.createObjectURL(smallBlob);
        CGAL.urls.push(su);
        resolve(su);
      }, 'image/jpeg', 0.85);
    });

    if (typeof createImageBitmap === 'function') {
      return createImageBitmap(blob).then(
        (bmp) => drawToBlob(bmp, bmp.width, bmp.height, () => bmp.close()),
        () => fullUrl,
      );
    }
    return new Promise((resolve) => {
      const probe = new Image();
      probe.onload = () => drawToBlob(probe, probe.naturalWidth, probe.naturalHeight, null).then(resolve);
      probe.onerror = () => resolve(fullUrl);
      probe.src = fullUrl;
    });
  };

  const batchMap = new WeakMap();
  const hydrateBatch = (batch) => {
    if (batch.hydrated) return;
    batch.hydrated = true;
    const byPack = new Map();
    for (const tile of batch.tiles) {
      const img = tile.querySelector('img[data-gp]');
      if (!img) continue;
      const pidx = +img.dataset.gp;
      if (!byPack.has(pidx)) byPack.set(pidx, []);
      byPack.get(pidx).push(img);
    }
    for (const [pidx, pImgs] of byPack) {
      fetchPack(pidx).then((buf) => {
        if (CGAL.gen !== myGen) return;
        for (const img of pImgs) {
          const off = +img.dataset.go, len = +img.dataset.gl;
          const fw = +img.dataset.fw || 0, fh = +img.dataset.fh || 0;
          const tw = +img.getAttribute('width') || 0, th = +img.getAttribute('height') || 0;
          const blob = new Blob([buf.slice(off, off + len)], { type: 'image/jpeg' });
          const fullUrl = URL.createObjectURL(blob);
          CGAL.urls.push(fullUrl);
          img._cgalFullUrl = fullUrl;
          if (fw > 0 && fh > 0) {
            img._cgalFullW = fw;
            img._cgalFullH = fh;
          }
          CGAL.onImgLoad?.(img);
          const wrap = img.parentElement;
          const applyGridUrl = (u) => {
            if (CGAL.gen !== myGen || !u) return;
            img.onload = () => {
              wrap?.classList.remove('loading');
              CGAL.onImgLoad?.(img);
            };
            img.onerror = () => wrap?.classList.remove('loading');
            img.src = u;
          };
          if (Math.max(fw, fh) > 200) {
            makeQuarterThumb(blob, fullUrl, tw, th).then(applyGridUrl);
          } else {
            applyGridUrl(fullUrl);
          }
        }
      }).catch(() => {
        if (CGAL.gen !== myGen) return;
        for (const img of pImgs) img.parentElement?.classList.remove('loading');
      });
    }
  };

  if (typeof IntersectionObserver !== 'undefined') {
    CGAL.io = new IntersectionObserver((entries) => {
      if (CGAL.gen !== myGen) return;
      for (const ent of entries) {
        if (ent.isIntersecting) {
          const batch = batchMap.get(ent.target);
          CGAL.io.unobserve(ent.target);
          if (batch) {
            for (const s of batch.sentinels) CGAL.io.unobserve(s);
            hydrateBatch(batch);
          }
        }
      }
    }, { rootMargin: '700px 0px' });
  }

  const fmtAreaText = (p) => {
    if (!p) return '';
    let area = Number(p.area_um2);
    const w = Number(p.width_um), h = Number(p.height_um);
    const hasWH = Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0;
    if (!(Number.isFinite(area) && area > 0)) area = hasWH ? w * h : NaN;
    if (!(Number.isFinite(area) && area > 0)) return '';
    let aStr;
    if (area >= 1e5) {
      const mm2 = area / 1e6;
      aStr = `${mm2 >= 10 ? mm2.toFixed(1) : mm2 >= 1 ? mm2.toFixed(2) : mm2.toFixed(3)} mm²`;
    } else if (area >= 1000) {
      aStr = `${Math.round(area).toLocaleString('en-US')} µm²`;
    } else if (area >= 100) {
      aStr = `${area.toFixed(0)} µm²`;
    } else if (area >= 10) {
      aStr = `${area.toFixed(1)} µm²`;
    } else {
      aStr = `${area.toFixed(2)} µm²`;
    }
    if (!hasWH) return aStr;
    const fmtDim = (v) => (v >= 100 ? Math.round(v).toLocaleString('en-US') : v >= 10 ? v.toFixed(1) : v.toFixed(2));
    const whStr = Math.max(w, h) >= 1000
      ? `${(w / 1000).toFixed(2)}×${(h / 1000).toFixed(2)} mm`
      : `${fmtDim(w)}×${fmtDim(h)} µm`;
    return `${aStr} · ${whStr}`;
  };

  const tileHtml = (d) => {
    const r = resolve(d);
    const vi = r ? vinfo(d, r) : {};
    const gi = galItems?.[d.id];
    let imgHtml;
    if (gi) {
      const fw = gi[3], fh = gi[4];
      const scaleDown = Math.max(fw, fh) > 200;
      const tw = scaleDown ? Math.max(1, Math.round(fw / 2)) : fw;
      const th = scaleDown ? Math.max(1, Math.round(fh / 2)) : fh;
      imgHtml = `<div class="cgal-img loading"><img data-gp="${gi[0]}" data-go="${gi[1]}" data-gl="${gi[2]}" data-fw="${fw}" data-fh="${fh}" width="${tw}" height="${th}" alt="${esc(d.title)}" decoding="async"></div>`;
    } else {
      const t = thumbFor(c, d.files?.gds);
      if (t) {
        imgHtml = `<div class="cgal-img"><img loading="lazy" decoding="async" src="${asset(c, t.src)}" alt="${esc(d.title)}"></div>`;
      } else {
        imgHtml = `<div class="cgal-img empty"><span>No layout</span></div>`;
      }
    }
    const p = d.physical || {};
    const areaTxt = fmtAreaText(p);
    const areaHtml = areaTxt ? `<div class="cgal-area">${esc(areaTxt)}</div>` : '';
    const vddPill = d.vdd != null ? `<span class="badge">${fmtV(d.vdd)}</span>` : '';
    const stPill = d.na ? '<span class="badge">n/a</span>'
      : r ? `<span class="badge ${r.fallback ? 'warn' : r.higher ? 'good' : 'acc'}" title="${esc(STAGE_LABEL[r.st])}">${STAGE_SHORT[r.st]}</span>` : '';
    const verPill = r?.r.status === 'fail' ? '<span class="badge bad">fail</span>'
      : physOk(d) ? '<span class="badge good">DRC/LVS pass</span>'
      : (p.drc === false || p.lvs === false) ? '<span class="badge bad">DRC/LVS fail</span>' : '';
    const robPill = vi.robust === true ? '<span class="badge good">robust</span>'
      : vi.robust === false ? '<span class="badge warn">!robust</span>' : '';
    const tip = `${d.title}${areaTxt ? `\nArea: ${areaTxt}` : ''}\n${d.id}${d.vdd != null ? ` · ${fmtV(d.vdd)}` : ''}${r ? ` · ${STAGE_LABEL[r.st]}` : ''}`;
    return `<a class="cgal-tile" href="${tabHref(c.id, d.id)}" title="${esc(tip)}">${imgHtml}<div class="cgal-cap"><div class="cgal-title">${esc(d.title)}</div>${areaHtml}<div class="cgal-id">${esc(d.id)}</div><div class="cgal-meta">${vddPill}${stPill}${verPill}${robPill}</div></div></a>`;
  };

  const BATCH_SIZE = 24;
  const secEls = new Map();
  const queue = [];
  for (const g of groups) {
    const sec = body.querySelector(`.cgal-sec[data-tech="${CSS.escape(g.tech)}"]`);
    const grid = sec.querySelector('.cgal-grid');
    secEls.set(g.tech, sec);
    for (let i = 0; i < g.designs.length; i += BATCH_SIZE) {
      queue.push({ tech: g.tech, grid, slice: g.designs.slice(i, i + BATCH_SIZE) });
    }
  }

  let qIdx = 0;
  const techBatches = new Map();
  const tpl = document.createElement('template');
  const mountOne = () => {
    const item = queue[qIdx++];
    tpl.innerHTML = item.slice.map(tileHtml).join('');
    const tiles = [...tpl.content.children];
    const frag = document.createDocumentFragment();
    for (const t of tiles) frag.appendChild(t);
    item.grid.appendChild(frag);
    const sentinels = tiles.length > 1 ? [tiles[0], tiles[tiles.length - 1]] : tiles;
    const batch = { tiles, sentinels, hydrated: false };
    if (!techBatches.has(item.tech)) techBatches.set(item.tech, []);
    techBatches.get(item.tech).push(batch);
    if (CGAL.io) {
      for (const s of sentinels) {
        batchMap.set(s, batch);
        CGAL.io.observe(s);
      }
    } else {
      hydrateBatch(batch);
    }
  };

  const mountBatch = (count) => {
    const end = Math.min(queue.length, qIdx + count);
    while (qIdx < end) mountOne();
  };

  // Mount initial above-the-fold batches synchronously for instant first paint
  mountBatch(4);
  const pump = () => {
    if (CGAL.gen !== myGen || qIdx >= queue.length) { CGAL.raf = 0; return; }
    mountBatch(8);
    if (qIdx < queue.length) CGAL.raf = requestAnimationFrame(pump);
    else CGAL.raf = 0;
  };
  if (qIdx < queue.length) CGAL.raf = requestAnimationFrame(pump);

  body.querySelectorAll('.cgal-jumps [data-jump]').forEach((btn) => {
    btn.onclick = () => {
      const targetTech = btn.dataset.jump;
      while (qIdx < queue.length && queue[qIdx].tech !== targetTech) mountOne();
      if (qIdx < queue.length) mountBatch(4);
      const tBatches = techBatches.get(targetTech) || [];
      for (const b of tBatches.slice(0, 3)) hydrateBatch(b);
      const sec = secEls.get(targetTech);
      if (sec) {
        const scrollToSec = () => {
          const hdr = document.querySelector('header.top');
          const hdrPos = hdr ? getComputedStyle(hdr).position : '';
          const hdrH = hdrPos === 'sticky' || hdrPos === 'fixed' ? hdr.getBoundingClientRect().height : 0;
          const top = sec.getBoundingClientRect().top + window.scrollY - hdrH - 12;
          window.scrollTo({ top: Math.max(0, top), behavior: 'auto' });
        };
        scrollToSec();
        requestAnimationFrame(scrollToSec);
      }
    };
  });

  const isTouchOnly = () => typeof window.matchMedia === 'function'
    && window.matchMedia('(hover: none) and (pointer: coarse)').matches;
  const sectionsEl = body.querySelector('.cgal-sections');
  if (!isTouchOnly() && sectionsEl) {
    let pop = null;
    let popImg = null;
    let popTitle = null;
    let popSub = null;
    let popArea = null;
    let popId = null;
    let popMeta = null;
    let activeTile = null;

    const ensurePop = () => {
      if (pop) return pop;
      pop = document.createElement('div');
      pop.id = 'cgal-hover-preview';
      pop.setAttribute('aria-hidden', 'true');
      pop.innerHTML = '<div class="cgal-hover-stage"><img alt="" decoding="async"></div>'
        + '<div class="cgal-hover-cap">'
        + '<div class="cgal-hover-title"></div>'
        + '<div class="cgal-hover-sub"><span class="cgal-hover-area"></span><span class="cgal-hover-id"></span></div>'
        + '<div class="cgal-hover-meta"></div>'
        + '</div>';
      popImg = pop.querySelector('.cgal-hover-stage img');
      popTitle = pop.querySelector('.cgal-hover-title');
      popSub = pop.querySelector('.cgal-hover-sub');
      popArea = pop.querySelector('.cgal-hover-area');
      popId = pop.querySelector('.cgal-hover-id');
      popMeta = pop.querySelector('.cgal-hover-meta');
      document.body.appendChild(pop);
      return pop;
    };

    const hide = () => {
      activeTile = null;
      if (pop) pop.classList.remove('is-open');
    };

    const positionPreview = (tile) => {
      if (!pop) return;
      const rect = tile.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const GAP = 14;
      const PAD = 12;
      const pw = pop.offsetWidth || 404;
      const ph = pop.offsetHeight || 420;

      let topBound = PAD;
      const hdr = document.querySelector('header.top');
      if (hdr) {
        const hr = hdr.getBoundingClientRect();
        const pos = getComputedStyle(hdr).position;
        if ((pos === 'sticky' || pos === 'fixed') && hr.bottom > 0 && hr.bottom < vh * 0.5) {
          topBound = Math.max(topBound, Math.ceil(hr.bottom) + 10);
        }
      }

      let x = rect.right + GAP;
      let side = 'right';
      if (x + pw > vw - PAD) {
        const leftX = rect.left - GAP - pw;
        if (leftX >= PAD) {
          x = leftX;
          side = 'left';
        } else {
          x = Math.max(PAD, Math.min(vw - PAD - pw, rect.left + (rect.width - pw) / 2));
          side = x < rect.left ? 'left' : 'right';
        }
      }

      const maxY = Math.max(topBound, vh - PAD - ph);
      const y = Math.max(topBound, Math.min(maxY, rect.top + (rect.height - ph) / 2));

      pop.dataset.side = side;
      pop.style.left = `${Math.round(x)}px`;
      pop.style.top = `${Math.round(y)}px`;
    };

    const showTile = (tile) => {
      activeTile = tile;
      const tileImg = tile.querySelector('.cgal-img img');
      if (!tileImg) {
        if (pop) pop.classList.remove('is-open');
        return;
      }
      const fullSrc = tileImg._cgalFullUrl || '';
      const src = fullSrc || tileImg.currentSrc || tileImg.getAttribute('src') || '';
      if (!fullSrc && (!src || !tileImg.complete || tileImg.naturalWidth === 0)) {
        if (pop) pop.classList.remove('is-open');
        if (src && !tileImg.dataset.cgalLoadHook) {
          tileImg.dataset.cgalLoadHook = '1';
          tileImg.addEventListener('load', () => {
            delete tileImg.dataset.cgalLoadHook;
            if (CGAL.gen === myGen && activeTile === tile) showTile(tile);
          }, { once: true });
        }
        return;
      }

      ensurePop();
      if (popImg.src !== src) popImg.src = src;
      popImg.alt = tileImg.alt || '';
      const nw = tileImg._cgalFullW || tileImg.naturalWidth || +tileImg.getAttribute('width') || 0;
      const nh = tileImg._cgalFullH || tileImg.naturalHeight || +tileImg.getAttribute('height') || 0;
      if (nw > 0 && nh > 0) {
        const scale = Math.min(380 / nw, 360 / nh);
        popImg.style.width = `${Math.round(nw * scale)}px`;
        popImg.style.height = `${Math.round(nh * scale)}px`;
      } else {
        popImg.style.width = '';
        popImg.style.height = '';
      }

      popTitle.textContent = tile.querySelector('.cgal-title')?.textContent || '';
      const areaTxt = tile.querySelector('.cgal-area')?.textContent || '';
      const idTxt = tile.querySelector('.cgal-id')?.textContent || '';
      popArea.textContent = areaTxt;
      popArea.style.display = areaTxt ? '' : 'none';
      popId.textContent = idTxt;
      popId.style.display = idTxt ? '' : 'none';
      popSub.style.display = (areaTxt || idTxt) ? '' : 'none';
      const tileMeta = tile.querySelector('.cgal-meta');
      popMeta.innerHTML = tileMeta ? tileMeta.innerHTML : '';

      positionPreview(tile);
      pop.classList.add('is-open');
    };

    CGAL.onImgLoad = (img) => {
      if (CGAL.gen !== myGen || !activeTile) return;
      if (activeTile.contains(img)) showTile(activeTile);
    };

    const onPointerOver = (e) => {
      if ((e.pointerType && e.pointerType !== 'mouse') || isTouchOnly()) return;
      const tile = e.target.closest('.cgal-tile');
      if (!tile || !sectionsEl.contains(tile)) return;
      if (tile === activeTile && pop?.classList.contains('is-open')) return;
      showTile(tile);
    };

    const onPointerOut = (e) => {
      if (!activeTile) return;
      const rel = e.relatedTarget;
      if (rel && activeTile.contains(rel)) return;
      const nextTile = rel?.closest?.('.cgal-tile');
      if (nextTile && sectionsEl.contains(nextTile)) return;
      hide();
    };

    sectionsEl.addEventListener('pointerover', onPointerOver);
    sectionsEl.addEventListener('pointerout', onPointerOut);
    sectionsEl.addEventListener('pointerleave', hide);
    sectionsEl.addEventListener('mouseleave', hide);
    sectionsEl.addEventListener('click', hide);
    window.addEventListener('scroll', hide, { passive: true });
    window.addEventListener('resize', hide, { passive: true });
    window.addEventListener('blur', hide);

    CGAL.hoverCleanup = () => {
      sectionsEl.removeEventListener('pointerover', onPointerOver);
      sectionsEl.removeEventListener('pointerout', onPointerOut);
      sectionsEl.removeEventListener('pointerleave', hide);
      sectionsEl.removeEventListener('mouseleave', hide);
      sectionsEl.removeEventListener('click', hide);
      window.removeEventListener('scroll', hide);
      window.removeEventListener('resize', hide);
      window.removeEventListener('blur', hide);
      if (pop) { pop.remove(); pop = null; }
      activeTile = null;
    };
  }
}

/* ------------------------------------------------------------------ detail */
// repo-linked standard files (private source repo, raw file at the exported commit)
const FILE_LABEL = { gds: 'GDSII layout', netlist: 'Netlist (pre-PEX)', pex_netlist: 'Extracted netlist (PEX)', lvs_netlist: 'LVS reference netlist', data: 'Full evidence JSON' };
function collectBlockRefs(blocks, out = { srcs: new Set(), gds: new Set(), gdsFiles: new Set(), files: new Set() }) {
  for (const b of blocks || []) {
    if (!b || typeof b !== 'object') continue;
    if (b.src && b.type === 'image') out.srcs.add(b.src);
    if (b.gds) {
      out.gdsFiles.add(b.gds);
      out.gds.add(`${b.gds}|${b.cell || ''}`);
    }
    if (b.type === 'gallery') {
      for (const it of b.items || []) {
        if (!it || typeof it !== 'object') continue;
        if (it.src) out.srcs.add(it.src);
        if (it.gds) {
          out.gdsFiles.add(it.gds);
          out.gds.add(`${it.gds}|${it.cell || ''}`);
        }
      }
    }
    if (b.type === 'downloads') {
      for (const it of b.items || []) {
        if (!it || typeof it !== 'object') continue;
        if (it.file) out.files.add(it.file);
        if (it.src) out.files.add(it.src);
      }
    }
    if (b.blocks) collectBlockRefs(b.blocks, out);
    if (b.tabs) for (const t of b.tabs) collectBlockRefs(t?.blocks, out);
  }
  return out;
}
function blockHasType(b, types) {
  if (!b || typeof b !== 'object') return false;
  if (types.has(b.type)) return true;
  if (Array.isArray(b.blocks) && b.blocks.some((k) => blockHasType(k, types))) return true;
  if (Array.isArray(b.tabs) && b.tabs.some((t) => Array.isArray(t?.blocks) && t.blocks.some((k) => blockHasType(k, types)))) return true;
  return false;
}
function blockHasGds(b) {
  if (!b || typeof b !== 'object') return false;
  if (b.gds) return true;
  if (b.type === 'gallery' && (b.items || []).some((it) => it && it.gds)) return true;
  return Array.isArray(b.blocks) && b.blocks.some(blockHasGds);
}
function appendToDownloadsInBlocks(blocks, extraItems) {
  let merged = false;
  const walk = (list) => (list || []).map((b) => {
    if (merged || !b || typeof b !== 'object') return b;
    if (b.type === 'downloads') {
      merged = true;
      return { ...b, items: [...(b.items || []), ...extraItems] };
    }
    if (Array.isArray(b.blocks)) {
      const next = walk(b.blocks);
      if (merged) return { ...b, blocks: next };
    }
    return b;
  });
  return { blocks: walk(blocks), merged };
}
function stripStageParens(s) {
  return String(s || '')
    .replace(/<[^>]+>/g, '')
    .replace(/\(([^)]*(?:pre-?pex|post-?pex|post-?layout|schematic active|extracted|pre|full)[^)]*)\)/gi, '')
    .trim();
}
function classifyFlatBlock(b) {
  if (!b || typeof b !== 'object') return 'overview';
  const t = b.type;
  const rawTitle = String(b.title || '').replace(/<[^>]+>/g, '').trim();
  const title = stripStageParens(rawTitle);
  const childTitles = (b.blocks || []).map((k) => (k && typeof k === 'object' ? String(k.title || '').replace(/<[^>]+>/g, '') : '')).filter(Boolean).join(' | ');

  if (/\b(overview|key\s+performance|banner|spec(?:ification)?\s*&\s*verif|nominal\s+benchmark|design\s+knobs)\b/i.test(title)) return 'overview';
  if (t === 'layout' || blockHasGds(b)) return 'layout';
  if (/\bspice\s+netlist\b/i.test(title)) return 'files';
  if (/physical.*signoff/i.test(title)) return 'phys_signoff';
  if (/\btransistor\s+(?:operating|sizing)\b|\bpassive\s+devices\b/i.test(title)) return 'schematic';
  if (/\bschematic\b|\bgm\/?id\b/i.test(title) && !/\b(simulation|waveform)\b/i.test(title)) return 'schematic';
  if (t === 'image' && /schematic/i.test(`${b.src || ''} ${title}`)) return 'schematic';
  if (t === 'downloads' || /\b(files|downloads|provenance)\b/i.test(title)) return 'files';
  if (/\b(layout|gdsii|gds|floorplan)\b/i.test(title) && !/\b(simulation|waveform|trim|overview|pre-?layout)\b/i.test(title)) return 'layout';
  if (/physical\s+(?:verification|layout)|parasitic\s+extraction\s+summary/i.test(title)) return 'layout';
  if (!title && /pin coordinates|drc\s*\/\s*lvs/i.test(childTitles)) return 'layout';
  if (/\b(pvt|corner|monte\s+carlo|mismatch|variation|robustness)\b/i.test(title) && !/\b(waveform|transient|simulation\s+results|exhaustive\s+simulations|simulated\s+characteristics)\b/i.test(title)) return 'pvt';
  if (t === 'chart') return 'waveforms';
  if (/\b(simulation|simulated\s+characteristics|waveform|transient|impedance|c_eff|rf\s+impedance|ctle|end-to-end|prbs|eye\s+diagram|spectrum|fft|bode|return\s+loss|noise\s+figure|s-param|additional\s+characterization|across\s+the\s+rest\s+of\s+the\s+report|trimming)\b/i.test(title)) return 'waveforms';
  if (t === 'section' && blockHasType(b, new Set(['chart'])) && !/\b(overview|summary|spec|banner|nominal|architecture)\b/i.test(title)) return 'waveforms';
  return 'overview';
}
function stripTabNumPrefix(s) {
  return String(s || '').replace(/^\s*\d+\s*(?:[·.\-:]|–|—)\s*/, '').trim();
}
function canonicalTabRank(label, key = '') {
  const k = String(key || '').toLowerCase();
  const l = stripTabNumPrefix(String(label || '').replace(/<[^>]+>/g, ''));
  if (k === 'overview' || /^(overview|summary)\b/i.test(l)) return 0;
  if (k === 'schematic' || /\bschematics?\b/i.test(l)) return 1;
  if (k === 'layout' || k === 'physical' || /\b(layout|physical)\b/i.test(l)) return 2;
  if (k === 'hierarchy' || /^hierarchy$/i.test(l)) return 6;
  if (k === 'files' || /\b(files|downloads|provenance|component\s+reuse|library\s+selection)\b/i.test(l)) return 5;
  if (k === 'pvt' || k === 'robustness' || k === 'pvt_mc' || /\b(pvt|robustness|variation\s+resilience|corner|monte\s+carlo|mismatch)\b/i.test(l)) return 4;
  return 3;
}
function overviewBlockTier(b) {
  if (!b || typeof b !== 'object') return 3;
  const t = b.type;
  if (t === 'stats') return 0;
  if (t === 'tabs' && (b.tabs || []).every((x) => (x?.blocks || []).every((k) => k?.type === 'stats'))) return 0;
  if (t === 'kv') return 1;
  if (t === 'table') return 2;
  if (t === 'note' || t === 'markdown' || t === 'downloads' || t === 'code') return 3;
  if (t === 'section') {
    if (b.collapsed) return 3;
    const kids = (b.blocks || []).filter((k) => k && typeof k === 'object');
    if (!kids.length) return 3;
    if (kids.every((k) => k.type === 'stats')) return 0;
    if (kids.every((k) => k.type === 'kv')) return 1;
    if (kids.every((k) => k.type === 'markdown' || k.type === 'note')) return 3;
    return 2;
  }
  return 2;
}
function sortBlocksByTier(blocks) {
  if (!Array.isArray(blocks) || blocks.length < 2) return blocks;
  const altTier = new Map();
  blocks.forEach((b) => {
    if (b && b.alt && !altTier.has(b.alt)) altTier.set(b.alt, overviewBlockTier(b));
  });
  return blocks
    .map((b, idx) => ({
      b,
      idx,
      tier: (b && b.alt && altTier.has(b.alt)) ? altTier.get(b.alt) : overviewBlockTier(b),
    }))
    .sort((a, b) => a.tier - b.tier || a.idx - b.idx)
    .map((x) => x.b);
}
function reorderOverviewBlocks(blocks) {
  if (!Array.isArray(blocks) || !blocks.length) return blocks;
  // If Overview is wrapped in a single top-level section (e.g. sa, opa), reorder its inner blocks cleanly too
  if (blocks.length === 1 && blocks[0]?.type === 'section' && !blocks[0].collapsed && Array.isArray(blocks[0].blocks)) {
    const inner = blocks[0].blocks;
    // Only reorder inner blocks when they aren't interleaved stage-paired groups without alt
    const hasStatsAfterNonStats = inner.some((b, i) => b?.type === 'stats' && i > 0 && inner[0]?.type !== 'stats');
    if (hasStatsAfterNonStats) {
      return [{ ...blocks[0], blocks: sortBlocksByTier(inner) }];
    }
    return blocks;
  }
  return sortBlocksByTier(blocks);
}
function buildSyntheticOverviewBlocks(c, d) {
  const stages = STAGES.filter((st) => d.results?.[st]?.metrics && Object.keys(d.results[st].metrics).length);
  const metrics = (c.metrics || []).slice(0, 8);
  const out = [];
  for (const st of stages) {
    const rm = d.results[st].metrics || {};
    const items = [];
    for (const m of metrics) {
      if (rm[m.key] == null) continue;
      items.push({ label: m.label || m.key, value: rm[m.key], unit: m.unit, si: m.si, digits: m.digits });
    }
    if (d.physical?.area_um2 != null) {
      items.push({ label: 'Silicon area', value: `${num(d.physical.area_um2, 3)} µm²` });
    }
    if (items.length) {
      out.push({ type: 'stats', title: 'Key metrics', stage: st, alt: 'synth-overview-kpi', items });
    }
  }
  return out;
}
function canonicalizeDetailTabs(tabs, c, d) {
  const labelText = (t) => String(t?.label || Object.values(t?.labels || {})[0] || '').replace(/<[^>]+>/g, '').trim();
  let list = tabs.map((t) => ({ ...t, blocks: [...(t.blocks || [])] }));

  // Extract dedicated Schematic / Layout preview sections embedded inside Overview (e.g. ecg-top)
  // only when a dedicated Schematic tab does not exist yet (zero content deleted — purely moved!).
  const ovIdx = list.findIndex((t) => canonicalTabRank(labelText(t), t.key) === 0);
  if (ovIdx >= 0) {
    const hasSchTab = list.some((t) => canonicalTabRank(labelText(t), t.key) === 1);
    const layIdx = list.findIndex((t) => canonicalTabRank(labelText(t), t.key) === 2);
    const extractedSch = [];
    const extractedLay = [];
    const kept = [];
    for (const b of list[ovIdx].blocks) {
      const bt = String(b?.title || '').replace(/<[^>]+>/g, '').trim();
      const kids = b?.blocks || [];
      if (!hasSchTab && b?.type === 'section' && !b.collapsed && /\bschematic\b/i.test(bt) && kids.length > 0 && kids.every((k) => k?.type === 'image' || k?.type === 'gallery')) {
        extractedSch.push(b);
      } else if (layIdx >= 0 && b?.type === 'section' && !b.collapsed && /\blayout\b/i.test(bt) && kids.length > 0 && kids.every((k) => k?.type === 'layout' || k?.gds)) {
        extractedLay.push(b);
      } else {
        kept.push(b);
      }
    }
    if (extractedSch.length || extractedLay.length) {
      list[ovIdx].blocks = kept;
      if (extractedSch.length) {
        list.push({ key: 'schematic', label: 'Schematic', blocks: extractedSch });
      }
      if (extractedLay.length && layIdx >= 0) {
        list[layIdx].blocks = [...extractedLay, ...list[layIdx].blocks];
      }
    }
  }

  // If a combined "Physical, PEX & Files" tab has top-level downloads and no separate Files tab exists,
  // move those top-level downloads cleanly to a Files tab (zero links deleted!).
  const hasFilesTab = list.some((t) => canonicalTabRank(labelText(t), t.key) === 5);
  if (!hasFilesTab) {
    const layIdx = list.findIndex((t) => canonicalTabRank(labelText(t), t.key) === 2);
    if (layIdx >= 0 && /\bfiles\b/i.test(labelText(list[layIdx]))) {
      const topDls = list[layIdx].blocks.filter((b) => b?.type === 'downloads');
      if (topDls.length) {
        list[layIdx].blocks = list[layIdx].blocks.filter((b) => b?.type !== 'downloads');
        list.push({ key: 'files', label: 'Files', blocks: topDls });
      }
    }
  }

  // Ensure every block has an Overview tab at slot #1 (e.g. lna)
  if (!list.some((t) => canonicalTabRank(labelText(t), t.key) === 0)) {
    const synth = buildSyntheticOverviewBlocks(c, d);
    if (synth.length) list.unshift({ key: 'overview', label: 'Overview', blocks: synth });
  }

  // Assign canonical rank, strip numeric prefixes, standardize Overview/Schematic/Layout labels,
  // preserve descriptive original heading as tab.subtitle, and reorder Overview blocks cleanly.
  const ranked = list.map((t, origIdx) => {
    const rawLbl = labelText(t);
    const cleanLbl = stripTabNumPrefix(rawLbl);
    const rank = canonicalTabRank(cleanLbl, t.key);
    const next = { ...t };
    if (next.labels && typeof next.labels === 'object') {
      const nextLabels = {};
      for (const [k, v] of Object.entries(next.labels)) nextLabels[k] = stripTabNumPrefix(v);
      next.labels = nextLabels;
    }
    if (rank === 0) {
      next.label = 'Overview';
      next.blocks = reorderOverviewBlocks(next.blocks);
    } else if (rank === 1) {
      next.label = 'Schematic';
      if (cleanLbl && !/^schematics?$/i.test(cleanLbl)) next.subtitle = cleanLbl;
    } else if (rank === 2) {
      next.label = 'Layout';
      const sub = cleanLbl.replace(/,\s*PEX\s*&\s*Files$/i, ' & PEX').replace(/\s*&\s*files\b/i, '').trim();
      if (sub && !/^layout$/i.test(sub)) next.subtitle = sub;
    } else if (cleanLbl) {
      next.label = cleanLbl;
    }
    return { tab: next, rank, origIdx };
  });

  ranked.sort((a, b) => a.rank - b.rank || a.origIdx - b.origIdx);
  return ranked.map((x) => x.tab);
}
function normalizeDetailBlocks(c, d, docBlocks, figs, dls) {
  const seen = collectBlockRefs(docBlocks);
  const missingSch = [];
  const missingGds = [];
  for (const it of figs) {
    if (it.gds) {
      const k = `${it.gds}|${it.cell || ''}`;
      if (seen.gds.has(k) || (!it.cell && seen.gdsFiles.has(it.gds))) continue;
      seen.gds.add(k);
      seen.gdsFiles.add(it.gds);
      missingGds.push(it);
    } else if (it.src) {
      if (seen.srcs.has(it.src)) continue;
      seen.srcs.add(it.src);
      missingSch.push(it);
    }
  }
  const missingDls = [];
  for (const it of dls) {
    const key = it.file || it.src || it.url;
    if (!key || seen.files.has(key)) continue;
    seen.files.add(key);
    missingDls.push(it);
  }
  const uses = d.uses || [];
  const usedBy = c.used_by?.[d.id] || [];
  const hasHier = uses.length > 0 || usedBy.length > 0;

  const schBlocks = missingSch.map((it) => ({
    type: 'image',
    title: missingSch.length > 1 ? (it.label || 'Schematic') : '',
    src: it.src,
    alt: it.label || 'Schematic',
    bg: it.bg,
    caption: it.caption,
    max_height: 580,
  }));
  const gdsBlocks = missingGds.map((it) => ({
    type: 'layout',
    title: missingGds.length > 1 ? (it.label || 'Layout') : '',
    gds: it.gds,
    cell: it.cell,
    caption: it.caption,
    max_height: 560,
  }));
  const dlCaption = 'Files marked **repo** are in the private source repository at the exported commit; access must be requested.';
  const dlBlock = missingDls.length ? { type: 'downloads', title: 'Design Files', items: missingDls, caption: dlCaption } : null;
  const hierBlock = hasHier ? { type: 'hierarchy', uses, usedBy } : null;

  // Detect an existing primary top-level tabs block (not a small inline KPI switcher followed by sections)
  let tabsIdx = -1;
  for (let i = 0; i < docBlocks.length; i++) {
    const b = docBlocks[i];
    if (b && b.type === 'tabs' && (b.tabs || []).length >= 3) {
      const after = docBlocks.slice(i + 1);
      if (!after.some((x) => x && (x.type === 'section' || x.type === 'tabs'))) {
        tabsIdx = i;
        break;
      }
    }
  }

  const labelText = (t) => String(t?.label || Object.values(t?.labels || {})[0] || '').replace(/<[^>]+>/g, '').trim();

  if (tabsIdx >= 0) {
    const tb = docBlocks[tabsIdx];
    const tabs = (tb.tabs || []).map((t) => ({ ...t, blocks: [...(t.blocks || [])] }));
    const before = docBlocks.slice(0, tabsIdx);
    const after = docBlocks.slice(tabsIdx + 1);
    if (before.length) {
      if (tabs.length && /^(overview|summary)/i.test(stripTabNumPrefix(labelText(tabs[0])))) {
        tabs[0].blocks = [...before, ...tabs[0].blocks];
      } else {
        tabs.unshift({ key: 'overview', label: 'Overview', blocks: [...before] });
      }
    }
    if (after.length) {
      if (tabs.length) tabs[0].blocks = [...tabs[0].blocks, ...after];
      else tabs.push({ key: 'overview', label: 'Overview', blocks: [...after] });
    }
    if (schBlocks.length) {
      const si = tabs.findIndex((t) => /\bschematics?\b/i.test(labelText(t)));
      if (si >= 0) tabs[si].blocks = [...schBlocks, ...tabs[si].blocks];
      else tabs.splice(Math.min(1, tabs.length), 0, { key: 'schematic', label: 'Schematic', blocks: schBlocks });
    }
    if (gdsBlocks.length) {
      const li = tabs.findIndex((t) => /\b(layout|physical)\b/i.test(labelText(t)));
      if (li >= 0) tabs[li].blocks = [...gdsBlocks, ...tabs[li].blocks];
      else {
        const afterSch = tabs.length > 1 && /\bschematics?\b/i.test(labelText(tabs[1])) ? 2 : Math.min(1, tabs.length);
        tabs.splice(afterSch, 0, { key: 'layout', label: 'Layout', blocks: gdsBlocks });
      }
    }
    if (dlBlock) {
      const fi = tabs.findIndex((t) => /\b(files|downloads|provenance)\b/i.test(labelText(t)));
      const dlSet = new Set(['downloads']);
      const dlTab = tabs.findIndex((t) => (t.blocks || []).some((x) => blockHasType(x, dlSet)));
      if (fi >= 0) {
        tabs[fi].blocks = [...tabs[fi].blocks, dlBlock];
      } else if (missingDls.length <= 2 && dlTab >= 0) {
        const res = appendToDownloadsInBlocks(tabs[dlTab].blocks, missingDls);
        tabs[dlTab].blocks = res.merged ? res.blocks : [...tabs[dlTab].blocks, dlBlock];
      } else {
        tabs.push({ key: 'files', label: 'Files', blocks: [dlBlock] });
      }
    }
    if (hierBlock) {
      tabs.push({ key: 'hierarchy', label: 'Hierarchy', blocks: [hierBlock] });
    }
    return [{ ...tb, id: tb.id || 'detail', tabs: canonicalizeDetailTabs(tabs, c, d) }];
  }

  // Flat doc.blocks: group stage alternatives (`alt`) so sibling stages always land in the same tab
  const altBucket = new Map();
  for (const b of docBlocks) {
    if (b && b.alt && !altBucket.has(b.alt)) altBucket.set(b.alt, classifyFlatBlock(b));
  }
  const buckets = { overview: [], schematic: [], layout: [], waveforms: [], pvt: [], files: [], phys_signoff: [] };
  for (const b of docBlocks) {
    if (!b || typeof b !== 'object') continue;
    const key = (b.alt && altBucket.has(b.alt)) ? altBucket.get(b.alt) : classifyFlatBlock(b);
    buckets[key].push(b);
  }
  if (buckets.phys_signoff.length) {
    if (buckets.overview.length) buckets.layout.push(...buckets.phys_signoff);
    else buckets.overview.push(...buckets.phys_signoff);
  }
  if (schBlocks.length) buckets.schematic = [...schBlocks, ...buckets.schematic];
  if (gdsBlocks.length) buckets.layout = [...gdsBlocks, ...buckets.layout];
  if (dlBlock) {
    const dlSet = new Set(['downloads']);
    if (buckets.files.length) {
      buckets.files.push(dlBlock);
    } else if (missingDls.length <= 2 && buckets.layout.some((x) => blockHasType(x, dlSet))) {
      const res = appendToDownloadsInBlocks(buckets.layout, missingDls);
      buckets.layout = res.merged ? res.blocks : [...buckets.layout, dlBlock];
    } else {
      buckets.files.push(dlBlock);
    }
  }

  const tabs = [];
  if (buckets.overview.length) tabs.push({ key: 'overview', label: 'Overview', blocks: buckets.overview });
  if (buckets.schematic.length) tabs.push({ key: 'schematic', label: 'Schematic', blocks: buckets.schematic });
  if (buckets.layout.length) tabs.push({ key: 'layout', label: 'Layout', blocks: buckets.layout });
  if (buckets.waveforms.length) {
    const wbs = buckets.waveforms;
    const distinctSlots = (list) => new Set((list || []).map((k, idx) => k?.alt || `#${idx}`)).size;
    // Promote 2..4 distinct rich multi-block non-collapsed analysis sections into parallel tabs
    const allRich = wbs.length >= 2 && wbs.length <= 4 && wbs.every((b) => (
      b.type === 'section' && !b.collapsed && b.title && distinctSlots(b.blocks) >= 2
    ));
    // Unwrap 2 single-chart sections (e.g. decap) so both charts sit side-by-side cleanly
    const allSingleChartSec = wbs.length === 2 && wbs.every((b) => (
      b.type === 'section' && !b.collapsed && (b.blocks || []).length > 0 && b.blocks.every((k) => k?.type === 'chart') && distinctSlots(b.blocks) === 1
    ));
    if (allRich) {
      wbs.forEach((b, idx) => {
        let lbl = stripTabNumPrefix(String(b.title || '').replace(/<[^>]+>/g, '').trim());
        if (lbl.length > 28) lbl = lbl.replace(/\s+(Verification|Characterization|Response)$/i, '').trim();
        tabs.push({ key: `wave_${idx}`, label: lbl || `Analysis ${idx + 1}`, blocks: [b] });
      });
    } else if (allSingleChartSec) {
      tabs.push({ key: 'waveforms', label: 'Waveforms', blocks: wbs.flatMap((b) => b.blocks) });
    } else {
      tabs.push({ key: 'waveforms', label: 'Waveforms', blocks: wbs });
    }
  }
  if (buckets.pvt.length) tabs.push({ key: 'pvt', label: 'PVT & MC', blocks: buckets.pvt });
  if (buckets.files.length) tabs.push({ key: 'files', label: 'Files', blocks: buckets.files });
  if (hierBlock) tabs.push({ key: 'hierarchy', label: 'Hierarchy', blocks: [hierBlock] });

  if (!tabs.length) return [];
  return [{ type: 'tabs', id: 'detail', tabs: canonicalizeDetailTabs(tabs, c, d) }];
}
async function renderDetail(main, c) {
  const d = c.designs.find((x) => x.id === S.design);
  if (!d) { main.innerHTML = `<div class="empty-state">Design “${esc(S.design)}” not found in ${esc(c.name)}. <a href="${tabHref(c.id)}">Back</a></div>`; return; }
  const ctx = ctxFor(c);
  const r = resolve(d);
  const vi = vinfo(d, r);
  const f = d.files || {};
  const figs = [];
  if (f.schematic) figs.push({ label: 'Schematic', src: f.schematic });
  if (f.gds) figs.push({ label: 'Layout', gds: f.gds });
  for (const im of d.images || []) figs.push({ label: im.label, src: im.src, gds: im.gds, cell: im.cell, caption: im.caption, bg: im.bg });
  const fam = c._fam[d.family];
  const dls = [...Object.entries(FILE_LABEL).filter(([k]) => f[k]).map(([k, l]) => ({ label: l, file: f[k] })), ...(d.downloads || [])];
  const coreBadges = [
    d.technology ? `<span class="badge tech" title="${esc(techLabel(d.technology))}">${esc(techShort(d.technology))}</span>` : '',
    d.vdd != null ? `<span class="badge">V<sub>DD</sub> ${fmtV(d.vdd)}</span>` : '',
    r ? `<span class="badge ${r.fallback ? 'warn' : r.higher ? 'good' : 'acc'}" title="${r.fallback ? 'Shown from an earlier stage (fallback)' : r.higher ? 'Shown from a higher-fidelity stage' : 'Active simulation stage'}">${STAGE_LABEL[r.st]}${r.fallback ? ' (fallback)' : r.higher ? ' (higher)' : ''}</span>` : '',
    physOk(d) ? '<span class="badge good" title="DRC and LVS clean">DRC+LVS</span>' : (d.physical && (d.physical.drc === false || d.physical.lvs === false) ? '<span class="badge warn" title="DRC or LVS not yet clean">DRC/LVS pending</span>' : ''),
    vi.robust ? '<span class="badge good" title="Passes generator PVT/MC robustness criterion">PVT-robust</span>' : '',
    d.physical?.area_um2 != null ? `<span class="badge" title="${d.physical.width_um && d.physical.height_um ? `Bounding box ${num(d.physical.width_um, 4)} × ${num(d.physical.height_um, 4)} µm` : 'Silicon area'}">${num(d.physical.area_um2, 3)} µm²</span>` : '',
  ].filter(Boolean).join('');
  const axesChips = Object.entries(d.axes || {}).map(([k, v]) => `<span class="badge acc" title="${esc(c.axes[k]?.label || k)}">${esc(axisLabel(c, k, v))}</span>`).join('');
  const tagChips = (d.tags || []).filter(Boolean).map((t) => `<span class="badge">${esc(t)}</span>`).join('');
  const genBtn = genSourceLink(c);
  const axf = Object.entries(S.f || {}).filter(([, v]) => v);
  let navList = c.designs.filter((x) => (!d.family || x.family === d.family) && (x === d || (passGlobal(c, x) && axf.every(([k, v]) => x.axes?.[k] === v))));
  if (S.sort) navList = sorted(c, navList);
  const idx = navList.indexOf(d);
  const prev = navList[idx - 1], next = navList[idx + 1];

  main.innerHTML = `
    <div class="crumbs"><a href="${tabHref('')}">Home</a> / <a href="${tabHref(c.id)}">${esc(c.name)}</a>${fam ? ` / <a href="${hashFor({ ...S, design: '', fam: fam.id, page: '' })}">${esc(fam.label)}</a>` : ''} / <span class="mono">${esc(d.id)}</span>
      <span class="dnav">${prev ? `<a href="${tabHref(c.id, prev.id)}" title="${esc(prev.title)}">Prev</a>` : ''}
        <select id="djump" title="Jump to another design (follows the global options)">${navList.map((x) => `<option value="${esc(x.id)}" ${x.id === d.id ? 'selected' : ''}>${esc(x.title)}</option>`).join('')}</select>
        ${next ? `<a href="${tabHref(c.id, next.id)}" title="${esc(next.title)}">Next</a>` : ''}</span></div>
    <section class="intro detail-intro">
      <div>
        <div class="eyebrow">${esc(c.name)}${fam ? ` · ${esc(fam.label)}` : ''}</div>
        <h1>${esc(d.title)}</h1>
        <div class="detail-meta"><div class="tags">${coreBadges}${axesChips}${tagChips}</div>${genBtn}</div>
        ${d.na ? `<div class="note muted"><b>Not applicable:</b> ${Blocks.inline(d.na)}</div>` : ''}
        ${d.summary ? `<div class="md detail-summary">${Blocks.md(d.summary)}</div>` : ''}
      </div>
    </section>
    <div id="detail-sections"></div>`;
  $('#djump').onchange = (e) => { location.hash = tabHref(c.id, e.target.value); };

  const box = $('#detail-sections');
  let docBlocks = [];
  if (d.detail) {
    box.innerHTML = '<div class="empty-state">Loading design details…</div>';
    try {
      const doc = await ctx.json(d.detail);
      if (S.design !== d.id) return; // navigated away meanwhile
      docBlocks = doc.blocks || [];
      box.innerHTML = '';
    } catch (e) {
      box.innerHTML = `<div class="note bad">Could not load design details: ${esc(e.message)}</div>`;
    }
  }

  const allBlocks = normalizeDetailBlocks(c, d, docBlocks, figs, dls);
  if (allBlocks.length) await Blocks.render(box, allBlocks, ctx);
}

/* ------------------------------------------------------------------ main */
async function render() {
  cleanupGallery();
  cleanupHomeStory();
  const prevTab = S.tab, prevDesign = S.design, prevPage = S.page;
  const y = window.scrollY;
  S = parseHash();
  if (S.tab === 'about' || S.tab === 'home') {
    const next = hashFor({ ...S, tab: '', design: '', page: '' });
    if (location.hash !== next) history.replaceState(null, '', next);
    S.tab = '';
    S.design = '';
    S.page = '';
  } else if (S.tab === 'overview') {
    const next = hashFor({ ...S, tab: 'hierarchy', design: '', page: '' });
    if (location.hash !== next) history.replaceState(null, '', next);
    S.tab = 'hierarchy';
    S.design = '';
    S.page = '';
  }
  // navigation (another tab / design / page) starts at the top; changing options keeps the position
  const sameView = S.tab === prevTab && S.design === prevDesign && S.page === prevPage;
  if (!sameView) limit = PAGE;
  const cur = CAT.components.find((c) => c.id === S.tab);
  document.title = !S.tab ? 'Analog IC DB'
    : S.tab === 'hierarchy' ? 'Hierarchy · Analog IC DB'
    : S.tab === 'summary' ? 'Summary · Analog IC DB'
    : `${cur ? `${cur.group ? `${cur.group} · ` : ''}${cur.name}` : S.tab} · Analog IC DB`;
  document.body.classList.toggle('home', !S.tab);
  document.body.classList.toggle('hier-page', S.tab === 'hierarchy');
  renderGlobals();
  renderTabs();
  const main = $('#main');
  try {
    if (!S.tab) await renderHome(main);
    else if (S.tab === 'hierarchy') await renderHierarchy(main);
    else if (S.tab === 'summary') await renderSummary(main);
    else await renderComponent(main);
    window.scrollTo(0, sameView ? y : 0);
  } catch (e) {
    console.error(e);
    main.innerHTML = `<div class="empty-state">Failed to load: ${esc(e.message)}</div>`;
  }
}

(async function init() {
  $('#theme').onclick = () => {
    const root = document.documentElement;
    const dark = root.dataset.theme ? root.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
    root.dataset.theme = dark ? 'light' : 'dark';
    try { localStorage.setItem('hub-theme', root.dataset.theme); } catch (e) { /* ignore */ }
    if (CAT) render();   // re-plot charts with the new theme colours
  };
  try { matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { if (CAT && !document.documentElement.dataset.theme) render(); }); } catch (e) { /* old browsers */ }
  try {
    const [cat, hier] = await Promise.all([
      getJSON('data/catalog.json'),
      getJSON('data/hierarchy.json').catch(() => null),
    ]);
    CAT = cat;
    HIER_PRE = hier;
  } catch (e) {
    $('#main').innerHTML = `<div class="empty-state">Could not load data/catalog.json — ${esc(e.message)}</div>`;
    return;
  }
  let built = '';
  try { const b = await getJSON('data/build.json'); built = b.generated; } catch (e) { /* optional */ }
  $('#foot').innerHTML = `Built ${esc((built || CAT.generated || '').replace('T', ' ').replace('Z', ' UTC'))} · ${CAT.components.length} generators ·
    <a href="https://github.com/${esc(CAT.site?.repo || 'aicdb/hub-gemini4')}" target="_blank" rel="noopener">hub source</a> ·
    <a href="https://github.com/${esc(CAT.site?.repo || 'aicdb/hub-gemini4')}/blob/main/BUILDERS.md" target="_blank" rel="noopener">publishing guide</a>`;
  window.addEventListener('hashchange', render);
  render();
})();
