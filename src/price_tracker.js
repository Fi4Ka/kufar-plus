/* Kufar+ local price tracker and seen-ads memory.
 * Stores data strictly in chrome.storage.local (never in storage.sync), O(1) LRU maps,
 * debounced writes. Exposes globalThis.KufarPriceTracker. No dependencies. */
(() => {
  'use strict';
  if (globalThis.KufarPriceTracker) return;

  const MAX_ENTRIES = 10000;
  const MAX_SEEN = 10000;
  const MAX_SELLER_SIGNALS = 10000;
  const PRICE_KEY = 'kpPriceHistoryV1';
  const SEEN_KEY = 'kpSeenAdsV1';
  const SELLER_SIGNAL_KEY = 'kpSellerSignalsV1';
  const DEAL_MIN_SAMPLE = 10;
  const DEAL_THRESHOLD_PCT = 25;
  const DEAL_MAX_SPREAD_RATIO = 4;
  const DEAL_MAX_DISCOUNT_PCT = 75;
  const WRITE_DEBOUNCE_MS = 400;
  const DAY_MS = 24 * 60 * 60 * 1000;
  const MIN_REG_TS = 946684800000; // 2000-01-01T00:00:00Z

  // adId -> [firstPriceByn|null, firstSeenAt, lastPriceByn|null, lastSeenAt, firstPriceUsd|null, lastPriceUsd|null]
  const priceMap = new Map();
  // adId -> seenAt
  const seenMap = new Map();
  // sellerId -> { companyAd: boolean|null, registeredAt: number|null, activeAdsCount: number|null, rating: number|null, reviewsCount: number|null, updatedAt: number }
  const sellerSignalMap = new Map();
  let dirtyPrices = false;
  let dirtySeen = false;
  let dirtySignals = false;
  let timer = null;
  let listenersAttached = false;
  let clearEpoch = 0;

  const validAdId = id => {
    const s = String(id ?? '').trim();
    return /^\d{4,16}$/.test(s) ? s : '';
  };
  const validSellerId = id => {
    const s = String(id ?? '').trim();
    return /^[a-z\d:_-]{1,120}$/i.test(s) ? s : '';
  };
  const validPrice = p => typeof p === 'number' && Number.isFinite(p) && p > 1;
  const validTime = t => typeof t === 'number' && Number.isFinite(t) && t > 0;
  const validRegAt = t => typeof t === 'number' && Number.isFinite(t) && t >= MIN_REG_TS;
  const validAdsCount = n => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1000000;
  const validRating = r => typeof r === 'number' && Number.isFinite(r) && r >= 0 && r <= 5;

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

  function parsePriceRows(rows) {
    const map = new Map();
    if (!Array.isArray(rows)) return map;
    const start = Math.max(0, rows.length - MAX_ENTRIES);
    for (let i = start; i < rows.length; i++) {
      const row = rows[i];
      if (!Array.isArray(row)) continue;
      const adId = validAdId(row[0]);
      if (!adId) continue;
      const firstByn = row[1] !== null && row[1] !== undefined ? Number(row[1]) : NaN;
      const firstAt = Number(row[2]);
      const lastByn = row[3] !== null && row[3] !== undefined ? Number(row[3]) : NaN;
      const lastAt = Number(row[4]);
      const firstUsd = row.length > 5 && row[5] !== null && row[5] !== undefined ? Number(row[5]) : NaN;
      const lastUsd = row.length > 6 && row[6] !== null && row[6] !== undefined ? Number(row[6]) : NaN;
      const hasByn = validPrice(firstByn) && validPrice(lastByn);
      const hasUsd = validPrice(firstUsd) && validPrice(lastUsd);
      if (!hasByn && !hasUsd) continue;
      touch(map, adId, [
        hasByn ? firstByn : null,
        validTime(firstAt) ? firstAt : 0,
        hasByn ? lastByn : null,
        validTime(lastAt) ? lastAt : 0,
        hasUsd ? firstUsd : null,
        hasUsd ? lastUsd : null
      ], MAX_ENTRIES);
    }
    return map;
  }

  function parseSeenRows(rows) {
    const map = new Map();
    if (!Array.isArray(rows)) return map;
    const start = Math.max(0, rows.length - MAX_SEEN);
    for (let i = start; i < rows.length; i++) {
      const row = rows[i];
      if (!Array.isArray(row)) continue;
      const adId = validAdId(row[0]);
      const at = Number(row[1]);
      if (!adId) continue;
      touch(map, adId, validTime(at) ? at : 0, MAX_SEEN);
    }
    return map;
  }

  function parseSignalRows(rows) {
    const map = new Map();
    if (!Array.isArray(rows)) return map;
    const start = Math.max(0, rows.length - MAX_SELLER_SIGNALS);
    for (let i = start; i < rows.length; i++) {
      const row = rows[i];
      if (Array.isArray(row)) {
        const sellerId = validSellerId(row[0]);
        if (!sellerId) continue;
        const companyAd = row[1] === 1 || row[1] === true ? true : (row[1] === 0 || row[1] === false ? false : null);
        const regRaw = row[2] === null || row[2] === undefined ? NaN : Number(row[2]);
        const registeredAt = validRegAt(regRaw) ? Math.floor(regRaw) : null;
        const adsRaw = row[3] === null || row[3] === undefined ? NaN : Number(row[3]);
        const activeAdsCount = validAdsCount(adsRaw) ? Math.floor(adsRaw) : null;
        const updRaw = Number(row[4]);
        const ratRaw = row[5] === null || row[5] === undefined ? NaN : Number(row[5]);
        const rating = validRating(ratRaw) ? Math.round(ratRaw * 100) / 100 : null;
        const revRaw = row[6] === null || row[6] === undefined ? NaN : Number(row[6]);
        const reviewsCount = validAdsCount(revRaw) ? Math.floor(revRaw) : null;
        if (companyAd === null && registeredAt === null && activeAdsCount === null && rating === null && reviewsCount === null) continue;
        touch(map, sellerId, {
          companyAd,
          registeredAt,
          activeAdsCount,
          rating,
          reviewsCount,
          updatedAt: validTime(updRaw) ? Math.floor(updRaw) : 0
        }, MAX_SELLER_SIGNALS);
      } else if (row && typeof row === 'object') {
        const sellerId = validSellerId(row.sellerId ?? row.id);
        if (!sellerId) continue;
        const companyAd = typeof row.companyAd === 'boolean' ? row.companyAd : null;
        const registeredAt = validRegAt(Number(row.registeredAt)) ? Math.floor(Number(row.registeredAt)) : null;
        const activeAdsCount = row.activeAdsCount !== null && row.activeAdsCount !== undefined && validAdsCount(Number(row.activeAdsCount))
          ? Math.floor(Number(row.activeAdsCount))
          : null;
        const rating = row.rating !== null && row.rating !== undefined && validRating(Number(row.rating))
          ? Math.round(Number(row.rating) * 100) / 100
          : null;
        const reviewsCount = row.reviewsCount !== null && row.reviewsCount !== undefined && validAdsCount(Number(row.reviewsCount))
          ? Math.floor(Number(row.reviewsCount))
          : null;
        const updRaw = Number(row.updatedAt);
        if (companyAd === null && registeredAt === null && activeAdsCount === null && rating === null && reviewsCount === null) continue;
        touch(map, sellerId, {
          companyAd,
          registeredAt,
          activeAdsCount,
          rating,
          reviewsCount,
          updatedAt: validTime(updRaw) ? Math.floor(updRaw) : 0
        }, MAX_SELLER_SIGNALS);
      }
    }
    return map;
  }

  function mergePriceEntry(a, b) {
    if (!a) return b;
    if (!b) return a;
    const aFirstAt = a[1] || Infinity;
    const bFirstAt = b[1] || Infinity;
    const earlier = aFirstAt <= bFirstAt ? a : b;
    const otherFirst = earlier === a ? b : a;
    const later = (b[3] || 0) >= (a[3] || 0) ? b : a;
    const otherLast = later === a ? b : a;
    const firstAt = Math.min(aFirstAt, bFirstAt);
    const lastAt = Math.max(a[3] || 0, b[3] || 0);
    return [
      earlier[0] ?? otherFirst[0] ?? null,
      Number.isFinite(firstAt) ? firstAt : 0,
      later[2] ?? otherLast[2] ?? null,
      lastAt,
      earlier[4] ?? otherFirst[4] ?? null,
      later[5] ?? otherLast[5] ?? null
    ];
  }

  function mergeSignalEntry(a, b) {
    if (!a) return b;
    if (!b) return a;
    const newer = (b.updatedAt || 0) >= (a.updatedAt || 0) ? b : a;
    const older = newer === a ? b : a;
    return {
      companyAd: newer.companyAd !== null ? newer.companyAd : older.companyAd,
      registeredAt: newer.registeredAt !== null ? newer.registeredAt : older.registeredAt,
      activeAdsCount: newer.activeAdsCount !== null ? newer.activeAdsCount : older.activeAdsCount,
      rating: newer.rating !== null ? newer.rating : (older.rating ?? null),
      reviewsCount: newer.reviewsCount !== null ? newer.reviewsCount : (older.reviewsCount ?? null),
      updatedAt: Math.max(a.updatedAt || 0, b.updatedAt || 0)
    };
  }

  async function load() {
    priceMap.clear();
    seenMap.clear();
    sellerSignalMap.clear();
    let raw;
    try { raw = await call('get', [PRICE_KEY, SEEN_KEY, SELLER_SIGNAL_KEY]); } catch { return getCounts(); }
    raw = raw || {};
    for (const [k, v] of parsePriceRows(raw[PRICE_KEY])) touch(priceMap, k, v, MAX_ENTRIES);
    for (const [k, v] of parseSeenRows(raw[SEEN_KEY])) touch(seenMap, k, v, MAX_SEEN);
    for (const [k, v] of parseSignalRows(raw[SELLER_SIGNAL_KEY])) touch(sellerSignalMap, k, v, MAX_SELLER_SIGNALS);
    attachFlushListeners();
    return getCounts();
  }

  function serializeDirty(includePrices, includeSeen, includeSignals) {
    const out = {};
    if (includePrices) {
      const prices = [];
      for (const [adId, v] of priceMap) {
        if (v[4] !== null || v[5] !== null) {
          prices.push([adId, v[0], v[1], v[2], v[3], v[4], v[5]]);
        } else {
          prices.push([adId, v[0], v[1], v[2], v[3]]);
        }
      }
      out[PRICE_KEY] = prices;
    }
    if (includeSeen) {
      const seen = [];
      for (const [adId, at] of seenMap) seen.push([adId, at]);
      out[SEEN_KEY] = seen;
    }
    if (includeSignals) {
      const signals = [];
      for (const [sellerId, v] of sellerSignalMap) {
        const compCode = v.companyAd === true ? 1 : (v.companyAd === false ? 0 : null);
        signals.push([sellerId, compCode, v.registeredAt, v.activeAdsCount, v.updatedAt, v.rating ?? null, v.reviewsCount ?? null]);
      }
      out[SELLER_SIGNAL_KEY] = signals;
    }
    return out;
  }

  async function flush() {
    if (timer) { clearTimeout(timer); timer = null; }
    const p = dirtyPrices;
    const s = dirtySeen;
    const sig = dirtySignals;
    if (!p && !s && !sig) return false;
    dirtyPrices = false;
    dirtySeen = false;
    dirtySignals = false;
    const epoch = clearEpoch;

    try {
      const keys = [];
      if (p) keys.push(PRICE_KEY);
      if (s) keys.push(SEEN_KEY);
      if (sig) keys.push(SELLER_SIGNAL_KEY);

      let disk = {};
      try { disk = (await call('get', keys)) || {}; } catch { disk = {}; }
      if (epoch !== clearEpoch) return false;

      if (p) {
        const merged = parsePriceRows(disk[PRICE_KEY]);
        for (const [k, v] of priceMap) merged.set(k, mergePriceEntry(merged.get(k), v));
        let sorted = Array.from(merged.entries()).sort((a, b) => (a[1][3] - b[1][3]) || (a[1][1] - b[1][1]));
        if (sorted.length > MAX_ENTRIES) sorted = sorted.slice(sorted.length - MAX_ENTRIES);
        priceMap.clear();
        for (let i = 0; i < sorted.length; i++) priceMap.set(sorted[i][0], sorted[i][1]);
      }
      if (s) {
        const merged = parseSeenRows(disk[SEEN_KEY]);
        for (const [k, at] of seenMap) merged.set(k, Math.max(merged.get(k) || 0, at || 0));
        let sorted = Array.from(merged.entries()).sort((a, b) => a[1] - b[1]);
        if (sorted.length > MAX_SEEN) sorted = sorted.slice(sorted.length - MAX_SEEN);
        seenMap.clear();
        for (let i = 0; i < sorted.length; i++) seenMap.set(sorted[i][0], sorted[i][1]);
      }
      if (sig) {
        const merged = parseSignalRows(disk[SELLER_SIGNAL_KEY]);
        for (const [k, v] of sellerSignalMap) merged.set(k, mergeSignalEntry(merged.get(k), v));
        let sorted = Array.from(merged.entries()).sort((a, b) => (a[1].updatedAt || 0) - (b[1].updatedAt || 0));
        if (sorted.length > MAX_SELLER_SIGNALS) sorted = sorted.slice(sorted.length - MAX_SELLER_SIGNALS);
        sellerSignalMap.clear();
        for (let i = 0; i < sorted.length; i++) sellerSignalMap.set(sorted[i][0], sorted[i][1]);
      }

      if (epoch !== clearEpoch) return false;
      await call('set', serializeDirty(p, s, sig));
      return true;
    } catch {
      if (epoch === clearEpoch) {
        if (p) dirtyPrices = true;
        if (s) dirtySeen = true;
        if (sig) dirtySignals = true;
      }
      return false;
    }
  }

  async function clearAll() {
    clearEpoch++;
    if (timer) { clearTimeout(timer); timer = null; }
    priceMap.clear();
    seenMap.clear();
    sellerSignalMap.clear();
    dirtyPrices = false;
    dirtySeen = false;
    dirtySignals = false;
    try { await call('remove', [PRICE_KEY, SEEN_KEY, SELLER_SIGNAL_KEY]); } catch { /* ignore */ }
  }

  function scheduleWrite(kind) {
    if (kind === 'prices') dirtyPrices = true;
    else if (kind === 'seen') dirtySeen = true;
    else if (kind === 'signals') dirtySignals = true;
    else { dirtyPrices = true; dirtySeen = true; dirtySignals = true; }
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

  function observePrice(adId, priceBynOrOpts, now = Date.now(), priceUsdArg = null) {
    const id = validAdId(adId);
    if (!id) return false;
    let priceByn = priceBynOrOpts;
    let priceUsd = priceUsdArg;
    let rawNow = now;
    if (priceBynOrOpts && typeof priceBynOrOpts === 'object') {
      priceByn = priceBynOrOpts.priceByn ?? null;
      priceUsd = priceBynOrOpts.priceUsd ?? null;
      rawNow = priceBynOrOpts.now ?? now;
    }
    const hasByn = validPrice(priceByn);
    const hasUsd = validPrice(priceUsd);
    if (!hasByn && !hasUsd) return false;

    const t = validTime(rawNow) ? rawNow : Date.now();
    const prev = priceMap.get(id);
    if (!prev) {
      touch(priceMap, id, [
        hasByn ? priceByn : null,
        t,
        hasByn ? priceByn : null,
        t,
        hasUsd ? priceUsd : null,
        hasUsd ? priceUsd : null
      ], MAX_ENTRIES);
      scheduleWrite('prices');
      return true;
    }
    const nextFirstByn = prev[0] !== null ? prev[0] : (hasByn ? priceByn : null);
    const nextLastByn = hasByn ? priceByn : prev[2];
    const nextFirstUsd = prev[4] !== null ? prev[4] : (hasUsd ? priceUsd : null);
    const nextLastUsd = hasUsd ? priceUsd : prev[5];
    const bynChanged = hasByn && prev[2] !== priceByn;
    const usdChanged = hasUsd && prev[5] !== priceUsd;
    const changed = bynChanged || usdChanged;

    if (changed || t - prev[3] > DAY_MS) {
      touch(priceMap, id, [nextFirstByn, prev[1] || t, nextLastByn, t, nextFirstUsd, nextLastUsd], MAX_ENTRIES);
      scheduleWrite('prices');
    } else {
      touch(priceMap, id, prev, MAX_ENTRIES);
    }
    return changed;
  }

  function observeUsdPrice(adId, priceUsd, now = Date.now()) {
    return observePrice(adId, null, now, priceUsd);
  }

  function formatMoney(n) {
    const rounded = Math.round(Math.abs(n) * 100) / 100;
    return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
  }

  function getPriceDelta(adId, nowOrOpts = Date.now(), maybeOpts = null) {
    const id = validAdId(adId);
    const v = id ? priceMap.get(id) : null;
    if (!v) return null;

    let nowVal = nowOrOpts;
    let opts = maybeOpts && typeof maybeOpts === 'object' ? maybeOpts : {};
    if (nowOrOpts && typeof nowOrOpts === 'object') {
      opts = nowOrOpts;
      nowVal = opts.now ?? Date.now();
    }
    const preferUsd = opts.preferUsd === true;

    const hasBynDelta = validPrice(v[0]) && validPrice(v[2]) && Math.abs(v[2] - v[0]) >= 0.01;
    const hasUsdDelta = validPrice(v[4]) && validPrice(v[5]) && Math.abs(v[5] - v[4]) >= 0.01;
    if (!hasBynDelta && !hasUsdDelta) return null;

    const useUsd = (preferUsd && hasUsdDelta) || (!hasBynDelta && hasUsdDelta);
    const first = useUsd ? v[4] : v[0];
    const last = useUsd ? v[5] : v[2];
    const delta = Math.round((last - first) * 100) / 100;
    const direction = delta < 0 ? 'down' : 'up';
    const curNow = validTime(nowVal) ? nowVal : Date.now();
    const since = validTime(v[1]) ? v[1] : curNow;
    const days = Math.max(0, Math.floor((curNow - since) / DAY_MS));
    const arrow = direction === 'down' ? '↓' : '↑';
    const when = days === 0 ? 'сегодня' : `${days} дн.`;
    const label = useUsd
      ? `${arrow} ${direction === 'down' ? '−' : '+'}${formatMoney(delta)} $ • ${when}`
      : `${arrow} ${direction === 'down' ? '-' : '+'}${formatMoney(delta)} BYN • ${when}`;

    return {
      firstPrice: first,
      lastPrice: last,
      firstPriceUsd: validPrice(v[4]) ? v[4] : null,
      lastPriceUsd: validPrice(v[5]) ? v[5] : null,
      currency: useUsd ? 'USD' : 'BYN',
      delta,
      direction,
      days,
      label
    };
  }

  function markSeen(adId, now = Date.now()) {
    const id = validAdId(adId);
    if (!id) return false;
    const had = seenMap.has(id);
    touch(seenMap, id, validTime(now) ? now : Date.now(), MAX_SEEN);
    if (!had) scheduleWrite('seen');
    return !had;
  }

  function isSeen(adId) {
    const id = validAdId(adId);
    return !!id && seenMap.has(id);
  }

  function observeSellerSignal(sellerId, patch, now = Date.now()) {
    const id = validSellerId(sellerId);
    if (!id || !patch || typeof patch !== 'object') return false;
    const nextCompany = typeof patch.companyAd === 'boolean' ? patch.companyAd : null;
    const nextReg = validRegAt(patch.registeredAt) ? Math.floor(patch.registeredAt) : null;
    const nextAds = patch.activeAdsCount !== null && patch.activeAdsCount !== undefined && validAdsCount(patch.activeAdsCount)
      ? Math.floor(patch.activeAdsCount)
      : null;
    const nextReviews = patch.reviewsCount !== null && patch.reviewsCount !== undefined && validAdsCount(patch.reviewsCount)
      ? Math.floor(patch.reviewsCount)
      : null;
    let nextRating = patch.rating !== null && patch.rating !== undefined && validRating(patch.rating)
      ? Math.round(patch.rating * 100) / 100
      : null;
    if (nextRating === 0 && nextReviews === 0) nextRating = null;
    if (nextCompany === null && nextReg === null && nextAds === null && nextRating === null && nextReviews === null) return false;

    const t = validTime(now) ? Math.floor(now) : Date.now();
    const prev = sellerSignalMap.get(id);
    if (!prev) {
      touch(sellerSignalMap, id, {
        companyAd: nextCompany,
        registeredAt: nextReg,
        activeAdsCount: nextAds,
        rating: nextRating,
        reviewsCount: nextReviews,
        updatedAt: t
      }, MAX_SELLER_SIGNALS);
      scheduleWrite('signals');
      return true;
    }

    const merged = {
      companyAd: nextCompany !== null ? nextCompany : prev.companyAd,
      registeredAt: nextReg !== null ? nextReg : prev.registeredAt,
      activeAdsCount: nextAds !== null ? nextAds : prev.activeAdsCount,
      rating: nextRating !== null ? nextRating : (prev.rating ?? null),
      reviewsCount: nextReviews !== null ? nextReviews : (prev.reviewsCount ?? null),
      updatedAt: t
    };
    const changed =
      prev.companyAd !== merged.companyAd ||
      prev.registeredAt !== merged.registeredAt ||
      prev.activeAdsCount !== merged.activeAdsCount ||
      (prev.rating ?? null) !== merged.rating ||
      (prev.reviewsCount ?? null) !== merged.reviewsCount;

    if (changed || t - prev.updatedAt > DAY_MS) {
      touch(sellerSignalMap, id, merged, MAX_SELLER_SIGNALS);
      scheduleWrite('signals');
    } else {
      touch(sellerSignalMap, id, prev, MAX_SELLER_SIGNALS);
    }
    return changed;
  }

  function getSellerSignal(sellerId) {
    const id = validSellerId(sellerId);
    const v = id ? sellerSignalMap.get(id) : null;
    if (!v) return null;
    return {
      companyAd: v.companyAd,
      registeredAt: v.registeredAt,
      activeAdsCount: v.activeAdsCount,
      rating: v.rating ?? null,
      reviewsCount: v.reviewsCount ?? null,
      updatedAt: v.updatedAt
    };
  }

  function pluralYears(y) {
    const n = Math.abs(Math.floor(y));
    const mod100 = n % 100;
    const mod10 = mod100 % 10;
    if (mod100 >= 11 && mod100 <= 19) return `${n} лет`;
    if (mod10 === 1) return `${n} год`;
    if (mod10 >= 2 && mod10 <= 4) return `${n} года`;
    return `${n} лет`;
  }

  function pluralLots(n) {
    const v = Math.abs(Math.floor(n));
    const mod100 = v % 100;
    const mod10 = mod100 % 10;
    if (mod100 >= 11 && mod100 <= 19) return `${v} лотов`;
    if (mod10 === 1) return `${v} лот`;
    if (mod10 >= 2 && mod10 <= 4) return `${v} лота`;
    return `${v} лотов`;
  }

  function pluralReviews(n) {
    const v = Math.abs(Math.floor(n));
    const mod100 = v % 100;
    const mod10 = mod100 % 10;
    if (mod100 >= 11 && mod100 <= 19) return `${v} отзывов`;
    if (mod10 === 1) return `${v} отзыв`;
    if (mod10 >= 2 && mod10 <= 4) return `${v} отзыва`;
    return `${v} отзывов`;
  }

  function formatRating(r) {
    const rounded = Math.round(r * 10) / 10;
    return Number.isInteger(rounded) ? rounded.toFixed(1) : String(rounded);
  }

  function classifySellerSignal(signal, now = Date.now(), opts = {}) {
    const isTrusted = Boolean(opts && opts.isTrusted === true);
    const src = signal && typeof signal === 'object' ? signal : null;
    if (!src && !isTrusted) return null;

    const isCompany = src?.companyAd === true;
    const knownPrivate = src?.companyAd === false;
    const tNow = validTime(now) ? now : Date.now();
    const regAt = validRegAt(src?.registeredAt) ? src.registeredAt : null;
    const ageDays = regAt !== null ? Math.max(0, Math.floor((tNow - regAt) / DAY_MS)) : null;
    const adsCount = src && src.activeAdsCount !== null && src.activeAdsCount !== undefined && validAdsCount(src.activeAdsCount)
      ? Math.floor(src.activeAdsCount)
      : null;
    const reviewsCount = src && src.reviewsCount !== null && src.reviewsCount !== undefined && validAdsCount(src.reviewsCount)
      ? Math.floor(src.reviewsCount)
      : null;
    let rating = src && src.rating !== null && src.rating !== undefined && validRating(src.rating)
      ? Math.round(src.rating * 100) / 100
      : null;
    if (rating === 0 && reviewsCount === 0) rating = null;

    const hasAnyData = ageDays !== null || adsCount !== null || isCompany || rating !== null || reviewsCount !== null;
    if (!isTrusted && !hasAnyData) return null;

    const regYear = regAt !== null ? new Date(regAt).getUTCFullYear() : null;
    const reasons = [];
    if (isTrusted) reasons.push('В вашем списке надёжных продавцов');
    if (rating !== null && reviewsCount !== null) {
      reasons.push(`Рейтинг ${formatRating(rating)} (${pluralReviews(reviewsCount)})`);
    } else if (rating !== null) {
      reasons.push(`Рейтинг ${formatRating(rating)} из 5`);
    } else if (reviewsCount !== null) {
      reasons.push(reviewsCount === 0 ? 'Пока нет отзывов' : `Отзывов: ${reviewsCount}`);
    }
    if (ageDays !== null) {
      if (ageDays < 14) reasons.push('Совсем новый аккаунт (менее 2 недель)');
      else if (ageDays < 30) reasons.push('Очень новый аккаунт (менее месяца)');
      else if (ageDays < 90) reasons.push('Молодой аккаунт (менее 3 месяцев)');
      else if (ageDays < 365) {
        const months = Math.min(11, Math.max(3, Math.floor(ageDays / 30)));
        reasons.push(`На Куфаре около ${months} мес.`);
      } else {
        const years = Math.max(1, Math.floor(ageDays / 365));
        reasons.push(regYear ? `На Куфаре ${pluralYears(years)} (с ${regYear} г.)` : `На Куфаре ${pluralYears(years)}`);
      }
    }
    if (adsCount !== null) {
      reasons.push(`Активных объявлений: ${adsCount}`);
    }
    if (isCompany) reasons.push('Профиль компании или магазина');
    else if (knownPrivate) reasons.push('Частный продавец');

    let level = '';
    let levelLabel = '';
    let label = '';

    // Priority 0: User's trusted seller list
    if (isTrusted) {
      level = 'green';
      levelLabel = 'Высокое доверие';
      label = rating !== null ? `★ ${formatRating(rating)}` : 'Надёжный';
    } else if (isCompany && regAt === null && rating === null && adsCount === null) {
      const shopReasons = ['Магазин или компания', 'Откройте объявление, чтобы увидеть стаж и отзывы'];
      return {
        level: 'shop',
        levelLabel: 'Магазин / компания',
        label: 'Магазин',
        reasons: shopReasons,
        title: `Магазин / компания: ${shopReasons.join(' · ')}`
      };
    } else {
      // Priority 1: Red ("Повышенный риск")
      const lowRating = rating !== null && rating < 3.5;
      const veryNewHighAds = ageDays !== null && ageDays < 30 && adsCount !== null && adsCount >= (isCompany ? 15 : 10);
      const freshNoStrongReviews = ageDays !== null && ageDays < 14 && !(rating !== null && rating >= 4.5 && reviewsCount !== null && reviewsCount >= 3);
      const privateExtremeAds = !isCompany && adsCount !== null && adsCount >= 40 && !(rating !== null && rating >= 4.5 && reviewsCount !== null && reviewsCount >= 5);

      if (lowRating || veryNewHighAds || freshNoStrongReviews || privateExtremeAds) {
        level = 'red';
        levelLabel = 'Повышенный риск';
        if (lowRating) label = `★ ${formatRating(rating)}`;
        else if (freshNoStrongReviews || veryNewHighAds) label = 'Новый аккаунт';
        else label = pluralLots(adsCount);
      } else {
        // Priority 2: Green ("Высокое доверие")
        const highRating = rating !== null && rating >= 4.5 && (reviewsCount === null || reviewsCount >= 2);
        const goodRatingWithAge = rating !== null && rating >= 4.3 && ageDays !== null && ageDays >= 180;
        const experiencedPrivate = !isCompany && ageDays !== null && ageDays >= 365 && (adsCount === null || adsCount < 15);
        const verifiedShop = isCompany && ((rating !== null && rating >= 4.3) || (ageDays !== null && ageDays >= 365));

        if (highRating || goodRatingWithAge || experiencedPrivate || verifiedShop) {
          level = 'green';
          levelLabel = 'Высокое доверие';
          if (rating !== null) {
            label = reviewsCount !== null ? `★ ${formatRating(rating)} (${reviewsCount})` : `★ ${formatRating(rating)}`;
          } else if (isCompany) {
            const years = ageDays !== null && ageDays >= 365 ? Math.max(1, Math.floor(ageDays / 365)) : 0;
            label = years > 0 ? `Магазин · ${years} г.` : 'Магазин';
          } else {
            const years = Math.max(1, Math.floor(ageDays / 365));
            label = `На Куфаре ${pluralYears(years)}`;
          }
        } else {
          // Priority 3: Amber ("Стоит проверить")
          const midRating = rating !== null && rating >= 3.5 && rating < 4.3;
          const youngAccount = ageDays !== null && ageDays < 90;
          const activePrivate = !isCompany && adsCount !== null && adsCount >= 15;
          const lowData =
            isCompany ||
            (ageDays !== null && ageDays < 365) ||
            (reviewsCount !== null && reviewsCount === 0 && (ageDays === null || ageDays < 365)) ||
            rating !== null ||
            reviewsCount !== null;

          if (!midRating && !youngAccount && !activePrivate && !lowData) return null;
          level = 'amber';
          levelLabel = 'Стоит проверить';
          if (rating !== null) {
            label = reviewsCount !== null ? `★ ${formatRating(rating)} (${reviewsCount})` : `★ ${formatRating(rating)}`;
          } else if (youngAccount) {
            label = 'Новый аккаунт';
          } else if (activePrivate) {
            label = pluralLots(adsCount);
          } else if (isCompany) {
            label = 'Магазин';
          } else if (ageDays !== null && ageDays >= 90) {
            const months = Math.min(11, Math.max(3, Math.floor(ageDays / 30)));
            label = `На Куфаре ${months} мес.`;
          } else if (reviewsCount === 0) {
            label = 'Нет отзывов';
          } else {
            label = 'Стоит проверить';
          }
        }
      }
    }

    const title = reasons.length ? `${levelLabel}: ${reasons.join(' · ')}` : levelLabel;
    return {level, levelLabel, label, reasons, title};
  }

  function getCounts() {
    return {priceCount: priceMap.size, seenCount: seenMap.size, sellerSignalCount: sellerSignalMap.size};
  }

  function percentile(sorted, q) {
    if (!sorted.length) return null;
    const pos = (sorted.length - 1) * q;
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    if (lo === hi) return sorted[lo];
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
  }

  function computePriceStats(prices) {
    const list = (Array.isArray(prices) ? prices : []).filter(p => typeof p === 'number' && Number.isFinite(p) && p > 1)
      .sort((a, b) => a - b);
    const count = list.length;
    if (!count) return {count: 0, min: null, median: null, max: null, p25: null, p75: null, spreadRatio: null};
    const min = list[0];
    const max = list[count - 1];
    if (count < 2) return {count, min, median: null, max, p25: null, p75: null, spreadRatio: null};
    const mid = count >> 1;
    const median = count % 2 ? list[mid] : (list[mid - 1] + list[mid]) / 2;
    const p25 = percentile(list, 0.25);
    const p75 = percentile(list, 0.75);
    const spreadRatio = p25 > 0 ? Math.round((p75 / p25) * 100) / 100 : null;
    return {count, min, median, max, p25, p75, spreadRatio};
  }

  function computeDealDiscount(priceByn, stats) {
    if (
      !stats ||
      typeof stats !== 'object' ||
      typeof stats.count !== 'number' ||
      stats.count < DEAL_MIN_SAMPLE ||
      typeof stats.median !== 'number' ||
      !Number.isFinite(stats.median) ||
      stats.median <= 1 ||
      typeof priceByn !== 'number' ||
      !Number.isFinite(priceByn) ||
      priceByn <= 1 ||
      priceByn >= stats.median
    ) {
      return null;
    }
    if (typeof stats.p25 === 'number' && typeof stats.p75 === 'number' && stats.p25 > 0 && (stats.p75 / stats.p25) > DEAL_MAX_SPREAD_RATIO) {
      return null;
    }
    const pct = Math.round(((stats.median - priceByn) / stats.median) * 100);
    if (pct < DEAL_THRESHOLD_PCT || pct > DEAL_MAX_DISCOUNT_PCT) return null;
    return {
      pct,
      median: stats.median,
      label: `Выгодно: -${pct}% от медианы`,
      title: `Цена ${formatMoney(priceByn)} BYN — на ${pct}% ниже медианы страницы (${formatMoney(stats.median)} BYN по ${stats.count} ценам на странице)`
    };
  }

  function formatThousands(n) {
    return Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  }

  function computeSqmPrice(meta, host) {
    if (!meta || typeof meta !== 'object') return null;
    const h = String(host || '').toLowerCase();
    const isReHost = h === 're.kufar.by' || h.endsWith('.re.kufar.by') || h.startsWith('re.');
    if (!isReHost) return null;
    const areaSqm = typeof meta.areaSqm === 'number' && Number.isFinite(meta.areaSqm) ? meta.areaSqm : null;
    if (areaSqm === null || areaSqm < 8 || areaSqm > 2000) return null;
    const priceUsd = typeof meta.priceUsd === 'number' && Number.isFinite(meta.priceUsd) ? meta.priceUsd : null;
    if (priceUsd !== null && priceUsd >= 1000) {
      const value = Math.round(priceUsd / areaSqm);
      if (value > 0) return {currency: 'USD', value};
    }
    const priceByn = typeof meta.priceByn === 'number' && Number.isFinite(meta.priceByn) ? meta.priceByn : null;
    if (priceByn !== null && priceByn >= 50) {
      const value = Math.round(priceByn / areaSqm);
      if (value > 0) return {currency: 'BYN', value};
    }
    return null;
  }

  function computeSubdomainMetric(meta, host, nowYear = new Date().getFullYear()) {
    if (!meta || typeof meta !== 'object') return null;
    const h = String(host || '').toLowerCase();
    const isAutoHost = h === 'auto.kufar.by' || h.endsWith('.auto.kufar.by') || h.startsWith('auto.');
    if (!isAutoHost) return null;

    const curYear = Number.isFinite(Number(nowYear)) ? Math.floor(Number(nowYear)) : new Date().getFullYear();
    const carYear = typeof meta.carYear === 'number' && Number.isFinite(meta.carYear) ? Math.floor(meta.carYear) : null;
    const mileageKm = typeof meta.mileageKm === 'number' && Number.isFinite(meta.mileageKm) ? Math.floor(meta.mileageKm) : null;
    if (carYear !== null && carYear >= 1970 && carYear <= curYear && mileageKm !== null && mileageKm >= 100 && mileageKm <= 2000000) {
      const ageYears = Math.max(1, curYear - carYear);
      const kmPerYear = Math.round(mileageKm / ageYears);
      const label = kmPerYear >= 1000 ? `~${Math.round(kmPerYear / 1000)} тыс. км/год` : '< 1 тыс. км/год';
      let tone = 'neutral';
      let title = `Средний пробег: ${formatThousands(kmPerYear)} км/год (${carYear} г., ${formatThousands(mileageKm)} км)`;
      if (ageYears >= 7 && kmPerYear < 6000) {
        tone = 'amber';
        title = `Подозрительно малый пробег: ${formatThousands(kmPerYear)} км/год за ${ageYears} лет — проверьте историю авто`;
      } else if (kmPerYear > 35000) {
        tone = 'amber';
        title = `Высокий годовой пробег: ${formatThousands(kmPerYear)} км/год — возможно такси или коммерческая эксплуатация`;
      }
      return {
        kind: 'km_per_year',
        value: kmPerYear,
        ageYears,
        label,
        title,
        tone
      };
    }

    return null;
  }

  globalThis.KufarPriceTracker = Object.freeze({
    MAX_ENTRIES, MAX_SEEN, MAX_SELLER_SIGNALS,
    PRICE_KEY, SEEN_KEY, SELLER_SIGNAL_KEY,
    DEAL_MIN_SAMPLE, DEAL_THRESHOLD_PCT, DEAL_MAX_SPREAD_RATIO, DEAL_MAX_DISCOUNT_PCT,
    load, observePrice, observeUsdPrice, getPriceDelta, markSeen, isSeen,
    observeSellerSignal, getSellerSignal, classifySellerSignal,
    getCounts, flush, clearAll, computePriceStats, computeDealDiscount, computeSqmPrice, computeSubdomainMetric
  });
})();
