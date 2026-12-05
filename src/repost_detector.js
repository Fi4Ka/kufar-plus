/* Kufar+ local repost detector (Step 5.1 + Step 6.1 Audit v2.8.0).
 * 100% offline local analysis: zero network activity, stores records strictly in chrome.storage.local
 * under kpRepostIndexV1 with bounded LRU capacity, cross-tab merge on flush, and TTL expiration.
 * Exposes globalThis.KufarPlusRepostDetector and module.exports for Node.js tests. */
(() => {
  'use strict';

  const STORAGE_KEY = 'kpRepostIndexV1';
  const MAX_RECORDS = 5000;
  const TTL_DAYS = 180;
  const DAY_MS = 24 * 60 * 60 * 1000;
  const DEFAULT_MIN_TITLE_AGE_MS = 20 * 3600 * 1000;
  const DEFAULT_MIN_IMAGE_AGE_MS = 2 * 3600 * 1000;
  const WRITE_DEBOUNCE_MS = 500;

  const AD_ID_RE = /^\d{4,16}$/;
  const SELLER_ID_RE = /^[a-z\d:_-]{1,120}$/i;
  const NOISE_PHRASES_RE = /(?:^|[^а-яa-z0-9])(?:цена\s+снижена|в\s+наличии)(?=$|[^а-яa-z0-9])/gi;
  const NOISE_WORDS = new Set([
    'срочно', 'торг', 'скидка', 'акция', 'отдам', 'продам', 'доставка'
  ]);
  const IMG_PREFIX_RE = /^(?:api\/v1\/kufar-ads\/images|v1\/[a-z0-9_-]+)\//i;
  const PLACEHOLDER_IMG_RE = /(?:logo|avatar|sprite|placeholder|no[-_]?photo|\.svg$)/i;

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

  function cleanPositivePrice(v) {
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 1) return null;
    return Math.round(v * 100) / 100;
  }

  function formatMoney(n) {
    const r = Math.round(Math.abs(n) * 100) / 100;
    const s = Number.isInteger(r) ? String(r) : r.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
    return s.replace(/\B(?=(\d{3})+(?!\d))/g, '\u00a0');
  }

  function normalizeTitleForFingerprint(title) {
    const base = String(title ?? '')
      .toLowerCase()
      .replace(/ё/g, 'е')
      .replace(NOISE_PHRASES_RE, ' ')
      .replace(/[^a-zа-я0-9]+/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!base) return '';
    const words = base.split(' ').filter(w => w && !NOISE_WORDS.has(w));
    return words.join(' ').trim();
  }

  function normalizeImagePath(imageUrl) {
    if (typeof imageUrl !== 'string' || !imageUrl.trim()) return '';
    try {
      const u = new URL(imageUrl.trim());
      if (u.protocol !== 'https:' || u.username || u.password) return '';
      const host = u.hostname.toLowerCase();
      if (host !== 'rms.kufar.by' && host !== 'yams.kufar.by' && !host.endsWith('.kufar.by')) return '';
      let p = u.pathname.replace(/^\/+|\/+$/g, '');
      p = p.replace(IMG_PREFIX_RE, '');
      p = p.replace(/^\/+|\/+$/g, '');
      if (p.length < 8 || PLACEHOLDER_IMG_RE.test(p)) return '';
      return p.toLowerCase();
    } catch {
      return '';
    }
  }

  function buildFingerprints(ad) {
    const sellerId = cleanSellerId(ad?.sellerId);
    const imgPath = normalizeImagePath(ad?.imageUrl);
    if (!sellerId) return { imgPath, imageKey: '', titleKey: '' };

    const imageKey = imgPath ? `${sellerId}|i:${imgPath}` : '';

    const normTitle = normalizeTitleForFingerprint(ad?.title);
    const significantWords = normTitle ? normTitle.split(' ').filter(w => w.length >= 2) : [];
    const isCompany = ad?.isCompany === true;
    const titleOk = isCompany
      ? (normTitle.length >= 22 && significantWords.length >= 4)
      : (normTitle.length >= 12 && significantWords.length >= 2);
    const titleKey = titleOk ? `${sellerId}|t:${normTitle}` : '';

    return { imgPath, imageKey, titleKey };
  }

  function buildRepostPayload(rec, matchedBy, curPriceByn, curPriceUsd, subdomain, now, currentAdId = '') {
    const daysSinceFirst = Math.max(0, Math.floor((now - rec.firstSeenAt) / DAY_MS));
    const firstPriceByn = cleanPositivePrice(rec.firstPriceByn);
    const firstPriceUsd = cleanPositivePrice(rec.firstPriceUsd);
    const curByn = cleanPositivePrice(curPriceByn);
    const curUsd = cleanPositivePrice(curPriceUsd);
    const priceDiffByn = (firstPriceByn !== null && curByn !== null)
      ? Math.round((curByn - firstPriceByn) * 100) / 100
      : null;
    const priceDiffUsd = (firstPriceUsd !== null && curUsd !== null)
      ? Math.round((curUsd - firstPriceUsd) * 100) / 100
      : null;

    const isUsdSubdomain = subdomain === 'auto' || subdomain === 're';
    const preferUsd = (isUsdSubdomain && firstPriceUsd !== null && curUsd !== null) ||
      (firstPriceByn === null && firstPriceUsd !== null);

    let pricePart = '';
    if (preferUsd && firstPriceUsd !== null) {
      pricePart = ` за ${formatMoney(firstPriceUsd)} $`;
      if (priceDiffUsd !== null && Math.abs(priceDiffUsd) >= 1) {
        const sign = priceDiffUsd > 0 ? '+' : '−';
        pricePart += ` (${sign}${formatMoney(priceDiffUsd)} $)`;
      }
    } else if (firstPriceByn !== null) {
      pricePart = ` за ${formatMoney(firstPriceByn)} Б`;
      if (priceDiffByn !== null && Math.abs(priceDiffByn) >= 1) {
        const sign = priceDiffByn > 0 ? '+' : '−';
        pricePart += ` (${sign}${formatMoney(priceDiffByn)} Б)`;
      }
    }

    const isResurrected = Boolean(
      rec.snapshotId && currentAdId && rec.snapshotId !== currentAdId &&
      (rec.snapshotStatus === 'removed' || (matchedBy === 'image' && (now - rec.firstSeenAt) >= DAY_MS))
    );
    const whenPart = daysSinceFirst > 0 ? `${daysSinceFirst} дн. назад` : 'ранее сегодня';
    let badgeText = daysSinceFirst > 0 ? `🔄 Перевыложено · ${daysSinceFirst} дн.` : '🔄 Перевыложено';
    let bannerText = `🔄 Перевыложено: впервые замечено ${whenPart}${pricePart}`;
    let tooltipText = rec.repostCount > 1
      ? `${bannerText} · перевыложено ${rec.repostCount} раз`
      : `${bannerText} (${matchedBy === 'image' ? 'совпало фото продавца' : 'совпал заголовок продавца'})`;

    if (isResurrected) {
      badgeText = '★ Слепок выложен заново';
      const oldPrice = preferUsd ? (rec.snapshotPriceUsd ?? firstPriceUsd) : (rec.snapshotPriceByn ?? firstPriceByn);
      const newPrice = preferUsd ? curUsd : curByn;
      const unit = preferUsd ? '$' : 'Б';
      if (oldPrice !== null && newPrice !== null) {
        bannerText = `★ Ваш сохранённый слепок выложен заново: было ${formatMoney(oldPrice)} ${unit}, сейчас ${formatMoney(newPrice)} ${unit}`;
      } else {
        bannerText = `★ Ваш сохранённый слепок выложен заново (${whenPart})`;
      }
      tooltipText = bannerText;
    }

    const out = {
      isRepost: true,
      matchedBy,
      firstSeenAt: rec.firstSeenAt,
      daysSinceFirst,
      firstPriceByn,
      firstPriceUsd,
      currentPriceByn: curByn,
      currentPriceUsd: curUsd,
      priceDiffByn,
      priceDiffUsd,
      repostCount: rec.repostCount || 1,
      originalAdId: rec.originalAdId,
      badgeText,
      bannerText,
      tooltipText
    };
    if (isResurrected) {
      out.snapshotResurrected = true;
      out.snapshotId = rec.snapshotId;
      out.snapshotWasRemoved = rec.snapshotStatus === 'removed';
      out.snapshotOldPriceByn = rec.snapshotPriceByn ?? firstPriceByn;
      out.snapshotOldPriceUsd = rec.snapshotPriceUsd ?? firstPriceUsd;
    }
    return out;
  }

  function mergeRecordObjects(a, b) {
    if (!a) return { ...b, repostAdIds: [...(b.repostAdIds || [])] };
    if (!b) return { ...a, repostAdIds: [...(a.repostAdIds || [])] };
    const earlier = a.firstSeenAt <= b.firstSeenAt ? a : b;
    const later = earlier === a ? b : a;
    const repostSet = new Set([...(a.repostAdIds || []), ...(b.repostAdIds || [])]);
    const repostAdIds = Array.from(repostSet).slice(-10);
    return {
      firstSeenAt: Math.min(a.firstSeenAt, b.firstSeenAt),
      lastSeenAt: Math.max(a.lastSeenAt, b.lastSeenAt),
      firstPriceByn: earlier.firstPriceByn ?? later.firstPriceByn ?? null,
      firstPriceUsd: earlier.firstPriceUsd ?? later.firstPriceUsd ?? null,
      originalAdId: earlier.originalAdId || later.originalAdId,
      repostAdIds,
      repostCount: Math.max(a.repostCount || 0, b.repostCount || 0, repostAdIds.length),
      snapshotId: a.snapshotId || b.snapshotId || '',
      snapshotStatus: a.snapshotStatus || b.snapshotStatus || '',
      snapshotPriceByn: a.snapshotPriceByn ?? b.snapshotPriceByn ?? null,
      snapshotPriceUsd: a.snapshotPriceUsd ?? b.snapshotPriceUsd ?? null
    };
  }

  function deserializeStoragePayload(rawVal, now, ttlMs) {
    const recMap = new Map();
    const recRows = Array.isArray(rawVal)
      ? rawVal
      : (rawVal && typeof rawVal === 'object' && Array.isArray(rawVal.records) ? rawVal.records : []);

    for (let i = 0; i < recRows.length; i++) {
      const row = recRows[i];
      if (!Array.isArray(row) || typeof row[0] !== 'string' || !row[0]) continue;
      const firstSeenAt = Number(row[1]);
      const lastSeenAt = Number(row[2]) || firstSeenAt;
      if (!Number.isFinite(firstSeenAt) || firstSeenAt <= 0 || now - lastSeenAt > ttlMs) continue;
      const originalAdId = cleanAdId(row[5]);
      if (!originalAdId) continue;
      const repostAdIds = Array.isArray(row[6]) ? row[6].map(cleanAdId).filter(Boolean).slice(-10) : [];
      const repostCount = Math.max(repostAdIds.length, Number(row[7]) || 0);
      const snapMeta = row[8] && typeof row[8] === 'object' ? row[8] : null;
      recMap.set(row[0], {
        firstSeenAt: Math.floor(firstSeenAt),
        lastSeenAt: Math.floor(lastSeenAt),
        firstPriceByn: cleanPositivePrice(row[3]),
        firstPriceUsd: cleanPositivePrice(row[4]),
        originalAdId,
        repostAdIds,
        repostCount,
        snapshotId: snapMeta ? cleanAdId(snapMeta.id) : '',
        snapshotStatus: snapMeta && (snapMeta.st === 'removed' || snapMeta.st === 'active') ? snapMeta.st : '',
        snapshotPriceByn: snapMeta ? cleanPositivePrice(snapMeta.pb) : null,
        snapshotPriceUsd: snapMeta ? cleanPositivePrice(snapMeta.pu) : null
      });
    }

    return { recMap };
  }

  function createDetector(opts = {}) {
    const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : () => Date.now();
    const minTitleAgeMs = Number.isFinite(Number(opts.minTitleAgeMs)) ? Math.max(0, Number(opts.minTitleAgeMs)) : DEFAULT_MIN_TITLE_AGE_MS;
    const minImageAgeMs = Number.isFinite(Number(opts.minImageAgeMs)) ? Math.max(0, Number(opts.minImageAgeMs)) : DEFAULT_MIN_IMAGE_AGE_MS;
    const maxRecords = Number.isFinite(Number(opts.maxRecords)) ? Math.max(10, Number(opts.maxRecords)) : MAX_RECORDS;
    const ttlMs = (Number.isFinite(Number(opts.ttlDays)) ? Math.max(1, Number(opts.ttlDays)) : TTL_DAYS) * DAY_MS;

    const getStorage = () => {
      if (opts.storage) return opts.storage;
      try { return globalThis.chrome?.storage?.local || null; } catch { return null; }
    };

    const records = new Map();
    const detectedByAd = new Map();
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

    function touchBounded(map, key, val) {
      if (map.has(key)) map.delete(key);
      map.set(key, val);
      while (map.size > maxRecords) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
      }
    }

    function scheduleWrite() {
      dirty = true;
      if (timer) return;
      timer = setTimeout(() => { timer = null; flush(); }, WRITE_DEBOUNCE_MS);
    }

    async function load() {
      records.clear();
      detectedByAd.clear();
      const raw = await storageCall('get', STORAGE_KEY);
      const { recMap } = deserializeStoragePayload(raw?.[STORAGE_KEY], nowFn(), ttlMs);
      for (const [k, v] of recMap) touchBounded(records, k, v);
      loaded = true;
      return getStats();
    }

    async function flush() {
      if (timer) { clearTimeout(timer); timer = null; }
      if (!dirty) return false;
      dirty = false;
      const epoch = clearEpoch;
      const now = nowFn();

      // Cross-tab soft merge: read latest from storage.local before writing back
      const existingRaw = await storageCall('get', STORAGE_KEY);
      if (epoch !== clearEpoch) return false;
      const disk = deserializeStoragePayload(existingRaw?.[STORAGE_KEY], now, ttlMs);

      const mergedRecs = new Map();
      for (const [k, v] of disk.recMap) mergedRecs.set(k, v);
      for (const [k, v] of records) {
        if (now - v.lastSeenAt > ttlMs) continue;
        mergedRecs.set(k, mergeRecordObjects(mergedRecs.get(k), v));
      }

      // Sort by lastSeenAt ascending so bounded trimming evicts oldest entries, never freshly updated ones
      let sortedEntries = Array.from(mergedRecs.entries())
        .sort((a, b) => (a[1].lastSeenAt - b[1].lastSeenAt) || (a[1].firstSeenAt - b[1].firstSeenAt));
      if (sortedEntries.length > maxRecords) {
        sortedEntries = sortedEntries.slice(sortedEntries.length - maxRecords);
      }

      records.clear();
      const recRows = [];
      for (let i = 0; i < sortedEntries.length; i++) {
        const [key, r] = sortedEntries[i];
        records.set(key, r);
        const row = [
          key, r.firstSeenAt, r.lastSeenAt, r.firstPriceByn, r.firstPriceUsd,
          r.originalAdId, r.repostAdIds, r.repostCount
        ];
        if (r.snapshotId) {
          row.push({ id: r.snapshotId, st: r.snapshotStatus || 'active', pb: r.snapshotPriceByn, pu: r.snapshotPriceUsd });
        }
        recRows.push(row);
      }

      if (epoch !== clearEpoch) return false;
      await storageCall('set', { [STORAGE_KEY]: { v: 2, records: recRows } });
      return true;
    }

    function observeAndDetect(ad) {
      const adId = cleanAdId(ad?.adId);
      const sellerId = cleanSellerId(ad?.sellerId);
      if (!adId || !sellerId) return null;

      const now = nowFn();
      const curPriceByn = cleanPositivePrice(ad?.priceByn);
      const curPriceUsd = cleanPositivePrice(ad?.priceUsd);
      const subdomain = String(ad?.subdomain || 'general').toLowerCase();

      const { imageKey, titleKey } = buildFingerprints(ad);

      const prevDetected = detectedByAd.get(adId);
      if (prevDetected) {
        const rec = records.get(prevDetected.key);
        if (rec) return buildRepostPayload(rec, prevDetected.matchedBy, curPriceByn, curPriceUsd, subdomain, now, adId);
      }

      if (!imageKey && !titleKey) return null;

      const checks = [];
      if (imageKey) checks.push({ key: imageKey, matchedBy: 'image', minAgeMs: minImageAgeMs });
      if (titleKey) checks.push({ key: titleKey, matchedBy: 'title', minAgeMs: minTitleAgeMs });

      for (let i = 0; i < checks.length; i++) {
        const { key, matchedBy, minAgeMs } = checks[i];
        const existing = records.get(key);
        if (!existing) continue;
        if (now - existing.lastSeenAt > ttlMs) {
          records.delete(key);
          continue;
        }
        if (existing.originalAdId === adId) {
          let updated = false;
          if (existing.firstPriceByn === null && curPriceByn !== null) { existing.firstPriceByn = curPriceByn; updated = true; }
          if (existing.firstPriceUsd === null && curPriceUsd !== null) { existing.firstPriceUsd = curPriceUsd; updated = true; }
          if (now - existing.lastSeenAt > DAY_MS) { existing.lastSeenAt = now; updated = true; }
          if (updated) {
            touchBounded(records, key, existing);
            scheduleWrite();
          }
          continue;
        }
        if (existing.repostAdIds.includes(adId)) {
          touchBounded(detectedByAd, adId, { key, matchedBy });
          return buildRepostPayload(existing, matchedBy, curPriceByn, curPriceUsd, subdomain, now, adId);
        }
        const ageThreshold = existing.snapshotId ? Math.min(minAgeMs, minImageAgeMs) : minAgeMs;
        if (now - existing.firstSeenAt >= ageThreshold) {
          existing.repostAdIds.push(adId);
          if (existing.repostAdIds.length > 10) existing.repostAdIds = existing.repostAdIds.slice(-10);
          existing.repostCount = Math.max(existing.repostCount + 1, existing.repostAdIds.length);
          existing.lastSeenAt = now;
          touchBounded(records, key, existing);
          scheduleWrite();
          touchBounded(detectedByAd, adId, { key, matchedBy });
          return buildRepostPayload(existing, matchedBy, curPriceByn, curPriceUsd, subdomain, now, adId);
        }
      }

      let added = false;
      for (let i = 0; i < checks.length; i++) {
        const { key } = checks[i];
        if (!records.has(key)) {
          touchBounded(records, key, {
            firstSeenAt: now,
            lastSeenAt: now,
            firstPriceByn: curPriceByn,
            firstPriceUsd: curPriceUsd,
            originalAdId: adId,
            repostAdIds: [],
            repostCount: 0,
            snapshotId: '',
            snapshotStatus: '',
            snapshotPriceByn: null,
            snapshotPriceUsd: null
          });
          added = true;
        }
      }
      if (added) scheduleWrite();

      return null;
    }

    function seedFromSnapshots(snapshots) {
      if (!Array.isArray(snapshots) || !snapshots.length) return 0;
      const now = nowFn();
      let seeded = 0;
      for (let i = 0; i < snapshots.length; i++) {
        const snap = snapshots[i];
        if (!snap || typeof snap !== 'object') continue;
        const adId = cleanAdId(snap.adId);
        const sellerId = cleanSellerId(snap.sellerId);
        const savedAt = Number(snap.savedAt);
        if (!adId || !sellerId || !Number.isFinite(savedAt) || savedAt <= 0) continue;
        if (now - savedAt > ttlMs) continue;
        const snapByn = cleanPositivePrice(snap.priceByn);
        const snapUsd = cleanPositivePrice(snap.priceUsd);
        const snapStatus = snap.status === 'removed' ? 'removed' : 'active';
        const { imageKey, titleKey } = buildFingerprints(snap);
        const keys = [imageKey, titleKey].filter(Boolean);
        for (const key of keys) {
          const existing = records.get(key);
          if (!existing) {
            touchBounded(records, key, {
              firstSeenAt: Math.floor(savedAt),
              lastSeenAt: Math.floor(savedAt),
              firstPriceByn: snapByn,
              firstPriceUsd: snapUsd,
              originalAdId: adId,
              repostAdIds: [],
              repostCount: 0,
              snapshotId: adId,
              snapshotStatus: snapStatus,
              snapshotPriceByn: snapByn,
              snapshotPriceUsd: snapUsd
            });
            seeded++;
          } else {
            let changed = false;
            if (savedAt < existing.firstSeenAt) {
              existing.firstSeenAt = Math.floor(savedAt);
              if (snapByn !== null) existing.firstPriceByn = snapByn;
              if (snapUsd !== null) existing.firstPriceUsd = snapUsd;
              existing.originalAdId = adId;
              changed = true;
            }
            if (!existing.snapshotId) {
              existing.snapshotId = adId;
              existing.snapshotStatus = snapStatus;
              existing.snapshotPriceByn = snapByn;
              existing.snapshotPriceUsd = snapUsd;
              changed = true;
            }
            if (changed) {
              touchBounded(records, key, existing);
              seeded++;
            }
          }
        }
      }
      if (seeded > 0) scheduleWrite();
      return seeded;
    }

    function getStats() {
      return { recordCount: records.size, detectedCount: detectedByAd.size, loaded };
    }

    async function clear() {
      clearEpoch++;
      if (timer) { clearTimeout(timer); timer = null; }
      records.clear();
      detectedByAd.clear();
      dirty = false;
      await storageCall('remove', STORAGE_KEY);
    }

    return Object.freeze({
      load,
      observeAndDetect,
      seedFromSnapshots,
      flush,
      getStats,
      clear
    });
  }

  const defaultDetector = createDetector();

  const api = Object.freeze({
    STORAGE_KEY,
    MAX_RECORDS,
    TTL_DAYS,
    DEFAULT_MIN_TITLE_AGE_MS,
    DEFAULT_MIN_IMAGE_AGE_MS,
    normalizeTitleForFingerprint,
    normalizeImagePath,
    createDetector,
    load: defaultDetector.load,
    observeAndDetect: defaultDetector.observeAndDetect,
    seedFromSnapshots: defaultDetector.seedFromSnapshots,
    flush: defaultDetector.flush,
    getStats: defaultDetector.getStats,
    clear: defaultDetector.clear
  });

  globalThis.KufarPlusRepostDetector = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})();
