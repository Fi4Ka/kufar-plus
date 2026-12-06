/* Kufar+ v0.5 — read-only index of listings from blocked sellers.
   Query the same public seller-filtered listing endpoint used for profile ads.
   Never touch messages or modify anything on Kufar's servers. */
if (typeof importScripts === 'function') {
  try { importScripts('storage.js', 'shared.js', 'snapshots_db.js', 'kufar_api.js', 'deal_scorer.js', 'multisearch/multisearch_store.js'); } catch { /* ignore in test harness */ }
}

function isKufarHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/\.$/, '');
  return h === 'kufar.by' || (h.endsWith('.kufar.by') && /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.kufar\.by$/.test(h));
}

function isTrustedSender(sender) {
  const ownId = globalThis.chrome?.runtime?.id;
  if (!sender || !ownId || sender.id !== ownId) return false;
  if (sender.url) {
    try {
      const u = new URL(sender.url);
      const isKufar = u.protocol === 'https:' && isKufarHost(u.hostname);
      const isExt = ['chrome-extension:', 'moz-extension:'].includes(u.protocol);
      if (!isKufar && !isExt) return false;
    } catch { return false; }
  }
  return true;
}

(() => {
  'use strict';

  const ENDPOINTS = [
    'https://cre-api.kufar.by/ads-search/v1/engine/v1/search/rendered-paginated',
    'https://api.kufar.by/search-api/v2/search/rendered-paginated',
    'https://cre-api-v2.kufar.by/items-search/v1/engine/v1/search/rendered-paginated'
  ];
  // Follow the seller's listing pagination; 30 pages is a safety bound, not a promise
  // to index the entire inventory of unusually large stores.
  const PAGE_CAP = 30;
  const PAGE_SIZE = 200;
  const TTL_MS = 5 * 60 * 1000;
  const MAX_CACHE_SELLERS = 500;
  const SESSION_SELLER_CACHE_KEY = 'kpSellerIndexSessionV1';
  const cache = new Map();
  let sessionHydrated = false;
  let sessionHydratePromise = null;
  let sessionWriteTimer = null;
  const validSellerId = id => typeof id === 'string' && /^[a-z\d:_-]{2,120}$/i.test(id);
  const validAdId = id => /^\d{4,16}$/.test(String(id ?? '')) ? String(id) : '';

  function sessionArea() {
    try { return globalThis.chrome?.storage?.session || null; } catch { return null; }
  }

  function sessionCall(method, arg) {
    return new Promise(resolve => {
      const area = sessionArea();
      if (!area || typeof area[method] !== 'function') return resolve(null);
      let settled = false;
      const done = val => { if (!settled) { settled = true; resolve(val ?? null); } };
      try {
        const ret = area[method](arg, val => {
          void globalThis.chrome?.runtime?.lastError;
          done(val);
        });
        if (ret && typeof ret.then === 'function') ret.then(done, () => done(null));
      } catch {
        done(null);
      }
    });
  }

  function hydrateSellerSessionCache() {
    if (sessionHydrated) return Promise.resolve();
    if (sessionHydratePromise) return sessionHydratePromise;
    sessionHydratePromise = sessionCall('get', SESSION_SELLER_CACHE_KEY).then(raw => {
      sessionHydrated = true;
      const rows = Array.isArray(raw?.[SESSION_SELLER_CACHE_KEY]?.entries) ? raw[SESSION_SELLER_CACHE_KEY].entries : [];
      const now = Date.now();
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        if (!Array.isArray(row)) continue;
        const sid = row[0];
        const ts = Number(row[1]);
        const res = row[2];
        if (!validSellerId(sid) || !Number.isFinite(ts) || now - ts >= TTL_MS || !res || typeof res !== 'object') continue;
        if (!cache.has(sid)) {
          cache.set(sid, {ts, result: res});
          while (cache.size > MAX_CACHE_SELLERS) {
            const oldest = cache.keys().next().value;
            if (oldest === undefined) break;
            cache.delete(oldest);
          }
        }
      }
    }, () => { sessionHydrated = true; });
    return sessionHydratePromise;
  }

  function scheduleSessionPersist() {
    if (!sessionArea()) return;
    if (sessionWriteTimer) return;
    sessionWriteTimer = setTimeout(() => {
      sessionWriteTimer = null;
      const now = Date.now();
      const entries = [];
      for (const [sid, entry] of cache) {
        if (!entry || now - entry.ts >= TTL_MS) {
          cache.delete(sid);
          continue;
        }
        entries.push([sid, entry.ts, entry.result]);
      }
      const bounded = entries.length > MAX_CACHE_SELLERS ? entries.slice(entries.length - MAX_CACHE_SELLERS) : entries;
      sessionCall('set', {[SESSION_SELLER_CACHE_KEY]: {v: 1, entries: bounded}});
    }, 150);
  }

  function setCacheEntry(sellerId, entry) {
    if (cache.has(sellerId)) cache.delete(sellerId);
    cache.set(sellerId, entry);
    while (cache.size > MAX_CACHE_SELLERS) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    scheduleSessionPersist();
  }

  function ownerId(ad) {
    if (!ad || typeof ad !== 'object') return '';
    const from = [ad.account_id, ad.accountId, ad.seller_account_id, ad.sellerAccountId, ad.seller_id,
      ad.sellerId, ad.user_id, ad.userId, ad.owner_id, ad.ownerId,
      ad.seller?.id, ad.seller?.account_id, ad.user?.id, ad.account?.id, ad.owner?.id];
    return String(from.find(x => validSellerId(String(x ?? ''))) ?? '');
  }

  function getPage(data) {
    const ads = data?.ads ?? data?.items ?? data?.listings ?? data?.data?.ads;
    if (!Array.isArray(ads)) return null;
    const next = data?.pagination?.pages?.find(x => x?.label === 'next')?.token
      ?? data?.pagination?.next_cursor ?? data?.next_cursor ?? data?.nextCursor ?? null;
    return {ads, next: typeof next === 'string' && next.length < 2000 ? next : null};
  }

  async function requestPage(endpoint, sellerId, cursor = '', deadline = Date.now()+18000) {
    const url = new URL(endpoint);
    url.searchParams.set('atid', sellerId);
    url.searchParams.set('lang', 'ru');
    url.searchParams.set('sort', 'lst.d');
    url.searchParams.set('size', String(PAGE_SIZE));
    if (cursor) url.searchParams.set('cursor', cursor);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), Math.max(200,Math.min(4000,deadline-Date.now())));
    try {
      const response = await fetch(url.toString(), {
        signal: controller.signal, credentials: 'omit', headers: {Accept: 'application/json'}
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const result = getPage(await response.json());
      if (!result) throw new Error('Unexpected seller search response');
      return result;
    } finally { clearTimeout(timeout); }
  }

  async function queryEndpoint(endpoint, sellerId, deadline) {
    const matching = new Set();
    const visitedCursors = new Set();
    let cursor = '';
    let filterVerified = false;
    for (let pageNo = 0; pageNo < PAGE_CAP; pageNo++) {
      if (Date.now() > deadline-300) return {adIds:[...matching],complete:false,error:'Проверка продолжается после ограничения по времени'};
      let page;
      try { page = await requestPage(endpoint, sellerId, cursor, deadline); }
      catch (error) {
        if (pageNo > 0 && matching.size) return {adIds: [...matching], complete: false,
          error: `Не удалось загрузить следующую страницу: ${String(error?.message || error)}`};
        throw error;
      }
      const {ads, next} = page;
      if (pageNo === 0) {
        // An empty result could mean an empty account *or* an obsolete endpoint.
        // Do not falsely claim that all listings have been checked.
        if (!ads.length) throw new Error('По идентификатору профиля объявления не получены');
        // First, trust matching owner IDs from the actual seller-filtered result.
        filterVerified = ads.some(ad => ownerId(ad) === sellerId);
        if (!filterVerified) {
          // Some Kufar responses omit owner IDs or use different public/internal IDs.
          // Verify that the endpoint really applies `atid`: a nonexistent seller must
          // return no listings. Otherwise it may be returning the global feed.
          const negative = await requestPage(endpoint, 'KP_no_such_seller_20261029', '', deadline);
          if (negative.ads.length) throw new Error('Куфар не подтвердил список объявлений продавца');
          filterVerified = true;
        }
      }
      if (!filterVerified) throw new Error('Не подтверждён фильтр продавца');
      // If we verified the atid parameter, the whole page is the seller's listing.
      // Explicit foreign owners would be a reason to reject, never to hide them.
      const foreign = ads.filter(ad => ownerId(ad) && ownerId(ad) !== sellerId);
      const directMatch = ads.some(ad => ownerId(ad) === sellerId);
      if (foreign.length && directMatch) {
        throw new Error('Не удалось точно отделить объявления продавца');
      }
      for (const ad of ads) {
        // If owner IDs can be matched directly, reject foreign-owner records.
        // Otherwise trust the independently verified `atid` filter.
        const owner = ownerId(ad);
        if (directMatch && owner && owner !== sellerId) continue;
        const adId = validAdId(ad.ad_id ?? ad.adId ?? ad.id ?? ad.listing_id);
        if (adId) matching.add(adId);
      }
      if (!next) return {adIds: [...matching], complete: true};
      if (visitedCursors.has(next)) return {adIds: [...matching], complete: false,
        error: 'Повторился указатель следующей страницы'};
      if (pageNo === PAGE_CAP - 1) return {adIds: [...matching], complete: false,
        error: 'Слишком много страниц у продавца; список проверен частично'};
      visitedCursors.add(next);
      cursor = next;
    }
    return {adIds: [...matching], complete: false, error: 'Превышен предел проверки'};
  }

  async function loadSeller(sellerId, force = false, deadline = Date.now()+18000) {
    await hydrateSellerSessionCache();
    const cached = cache.get(sellerId);
    if (!force && cached && Date.now() - cached.ts < TTL_MS) return cached.result;
    let lastError = '';
    let bestPartial = null;
    for (const endpoint of ENDPOINTS) {
      if(Date.now()>deadline-300) break;
      try {
        const result = await queryEndpoint(endpoint, sellerId, deadline);
        if (result.complete) {
          setCacheEntry(sellerId, {ts: Date.now(), result});
          return result;
        }
        if (!bestPartial || result.adIds.length > bestPartial.adIds.length) bestPartial = result;
      } catch (error) { lastError = String(error?.message || error); }
    }
    const result = bestPartial || {adIds: [], complete: false,
      error: lastError || 'Не удалось получить объявления продавца'};
    setCacheEntry(sellerId, {ts: Date.now(), result});
    return result;
  }

  async function fetchBlocked(sellers, force) {
    const ids = [...new Set((Array.isArray(sellers) ? sellers : []).filter(validSellerId))];
    const merged = new Set();
    const adOwners = {};
    const unresolved = [];
    let incomplete = 0;
    const deadline=Date.now()+18000;
    for (let offset = 0; offset < ids.length; offset += 3) {
      if(Date.now()>deadline-300) { incomplete+=ids.length-offset; unresolved.push({seller:'other',error:'Проверка ограничена 18 секундами, часть продавцов не проверена'});break; }
      const group = await Promise.all(ids.slice(offset, offset + 3).map(id => loadSeller(id, force, deadline)));
      group.forEach((result, i) => {
        const sellerId = ids[offset + i];
        for (const adId of result.adIds) {
          merged.add(adId);
          if (!(adId in adOwners)) adOwners[adId] = sellerId;
        }
        if (result.error) unresolved.push({seller: sellerId, error: result.error});
        if (!result.complete) incomplete++;
      });
    }
    return {ok: true, adIds: [...merged], adOwners, checked: ids.length, incomplete, unresolved};
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type !== 'KP_FETCH_BLOCKED_ADS') return false;
    if (!isTrustedSender(sender)) return false;
    fetchBlocked(message.sellers, message.force === true).then(sendResponse)
      .catch(error => sendResponse({ok: false, error: String(error?.message || error)}));
    return true;
  });
})();

/* Bookmark Snapshots router (IndexedDB in extension background origin). */
(() => {
  'use strict';

  const SNAPSHOT_TYPES = new Set([
    'KP_SNAPSHOT_SAVE',
    'KP_SNAPSHOT_LIST',
    'KP_SNAPSHOT_GET',
    'KP_SNAPSHOT_IDS',
    'KP_SNAPSHOT_REPOST_SEEDS',
    'KP_SNAPSHOT_LINK_RESURRECTED',
    'KP_SNAPSHOT_UPDATE_META',
    'KP_SNAPSHOT_MARK_REMOVED',
    'KP_SNAPSHOT_DELETE',
    'KP_SNAPSHOT_CHECK_STATUS'
  ]);

  const REMOVED_TEXT_RE = /(?:объявление\s+(?:не\s+найдено|удалено|снято\s+с\s+публикации|больше\s+не\s+доступно|неактивно)|снято\s+с\s+публикации|снято\s+с\s+продажи|товар\s+продан|такого\s+объявления\s+нет|страница\s+не\s+найдена)/i;

  function detectRemovedHtml(html) {
    const sample = String(html || '').slice(0, 650000);
    if (!sample) return false;
    const nextMatch = sample.match(/<script[^>]+id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
    if (nextMatch && nextMatch[1]) {
      try {
        const data = JSON.parse(nextMatch[1]);
        if (data?.page === '/404' || data?.page === '/_error') return true;
        if (data?.props?.pageProps?.statusCode === 404 || data?.props?.pageProps?.statusCode === 410) return true;
        const adErr = data?.props?.initialState?.adView?.error || data?.props?.pageProps?.adView?.error;
        if (adErr && (adErr.status === 404 || adErr.code === 404 || adErr === true)) return true;
      } catch { /* ignore malformed SSR block */ }
    }
    const visible = sample
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ');
    return REMOVED_TEXT_RE.test(visible);
  }

  const INACTIVE_SNAPSHOT_ERROR = 'Объявление уже неактивно — сохранить его в слепок нельзя';

  function decodeHtmlEntities(str) {
    return String(str ?? '')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;|&apos;/gi, "'")
      .replace(/&laquo;/gi, '«')
      .replace(/&raquo;/gi, '»')
      .replace(/&mdash;/gi, '—')
      .replace(/&ndash;/gi, '–')
      .replace(/&#(\d{2,6});/g, (_, code) => {
        const n = Number(code);
        return Number.isFinite(n) && n >= 32 && n <= 0x10ffff ? String.fromCodePoint(n) : ' ';
      })
      .replace(/&#x([0-9a-f]{2,6});/gi, (_, hex) => {
        const n = parseInt(hex, 16);
        return Number.isFinite(n) && n >= 32 && n <= 0x10ffff ? String.fromCodePoint(n) : ' ';
      });
  }

  function cleanHtmlToDescription(raw) {
    if (raw === null || raw === undefined) return '';
    return decodeHtmlEntities(
      String(raw)
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(?:p|div|li|tr|h[1-6]|section|article)>/gi, '\n')
        .replace(/<[^>]*>/g, ' ')
    )
      .replace(/[<>]/g, '')
      .replace(/\r\n?/g, '\n')
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]+/g, '')
      .replace(/[ \t\f\v]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
      .slice(0, 4000);
  }

  function extractDescriptionFromHtml(html, adId = '') {
    const sample = String(html || '').slice(0, 800000);
    if (!sample) return '';
    const targetId = String(adId || '').trim();

    // 1. __NEXT_DATA__ JSON extraction
    const nextMatch = sample.match(/<script[^>]+id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
    if (nextMatch && nextMatch[1]) {
      try {
        const data = JSON.parse(nextMatch[1]);
        const directNodes = [
          data?.props?.initialState?.adView?.data,
          data?.props?.pageProps?.adView?.data,
          data?.props?.pageProps?.ad_view,
          data?.props?.pageProps?.ad
        ];
        for (let i = 0; i < directNodes.length; i++) {
          const dn = directNodes[i];
          if (!dn || typeof dn !== 'object') continue;
          const desc = cleanHtmlToDescription(dn.body || dn.description || dn.ad_view?.body || '');
          if (desc) return desc;
        }
        const stack = [data?.props?.initialState || data?.props?.pageProps || data];
        const seen = new WeakSet();
        let scanned = 0;
        let fallbackDesc = '';
        while (stack.length && scanned++ < 20000) {
          const node = stack.pop();
          if (!node || typeof node !== 'object' || seen.has(node)) continue;
          seen.add(node);
          if (Array.isArray(node)) {
            for (let i = 0; i < node.length; i++) if (node[i] && typeof node[i] === 'object') stack.push(node[i]);
            continue;
          }
          const id = String(node.ad_id ?? node.adId ?? node.list_id ?? '');
          const candidate = typeof node.body === 'string' && node.body.trim()
            ? node.body
            : (typeof node.description === 'string' && node.description.trim() ? node.description : '');
          if (candidate) {
            const cleaned = cleanHtmlToDescription(candidate);
            if (cleaned) {
              if (targetId && id === targetId) return cleaned;
              if (!fallbackDesc || cleaned.length > fallbackDesc.length) fallbackDesc = cleaned;
            }
          }
          for (const [k, v] of Object.entries(node)) {
            if (v && typeof v === 'object' && !['images', 'photos', 'parameters', 'ad_parameters', 'facets', 'translations'].includes(k)) {
              stack.push(v);
            }
          }
        }
        if (fallbackDesc) return fallbackDesc;
      } catch { /* fall through to semantic HTML fallback */ }
    }

    // 2. Semantic HTML fallbacks (zero hashed classes)
    const stripped = sample
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ');

    const semanticPatterns = [
      /<[a-z0-9]+\b[^>]*\bitemprop=["']description["'][^>]*>([\s\S]*?)<\/[a-z0-9]+>/i,
      /<[a-z0-9]+\b[^>]*\bdata-name=["']ad_description["'][^>]*>([\s\S]*?)<\/[a-z0-9]+>/i,
      /<[a-z0-9]+\b[^>]*\bdata-testid=["'][^"']*description[^"']*["'][^>]*>([\s\S]*?)<\/[a-z0-9]+>/i,
      /<h[2-4]\b[^>]*>\s*Описание\s*<\/h[2-4]>\s*<(?:div|p|section)\b[^>]*>([\s\S]*?)<\/(?:div|p|section)>/i
    ];
    for (let i = 0; i < semanticPatterns.length; i++) {
      const m = stripped.match(semanticPatterns[i]);
      if (m && m[1]) {
        const cleaned = cleanHtmlToDescription(m[1]);
        if (cleaned) return cleaned;
      }
    }

    const ogMatch = sample.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i) ||
      sample.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:description["']/i);
    if (ogMatch && ogMatch[1]) {
      return cleanHtmlToDescription(ogMatch[1]);
    }
    return '';
  }

  function extractUsdPriceFromHtml(html, adId = '') {
    const sample = String(html || '').slice(0, 800000);
    const nextMatch = sample.match(/<script[^>]+id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
    if (!nextMatch || !nextMatch[1]) return null;
    try {
      const data = JSON.parse(nextMatch[1]);
      const targetId = String(adId || '').trim();
      const stack = [data?.props?.initialState || data?.props?.pageProps || data];
      const seen = new WeakSet();
      let scanned = 0;
      let fallback = null;
      while (stack.length && scanned++ < 20000) {
        const node = stack.pop();
        if (!node || typeof node !== 'object' || seen.has(node)) continue;
        seen.add(node);
        if (Array.isArray(node)) {
          for (let i = 0; i < node.length; i++) if (node[i] && typeof node[i] === 'object') stack.push(node[i]);
          continue;
        }
        const id = String(node.ad_id ?? node.adId ?? node.list_id ?? '');
        const usd = parseKopecksPositive(node.price_usd ?? node.priceUsd);
        if (usd !== null) {
          if (targetId && id === targetId) return usd;
          if (fallback === null) fallback = usd;
        }
        for (const [k, v] of Object.entries(node)) {
          if (v && typeof v === 'object' && !['images', 'photos', 'parameters', 'ad_parameters', 'facets', 'translations'].includes(k)) {
            stack.push(v);
          }
        }
      }
      return fallback;
    } catch {
      return null;
    }
  }

  function formatBynNumber(n) {
    const r = Math.round(n * 100) / 100;
    return Number.isInteger(r) ? String(r) : r.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
  }

  function parseKopecksPositive(raw) {
    if (raw === undefined || raw === null || raw === '') return null;
    if (typeof raw === 'number') {
      if (!Number.isFinite(raw) || raw <= 0) return null;
      return Math.round((raw / 100) * 100) / 100;
    }
    const s = String(raw).trim();
    if (!/^\d+$/.test(s)) return null;
    const n = Number(s);
    if (!Number.isFinite(n) || n <= 0) return null;
    return Math.round((n / 100) * 100) / 100;
  }

  function extractBynPriceFromHtml(html, adId = '') {
    const sample = String(html || '').slice(0, 650000);
    if (!sample) return {priceByn: null, priceText: ''};

    // 1. Primary: #__NEXT_DATA__ price_byn (in kopecks / 100)
    const nextMatch = sample.match(/<script[^>]+id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
    if (nextMatch && nextMatch[1]) {
      try {
        const data = JSON.parse(nextMatch[1]);
        const targetId = String(adId || '').trim();
        const direct = data?.props?.initialState?.adView?.data || data?.props?.pageProps?.adView?.data || data?.props?.pageProps?.ad;
        const candidates = [];
        if (direct && typeof direct === 'object') candidates.push(direct);
        const stack = [data?.props?.initialState || data?.props?.pageProps || data];
        const seen = new WeakSet();
        for (let scanned = 0; stack.length && scanned < 15000; scanned++) {
          const node = stack.pop();
          if (!node || typeof node !== 'object' || seen.has(node)) continue;
          seen.add(node);
          if (Array.isArray(node)) {
            for (const item of node) if (item && typeof item === 'object') stack.push(item);
            continue;
          }
          if ('price_byn' in node || 'priceByn' in node) {
            const nodeId = String(node.ad_id ?? node.adId ?? node.list_id ?? node.id ?? '');
            if (!targetId || !nodeId || nodeId === targetId) candidates.push(node);
          }
          for (const [k, v] of Object.entries(node)) {
            if (v && typeof v === 'object' && !['images', 'photos', 'parameters', 'ad_parameters', 'facets', 'translations'].includes(k)) {
              stack.push(v);
            }
          }
        }
        for (const cand of candidates) {
          const rawByn = 'price_byn' in cand ? cand.price_byn : cand.priceByn;
          const byn = parseKopecksPositive(rawByn);
          if (byn !== null && byn > 0) {
            return {priceByn: byn, priceText: `${formatBynNumber(byn)} BYN`};
          }
          if (rawByn === '0' || rawByn === 0) {
            const rawUsd = 'price_usd' in cand ? cand.price_usd : cand.priceUsd;
            if (rawUsd === undefined || rawUsd === '0' || rawUsd === 0) {
              return {priceByn: null, priceText: ''};
            }
          }
        }
      } catch { /* fallback to regex below */ }
    }

    // 2. Fallback: safe visible-text regex (р., руб., BYN, Br, Б with Б/у & Договорная guards)
    const visible = sample
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\u00a0/g, ' ')
      .replace(/\s+/g, ' ')
      .replace(/(?:доставк[а-яё]*|рассрочк[а-яё]*|пересылк[а-яё]*)[^\d]{0,14}\d[\d\s.,]*\s*(?:р\.?|руб\.?|byn|br|б\.?)(?![\/a-zа-яё\d])/gi, ' ');

    const m = visible.match(/(?:^|[^\d.,])(\d{1,3}(?:\s\d{3})+|\d+)(?:[.,](\d{1,2}))?\s*(?:р\.?|руб\.?|byn|br|б\.?)(?![\/a-zа-яё\d])/i);
    if (m) {
      const whole = Number(m[1].replace(/\s+/g, ''));
      const val = m[2] ? Number(`${whole}.${m[2]}`) : whole;
      if (Number.isFinite(val) && val > 0) {
        const rounded = Math.round(val * 100) / 100;
        return {priceByn: rounded, priceText: `${formatBynNumber(rounded)} BYN`};
      }
    }
    if (/договорн/i.test(visible)) return {priceByn: null, priceText: ''};
    return {priceByn: null, priceText: ''};
  }

  globalThis.extractBynPriceFromHtml = extractBynPriceFromHtml;

  async function checkSnapshotLiveStatus(DB, adId) {
    const snap = await DB.getSnapshot(adId);
    if (!snap) throw new Error('Слепок объявления не найден');

    const oldPrice = (typeof snap.priceByn === 'number' && Number.isFinite(snap.priceByn) && snap.priceByn > 0)
      ? Math.round(snap.priceByn * 100) / 100
      : null;
    const oldPriceUsd = (typeof snap.priceUsd === 'number' && Number.isFinite(snap.priceUsd) && snap.priceUsd > 0)
      ? Math.round(snap.priceUsd * 100) / 100
      : null;

    let targetUrl;
    try {
      targetUrl = new URL(snap.url);
    } catch {
      throw new Error('Некорректный адрес сохранённого объявления');
    }
    if (targetUrl.protocol !== 'https:' || !isKufarHost(targetUrl.hostname)) {
      throw new Error('Проверка доступна только для страниц Куфара');
    }
    const expectedPathRe = new RegExp(`^\\/(?:item|vi)\\/(?:[^/?#]+\\/)*${snap.adId}(?:[/?#]|$)`);
    if (!expectedPathRe.test(targetUrl.pathname)) {
      throw new Error('Некорректный адрес сохранённого объявления');
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    let response;
    try {
      response = await fetch(targetUrl.toString(), {
        method: 'GET',
        credentials: 'omit',
        redirect: 'follow',
        signal: controller.signal,
        headers: {Accept: 'text/html,application/xhtml+xml'}
      });
    } catch {
      clearTimeout(timer);
      throw new Error('Не удалось связаться с Куфаром. Проверьте подключение к интернету.');
    }

    const saveStatus = async (status, pricePatch = null) => {
      if (typeof DB.markSnapshotStatus === 'function') {
        return DB.markSnapshotStatus(snap.adId, status, pricePatch);
      }
      if (status === 'removed') return DB.markSnapshotRemoved(snap.adId, Date.now());
      return DB.updateSnapshotMeta(snap.adId, {status: 'active', statusCheckedAt: Date.now()});
    };

    try {
      if (response.status === 404 || response.status === 410) {
        const updated = await saveStatus('removed');
        return {ok: true, status: 'removed', snapshot: updated, priceChanged: false, oldPrice, newPrice: oldPrice, deltaByn: 0};
      }

      if (response.url) {
        let finalUrl;
        try { finalUrl = new URL(response.url); } catch { finalUrl = null; }
        if (finalUrl) {
          if (finalUrl.protocol !== 'https:' || !isKufarHost(finalUrl.hostname)) {
            throw new Error('Не удалось проверить страницу объявления');
          }
          if (!expectedPathRe.test(finalUrl.pathname)) {
            const updated = await saveStatus('removed');
            return {ok: true, status: 'removed', snapshot: updated, priceChanged: false, oldPrice, newPrice: oldPrice, deltaByn: 0};
          }
        }
      }

      if (!response.ok) {
        throw new Error(`Куфар временно вернул ошибку (${response.status})`);
      }

      const html = await response.text();
      if (detectRemovedHtml(html)) {
        const updated = await saveStatus('removed');
        return {ok: true, status: 'removed', snapshot: updated, priceChanged: false, oldPrice, newPrice: oldPrice, deltaByn: 0};
      }

      const extracted = extractBynPriceFromHtml(html, snap.adId);
      const extractedUsd = extractUsdPriceFromHtml(html, snap.adId);
      const isUsdHost = targetUrl.hostname.toLowerCase().startsWith('auto.') || targetUrl.hostname.toLowerCase().startsWith('re.');
      const pricePatch = extracted.priceByn !== null ? extracted : null;
      let updated = await saveStatus('active', pricePatch);
      if (extractedUsd !== null && typeof DB.saveSnapshot === 'function') {
        const savedUsd = await DB.saveSnapshot({
          adId: snap.adId,
          priceUsd: extractedUsd,
          status: 'active',
          statusCheckedAt: updated?.statusCheckedAt || Date.now()
        });
        if (savedUsd) updated = savedUsd;
      }
      const newPrice = extracted.priceByn !== null ? extracted.priceByn : oldPrice;
      const newPriceUsd = extractedUsd !== null ? extractedUsd : oldPriceUsd;
      const bynChanged = Boolean(oldPrice !== null && extracted.priceByn !== null && Math.abs(extracted.priceByn - oldPrice) >= 0.005);
      const usdChanged = Boolean(oldPriceUsd !== null && extractedUsd !== null && Math.abs(extractedUsd - oldPriceUsd) >= 0.5);
      const deltaByn = bynChanged ? Math.round((extracted.priceByn - oldPrice) * 100) / 100 : 0;
      const deltaUsd = usdChanged ? Math.round((extractedUsd - oldPriceUsd) * 100) / 100 : 0;
      const priceChanged = (isUsdHost && oldPriceUsd !== null && extractedUsd !== null) ? usdChanged : (bynChanged || usdChanged);
      return {
        ok: true,
        status: 'active',
        snapshot: updated,
        priceChanged,
        oldPrice,
        newPrice,
        deltaByn,
        oldPriceUsd,
        newPriceUsd,
        deltaUsd
      };
    } finally {
      clearTimeout(timer);
    }
  }

  function notifySnapshotsUpdated() {
    try {
      globalThis.chrome?.storage?.local?.set?.({kpSnapshotsUpdatedAt: Date.now()});
    } catch { /* ignore */ }
  }

  async function handleSnapshotMessage(message) {
    const DB = globalThis.KufarSnapshotsDB;
    if (!DB) throw new Error('Хранилище закладок временно недоступно');

    switch (message.type) {
      case 'KP_SNAPSHOT_SAVE': {
        const raw = {...(message.snapshot || {})};
        if (raw.isRemoved === true || raw.status === 'removed') {
          return {ok: false, inactive: true, error: INACTIVE_SNAPSHOT_ERROR};
        }
        const curDescLen = String(raw.description || '').trim().length;
        if (curDescLen < 30 && typeof raw.url === 'string' && raw.url.trim() && typeof globalThis.fetch === 'function') {
          let fetchUrl = null;
          try {
            const u = new URL(raw.url.trim());
            if (u.protocol === 'https:' && !u.username && !u.password && isKufarHost(u.hostname)) {
              fetchUrl = u.href;
            }
          } catch { fetchUrl = null; }

          if (fetchUrl) {
            const controller = typeof AbortController === 'function' ? new AbortController() : null;
            const timer = controller ? setTimeout(() => { try { controller.abort(); } catch { /* ignore */ } }, 6000) : null;
            try {
              const fetchOpts = {
                method: 'GET',
                credentials: 'omit',
                redirect: 'follow',
                headers: {Accept: 'text/html'}
              };
              if (controller) fetchOpts.signal = controller.signal;
              const response = await globalThis.fetch(fetchUrl, fetchOpts);
              if (response.status === 404 || response.status === 410) {
                return {ok: false, inactive: true, error: INACTIVE_SNAPSHOT_ERROR};
              }
              if (response.url) {
                let finalUrl = null;
                try { finalUrl = new URL(response.url); } catch { finalUrl = null; }
                if (finalUrl) {
                  if (finalUrl.protocol !== 'https:' || !isKufarHost(finalUrl.hostname)) {
                    fetchUrl = null;
                  } else if (!/^\/(?:item|vi)\//i.test(finalUrl.pathname)) {
                    return {ok: false, inactive: true, error: INACTIVE_SNAPSHOT_ERROR};
                  }
                }
              }
              if (fetchUrl && response.ok) {
                const html = await response.text();
                if (detectRemovedHtml(html)) {
                  return {ok: false, inactive: true, error: INACTIVE_SNAPSHOT_ERROR};
                }
                const extractedDesc = extractDescriptionFromHtml(html, raw.adId);
                if (extractedDesc && extractedDesc.length > curDescLen) {
                  raw.description = extractedDesc;
                }
                if (raw.priceByn === null || raw.priceByn === undefined) {
                  const extPrice = extractBynPriceFromHtml(html, raw.adId);
                  if (extPrice.priceByn !== null) {
                    raw.priceByn = extPrice.priceByn;
                    if (!raw.priceText && extPrice.priceText) raw.priceText = extPrice.priceText;
                  }
                }
                if (raw.priceUsd === null || raw.priceUsd === undefined) {
                  const extUsd = extractUsdPriceFromHtml(html, raw.adId);
                  if (extUsd !== null) raw.priceUsd = extUsd;
                }
              }
            } catch {
              // Network or timeout error during enrichment: still allow saving snapshot with available fields.
            } finally {
              if (timer !== null) clearTimeout(timer);
            }
          }
        }
        if (raw.imageUrl && !raw.thumbnailDataUrl && typeof DB.fetchAndCompressThumbnail === 'function') {
          raw.thumbnailDataUrl = await DB.fetchAndCompressThumbnail(raw.imageUrl);
        }
        const snapshot = await DB.saveSnapshot(raw);
        if (!snapshot) throw new Error('Не удалось сохранить слепок объявления');
        notifySnapshotsUpdated();
        return {ok: true, snapshot};
      }
      case 'KP_SNAPSHOT_LIST': {
        if (typeof DB.listSnapshotsAndSummary === 'function') {
          const res = await DB.listSnapshotsAndSummary(message.filter || {});
          return {
            ok: true,
            snapshots: res.items,
            folders: res.folders,
            tags: res.tags,
            total: res.totalCount
          };
        }
        const [snapshots, summary] = await Promise.all([
          DB.listSnapshots(message.filter || {}),
          DB.listFoldersAndTags()
        ]);
        return {
          ok: true,
          snapshots,
          folders: summary.folders,
          tags: summary.tags,
          total: summary.total
        };
      }
      case 'KP_SNAPSHOT_GET': {
        const snapshot = await DB.getSnapshot(message.adId);
        return {ok: true, snapshot};
      }
      case 'KP_SNAPSHOT_IDS': {
        const ids = await DB.getSnapshotIds();
        return {ok: true, ids};
      }
      case 'KP_SNAPSHOT_REPOST_SEEDS': {
        const seeds = typeof DB.listRepostSeeds === 'function' ? await DB.listRepostSeeds() : [];
        return {ok: true, seeds};
      }
      case 'KP_SNAPSHOT_LINK_RESURRECTED': {
        if (typeof DB.linkResurrectedAd !== 'function') return {ok: false, error: 'Недоступно'};
        const snapshot = await DB.linkResurrectedAd(message.snapshotAdId, message.payload || {});
        if (snapshot) notifySnapshotsUpdated();
        return {ok: Boolean(snapshot), snapshot};
      }
      case 'KP_SNAPSHOT_UPDATE_META': {
        const snapshot = await DB.updateSnapshotMeta(message.adId, message.patch || {});
        if (!snapshot) throw new Error('Слепок объявления не найден');
        notifySnapshotsUpdated();
        return {ok: true, snapshot};
      }
      case 'KP_SNAPSHOT_MARK_REMOVED': {
        const snapshot = await DB.markSnapshotRemoved(message.adId, Date.now());
        notifySnapshotsUpdated();
        return {ok: true, snapshot};
      }
      case 'KP_SNAPSHOT_DELETE': {
        const deleted = await DB.deleteSnapshot(message.adId);
        notifySnapshotsUpdated();
        return {ok: true, deleted};
      }
      case 'KP_SNAPSHOT_CHECK_STATUS': {
        const res = await checkSnapshotLiveStatus(DB, message.adId);
        if (res?.ok) notifySnapshotsUpdated();
        return res;
      }
      default:
        throw new Error('Неизвестное действие со слепком');
    }
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!SNAPSHOT_TYPES.has(message?.type)) return false;
    if (!isTrustedSender(sender)) return false;
    handleSnapshotMessage(message)
      .then(sendResponse)
      .catch(error => sendResponse({ok: false, error: String(error?.message || 'Не удалось выполнить операцию со слепком')}));
    return true;
  });

  try {
    if (globalThis.__KP_BG_TEST_EXPORT__) {
      globalThis.__KP_BG_TEST_API__ = Object.freeze({
        detectRemovedHtml,
        extractDescriptionFromHtml,
        extractBynPriceFromHtml,
        extractUsdPriceFromHtml,
        handleSnapshotMessage
      });
    }
  } catch { /* ignore */ }
})();

/* Read-only Market Eval & Search API router (Step 4.1, v2.7.0). */
(() => {
  'use strict';

  const MARKET_API_TYPES = new Set([
    'KP_MARKET_EVAL',
    'KP_API_SEARCH',
    'KP_API_CANCEL',
    'KP_OPEN_MULTISEARCH',
    'KP_MULTISEARCH_ADD_SOURCE',
    'KP_GRAB_OPEN_KUFAR_TAB'
  ]);

  function queryOpenKufarTabs() {
    return new Promise(resolve => {
      const queryFn = globalThis.chrome?.tabs?.query;
      if (typeof queryFn !== 'function') { resolve([]); return; }
      let settled = false;
      const done = tabs => { if (!settled) { settled = true; resolve(Array.isArray(tabs) ? tabs : []); } };
      try {
        const ret = queryFn.call(globalThis.chrome.tabs, { url: ['https://kufar.by/*', 'https://*.kufar.by/*'] }, tabs => {
          void globalThis.chrome?.runtime?.lastError;
          done(tabs);
        });
        if (ret && typeof ret.then === 'function') ret.then(done, () => done([]));
      } catch {
        done([]);
      }
    });
  }

  function cleanKufarTabTitle(rawTitle) {
    return String(rawTitle || '')
      .replace(/\s*(?:—|–|-)\s*купить[\s\S]*$/i, '')
      .replace(/\s*\|\s*Куфар[\s\S]*$/i, '')
      .replace(/\s*на\s+Куфаре[\s\S]*$/i, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 46)
      .trim();
  }

  async function grabOpenKufarSearchTab() {
    const tabs = await queryOpenKufarTabs();
    const candidates = [];
    for (let i = 0; i < tabs.length; i++) {
      const tab = tabs[i];
      if (!tab || typeof tab.url !== 'string' || !tab.url) continue;
      const rawTitle = String(tab.title || '').trim();
      if (/страница не найдена|404|ошибка/i.test(rawTitle)) continue;
      let u;
      try { u = new URL(tab.url); } catch { continue; }
      if (u.protocol !== 'https:' || !isKufarHost(u.hostname)) continue;
      const path = String(u.pathname || '/');
      if (/^\/(?:item|vi|account)(?:\/|$)/i.test(path)) continue;
      const isListing = /^\/l(?:\/|$)/i.test(path);
      const score = (isListing ? 10 : 0) + (tab.active ? 2 : 0);
      candidates.push({ tab, url: u.href, title: cleanKufarTabTitle(rawTitle), score, lastAccessed: Number(tab.lastAccessed) || 0 });
    }
    if (!candidates.length) {
      return { ok: false, reason: 'no_kufar_tab', message: 'Откройте поиск или категорию на Kufar.by в соседней вкладке' };
    }
    candidates.sort((a, b) => (b.score - a.score) || (b.lastAccessed - a.lastAccessed));
    const best = candidates[0];
    return { ok: true, url: best.url, title: best.title };
  }

  async function addSourceToMultisearchStorage(rawUrl) {
    const St = globalThis.KufarPlusMultisearchStore;
    if (!St) {
      return {ok: false, message: 'Хранилище подборок временно недоступно.'};
    }
    const store = await St.loadStore();
    const active = St.getActivePreset(store);
    const res = St.addSourceToPreset(store, active.id, {type: 'url', value: String(rawUrl || '').trim()});
    if (!res.ok) {
      return {ok: false, message: res.error || 'Некорректная ссылка на поиск Куфара.'};
    }
    if (!res.duplicate && !res.full) {
      await St.saveStore(res.store);
    }
    const updatedPreset = St.getActivePreset(res.store);
    return {
      ok: true,
      presetName: updatedPreset.name,
      count: updatedPreset.sources.length,
      max: St.MAX_SOURCES,
      duplicate: Boolean(res.duplicate),
      full: Boolean(res.full),
      label: res.source?.label || ''
    };
  }

  async function handleMarketApiMessage(message) {
    if (message.type === 'KP_OPEN_MULTISEARCH') {
      const targetUrl = chrome.runtime.getURL('multisearch/multisearch.html');
      chrome.tabs.create({url: targetUrl});
      return {ok: true};
    }

    if (message.type === 'KP_MULTISEARCH_ADD_SOURCE') {
      return addSourceToMultisearchStorage(message.url);
    }

    if (message.type === 'KP_GRAB_OPEN_KUFAR_TAB') {
      return grabOpenKufarSearchTab();
    }

    const Api = globalThis.KufarPlusApi;
    const Scorer = globalThis.KufarPlusDealScorer;
    if (!Api) {
      return {ok: false, code: 'NETWORK_ERROR', message: 'Модуль поиска временно недоступен.'};
    }

    if (message.type === 'KP_API_CANCEL') {
      const cancelled = Api.cancelRequest(message.requestId);
      return {ok: true, cancelled};
    }

    if (message.type === 'KP_API_SEARCH') {
      return Api.search({
        url: message.url,
        query: message.query,
        params: message.params,
        resolvedParams: message.resolvedParams,
        filterOverrides: message.filterOverrides,
        subdomain: message.subdomain,
        pages: message.pages,
        pageSize: message.pageSize,
        startCursor: message.startCursor,
        stripPriceSort: message.stripPriceSort === true,
        requestId: message.requestId,
        force: message.force === true
      });
    }

    if (message.type === 'KP_MARKET_EVAL') {
      if (!Scorer) {
        return {ok: false, code: 'NETWORK_ERROR', message: 'Модуль оценки рынка временно недоступен.'};
      }
      const pages = Math.max(1, Math.min(3, Math.floor(Number(message.pages) || 2)));
      const res = await Api.search({
        url: message.url,
        query: message.query,
        params: message.params,
        subdomain: message.subdomain,
        pages,
        pageSize: message.pageSize || 30,
        stripPriceSort: true,
        requestId: message.requestId,
        force: message.force === true
      });
      if (!res || !res.ok) {
        return {
          ok: false,
          code: res?.code || 'NETWORK_ERROR',
          status: res?.status || 0,
          retryAfterMs: res?.retryAfterMs || null,
          message: res?.message || 'Не удалось получить данные рынка.'
        };
      }
      let marketStats;
      let configMatch = null;
      if (message.targetAd && typeof message.targetAd === 'object' && typeof Scorer.buildComparableMarketStats === 'function') {
        const comp = Scorer.buildComparableMarketStats(message.targetAd, res.items, {currency: message.currency});
        marketStats = comp.stats;
        configMatch = comp.configMatch || null;
      } else {
        marketStats = Scorer.buildMarketStats(res.items, {currency: message.currency});
      }
      const evaluation = message.targetAd && typeof message.targetAd === 'object'
        ? Scorer.scoreAd(message.targetAd, marketStats, message.context || {})
        : null;
      return {
        ok: true,
        subdomain: res.subdomain,
        marketStats,
        configMatch,
        evaluation,
        sampleCount: res.items.length,
        pagesFetched: res.pagesFetched,
        fromCache: res.fromCache === true
      };
    }

    return {ok: false, code: 'INVALID_URL', message: 'Неизвестный запрос.'};
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!MARKET_API_TYPES.has(message?.type)) return false;
    if (!isTrustedSender(sender)) return false;
    handleMarketApiMessage(message)
      .then(sendResponse)
      .catch(error => sendResponse({ok: false, code: 'NETWORK_ERROR', message: String(error?.message || 'Не удалось выполнить запрос к Куфару.')}));
    return true;
  });
})();

/* Toolbar click opens the persistent in-page panel; no transient browser popup. */
chrome.action.onClicked.addListener(async (tab) => {
  const target = tab?.id;
  if (!target) return;
  const isKufar = (() => {
    try { const u = new URL(tab.url || ''); return u.protocol === 'https:' && isKufarHost(u.hostname); }
    catch { return false; }
  })();
  if (!isKufar) {
    // Show settings as a normal full-width tab when Kufar isn't open.
    chrome.tabs.create({url: chrome.runtime.getURL('popup/popup.html')});
    return;
  }
  async function toggle() {
    try { return await chrome.tabs.sendMessage(target, {type:'KP_PANEL_TOGGLE'}); }
    catch { return null; }
  }
  if (await toggle()) return;
  // Newly installed extensions do not auto-attach to tabs that were already open.
  try {
    if (typeof chrome.scripting?.insertCSS === 'function') {
      await chrome.scripting.insertCSS({target: {tabId: target}, files: ['theme.css', 'content.css']});
    }
    try {
      await chrome.scripting.executeScript({target: {tabId: target}, world: 'MAIN', files: ['page_interceptor.js']});
    } catch { /* MAIN world may be unavailable in older browsers */ }
    await chrome.scripting.executeScript({
      target: {tabId: target},
      files: [
        'theme.js',
        'storage.js',
        'shared.js',
        'price_tracker.js',
        'repost_detector.js',
        'shadow_reseller.js',
        'missing_info.js',
        'deal_scorer.js',
        'market_eval_ui.js',
        'content.js',
        'panel.js'
      ]
    });
    if (await toggle()) return;
  } catch (error) { console.warn('[Kufar+] Panel attach failed',error); }
  chrome.tabs.create({url:chrome.runtime.getURL('popup/popup.html')});
});

/* Right-click selection -> Add to minus-words + one-time cleanup of retired cloud keys. */
const MENU_ADD_MINUS_WORD = 'kp-add-minus-word';

function profileFromUrl(rawUrl) {
  try {
    const h = new URL(String(rawUrl || '')).hostname.toLowerCase();
    if (h === 'auto.kufar.by' || h.endsWith('.auto.kufar.by')) return 'auto';
    if (h === 're.kufar.by' || h.endsWith('.re.kufar.by')) return 're';
  } catch { /* default below */ }
  return 'general';
}

function cleanSelectedMinusWord(rawText) {
  return String(rawText ?? '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/[<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLocaleLowerCase('ru-RU')
    .slice(0, 60)
    .trim();
}

function ensureContextMenu() {
  const menus = globalThis.chrome?.contextMenus;
  if (!menus || typeof menus.create !== 'function') return;
  const createItem = () => {
    try {
      menus.create({
        id: MENU_ADD_MINUS_WORD,
        title: 'Kufar+: добавить «%s» в минус-слова',
        contexts: ['selection'],
        documentUrlPatterns: ['https://kufar.by/*', 'https://*.kufar.by/*']
      }, () => { void globalThis.chrome?.runtime?.lastError; });
    } catch { /* ignore */ }
  };
  try {
    if (typeof menus.removeAll === 'function') {
      menus.removeAll(() => {
        void globalThis.chrome?.runtime?.lastError;
        createItem();
      });
    } else {
      createItem();
    }
  } catch { /* ignore */ }
}

function readUnifiedFiltersFlag() {
  return new Promise(resolve => {
    try {
      const getFn = globalThis.chrome?.storage?.local?.get;
      if (typeof getFn !== 'function') return resolve(false);
      let settled = false;
      const done = val => {
        if (!settled) {
          settled = true;
          resolve(val?.settings?.unifiedFilters === true);
        }
      };
      const ret = getFn.call(globalThis.chrome.storage.local, 'settings', res => {
        void globalThis.chrome?.runtime?.lastError;
        done(res);
      });
      if (ret && typeof ret.then === 'function') ret.then(done, () => done(null));
    } catch {
      resolve(false);
    }
  });
}

async function fallbackSaveMinusWordToLocal(word, profile) {
  const applyWord = cur => {
    const effectiveProfile = cur.unifiedFilters === true ? 'general' : profile;
    const emptyProf = () => ({minusWords: [], plusWords: [], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false, hideShadowResellers: false, hideAds: false, hideVip: false});
    const fp = cur.filterProfiles && typeof cur.filterProfiles === 'object'
      ? {
          general: {...emptyProf(), ...(cur.filterProfiles.general || cur.filters || {})},
          auto: {...emptyProf(), ...(cur.filterProfiles.auto || {})},
          re: {...emptyProf(), ...(cur.filterProfiles.re || {})}
        }
      : {
          general: {...emptyProf(), ...(cur.filters || {})},
          auto: emptyProf(),
          re: emptyProf()
        };
    const target = fp[effectiveProfile] || fp.general;
    const list = Array.isArray(target.minusWords) ? [...target.minusWords] : [];
    if (!list.includes(word)) list.push(word);
    target.minusWords = list.slice(0, 100);
    fp[effectiveProfile] = target;
    cur.filterProfiles = fp;
    cur.filters = {
      ...fp.general,
      minusWords: [...(fp.general.minusWords || [])],
      plusWords: [...(fp.general.plusWords || [])]
    };
    return cur;
  };

  try {
    const KP = globalThis.KufarPlus;
    if (KP && typeof KP.loadSettings === 'function' && typeof KP.saveSettings === 'function') {
      const run = async () => {
        const cur = await KP.loadSettings();
        await KP.saveSettings(applyWord({...cur}));
      };
      if (typeof KP.withSettingsLock === 'function') await KP.withSettingsLock(run);
      else await run();
      return;
    }
    chrome.storage.local.get('settings', res => {
      if (chrome.runtime.lastError) return;
      const cur = res?.settings && typeof res.settings === 'object' ? {...res.settings} : {};
      chrome.storage.local.set({settings: applyWord(cur)}, () => { void chrome.runtime?.lastError; });
    });
  } catch { /* ignore */ }
}

globalThis.chrome?.contextMenus?.onClicked?.addListener?.(async (info, tab) => {
  if (info?.menuItemId !== MENU_ADD_MINUS_WORD) return;
  const word = cleanSelectedMinusWord(info.selectionText);
  if (!word) return;
  const unified = await readUnifiedFiltersFlag();
  const profile = unified ? 'general' : profileFromUrl(tab?.url || info?.pageUrl || '');
  if (tab?.id) {
    try {
      const reply = await chrome.tabs.sendMessage(tab.id, {type: 'KP_ADD_MINUS_WORD', word, profile});
      if (reply?.ok) return;
    } catch { /* fall back to direct storage update below */ }
  }
  fallbackSaveMinusWordToLocal(word, profile);
});

globalThis.chrome?.runtime?.onStartup?.addListener?.(() => {
  ensureContextMenu();
});

chrome.runtime.onInstalled.addListener(() => {
  ensureContextMenu();
  try {
    chrome.storage.local.get(null, all => {
      if (chrome.runtime.lastError) return;
      const stale = Object.keys(all || {}).filter(k => /^kpCloud/.test(k) || k === 'kpGoogleToken' || k === 'kpFirefoxDesktopClientSecret');
      if (stale.length) chrome.storage.local.remove(stale);
    });
  } catch (error) { console.warn('[Kufar+] cleanup skipped', error); }
});
