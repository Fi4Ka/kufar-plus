/* Kufar+ local repost detector (Step 5.1, v2.8.0).
 * 100% offline local analysis: zero network activity, stores records strictly in chrome.storage.local
 * under kpRepostIndexV1 with bounded capacity and TTL expiration.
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
  const IMG_PREFIX_RE = /^(?:api\/v1\/kufar-ads\/images|v1\/(?:list_thumbs_2x|list_thumbs|ad_thumbs|gallery|images))\//i;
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
    if (!sellerId) return { imageKey: '', titleKey: '' };

    const imgPath = normalizeImagePath(ad?.imageUrl);
    const imageKey = imgPath ? `${sellerId}|i:${imgPath}` : '';

    const normTitle = normalizeTitleForFingerprint(ad?.title);
    const significantWords = normTitle ? normTitle.split(' ').filter(w => w.length >= 2) : [];
    const isCompany = ad?.isCompany === true;
    const titleOk = isCompany
      ? (normTitle.length >= 22 && significantWords.length >= 4)
      : (normTitle.length >= 12 && significantWords.length >= 2);
    const titleKey = titleOk ? `${sellerId}|t:${normTitle}` : '';

    return { imageKey, titleKey };
  }

  function buildRepostPayload(rec, matchedBy, currentPriceByn, now) {
    const daysSinceFirst = Math.max(0, Math.floor((now - rec.firstSeenAt) / DAY_MS));
    const daysLabel = daysSinceFirst === 0 ? 'сегодня' : `${daysSinceFirst} дн.`;
    const firstPriceByn = cleanPositivePrice(rec.firstPriceByn);
    const firstPriceUsd = cleanPositivePrice(rec.firstPriceUsd);
    const curByn = cleanPositivePrice(currentPriceByn);
    const priceDiffByn = (firstPriceByn !== null && curByn !== null)
      ? Math.round((curByn - firstPriceByn) * 100) / 100
      : null;

    const badgeText = daysSinceFirst > 0
      ? `🔄 Перевыложено · ${daysSinceFirst} дн.`
      : '🔄 Перевыложено';

    let pricePart = '';
    if (firstPriceByn !== null) {
      pricePart = ` за ${formatMoney(firstPriceByn)} Б`;
      if (priceDiffByn !== null && Math.abs(priceDiffByn) >= 1) {
        const sign = priceDiffByn > 0 ? '+' : '−';
        pricePart += ` (${sign}${formatMoney(priceDiffByn)} Б)`;
      }
    } else if (firstPriceUsd !== null) {
      pricePart = ` за ${formatMoney(firstPriceUsd)} $`;
    }

    const whenPart = daysSinceFirst > 0 ? `${daysSinceFirst} дн. назад` : 'ранее сегодня';
    const bannerText = `🔄 Перевыложено: впервые замечено ${whenPart}${pricePart}`;
    const tooltipText = rec.repostCount > 1
      ? `${bannerText} · перевыложено ${rec.repostCount} раз`
      : `${bannerText} (${matchedBy === 'image' ? 'совпало фото продавца' : 'совпал заголовок продавца'})`;

    return {
      isRepost: true,
      matchedBy,
      firstSeenAt: rec.firstSeenAt,
      daysSinceFirst,
      firstPriceByn,
      firstPriceUsd,
      currentPriceByn: curByn,
      priceDiffByn,
      repostCount: rec.repostCount || 1,
      originalAdId: rec.originalAdId,
      badgeText,
      bannerText,
      tooltipText
    };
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

    function touch(key, rec) {
      if (records.has(key)) records.delete(key);
      records.set(key, rec);
      while (records.size > maxRecords) {
        const oldest = records.keys().next().value;
        if (oldest === undefined) break;
        records.delete(oldest);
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
      const rows = Array.isArray(raw?.[STORAGE_KEY]) ? raw[STORAGE_KEY] : [];
      const now = nowFn();
      const start = Math.max(0, rows.length - maxRecords);
      for (let i = start; i < rows.length; i++) {
        const row = rows[i];
        if (!Array.isArray(row) || typeof row[0] !== 'string' || !row[0]) continue;
        const firstSeenAt = Number(row[1]);
        const lastSeenAt = Number(row[2]) || firstSeenAt;
        if (!Number.isFinite(firstSeenAt) || firstSeenAt <= 0) continue;
        if (now - lastSeenAt > ttlMs) continue;
        const originalAdId = cleanAdId(row[5]);
        if (!originalAdId) continue;
        const repostAdIds = Array.isArray(row[6]) ? row[6].map(cleanAdId).filter(Boolean).slice(0, 10) : [];
        const repostCount = Math.max(repostAdIds.length, Number(row[7]) || 0);
        const rec = {
          firstSeenAt: Math.floor(firstSeenAt),
          lastSeenAt: Math.floor(lastSeenAt),
          firstPriceByn: cleanPositivePrice(row[3]),
          firstPriceUsd: cleanPositivePrice(row[4]),
          originalAdId,
          repostAdIds,
          repostCount
        };
        touch(row[0], rec);
      }
      loaded = true;
      return getStats();
    }

    async function flush() {
      if (timer) { clearTimeout(timer); timer = null; }
      if (!dirty) return false;
      dirty = false;
      const now = nowFn();
      const rows = [];
      for (const [key, r] of records) {
        if (now - r.lastSeenAt > ttlMs) continue;
        rows.push([
          key,
          r.firstSeenAt,
          r.lastSeenAt,
          r.firstPriceByn,
          r.firstPriceUsd,
          r.originalAdId,
          r.repostAdIds,
          r.repostCount
        ]);
      }
      await storageCall('set', { [STORAGE_KEY]: rows });
      return true;
    }

    function observeAndDetect(ad) {
      const adId = cleanAdId(ad?.adId);
      const sellerId = cleanSellerId(ad?.sellerId);
      if (!adId || !sellerId) return null;

      const now = nowFn();
      const curPriceByn = cleanPositivePrice(ad?.priceByn);
      const curPriceUsd = cleanPositivePrice(ad?.priceUsd);

      const prevDetected = detectedByAd.get(adId);
      if (prevDetected) {
        const rec = records.get(prevDetected.key);
        if (rec) return buildRepostPayload(rec, prevDetected.matchedBy, curPriceByn, now);
      }

      const { imageKey, titleKey } = buildFingerprints(ad);
      if (!imageKey && !titleKey) return null;

      const checks = [];
      if (imageKey) checks.push({ key: imageKey, matchedBy: 'image', minAgeMs: minImageAgeMs });
      if (titleKey) checks.push({ key: titleKey, matchedBy: 'title', minAgeMs: minTitleAgeMs });

      // 1. Check for existing record first
      for (let i = 0; i < checks.length; i++) {
        const { key, matchedBy, minAgeMs } = checks[i];
        const existing = records.get(key);
        if (!existing) continue;
        if (now - existing.lastSeenAt > ttlMs) {
          records.delete(key);
          continue;
        }
        if (existing.originalAdId === adId) {
          if (now - existing.lastSeenAt > DAY_MS) {
            existing.lastSeenAt = now;
            touch(key, existing);
            scheduleWrite();
          }
          continue;
        }
        if (existing.repostAdIds.includes(adId)) {
          detectedByAd.set(adId, { key, matchedBy });
          return buildRepostPayload(existing, matchedBy, curPriceByn, now);
        }
        if (now - existing.firstSeenAt >= minAgeMs) {
          existing.repostAdIds.push(adId);
          if (existing.repostAdIds.length > 10) existing.repostAdIds = existing.repostAdIds.slice(-10);
          existing.repostCount = Math.max(existing.repostCount + 1, existing.repostAdIds.length);
          existing.lastSeenAt = now;
          touch(key, existing);
          scheduleWrite();
          detectedByAd.set(adId, { key, matchedBy });
          return buildRepostPayload(existing, matchedBy, curPriceByn, now);
        }
      }

      // 2. Record new fingerprint(s) when not already tracked
      let added = false;
      for (let i = 0; i < checks.length; i++) {
        const { key } = checks[i];
        if (!records.has(key)) {
          touch(key, {
            firstSeenAt: now,
            lastSeenAt: now,
            firstPriceByn: curPriceByn,
            firstPriceUsd: curPriceUsd,
            originalAdId: adId,
            repostAdIds: [],
            repostCount: 0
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
        const { imageKey, titleKey } = buildFingerprints(snap);
        const keys = [imageKey, titleKey].filter(Boolean);
        for (const key of keys) {
          const existing = records.get(key);
          if (!existing) {
            touch(key, {
              firstSeenAt: Math.floor(savedAt),
              lastSeenAt: Math.floor(savedAt),
              firstPriceByn: cleanPositivePrice(snap.priceByn),
              firstPriceUsd: cleanPositivePrice(snap.priceUsd),
              originalAdId: adId,
              repostAdIds: [],
              repostCount: 0
            });
            seeded++;
          } else if (savedAt < existing.firstSeenAt) {
            existing.firstSeenAt = Math.floor(savedAt);
            if (cleanPositivePrice(snap.priceByn) !== null) existing.firstPriceByn = cleanPositivePrice(snap.priceByn);
            existing.originalAdId = adId;
            touch(key, existing);
            seeded++;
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
