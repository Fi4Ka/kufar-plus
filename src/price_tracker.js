/* Kufar+ local price tracker and seen-ads memory.
 * Stores data strictly in chrome.storage.local (never in storage.sync), O(1) LRU maps,
 * debounced writes. Exposes globalThis.KufarPriceTracker. No dependencies. */
(() => {
  'use strict';
  if (globalThis.KufarPriceTracker) return;

  const MAX_ENTRIES = 10000;
  const MAX_SEEN = 10000;
  const PRICE_KEY = 'kpPriceHistoryV1';
  const SEEN_KEY = 'kpSeenAdsV1';
  const WRITE_DEBOUNCE_MS = 400;
  const DAY_MS = 24 * 60 * 60 * 1000;

  // adId -> [firstPrice, firstSeenAt, lastPrice, lastSeenAt]; Map insertion order = LRU order (head = oldest)
  const priceMap = new Map();
  // adId -> seenAt
  const seenMap = new Map();
  let dirty = false;
  let timer = null;
  let listenersAttached = false;

  const validAdId = id => {
    const s = String(id ?? '').trim();
    return /^\d{4,16}$/.test(s) ? s : '';
  };
  const validPrice = p => typeof p === 'number' && Number.isFinite(p) && p > 1;
  const validTime = t => typeof t === 'number' && Number.isFinite(t) && t > 0;

  function touch(map, key, value, limit) {
    if (map.has(key)) map.delete(key);
    map.set(key, value);
    while (map.size > limit) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  function storageArea() {
    try { return globalThis.chrome?.storage?.local || null; } catch { return null; }
  }

  function call(method, arg) {
    return new Promise((resolve, reject) => {
      const area = storageArea();
      if (!area) return reject(new Error('storage unavailable'));
      let settled = false;
      const done = (err, val) => {
        if (settled) return;
        settled = true;
        if (err) reject(err instanceof Error ? err : new Error(String(err?.message || err)));
        else resolve(val);
      };
      try {
        const ret = area[method](arg, val => {
          let le = null;
          try { le = globalThis.chrome?.runtime?.lastError; } catch { /* ignore */ }
          if (le) done(le); else done(null, val);
        });
        if (ret && typeof ret.then === 'function') ret.then(v => done(null, v), e => done(e || new Error('storage error')));
      } catch (e) { done(e); }
    });
  }

  async function load() {
    priceMap.clear();
    seenMap.clear();
    let raw;
    try { raw = await call('get', [PRICE_KEY, SEEN_KEY]); } catch { return getCounts(); }
    raw = raw || {};
    const prices = Array.isArray(raw[PRICE_KEY]) ? raw[PRICE_KEY] : [];
    const seen = Array.isArray(raw[SEEN_KEY]) ? raw[SEEN_KEY] : [];
    const pStart = Math.max(0, prices.length - MAX_ENTRIES);
    for (let i = pStart; i < prices.length; i++) {
      const row = prices[i];
      if (!Array.isArray(row)) continue;
      const adId = validAdId(row[0]);
      const first = Number(row[1]);
      const firstAt = Number(row[2]);
      const last = Number(row[3]);
      const lastAt = Number(row[4]);
      if (!adId || !validPrice(first) || !validPrice(last)) continue;
      touch(priceMap, adId, [first, validTime(firstAt) ? firstAt : 0, last, validTime(lastAt) ? lastAt : 0], MAX_ENTRIES);
    }
    const sStart = Math.max(0, seen.length - MAX_SEEN);
    for (let i = sStart; i < seen.length; i++) {
      const row = seen[i];
      if (!Array.isArray(row)) continue;
      const adId = validAdId(row[0]);
      const at = Number(row[1]);
      if (!adId) continue;
      touch(seenMap, adId, validTime(at) ? at : 0, MAX_SEEN);
    }
    attachFlushListeners();
    return getCounts();
  }

  function serialize() {
    const prices = [];
    for (const [adId, v] of priceMap) prices.push([adId, v[0], v[1], v[2], v[3]]);
    const seen = [];
    for (const [adId, at] of seenMap) seen.push([adId, at]);
    return {[PRICE_KEY]: prices, [SEEN_KEY]: seen};
  }

  async function flush() {
    if (timer) { clearTimeout(timer); timer = null; }
    if (!dirty) return false;
    dirty = false;
    try {
      await call('set', serialize());
      return true;
    } catch {
      dirty = true;
      return false;
    }
  }

  function scheduleWrite() {
    dirty = true;
    if (timer) return;
    timer = setTimeout(() => { timer = null; flush(); }, WRITE_DEBOUNCE_MS);
  }

  function attachFlushListeners() {
    if (listenersAttached) return;
    listenersAttached = true;
    try {
      if (typeof globalThis.addEventListener === 'function') {
        globalThis.addEventListener('pagehide', () => { flush(); });
      }
      const doc = globalThis.document;
      if (doc && typeof doc.addEventListener === 'function') {
        doc.addEventListener('visibilitychange', () => {
          if (doc.visibilityState === 'hidden') flush();
        });
      }
    } catch { /* ignore */ }
  }

  function observePrice(adId, priceByn, now = Date.now()) {
    const id = validAdId(adId);
    if (!id || !validPrice(priceByn)) return false;
    const t = validTime(now) ? now : Date.now();
    const prev = priceMap.get(id);
    if (!prev) {
      touch(priceMap, id, [priceByn, t, priceByn, t], MAX_ENTRIES);
      scheduleWrite();
      return true;
    }
    const changed = prev[2] !== priceByn;
    // Only persist when the price changes (or very rarely refresh the timestamp) to avoid write spam while scrolling.
    if (changed || t - prev[3] > DAY_MS) {
      touch(priceMap, id, [prev[0], prev[1], priceByn, t], MAX_ENTRIES);
      scheduleWrite();
    } else {
      // keep LRU order fresh in memory without a write
      touch(priceMap, id, prev, MAX_ENTRIES);
    }
    return changed;
  }

  function formatMoney(n) {
    const rounded = Math.round(Math.abs(n) * 100) / 100;
    return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
  }

  function getPriceDelta(adId, now = Date.now()) {
    const id = validAdId(adId);
    const v = id ? priceMap.get(id) : null;
    if (!v) return null;
    const first = v[0];
    const last = v[2];
    if (Math.abs(last - first) < 0.01) return null;
    const delta = Math.round((last - first) * 100) / 100;
    const direction = delta < 0 ? 'down' : 'up';
    const since = validTime(v[1]) ? v[1] : (validTime(now) ? now : Date.now());
    const days = Math.max(0, Math.floor(((validTime(now) ? now : Date.now()) - since) / DAY_MS));
    const arrow = direction === 'down' ? '↓' : '↑';
    const sign = direction === 'down' ? '-' : '+';
    const when = days === 0 ? 'сегодня' : `${days} дн.`;
    return {
      firstPrice: first,
      lastPrice: last,
      delta,
      direction,
      days,
      label: `${arrow} ${sign}${formatMoney(delta)} BYN • ${when}`
    };
  }

  function markSeen(adId, now = Date.now()) {
    const id = validAdId(adId);
    if (!id) return false;
    const had = seenMap.has(id);
    touch(seenMap, id, validTime(now) ? now : Date.now(), MAX_SEEN);
    if (!had) scheduleWrite();
    return !had;
  }

  function isSeen(adId) {
    const id = validAdId(adId);
    return !!id && seenMap.has(id);
  }

  function getCounts() {
    return {priceCount: priceMap.size, seenCount: seenMap.size};
  }

  function computePriceStats(prices) {
    const list = (Array.isArray(prices) ? prices : []).filter(p => typeof p === 'number' && Number.isFinite(p) && p > 1)
      .sort((a, b) => a - b);
    const count = list.length;
    if (!count) return {count: 0, min: null, median: null};
    const min = list[0];
    if (count < 2) return {count, min, median: null};
    const mid = count >> 1;
    const median = count % 2 ? list[mid] : (list[mid - 1] + list[mid]) / 2;
    return {count, min, median};
  }

  globalThis.KufarPriceTracker = Object.freeze({
    MAX_ENTRIES, MAX_SEEN, PRICE_KEY, SEEN_KEY,
    load, observePrice, getPriceDelta, markSeen, isSeen, getCounts, flush, computePriceStats
  });
})();
