/* Kufar+ passive page interceptor (MAIN world, run_at: document_start).
 * Passively observes Kufar fetch/XHR JSON responses, #__NEXT_DATA__, and SPA navigation.
 * Zero extra network requests, zero delays, zero external dependencies.
 * Bridges data to ISOLATED content.js via window.postMessage. */
(() => {
  'use strict';

  const INSTALL_FLAG = '__kpPageInterceptorInstalled';
  if (globalThis[INSTALL_FLAG]) return;
  try {
    Object.defineProperty(globalThis, INSTALL_FLAG, {
      value: true,
      configurable: true,
      enumerable: false,
      writable: false
    });
  } catch {
    globalThis[INSTALL_FLAG] = true;
  }

  const MSG_DATA = 'KUFAR_PLUS_DATA_V1';
  const MSG_REQUEST_CACHE = 'KUFAR_PLUS_REQUEST_CACHE_V1';
  const MSG_NAV = 'KUFAR_PLUS_NAV_V1';

  const MAX_CACHE_SIZE = 15000;
  const MAX_SCAN_NODES = 40000;
  const MAX_JSON_CHARS = 15 * 1024 * 1024;
  const DEBOUNCE_MS = 30;
  const POST_CHUNK_SIZE = 2000;

  const AD_ID_RE = /^\d{4,16}$/;
  const SELLER_ID_RE = /^[a-z\d:_-]{1,120}$/i;
  const ITEM_PATH_RE = /\/(?:item|vi)\/(\d{4,16})(?:[/?#]|$)/;
  const STATIC_ASSET_RE = /\.(?:png|jpe?g|webp|gif|svg|ico|woff2?|ttf|eot|css|js|mjs|map|mp4|webm|mp3|pdf)(?:$|[?#])/i;
  const JSON_URL_HINT_RE = /\.json(?:$|[?#])|\/_next\/data\/|\/api\/|\/ads-search\/|\/items-search\/|\/search-api\/|rendered-paginated/i;

  const OWNER_ID_KEYS = [
    'account_id', 'accountId',
    'seller_account_id', 'sellerAccountId',
    'seller_id', 'sellerId',
    'user_id', 'userId',
    'owner_id', 'ownerId',
    'author_id', 'authorId',
    'account_uuid', 'accountUuid'
  ];

  const OWNER_OBJ_KEYS = [
    'account', 'seller', 'owner', 'user', 'author',
    'sellerInfo', 'userInfo', 'accountInfo'
  ];

  const OWNER_NAME_KEYS = [
    'display_name', 'displayName', 'nickname',
    'full_name', 'fullName', 'name', 'title'
  ];

  const FLAT_SELLER_NAME_KEYS = [
    'seller_name', 'sellerName',
    'account_name', 'accountName',
    'user_name', 'userName',
    'author_name', 'authorName',
    'contact_person', 'contactPerson'
  ];

  const SKIP_TRAVERSE_KEYS = new Set([
    'images', 'photos', 'image', 'thumbnails',
    'ad_parameters', 'adParameters', 'parameters', 'account_parameters', 'accountParameters',
    'breadcrumbs', 'seo', 'translations', 'i18n', 'dictionary', 'dictionaries',
    'facets', 'filters', 'regions', 'categories', 'locations', 'banners', 'meta'
  ]);

  const PLACEHOLDER_NAME_RE = /^(?:продавец|seller|имя пока неизвестно|открыть профиль|куфар|kufar|объявления|все объявления|профиль|профиль пользователя|написать|подписаться|рейтинг|купить|главная|контакты|пользователь)(?:\s*↗)?$/i;
  const PLACEHOLDER_ID_NAME_RE = /^(?:продавец|seller)\s+[a-z\d:_-]{1,120}$/i;

  // ---------- URL & ID helpers ----------
  function safeLocationHref() {
    try {
      const href = globalThis.location && globalThis.location.href;
      if (typeof href === 'string' && href) return href;
    } catch { /* ignore */ }
    return 'https://www.kufar.by/';
  }

  function targetOrigin() {
    try {
      const origin = globalThis.location && globalThis.location.origin;
      if (typeof origin === 'string' && origin && origin !== 'null' && /^https?:\/\//i.test(origin)) {
        return origin;
      }
    } catch { /* ignore */ }
    return '*';
  }

  function urlFromInput(input) {
    if (typeof input === 'string') return input;
    if (!input || typeof input !== 'object') return '';
    if (typeof input.url === 'string') return input.url;
    if (typeof input.href === 'string') return input.href;
    try {
      const s = String(input);
      return s === '[object Object]' ? '' : s;
    } catch {
      return '';
    }
  }

  function isKufarUrl(input) {
    const raw = urlFromInput(input).trim();
    if (!raw) return false;
    if (STATIC_ASSET_RE.test(raw)) return false;
    try {
      const base = safeLocationHref();
      const parsed = new URL(raw, /^https?:\/\//i.test(base) ? base : 'https://www.kufar.by/');
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
      const host = parsed.hostname.toLowerCase();
      return host === 'kufar.by' || host.endsWith('.kufar.by');
    } catch {
      return false;
    }
  }

  function looksLikeJsonUrl(urlStr) {
    return typeof urlStr === 'string' && JSON_URL_HINT_RE.test(urlStr);
  }

  function cleanAdId(value) {
    if (value === null || value === undefined) return '';
    const s = String(value).trim();
    return AD_ID_RE.test(s) ? s : '';
  }

  function cleanSellerId(value) {
    if (value === null || value === undefined) return '';
    const s = String(value).trim();
    return SELLER_ID_RE.test(s) ? s : '';
  }

  function adIdFromUrl(value) {
    if (typeof value !== 'string' || !value) return '';
    const m = value.match(ITEM_PATH_RE);
    if (!m) return '';
    if (/^https?:\/\//i.test(value)) {
      try {
        const host = new URL(value).hostname.toLowerCase();
        if (host !== 'kufar.by' && !host.endsWith('.kufar.by')) return '';
      } catch {
        return '';
      }
    }
    return m[1];
  }

  function cleanSellerName(value, sellerId) {
    if (typeof value !== 'string') return '';
    const name = value.replace(/\s+/g, ' ').trim().slice(0, 100);
    if (name.length < 2) return '';
    if (sellerId && (name === sellerId || name === `Продавец ${sellerId}`)) return '';
    if (PLACEHOLDER_NAME_RE.test(name) || PLACEHOLDER_ID_NAME_RE.test(name)) return '';
    if (/^https?:|\b(?:previousUrl|widgetPosition)\b|[<>]/i.test(name)) return '';
    return name;
  }

  function cleanTitle(value) {
    if (typeof value !== 'string') return '';
    return value.replace(/\s+/g, ' ').trim().slice(0, 200);
  }

  // ---------- Payload extraction ----------
  function extractNameFromAccountParams(params, sellerId) {
    if (!Array.isArray(params)) return '';
    let fallback = '';
    for (let i = 0; i < params.length; i++) {
      const entry = params[i];
      if (!entry || typeof entry !== 'object') continue;
      const p = String(entry.p ?? entry.key ?? entry.name ?? '').toLowerCase();
      if (!p) continue;
      const rawVal = typeof entry.v === 'string' ? entry.v : (typeof entry.vl === 'string' ? entry.vl : '');
      const cleaned = cleanSellerName(rawVal, sellerId);
      if (!cleaned) continue;
      if (p === 'name') return cleaned;
      if (!fallback && (p === 'seller_name' || p === 'contact_person' || p === 'company_name')) {
        fallback = cleaned;
      }
    }
    return fallback;
  }

  function extractOwnerFromNode(node) {
    let sellerId = '';
    let sellerName = '';

    for (let i = 0; i < OWNER_ID_KEYS.length; i++) {
      const candidate = cleanSellerId(node[OWNER_ID_KEYS[i]]);
      if (candidate) {
        sellerId = candidate;
        break;
      }
    }

    if (!sellerId) {
      for (let i = 0; i < OWNER_OBJ_KEYS.length; i++) {
        const sub = node[OWNER_OBJ_KEYS[i]];
        if (!sub || typeof sub !== 'object' || Array.isArray(sub)) continue;
        for (let j = 0; j < OWNER_ID_KEYS.length; j++) {
          const candidate = cleanSellerId(sub[OWNER_ID_KEYS[j]]);
          if (candidate) { sellerId = candidate; break; }
        }
        if (!sellerId) {
          const subId = cleanSellerId(sub.id);
          if (subId) sellerId = subId;
        }
        if (sellerId) {
          for (let j = 0; j < OWNER_NAME_KEYS.length; j++) {
            const n = cleanSellerName(sub[OWNER_NAME_KEYS[j]], sellerId);
            if (n) { sellerName = n; break; }
          }
          break;
        }
      }
    }

    if (!sellerId) return null;

    if (!sellerName) {
      sellerName = extractNameFromAccountParams(node.account_parameters || node.accountParameters, sellerId);
    }

    if (!sellerName) {
      for (let i = 0; i < OWNER_OBJ_KEYS.length; i++) {
        const sub = node[OWNER_OBJ_KEYS[i]];
        if (!sub || typeof sub !== 'object' || Array.isArray(sub)) continue;
        for (let j = 0; j < OWNER_NAME_KEYS.length; j++) {
          const n = cleanSellerName(sub[OWNER_NAME_KEYS[j]], sellerId);
          if (n) { sellerName = n; break; }
        }
        if (sellerName) break;
      }
    }

    if (!sellerName) {
      for (let i = 0; i < FLAT_SELLER_NAME_KEYS.length; i++) {
        const n = cleanSellerName(node[FLAT_SELLER_NAME_KEYS[i]], sellerId);
        if (n) { sellerName = n; break; }
      }
    }

    return { sellerId, sellerName };
  }

  function looksLikeListingNode(node) {
    return (
      'subject' in node ||
      'ad_link' in node ||
      'adLink' in node ||
      'price_byn' in node ||
      'priceByn' in node ||
      'price_usd' in node ||
      'company_ad' in node ||
      'companyAd' in node ||
      'ad_parameters' in node ||
      'account_parameters' in node ||
      'list_time' in node
    );
  }

  function extractAdIdFromNode(node) {
    const direct =
      cleanAdId(node.ad_id) ||
      cleanAdId(node.adId) ||
      cleanAdId(node.list_id) ||
      cleanAdId(node.listId) ||
      cleanAdId(node.listing_id) ||
      cleanAdId(node.listingId);
    if (direct) return direct;

    const fromLink =
      adIdFromUrl(node.ad_link) ||
      adIdFromUrl(node.adLink) ||
      adIdFromUrl(node.url) ||
      adIdFromUrl(node.link) ||
      adIdFromUrl(node.href);
    if (fromLink) return fromLink;

    if ('id' in node && looksLikeListingNode(node)) {
      return cleanAdId(node.id);
    }
    return '';
  }

  function parseKufarKopecks(val) {
    if (val === undefined || val === null || val === '') return undefined;
    if (typeof val === 'number') return Number.isFinite(val) && val >= 0 ? val / 100 : undefined;
    const s = String(val).trim();
    if (!s || !/^\d+$/.test(s)) return undefined;
    return Number(s) / 100;
  }

  function extractPriceInfo(node) {
    if (!node || typeof node !== 'object') return {};
    const hasBynField = 'price_byn' in node || 'priceByn' in node;
    const hasUsdField = 'price_usd' in node || 'priceUsd' in node;
    const hasPriceField = 'price' in node;
    if (!hasBynField && !hasUsdField && !hasPriceField) return {};

    const rawByn = 'price_byn' in node ? node.price_byn : node.priceByn;
    const rawUsd = 'price_usd' in node ? node.price_usd : node.priceUsd;
    const rawPrice = node.price;

    const byn = parseKufarKopecks(rawByn);
    const usd = parseKufarKopecks(rawUsd);
    const textPrice = [rawByn, rawUsd, rawPrice].filter(v => typeof v === 'string').join(' ');
    const textNegotiable = /договорн/i.test(textPrice);

    let priceByn = byn;
    if (priceByn === undefined && typeof rawPrice === 'string' && !textNegotiable) {
      const m = rawPrice.replace(/\u00a0/g, ' ').match(/(?:^|\s)(\d+(?:[.,]\d{1,2})?)\s*(?:р\.?|руб\.?|byn)\b/i);
      if (m) priceByn = Number(m[1].replace(',', '.'));
    }

    const noPositiveByn = priceByn === undefined || priceByn === 0;
    const noPositiveUsd = usd === undefined || usd === 0;
    const explicitZeroOrEmpty =
      (hasBynField && (rawByn === '0' || rawByn === 0 || rawByn === '' || rawByn === null)) ||
      (hasUsdField && (rawUsd === '0' || rawUsd === 0 || rawUsd === '' || rawUsd === null));
    const hasPositiveTextPrice = typeof rawPrice === 'string' && /[1-9]/.test(rawPrice) && !textNegotiable;

    const out = {};
    if (typeof priceByn === 'number' && Number.isFinite(priceByn)) {
      if (!(priceByn === 0 && (!noPositiveUsd || hasPositiveTextPrice))) {
        out.priceByn = priceByn;
      }
    }

    if (textNegotiable || (explicitZeroOrEmpty && noPositiveByn && noPositiveUsd && !hasPositiveTextPrice)) {
      out.isNegotiable = true;
    }
    return out;
  }

  function mergeRecord(prev, next) {
    if (!prev) return next;
    const out = {
      adId: prev.adId,
      sellerId: next.sellerId || prev.sellerId
    };
    const sellerName = next.sellerName || prev.sellerName || '';
    if (sellerName) out.sellerName = sellerName;
    const title = next.title || prev.title || '';
    if (title) out.title = title;
    if (typeof next.companyAd === 'boolean') out.companyAd = next.companyAd;
    else if (typeof prev.companyAd === 'boolean') out.companyAd = prev.companyAd;
    if (typeof next.priceByn === 'number') out.priceByn = next.priceByn;
    else if (typeof prev.priceByn === 'number') out.priceByn = prev.priceByn;
    if (typeof next.isNegotiable === 'boolean') out.isNegotiable = next.isNegotiable;
    else if (typeof prev.isNegotiable === 'boolean') out.isNegotiable = prev.isNegotiable;
    return out;
  }

  function extractRecordsFromPayload(payload) {
    if (!payload || typeof payload !== 'object') return [];
    const byAdId = new Map();
    const seen = new WeakSet();
    const stack = [];

    // Push root; if Next.js __NEXT_DATA__ shape, prioritize initialState/pageProps on top of LIFO stack.
    stack.push(payload);
    if (!Array.isArray(payload) && payload.props && typeof payload.props === 'object') {
      if (payload.props.pageProps && typeof payload.props.pageProps === 'object') {
        stack.push(payload.props.pageProps);
      }
      if (payload.props.initialState && typeof payload.props.initialState === 'object') {
        stack.push(payload.props.initialState);
      }
    }

    let scanned = 0;
    while (stack.length > 0 && scanned < MAX_SCAN_NODES) {
      const node = stack.pop();
      if (!node || typeof node !== 'object') continue;
      if (seen.has(node)) continue;
      seen.add(node);
      scanned++;

      if (Array.isArray(node)) {
        for (let i = node.length - 1; i >= 0; i--) {
          const item = node[i];
          if (item && typeof item === 'object') stack.push(item);
        }
        continue;
      }

      const adId = extractAdIdFromNode(node);
      if (adId) {
        const owner = extractOwnerFromNode(node);
        if (owner && owner.sellerId) {
          const rec = { adId, sellerId: owner.sellerId };
          if (owner.sellerName) rec.sellerName = owner.sellerName;
          const title = cleanTitle(node.subject || node.title);
          if (title) rec.title = title;
          if (typeof node.company_ad === 'boolean') rec.companyAd = node.company_ad;
          else if (typeof node.companyAd === 'boolean') rec.companyAd = node.companyAd;
          const priceInfo = extractPriceInfo(node);
          if (typeof priceInfo.priceByn === 'number') rec.priceByn = priceInfo.priceByn;
          if (priceInfo.isNegotiable === true) rec.isNegotiable = true;
          byAdId.set(adId, mergeRecord(byAdId.get(adId), rec));
        }
      }

      const keys = Object.keys(node);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (SKIP_TRAVERSE_KEYS.has(k)) continue;
        const val = node[k];
        if (val && typeof val === 'object') stack.push(val);
      }
    }

    return Array.from(byAdId.values());
  }

  // ---------- LRU cache & postMessage bridge ----------
  const adCache = new Map();
  const pendingBatch = new Map();
  let flushTimer = null;

  function safePostMessage(payload) {
    try {
      if (typeof globalThis.postMessage === 'function') {
        globalThis.postMessage(payload, targetOrigin());
      }
    } catch { /* ignore */ }
  }

  function recordChanged(prev, next) {
    if (!prev) return true;
    return (
      prev.sellerId !== next.sellerId ||
      (prev.sellerName || '') !== (next.sellerName || '') ||
      (prev.title || '') !== (next.title || '') ||
      prev.companyAd !== next.companyAd ||
      prev.priceByn !== next.priceByn ||
      prev.isNegotiable !== next.isNegotiable
    );
  }

  function upsertCache(rec) {
    const prev = adCache.get(rec.adId);
    const merged = mergeRecord(prev, rec);
    const changed = recordChanged(prev, merged);
    if (prev) adCache.delete(rec.adId);
    adCache.set(rec.adId, merged);
    while (adCache.size > MAX_CACHE_SIZE) {
      const oldest = adCache.keys().next().value;
      if (oldest === undefined) break;
      adCache.delete(oldest);
    }
    return { record: merged, changed };
  }

  function sendRecords(records, source, requestId) {
    if (!records.length && source !== 'cache') return;
    if (!records.length) {
      const msg = { __kp: MSG_DATA, records: [], source };
      if (requestId !== undefined) msg.requestId = requestId;
      safePostMessage(msg);
      return;
    }
    for (let i = 0; i < records.length; i += POST_CHUNK_SIZE) {
      const slice = records.slice(i, i + POST_CHUNK_SIZE);
      const msg = { __kp: MSG_DATA, records: slice, source };
      if (requestId !== undefined) msg.requestId = requestId;
      safePostMessage(msg);
    }
  }

  function flushBatch() {
    flushTimer = null;
    if (pendingBatch.size === 0) return;
    const batch = Array.from(pendingBatch.values());
    pendingBatch.clear();
    sendRecords(batch, 'live');
  }

  function scheduleFlush() {
    if (pendingBatch.size >= 500) {
      if (flushTimer !== null) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      flushBatch();
      return;
    }
    if (flushTimer !== null) clearTimeout(flushTimer);
    flushTimer = setTimeout(flushBatch, DEBOUNCE_MS);
  }

  function ingestPayload(payload) {
    let records;
    try {
      records = extractRecordsFromPayload(payload);
    } catch {
      return;
    }
    if (!records.length) return;
    let queued = 0;
    for (let i = 0; i < records.length; i++) {
      const res = upsertCache(records[i]);
      if (res.changed) {
        pendingBatch.set(res.record.adId, res.record);
        queued++;
      }
    }
    if (queued > 0) scheduleFlush();
  }

  function processJsonText(text) {
    if (typeof text !== 'string' || text.length === 0 || text.length > MAX_JSON_CHARS) return;
    const trimmed = text.trim();
    if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    ingestPayload(parsed);
  }

  function getCacheSnapshot() {
    const out = [];
    adCache.forEach(v => out.push({ ...v }));
    return out;
  }

  // ---------- #__NEXT_DATA__ scanner ----------
  let lastNextDataText = '';

  function scanNextData() {
    try {
      const doc = globalThis.document;
      if (!doc || typeof doc.getElementById !== 'function') return;
      const script = doc.getElementById('__NEXT_DATA__');
      if (!script) return;
      const text = script.textContent || '';
      if (!text || text === lastNextDataText) return;
      lastNextDataText = text;
      processJsonText(text);
    } catch { /* ignore */ }
  }

  try {
    const doc = globalThis.document;
    if (doc) {
      scanNextData();
      if (doc.readyState === 'loading' && typeof doc.addEventListener === 'function') {
        doc.addEventListener('DOMContentLoaded', scanNextData, { once: true });
      }
    }
  } catch { /* ignore */ }

  // ---------- Message bridge listener (ISOLATED -> MAIN) ----------
  try {
    if (typeof globalThis.addEventListener === 'function') {
      globalThis.addEventListener('message', event => {
        try {
          if (!event || event.source !== globalThis) return;
          const expectedOrigin = targetOrigin();
          if (expectedOrigin !== '*' && event.origin !== expectedOrigin) return;
          const data = event.data;
          if (!data || typeof data !== 'object' || data.__kp !== MSG_REQUEST_CACHE) return;

          scanNextData();
          if (flushTimer !== null) {
            clearTimeout(flushTimer);
            flushTimer = null;
          }
          pendingBatch.clear();

          let records;
          if (Array.isArray(data.adIds) && data.adIds.length > 0) {
            records = [];
            for (let i = 0; i < data.adIds.length; i++) {
              const rec = adCache.get(String(data.adIds[i]));
              if (rec) records.push({ ...rec });
            }
          } else {
            records = getCacheSnapshot();
          }
          sendRecords(records, 'cache', data.requestId);
        } catch { /* ignore */ }
      });
    }
  } catch { /* ignore */ }

  // ---------- Passive fetch hook ----------
  try {
    const origFetch = globalThis.fetch;
    if (typeof origFetch === 'function') {
      globalThis.fetch = function kpFetch(input) {
        let reqUrl = '';
        let shouldInspect = false;
        try {
          reqUrl = urlFromInput(input);
          shouldInspect = isKufarUrl(reqUrl);
        } catch {
          shouldInspect = false;
        }

        const promise = origFetch.apply(this, arguments);

        if (shouldInspect && promise && typeof promise.then === 'function') {
          promise.then(res => {
            try {
              if (!res || !res.ok || res.status < 200 || res.status >= 300 || res.type === 'opaque') return;
              const finalUrl = res.url || reqUrl;
              if (finalUrl && !isKufarUrl(finalUrl)) return;
              const ct = String(res.headers && typeof res.headers.get === 'function' ? (res.headers.get('content-type') || '') : '').toLowerCase();
              const isJson = ct.includes('json') || ((!ct || ct.includes('text/plain')) && looksLikeJsonUrl(finalUrl));
              if (!isJson) return;
              const cl = Number(res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : 0);
              if (cl > MAX_JSON_CHARS) return;
              if (typeof res.clone !== 'function') return;
              const cloned = res.clone();
              if (typeof cloned.text === 'function') {
                cloned.text().then(text => {
                  try { processJsonText(text); } catch { /* ignore */ }
                }, () => {});
              } else if (typeof cloned.json === 'function') {
                cloned.json().then(obj => {
                  try { ingestPayload(obj); } catch { /* ignore */ }
                }, () => {});
              }
            } catch { /* ignore */ }
          }, () => {});
        }

        return promise;
      };
    }
  } catch { /* ignore */ }

  // ---------- Passive XMLHttpRequest hook ----------
  try {
    const XHR = globalThis.XMLHttpRequest;
    if (typeof XHR === 'function' && XHR.prototype) {
      const origOpen = XHR.prototype.open;
      const origSend = XHR.prototype.send;
      const xhrMeta = new WeakMap();

      if (typeof origOpen === 'function' && typeof origSend === 'function') {
        XHR.prototype.open = function kpXhrOpen(method, url) {
          try {
            const prev = xhrMeta.get(this);
            xhrMeta.set(this, {
              url: urlFromInput(url),
              listening: prev ? prev.listening : false
            });
          } catch { /* ignore */ }
          return origOpen.apply(this, arguments);
        };

        XHR.prototype.send = function kpXhrSend() {
          try {
            const meta = xhrMeta.get(this);
            if (meta && !meta.listening && isKufarUrl(meta.url)) {
              meta.listening = true;
              if (typeof this.addEventListener === 'function') {
                this.addEventListener('load', function onKpXhrLoad() {
                  try {
                    if (this.status < 200 || this.status >= 300) return;
                    const finalUrl = this.responseURL || (xhrMeta.get(this) && xhrMeta.get(this).url) || '';
                    if (!isKufarUrl(finalUrl)) return;
                    const rt = this.responseType || '';
                    if (rt === 'json') {
                      if (this.response && typeof this.response === 'object') ingestPayload(this.response);
                      return;
                    }
                    if (rt === '' || rt === 'text') {
                      let ct = '';
                      try { ct = String(this.getResponseHeader && this.getResponseHeader('content-type') || '').toLowerCase(); } catch { ct = ''; }
                      const isJson = ct.includes('json') || ((!ct || ct.includes('text/plain')) && looksLikeJsonUrl(finalUrl));
                      if (!isJson) return;
                      processJsonText(this.responseText);
                    }
                  } catch { /* ignore */ }
                });
              }
            }
          } catch { /* ignore */ }
          return origSend.apply(this, arguments);
        };
      }
    }
  } catch { /* ignore */ }

  // ---------- SPA navigation tracker ----------
  let lastNavUrl = safeLocationHref();

  function notifyNav(reason) {
    try {
      const nextUrl = safeLocationHref();
      if (!nextUrl || nextUrl === lastNavUrl) return;
      const prevUrl = lastNavUrl;
      lastNavUrl = nextUrl;
      safePostMessage({
        __kp: MSG_NAV,
        url: nextUrl,
        prevUrl,
        reason,
        ts: Date.now()
      });
      scanNextData();
    } catch { /* ignore */ }
  }

  try {
    const hist = globalThis.history;
    if (hist) {
      if (typeof hist.pushState === 'function') {
        const origPushState = hist.pushState;
        hist.pushState = function kpPushState() {
          const ret = origPushState.apply(this, arguments);
          notifyNav('pushState');
          return ret;
        };
      }
      if (typeof hist.replaceState === 'function') {
        const origReplaceState = hist.replaceState;
        hist.replaceState = function kpReplaceState() {
          const ret = origReplaceState.apply(this, arguments);
          notifyNav('replaceState');
          return ret;
        };
      }
    }
    if (typeof globalThis.addEventListener === 'function') {
      globalThis.addEventListener('popstate', () => notifyNav('popstate'));
      globalThis.addEventListener('hashchange', () => notifyNav('hashchange'));
    }
  } catch { /* ignore */ }

  // ---------- Optional test export hook (for Node vm / unit tests) ----------
  try {
    if (globalThis.__KP_TEST_EXPORT__) {
      const testApi = Object.freeze({
        MSG_DATA,
        MSG_REQUEST_CACHE,
        MSG_NAV,
        MAX_CACHE_SIZE,
        extractRecordsFromPayload,
        isKufarUrl,
        getCacheSnapshot
      });
      if (typeof globalThis.__KP_TEST_EXPORT__ === 'function') {
        globalThis.__KP_TEST_EXPORT__(testApi);
      } else if (typeof globalThis.__KP_TEST_EXPORT__ === 'object') {
        Object.assign(globalThis.__KP_TEST_EXPORT__, testApi);
      } else {
        globalThis.__KP_TEST_EXPORT__ = testApi;
      }
    }
  } catch { /* ignore */ }
})();
