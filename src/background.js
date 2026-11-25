/* Kufar+ v0.5 — read-only index of listings from blocked sellers.
   Query the same public seller-filtered listing endpoint used for profile ads.
   Never touch messages or modify anything on Kufar's servers. */
function isKufarHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/\.$/, '');
  return h === 'kufar.by' || (h.endsWith('.kufar.by') && /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.kufar\.by$/.test(h));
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
  const cache = new Map();
  const validSellerId = id => typeof id === 'string' && /^[a-z\d:_-]{2,120}$/i.test(id);
  const validAdId = id => /^\d{4,20}$/.test(String(id ?? '')) ? String(id) : '';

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
    const cached = cache.get(sellerId);
    if (!force && cached && Date.now() - cached.ts < TTL_MS) return cached.result;
    let lastError = '';
    let bestPartial = null;
    for (const endpoint of ENDPOINTS) {
      if(Date.now()>deadline-300) break;
      try {
        const result = await queryEndpoint(endpoint, sellerId, deadline);
        if (result.complete) {
          cache.set(sellerId, {ts: Date.now(), result});
          return result;
        }
        if (!bestPartial || result.adIds.length > bestPartial.adIds.length) bestPartial = result;
      } catch (error) { lastError = String(error?.message || error); }
    }
    const result = bestPartial || {adIds: [], complete: false,
      error: lastError || 'Не удалось получить объявления продавца'};
    cache.set(sellerId, {ts: Date.now(), result});
    return result;
  }

  async function fetchBlocked(sellers, force) {
    const ids = [...new Set((Array.isArray(sellers) ? sellers : []).filter(validSellerId))];
    const merged = new Set();
    const unresolved = [];
    let incomplete = 0;
    const deadline=Date.now()+18000;
    for (let offset = 0; offset < ids.length; offset += 3) {
      if(Date.now()>deadline-300) { incomplete+=ids.length-offset; unresolved.push({seller:'other',error:'Проверка ограничена 18 секундами, часть продавцов не проверена'});break; }
      const group = await Promise.all(ids.slice(offset, offset + 3).map(id => loadSeller(id, force, deadline)));
      group.forEach((result, i) => {
        for (const adId of result.adIds) merged.add(adId);
        if (result.error) unresolved.push({seller: ids[offset + i], error: result.error});
        if (!result.complete) incomplete++;
      });
    }
    return {ok: true, adIds: [...merged], checked: ids.length, incomplete, unresolved};
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type !== 'KP_FETCH_BLOCKED_ADS') return false;
    if (sender?.url) {
      try {
        const u = new URL(sender.url);
        const isKufar = u.protocol === 'https:' && isKufarHost(u.hostname);
        const isExtension = ['moz-extension:', 'chrome-extension:'].includes(u.protocol);
        if (!isKufar && !isExtension) return false;
      } catch { return false; }
    }
    fetchBlocked(message.sellers, message.force === true).then(sendResponse)
      .catch(error => sendResponse({ok: false, error: String(error?.message || error)}));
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
    await chrome.scripting.executeScript({target:{tabId:target},files:['panel.js']});
    if (await toggle()) return;
  } catch (error) { console.warn('[Kufar+] Panel attach failed',error); }
  chrome.tabs.create({url:chrome.runtime.getURL('popup/popup.html')});
});

/* One-time cleanup of data left by the retired Google Drive sync (settings and panel state are untouched). */
chrome.runtime.onInstalled.addListener(() => {
  try {
    chrome.storage.local.get(null, all => {
      if (chrome.runtime.lastError) return;
      const stale = Object.keys(all || {}).filter(k => /^kpCloud/.test(k) || k === 'kpGoogleToken' || k === 'kpFirefoxDesktopClientSecret');
      if (stale.length) chrome.storage.local.remove(stale);
    });
  } catch (error) { console.warn('[Kufar+] cleanup skipped', error); }
});
