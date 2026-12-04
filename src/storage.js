/* Kufar+ storage layer: chunked chrome.storage.sync with a local mirror, O(1) seller index,
 * backup export/parse/merge. No dependencies. Works in pages, content scripts, popup,
 * Chrome MV3 service worker, Firefox background scripts and Node vm test sandboxes.
 * Exposes globalThis.KufarStorage. */
(() => {
  "use strict";

  const KEY = 'settings';                 // local mirror key (theme.js reads it at document_start)
  const META_KEY = 'kpSyncMeta';          // sync: { v, rev, updatedAt, count, checksum, bytes }
  const CHUNK_PREFIX = 'kpSync_';         // sync: kpSync_0 .. kpSync_{count-1}
  const REV_KEY = 'kpSyncRev';            // local: revision of the mirror
  const STATUS_KEY = 'kpSyncStatus';      // local: last sync status
  const ORIGIN_KEY = 'kpSyncOrigin';      // local: 'local:<rev>' | 'sync:<rev>' (who wrote the mirror)
  const FORMAT_V = 1;

  const LIMITS = Object.freeze({
    ITEM_HARD: 8192,      // chrome QUOTA_BYTES_PER_ITEM
    ITEM_SAFE: 7400,      // our ceiling per key (key + serialized value)
    TOTAL_SAFE: 96000,    // of 102400 QUOTA_BYTES
    MAX_CHUNKS: 450       // of 512 MAX_ITEMS
  });

  // Fields not pushed to sync (legacy, not applied; would only waste quota). Kept in the local mirror.
  const LOCAL_ONLY_FIELDS = new Set(['blockedAds']);
  const SELLER_FIELDS = new Set(['id', 'name', 'note', 'nameSource', 'profileUrl']);
  const HIDDEN_AD_FIELDS = new Set(['adId', 'title', 'sellerId', 'hiddenAt', 'url']);
  const SELLER_NOTE_FIELDS = new Set(['sellerId', 'name', 'note', 'updatedAt']);
  const AD_NOTE_FIELDS = new Set(['adId', 'title', 'sellerId', 'url', 'note', 'updatedAt']);
  const NAME_SOURCE_CODE = {unknown: 0, auto: 1, manual: 2};
  const NAME_SOURCE_BY_CODE = ['unknown', 'auto', 'manual'];

  // ---------- byte accounting ----------
  const encoder = typeof TextEncoder === 'function' ? new TextEncoder() : null;

  function utf8Bytes(str) {
    str = String(str);
    if (encoder) return encoder.encode(str).length;
    let n = 0;
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      if (c < 0x80) n += 1;
      else if (c < 0x800) n += 2;
      else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
        const d = str.charCodeAt(i + 1);
        if (d >= 0xdc00 && d <= 0xdfff) { n += 4; i++; } else n += 3;
      } else n += 3;
    }
    return n;
  }

  // Exactly how Chrome/Firefox count a sync item: key + JSON.stringify(value), in UTF-8 bytes.
  function itemQuotaBytes(key, value) {
    return utf8Bytes(key) + utf8Bytes(JSON.stringify(value));
  }

  // Upper-bound cost (UTF-8 bytes) of one UTF-16 unit / pair inside a JSON string literal.
  function unitCost(code) {
    if (code === 0x22 || code === 0x5c) return 2;
    if (code < 0x20) return (code === 8 || code === 9 || code === 10 || code === 12 || code === 13) ? 2 : 6;
    if (code < 0x80) return 1;
    if (code < 0x800) return 2;
    if (code >= 0xd800 && code <= 0xdfff) return 6; // lone surrogate -> \uXXXX
    return 3;
  }

  // FNV-1a 32-bit over UTF-16 code units.
  function checksum(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  }

  // Reversible swap of " and ' : JSON payloads are full of ", which costs 2 bytes when stored
  // as a string value; ' costs 1. The swap is a bijection, so unswap(swap(s)) === s.
  function swapQuotes(s) {
    return s.replace(/["']/g, ch => (ch === '"' ? "'" : '"'));
  }

  // ---------- compact sync payload ----------
  function defaultProfileUrl(id) {
    return `https://www.kufar.by/user/${encodeURIComponent(id)}`;
  }

  function compactSeller(s) {
    const id = String(s?.id ?? '');
    const row = [
      id,
      String(s?.name ?? ''),
      String(s?.note ?? ''),
      NAME_SOURCE_CODE[s?.nameSource] ?? 0,
      s?.profileUrl && s.profileUrl !== defaultProfileUrl(id) ? String(s.profileUrl) : ''
    ];
    const extra = {};
    let hasExtra = false;
    if (s && typeof s === 'object') {
      for (const k of Object.keys(s)) if (!SELLER_FIELDS.has(k) && s[k] !== undefined) { extra[k] = s[k]; hasExtra = true; }
    }
    if (hasExtra) row.push(extra);
    else while (row.length > 1 && (row[row.length - 1] === '' || row[row.length - 1] === 0)) row.pop();
    return row;
  }

  function expandSeller(row) {
    if (!Array.isArray(row)) return null;
    const id = String(row[0] ?? '');
    const out = {
      id,
      name: String(row[1] ?? ''),
      profileUrl: row[4] ? String(row[4]) : defaultProfileUrl(id),
      note: String(row[2] ?? ''),
      nameSource: NAME_SOURCE_BY_CODE[row[3]] || 'unknown'
    };
    if (row[5] && typeof row[5] === 'object') for (const k of Object.keys(row[5])) if (!SELLER_FIELDS.has(k)) out[k] = row[5][k];
    return out;
  }

  function compactHiddenAd(a) {
    const adId = String(a?.adId ?? a?.id ?? '').trim();
    const ts = Number(a?.hiddenAt);
    const rawUrl = typeof a?.url === 'string' ? a.url.trim() : '';
    const nonDefaultUrl = rawUrl && rawUrl !== defaultAdUrl(adId) ? rawUrl : '';
    const row = [
      adId,
      String(a?.title ?? ''),
      String(a?.sellerId ?? ''),
      Number.isFinite(ts) && ts > 0 ? Math.floor(ts) : 0,
      nonDefaultUrl
    ];
    const extra = {};
    let hasExtra = false;
    if (a && typeof a === 'object') {
      for (const k of Object.keys(a)) if (!HIDDEN_AD_FIELDS.has(k) && k !== 'id' && a[k] !== undefined) { extra[k] = a[k]; hasExtra = true; }
    }
    if (hasExtra) row.push(extra);
    else while (row.length > 1 && (row[row.length - 1] === '' || row[row.length - 1] === 0)) row.pop();
    return row;
  }

  function expandHiddenAd(row) {
    if (!Array.isArray(row)) return null;
    const adId = String(row[0] ?? '').trim();
    if (!adId) return null;
    const ts = Number(row[3]);
    const hasUrlAt4 = typeof row[4] === 'string';
    const url = hasUrlAt4 && row[4].trim() ? row[4].trim() : '';
    const extraObj = hasUrlAt4 ? row[5] : row[4];
    const out = {
      adId,
      title: String(row[1] ?? ''),
      sellerId: String(row[2] ?? ''),
      hiddenAt: Number.isFinite(ts) && ts > 0 ? Math.floor(ts) : 0
    };
    if (url) out.url = url;
    if (extraObj && typeof extraObj === 'object') for (const k of Object.keys(extraObj)) if (!HIDDEN_AD_FIELDS.has(k)) out[k] = extraObj[k];
    return out;
  }

  function defaultAdUrl(adId) {
    return `https://www.kufar.by/item/${encodeURIComponent(adId)}`;
  }

  function compactSellerNote(n) {
    const sellerId = String(n?.sellerId ?? n?.id ?? '').trim();
    const ts = Number(n?.updatedAt);
    const row = [
      sellerId,
      String(n?.name ?? ''),
      String(n?.note ?? ''),
      Number.isFinite(ts) && ts > 0 ? Math.floor(ts) : 0
    ];
    while (row.length > 1 && (row[row.length - 1] === '' || row[row.length - 1] === 0)) row.pop();
    return row;
  }

  function expandSellerNote(row) {
    if (!Array.isArray(row)) return null;
    const sellerId = String(row[0] ?? '').trim();
    const note = String(row[2] ?? '').trim();
    if (!sellerId || !note) return null;
    const ts = Number(row[3]);
    return {
      sellerId,
      name: String(row[1] ?? ''),
      note,
      updatedAt: Number.isFinite(ts) && ts > 0 ? Math.floor(ts) : 0
    };
  }

  function compactAdNote(n) {
    const adId = String(n?.adId ?? n?.id ?? '').trim();
    const ts = Number(n?.updatedAt);
    const url = String(n?.url ?? '');
    const row = [
      adId,
      String(n?.title ?? ''),
      String(n?.sellerId ?? ''),
      url && url !== defaultAdUrl(adId) ? url : '',
      String(n?.note ?? ''),
      Number.isFinite(ts) && ts > 0 ? Math.floor(ts) : 0
    ];
    while (row.length > 1 && (row[row.length - 1] === '' || row[row.length - 1] === 0)) row.pop();
    return row;
  }

  function expandAdNote(row) {
    if (!Array.isArray(row)) return null;
    const adId = String(row[0] ?? '').trim();
    const note = String(row[4] ?? '').trim();
    if (!adId || !note) return null;
    const ts = Number(row[5]);
    return {
      adId,
      title: String(row[1] ?? ''),
      sellerId: String(row[2] ?? ''),
      url: row[3] ? String(row[3]) : defaultAdUrl(adId),
      note,
      updatedAt: Number.isFinite(ts) && ts > 0 ? Math.floor(ts) : 0
    };
  }

  function fallbackCleanPhone(value) {
    return String(value ?? '').replace(/<[^>]*>/g, ' ').replace(/[^\d+\s()-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 32);
  }

  function compactTrustedSeller(t) {
    const id = String(t?.id ?? t?.sellerId ?? '').trim();
    const ts = Number(t?.addedAt);
    const profileUrl = t?.profileUrl && t.profileUrl !== defaultProfileUrl(id) ? String(t.profileUrl) : '';
    const phone = fallbackCleanPhone(t?.phone);
    const row = [
      id,
      String(t?.name ?? ''),
      Number.isFinite(ts) && ts > 0 ? Math.floor(ts) : 0,
      profileUrl,
      phone
    ];
    while (row.length > 1 && (row[row.length - 1] === '' || row[row.length - 1] === 0)) row.pop();
    return row;
  }

  function expandTrustedSeller(row) {
    if (!Array.isArray(row)) return null;
    const id = String(row[0] ?? '').trim();
    if (!id) return null;
    const ts = Number(row[2]);
    return {
      id,
      name: String(row[1] ?? ''),
      profileUrl: row[3] ? String(row[3]) : defaultProfileUrl(id),
      phone: fallbackCleanPhone(row[4]),
      addedAt: Number.isFinite(ts) && ts > 0 ? Math.floor(ts) : 0
    };
  }

  function compactFilterObj(raw) {
    const f = fallbackNormalizeFilters(raw);
    const fl = {};
    if (f.minusWords.length) fl.mw = f.minusWords;
    if (f.plusWords.length) fl.pw = f.plusWords;
    if (f.hideZeroOneByn) fl.z = 1;
    if (f.hideNegotiable) fl.n = 1;
    if (f.hideCompanies) fl.c = 1;
    if (f.hideAds) fl.da = 1;
    if (f.hideVip) fl.vp = 1;
    return Object.keys(fl).length ? fl : null;
  }

  function expandFilterObj(fl) {
    return fallbackNormalizeFilters({
      minusWords: Array.isArray(fl?.mw) ? fl.mw : [],
      plusWords: Array.isArray(fl?.pw) ? fl.pw : [],
      hideZeroOneByn: fl?.z === 1 || fl?.z === true,
      hideNegotiable: fl?.n === 1 || fl?.n === true,
      hideCompanies: fl?.c === 1 || fl?.c === true,
      hideAds: fl?.da === 1 || fl?.da === true,
      hideVip: fl?.vp === 1 || fl?.vp === true
    });
  }

  function toCompact(settings) {
    const src = settings && typeof settings === 'object' ? settings : {};
    const c = {
      e: src.enabled === false ? 0 : 1,
      t: String(src.siteTheme ?? 'light'),
      s: (Array.isArray(src.blockedSellers) ? src.blockedSellers : []).map(compactSeller)
    };
    if ('showHiddenCards' in src) c.h = src.showHiddenCards ? 1 : 0;
    if ('hiddenDisplayMode' in src) c.hm = src.hiddenDisplayMode === 'collapse' ? 1 : 0;
    if (src.dimSeenAds === false) c.ds = 0;
    if (src.trackPriceChanges === false) c.tp = 0;
    if (src.showPriceStatsBar === false) c.ps = 0;
    if (src.showDealBadge === false) c.db = 0;
    if (src.showDealScore === false) c.sc = 0;
    if (src.showRepostBadge === false) c.rb = 0;
    if (src.showSellerSignal === false) c.ss = 0;
    if (src.showSubdomainMetrics === false) c.sm = 0;
    if (src.unifiedFilters === true) c.uf = 1;
    if (Array.isArray(src.hiddenAds) && src.hiddenAds.length) {
      c.ha = src.hiddenAds.map(compactHiddenAd).filter(r => r[0]);
    }
    if (Array.isArray(src.sellerNotes) && src.sellerNotes.length) {
      c.sn = src.sellerNotes.map(compactSellerNote).filter(r => r[0] && r[2]);
    }
    if (Array.isArray(src.adNotes) && src.adNotes.length) {
      c.an = src.adNotes.map(compactAdNote).filter(r => r[0] && r[4]);
    }
    if (Array.isArray(src.trustedSellers) && src.trustedSellers.length) {
      c.ts = src.trustedSellers.map(compactTrustedSeller).filter(r => r[0]);
    }
    const profiles = fallbackNormalizeFilterProfiles(src.filterProfiles, src.filters);
    const fp = {};
    const g = compactFilterObj(profiles.general);
    const a = compactFilterObj(profiles.auto);
    const r = compactFilterObj(profiles.re);
    if (g) fp.g = g;
    if (a) fp.a = a;
    if (r) fp.r = r;
    if (Object.keys(fp).length) c.fp = fp;
    const x = {};
    let hasX = false;
    for (const k of Object.keys(src)) {
      if (['enabled', 'siteTheme', 'blockedSellers', 'trustedSellers', 'showHiddenCards', 'hiddenDisplayMode', 'hiddenAds', 'sellerNotes', 'adNotes', 'filters', 'filterProfiles', 'dimSeenAds', 'trackPriceChanges', 'showPriceStatsBar', 'showDealBadge', 'showDealScore', 'showRepostBadge', 'showSellerSignal', 'showSubdomainMetrics', 'unifiedFilters'].includes(k) || LOCAL_ONLY_FIELDS.has(k)) continue;
      if (src[k] === undefined || typeof src[k] === 'function') continue;
      x[k] = src[k]; hasX = true;
    }
    if (hasX) c.x = x;
    return c;
  }

  function fromCompact(c) {
    if (!c || typeof c !== 'object' || !Array.isArray(c.s)) throw new Error('bad payload');
    const out = {};
    if (c.x && typeof c.x === 'object') Object.assign(out, c.x);
    out.enabled = c.e !== 0;
    out.siteTheme = String(c.t ?? 'light');
    if ('h' in c) out.showHiddenCards = !!c.h;
    out.hiddenDisplayMode = c.hm === 1 || c.hm === 'collapse' ? 'collapse' : 'remove';
    out.dimSeenAds = c.ds !== 0 && c.ds !== false;
    out.trackPriceChanges = c.tp !== 0 && c.tp !== false;
    out.showPriceStatsBar = c.ps !== 0 && c.ps !== false;
    out.showDealBadge = c.db !== 0 && c.db !== false;
    out.showDealScore = c.sc !== 0 && c.sc !== false;
    out.showRepostBadge = c.rb !== 0 && c.rb !== false;
    out.showSellerSignal = c.ss !== 0 && c.ss !== false;
    out.showSubdomainMetrics = c.sm !== 0 && c.sm !== false;
    out.unifiedFilters = c.uf === 1 || c.uf === true;
    const general = expandFilterObj(c.fp?.g || c.fl);
    const auto = expandFilterObj(c.fp?.a);
    const re = expandFilterObj(c.fp?.r);
    out.filterProfiles = {general, auto, re};
    out.filters = {...general, minusWords: [...general.minusWords], plusWords: [...general.plusWords]};
    out.blockedSellers = c.s.map(expandSeller).filter(Boolean);
    out.trustedSellers = Array.isArray(c.ts) ? c.ts.map(expandTrustedSeller).filter(Boolean) : [];
    out.hiddenAds = Array.isArray(c.ha) ? c.ha.map(expandHiddenAd).filter(Boolean) : [];
    out.sellerNotes = Array.isArray(c.sn) ? c.sn.map(expandSellerNote).filter(Boolean) : [];
    out.adNotes = Array.isArray(c.an) ? c.an.map(expandAdNote).filter(Boolean) : [];
    return out;
  }

  function chunkKey(i) { return CHUNK_PREFIX + i; }
  function isChunkKey(k) { return typeof k === 'string' && k.startsWith(CHUNK_PREFIX) && /^\d+$/.test(k.slice(CHUNK_PREFIX.length)); }

  // Split a string into pieces so that each stored item (key + JSON string literal) <= ITEM_SAFE.
  // Never splits a UTF-16 surrogate pair.
  function splitToPieces(str) {
    const pieces = [];
    let start = 0;
    let i = 0;
    while (start < str.length || pieces.length === 0) {
      const budget = LIMITS.ITEM_SAFE - utf8Bytes(chunkKey(pieces.length)) - 2; // 2 = surrounding quotes
      let used = 0;
      i = start;
      while (i < str.length) {
        const c = str.charCodeAt(i);
        let step = 1, cost;
        if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
          const d = str.charCodeAt(i + 1);
          if (d >= 0xdc00 && d <= 0xdfff) { step = 2; cost = 4; } else cost = 6;
        } else cost = unitCost(c);
        if (used + cost > budget) break;
        used += cost; i += step;
      }
      if (i === start && start < str.length) throw new Error('piece budget too small');
      pieces.push(str.slice(start, i));
      start = i;
      if (start >= str.length) break;
    }
    return pieces;
  }

  /**
   * packToChunks(settings, {rev, updatedAt}) ->
   *   { items: {kpSyncMeta, kpSync_0..}, meta, count, totalBytes, maxItemBytes, fits, reason }
   * `fits` is false (reason 'quota') when totals exceed the safe sync budget.
   */
  function packToChunks(settingsObj, opts = {}) {
    const payload = JSON.stringify(toCompact(settingsObj));
    const sum = checksum(payload);
    const pieces = splitToPieces(swapQuotes(payload));
    const items = {};
    let chunkBytes = 0, maxItemBytes = 0;
    pieces.forEach((p, i) => {
      const k = chunkKey(i);
      items[k] = p;
      const b = itemQuotaBytes(k, p);
      if (b > LIMITS.ITEM_SAFE) throw new Error('chunk over limit');
      chunkBytes += b;
      if (b > maxItemBytes) maxItemBytes = b;
    });
    const meta = {
      v: FORMAT_V,
      rev: Number(opts.rev) || 0,
      updatedAt: Number(opts.updatedAt) || Date.now(),
      count: pieces.length,
      checksum: sum,
      bytes: 0
    };
    // bytes = total sync usage incl. meta itself; 2 passes stabilise the self-referential width.
    meta.bytes = chunkBytes + itemQuotaBytes(META_KEY, meta);
    meta.bytes = chunkBytes + itemQuotaBytes(META_KEY, meta);
    items[META_KEY] = meta;
    const totalBytes = meta.bytes;
    const fits = totalBytes <= LIMITS.TOTAL_SAFE && pieces.length <= LIMITS.MAX_CHUNKS;
    return {items, meta, count: pieces.length, totalBytes, maxItemBytes, fits, reason: fits ? null : 'quota'};
  }

  /**
   * unpackFromChunks(rawMap) -> { ok: true, settings, meta } |
   *   { ok: false, reason: 'empty' | 'overflow' | 'incomplete' | 'checksum' | 'corrupt', meta }
   * `settings` is not normalized (pass it through your normalizeFn).
   */
  function unpackFromChunks(rawMap) {
    const raw = rawMap && typeof rawMap === 'object' ? rawMap : {};
    const meta = raw[META_KEY];
    if (!meta || typeof meta !== 'object') return {ok: false, reason: 'empty', meta: null};
    if (meta.overflow) return {ok: false, reason: 'overflow', meta};
    const count = Number(meta.count);
    if (meta.v !== FORMAT_V || !Number.isInteger(count) || count < 1 || count > 512) return {ok: false, reason: 'corrupt', meta};
    const parts = new Array(count);
    for (let i = 0; i < count; i++) {
      const p = raw[chunkKey(i)];
      if (typeof p !== 'string') return {ok: false, reason: 'incomplete', meta};
      parts[i] = p;
    }
    const payload = swapQuotes(parts.join(''));
    if (checksum(payload) !== meta.checksum) return {ok: false, reason: 'checksum', meta};
    try {
      return {ok: true, settings: fromCompact(JSON.parse(payload)), meta};
    } catch {
      return {ok: false, reason: 'corrupt', meta};
    }
  }

  // ---------- chrome.storage wrappers (callback + Promise, lastError-safe) ----------
  function toError(e) {
    if (e instanceof Error) return e;
    return new Error(String(e?.message ?? e ?? 'storage error'));
  }

  function call(area, method, ...args) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (err, val) => {
        if (settled) return;
        settled = true;
        if (err) reject(toError(err)); else resolve(val);
      };
      try {
        const ret = area[method](...args, val => {
          let le;
          try { le = globalThis.chrome?.runtime?.lastError; } catch { le = null; }
          if (le) done(le); else done(null, val);
        });
        if (ret && typeof ret.then === 'function') ret.then(v => done(null, v), e => done(e || new Error('storage error')));
      } catch (e) { done(e); }
    });
  }

  function localArea() {
    const a = globalThis.chrome?.storage?.local;
    if (!a) throw new Error('chrome.storage.local unavailable');
    return a;
  }
  function syncArea() {
    try { return globalThis.chrome?.storage?.sync || null; } catch { return null; }
  }

  const localGet = keys => call(localArea(), 'get', keys).then(r => r || {});
  const localSet = obj => call(localArea(), 'set', obj);
  const syncGetAll = () => call(syncArea(), 'get', null).then(r => r || {});
  const syncSet = obj => call(syncArea(), 'set', obj);
  const syncRemove = keys => call(syncArea(), 'remove', keys);

  function isQuotaError(e) {
    return /quota|QUOTA_BYTES|MAX_ITEMS|MAX_WRITE/i.test(String(e?.message ?? e ?? ''));
  }

  // Serialize writes within one context (popup/content/background each have their own queue).
  let queueTail = Promise.resolve();
  function enqueue(task) {
    const run = queueTail.then(task, task);
    queueTail = run.catch(() => {});
    return run;
  }

  function fallbackNormalizeHiddenAds(list) {
    const seen = new Set();
    const out = [];
    for (const item of Array.isArray(list) ? list : []) {
      const raw = (typeof item === 'string' || typeof item === 'number') ? {adId: String(item)} : item;
      if (!raw || typeof raw !== 'object') continue;
      const adId = String(raw.adId ?? raw.id ?? '').trim();
      if (!/^\d{4,16}$/.test(adId) || seen.has(adId)) continue;
      seen.add(adId);
      const ts = Number(raw.hiddenAt);
      const title = String(raw.title ?? '').replace(/<[^>]*>/g, ' ').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 160);
      const sellerRaw = String(raw.sellerId ?? '').trim();
      const sellerId = /^[a-z\d:_-]{1,120}$/i.test(sellerRaw) ? sellerRaw : '';
      const entry = {adId, title, sellerId, hiddenAt: Number.isFinite(ts) && ts > 0 ? Math.floor(ts) : 0};
      if (typeof raw.url === 'string' && raw.url.trim()) entry.url = fallbackCleanAdUrl(raw.url, adId);
      out.push(entry);
      if (out.length >= 1500) break;
    }
    return out;
  }

  function fallbackCleanNote(value) {
    return String(value ?? '').replace(/<[^>]*>/g, ' ').replace(/[<>]/g, '').replace(/\r\n?/g, '\n').replace(/[^\S\n]+/g, ' ').trim().slice(0, 1000);
  }

  function fallbackCleanAdUrl(value, adId) {
    if (value) {
      try {
        const u = new URL(String(value).trim());
        const h = u.hostname.toLowerCase();
        if (u.protocol === 'https:' && (h === 'kufar.by' || h.endsWith('.kufar.by'))) {
          const m = u.pathname.match(/^\/(item|vi)\/(?:[^/?#]+\/)*(\d{4,16})(?:\/|$)/);
          if (m) return `https://${h}${u.pathname.replace(/\/$/, '')}`;
        }
      } catch { /* fallback below */ }
    }
    return defaultAdUrl(adId);
  }

  function fallbackNormalizeSellerNotes(list) {
    const seen = new Set();
    const out = [];
    for (const raw of Array.isArray(list) ? list : []) {
      if (!raw || typeof raw !== 'object') continue;
      const sellerId = String(raw.sellerId ?? raw.id ?? '').trim();
      const note = fallbackCleanNote(raw.note);
      if (!/^[a-z\d:_-]{1,120}$/i.test(sellerId) || !note || seen.has(sellerId)) continue;
      seen.add(sellerId);
      const ts = Number(raw.updatedAt);
      const name = String(raw.name ?? '').replace(/<[^>]*>/g, ' ').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 100);
      out.push({sellerId, name, note, updatedAt: Number.isFinite(ts) && ts > 0 ? Math.floor(ts) : 0});
      if (out.length >= 1500) break;
    }
    return out;
  }

  function fallbackNormalizeAdNotes(list) {
    const seen = new Set();
    const out = [];
    for (const raw of Array.isArray(list) ? list : []) {
      if (!raw || typeof raw !== 'object') continue;
      const adId = String(raw.adId ?? raw.id ?? '').trim();
      const note = fallbackCleanNote(raw.note);
      if (!/^\d{4,16}$/.test(adId) || !note || seen.has(adId)) continue;
      seen.add(adId);
      const ts = Number(raw.updatedAt);
      const title = String(raw.title ?? '').replace(/<[^>]*>/g, ' ').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 160);
      const sellerRaw = String(raw.sellerId ?? '').trim();
      const sellerId = /^[a-z\d:_-]{1,120}$/i.test(sellerRaw) ? sellerRaw : '';
      out.push({adId, title, sellerId, url: fallbackCleanAdUrl(raw.url, adId), note, updatedAt: Number.isFinite(ts) && ts > 0 ? Math.floor(ts) : 0});
      if (out.length >= 1500) break;
    }
    return out;
  }

  function fallbackNormalizeWordList(rawList) {
    const seen = new Set();
    const out = [];
    for (const item of Array.isArray(rawList) ? rawList : []) {
      const cleaned = String(item ?? '')
        .replace(/<[^>]*>/g, ' ')
        .replace(/[<>]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .toLocaleLowerCase('ru-RU')
        .slice(0, 60)
        .trim();
      if (!cleaned || seen.has(cleaned)) continue;
      seen.add(cleaned);
      out.push(cleaned);
      if (out.length >= 100) break;
    }
    return out;
  }

  function fallbackNormalizeFilters(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    return {
      minusWords: fallbackNormalizeWordList(src.minusWords),
      plusWords: fallbackNormalizeWordList(src.plusWords),
      hideZeroOneByn: src.hideZeroOneByn === true,
      hideNegotiable: src.hideNegotiable === true,
      hideCompanies: src.hideCompanies === true,
      hideAds: src.hideAds === true,
      hideVip: src.hideVip === true
    };
  }

  function fallbackNormalizeFilterProfiles(rawProfiles, rawLegacyFilters) {
    const fp = rawProfiles && typeof rawProfiles === 'object' ? rawProfiles : null;
    const generalSrc = (fp && fp.general && typeof fp.general === 'object') ? fp.general : rawLegacyFilters;
    return {
      general: fallbackNormalizeFilters(generalSrc),
      auto: fallbackNormalizeFilters(fp?.auto),
      re: fallbackNormalizeFilters(fp?.re)
    };
  }

  function fallbackNormalizeTrustedSellers(list, blockedIds = new Set()) {
    const seen = new Set();
    const out = [];
    for (const item of Array.isArray(list) ? list : []) {
      const raw = (typeof item === 'string' || typeof item === 'number') ? {id: String(item)} : item;
      if (!raw || typeof raw !== 'object') continue;
      const id = String(raw.id ?? raw.sellerId ?? '').trim();
      if (!/^[a-z\d:_-]{1,120}$/i.test(id) || blockedIds.has(id) || seen.has(id)) continue;
      seen.add(id);
      const ts = Number(raw.addedAt);
      const name = String(raw.name ?? '').replace(/<[^>]*>/g, ' ').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 100);
      const profileUrl = typeof raw.profileUrl === 'string' && raw.profileUrl.trim() ? raw.profileUrl.trim() : defaultProfileUrl(id);
      const phone = fallbackCleanPhone(raw.phone);
      out.push({id, name, profileUrl, phone, addedAt: Number.isFinite(ts) && ts > 0 ? Math.floor(ts) : 0});
      if (out.length >= 500) break;
    }
    return out;
  }

  function hasActiveFilters(filters) {
    const f = fallbackNormalizeFilters(filters);
    return f.minusWords.length > 0 || f.plusWords.length > 0 || f.hideZeroOneByn || f.hideNegotiable || f.hideCompanies || f.hideAds || f.hideVip;
  }

  function hasAnyActiveProfile(s) {
    const fp = fallbackNormalizeFilterProfiles(s?.filterProfiles, s?.filters);
    return hasActiveFilters(fp.general) || hasActiveFilters(fp.auto) || hasActiveFilters(fp.re);
  }

  function pickNorm(normalizeFn) {
    if (typeof normalizeFn === 'function') return normalizeFn;
    const shared = globalThis.KufarPlus?.sanitize;
    if (typeof shared === 'function') return shared;
    return x => {
      const fp = fallbackNormalizeFilterProfiles(x?.filterProfiles, x?.filters);
      const blocked = Array.isArray(x?.blockedSellers) ? x.blockedSellers : [];
      const blockedIds = new Set(blocked.map(s => String(s?.id ?? '')).filter(Boolean));
      return {
        enabled: true,
        siteTheme: 'light',
        showHiddenCards: false,
        hiddenDisplayMode: 'remove',
        dimSeenAds: true,
        trackPriceChanges: true,
        showPriceStatsBar: true,
        showDealBadge: true,
        showDealScore: true,
        showRepostBadge: true,
        showSellerSignal: true,
        showSubdomainMetrics: true,
        unifiedFilters: false,
        filters: {...fp.general, minusWords: [...fp.general.minusWords], plusWords: [...fp.general.plusWords]},
        filterProfiles: fp,
        blockedSellers: blocked,
        trustedSellers: [],
        hiddenAds: [],
        sellerNotes: [],
        adNotes: [],
        blockedAds: [],
        ...(x || {}),
        hiddenDisplayMode: x?.hiddenDisplayMode === 'collapse' ? 'collapse' : 'remove',
        dimSeenAds: x?.dimSeenAds !== false,
        trackPriceChanges: x?.trackPriceChanges !== false,
        showPriceStatsBar: x?.showPriceStatsBar !== false,
        showDealBadge: x?.showDealBadge !== false,
        showDealScore: typeof x?.analytics?.showDealScore === 'boolean' ? x.analytics.showDealScore : x?.showDealScore !== false,
        showRepostBadge: x?.showRepostBadge !== false,
        showSellerSignal: x?.showSellerSignal !== false,
        showSubdomainMetrics: x?.showSubdomainMetrics !== false,
        unifiedFilters: x?.unifiedFilters === true,
        filters: {...fp.general, minusWords: [...fp.general.minusWords], plusWords: [...fp.general.plusWords]},
        filterProfiles: fp,
        trustedSellers: fallbackNormalizeTrustedSellers(x?.trustedSellers, blockedIds),
        hiddenAds: fallbackNormalizeHiddenAds(x?.hiddenAds),
        sellerNotes: fallbackNormalizeSellerNotes(x?.sellerNotes),
        adNotes: fallbackNormalizeAdNotes(x?.adNotes)
      };
    };
  }

  function sellerCount(s) { return Array.isArray(s?.blockedSellers) ? s.blockedSellers.length : 0; }
  function trustedCount(s) { return Array.isArray(s?.trustedSellers) ? s.trustedSellers.length : 0; }
  function hiddenAdCount(s) { return Array.isArray(s?.hiddenAds) ? s.hiddenAds.length : 0; }
  function noteCount(s) {
    return (Array.isArray(s?.sellerNotes) ? s.sellerNotes.length : 0) + (Array.isArray(s?.adNotes) ? s.adNotes.length : 0);
  }

  function hasUserData(s) {
    return sellerCount(s) > 0 || trustedCount(s) > 0 || hiddenAdCount(s) > 0 || noteCount(s) > 0 || hasAnyActiveProfile(s) || (s && (
      (s.siteTheme && s.siteTheme !== 'light') ||
      s.enabled === false ||
      s.showHiddenCards === true ||
      s.dimSeenAds === false || s.trackPriceChanges === false || s.showPriceStatsBar === false ||
      s.showDealBadge === false || s.showDealScore === false || s.showRepostBadge === false || s.showSellerSignal === false || s.showSubdomainMetrics === false ||
      s.unifiedFilters === true ||
      s.hiddenDisplayMode === 'collapse'
    ));
  }

  function fallbackStatus(reason, totalBytes, settings) {
    return {mode: 'local_fallback', reason, updatedAt: Date.now(), totalBytes: Number(totalBytes) || 0, sellerCount: sellerCount(settings)};
  }

  // ---------- save ----------
  async function doSave(settings, norm) {
    const safe = norm(settings);
    const localState = await localGet([REV_KEY]);
    let rev = Number(localState[REV_KEY]) || 0;
    const area = syncArea();
    let rawSync = null, readErr = null;
    if (area) {
      try {
        rawSync = await syncGetAll();
        rev = Math.max(rev, Number(rawSync[META_KEY]?.rev) || 0);
      } catch (e) { readErr = e; }
    }
    rev += 1;
    const updatedAt = Date.now();

    // Local mirror first: data is safe regardless of what sync does next.
    await localSet({[KEY]: safe, [REV_KEY]: rev, [ORIGIN_KEY]: 'local:' + rev});

    let status;
    if (!area) {
      status = fallbackStatus('unavailable', 0, safe);
    } else if (readErr) {
      status = fallbackStatus(isQuotaError(readErr) ? 'quota' : 'error', 0, safe);
    } else {
      let pack = null;
      try { pack = packToChunks(safe, {rev, updatedAt}); } catch { pack = null; }
      const oldChunkKeys = Object.keys(rawSync).filter(isChunkKey);
      if (!pack || !pack.fits) {
        // Too big for sync: mark it so other devices don't treat sync as empty, free the quota.
        try {
          await syncSet({[META_KEY]: {v: FORMAT_V, rev, updatedAt, count: 0, checksum: '', bytes: 0, overflow: true}});
          if (oldChunkKeys.length) await syncRemove(oldChunkKeys);
        } catch { /* best effort; data is already in the local mirror */ }
        status = fallbackStatus('quota', pack ? pack.totalBytes : 0, safe);
      } else {
        try {
          await syncSet(pack.items);
          const stale = oldChunkKeys.filter(k => !(k in pack.items));
          if (stale.length) { try { await syncRemove(stale); } catch { /* retried on next save */ } }
          status = {mode: 'sync', updatedAt, totalBytes: pack.totalBytes, chunkCount: pack.count, sellerCount: sellerCount(safe)};
        } catch (e) {
          status = fallbackStatus(isQuotaError(e) ? 'quota' : 'error', pack.totalBytes, safe);
        }
      }
    }
    try { await localSet({[STATUS_KEY]: status}); } catch { /* status is informational */ }
    return {settings: safe, status, rev};
  }

  /** save(settings, normalizeFn) -> Promise<{settings, status, rev}>. Rejects only if storage.local fails. */
  function save(settings, normalizeFn) {
    const norm = pickNorm(normalizeFn);
    return enqueue(() => doSave(settings, norm));
  }

  // ---------- load ----------
  async function applyRemoteToLocal(settings, meta) {
    await localSet({
      [KEY]: settings,
      [REV_KEY]: Number(meta.rev) || 0,
      [ORIGIN_KEY]: 'sync:' + (Number(meta.rev) || 0),
      [STATUS_KEY]: {mode: 'sync', updatedAt: Number(meta.updatedAt) || Date.now(), totalBytes: Number(meta.bytes) || 0,
        chunkCount: Number(meta.count) || 0, sellerCount: sellerCount(settings)}
    });
  }

  async function doLoad(norm) {
    const local = await localGet([KEY, REV_KEY]);
    const hasLocal = !!local[KEY] && typeof local[KEY] === 'object';
    const localSettings = norm({...(local[KEY] || {})});
    const localRev = Number(local[REV_KEY]) || 0;

    if (!syncArea()) {
      try { await localSet({[STATUS_KEY]: fallbackStatus('unavailable', 0, localSettings)}); } catch { /* ignore */ }
      return localSettings;
    }
    let raw;
    try { raw = await syncGetAll(); } catch (e) {
      try { await localSet({[STATUS_KEY]: fallbackStatus(isQuotaError(e) ? 'quota' : 'error', 0, localSettings)}); } catch { /* ignore */ }
      return localSettings;
    }
    const remote = unpackFromChunks(raw);

    if (remote.ok) {
      const remoteRev = Number(remote.meta.rev) || 0;
      if (remoteRev > localRev) {
        const remoteBased = norm({...localSettings, ...remote.settings});
        if (!localRev && hasLocal && hasUserData(localSettings)) {
          // First sync on a device that already had v2.1.6 data: union, never drop local sellers/notes.
          const merged = mergeBackup(remoteBased, localSettings, norm).settings;
          return (await doSave(merged, norm)).settings;
        }
        await applyRemoteToLocal(remoteBased, remote.meta);
        return remoteBased;
      }
      if (localRev > remoteRev) return (await doSave(localSettings, norm)).settings; // local is newer (e.g. offline edits)
      return localSettings;
    }
    if (remote.reason === 'empty') {
      // Migration from v2.1.6 (or a fresh account): push local data up, do not overwrite it.
      if (hasLocal || localRev) return (await doSave(localSettings, norm)).settings;
      return localSettings;
    }
    if (remote.reason === 'overflow' && localRev > (Number(remote.meta?.rev) || 0)) {
      // Our newer local copy may fit again (e.g. sellers were removed).
      return (await doSave(localSettings, norm)).settings;
    }
    // incomplete / checksum / corrupt: sync still in flight or damaged -> keep local mirror untouched.
    return localSettings;
  }

  /** load(normalizeFn) -> Promise<settings>. Reconciles local mirror with sync; never rejects on sync errors. */
  function load(normalizeFn) {
    const norm = pickNorm(normalizeFn);
    return enqueue(() => doLoad(norm));
  }

  /** getStatus() -> Promise<kpSyncStatus | null> */
  function getStatus() {
    return localGet([STATUS_KEY]).then(r => r[STATUS_KEY] || null, () => null);
  }

  // ---------- change watching ----------
  /**
   * watchChanges(normalizeFn, callback) -> unsubscribe()
   * callback(settings, {source: 'local' | 'sync', rev}) fires whenever the local mirror changes.
   * Fresh complete sync data (rev > local kpSyncRev) is pulled into the mirror automatically;
   * mirror writes never write back to sync, so there is no ping-pong loop.
   */
  function watchChanges(normalizeFn, callback) {
    const norm = pickNorm(normalizeFn);
    const onChanged = globalThis.chrome?.storage?.onChanged;
    if (!onChanged || typeof onChanged.addListener !== 'function') return () => {};
    let timer = null;
    let disposed = false;

    const pull = () => enqueue(async () => {
      if (disposed || !syncArea()) return;
      const remote = unpackFromChunks(await syncGetAll());
      if (!remote.ok) return; // partial delivery: a later onChanged will retry
      const local = await localGet([KEY, REV_KEY]);
      const localRev = Number(local[REV_KEY]) || 0;
      if ((Number(remote.meta.rev) || 0) <= localRev) return; // our own write or already applied
      const merged = norm({...norm({...(local[KEY] || {})}), ...remote.settings});
      await applyRemoteToLocal(merged, remote.meta);
    }).catch(e => { try { console.debug('[Kufar+] sync pull skipped:', String(e?.message || e)); } catch { /* ignore */ } });

    const listener = (changes, areaName) => {
      if (disposed || !changes) return;
      if (areaName === 'local' && changes[KEY]) {
        const origin = String(changes[ORIGIN_KEY]?.newValue || '');
        const rev = Number(changes[REV_KEY]?.newValue) || null;
        let value;
        try { value = norm({...(changes[KEY].newValue || {})}); } catch { return; }
        try { callback(value, {source: origin.startsWith('sync:') ? 'sync' : 'local', rev}); }
        catch (e) { try { console.debug('[Kufar+] watch callback failed:', String(e?.message || e)); } catch { /* ignore */ } }
      } else if (areaName === 'sync' && Object.keys(changes).some(k => k === META_KEY || isChunkKey(k))) {
        clearTimeout(timer);
        timer = setTimeout(pull, 250); // let all chunks of one write arrive
      }
    };
    onChanged.addListener(listener);
    return () => {
      disposed = true;
      clearTimeout(timer);
      try { onChanged.removeListener(listener); } catch { /* ignore */ }
    };
  }

  // ---------- O(1) seller & hidden-ad indexes ----------
  function buildSellerIndex(blockedSellers) {
    const byId = new Map();
    for (const s of Array.isArray(blockedSellers) ? blockedSellers : []) {
      if (!s || s.id === undefined || s.id === null || s.id === '') continue;
      const id = String(s.id);
      if (!byId.has(id)) byId.set(id, s);
    }
    const idSet = new Set(byId.keys());
    return {
      idSet,
      byId,
      has: id => id !== undefined && id !== null && idSet.has(String(id)),
      get: id => (id === undefined || id === null ? undefined : byId.get(String(id))),
      get size() { return idSet.size; }
    };
  }

  function buildAdIndex(hiddenAds) {
    const byId = new Map();
    for (const a of Array.isArray(hiddenAds) ? hiddenAds : []) {
      if (a === undefined || a === null) continue;
      const rawId = typeof a === 'object' ? (a.adId ?? a.id) : a;
      if (rawId === undefined || rawId === null || rawId === '') continue;
      const adId = String(rawId).trim();
      if (!adId || byId.has(adId)) continue;
      byId.set(adId, typeof a === 'object' ? a : {adId, title: '', sellerId: '', hiddenAt: 0});
    }
    const idSet = new Set(byId.keys());
    return {
      idSet,
      byId,
      has: adId => adId !== undefined && adId !== null && idSet.has(String(adId)),
      get: adId => (adId === undefined || adId === null ? undefined : byId.get(String(adId))),
      get size() { return idSet.size; }
    };
  }

  function buildNoteIndexes(sellerNotes, adNotes) {
    const sellerNoteById = new Map();
    for (const n of Array.isArray(sellerNotes) ? sellerNotes : []) {
      if (!n || typeof n !== 'object') continue;
      const id = String(n.sellerId ?? n.id ?? '').trim();
      if (!id || !String(n.note ?? '').trim() || sellerNoteById.has(id)) continue;
      sellerNoteById.set(id, n);
    }
    const adNoteById = new Map();
    for (const n of Array.isArray(adNotes) ? adNotes : []) {
      if (!n || typeof n !== 'object') continue;
      const id = String(n.adId ?? n.id ?? '').trim();
      if (!id || !String(n.note ?? '').trim() || adNoteById.has(id)) continue;
      adNoteById.set(id, n);
    }
    return {
      sellerNoteById,
      adNoteById,
      getSellerNote: id => (id === undefined || id === null ? undefined : sellerNoteById.get(String(id))),
      getAdNote: adId => (adId === undefined || adId === null ? undefined : adNoteById.get(String(adId)))
    };
  }

  function buildTrustedIndex(trustedSellers) {
    return buildSellerIndex(trustedSellers);
  }

  // ---------- backup ----------
  const BACKUP_APP = 'Kufar+';
  const BACKUP_FORMAT = 2;
  const MAX_BACKUP_CHARS = 5 * 1024 * 1024;

  function exportBackup(settings, normalizeFn) {
    const s = pickNorm(normalizeFn)(settings || {});
    const showHidden = s.showHiddenCards ?? settings?.showHiddenCards;
    const hiddenDisplayMode = (s.hiddenDisplayMode ?? settings?.hiddenDisplayMode) === 'collapse' ? 'collapse' : 'remove';
    const hiddenAds = Array.isArray(s.hiddenAds) ? s.hiddenAds : fallbackNormalizeHiddenAds(settings?.hiddenAds);
    const sellerNotes = Array.isArray(s.sellerNotes) ? s.sellerNotes : fallbackNormalizeSellerNotes(settings?.sellerNotes);
    const adNotes = Array.isArray(s.adNotes) ? s.adNotes : fallbackNormalizeAdNotes(settings?.adNotes);
    const filterProfiles = fallbackNormalizeFilterProfiles(s.filterProfiles ?? settings?.filterProfiles, s.filters ?? settings?.filters);
    const filters = {
      ...filterProfiles.general,
      minusWords: [...filterProfiles.general.minusWords],
      plusWords: [...filterProfiles.general.plusWords]
    };
    const blockedArr = Array.isArray(s.blockedSellers) ? s.blockedSellers : [];
    const blockedIds = new Set(blockedArr.map(x => String(x?.id ?? '')).filter(Boolean));
    const trustedSellers = Array.isArray(s.trustedSellers)
      ? s.trustedSellers
      : fallbackNormalizeTrustedSellers(settings?.trustedSellers, blockedIds);
    return {
      app: BACKUP_APP,
      formatVersion: BACKUP_FORMAT,
      exportedAt: new Date().toISOString(),
      settings: {
        enabled: s.enabled !== false,
        siteTheme: s.siteTheme,
        showHiddenCards: !!showHidden,
        hiddenDisplayMode,
        dimSeenAds: (s.dimSeenAds ?? settings?.dimSeenAds) !== false,
        trackPriceChanges: (s.trackPriceChanges ?? settings?.trackPriceChanges) !== false,
        showPriceStatsBar: (s.showPriceStatsBar ?? settings?.showPriceStatsBar) !== false,
        showDealBadge: (s.showDealBadge ?? settings?.showDealBadge) !== false,
        showDealScore: (s.showDealScore ?? settings?.showDealScore) !== false,
        showRepostBadge: (s.showRepostBadge ?? settings?.showRepostBadge) !== false,
        showSellerSignal: (s.showSellerSignal ?? settings?.showSellerSignal) !== false,
        showSubdomainMetrics: (s.showSubdomainMetrics ?? settings?.showSubdomainMetrics) !== false,
        unifiedFilters: (s.unifiedFilters ?? settings?.unifiedFilters) === true,
        filters,
        filterProfiles,
        blockedSellers: blockedArr.map(x => ({...x})),
        trustedSellers: trustedSellers.map(x => ({...x})),
        hiddenAds: hiddenAds.map(x => ({...x})),
        sellerNotes: sellerNotes.map(x => ({...x})),
        adNotes: adNotes.map(x => ({...x}))
      }
    };
  }

  const BACKUP_ERRORS = Object.freeze({
    empty: 'Файл пустой. Выберите файл резервной копии Kufar+.',
    tooBig: 'Файл слишком большой для резервной копии Kufar+.',
    unreadable: 'Не удалось прочитать файл: он повреждён или это не резервная копия Kufar+.',
    foreign: 'В файле нет списка скрытых продавцов или объявлений. Выберите файл, сохранённый в Kufar+.'
  });

  function sellersFromList(list) {
    return list.map(x => (typeof x === 'string' || typeof x === 'number') ? {id: String(x)} : x)
      .filter(x => x && typeof x === 'object' && x.id !== undefined && x.id !== null && String(x.id).trim() !== '');
  }

  function hiddenAdsFromList(list) {
    if (!Array.isArray(list)) return [];
    return list
      .map(x => (typeof x === 'string' || typeof x === 'number') ? {adId: String(x)} : x)
      .filter(x => {
        if (!x || typeof x !== 'object') return false;
        const id = String(x.adId ?? x.id ?? '').trim();
        return id !== '';
      })
      .map(x => {
        const adId = String(x.adId ?? x.id).trim();
        const entry = {
          adId,
          title: typeof x.title === 'string' ? x.title : '',
          sellerId: typeof x.sellerId === 'string' || typeof x.sellerId === 'number' ? String(x.sellerId) : '',
          hiddenAt: Number.isFinite(Number(x.hiddenAt)) && Number(x.hiddenAt) > 0 ? Math.floor(Number(x.hiddenAt)) : 0
        };
        if (typeof x.url === 'string' && x.url.trim()) entry.url = fallbackCleanAdUrl(x.url, adId);
        return entry;
      });
  }

  /**
   * parseBackup(rawText | object) ->
   *   { ok: true, settings, format: 'v2' | 'legacy' | 'list', sellerCount, hiddenAdCount } | { ok: false, error }
   * Accepts {app, formatVersion, settings:{...}}, {settings:{blockedSellers}}, {blockedSellers:[...]},
   * a bare array of sellers or of seller IDs.
   */
  function parseBackup(rawText) {
    let data = rawText;
    if (typeof rawText === 'string') {
      const text = rawText.replace(/^\uFEFF/, '').trim();
      if (!text) return {ok: false, error: BACKUP_ERRORS.empty};
      if (text.length > MAX_BACKUP_CHARS) return {ok: false, error: BACKUP_ERRORS.tooBig};
      try { data = JSON.parse(text); } catch { return {ok: false, error: BACKUP_ERRORS.unreadable}; }
    }
    if (data === null || data === undefined) return {ok: false, error: BACKUP_ERRORS.empty};

    let src, format;
    if (Array.isArray(data)) {
      src = {blockedSellers: data}; format = 'list';
    } else if (typeof data === 'object') {
      if (data.settings && typeof data.settings === 'object' && !Array.isArray(data.settings)) { src = data.settings; format = 'v2'; }
      else if (data.data && typeof data.data === 'object' && (Array.isArray(data.data.blockedSellers) || Array.isArray(data.data.hiddenAds))) { src = data.data; format = 'legacy'; }
      else { src = data; format = 'legacy'; }
    } else {
      return {ok: false, error: BACKUP_ERRORS.unreadable};
    }
    const hasSellersArr = Array.isArray(src.blockedSellers);
    const hasTrustedArr = Array.isArray(src.trustedSellers);
    const hasHiddenAdsArr = Array.isArray(src.hiddenAds);
    const hasSellerNotesArr = Array.isArray(src.sellerNotes);
    const hasAdNotesArr = Array.isArray(src.adNotes);
    const hasFilterProfilesObj = !!(src.filterProfiles && typeof src.filterProfiles === 'object' && !Array.isArray(src.filterProfiles));
    if (!hasSellersArr && !hasTrustedArr && !hasHiddenAdsArr && !hasSellerNotesArr && !hasAdNotesArr && !hasFilterProfilesObj) {
      return {ok: false, error: BACKUP_ERRORS.foreign};
    }

    const settings = {
      blockedSellers: hasSellersArr ? sellersFromList(src.blockedSellers) : []
    };
    if (hasTrustedArr) settings.trustedSellers = fallbackNormalizeTrustedSellers(src.trustedSellers);
    if (hasHiddenAdsArr) settings.hiddenAds = hiddenAdsFromList(src.hiddenAds);
    if (hasSellerNotesArr) settings.sellerNotes = fallbackNormalizeSellerNotes(src.sellerNotes);
    if (hasAdNotesArr) settings.adNotes = fallbackNormalizeAdNotes(src.adNotes);
    if (typeof src.enabled === 'boolean') settings.enabled = src.enabled;
    if (typeof src.siteTheme === 'string') settings.siteTheme = src.siteTheme;
    if (typeof src.showHiddenCards === 'boolean') settings.showHiddenCards = src.showHiddenCards;
    if (src.hiddenDisplayMode === 'remove' || src.hiddenDisplayMode === 'collapse') {
      settings.hiddenDisplayMode = src.hiddenDisplayMode;
    }
    if (typeof src.dimSeenAds === 'boolean') settings.dimSeenAds = src.dimSeenAds;
    if (typeof src.trackPriceChanges === 'boolean') settings.trackPriceChanges = src.trackPriceChanges;
    if (typeof src.showPriceStatsBar === 'boolean') settings.showPriceStatsBar = src.showPriceStatsBar;
    if (typeof src.showDealBadge === 'boolean') settings.showDealBadge = src.showDealBadge;
    if (typeof src.showDealScore === 'boolean') settings.showDealScore = src.showDealScore;
    else if (typeof src.analytics?.showDealScore === 'boolean') settings.showDealScore = src.analytics.showDealScore;
    if (typeof src.showRepostBadge === 'boolean') settings.showRepostBadge = src.showRepostBadge;
    if (typeof src.showSellerSignal === 'boolean') settings.showSellerSignal = src.showSellerSignal;
    if (typeof src.showSubdomainMetrics === 'boolean') settings.showSubdomainMetrics = src.showSubdomainMetrics;
    if (typeof src.unifiedFilters === 'boolean') settings.unifiedFilters = src.unifiedFilters;
    if (hasFilterProfilesObj || (src.filters && typeof src.filters === 'object')) {
      settings.filterProfiles = fallbackNormalizeFilterProfiles(src.filterProfiles, src.filters);
      settings.filters = {
        ...settings.filterProfiles.general,
        minusWords: [...settings.filterProfiles.general.minusWords],
        plusWords: [...settings.filterProfiles.general.plusWords]
      };
    }
    const rawTotal =
      (hasSellersArr ? src.blockedSellers.length : 0) +
      (hasTrustedArr ? src.trustedSellers.length : 0) +
      (hasHiddenAdsArr ? src.hiddenAds.length : 0) +
      (hasSellerNotesArr ? src.sellerNotes.length : 0) +
      (hasAdNotesArr ? src.adNotes.length : 0);
    const parsedTotal =
      settings.blockedSellers.length +
      (settings.trustedSellers ? settings.trustedSellers.length : 0) +
      (settings.hiddenAds ? settings.hiddenAds.length : 0) +
      (settings.sellerNotes ? settings.sellerNotes.length : 0) +
      (settings.adNotes ? settings.adNotes.length : 0);
    if (rawTotal > 0 && parsedTotal === 0 && !hasFilterProfilesObj) return {ok: false, error: BACKUP_ERRORS.foreign};
    return {
      ok: true,
      settings,
      format,
      sellerCount: settings.blockedSellers.length,
      hiddenAdCount: settings.hiddenAds ? settings.hiddenAds.length : 0,
      sellerNoteCount: settings.sellerNotes ? settings.sellerNotes.length : 0,
      adNoteCount: settings.adNotes ? settings.adNotes.length : 0
    };
  }

  function isPlaceholder(name, id) {
    const fn = globalThis.KufarPlus?.isPlaceholderName;
    if (typeof fn === 'function') { try { return fn(name, id); } catch { /* fall through */ } }
    const v = String(name ?? '').trim();
    return !v || v === String(id) || v === `Продавец ${id}` || /^(?:продавец|seller)(?:\s+[a-z\d:_-]{1,120})?$/i.test(v);
  }

  function nameScore(s) {
    const name = String(s?.name ?? '').trim();
    if (!name) return 0;
    if (isPlaceholder(name, s.id)) return 1;
    return s.nameSource === 'manual' ? 3 : 2;
  }

  function mergeNotes(a, b) {
    a = String(a ?? '').trim();
    b = String(b ?? '').trim();
    if (!b) return a;
    if (!a) return b;
    if (a === b || a.includes(b)) return a;
    if (b.includes(a)) return b;
    const parts = [];
    const seen = new Set();
    for (const p of [...a.split(' | '), ...b.split(' | ')]) {
      const t = p.trim();
      if (t && !seen.has(t)) { seen.add(t); parts.push(t); }
    }
    return parts.join(' | ');
  }

  function mergeSeller(cur, imp) {
    const out = {...imp, ...cur};
    out.note = mergeNotes(cur.note, imp.note);
    if (nameScore(imp) > nameScore(cur)) {
      out.name = imp.name;
      out.nameSource = imp.nameSource || cur.nameSource;
    }
    if (!String(cur.profileUrl ?? '').trim() && imp.profileUrl) out.profileUrl = imp.profileUrl;
    return out;
  }

  function sameSeller(a, b) {
    return String(a.name ?? '') === String(b.name ?? '') && String(a.note ?? '') === String(b.note ?? '') &&
      String(a.nameSource ?? '') === String(b.nameSource ?? '') && String(a.profileUrl ?? '') === String(b.profileUrl ?? '');
  }

  function mergeHiddenAd(cur, imp) {
    const out = {
      ...imp,
      ...cur,
      adId: String(cur.adId),
      title: String(cur.title || imp.title || ''),
      sellerId: String(cur.sellerId || imp.sellerId || ''),
      hiddenAt: Number(cur.hiddenAt) || Number(imp.hiddenAt) || 0
    };
    const mergedUrl = String(cur.url || imp.url || '').trim();
    if (mergedUrl) out.url = mergedUrl;
    return out;
  }

  /**
   * mergeBackup(currentSettings, importedSettings, normalizeFn) ->
   *   { settings, stats: { added, updated, kept, total } }
   * Sellers are united by id in O(n); hiddenAds are united by adId in O(n); notes are never lost;
   * current preferences (theme, hiddenDisplayMode, etc.) are kept.
   */
  function mergeBackup(currentSettings, importedSettings, normalizeFn) {
    const norm = pickNorm(normalizeFn);
    const current = norm({...(currentSettings || {})});
    const imported = importedSettings || {};
    const curMap = new Map();
    for (const s of Array.isArray(current.blockedSellers) ? current.blockedSellers : []) {
      if (s && s.id !== undefined && s.id !== null) { const id = String(s.id); if (!curMap.has(id)) curMap.set(id, {...s, id}); }
    }
    const map = new Map(curMap);
    for (const raw of Array.isArray(imported.blockedSellers) ? imported.blockedSellers : []) {
      if (!raw || typeof raw !== 'object' || raw.id === undefined || raw.id === null || String(raw.id).trim() === '') continue;
      // Sanitize one record at a time so the global seller limit cannot cut the import before merging.
      let clean;
      try { clean = norm({blockedSellers: [{...raw, id: String(raw.id).trim()}]}).blockedSellers?.[0]; } catch { clean = null; }
      if (!clean || clean.id === undefined || clean.id === null || String(clean.id) === '') continue;
      const id = String(clean.id);
      const cur = map.get(id);
      map.set(id, cur ? mergeSeller(cur, clean) : clean);
    }

    const curAds = Array.isArray(current.hiddenAds) ? current.hiddenAds : fallbackNormalizeHiddenAds(currentSettings?.hiddenAds);
    const adMap = new Map();
    for (const a of curAds) {
      if (a && a.adId) { const adId = String(a.adId); if (!adMap.has(adId)) adMap.set(adId, {...a, adId}); }
    }
    for (const rawAd of Array.isArray(imported.hiddenAds) ? imported.hiddenAds : []) {
      const candidate = (typeof rawAd === 'string' || typeof rawAd === 'number') ? {adId: String(rawAd)} : rawAd;
      if (!candidate || typeof candidate !== 'object') continue;
      const rawId = String(candidate.adId ?? candidate.id ?? '').trim();
      if (!rawId) continue;
      let cleanAd = null;
      try {
        const res = norm({hiddenAds: [{...candidate, adId: rawId}]});
        cleanAd = Array.isArray(res?.hiddenAds) ? res.hiddenAds[0] : fallbackNormalizeHiddenAds([{...candidate, adId: rawId}])[0];
      } catch {
        cleanAd = fallbackNormalizeHiddenAds([{...candidate, adId: rawId}])[0];
      }
      if (!cleanAd || !cleanAd.adId) continue;
      const adId = String(cleanAd.adId);
      const curAd = adMap.get(adId);
      adMap.set(adId, curAd ? mergeHiddenAd(curAd, cleanAd) : cleanAd);
    }

    const curSellerNotes = Array.isArray(current.sellerNotes) ? current.sellerNotes : fallbackNormalizeSellerNotes(currentSettings?.sellerNotes);
    const sellerNoteMap = new Map();
    for (const n of curSellerNotes) {
      if (n && n.sellerId && n.note && !sellerNoteMap.has(String(n.sellerId))) {
        sellerNoteMap.set(String(n.sellerId), {...n, sellerId: String(n.sellerId)});
      }
    }
    for (const rawNote of Array.isArray(imported.sellerNotes) ? imported.sellerNotes : []) {
      if (!rawNote || typeof rawNote !== 'object') continue;
      let cleanNote = null;
      try {
        const res = norm({sellerNotes: [rawNote]});
        cleanNote = Array.isArray(res?.sellerNotes) ? res.sellerNotes[0] : fallbackNormalizeSellerNotes([rawNote])[0];
      } catch {
        cleanNote = fallbackNormalizeSellerNotes([rawNote])[0];
      }
      if (!cleanNote || !cleanNote.sellerId || !cleanNote.note) continue;
      const id = String(cleanNote.sellerId);
      const prev = sellerNoteMap.get(id);
      if (!prev) {
        sellerNoteMap.set(id, cleanNote);
      } else {
        sellerNoteMap.set(id, {
          sellerId: id,
          name: prev.name || cleanNote.name || '',
          note: mergeNotes(prev.note, cleanNote.note),
          updatedAt: Math.max(Number(prev.updatedAt) || 0, Number(cleanNote.updatedAt) || 0)
        });
      }
    }

    const curAdNotes = Array.isArray(current.adNotes) ? current.adNotes : fallbackNormalizeAdNotes(currentSettings?.adNotes);
    const adNoteMap = new Map();
    for (const n of curAdNotes) {
      if (n && n.adId && n.note && !adNoteMap.has(String(n.adId))) {
        adNoteMap.set(String(n.adId), {...n, adId: String(n.adId)});
      }
    }
    for (const rawNote of Array.isArray(imported.adNotes) ? imported.adNotes : []) {
      if (!rawNote || typeof rawNote !== 'object') continue;
      let cleanNote = null;
      try {
        const res = norm({adNotes: [rawNote]});
        cleanNote = Array.isArray(res?.adNotes) ? res.adNotes[0] : fallbackNormalizeAdNotes([rawNote])[0];
      } catch {
        cleanNote = fallbackNormalizeAdNotes([rawNote])[0];
      }
      if (!cleanNote || !cleanNote.adId || !cleanNote.note) continue;
      const id = String(cleanNote.adId);
      const prev = adNoteMap.get(id);
      if (!prev) {
        adNoteMap.set(id, cleanNote);
      } else {
        adNoteMap.set(id, {
          adId: id,
          title: prev.title || cleanNote.title || '',
          sellerId: prev.sellerId || cleanNote.sellerId || '',
          url: prev.url || cleanNote.url || defaultAdUrl(id),
          note: mergeNotes(prev.note, cleanNote.note),
          updatedAt: Math.max(Number(prev.updatedAt) || 0, Number(cleanNote.updatedAt) || 0)
        });
      }
    }

    // Keep blockedSellers[].note and sellerNotes[] strictly synchronized for both legacy (v2.1.6) and v2.2 backups.
    for (const [id, seller] of map) {
      const existingNote = sellerNoteMap.get(id);
      const unified = mergeNotes(existingNote?.note, seller.note);
      if (unified !== String(seller.note ?? '')) {
        map.set(id, {...seller, note: unified});
      }
      if (unified) {
        const name = existingNote?.name || seller.name || '';
        const updatedAt = Number(existingNote?.updatedAt) || 0;
        if (!existingNote || existingNote.note !== unified || existingNote.name !== name) {
          sellerNoteMap.set(id, {sellerId: id, name, note: unified, updatedAt});
        }
      }
    }

    const hasCurMode = currentSettings && (currentSettings.hiddenDisplayMode === 'collapse' || currentSettings.hiddenDisplayMode === 'remove');
    const hiddenDisplayMode = hasCurMode
      ? currentSettings.hiddenDisplayMode
      : (imported.hiddenDisplayMode === 'collapse' ? 'collapse' : (current.hiddenDisplayMode === 'collapse' ? 'collapse' : 'remove'));

    function mergeSingleFilterProfile(curF, impF) {
      return fallbackNormalizeFilters({
        minusWords: [...curF.minusWords, ...impF.minusWords],
        plusWords: [...(curF.plusWords || []), ...(impF.plusWords || [])],
        hideZeroOneByn: Boolean(curF.hideZeroOneByn || impF.hideZeroOneByn),
        hideNegotiable: Boolean(curF.hideNegotiable || impF.hideNegotiable),
        hideCompanies: Boolean(curF.hideCompanies || impF.hideCompanies),
        hideAds: Boolean(curF.hideAds || impF.hideAds),
        hideVip: Boolean(curF.hideVip || impF.hideVip)
      });
    }

    const curProfiles = fallbackNormalizeFilterProfiles(current.filterProfiles ?? currentSettings?.filterProfiles, current.filters ?? currentSettings?.filters);
    const impProfiles = fallbackNormalizeFilterProfiles(imported.filterProfiles, imported.filters);
    const mergedFilterProfiles = {
      general: mergeSingleFilterProfile(curProfiles.general, impProfiles.general),
      auto: mergeSingleFilterProfile(curProfiles.auto, impProfiles.auto),
      re: mergeSingleFilterProfile(curProfiles.re, impProfiles.re)
    };
    const mergedFilters = {
      ...mergedFilterProfiles.general,
      minusWords: [...mergedFilterProfiles.general.minusWords],
      plusWords: [...mergedFilterProfiles.general.plusWords]
    };

    const curTrusted = Array.isArray(current.trustedSellers) ? current.trustedSellers : fallbackNormalizeTrustedSellers(currentSettings?.trustedSellers, new Set(map.keys()));
    const trustedMap = new Map();
    for (const t of curTrusted) {
      if (t && t.id && !map.has(String(t.id)) && !trustedMap.has(String(t.id))) {
        trustedMap.set(String(t.id), {...t, id: String(t.id)});
      }
    }
    for (const rawT of Array.isArray(imported.trustedSellers) ? imported.trustedSellers : []) {
      const candidate = (typeof rawT === 'string' || typeof rawT === 'number') ? {id: String(rawT)} : rawT;
      if (!candidate || typeof candidate !== 'object') continue;
      let cleanT = null;
      try {
        const res = norm({trustedSellers: [candidate]});
        cleanT = Array.isArray(res?.trustedSellers) ? res.trustedSellers[0] : fallbackNormalizeTrustedSellers([candidate])[0];
      } catch {
        cleanT = fallbackNormalizeTrustedSellers([candidate])[0];
      }
      if (!cleanT || !cleanT.id || map.has(String(cleanT.id))) continue;
      const tid = String(cleanT.id);
      const prev = trustedMap.get(tid);
      if (!prev) {
        trustedMap.set(tid, cleanT);
      } else {
        trustedMap.set(tid, {
          id: tid,
          name: prev.name || cleanT.name || '',
          profileUrl: prev.profileUrl || cleanT.profileUrl || defaultProfileUrl(tid),
          phone: prev.phone || cleanT.phone || '',
          addedAt: Number(prev.addedAt) || Number(cleanT.addedAt) || 0
        });
      }
    }

    const hasCurDealBadge = currentSettings && typeof currentSettings.showDealBadge === 'boolean';
    const showDealBadge = hasCurDealBadge
      ? currentSettings.showDealBadge
      : (typeof imported.showDealBadge === 'boolean' ? imported.showDealBadge : current.showDealBadge !== false);
    const hasCurDealScore = currentSettings && typeof currentSettings.showDealScore === 'boolean';
    const showDealScore = hasCurDealScore
      ? currentSettings.showDealScore
      : (typeof imported.showDealScore === 'boolean' ? imported.showDealScore : current.showDealScore !== false);
    const hasCurRepostBadge = currentSettings && typeof currentSettings.showRepostBadge === 'boolean';
    const showRepostBadge = hasCurRepostBadge
      ? currentSettings.showRepostBadge
      : (typeof imported.showRepostBadge === 'boolean' ? imported.showRepostBadge : current.showRepostBadge !== false);
    const hasCurSellerSignal = currentSettings && typeof currentSettings.showSellerSignal === 'boolean';
    const showSellerSignal = hasCurSellerSignal
      ? currentSettings.showSellerSignal
      : (typeof imported.showSellerSignal === 'boolean' ? imported.showSellerSignal : current.showSellerSignal !== false);
    const hasCurSubdomainMetrics = currentSettings && typeof currentSettings.showSubdomainMetrics === 'boolean';
    const showSubdomainMetrics = hasCurSubdomainMetrics
      ? currentSettings.showSubdomainMetrics
      : (typeof imported.showSubdomainMetrics === 'boolean' ? imported.showSubdomainMetrics : current.showSubdomainMetrics !== false);

    const unifiedFilters = Boolean(current.unifiedFilters || imported.unifiedFilters);

    const settings = norm({
      ...current,
      hiddenDisplayMode,
      showDealBadge,
      showDealScore,
      showRepostBadge,
      showSellerSignal,
      showSubdomainMetrics,
      unifiedFilters,
      filters: mergedFilters,
      filterProfiles: mergedFilterProfiles,
      blockedSellers: [...map.values()],
      trustedSellers: [...trustedMap.values()],
      hiddenAds: [...adMap.values()],
      sellerNotes: [...sellerNoteMap.values()],
      adNotes: [...adNoteMap.values()]
    });
    if (!Array.isArray(settings.hiddenAds)) settings.hiddenAds = [...adMap.values()].slice(0, 1500);
    if (!Array.isArray(settings.sellerNotes)) settings.sellerNotes = [...sellerNoteMap.values()].slice(0, 1500);
    if (!Array.isArray(settings.adNotes)) settings.adNotes = [...adNoteMap.values()].slice(0, 1500);
    if (!Array.isArray(settings.trustedSellers)) settings.trustedSellers = [...trustedMap.values()].slice(0, 500);
    if (!settings.filterProfiles || typeof settings.filterProfiles !== 'object') settings.filterProfiles = mergedFilterProfiles;
    if (!settings.filters || typeof settings.filters !== 'object') settings.filters = mergedFilters;
    if (settings.hiddenDisplayMode !== 'collapse' && settings.hiddenDisplayMode !== 'remove') {
      settings.hiddenDisplayMode = hiddenDisplayMode;
    }

    let added = 0, updated = 0;
    const finalSellers = Array.isArray(settings.blockedSellers) ? settings.blockedSellers : [];
    for (const s of finalSellers) {
      const before = curMap.get(String(s.id));
      if (!before) added++;
      else if (!sameSeller(before, s)) updated++;
    }
    const total = finalSellers.length;
    const kept = total - added - updated;
    return {settings, stats: {added, updated, kept, total}};
  }

  // ---------- compact transfer code (KUFARPLUS:<base64url-gzip> / KUFARPLUS0:<base64url-utf8>) ----------
  const TRANSFER_PREFIX_GZ = 'KUFARPLUS:';
  const TRANSFER_PREFIX_RAW = 'KUFARPLUS0:';
  const MAX_TRANSFER_INPUT_CHARS = 512 * 1024;
  const MAX_DECOMPRESSED_BYTES = 2 * 1024 * 1024;

  const TRANSFER_ERRORS = Object.freeze({
    empty: 'Вставленный текст пустой. Скопируйте список в Kufar+ и попробуйте ещё раз.',
    tooBig: 'Код списка повреждён или слишком большой.',
    invalid: 'Не удалось прочитать список. Убедитесь, что скопировали код полностью.'
  });

  function utf8EncodeBytes(str) {
    if (encoder) return encoder.encode(String(str));
    if (typeof globalThis.Buffer === 'function') return new Uint8Array(globalThis.Buffer.from(String(str), 'utf8'));
    const bin = unescape(encodeURIComponent(String(str)));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function utf8DecodeBytes(bytes) {
    if (typeof TextDecoder === 'function') return new TextDecoder('utf-8', {fatal: true}).decode(bytes);
    if (typeof globalThis.Buffer === 'function') return globalThis.Buffer.from(bytes).toString('utf8');
    let bin = '';
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
    return decodeURIComponent(escape(bin));
  }

  function bytesToBase64Url(bytes) {
    let b64;
    if (typeof btoa === 'function') {
      let bin = '';
      const step = 0x8000;
      for (let i = 0; i < bytes.length; i += step) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
      }
      b64 = btoa(bin);
    } else if (typeof globalThis.Buffer === 'function') {
      b64 = globalThis.Buffer.from(bytes).toString('base64');
    } else {
      throw new Error('Encoding unavailable');
    }
    return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function base64UrlToBytes(str) {
    const clean = String(str || '').replace(/\s+/g, '');
    if (!clean || !/^[A-Za-z0-9_-]+={0,2}$/.test(clean)) return null;
    let b64 = clean.replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64.length % 4;
    if (pad === 1) return null;
    if (pad) b64 += '='.repeat(4 - pad);
    try {
      if (typeof atob === 'function') {
        const bin = atob(b64);
        const out = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
        return out;
      }
      if (typeof globalThis.Buffer === 'function') {
        return new Uint8Array(globalThis.Buffer.from(b64, 'base64'));
      }
    } catch { return null; }
    return null;
  }

  async function gzipCompressBytes(bytes) {
    const CS = globalThis.CompressionStream;
    if (typeof CS !== 'function') return null;
    const cs = new CS('gzip');
    const writer = cs.writable.getWriter();
    const reader = cs.readable.getReader();
    const writePromise = writer.write(bytes).then(() => writer.close());
    const parts = [];
    let total = 0;
    try {
      while (true) {
        const {done, value} = await reader.read();
        if (done) break;
        const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
        parts.push(chunk);
        total += chunk.length;
      }
      await writePromise;
    } finally {
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const p of parts) { out.set(p, offset); offset += p.length; }
    return out;
  }

  async function gzipDecompressBounded(bytes, maxBytes = MAX_DECOMPRESSED_BYTES) {
    const DS = globalThis.DecompressionStream;
    if (typeof DS !== 'function') throw new Error('decompression_unavailable');
    const ds = new DS('gzip');
    const writer = ds.writable.getWriter();
    const reader = ds.readable.getReader();
    const writePromise = writer.write(bytes).then(() => writer.close()).catch(() => {});
    const parts = [];
    let total = 0;
    try {
      while (true) {
        const {done, value} = await reader.read();
        if (done) break;
        const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
        total += chunk.length;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch { /* ignore */ }
          try { await writer.abort(); } catch { /* ignore */ }
          const err = new Error('too_big');
          err.code = 'TOO_BIG';
          throw err;
        }
        parts.push(chunk);
      }
      await writePromise;
    } finally {
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const p of parts) { out.set(p, offset); offset += p.length; }
    return out;
  }

  /**
   * encodeTransferCode(settings, normalizeFnOrOpts?, maybeOpts?) -> Promise<string>
   * Supports { stripNotes: true } to omit sellerNotes, adNotes, and blockedSellers[].note for public sharing.
   */
  async function encodeTransferCode(settings, normalizeFnOrOpts, maybeOpts) {
    let normalizeFn = normalizeFnOrOpts;
    let opts = maybeOpts;
    if (normalizeFnOrOpts && typeof normalizeFnOrOpts === 'object') {
      opts = normalizeFnOrOpts;
      normalizeFn = undefined;
    }
    let safe = pickNorm(normalizeFn)(settings || {});
    if (opts && opts.stripNotes === true) {
      safe = {
        ...safe,
        sellerNotes: [],
        adNotes: [],
        blockedSellers: (Array.isArray(safe.blockedSellers) ? safe.blockedSellers : []).map(s => ({...s, note: ''}))
      };
    }
    const compactPayload = JSON.stringify(toCompact(safe));
    const rawBytes = utf8EncodeBytes(compactPayload);
    try {
      const gz = await gzipCompressBytes(rawBytes);
      if (gz && gz.length) return TRANSFER_PREFIX_GZ + bytesToBase64Url(gz);
    } catch { /* fall back to uncompressed KUFARPLUS0: */ }
    return TRANSFER_PREFIX_RAW + bytesToBase64Url(rawBytes);
  }

  /**
   * decodeTransferCode(rawText) -> Promise<{ ok: true, settings, format, sellerCount, ... } | { ok: false, error }>
   * Understands KUFARPLUS:..., KUFARPLUS0:..., and regular text backups (delegates to parseBackup).
   */
  async function decodeTransferCode(rawText) {
    if (typeof rawText !== 'string') return parseBackup(rawText);
    const trimmed = rawText.replace(/^\uFEFF/, '').trim();
    if (!trimmed) return {ok: false, error: TRANSFER_ERRORS.empty};

    const prefixMatch = trimmed.match(/^KUFARPLUS(0)?:/i);
    if (!prefixMatch) return parseBackup(trimmed);

    if (trimmed.length > MAX_TRANSFER_INPUT_CHARS) {
      return {ok: false, error: TRANSFER_ERRORS.tooBig};
    }

    const isRaw = prefixMatch[1] === '0';
    const body = trimmed.slice(prefixMatch[0].length);
    const bytes = base64UrlToBytes(body);
    if (!bytes || !bytes.length) return {ok: false, error: TRANSFER_ERRORS.invalid};

    let decodedBytes;
    if (isRaw) {
      if (bytes.length > MAX_DECOMPRESSED_BYTES) return {ok: false, error: TRANSFER_ERRORS.tooBig};
      decodedBytes = bytes;
    } else {
      try {
        decodedBytes = await gzipDecompressBounded(bytes, MAX_DECOMPRESSED_BYTES);
      } catch (err) {
        if (err && err.code === 'TOO_BIG') return {ok: false, error: TRANSFER_ERRORS.tooBig};
        return {ok: false, error: TRANSFER_ERRORS.invalid};
      }
    }

    let parsedObj;
    try {
      parsedObj = JSON.parse(utf8DecodeBytes(decodedBytes));
    } catch {
      return {ok: false, error: TRANSFER_ERRORS.invalid};
    }

    let settings;
    try {
      settings = fromCompact(parsedObj);
    } catch {
      const fallback = parseBackup(parsedObj);
      if (fallback.ok) return fallback;
      return {ok: false, error: TRANSFER_ERRORS.invalid};
    }

    return {
      ok: true,
      settings,
      format: isRaw ? 'transfer-raw' : 'transfer-gzip',
      sellerCount: Array.isArray(settings.blockedSellers) ? settings.blockedSellers.length : 0,
      hiddenAdCount: Array.isArray(settings.hiddenAds) ? settings.hiddenAds.length : 0,
      sellerNoteCount: Array.isArray(settings.sellerNotes) ? settings.sellerNotes.length : 0,
      adNoteCount: Array.isArray(settings.adNotes) ? settings.adNotes.length : 0
    };
  }

  globalThis.KufarStorage = Object.freeze({
    KEY, META_KEY, CHUNK_PREFIX, REV_KEY, STATUS_KEY, ORIGIN_KEY, LIMITS,
    MAX_TRANSFER_INPUT_CHARS, MAX_DECOMPRESSED_BYTES,
    utf8Bytes, itemQuotaBytes, checksum,
    packToChunks, unpackFromChunks,
    load, save, getStatus, watchChanges,
    buildSellerIndex, buildTrustedIndex, buildAdIndex, buildNoteIndexes,
    exportBackup, parseBackup, mergeBackup,
    encodeTransferCode, decodeTransferCode
  });
})();
