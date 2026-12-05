/* Kufar+ local shadow reseller detector (Step 6.2, v2.9.0).
 * 100% offline local analysis: zero network activity, stores records strictly in chrome.storage.local
 * under kpShadowResellerV1 with bounded LRU capacity, cross-tab merge on flush, and rolling window.
 * Exposes globalThis.KufarPlusShadowReseller and module.exports for Node.js tests. */
(() => {
  'use strict';

  const STORAGE_KEY = 'kpShadowResellerV1';
  const MAX_SELLERS = 4000;
  const WINDOW_DAYS = 60;
  const CATEGORY_THRESHOLD = 4;
  const TOTAL_THRESHOLD = 6;
  const MAX_ADS_PER_SELLER = 12;
  const DAY_MS = 24 * 60 * 60 * 1000;
  const WRITE_DEBOUNCE_MS = 500;

  const AD_ID_RE = /^\d{4,16}$/;
  const SELLER_ID_RE = /^[a-z\d:_-]{1,120}$/i;
  const CAT_ID_RE = /^[a-z\d_-]{1,24}$/i;

  const BUCKET_LABELS = Object.freeze({
    phones: 'телефонов',
    laptops: 'ноутбуков',
    cars: 'авто',
    realestate: 'объектов жилья',
    tires: 'шин и дисков',
    bikes: 'велосипедов',
    appliances: 'единиц техники',
    other: 'разных товаров'
  });

  const PHONES_RE = /(?:^|[^а-яa-z0-9])(?:iphone|айфон|samsung\s+galaxy|xiaomi|redmi|poco|pixel\s+\d|huawei|honor|realme|oneplus|смартфон[а-я]*|мобильн[а-я]*\s+телефон[а-я]*)(?=$|[^а-яa-z0-9])/i;
  const LAPTOPS_RE = /(?:^|[^а-яa-z0-9])(?:macbook|макбук|thinkpad|ideapad|zenbook|vivobook|ноутбук[а-я]*|ультрабук[а-я]*|laptop)(?=$|[^а-яa-z0-9])/i;
  const CARS_RE = /(?:^|[^а-яa-z0-9])(?:bmw|audi|mercedes|volkswagen|vw|skoda|toyota|honda|mazda|ford|opel|renault|peugeot|citroen|kia|hyundai|nissan|geely|lada|volvo|lexus|subaru|mitsubishi|chevrolet|fiat|автомобил[а-я]*|кроссовер[а-я]*|седан[а-я]*|универсал[а-я]*|хэтчбек[а-я]*)(?=$|[^а-яa-z0-9])/i;
  const REALESTATE_RE = /(?:^|[^а-яa-z0-9])(?:квартир[а-я]*|[1-6]-?комн|комнат[ауые]|коттедж[а-я]*|дач[ауеи]|участок|гараж[а-я]*|студи[яюи]|аренд[ауеы]|сдам|сниму)(?=$|[^а-яa-z0-9])/i;
  const TIRES_RE = /(?:^|[^а-яa-z0-9])(?:шин[аыу]|резин[аыу]|диск[иов]|r1[3-9]|r2[0-2]|белшин[аы]|michelin|continental|nokian|bridgestone|pirelli|goodyear)(?=$|[^а-яa-z0-9])/i;
  const BIKES_RE = /(?:^|[^а-яa-z0-9])(?:велосипед[а-я]*|велик[а-я]*|bmx|mtb|фэтбайк[а-я]*|электросамокат[а-я]*|самокат[а-я]*)(?=$|[^а-яa-z0-9])/i;
  const APPLIANCES_RE = /(?:^|[^а-яa-z0-9])(?:холодильник[а-я]*|стиральн[а-я]*|посудомоечн[а-я]*|микроволновк[а-я]*|пылесос[а-я]*|телевизор[а-я]*|кофемашин[а-я]*|морозильник[а-я]*|кондиционер[а-я]*|духов[а-я]*\s+шкаф)(?=$|[^а-яa-z0-9])/i;

  function cleanAdId(v) {
    if (v === null || v === undefined) return '';
    const s = String(v).trim();
    return AD_ID_RE.test(s) ? s : '';
  }

  function cleanSellerId(v) {
    if (v === null || v === undefined) return '';
    const s = String(v).trim();
    return SELLER_ID_RE.test(s) ? s : '';
  }

  function normalizeText(v) {
    return String(v ?? '').toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
  }

  function bucketLabel(bucket) {
    if (!bucket || typeof bucket !== 'string') return BUCKET_LABELS.other;
    if (BUCKET_LABELS[bucket]) return BUCKET_LABELS[bucket];
    if (bucket.startsWith('cat:')) return 'товаров одной категории';
    return BUCKET_LABELS.other;
  }

  function inferCategoryBucket(ad) {
    if (!ad || typeof ad !== 'object') return 'other';
    const sub = String(ad.subdomain || '').toLowerCase();
    if (sub === 'auto') return 'cars';
    if (sub === 're') return 'realestate';

    const title = normalizeText(ad.title);
    if (title) {
      if (PHONES_RE.test(title)) return 'phones';
      if (LAPTOPS_RE.test(title)) return 'laptops';
      if (TIRES_RE.test(title)) return 'tires';
      if (BIKES_RE.test(title)) return 'bikes';
      if (APPLIANCES_RE.test(title)) return 'appliances';
      if (REALESTATE_RE.test(title)) return 'realestate';
      if (CARS_RE.test(title)) return 'cars';
    }

    const catId = String(ad.categoryId ?? '').trim();
    if (catId && CAT_ID_RE.test(catId)) return `cat:${catId}`;
    return 'other';
  }

  function pruneSellerAds(adsMap, now, windowMs) {
    const entries = [];
    for (const [adId, info] of adsMap) {
      if (!info || !Number.isFinite(info.ts) || now - info.ts > windowMs) continue;
      entries.push([adId, info]);
    }
    if (entries.length > MAX_ADS_PER_SELLER) {
      entries.sort((a, b) => a[1].ts - b[1].ts);
      entries.splice(0, entries.length - MAX_ADS_PER_SELLER);
    }
    const next = new Map();
    let maxTs = 0;
    for (let i = 0; i < entries.length; i++) {
      const [id, info] = entries[i];
      next.set(id, info);
      if (info.ts > maxTs) maxTs = info.ts;
    }
    return { ads: next, lastSeenAt: maxTs };
  }

  function mergeSellerRecords(a, b, now, windowMs) {
    const combined = new Map();
    if (a?.ads) {
      for (const [id, info] of a.ads) combined.set(id, { bucket: info.bucket, ts: info.ts });
    }
    if (b?.ads) {
      for (const [id, info] of b.ads) {
        const prev = combined.get(id);
        if (!prev || info.ts >= prev.ts) {
          combined.set(id, { bucket: info.bucket || prev?.bucket || 'other', ts: Math.max(info.ts, prev?.ts || 0) });
        }
      }
    }
    const pruned = pruneSellerAds(combined, now, windowMs);
    if (pruned.ads.size === 0) return null;
    const lastSeenAt = Math.max(pruned.lastSeenAt, a?.lastSeenAt || 0, b?.lastSeenAt || 0);
    return { ads: pruned.ads, lastSeenAt };
  }

  function deserializePayload(rawVal, now, windowMs) {
    const map = new Map();
    const rows = rawVal && typeof rawVal === 'object' && Array.isArray(rawVal.sellers) ? rawVal.sellers : [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (!Array.isArray(row)) continue;
      const sellerId = cleanSellerId(row[0]);
      const lastSeenAt = Number(row[1]);
      if (!sellerId || !Number.isFinite(lastSeenAt) || now - lastSeenAt > windowMs) continue;
      const rawAds = Array.isArray(row[2]) ? row[2] : [];
      const adsMap = new Map();
      for (let j = 0; j < rawAds.length; j++) {
        const ar = rawAds[j];
        if (!Array.isArray(ar)) continue;
        const adId = cleanAdId(ar[0]);
        const bucket = typeof ar[1] === 'string' && ar[1] ? ar[1].slice(0, 32) : 'other';
        const ts = Number(ar[2]);
        if (!adId || !Number.isFinite(ts) || now - ts > windowMs) continue;
        adsMap.set(adId, { bucket, ts: Math.floor(ts) });
      }
      const pruned = pruneSellerAds(adsMap, now, windowMs);
      if (pruned.ads.size > 0) {
        map.set(sellerId, { ads: pruned.ads, lastSeenAt: Math.max(Math.floor(lastSeenAt), pruned.lastSeenAt) });
      }
    }
    return map;
  }

  function createTracker(opts = {}) {
    const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : () => Date.now();
    const maxSellers = Number.isFinite(Number(opts.maxSellers)) ? Math.max(10, Number(opts.maxSellers)) : MAX_SELLERS;
    const windowDays = Number.isFinite(Number(opts.windowDays)) ? Math.max(1, Number(opts.windowDays)) : WINDOW_DAYS;
    const windowMs = windowDays * DAY_MS;
    const categoryThreshold = Number.isFinite(Number(opts.categoryThreshold)) ? Math.max(2, Number(opts.categoryThreshold)) : CATEGORY_THRESHOLD;
    const totalThreshold = Number.isFinite(Number(opts.totalThreshold)) ? Math.max(2, Number(opts.totalThreshold)) : TOTAL_THRESHOLD;

    const getStorage = () => {
      if (opts.storage) return opts.storage;
      try { return globalThis.chrome?.storage?.local || null; } catch { return null; }
    };

    const sellers = new Map();
    let dirty = false;
    let timer = null;
    let loaded = false;
    let clearEpoch = 0;

    function storageCall(method, arg) {
      return new Promise(resolve => {
        const area = getStorage();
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

    function touchBounded(key, val) {
      if (sellers.has(key)) sellers.delete(key);
      sellers.set(key, val);
      while (sellers.size > maxSellers) {
        const oldest = sellers.keys().next().value;
        if (oldest === undefined) break;
        sellers.delete(oldest);
      }
    }

    function scheduleWrite() {
      dirty = true;
      if (timer) return;
      timer = setTimeout(() => { timer = null; flush(); }, WRITE_DEBOUNCE_MS);
    }

    async function load() {
      sellers.clear();
      const raw = await storageCall('get', STORAGE_KEY);
      const map = deserializePayload(raw?.[STORAGE_KEY], nowFn(), windowMs);
      for (const [k, v] of map) touchBounded(k, v);
      loaded = true;
      return getStats();
    }

    async function flush() {
      if (timer) { clearTimeout(timer); timer = null; }
      if (!dirty) return false;
      dirty = false;
      const epoch = clearEpoch;
      const now = nowFn();

      const existingRaw = await storageCall('get', STORAGE_KEY);
      if (epoch !== clearEpoch) return false;
      const disk = deserializePayload(existingRaw?.[STORAGE_KEY], now, windowMs);

      const merged = new Map();
      for (const [k, v] of disk) merged.set(k, v);
      for (const [k, v] of sellers) {
        const next = mergeSellerRecords(merged.get(k), v, now, windowMs);
        if (next) merged.set(k, next);
      }

      let sorted = Array.from(merged.entries()).sort((a, b) => a[1].lastSeenAt - b[1].lastSeenAt);
      if (sorted.length > maxSellers) {
        sorted = sorted.slice(sorted.length - maxSellers);
      }

      sellers.clear();
      const rows = [];
      for (let i = 0; i < sorted.length; i++) {
        const [sid, rec] = sorted[i];
        sellers.set(sid, rec);
        const adRows = [];
        for (const [adId, info] of rec.ads) {
          adRows.push([adId, info.bucket, info.ts]);
        }
        rows.push([sid, rec.lastSeenAt, adRows]);
      }

      if (epoch !== clearEpoch) return false;
      await storageCall('set', { [STORAGE_KEY]: { v: 1, sellers: rows } });
      return true;
    }

    function classify(sellerId, context = {}) {
      const empty = {
        isShadowReseller: false,
        totalAds: 0,
        topBucket: '',
        topBucketCount: 0,
        badgeText: '',
        tooltipText: ''
      };
      if (context?.isCompany === true || context?.isTrustedSeller === true) return empty;
      const sid = cleanSellerId(sellerId);
      if (!sid) return empty;
      const rec = sellers.get(sid);
      if (!rec) return empty;

      const now = nowFn();
      const bucketCounts = new Map();
      let totalAds = 0;
      for (const info of rec.ads.values()) {
        if (!info || now - info.ts > windowMs) continue;
        totalAds++;
        const b = info.bucket || 'other';
        bucketCounts.set(b, (bucketCounts.get(b) || 0) + 1);
      }

      let topBucket = '';
      let topBucketCount = 0;
      for (const [b, cnt] of bucketCounts) {
        if (b === 'other') continue;
        if (cnt > topBucketCount) {
          topBucket = b;
          topBucketCount = cnt;
        }
      }

      const hitCategory = topBucketCount >= categoryThreshold;
      const hitTotal = totalAds >= totalThreshold;
      const isShadowReseller = hitCategory || hitTotal;
      if (!isShadowReseller) {
        return { isShadowReseller: false, totalAds, topBucket, topBucketCount, badgeText: '', tooltipText: '' };
      }

      const displayCount = hitCategory ? topBucketCount : totalAds;
      const badgeText = `Серийный продавец (${displayCount})`;
      const tooltipText = hitCategory
        ? `Частный аккаунт, но замечено ${topBucketCount} ${bucketLabel(topBucket)} за последние ${windowDays} дн. — похож на перекупа или мини-магазин`
        : `Частный аккаунт, но замечено ${totalAds} разных объявлений за последние ${windowDays} дн. — похож на серийного продавца`;

      return {
        isShadowReseller: true,
        totalAds,
        topBucket,
        topBucketCount,
        badgeText,
        tooltipText
      };
    }

    function observe(ad) {
      if (!ad || typeof ad !== 'object' || ad.isCompany === true) {
        return classify(ad?.sellerId, { isCompany: true, isTrustedSeller: ad?.isTrustedSeller === true });
      }
      const adId = cleanAdId(ad.adId);
      const sellerId = cleanSellerId(ad.sellerId);
      if (!adId || !sellerId) {
        return classify(sellerId, { isCompany: false, isTrustedSeller: ad.isTrustedSeller === true });
      }

      const now = nowFn();
      const bucket = inferCategoryBucket(ad);
      let rec = sellers.get(sellerId);
      let changed = false;

      if (!rec) {
        const ads = new Map();
        ads.set(adId, { bucket, ts: Math.floor(now) });
        rec = { ads, lastSeenAt: Math.floor(now) };
        touchBounded(sellerId, rec);
        changed = true;
      } else {
        const prev = rec.ads.get(adId);
        if (!prev) {
          rec.ads.set(adId, { bucket, ts: Math.floor(now) });
          const pruned = pruneSellerAds(rec.ads, now, windowMs);
          rec.ads = pruned.ads;
          rec.lastSeenAt = Math.max(rec.lastSeenAt, Math.floor(now));
          touchBounded(sellerId, rec);
          changed = true;
        } else if (prev.bucket === 'other' && bucket !== 'other') {
          prev.bucket = bucket;
          prev.ts = Math.floor(now);
          rec.lastSeenAt = Math.max(rec.lastSeenAt, Math.floor(now));
          touchBounded(sellerId, rec);
          changed = true;
        } else if (now - prev.ts > DAY_MS) {
          prev.ts = Math.floor(now);
          rec.lastSeenAt = Math.max(rec.lastSeenAt, Math.floor(now));
          touchBounded(sellerId, rec);
          changed = true;
        }
      }

      if (changed) scheduleWrite();
      return classify(sellerId, { isCompany: false, isTrustedSeller: ad.isTrustedSeller === true });
    }

    function getStats() {
      return { sellerCount: sellers.size, loaded };
    }

    async function clear() {
      clearEpoch++;
      if (timer) { clearTimeout(timer); timer = null; }
      sellers.clear();
      dirty = false;
      await storageCall('remove', STORAGE_KEY);
    }

    return Object.freeze({
      load,
      observe,
      classify,
      flush,
      getStats,
      clear
    });
  }

  const defaultTracker = createTracker();

  const api = Object.freeze({
    STORAGE_KEY,
    MAX_SELLERS,
    WINDOW_DAYS,
    CATEGORY_THRESHOLD,
    TOTAL_THRESHOLD,
    MAX_ADS_PER_SELLER,
    inferCategoryBucket,
    bucketLabel,
    createTracker,
    load: defaultTracker.load,
    observe: defaultTracker.observe,
    classify: defaultTracker.classify,
    flush: defaultTracker.flush,
    getStats: defaultTracker.getStats,
    clear: defaultTracker.clear
  });

  globalThis.KufarPlusShadowReseller = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})();
