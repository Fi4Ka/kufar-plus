/* Kufar+ content script: passive interceptor bridge, semantic Grid/Flex slot finder,
 * O(1) seller & ad hiding (remove / collapse modes), incremental MutationObserver, and undo toast. */
(() => {
  'use strict';
  if (globalThis.__kufarPlusLoaded) return;
  globalThis.__kufarPlusLoaded = true;

  const K = globalThis.KufarPlus;
  const MSG_DATA = 'KUFAR_PLUS_DATA_V1';
  const MSG_REQUEST_CACHE = 'KUFAR_PLUS_REQUEST_CACHE_V1';
  const MSG_NAV = 'KUFAR_PLUS_NAV_V1';

  const MAX_META_CACHE = 15000;
  const DEBOUNCE_MS = 90;
  const UNDO_TIMEOUT_MS = 6000;
  const listingPattern = /^\/(?:item|vi)\/(?:[^/?#]+\/)*(\d{4,16})(?:[/?#]|$)/;
  const ITEM_LINK_SELECTOR = 'a[href*="/item/"],a[href*="/vi/"]';
  const STOP_TAGS = new Set(['BODY', 'HTML', 'MAIN', 'NAV', 'HEADER', 'FOOTER']);

  function matchesItemLink(el) {
    return !!(el && el.nodeType === 1 && (el.matches?.('a[href*="/item/"]') || el.matches?.('a[href*="/vi/"]')));
  }
  function closestItemLink(el) {
    return el?.closest?.('a[href*="/item/"]') || el?.closest?.('a[href*="/vi/"]') || null;
  }

  function safeLocationHostname() {
    try { return typeof location !== 'undefined' && location?.hostname ? String(location.hostname) : ''; }
    catch { return ''; }
  }
  function safeLocationHref() {
    try {
      return typeof location !== 'undefined' && location?.href ? String(location.href) : 'https://www.kufar.by/';
    } catch { return 'https://www.kufar.by/'; }
  }
  function safeLocationOrigin() {
    try {
      const o = typeof location !== 'undefined' && location?.origin ? String(location.origin) : '';
      return o && o !== 'null' ? o : '';
    } catch { return ''; }
  }
  function safePathname() {
    try { return typeof location !== 'undefined' && location?.pathname ? String(location.pathname) : '/'; }
    catch { return '/'; }
  }
  function safeSearch() {
    try { return typeof location !== 'undefined' && location?.search ? String(location.search) : ''; }
    catch { return ''; }
  }

  let settings = K.sanitize(K.defaults);
  let sellerIndex = K.buildSellerIndex(settings.blockedSellers);
  let trustedIndex = K.buildTrustedIndex(settings.trustedSellers);
  let hiddenAdIndex = K.buildAdIndex(settings.hiddenAds);
  let noteIndexes = K.buildNoteIndexes(settings.sellerNotes, settings.adNotes);

  function applySettings(next) {
    settings = K.sanitize(next || K.defaults);
    sellerIndex = K.buildSellerIndex(settings.blockedSellers);
    trustedIndex = K.buildTrustedIndex(settings.trustedSellers);
    hiddenAdIndex = K.buildAdIndex(settings.hiddenAds);
    noteIndexes = K.buildNoteIndexes(settings.sellerNotes, settings.adNotes);
  }

  let indexedAds = new Set();
  const blockedOwnerByAd = new Map();
  let currentIndexKey = '';
  let indexError = '';
  let indexPending = false;
  let indexEpoch = 0;

  const ownerByAd = new Map();
  const adMetaByAd = new Map();
  const phoneBySeller = new Map();
  const cardsByAd = new Map();
  const peekedAds = new Set();
  const savedSnapshotIds = new Set();
  const sessionHiddenBySeller = new Map();
  const markedRemovedInSession = new Set();
  const pendingRoots = new Set();
  const pendingNames = new Set();
  const STATUS_POS_KEY = 'kpStatusBadgePos';
  let statusBadgePos = null;

  let fullScanNeeded = true;
  let removedNodesSeen = false;
  let detailOwner = null;
  let lastSSR = null;
  let urlSeen = safeLocationHref();
  let total = 0;
  let hidden = 0;
  let hiddenBySellerCount = 0;
  let hiddenByAdCount = 0;
  let hiddenByFilterCount = 0;
  let renderTimer = null;
  let toastTimer = null;
  let writeQueue = Promise.resolve();
  let showHidden = false;
  let activeModalCleanup = null;

  function setBoundedMap(map, key, value) {
    if (map.has(key)) map.delete(key);
    map.set(key, value);
    while (map.size > MAX_META_CACHE) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  function cleanAdTitle(value) {
    if (typeof K.cleanAdTitle === 'function') return K.cleanAdTitle(value);
    return String(value ?? '').replace(/<[^>]*>/g, ' ').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 160);
  }

  function cleanAdId(value) {
    if (typeof K.cleanAdId === 'function') return K.cleanAdId(value);
    const s = String(value ?? '').trim();
    return /^\d{4,16}$/.test(s) ? s : '';
  }

  function isKufarHostname(host) {
    if (typeof K.isKufarHost === 'function') return K.isKufarHost(host);
    const h = String(host || '').toLowerCase();
    return h === 'kufar.by' || h.endsWith('.kufar.by');
  }

  function idFromLink(value) {
    if (!String(value || '').trim()) return '';
    try {
      const url = new URL(value, safeLocationHref());
      if (!isKufarHostname(url.hostname)) return '';
      return url.pathname.match(listingPattern)?.[1] || '';
    } catch { return ''; }
  }

  function isBlocked(id) { return !!id && sellerIndex.has(id); }
  function isAdHidden(adId) { return !!adId && hiddenAdIndex.has(adId); }

  function currentProfileSellerId() {
    const m = safePathname().match(/^\/(?:user|users|seller|sellers|profile|profiles|account|accounts)\/([a-z\d:_-]{2,120})(?:\/|$)/i);
    if (m) return K.cleanId(m[1]);
    if (/^\/l(?:\/|$)/.test(safePathname())) {
      const atid = new URLSearchParams(safeSearch()).get('atid');
      return K.cleanId(atid);
    }
    return '';
  }

  function resolveBlockedSellerId(adId, sellerId = '') {
    const cleanSid = K.cleanId(sellerId);
    if (cleanSid && isBlocked(cleanSid)) return cleanSid;
    const mapped = adId ? K.cleanId(blockedOwnerByAd.get(String(adId))) : '';
    if (mapped && isBlocked(mapped)) return mapped;
    const prof = currentProfileSellerId();
    if (prof && isBlocked(prof)) return prof;
    return mapped || '';
  }

  function cleanPhoneValue(value) {
    const cleaned = typeof K.cleanPhone === 'function'
      ? K.cleanPhone(value)
      : String(value ?? '').replace(/<[^>]*>/g, ' ').replace(/[^\d+\s()-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 32);
    return cleaned.replace(/\D/g, '').length >= 7 ? cleaned : '';
  }

  function recordSellerPhone(sellerId, rawPhone) {
    const id = K.cleanId(sellerId);
    const phone = cleanPhoneValue(rawPhone);
    if (!id || !phone) return false;
    const prev = phoneBySeller.get(id);
    if (prev !== phone) setBoundedMap(phoneBySeller, id, phone);
    if (trustedIndex.has(id)) {
      const existing = trustedIndex.get(id);
      if (existing && !cleanPhoneValue(existing.phone)) {
        const nextTrusted = settings.trustedSellers.map(t => (t.id === id ? {...t, phone} : t));
        applySettings({...settings, trustedSellers: nextTrusted});
        updateSettings(s => {
          const item = (Array.isArray(s.trustedSellers) ? s.trustedSellers : []).find(t => t.id === id);
          if (item && !cleanPhoneValue(item.phone)) item.phone = phone;
        });
      }
    }
    return prev !== phone;
  }

  function captureDetailPhone(ownerId) {
    const id = K.cleanId(ownerId);
    if (!id || typeof document === 'undefined' || !document.body) return '';
    let found = '';
    for (const a of document.querySelectorAll?.('a[href^="tel:"]') || []) {
      if (a.closest?.('[data-kp-ui]') || a.closest?.('[data-kp-card="1"]')) continue;
      const href = String(a.getAttribute?.('href') || a.href || '');
      const candidate = cleanPhoneValue(href.replace(/^tel:/i, '')) || cleanPhoneValue(a.textContent);
      if (candidate) { found = candidate; break; }
    }
    if (found) recordSellerPhone(id, found);
    return found || phoneBySeller.get(id) || '';
  }

  // ---------- SSR & Interceptor data ingestion ----------
  function parseKufarKopecks(val) {
    if (val === undefined || val === null || val === '') return undefined;
    if (typeof val === 'number') return Number.isFinite(val) && val >= 0 ? val / 100 : undefined;
    const s = String(val).trim();
    if (!s || !/^\d+$/.test(s)) return undefined;
    return Number(s) / 100;
  }

  function extractPriceFromNode(node) {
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
    if (typeof usd === 'number' && Number.isFinite(usd) && usd > 0) {
      out.priceUsd = usd;
    }
    if (textNegotiable || (explicitZeroOrEmpty && noPositiveByn && noPositiveUsd && !hasPositiveTextPrice)) {
      out.isNegotiable = true;
    }
    return out;
  }

  function isTruthyPaidFlag(v) {
    if (v === true) return true;
    if (typeof v === 'number') return Number.isFinite(v) && v > 0;
    if (typeof v === 'string') {
      const t = v.trim();
      return t !== '' && t !== '0' && !/^(?:false|no|none|null)$/i.test(t);
    }
    if (Array.isArray(v)) return v.length > 0;
    if (v && typeof v === 'object') return Object.keys(v).length > 0;
    return false;
  }

  function extractVipFromJsonNode(node) {
    if (!node || typeof node !== 'object') return undefined;
    if (
      node.is_vip === true || node.isVip === true ||
      node.is_top === true || node.isTop === true ||
      node.is_promoted === true || node.isPromoted === true
    ) {
      return true;
    }
    const ps = node.paid_services || node.paidServices;
    if (ps && typeof ps === 'object' && !Array.isArray(ps)) {
      for (const k of ['vip', 'polepos', 'ribbons', 'highlight', 'top', 'promoted', 'premium']) {
        if (isTruthyPaidFlag(ps[k])) return true;
      }
    }
    return undefined;
  }

  function parseJsonNumericParam(raw, allowFloat) {
    if (typeof raw === 'number') return Number.isFinite(raw) ? raw : undefined;
    if (typeof raw !== 'string') return undefined;
    const cleaned = raw.replace(/\u00a0/g, ' ').trim();
    if (!cleaned) return undefined;
    const m = allowFloat
      ? cleaned.match(/(\d+(?:[.,]\d+)?)/)
      : cleaned.replace(/\s+/g, '').match(/(\d+)/);
    if (!m) return undefined;
    const num = Number(m[1].replace(',', '.'));
    return Number.isFinite(num) ? num : undefined;
  }

  function extractSubdomainMetaFromJsonNode(node) {
    if (!node || typeof node !== 'object') return {};
    const out = {};
    const curYear = new Date().getFullYear();
    const host = safeLocationHostname().toLowerCase();
    const isAutoHost = host === 'auto.kufar.by' || host.endsWith('.auto.kufar.by') || host.startsWith('auto.');
    const isReHost = host === 're.kufar.by' || host.endsWith('.re.kufar.by') || host.startsWith('re.');
    const applyArea = raw => {
      if (isAutoHost || out.areaSqm !== undefined) return;
      const n = parseJsonNumericParam(raw, true);
      if (typeof n === 'number' && n >= 8 && n <= 2000) out.areaSqm = Math.round(n * 100) / 100;
    };
    const applyYear = raw => {
      if (out.carYear !== undefined) return;
      const n = parseJsonNumericParam(raw, false);
      if (typeof n === 'number' && n >= 1970 && n <= curYear) out.carYear = Math.floor(n);
    };
    const applyMileage = raw => {
      if (out.mileageKm !== undefined) return;
      const n = parseJsonNumericParam(raw, false);
      if (typeof n === 'number' && n >= 100 && n <= 2000000) out.mileageKm = Math.floor(n);
    };
    const params = node.ad_parameters || node.adParameters || node.parameters;
    if (Array.isArray(params)) {
      for (const entry of params) {
        if (!entry || typeof entry !== 'object') continue;
        const p = String(entry.p ?? entry.key ?? entry.name ?? '').toLowerCase();
        if (!p) continue;
        const raw = entry.v !== undefined && entry.v !== null && entry.v !== '' ? entry.v : entry.vl;
        if (!isAutoHost && (p === 'total_area' || p === 'ploshchad' || p === 'total_square' || (isReHost && (p === 'size' || p === 'area' || p === 'square')))) {
          applyArea(raw);
        } else if (p === 'regdate' || p === 'year' || p === 'car_year' || p === 'manufacture_year') {
          applyYear(raw);
        } else if (p === 'mileage' || p === 'cars_mileage' || p === 'car_mileage' || p === 'run' || p === 'odometer') {
          applyMileage(raw);
        }
      }
    }
    if (!isAutoHost && out.areaSqm === undefined) {
      applyArea(node.areaSqm ?? node.area_sqm ?? node.total_area ?? node.totalArea ?? (isReHost ? node.size : undefined));
    }
    if (out.carYear === undefined) applyYear(node.carYear ?? node.car_year ?? node.regdate ?? node.year);
    if (out.mileageKm === undefined) applyMileage(node.mileageKm ?? node.mileage_km ?? node.mileage ?? node.cars_mileage);
    return out;
  }

  function upsertAdRecord(adId, sellerId, sellerName, title, companyAd, priceByn, isNegotiable, extra = null) {
    const cleanIdVal = cleanAdId(adId);
    if (!cleanIdVal) return false;
    let changed = false;

    const cleanSeller = K.cleanId(sellerId);
    const cleanName = cleanSeller ? K.cleanSellerName(sellerName, cleanSeller) : '';
    if (cleanSeller) {
      const prevOwner = ownerByAd.get(cleanIdVal);
      const mergedName = cleanName || prevOwner?.name || '';
      if (!prevOwner || prevOwner.id !== cleanSeller || prevOwner.name !== mergedName) {
        const nextOwner = {id: cleanSeller, name: mergedName, profileUrl: K.sellerProfileUrl(cleanSeller)};
        setBoundedMap(ownerByAd, cleanIdVal, nextOwner);
        if (cleanIdVal === idFromLink(safeLocationHref())) detailOwner = nextOwner;
        changed = true;
      }
    }

    const cleanedTitle = cleanAdTitle(title);
    const prevMeta = adMetaByAd.get(cleanIdVal);
    const ext = extra && typeof extra === 'object' ? extra : null;
    const nextMeta = {
      sellerId: cleanSeller || prevMeta?.sellerId || '',
      sellerName: cleanName || prevMeta?.sellerName || '',
      title: cleanedTitle || prevMeta?.title || '',
      companyAd: typeof companyAd === 'boolean' ? companyAd : prevMeta?.companyAd,
      priceByn: typeof priceByn === 'number' && Number.isFinite(priceByn) ? priceByn : prevMeta?.priceByn,
      priceUsd: typeof ext?.priceUsd === 'number' && Number.isFinite(ext.priceUsd) && ext.priceUsd > 0 ? ext.priceUsd : prevMeta?.priceUsd,
      isNegotiable: typeof isNegotiable === 'boolean' ? isNegotiable : prevMeta?.isNegotiable,
      isVip: typeof ext?.isVip === 'boolean' ? ext.isVip : prevMeta?.isVip,
      areaSqm: typeof ext?.areaSqm === 'number' && Number.isFinite(ext.areaSqm) ? ext.areaSqm : prevMeta?.areaSqm,
      carYear: typeof ext?.carYear === 'number' && Number.isFinite(ext.carYear) ? ext.carYear : prevMeta?.carYear,
      mileageKm: typeof ext?.mileageKm === 'number' && Number.isFinite(ext.mileageKm) ? ext.mileageKm : prevMeta?.mileageKm,
      condition: ext?.condition || prevMeta?.condition || '',
      photosCount: typeof ext?.photosCount === 'number' && Number.isFinite(ext.photosCount) ? ext.photosCount : prevMeta?.photosCount,
      categoryId: ext?.categoryId || prevMeta?.categoryId || '',
      regionId: ext?.regionId || prevMeta?.regionId || '',
      imageUrl: ext?.imageUrl || prevMeta?.imageUrl || '',
      description: ext?.description || prevMeta?.description || '',
      paramsText: ext?.paramsText || prevMeta?.paramsText || ''
    };
    if (!prevMeta ||
        prevMeta.sellerId !== nextMeta.sellerId ||
        prevMeta.sellerName !== nextMeta.sellerName ||
        prevMeta.title !== nextMeta.title ||
        prevMeta.companyAd !== nextMeta.companyAd ||
        prevMeta.priceByn !== nextMeta.priceByn ||
        prevMeta.priceUsd !== nextMeta.priceUsd ||
        prevMeta.isNegotiable !== nextMeta.isNegotiable ||
        prevMeta.isVip !== nextMeta.isVip ||
        prevMeta.areaSqm !== nextMeta.areaSqm ||
        prevMeta.carYear !== nextMeta.carYear ||
        prevMeta.mileageKm !== nextMeta.mileageKm ||
        prevMeta.condition !== nextMeta.condition ||
        prevMeta.photosCount !== nextMeta.photosCount ||
        prevMeta.categoryId !== nextMeta.categoryId ||
        prevMeta.regionId !== nextMeta.regionId ||
        prevMeta.imageUrl !== nextMeta.imageUrl ||
        prevMeta.description !== nextMeta.description ||
        prevMeta.paramsText !== nextMeta.paramsText) {
      setBoundedMap(adMetaByAd, cleanIdVal, nextMeta);
      changed = true;
    }
    return changed;
  }

  // ---------- Passive seller signal helpers (zero network requests, zero hashed classes) ----------
  const MIN_REG_TS = 946684800000;
  const SIGNAL_MONTH_STEMS = [
    [/^(?:январ[ьяею]?|янв\.?|студзен[ья])$/i, 0],
    [/^(?:феврал[ьяею]?|февр?\.?|лютага)$/i, 1],
    [/^(?:март[аеу]?|мар\.?|сакавік[ау]?)$/i, 2],
    [/^(?:апрел[ьяею]?|апр\.?|красавік[ау]?)$/i, 3],
    [/^(?:ма[йяею]|травн[ья]|траўн[ья])$/i, 4],
    [/^(?:июн[ьяею]?|июн\.?|чэрвен[ья])$/i, 5],
    [/^(?:июл[ьяею]?|июл\.?|ліпен[ья])$/i, 6],
    [/^(?:август[аеу]?|авг\.?|жніўн[ья])$/i, 7],
    [/^(?:сентябр[ьяею]?|сент?\.?|верасн[ья])$/i, 8],
    [/^(?:октябр[ьяею]?|окт\.?|кастрычнік[ау]?)$/i, 9],
    [/^(?:ноябр[ьяею]?|нояб?\.?|лістапад[ау]?)$/i, 10],
    [/^(?:декабр[ьяею]?|дек\.?|снежн[ья])$/i, 11]
  ];
  const SIGNAL_REG_KEYS = [
    'registration_date', 'registrationDate', 'registered_at', 'registeredAt',
    'member_since', 'memberSince', 'seller_registered_at', 'sellerRegisteredAt',
    'account_registered_at', 'accountRegisteredAt'
  ];
  const SIGNAL_CREATED_KEYS = ['created_at', 'createdAt', 'date_created', 'dateCreated'];
  const SIGNAL_ADS_KEYS = [
    'active_ads_count', 'activeAdsCount', 'ads_count', 'adsCount',
    'listings_count', 'listingsCount', 'total_ads', 'totalAds', 'ad_count', 'adCount'
  ];
  const SIGNAL_RATING_KEYS = [
    'rating', 'average_rating', 'averageRating', 'avg_rating', 'avgRating',
    'seller_rating', 'sellerRating', 'reviews_rating', 'reviewsRating', 'score', 'stars'
  ];
  const SIGNAL_REVIEWS_KEYS = [
    'reviews_count', 'reviewsCount', 'review_count', 'reviewCount',
    'feedback_count', 'feedbackCount', 'ratings_count', 'ratingsCount', 'total_reviews', 'totalReviews'
  ];

  function parseSignalTimestamp(raw, now = Date.now()) {
    if (raw === undefined || raw === null || raw === '') return undefined;
    const maxTs = now + 7 * 86400000;
    if (typeof raw === 'number') {
      if (!Number.isFinite(raw) || raw <= 0) return undefined;
      if (raw >= 946684800 && raw < 10000000000) {
        const ms = Math.floor(raw * 1000);
        return ms >= MIN_REG_TS && ms <= maxTs ? ms : undefined;
      }
      if (raw >= MIN_REG_TS && raw <= maxTs) return Math.floor(raw);
      return undefined;
    }
    if (typeof raw !== 'string') return undefined;
    const s = raw.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
    if (!s || s.length > 160) return undefined;
    if (/^\d{10}$/.test(s)) {
      const ms = Number(s) * 1000;
      return ms >= MIN_REG_TS && ms <= maxTs ? ms : undefined;
    }
    if (/^\d{12,13}$/.test(s)) {
      const ms = Number(s);
      return ms >= MIN_REG_TS && ms <= maxTs ? ms : undefined;
    }
    if (/сегодня/i.test(s)) return Math.floor(now);
    if (/вчера/i.test(s)) return Math.floor(now - 86400000);
    const dmy = s.match(/(?:^|\b)(\d{1,2})[./](\d{1,2})[./](20\d{2})(?:\b|$)/);
    if (dmy) {
      const d = Number(dmy[1]), m = Number(dmy[2]), y = Number(dmy[3]);
      if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
        const ms = Date.UTC(y, m - 1, d);
        if (ms >= MIN_REG_TS && ms <= maxTs) return ms;
      }
    }
    const ruMatch = s.match(/(?:^|[^\d])(?:(\d{1,2})\s+)?([а-яёіў]+\.?)\s+(20\d{2})(?:\s*(?:г\.?|года?))?(?:$|[^а-яё\d])/i);
    if (ruMatch) {
      const day = ruMatch[1] ? Number(ruMatch[1]) : 1;
      const monthWord = ruMatch[2];
      const year = Number(ruMatch[3]);
      for (const [re, idx] of SIGNAL_MONTH_STEMS) {
        if (re.test(monthWord)) {
          const safeDay = day >= 1 && day <= 31 ? day : 1;
          const ms = Date.UTC(year, idx, safeDay);
          if (ms >= MIN_REG_TS && ms <= maxTs) return ms;
          break;
        }
      }
    }
    const relYears = s.match(/(\d{1,2})\s*(?:г\.|год(?:а|ов)?|лет)(?:$|[^а-яё\d])/i);
    if (relYears) {
      const ms = Math.floor(now - Number(relYears[1]) * 365 * 86400000);
      if (ms >= MIN_REG_TS && ms <= maxTs) return ms;
    }
    const relMonths = s.match(/(\d{1,2})\s*(?:мес\.?|месяц(?:а|ев)?)(?:$|[^а-яё\d])/i);
    if (relMonths) {
      const ms = Math.floor(now - Number(relMonths[1]) * 30 * 86400000);
      if (ms >= MIN_REG_TS && ms <= maxTs) return ms;
    }
    const relDays = s.match(/(\d{1,3})\s*(?:дн\.?|день|дня|дней)(?:$|[^а-яё\d])/i);
    if (relDays) {
      const ms = Math.floor(now - Number(relDays[1]) * 86400000);
      if (ms >= MIN_REG_TS && ms <= maxTs) return ms;
    }
    const yearOnly = s.match(/(?:^|\b)(?:с\s*)?(20\d{2})(?:\s*(?:г\.?|года?))?(?:\b|$)/i);
    if (yearOnly && !/[-T/]/.test(s)) {
      const ms = Date.UTC(Number(yearOnly[1]), 0, 1);
      if (ms >= MIN_REG_TS && ms <= maxTs) return ms;
    }
    if (/20\d{2}/.test(s) && /[-T/]/.test(s)) {
      const ms = Date.parse(s);
      if (Number.isFinite(ms) && ms >= MIN_REG_TS && ms <= maxTs) return Math.floor(ms);
    }
    return undefined;
  }

  function parseSignalAdsCount(raw) {
    if (raw === undefined || raw === null || raw === '') return undefined;
    if (typeof raw === 'number') return Number.isInteger(raw) && raw >= 0 && raw <= 1000000 ? raw : undefined;
    if (typeof raw === 'string') {
      const s = raw.trim();
      if (/^\d{1,7}$/.test(s)) {
        const n = Number(s);
        if (n >= 0 && n <= 1000000) return n;
      }
    }
    return undefined;
  }

  function parseSignalRating(raw) {
    if (raw === undefined || raw === null || raw === '' || typeof raw === 'boolean') return undefined;
    let n = NaN;
    if (typeof raw === 'number') n = raw;
    else if (typeof raw === 'string') {
      const s = raw.replace(/\u00a0/g, ' ').trim().replace(',', '.');
      if (/^\d(?:\.\d{1,2})?$/.test(s)) n = Number(s);
    }
    if (!Number.isFinite(n) || n < 0 || n > 5) return undefined;
    return Math.round(n * 100) / 100;
  }

  function extractRatingPairFromJson(obj, out) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
    if (out.reviewsCount === undefined) {
      for (const k of SIGNAL_REVIEWS_KEYS) {
        const cnt = parseSignalAdsCount(obj[k]);
        if (cnt !== undefined) { out.reviewsCount = cnt; break; }
      }
    }
    if (out.rating === undefined) {
      for (const k of SIGNAL_RATING_KEYS) {
        const r = parseSignalRating(obj[k]);
        if (r !== undefined) { out.rating = r; break; }
      }
    }
    if (obj.rating && typeof obj.rating === 'object' && !Array.isArray(obj.rating)) {
      if (out.rating === undefined) {
        const r = parseSignalRating(obj.rating.value ?? obj.rating.score ?? obj.rating.avg ?? obj.rating.average ?? obj.rating.rating);
        if (r !== undefined) out.rating = r;
      }
      if (out.reviewsCount === undefined) {
        const cnt = parseSignalAdsCount(obj.rating.count ?? obj.rating.total ?? obj.rating.total_count ?? obj.rating.reviews_count);
        if (cnt !== undefined) out.reviewsCount = cnt;
      }
    }
    if (obj.reviews && typeof obj.reviews === 'object' && !Array.isArray(obj.reviews)) {
      if (out.rating === undefined) {
        const r = parseSignalRating(obj.reviews.rating ?? obj.reviews.value ?? obj.reviews.avg ?? obj.reviews.average ?? obj.reviews.score);
        if (r !== undefined) out.rating = r;
      }
      if (out.reviewsCount === undefined) {
        const cnt = parseSignalAdsCount(obj.reviews.count ?? obj.reviews.total ?? obj.reviews.total_count);
        if (cnt !== undefined) out.reviewsCount = cnt;
      }
    }
  }

  function extractSellerSignalFromJsonNode(node, isListingNode = false) {
    const out = {};
    if (!node || typeof node !== 'object') return out;
    if (typeof node.company_ad === 'boolean') out.companyAd = node.company_ad;
    else if (typeof node.companyAd === 'boolean') out.companyAd = node.companyAd;
    else if (!isListingNode && typeof node.is_company === 'boolean') out.companyAd = node.is_company;
    else if (!isListingNode && typeof node.isCompany === 'boolean') out.companyAd = node.isCompany;

    for (const k of SIGNAL_REG_KEYS) {
      const ts = parseSignalTimestamp(node[k]);
      if (ts !== undefined) { out.registeredAt = ts; break; }
    }
    for (const k of SIGNAL_ADS_KEYS) {
      const cnt = parseSignalAdsCount(node[k]);
      if (cnt !== undefined) { out.activeAdsCount = cnt; break; }
    }
    extractRatingPairFromJson(node, out);
    const params = node.account_parameters || node.accountParameters;
    if (Array.isArray(params)) {
      for (const entry of params) {
        if (!entry || typeof entry !== 'object') continue;
        const p = String(entry.p ?? entry.key ?? entry.name ?? '').toLowerCase();
        const pl = String(entry.pl ?? entry.label ?? '').toLowerCase();
        if (out.registeredAt === undefined &&
          (p === 'registration_date' || p === 'registered_at' || p === 'created_at' || p === 'member_since' || p === 'date_created' || /на\s+куфаре|регистрац/i.test(pl))) {
          const ts = parseSignalTimestamp(entry.v) ?? parseSignalTimestamp(entry.vl) ?? parseSignalTimestamp(entry.value);
          if (ts !== undefined) out.registeredAt = ts;
        }
        if (out.activeAdsCount === undefined &&
          (p === 'active_ads_count' || p === 'ads_count' || p === 'listings_count' || p === 'total_ads' || p === 'ad_count' || /активн[а-яё]*\s+объявлен/i.test(pl))) {
          const cnt = parseSignalAdsCount(entry.v) ?? parseSignalAdsCount(entry.vl) ?? parseSignalAdsCount(entry.value);
          if (cnt !== undefined) out.activeAdsCount = cnt;
        }
        if (out.rating === undefined &&
          (p === 'rating' || p === 'average_rating' || p === 'avg_rating' || p === 'seller_rating' || /рейтинг|оценк/i.test(pl))) {
          const r = parseSignalRating(entry.v) ?? parseSignalRating(entry.vl) ?? parseSignalRating(entry.value);
          if (r !== undefined) out.rating = r;
        }
        if (out.reviewsCount === undefined &&
          (p === 'reviews_count' || p === 'review_count' || p === 'feedback_count' || p === 'ratings_count' || p === 'total_reviews' || /отзыв/i.test(pl))) {
          const cnt = parseSignalAdsCount(entry.v) ?? parseSignalAdsCount(entry.vl) ?? parseSignalAdsCount(entry.value);
          if (cnt !== undefined) out.reviewsCount = cnt;
        }
      }
    }
    for (const subKey of ['account', 'seller', 'owner', 'user', 'author', 'sellerInfo', 'userInfo', 'accountInfo']) {
      const sub = node[subKey];
      if (!sub || typeof sub !== 'object' || Array.isArray(sub)) continue;
      if (out.companyAd === undefined) {
        if (typeof sub.company_ad === 'boolean') out.companyAd = sub.company_ad;
        else if (typeof sub.companyAd === 'boolean') out.companyAd = sub.companyAd;
        else if (typeof sub.is_company === 'boolean') out.companyAd = sub.is_company;
        else if (typeof sub.isCompany === 'boolean') out.companyAd = sub.isCompany;
      }
      if (out.registeredAt === undefined) {
        for (const k of [...SIGNAL_REG_KEYS, ...SIGNAL_CREATED_KEYS]) {
          const ts = parseSignalTimestamp(sub[k]);
          if (ts !== undefined) { out.registeredAt = ts; break; }
        }
      }
      if (out.activeAdsCount === undefined) {
        for (const k of SIGNAL_ADS_KEYS) {
          const cnt = parseSignalAdsCount(sub[k]);
          if (cnt !== undefined) { out.activeAdsCount = cnt; break; }
        }
      }
      extractRatingPairFromJson(sub, out);
    }
    if (out.registeredAt === undefined) {
      for (const k of SIGNAL_CREATED_KEYS) {
        const raw = node[k];
        if (raw === undefined || raw === null) continue;
        if (isListingNode && (raw === node.list_time || raw === node.listTime)) continue;
        const ts = parseSignalTimestamp(raw);
        if (ts !== undefined) { out.registeredAt = ts; break; }
      }
    }
    if (out.rating === 0 && out.reviewsCount === 0) delete out.rating;
    return out;
  }

  function extractDomRatingAndReviews(root, skipCards = false) {
    const out = {};
    if (!root || root.nodeType !== 1) return out;
    const stack = [root];
    let guard = 0;
    while (stack.length && guard++ < 500) {
      const el = stack.pop();
      if (!el || el.nodeType !== 1) continue;
      if (el !== root && el.hasAttribute?.('data-kp-ui')) continue;
      if (skipCards && el.getAttribute?.('data-kp-card') === '1') continue;
      if (el.tagName === 'SCRIPT' || el.tagName === 'STYLE') continue;

      const kids = el.children;
      if (kids && kids.length) {
        for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
      }

      const tid = String(el.getAttribute?.('data-testid') || '').toLowerCase();
      const aria = String(el.getAttribute?.('aria-label') || '');
      const rawText = String(el.textContent || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
      const hasRatingHint = /rating|star|score/i.test(tid) || /рейтинг|оценк|звезд/i.test(aria);
      const hasReviewHint = /review|feedback/i.test(tid) || /отзыв/i.test(aria);

      const sources = [];
      if (aria && aria.length <= 160) sources.push(aria);
      if (rawText && rawText.length <= 160) sources.push(rawText);

      for (const txt of sources) {
        if (out.rating === undefined) {
          const mExplicit =
            txt.match(/(?:★|⭐|рейтинг\s*[:—–-]?|оценка\s*[:—–-]?)\s*([0-5](?:[.,]\d{1,2})?)(?:\s*(?:из\s*5|\/\s*5))?(?!\s*(?:р\.|руб|byn|\$|€|л\b|км|м²))/i) ||
            txt.match(/(?:^|[^\d.,])([0-5](?:[.,]\d{1,2})?)\s*(?:из\s*5|\/\s*5)(?:$|[^а-яё\d])/i) ||
            txt.match(/(?:^|[^\d.,])([0-5][.,]\d{1,2})\s*(?:\(\s*(\d{1,6})\s*(?:отзыв[а-яё]*)?\s*\)|[·•,]\s*(\d{1,6})\s*отзыв)/i);
          if (mExplicit) {
            const r = parseSignalRating(mExplicit[1]);
            if (r !== undefined) out.rating = r;
            const c = parseSignalAdsCount(mExplicit[2] ?? mExplicit[3]);
            if (out.reviewsCount === undefined && c !== undefined) out.reviewsCount = c;
          } else if (hasRatingHint && (!kids || !kids.length)) {
            const mPure = txt.match(/(?:^|[^\d.,])([0-5](?:[.,]\d{1,2})?)(?:$|[^\d.,])/);
            if (mPure) {
              const r = parseSignalRating(mPure[1]);
              if (r !== undefined) out.rating = r;
            }
          }
        }
        if (out.reviewsCount === undefined) {
          if (/нет\s+отзывов/i.test(txt)) {
            out.reviewsCount = 0;
          } else {
            const mRev =
              txt.match(/(?:^|[^\d])(\d{1,6})\s+отзыв(?:ов|а|\b)/i) ||
              txt.match(/отзыв(?:ы|ов)\s*[:(]?\s*(\d{1,6})/i) ||
              (hasReviewHint ? txt.match(/\(\s*(\d{1,6})\s*\)/) : null);
            if (mRev) {
              const c = parseSignalAdsCount(mRev[1]);
              if (c !== undefined) out.reviewsCount = c;
            }
          }
        }
      }
      if (out.rating !== undefined && out.reviewsCount !== undefined) break;
    }
    if (out.rating === 0 && out.reviewsCount === 0) delete out.rating;
    return out;
  }

  function recordSellerSignal(sellerId, patch) {
    const id = K.cleanId(sellerId);
    const tracker = PT();
    if (!id || !tracker || typeof tracker.observeSellerSignal !== 'function' || !patch || typeof patch !== 'object') {
      return false;
    }
    return tracker.observeSellerSignal(id, patch);
  }

  function refreshCardsForSellers(sellerIds) {
    if (!sellerIds || !sellerIds.size || typeof document === 'undefined' || !document.body) return false;
    let updated = false;
    for (const [adId, slots] of cardsByAd) {
      for (const slot of slots) {
        if (!slot.isConnected) { slots.delete(slot); continue; }
        const sid = slot.getAttribute?.('data-kp-seller-id') || ownerByAd.get(adId)?.id || '';
        if (sid && sellerIds.has(sid)) {
          applyCardState(slot, adId);
          updated = true;
        }
      }
      if (!slots.size) cardsByAd.delete(adId);
    }
    return updated;
  }

  function ingestSellerSignals(signals) {
    if (!Array.isArray(signals) || !signals.length) return [];
    const touchedSellers = new Set();
    for (const sig of signals) {
      if (!sig || typeof sig !== 'object') continue;
      const sellerId = K.cleanId(sig.sellerId ?? sig.id);
      if (!sellerId) continue;
      if (sig.phone) recordSellerPhone(sellerId, sig.phone);
      if (recordSellerSignal(sellerId, {
        companyAd: sig.companyAd,
        registeredAt: sig.registeredAt,
        activeAdsCount: sig.activeAdsCount,
        rating: sig.rating,
        reviewsCount: sig.reviewsCount
      })) {
        touchedSellers.add(sellerId);
      }
    }
    if (touchedSellers.size && typeof document !== 'undefined' && document.body) {
      refreshCardsForSellers(touchedSellers);
      renderPageAction();
    }
    return [...touchedSellers];
  }

  function ingestInterceptorRecords(records) {
    if (!Array.isArray(records) || !records.length) return [];
    const touched = [];
    const touchedSellers = new Set();
    for (const rec of records) {
      if (!rec || typeof rec !== 'object') continue;
      if (upsertAdRecord(rec.adId, rec.sellerId, rec.sellerName, rec.title, rec.companyAd, rec.priceByn, rec.isNegotiable, {
        priceUsd: rec.priceUsd,
        isVip: rec.isVip,
        areaSqm: rec.areaSqm,
        carYear: rec.carYear,
        mileageKm: rec.mileageKm,
        condition: rec.condition,
        photosCount: rec.photosCount,
        categoryId: rec.categoryId,
        regionId: rec.regionId,
        imageUrl: rec.imageUrl,
        description: rec.description,
        paramsText: rec.paramsText
      })) {
        touched.push(String(rec.adId));
      }
      const sid = K.cleanId(rec.sellerId);
      if (sid && rec.phone) recordSellerPhone(sid, rec.phone);
      if (sid && (typeof rec.companyAd === 'boolean' || typeof rec.registeredAt === 'number' || typeof rec.activeAdsCount === 'number' || typeof rec.rating === 'number' || typeof rec.reviewsCount === 'number')) {
        if (recordSellerSignal(sid, {
          companyAd: rec.companyAd,
          registeredAt: rec.registeredAt,
          activeAdsCount: rec.activeAdsCount,
          rating: rec.rating,
          reviewsCount: rec.reviewsCount
        })) {
          touchedSellers.add(sid);
        }
      }
    }
    if ((touched.length || touchedSellers.size) && typeof document !== 'undefined' && document.body) {
      let anyCardUpdated = false;
      const currentItem = idFromLink(safeLocationHref());
      for (const adId of touched) {
        const slots = cardsByAd.get(adId);
        if (slots) {
          for (const slot of slots) {
            if (slot.isConnected) { applyCardState(slot, adId); anyCardUpdated = true; }
            else slots.delete(slot);
          }
          if (!slots.size) cardsByAd.delete(adId);
        }
        if (adId === currentItem) {
          renderPageAction();
          captureName();
        }
      }
      if (touchedSellers.size) {
        if (refreshCardsForSellers(touchedSellers)) anyCardUpdated = true;
        renderPageAction();
      }
      if (anyCardUpdated) {
        recomputeCounts();
        renderBadge();
      }
    }
    return touched;
  }

  function extractAllSellerIds(data, primaryId = '') {
    const ids = new Set();
    if (primaryId) ids.add(primaryId);
    if (!data || typeof data !== 'object') return ids;
    const idKeys = ['account_id', 'accountId', 'seller_account_id', 'sellerAccountId', 'user_id', 'userId', 'seller_id', 'sellerId', 'owner_id', 'ownerId', 'author_id', 'authorId', 'account_uuid', 'accountUuid', 'user_uuid', 'userUuid'];
    const candidates = [data, data.seller, data.owner, data.account, data.user, data.author, data.sellerInfo, data.userInfo].filter(x => x && typeof x === 'object');
    for (const item of candidates) {
      for (const k of idKeys) {
        const id = K.cleanId(item[k]);
        if (id) ids.add(id);
      }
      if (item !== data) {
        const subId = K.cleanId(item.id);
        if (subId) ids.add(subId);
      }
    }
    return ids;
  }

  function ownerFromData(data) {
    if (!data || typeof data !== 'object') return null;
    const ids = ['account_id', 'accountId', 'seller_account_id', 'sellerAccountId', 'user_id', 'userId', 'seller_id', 'sellerId', 'owner_id', 'ownerId', 'author_id', 'authorId', 'account_uuid', 'accountUuid', 'user_uuid', 'userUuid'];
    const candidates = [data, data.seller, data.owner, data.account, data.user, data.author, data.sellerInfo, data.userInfo].filter(x => x && typeof x === 'object');
    let paramName = '';
    if (Array.isArray(data.account_parameters)) {
      const p = data.account_parameters.find(x => x && (x.p === 'name' || x.p === 'contact_person') && typeof x.v === 'string');
      if (p) paramName = p.v;
    }
    for (const item of candidates) {
      let id = ids.map(k => K.cleanId(item[k])).find(Boolean);
      if (!id && item !== data) id = K.cleanId(item.id);
      if (!id) continue;
      const name = [
        item.display_name, item.displayName, item.nickname, item.full_name,
        (item !== data || !('ad_id' in item || 'adId' in item || 'subject' in item || 'price' in item) ? item.name : ''),
        data.seller_name, data.user_name, paramName
      ].map(x => K.cleanSellerName(x, id)).find(Boolean) || '';
      return {id, name, profileUrl: K.sellerProfileUrl(id)};
    }
    return null;
  }

  function indexSSR() {
    if (typeof document === 'undefined') return;
    const script = document.getElementById?.('__NEXT_DATA__');
    if (!script || script.textContent === lastSSR) return;
    lastSSR = script.textContent;
    if (!script.textContent) return;
    let data;
    try { data = JSON.parse(script.textContent); } catch { return; }
    const currentAdId = idFromLink(safeLocationHref());
    const stack = [data.props?.initialState || data.props?.pageProps || data];
    const seen = new WeakSet();
    for (let scanned = 0; stack.length && scanned < 35000; scanned++) {
      const node = stack.pop();
      if (!node || typeof node !== 'object' || seen.has(node)) continue;
      seen.add(node);
      if (Array.isArray(node)) {
        for (const part of node) if (part && typeof part === 'object') stack.push(part);
        continue;
      }
      const adUrl = node.ad_link || node.adLink || node.url || '';
      const id = String(node.ad_id ?? node.adId ?? node.list_id ?? (adUrl ? idFromLink(adUrl) : '') ?? '');
      const owner = ownerFromData(node);
      if (id && /^\d{4,16}$/.test(id)) {
        const title = node.subject || node.title || '';
        const companyFlag = typeof node.company_ad === 'boolean' ? node.company_ad : (typeof node.companyAd === 'boolean' ? node.companyAd : undefined);
        const priceInfo = extractPriceFromNode(node);
        const isVip = extractVipFromJsonNode(node);
        const subMeta = extractSubdomainMetaFromJsonNode(node);
        const ssrImg = extractSsrImageUrl(node);
        const ssrDesc = cleanDescriptionText(node.body || node.description || '');
        const ssrPhotos = Array.isArray(node.images) ? node.images.length : (Array.isArray(node.photos) ? node.photos.length : undefined);
        let ssrCond = '';
        let ssrCat = String(node.category ?? node.category_id ?? node.categoryId ?? node.cat ?? '').trim();
        let ssrRgn = String(node.region ?? node.region_id ?? node.regionId ?? node.rgn ?? '').trim();
        const ssrParams = Array.isArray(node.ad_parameters) ? node.ad_parameters : (Array.isArray(node.adParameters) ? node.adParameters : []);
        const ssrParamsParts = [];
        for (const e of ssrParams) {
          if (!e || typeof e !== 'object') continue;
          const p = String(e.p ?? e.key ?? '').toLowerCase();
          if (!ssrCond && (p === 'cnd' || p === 'condition')) {
            const v = String(e.v ?? e.vl ?? '').toLowerCase();
            if (v === '2' || /^нов/.test(v)) ssrCond = 'new';
            else if (v === '1' || /^б\/?у/.test(v)) ssrCond = 'used';
          } else if (!ssrCat && (p === 'cat' || p === 'category') && e.v) ssrCat = String(e.v).trim();
          else if (!ssrRgn && (p === 'rgn' || p === 'region') && e.v) ssrRgn = String(e.v).trim();
          const pl = typeof e.pl === 'string' ? e.pl.trim() : '';
          let vl = '';
          if (typeof e.vl === 'string') vl = e.vl.trim();
          else if (Array.isArray(e.vl)) vl = e.vl.filter(x => typeof x === 'string' || typeof x === 'number').map(x => String(x).trim()).filter(Boolean).join(' ');
          else if (typeof e.vl === 'number' && Number.isFinite(e.vl)) vl = String(e.vl);
          if (pl && vl) ssrParamsParts.push(`${pl} ${vl}`);
          else if (vl) ssrParamsParts.push(vl);
          else if (pl) ssrParamsParts.push(pl);
        }
        const ssrParamsText = ssrParamsParts.join(' ').replace(/\s+/g, ' ').trim().slice(0, 800);
        const extra = {
          priceUsd: priceInfo.priceUsd,
          isVip,
          areaSqm: subMeta.areaSqm,
          carYear: subMeta.carYear,
          mileageKm: subMeta.mileageKm,
          imageUrl: ssrImg || undefined,
          description: ssrDesc || undefined,
          paramsText: ssrParamsText || undefined,
          photosCount: ssrPhotos,
          condition: ssrCond || undefined,
          categoryId: ssrCat || undefined,
          regionId: ssrRgn || undefined
        };
        if (owner) {
          upsertAdRecord(id, owner.id, owner.name, title, companyFlag, priceInfo.priceByn, priceInfo.isNegotiable, extra);
          const sig = extractSellerSignalFromJsonNode(node, true);
          if (typeof sig.companyAd === 'boolean' || typeof sig.registeredAt === 'number' || typeof sig.activeAdsCount === 'number' || typeof sig.rating === 'number' || typeof sig.reviewsCount === 'number') {
            for (const sid of extractAllSellerIds(node, owner.id)) recordSellerSignal(sid, sig);
          }
        } else if (title || ssrDesc || ssrParamsText || companyFlag !== undefined || priceInfo.priceByn !== undefined || priceInfo.priceUsd !== undefined || priceInfo.isNegotiable || isVip === true || subMeta.areaSqm !== undefined || subMeta.carYear !== undefined || subMeta.mileageKm !== undefined) {
          upsertAdRecord(id, '', '', title, companyFlag, priceInfo.priceByn, priceInfo.isNegotiable, extra);
        }
        if (id === currentAdId && owner) detailOwner = owner;
      } else if (owner?.id) {
        const sig = extractSellerSignalFromJsonNode(node, false);
        if (typeof sig.companyAd === 'boolean' || typeof sig.registeredAt === 'number' || typeof sig.activeAdsCount === 'number' || typeof sig.rating === 'number' || typeof sig.reviewsCount === 'number') {
          for (const sid of extractAllSellerIds(node, owner.id)) recordSellerSignal(sid, sig);
        }
      }
      for (const [key, value] of Object.entries(node)) {
        if (value && typeof value === 'object' && !['images', 'photos', 'image', 'parameters', 'ad_parameters'].includes(key)) {
          stack.push(value);
        }
      }
    }
    const view = data.props?.initialState?.adView?.data || data.props?.pageProps?.adView?.data;
    if (currentAdId && !detailOwner && view) detailOwner = ownerFromData(view);
  }

  // ---------- Semantic Card Slot Finder (Grid/Flex-aware, zero hashed classes) ----------
  function isGridOrFlexDisplay(el) {
    if (!el || el.nodeType !== 1) return false;
    try {
      const inline = String(el.style?.display || '').trim();
      if (/^(?:inline-)?(?:grid|flex)$/i.test(inline)) return true;
      const cs = globalThis.getComputedStyle?.(el);
      const disp = String(cs?.display || '').trim();
      if (/^(?:inline-)?(?:grid|flex)$/i.test(disp)) return true;
    } catch { /* ignore */ }
    return false;
  }

  function nodeAdSummary(root, targetAdId) {
    let hasTarget = false;
    let hasOther = false;
    const list = [];
    if (matchesItemLink(root)) list.push(root);
    const inner = root.querySelectorAll?.(ITEM_LINK_SELECTOR);
    if (inner) for (const a of inner) list.push(a);
    for (const a of list) {
      const id = idFromLink(a.getAttribute?.('href') || a.href || '');
      if (!id) continue;
      if (id === targetAdId) hasTarget = true;
      else { hasOther = true; break; }
    }
    return {hasTarget, hasOther};
  }

  function parentItemChildrenCount(parent, limit = 2) {
    if (!parent || !parent.children) return 0;
    let count = 0;
    for (const child of parent.children) {
      if (!child || child.nodeType !== 1) continue;
      if (child.hasAttribute?.('data-kp-ui')) continue;
      const hasItem = matchesItemLink(child) || !!child.querySelector?.(ITEM_LINK_SELECTOR);
      if (hasItem && ++count >= limit) return count;
    }
    return count;
  }

  const LANDMARK_TAGS = new Set(['ASIDE', 'NAV', 'HEADER', 'FOOTER', 'FORM', 'SELECT']);

  function containsPageLayoutLandmark(root) {
    if (!root || root.nodeType !== 1) return false;
    const stack = [root];
    let guard = 0;
    while (stack.length && guard++ < 250) {
      const el = stack.pop();
      if (!el || el.nodeType !== 1) continue;
      if (el !== root && el.hasAttribute?.('data-kp-ui')) continue;
      if (LANDMARK_TAGS.has(el.tagName)) return true;
      if (el.tagName === 'INPUT' && String(el.getAttribute?.('type') || '').toLowerCase() === 'checkbox') return true;
      const kids = el.children;
      if (kids && kids.length) {
        for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
      }
    }
    return false;
  }

  function hasImgDescendant(root) {
    if (!root || root.nodeType !== 1) return false;
    const stack = [root];
    let guard = 0;
    while (stack.length && guard++ < 150) {
      const el = stack.pop();
      if (!el || el.nodeType !== 1) continue;
      if (el !== root && el.hasAttribute?.('data-kp-ui')) continue;
      if (el.tagName === 'IMG') return true;
      const kids = el.children;
      if (kids && kids.length) {
        for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
      }
    }
    return false;
  }

  function findCardSlot(link, adId) {
    if (!link || link.nodeType !== 1) return null;
    const resolvedAdId = String(adId || idFromLink(link.getAttribute?.('href') || link.href || '')).trim();
    if (!resolvedAdId) return null;

    const cached = link.closest?.('[data-kp-card="1"]');
    if (cached && cached.getAttribute?.('data-kp-ad-id') === resolvedAdId) {
      const p = cached.parentElement;
      if (!p || isGridOrFlexDisplay(p) || parentItemChildrenCount(p, 2) >= 2 || cached.tagName === 'ARTICLE' || cached.tagName === 'LI') {
        return cached;
      }
    }

    const chain = [];
    let node = link;
    for (let depth = 0; node && node.nodeType === 1 && depth < 14; depth++, node = node.parentElement) {
      if (STOP_TAGS.has(node.tagName)) break;
      if (node.hasAttribute?.('data-kp-ui')) return null;
      if (depth > 0 && (node.textContent || '').length > 4000) break;
      if (depth > 0 && containsPageLayoutLandmark(node)) break;
      const {hasTarget, hasOther} = nodeAdSummary(node, resolvedAdId);
      if (hasOther) break;
      if (hasTarget) chain.push(node);
    }
    if (!chain.length) return link;

    // 1. Direct child of a Grid/Flex feed container holding >= 2 item cards.
    //    Checking outermost in `chain` guarantees we pick the outer grid/flex cell
    //    and never mistake two links to the SAME adId inside one card for sibling cards.
    const top = chain[chain.length - 1];
    const topParent = top.parentElement;
    if (topParent && isGridOrFlexDisplay(topParent) && parentItemChildrenCount(topParent, 2) >= 2) {
      return top;
    }

    // 2. Direct child of any multi-card container (block list / unstyled test DOM) that contains other ads.
    if (topParent && parentItemChildrenCount(topParent, 2) >= 2 && nodeAdSummary(topParent, resolvedAdId).hasOther) {
      return top;
    }

    // 3. Semantic card elements (article, li, or section placed directly inside a grid/flex container).
    for (let i = chain.length - 1; i >= 0; i--) {
      const el = chain[i];
      if (el.tagName === 'ARTICLE' || el.tagName === 'LI') return el;
      if (el.tagName === 'SECTION' && el.parentElement && isGridOrFlexDisplay(el.parentElement)) return el;
    }

    // 4. Single-result fallback (e.g. /user/<id> with 1 listing): pick the nearest compact card wrapper
    //    containing an image or link, never a full-page layout container.
    for (let i = 0; i < chain.length; i++) {
      if (chain[i].tagName !== 'SECTION' && hasImgDescendant(chain[i])) return chain[i];
    }
    for (let i = 0; i < chain.length; i++) {
      if (chain[i].tagName !== 'SECTION') return chain[i];
    }
    return chain[0];
  }

  function ownerFromCard(card, adId) {
    if (ownerByAd.has(adId)) return ownerByAd.get(adId);
    const atid = new URLSearchParams(safeSearch()).get('atid');
    if (/^\/l(?:\/|$)/.test(safePathname()) && K.cleanId(atid)) {
      return {id: K.cleanId(atid), name: '', profileUrl: K.sellerProfileUrl(atid, safeLocationHref())};
    }
    const candidates = [card, ...(card.querySelectorAll?.('[data-seller-id],[data-user-id],[data-account-id]') || [])];
    for (const elem of candidates) {
      const id = K.cleanId(elem.dataset?.sellerId || elem.dataset?.userId || elem.dataset?.accountId);
      if (id) return {id, name: '', profileUrl: K.sellerProfileUrl(id)};
    }
    for (const a of card.querySelectorAll?.('a[href]') || []) {
      const id = K.sellerIdFromUrl(a.href || a.getAttribute?.('href') || '');
      if (id) return {id, name: K.cleanSellerName(a.textContent, id), profileUrl: K.sellerProfileUrl(id, a.href)};
    }
    const profId = currentProfileSellerId();
    if (profId) {
      return {
        id: profId,
        name: typeof document !== 'undefined' ? K.findProfileName(document, profId) : '',
        profileUrl: K.sellerProfileUrl(profId, safeLocationHref())
      };
    }
    return null;
  }

  function extractCardTitle(card, adId = '') {
    const metaTitle = adId ? adMetaByAd.get(adId)?.title : '';
    if (metaTitle) return cleanAdTitle(metaTitle);
    if (!card || card.nodeType !== 1) return '';

    for (const h of card.querySelectorAll?.('h1,h2,h3,h4,[role="heading"]') || []) {
      if (h.closest?.('[data-kp-ui]')) continue;
      const t = cleanAdTitle(h.textContent);
      if (t.length >= 2) return t;
    }
    for (const img of card.querySelectorAll?.('img[alt]') || []) {
      const t = cleanAdTitle(img.getAttribute?.('alt') || '');
      if (t.length >= 3 && !/^(?:фото|изображение|image|photo)$/i.test(t)) return t;
    }
    for (const a of card.querySelectorAll?.(ITEM_LINK_SELECTOR) || []) {
      const label = cleanAdTitle(a.getAttribute?.('aria-label') || a.getAttribute?.('title') || '');
      if (label.length >= 2) return label;
      const txt = cleanAdTitle(a.textContent);
      if (txt.length >= 2 && !/^\d[\d\s.,]*(?:р\.?|руб\.?|byn)?$/i.test(txt)) return txt;
    }
    return '';
  }

  function extractCardUrl(card, adId) {
    const cleanIdVal = cleanAdId(adId);
    if (!cleanIdVal) return '';
    if (card && card.nodeType === 1) {
      for (const a of card.querySelectorAll?.(ITEM_LINK_SELECTOR) || []) {
        const href = a.getAttribute?.('href') || a.href || '';
        if (idFromLink(href) === cleanIdVal) {
          try {
            const full = new URL(href, safeLocationHref()).href;
            return typeof K.cleanAdUrl === 'function' ? K.cleanAdUrl(full, cleanIdVal) : full;
          } catch { /* fallback below */ }
        }
      }
    }
    if (idFromLink(safeLocationHref()) === cleanIdVal) {
      return typeof K.cleanAdUrl === 'function' ? K.cleanAdUrl(safeLocationHref(), cleanIdVal) : safeLocationHref();
    }
    return typeof K.cleanAdUrl === 'function' ? K.cleanAdUrl('', cleanIdVal) : `https://www.kufar.by/item/${cleanIdVal}`;
  }

  // ---------- Independent Notes (sellerNotes & adNotes) + Built-in Modal ----------
  function cleanNoteInput(value) {
    if (typeof K.cleanNoteText === 'function') return K.cleanNoteText(value);
    return String(value ?? '').replace(/<[^>]*>/g, ' ').replace(/[<>]/g, '').trim().slice(0, 1000);
  }

  function saveNote(kind, target, rawNote) {
    const note = cleanNoteInput(rawNote);
    if (!note) return deleteNote(kind, target);
    const now = Date.now();
    if (kind === 'seller') {
      const sellerId = K.cleanId(target?.sellerId ?? target?.id);
      if (!sellerId) return;
      const existing = noteIndexes.getSellerNote(sellerId);
      const blocked = sellerIndex.get(sellerId);
      const name = K.cleanSellerName(target?.name || existing?.name || blocked?.name, sellerId) || '';
      const entry = {sellerId, name, note, updatedAt: now};
      const nextSellerNotes = [entry, ...settings.sellerNotes.filter(n => n.sellerId !== sellerId)];
      const nextBlocked = settings.blockedSellers.map(s => (s.id === sellerId ? {...s, note} : s));
      applySettings({...settings, sellerNotes: nextSellerNotes, blockedSellers: nextBlocked});
      applyKnownCards();
      updateSettings(s => {
        s.sellerNotes = [entry, ...(Array.isArray(s.sellerNotes) ? s.sellerNotes : []).filter(n => n.sellerId !== sellerId)];
        for (const b of s.blockedSellers) if (b.id === sellerId) b.note = note;
      });
      return;
    }
    if (kind === 'ad') {
      const adId = cleanAdId(target?.adId ?? target?.id);
      if (!adId) return;
      const existing = noteIndexes.getAdNote(adId);
      const title = cleanAdTitle(target?.title || existing?.title || adMetaByAd.get(adId)?.title || '');
      const sellerId = K.cleanId(target?.sellerId || existing?.sellerId || ownerByAd.get(adId)?.id || '');
      const url = typeof K.cleanAdUrl === 'function' ? K.cleanAdUrl(target?.url || existing?.url || '', adId) : `https://www.kufar.by/item/${adId}`;
      const entry = {adId, title, sellerId, url, note, updatedAt: now};
      const nextAdNotes = [entry, ...settings.adNotes.filter(n => n.adId !== adId)];
      applySettings({...settings, adNotes: nextAdNotes});
      applyKnownCards();
      updateSettings(s => {
        s.adNotes = [entry, ...(Array.isArray(s.adNotes) ? s.adNotes : []).filter(n => n.adId !== adId)];
      });
    }
  }

  function deleteNote(kind, target) {
    if (kind === 'seller') {
      const sellerId = K.cleanId(target?.sellerId ?? target?.id);
      if (!sellerId) return;
      const nextSellerNotes = settings.sellerNotes.filter(n => n.sellerId !== sellerId);
      const nextBlocked = settings.blockedSellers.map(s => (s.id === sellerId ? {...s, note: ''} : s));
      applySettings({...settings, sellerNotes: nextSellerNotes, blockedSellers: nextBlocked});
      applyKnownCards();
      updateSettings(s => {
        s.sellerNotes = (Array.isArray(s.sellerNotes) ? s.sellerNotes : []).filter(n => n.sellerId !== sellerId);
        for (const b of s.blockedSellers) if (b.id === sellerId) b.note = '';
      });
      return;
    }
    if (kind === 'ad') {
      const adId = cleanAdId(target?.adId ?? target?.id);
      if (!adId) return;
      const nextAdNotes = settings.adNotes.filter(n => n.adId !== adId);
      applySettings({...settings, adNotes: nextAdNotes});
      applyKnownCards();
      updateSettings(s => {
        s.adNotes = (Array.isArray(s.adNotes) ? s.adNotes : []).filter(n => n.adId !== adId);
      });
    }
  }

  function closeNoteModal() {
    if (typeof activeModalCleanup === 'function') {
      activeModalCleanup();
      activeModalCleanup = null;
    }
    if (typeof document !== 'undefined') {
      document.getElementById?.('kp-note-modal')?.remove();
    }
  }

  function openNoteModal(opts = {}) {
    if (typeof document === 'undefined' || !document.body) return null;
    closeNoteModal();

    const opener = document.activeElement || null;
    const adId = cleanAdId(opts.adId);
    const sellerId = K.cleanId(opts.sellerId);
    if (!adId && !sellerId) return null;

    const adTitle = cleanAdTitle(opts.title || (opts.card ? extractCardTitle(opts.card, adId) : '') || (adId ? adMetaByAd.get(adId)?.title : ''));
    const adUrl = adId ? (opts.url || extractCardUrl(opts.card, adId)) : '';
    const sellerName = K.cleanSellerName(opts.sellerName || (sellerId ? (sellerIndex.get(sellerId)?.name || noteIndexes.getSellerNote(sellerId)?.name || ownerByAd.get(adId)?.name) : ''), sellerId);

    const hasAdTab = !!adId;
    const hasSellerTab = !!sellerId;
    let activeTab = opts.initialTab === 'seller' && hasSellerTab
      ? 'seller'
      : (opts.initialTab === 'ad' && hasAdTab ? 'ad' : (hasAdTab ? 'ad' : 'seller'));
    if (opts.initialTab === undefined && hasAdTab && hasSellerTab && !noteIndexes.getAdNote(adId) && noteIndexes.getSellerNote(sellerId)) {
      activeTab = 'seller';
    }

    const modal = document.createElement('div');
    modal.id = 'kp-note-modal';
    modal.className = 'kp-note-modal';
    modal.setAttribute('data-kp-ui', '1');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-labelledby', 'kp-note-modal-title');

    const dialog = document.createElement('div');
    dialog.className = 'kp-note-dialog';

    const header = document.createElement('div');
    header.className = 'kp-note-header';
    const heading = document.createElement('strong');
    heading.id = 'kp-note-modal-title';
    heading.className = 'kp-note-title';
    heading.textContent = 'Личная заметка';
    const closeX = document.createElement('button');
    closeX.type = 'button';
    closeX.className = 'kp-note-close';
    closeX.textContent = '×';
    closeX.title = 'Закрыть';
    closeX.setAttribute('aria-label', 'Закрыть окно заметки');
    closeX.addEventListener('click', () => closeNoteModal());
    header.append(heading, closeX);

    const tabs = document.createElement('div');
    tabs.className = 'kp-note-tabs';

    const NOTE_QUICK_TAGS = ['Не отвечает', 'Перекуп', 'Скрытый дефект', 'Торгуется', 'Хороший продавец'];
    const quickTags = document.createElement('div');
    quickTags.className = 'kp-note-quick-tags';

    const textarea = document.createElement('textarea');
    textarea.className = 'kp-note-textarea';
    textarea.setAttribute('maxlength', '1000');
    textarea.setAttribute('rows', '4');
    textarea.setAttribute('placeholder', 'Напишите личную заметку (видна только вам)...');

    for (let i = 0; i < NOTE_QUICK_TAGS.length; i++) {
      const tag = NOTE_QUICK_TAGS[i];
      const tagBtn = document.createElement('button');
      tagBtn.type = 'button';
      tagBtn.className = 'kp-note-quick-tag';
      tagBtn.textContent = tag;
      tagBtn.addEventListener('click', () => {
        const cur = String(textarea.value || '').trim();
        if (!cur.toLocaleLowerCase('ru-RU').includes(tag.toLocaleLowerCase('ru-RU'))) {
          textarea.value = cur ? `${cur} · ${tag}` : tag;
        }
        try { textarea.focus?.(); } catch { /* ignore */ }
      });
      quickTags.appendChild(tagBtn);
    }

    const actions = document.createElement('div');
    actions.className = 'kp-note-actions';

    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'kp-note-save';
    saveBtn.textContent = 'Сохранить';

    const deleteBtn = document.createElement('button');
    deleteBtn.type = 'button';
    deleteBtn.className = 'kp-note-delete';
    deleteBtn.textContent = 'Удалить';

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'kp-note-cancel';
    cancelBtn.textContent = 'Отмена';
    cancelBtn.addEventListener('click', () => closeNoteModal());

    actions.append(saveBtn, deleteBtn, cancelBtn);

    let adTabBtn = null;
    let sellerTabBtn = null;

    function syncTabUi() {
      if (adTabBtn) adTabBtn.classList.toggle('is-active', activeTab === 'ad');
      if (sellerTabBtn) sellerTabBtn.classList.toggle('is-active', activeTab === 'seller');
      const existing = activeTab === 'ad' ? noteIndexes.getAdNote(adId) : noteIndexes.getSellerNote(sellerId);
      textarea.value = existing?.note || '';
      deleteBtn.hidden = !existing;
      if (activeTab === 'ad') {
        heading.textContent = adTitle ? `Заметка к объявлению: ${adTitle.slice(0, 60)}` : 'Заметка к объявлению';
      } else {
        heading.textContent = sellerName ? `Заметка к продавцу: ${sellerName}` : 'Заметка к продавцу';
      }
    }

    if (hasAdTab) {
      adTabBtn = document.createElement('button');
      adTabBtn.type = 'button';
      adTabBtn.className = 'kp-note-tab';
      adTabBtn.textContent = 'К объявлению';
      adTabBtn.addEventListener('click', () => { activeTab = 'ad'; syncTabUi(); });
      tabs.appendChild(adTabBtn);
    }
    if (hasSellerTab) {
      sellerTabBtn = document.createElement('button');
      sellerTabBtn.type = 'button';
      sellerTabBtn.className = 'kp-note-tab';
      sellerTabBtn.textContent = 'К продавцу';
      sellerTabBtn.addEventListener('click', () => { activeTab = 'seller'; syncTabUi(); });
      tabs.appendChild(sellerTabBtn);
    }

    saveBtn.addEventListener('click', () => {
      if (activeTab === 'ad') {
        saveNote('ad', {adId, title: adTitle, sellerId, url: adUrl}, textarea.value);
      } else {
        saveNote('seller', {sellerId, name: sellerName}, textarea.value);
      }
      closeNoteModal();
    });

    deleteBtn.addEventListener('click', () => {
      if (activeTab === 'ad') deleteNote('ad', {adId});
      else deleteNote('seller', {sellerId});
      closeNoteModal();
    });

    modal.addEventListener('click', event => {
      if (event.target === modal) closeNoteModal();
    });

    const getFocusable = () => [closeX, adTabBtn, sellerTabBtn, textarea, saveBtn, deleteBtn, cancelBtn]
      .filter(el => el && !el.hidden && !el.disabled);

    const onKeyDown = event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeNoteModal();
        return;
      }
      if (event.key === 'Tab') {
        const focusable = getFocusable();
        if (!focusable.length) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        const active = document.activeElement;
        if (event.shiftKey) {
          if (active === first || !focusable.includes(active)) {
            event.preventDefault();
            try { last.focus?.(); } catch { /* ignore */ }
          }
        } else if (active === last || !focusable.includes(active)) {
          event.preventDefault();
          try { first.focus?.(); } catch { /* ignore */ }
        }
      }
    };
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('keydown', onKeyDown);
    }
    activeModalCleanup = () => {
      try { window?.removeEventListener?.('keydown', onKeyDown); } catch { /* ignore */ }
      try {
        if (opener && opener.isConnected !== false && typeof opener.focus === 'function') {
          opener.focus();
        }
      } catch { /* ignore */ }
    };

    dialog.append(header, tabs, quickTags, textarea, actions);
    modal.appendChild(dialog);
    document.body.appendChild(modal);
    syncTabUi();
    try { textarea.focus?.(); } catch { /* ignore */ }
    return modal;
  }

  function renderNoteBadge(card, adId, owner) {
    let badge = card.querySelector?.(':scope > .kp-card-note-badge');
    if (!settings.enabled) {
      badge?.remove();
      return;
    }
    const sellerId = K.cleanId(owner?.id);
    const adNote = noteIndexes.getAdNote(adId);
    const sellerNote = sellerId ? noteIndexes.getSellerNote(sellerId) : null;
    const activeNote = adNote || sellerNote;
    if (!activeNote || !activeNote.note) {
      badge?.remove();
      return;
    }
    if (!badge) {
      badge = document.createElement('button');
      badge.type = 'button';
      badge.className = 'kp-card-note-badge';
      badge.setAttribute('data-kp-ui', '1');
      badge.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        const curOwner = ownerFromCard(card, adId) || owner;
        openNoteModal({
          adId,
          sellerId: curOwner?.id || '',
          sellerName: curOwner?.name || '',
          card,
          initialTab: noteIndexes.getAdNote(adId) ? 'ad' : 'seller'
        });
      }, true);
      card.appendChild(badge);
    }
    let textSpan = badge.querySelector?.('.kp-note-badge-text');
    if (!textSpan) {
      textSpan = document.createElement('span');
      textSpan.className = 'kp-note-badge-text';
      badge.replaceChildren(textSpan);
    }
    const preview = activeNote.note.replace(/\s+/g, ' ').trim();
    const prefix = adNote && sellerNote ? '📝 ' : (adNote ? '📝 ' : '👤 ');
    textSpan.textContent = `${prefix}${preview.length > 72 ? preview.slice(0, 72) + '…' : preview}`;
    badge.title = adNote && sellerNote
      ? `К объявлению: ${adNote.note}\nК продавцу: ${sellerNote.note}`
      : preview;
  }

  // ---------- Settings persistence & Undo Toast ----------
  function updateSettings(fn) {
    const run = async () => {
      const s = await K.loadSettings();
      fn(s);
      applySettings(await K.saveSettings(s));
      scheduleFullRender();
    };
    writeQueue = writeQueue.catch(() => {}).then(() => (
      typeof K.withSettingsLock === 'function' ? K.withSettingsLock(run) : run()
    )).catch(err => console.warn('[Kufar+] Не удалось сохранить настройки:', err));
    return writeQueue;
  }

  function dismissUndoToast() {
    clearTimeout(toastTimer);
    toastTimer = null;
    if (typeof document === 'undefined') return;
    document.getElementById?.('kp-undo-toast')?.remove();
  }

  function showUndoToast(message, onUndo = null, timeoutMs = UNDO_TIMEOUT_MS, extraAction = null) {
    if (typeof document === 'undefined' || !document.body) return;
    clearTimeout(toastTimer);
    toastTimer = null;

    let toast = document.getElementById('kp-undo-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'kp-undo-toast';
      toast.className = 'kp-toast';
      toast.setAttribute('data-kp-ui', '1');
      toast.setAttribute('role', 'status');
      toast.setAttribute('aria-live', 'polite');
      document.body.appendChild(toast);
    }
    toast.replaceChildren();

    const textEl = document.createElement('span');
    textEl.className = 'kp-toast-text';
    textEl.textContent = message;

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'kp-toast-close';
    closeBtn.textContent = '×';
    closeBtn.title = 'Закрыть';
    closeBtn.setAttribute('aria-label', 'Закрыть уведомление');
    closeBtn.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      dismissUndoToast();
    });

    const parts = [textEl];
    if (typeof onUndo === 'function') {
      const undoBtn = document.createElement('button');
      undoBtn.type = 'button';
      undoBtn.className = 'kp-toast-undo';
      undoBtn.textContent = 'Отменить';
      undoBtn.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        dismissUndoToast();
        onUndo();
      });
      parts.push(undoBtn);
    }
    if (extraAction && typeof extraAction.onClick === 'function' && extraAction.label) {
      const actBtn = document.createElement('button');
      actBtn.type = 'button';
      actBtn.className = 'kp-toast-action';
      actBtn.textContent = String(extraAction.label);
      actBtn.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        dismissUndoToast();
        extraAction.onClick();
      });
      parts.push(actBtn);
    }
    parts.push(closeBtn);
    toast.append(...parts);
    toastTimer = setTimeout(dismissUndoToast, timeoutMs);
  }

  async function resolveBlockedSellerName(owner) {
    const id = K.cleanId(owner?.id);
    if (!id || pendingNames.has(id)) return;
    const existing = sellerIndex.get(id);
    if (!existing || existing.nameSource === 'manual') return;
    const fromCard = K.cleanSellerName(owner?.name, id);
    if (!fromCard && K.cleanSellerName(existing.name, id)) return;
    pendingNames.add(id);
    try {
      const name = await K.fetchSellerName(id, owner.profileUrl) || fromCard;
      if (!name) return;
      await updateSettings(s => {
        const record = s.blockedSellers.find(x => x.id === id);
        if (!record || record.nameSource === 'manual') return;
        if (record.name === name) return;
        record.name = name;
        record.nameSource = 'auto';
      });
    } finally { pendingNames.delete(id); }
  }

  function applyKnownCards() {
    for (const [adId, slots] of cardsByAd) {
      for (const slot of slots) {
        if (slot.isConnected) applyCardState(slot, adId);
        else slots.delete(slot);
      }
      if (!slots.size) cardsByAd.delete(adId);
    }
    recomputeCounts();
    renderPageAction();
    renderBadge();
  }

  function hideAd(adId, card = null, owner = null) {
    const cleanIdVal = cleanAdId(adId);
    if (!cleanIdVal) return;
    const domCard = card && card.nodeType === 1 ? card : null;
    const ownerObj = typeof owner === 'string' ? {id: owner} : owner;
    const resolvedOwner = ownerObj || (domCard ? ownerFromCard(domCard, cleanIdVal) : ownerByAd.get(cleanIdVal));
    const title = typeof card === 'string' ? cleanAdTitle(card) : extractCardTitle(domCard, cleanIdVal);
    const sellerId = K.cleanId(resolvedOwner?.id);
    const url = extractCardUrl(domCard, cleanIdVal);
    const entry = {adId: cleanIdVal, title, sellerId, url, hiddenAt: Date.now()};

    peekedAds.delete(cleanIdVal);
    applySettings({
      ...settings,
      hiddenAds: [entry, ...settings.hiddenAds.filter(a => a.adId !== cleanIdVal)]
    });
    const slots = cardsByAd.get(cleanIdVal);
    if (slots) for (const s of slots) if (s.isConnected) applyCardState(s, cleanIdVal);
    recomputeCounts();
    renderBadge();

    updateSettings(s => {
      s.hiddenAds = [entry, ...(Array.isArray(s.hiddenAds) ? s.hiddenAds : []).filter(a => a.adId !== cleanIdVal)];
    });

    const shortTitle = title.length > 48 ? `${title.slice(0, 48).trim()}…` : title;
    if (sellerId) {
      let set = sessionHiddenBySeller.get(sellerId);
      if (!set) { set = new Set(); sessionHiddenBySeller.set(sellerId, set); }
      set.add(cleanIdVal);
    }
    const offerBlock = !!sellerId && getSessionHiddenCountForSeller(sellerId) >= 3 && !isBlocked(sellerId) && !trustedIndex.has(sellerId);
    showUndoToast(
      shortTitle ? `Объявление скрыто: «${shortTitle}»` : 'Объявление скрыто',
      () => {
        unhideAd(cleanIdVal);
        sessionHiddenBySeller.get(sellerId)?.delete(cleanIdVal);
      },
      offerBlock ? 9000 : UNDO_TIMEOUT_MS,
      offerBlock
        ? {label: 'Скрыть все объявления продавца', onClick: () => blockSeller(resolvedOwner && resolvedOwner.id ? resolvedOwner : {id: sellerId, name: ''})}
        : null
    );
  }

  function getSessionHiddenCountForSeller(sellerId) {
    return sessionHiddenBySeller.get(K.cleanId(sellerId))?.size || 0;
  }

  function unhideAd(adId) {
    const cleanIdVal = cleanAdId(adId);
    if (!cleanIdVal) return;
    peekedAds.delete(cleanIdVal);
    applySettings({
      ...settings,
      hiddenAds: settings.hiddenAds.filter(a => a.adId !== cleanIdVal)
    });
    const slots = cardsByAd.get(cleanIdVal);
    if (slots) for (const s of slots) if (s.isConnected) applyCardState(s, cleanIdVal);
    recomputeCounts();
    renderBadge();

    updateSettings(s => {
      s.hiddenAds = (Array.isArray(s.hiddenAds) ? s.hiddenAds : []).filter(a => a.adId !== cleanIdVal);
    });
  }

  function unblockSeller(sellerId) {
    const id = K.cleanId(sellerId);
    if (!id) return;
    applySettings({
      ...settings,
      blockedSellers: settings.blockedSellers.filter(x => x.id !== id)
    });
    applyKnownCards();
    updateSettings(s => {
      s.blockedSellers = s.blockedSellers.filter(x => x.id !== id);
    }).then(() => refreshIndex());
  }

  function blockSeller(owner) {
    const id = K.cleanId(owner?.id);
    if (!id) return;
    const alreadyExisted = sellerIndex.has(id);
    const cleanName = K.cleanSellerName(owner?.name, id);
    const newRecord = {
      id,
      name: cleanName,
      nameSource: 'auto',
      profileUrl: K.sellerProfileUrl(id, owner?.profileUrl),
      note: ''
    };

    const wasTrusted = trustedIndex.has(id);
    if (!alreadyExisted) {
      applySettings({
        ...settings,
        blockedSellers: [...settings.blockedSellers, newRecord],
        trustedSellers: settings.trustedSellers.filter(x => x.id !== id)
      });
      applyKnownCards();
    }

    updateSettings(s => {
      s.trustedSellers = (Array.isArray(s.trustedSellers) ? s.trustedSellers : []).filter(x => x.id !== id);
      if (!s.blockedSellers.some(x => x.id === id)) {
        s.blockedSellers.push(newRecord);
      }
    }).then(() => {
      refreshIndex();
      resolveBlockedSellerName(owner);
    });

    if (!alreadyExisted) {
      showUndoToast(
        cleanName ? `Продавец «${cleanName}» скрыт` : 'Продавец добавлен в чёрный список',
        () => unblockSeller(id)
      );
    }
  }

  function toggleTrustedSeller(owner) {
    const id = K.cleanId(owner?.id);
    if (!id) return false;
    const currently = trustedIndex.has(id);
    if (currently) {
      applySettings({...settings, trustedSellers: settings.trustedSellers.filter(x => x.id !== id)});
      applyKnownCards();
      updateSettings(s => {
        s.trustedSellers = (Array.isArray(s.trustedSellers) ? s.trustedSellers : []).filter(x => x.id !== id);
      });
      return false;
    }
    const name = K.cleanSellerName(owner?.name || sellerIndex.get(id)?.name, id) || '';
    const phone = cleanPhoneValue(owner?.phone || phoneBySeller.get(id)) || '';
    const rec = {id, name, profileUrl: K.sellerProfileUrl(id, owner?.profileUrl), phone, addedAt: Date.now()};
    applySettings({
      ...settings,
      blockedSellers: settings.blockedSellers.filter(x => x.id !== id),
      trustedSellers: [rec, ...settings.trustedSellers.filter(x => x.id !== id)]
    });
    applyKnownCards();
    updateSettings(s => {
      s.blockedSellers = (Array.isArray(s.blockedSellers) ? s.blockedSellers : []).filter(x => x.id !== id);
      s.trustedSellers = [rec, ...(Array.isArray(s.trustedSellers) ? s.trustedSellers : []).filter(x => x.id !== id)];
    }).then(() => refreshIndex());
    return true;
  }

  function cleanMinusWordInput(value) {
    return String(value ?? '').replace(/<[^>]*>/g, ' ').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim()
      .toLocaleLowerCase('ru-RU').slice(0, 60).trim();
  }

  function handleAddMinusWord(rawWord, rawProfile) {
    const word = cleanMinusWordInput(rawWord);
    if (!word) return {ok: false, error: 'Выделите слово или фразу'};
    const profile = settings.unifiedFilters === true
      ? 'general'
      : (['general', 'auto', 're'].includes(rawProfile) ? rawProfile : K.profileForHost(safeLocationHostname()));
    const current = K.getActiveFilters(settings, profile);
    if (current.minusWords.includes(word)) {
      showUndoToast(`Слово «${word}» уже в минус-словах`, null, 3000);
      return {ok: true, added: false};
    }
    const apply = (s, remove) => {
      const emptyProf = () => ({minusWords: [], plusWords: [], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false, hideAds: false, hideVip: false});
      const fp = {
        general: {...emptyProf(), ...(s.filterProfiles?.general || s.filters || {})},
        auto: {...emptyProf(), ...(s.filterProfiles?.auto || {})},
        re: {...emptyProf(), ...(s.filterProfiles?.re || {})}
      };
      const list = Array.isArray(fp[profile].minusWords) ? fp[profile].minusWords.filter(w => w !== word) : [];
      if (!remove) list.push(word);
      fp[profile].minusWords = list.slice(0, 100);
      s.filterProfiles = fp;
      s.filters = {
        ...fp.general,
        minusWords: [...fp.general.minusWords],
        plusWords: Array.isArray(fp.general.plusWords) ? [...fp.general.plusWords] : []
      };
    };
    const nextLocal = {...settings};
    apply(nextLocal, false);
    applySettings(nextLocal);
    applyKnownCards();
    updateSettings(s => apply(s, false));
    showUndoToast(`Минус-слово добавлено: «${word}»`, () => {
      const back = {...settings};
      apply(back, true);
      applySettings(back);
      applyKnownCards();
      updateSettings(s => apply(s, true));
    });
    return {ok: true, added: true, word, profile};
  }

  // ---------- Bookmark Snapshots (capture from card / detail page + removed-ad detection) ----------
  const REMOVED_AD_RE = /(?:объявление\s+(?:не\s+найдено|удалено|снято\s+с\s+публикации|больше\s+не\s+доступно|неактивно)|снято\s+с\s+публикации|снято\s+с\s+продажи|товар\s+продан|такого\s+объявления\s+нет|страница\s+не\s+найдена)/i;

  function sendRuntimeMessage(payload) {
    return new Promise(resolve => {
      const sendFn = globalThis.chrome?.runtime?.sendMessage;
      if (typeof sendFn !== 'function') { resolve(null); return; }
      let settled = false;
      const finish = val => { if (!settled) { settled = true; resolve(val || null); } };
      try {
        const ret = sendFn.call(globalThis.chrome.runtime, payload, reply => {
          try { if (globalThis.chrome?.runtime?.lastError) { finish(null); return; } } catch { /* ignore */ }
          finish(reply);
        });
        if (ret && typeof ret.then === 'function') ret.then(finish, () => finish(null));
      } catch { finish(null); }
    });
  }

  async function loadSnapshotIds() {
    const reply = await sendRuntimeMessage({type: 'KP_SNAPSHOT_IDS'});
    if (reply?.ok && Array.isArray(reply.ids)) {
      savedSnapshotIds.clear();
      for (const id of reply.ids) {
        const clean = cleanAdId(id);
        if (clean) savedSnapshotIds.add(clean);
      }
      applyKnownCards();
    }
  }

  function isSafeKufarImageUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return '';
    const trimmed = rawUrl.trim();
    if (!trimmed || /^data:/i.test(trimmed) || /\.svg(?:$|[?#])/i.test(trimmed)) return '';
    try {
      const u = new URL(trimmed, safeLocationHref());
      if (u.protocol !== 'https:' || !isKufarHostname(u.hostname)) return '';
      if (/\/icons?\//i.test(u.pathname) || /logo|avatar|sprite/i.test(u.pathname)) return '';
      return u.href;
    } catch { return ''; }
  }

  function extractImageFromElement(img) {
    if (!img || img.nodeType !== 1) return '';
    const candidates = [
      img.currentSrc,
      img.getAttribute?.('src'),
      img.src,
      img.getAttribute?.('data-src')
    ];
    const srcset = img.getAttribute?.('srcset') || '';
    if (srcset) {
      const firstSrc = srcset.split(',')[0]?.trim().split(/\s+/)[0];
      if (firstSrc) candidates.push(firstSrc);
    }
    for (const c of candidates) {
      const valid = isSafeKufarImageUrl(c);
      if (valid) return valid;
    }
    return '';
  }

  const cardImageCache = new WeakMap();

  function extractCardImageUrl(card) {
    if (!card || card.nodeType !== 1) return '';
    if (cardImageCache.has(card)) return cardImageCache.get(card);
    let found = '';
    for (const img of card.querySelectorAll?.('img') || []) {
      if (img.closest?.('[data-kp-ui]')) continue;
      const u = extractImageFromElement(img);
      if (u) { found = u; break; }
    }
    if (found) cardImageCache.set(card, found);
    return found;
  }

  function extractCardPriceText(card, priceByn) {
    if (card && card.nodeType === 1) {
      const txt = collectCardCleanText(card);
      if (NEGOTIABLE_RE.test(txt)) return 'Договорная';
      const m = txt.match(/(?:^|[^\d.,])(\d{1,3}(?:[\s\u00a0]\d{3})+|\d+)(?:[.,]\d{1,2})?\s*(?:р\.?|руб\.?|byn|br|б\.?)(?![\/a-zа-яё\d])/i);
      if (m) return m[0].replace(/^[^\d]+/, '').replace(/\s+/g, ' ').trim().slice(0, 60);
    }
    if (typeof priceByn === 'number' && Number.isFinite(priceByn) && priceByn > 0) {
      return `${formatBynValue(priceByn)} BYN`;
    }
    return '';
  }

  function buildSnapshotPriceHistory(adId, currentPriceByn) {
    const out = [];
    const now = Date.now();
    const tracker = PT();
    if (tracker && typeof tracker.getPriceDelta === 'function') {
      const delta = tracker.getPriceDelta(adId, now);
      if (delta) {
        const firstAt = Math.max(1, now - (Number(delta.days) || 0) * 86400000);
        if (delta.firstPrice > 1) out.push({price: delta.firstPrice, at: firstAt});
        if (delta.lastPrice > 1) out.push({price: delta.lastPrice, at: now});
      }
    }
    if (typeof currentPriceByn === 'number' && Number.isFinite(currentPriceByn) && currentPriceByn > 1) {
      out.push({price: currentPriceByn, at: now});
    }
    return out;
  }

  function cleanDescriptionText(value) {
    return String(value ?? '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/p>/gi, '\n\n')
      .replace(/<[^>]*>/g, ' ')
      .replace(/[<>]/g, '')
      .replace(/\r\n?/g, '\n')
      .replace(/[^\S\n]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
      .slice(0, 4000);
  }

  function detectRemovedAdPage(doc = (typeof document !== 'undefined' ? document : null)) {
    if (!doc) return false;
    const nextScript = doc.getElementById?.('__NEXT_DATA__');
    if (nextScript?.textContent) {
      try {
        const data = JSON.parse(nextScript.textContent);
        if (data?.page === '/404' || data?.page === '/_error') return true;
        const sc = data?.props?.pageProps?.statusCode ?? data?.props?.initialState?.statusCode;
        if (sc === 404 || sc === 410) return true;
        const adErr = data?.props?.initialState?.adView?.error || data?.props?.pageProps?.adView?.error;
        if (adErr && (adErr.status === 404 || adErr.code === 404 || adErr === true)) return true;
      } catch { /* ignore */ }
    }
    const pageTitle = String(doc.title || '');
    if (REMOVED_AD_RE.test(pageTitle)) return true;

    for (const h of doc.querySelectorAll?.('h1,h2,[data-testid*="error"],[data-testid*="not-found"]') || []) {
      if (h.closest?.('[data-kp-ui]')) continue;
      if (REMOVED_AD_RE.test(String(h.textContent || ''))) return true;
    }
    if (doc.body) {
      const bodyText = collectCardCleanText(doc.body).slice(0, 4000);
      if (REMOVED_AD_RE.test(bodyText) && !(doc.querySelector?.('h1') && !REMOVED_AD_RE.test(doc.querySelector('h1').textContent || ''))) {
        return true;
      }
    }
    return false;
  }

  function findAdNodeInNextData(doc, targetAdId) {
    const script = doc?.getElementById?.('__NEXT_DATA__');
    if (!script?.textContent) return null;
    let data;
    try { data = JSON.parse(script.textContent); } catch { return null; }
    const directView = data?.props?.initialState?.adView?.data || data?.props?.pageProps?.adView?.data || data?.props?.pageProps?.ad;
    if (directView && typeof directView === 'object') {
      const vId = String(directView.ad_id ?? directView.adId ?? directView.list_id ?? directView.id ?? '');
      if (!targetAdId || !vId || vId === targetAdId) return directView;
    }
    const stack = [data?.props?.initialState || data?.props?.pageProps || data];
    const seen = new WeakSet();
    let scanned = 0;
    while (stack.length && scanned++ < 25000) {
      const node = stack.pop();
      if (!node || typeof node !== 'object' || seen.has(node)) continue;
      seen.add(node);
      if (Array.isArray(node)) {
        for (const item of node) if (item && typeof item === 'object') stack.push(item);
        continue;
      }
      const id = String(node.ad_id ?? node.adId ?? node.list_id ?? '');
      if (id === targetAdId && ('body' in node || 'description' in node || 'subject' in node || 'images' in node)) {
        return node;
      }
      for (const [k, v] of Object.entries(node)) {
        if (v && typeof v === 'object' && !['parameters', 'ad_parameters', 'facets', 'translations'].includes(k)) {
          stack.push(v);
        }
      }
    }
    return null;
  }

  function extractSsrImageUrl(adNode) {
    if (!adNode || typeof adNode !== 'object') return '';
    const imgs = Array.isArray(adNode.images) ? adNode.images : [];
    for (const img of imgs) {
      if (typeof img === 'string') {
        const u = isSafeKufarImageUrl(img);
        if (u) return u;
      } else if (img && typeof img === 'object') {
        for (const key of ['url', 'src', 'big', 'medium', 'small']) {
          const u = isSafeKufarImageUrl(img[key]);
          if (u) return u;
        }
        if (typeof img.path === 'string' && img.path) {
          const host = img.yams_storage ? 'https://yams.kufar.by/api/v1/kufar-ads/images/' : 'https://rms.kufar.by/v1/gallery/';
          const built = isSafeKufarImageUrl(host + img.path.replace(/^\/+/, ''));
          if (built) return built;
        }
      }
    }
    return '';
  }

  const INACTIVE_SNAPSHOT_MSG = 'Объявление уже неактивно — сохранить его в слепок нельзя';

  function extractDetailDescription(doc = (typeof document !== 'undefined' ? document : null), adId = '', adNode = null) {
    const id = cleanAdId(adId);
    const meta = id ? adMetaByAd.get(id) : null;
    const directCandidates = [
      adNode?.body,
      adNode?.description,
      adNode?.ad_view?.body,
      meta?.description
    ];
    for (let i = 0; i < directCandidates.length; i++) {
      const cleaned = cleanDescriptionText(directCandidates[i]);
      if (cleaned) return cleaned;
    }

    if (doc) {
      const nextScript = doc.getElementById?.('__NEXT_DATA__');
      if (nextScript?.textContent) {
        try {
          const data = JSON.parse(nextScript.textContent);
          const roots = [
            data?.props?.initialState?.adView?.data,
            data?.props?.pageProps?.adView?.data,
            data?.props?.pageProps?.ad_view,
            data?.props?.pageProps?.ad
          ];
          for (let i = 0; i < roots.length; i++) {
            const r = roots[i];
            if (!r || typeof r !== 'object') continue;
            const rId = cleanAdId(r.ad_id ?? r.adId ?? r.list_id ?? r.id ?? r.ad_view?.ad_id);
            if (id && rId && rId !== id) continue;
            const cleaned = cleanDescriptionText(r.body || r.description || r.ad_view?.body || '');
            if (cleaned) return cleaned;
          }
        } catch { /* ignore */ }
      }

      for (const sel of ['[itemprop="description"]', '[data-name="ad_description"]', '[data-testid*="description"]']) {
        const el = doc.querySelector?.(sel);
        if (el && !el.closest?.('[data-kp-ui]')) {
          const cleaned = cleanDescriptionText(el.textContent);
          if (cleaned) return cleaned;
        }
      }

      for (const heading of doc.querySelectorAll?.('h2,h3,h4') || []) {
        if (heading.closest?.('[data-kp-ui]')) continue;
        const hText = String(heading.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
        if (hText !== 'описание') continue;
        let sibling = heading.nextElementSibling;
        if (!sibling && heading.parentElement) sibling = heading.parentElement.nextElementSibling;
        while (sibling) {
          if (!sibling.closest?.('[data-kp-ui]') && !sibling.hasAttribute?.('data-kp-ui')) {
            const cleaned = cleanDescriptionText(sibling.textContent);
            if (cleaned) return cleaned;
          }
          sibling = sibling.nextElementSibling;
        }
      }

      const ogDesc = doc.querySelector?.('meta[property="og:description"]')?.getAttribute?.('content') || '';
      const cleanedOg = cleanDescriptionText(ogDesc);
      if (cleanedOg) return cleanedOg;
    }
    return '';
  }

  function extractDetailSnapshotData(doc = (typeof document !== 'undefined' ? document : null), explicitUrl = safeLocationHref()) {
    const adId = idFromLink(explicitUrl);
    if (!adId) return null;

    const adNode = findAdNodeInNextData(doc, adId);
    const meta = adMetaByAd.get(adId);
    const owner = detailOwnerFromDOM() || (adNode ? ownerFromData(adNode) : null) || ownerByAd.get(adId);

    // Title
    let title = cleanAdTitle(adNode?.subject || adNode?.title || meta?.title || '');
    if (!title && doc) {
      const h1 = doc.querySelector?.('h1');
      if (h1 && !h1.closest?.('[data-kp-ui]')) title = cleanAdTitle(h1.textContent);
      if (!title) {
        const ogTitle = doc.querySelector?.('meta[property="og:title"]')?.getAttribute?.('content') || '';
        title = cleanAdTitle(ogTitle.replace(/\s*[|—–-]\s*(?:куфар|kufar).*$/i, ''));
      }
      if (!title && doc.title) {
        title = cleanAdTitle(String(doc.title).replace(/\s*[|—–-]\s*(?:куфар|kufar).*$/i, ''));
      }
    }

    // Description
    const description = extractDetailDescription(doc, adId, adNode);

    // Price
    const nodePrice = adNode ? extractPriceFromNode(adNode) : {};
    let priceByn = typeof nodePrice.priceByn === 'number' && nodePrice.priceByn > 0
      ? nodePrice.priceByn
      : (typeof meta?.priceByn === 'number' && meta.priceByn > 0 ? meta.priceByn : null);
    if (priceByn === null && doc?.body) {
      const domParsed = parseDomBynPrice(doc.body);
      if (typeof domParsed === 'number' && domParsed > 0) priceByn = domParsed;
    }
    let priceUsd = typeof nodePrice.priceUsd === 'number' && nodePrice.priceUsd > 0
      ? nodePrice.priceUsd
      : (typeof meta?.priceUsd === 'number' && meta.priceUsd > 0 ? meta.priceUsd : null);
    if (priceUsd === null && doc?.body) {
      const bodyTxt = collectCardCleanText(doc.body).slice(0, 6000);
      const mUsd = bodyTxt.match(DOM_USD_PRICE_RE);
      const rawUsd = mUsd ? (mUsd[1] || mUsd[2] || '') : '';
      if (rawUsd) {
        const valUsd = Number(rawUsd.replace(/[\s\u00a0]/g, ''));
        if (Number.isFinite(valUsd) && valUsd > 0) priceUsd = valUsd;
      }
    }
    let priceText = '';
    if (nodePrice.isNegotiable || meta?.isNegotiable) priceText = 'Договорная';
    else if (typeof priceByn === 'number' && priceByn > 0) priceText = `${formatBynValue(priceByn)} BYN`;
    else if (typeof priceUsd === 'number' && priceUsd > 0) priceText = `${formatBynValue(priceUsd)} $`;
    else if (doc?.body) priceText = extractCardPriceText(doc.body, null);

    // Image URL
    let imageUrl = '';
    if (doc) {
      const ogImg = doc.querySelector?.('meta[property="og:image"]')?.getAttribute?.('content') || '';
      imageUrl = isSafeKufarImageUrl(ogImg);
    }
    if (!imageUrl && adNode) imageUrl = extractSsrImageUrl(adNode);
    if (!imageUrl && doc) {
      const scope = doc.querySelector?.('main,article') || doc.body;
      if (scope) imageUrl = extractCardImageUrl(scope);
    }

    const sellerId = K.cleanId(owner?.id);
    const sellerName = K.cleanSellerName(owner?.name || meta?.sellerName, sellerId) || '';
    const existingAdNote = noteIndexes.getAdNote(adId)?.note || '';
    const url = typeof K.cleanAdUrl === 'function' ? K.cleanAdUrl(explicitUrl, adId) : `https://www.kufar.by/item/${adId}`;
    const removed = detectRemovedAdPage(doc);

    return {
      adId,
      title,
      url,
      priceByn: typeof priceByn === 'number' && priceByn > 0 ? priceByn : null,
      priceUsd: typeof priceUsd === 'number' && priceUsd > 0 ? priceUsd : null,
      priceText,
      priceHistory: buildSnapshotPriceHistory(adId, priceByn),
      description,
      imageUrl,
      sellerId,
      sellerName,
      note: existingAdNote,
      status: removed ? 'removed' : 'active',
      isRemoved: removed
    };
  }

  async function saveAdSnapshot(opts = {}) {
    let payload = null;
    if (opts.fromDetailPage) {
      payload = extractDetailSnapshotData();
      if (payload && (payload.isRemoved || payload.status === 'removed')) {
        if (!opts.silentToast) showUndoToast(INACTIVE_SNAPSHOT_MSG, null, 4000);
        return {ok: false, inactive: true, error: INACTIVE_SNAPSHOT_MSG};
      }
    } else {
      const adId = cleanAdId(opts.adId);
      if (!adId) return {ok: false, error: 'Не удалось определить объявление'};
      const card = opts.card && opts.card.nodeType === 1 ? opts.card : null;
      const owner = opts.owner || (card ? ownerFromCard(card, adId) : ownerByAd.get(adId));
      const sellerId = K.cleanId(owner?.id);
      const sellerName = K.cleanSellerName(owner?.name || adMetaByAd.get(adId)?.sellerName, sellerId) || '';
      const priceByn = getCardBynPrice(adId, card);
      const subMeta = card ? extractDomSubdomainMeta(card, adId) : {};
      const meta = adMetaByAd.get(adId);
      const priceUsd = subMeta.priceUsd ?? (typeof meta?.priceUsd === 'number' && meta.priceUsd > 0 ? meta.priceUsd : null);
      payload = {
        adId,
        title: cleanAdTitle(opts.title || extractCardTitle(card, adId)),
        url: opts.url || extractCardUrl(card, adId),
        priceByn: typeof priceByn === 'number' && priceByn > 0 ? priceByn : null,
        priceUsd: typeof priceUsd === 'number' && priceUsd > 0 ? priceUsd : null,
        priceText: extractCardPriceText(card, priceByn),
        priceHistory: buildSnapshotPriceHistory(adId, priceByn),
        description: opts.description ? cleanDescriptionText(opts.description) : '',
        imageUrl: opts.imageUrl ? isSafeKufarImageUrl(opts.imageUrl) : extractCardImageUrl(card),
        sellerId,
        sellerName,
        note: noteIndexes.getAdNote(adId)?.note || '',
        status: 'active'
      };
    }

    if (!payload || !payload.adId) {
      return {ok: false, error: 'Откройте страницу объявления Куфара, чтобы сохранить слепок'};
    }

    const reply = await sendRuntimeMessage({type: 'KP_SNAPSHOT_SAVE', snapshot: payload});
    if (!reply?.ok || !reply.snapshot) {
      const errMsg = reply?.error || (reply?.inactive ? INACTIVE_SNAPSHOT_MSG : 'Не удалось сохранить слепок объявления');
      if (!opts.silentToast) showUndoToast(errMsg, null, 4000);
      return {ok: false, inactive: Boolean(reply?.inactive), error: errMsg};
    }

    savedSnapshotIds.add(payload.adId);
    RD()?.seedFromSnapshots?.([reply.snapshot]);
    const slots = cardsByAd.get(payload.adId);
    if (slots) for (const s of slots) if (s.isConnected) applyCardState(s, payload.adId);
    renderPageAction();
    if (!opts.silentToast) showUndoToast('Слепок объявления сохранён', null, 3500);
    return {ok: true, snapshot: reply.snapshot};
  }

  // ---------- Card UI builders ----------
  function actionButton(text, onclick, title = '', className = 'kp-action') {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = className;
    el.textContent = text;
    el.title = title || text;
    el.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      onclick();
    }, true);
    return el;
  }

  function renderCardActions(card, adId, owner, peeked, hiddenByAd, hiddenBySeller, forceShowUnblock = false) {
    let bar = card.querySelector?.(':scope > .kp-card-actions');
    if (!settings.enabled && !forceShowUnblock) {
      bar?.remove();
      return;
    }
    const sellerId = K.cleanId(owner?.id);
    const effectiveBlockedId = resolveBlockedSellerId(adId, sellerId);
    const sellerBlocked = isBlocked(sellerId) || Boolean(effectiveBlockedId);
    const isSellerBlockedAny = hiddenBySeller || sellerBlocked;
    const unblockTargetId = effectiveBlockedId || sellerId;
    const trusted = !!(sellerId && trustedIndex.has(sellerId));
    const hasNote = !!(noteIndexes.getAdNote(adId) || (sellerId && noteIndexes.getSellerNote(sellerId)));
    const hasSnap = savedSnapshotIds.has(adId);
    const stateSig = `${settings.enabled ? '1' : '0'}|${forceShowUnblock ? '1' : '0'}|${peeked ? '1' : '0'}|${sellerId}|${unblockTargetId}|${isSellerBlockedAny ? '1' : '0'}|${trusted ? '1' : '0'}|${hiddenByAd ? '1' : '0'}|${hiddenBySeller ? '1' : '0'}|${hasNote ? '1' : '0'}|${hasSnap ? '1' : '0'}`;
    if (bar && bar.getAttribute('data-kp-sig') === stateSig) return;

    if (!bar) {
      bar = document.createElement('div');
      bar.className = 'kp-card-actions';
      bar.setAttribute('data-kp-ui', '1');
      card.appendChild(bar);
    }
    bar.setAttribute('data-kp-sig', stateSig);
    bar.replaceChildren();

    if (!settings.enabled && forceShowUnblock) {
      if (isSellerBlockedAny) {
        bar.appendChild(actionButton(
          'Разблокировать',
          () => restoreCard(adId, unblockTargetId, hiddenByAd, true),
          'Убрать продавца из чёрного списка',
          'kp-card-btn kp-btn-unblock'
        ));
      }
      if (!bar.hasChildNodes()) bar.remove();
      return;
    }

    const snapBtn = actionButton(
      hasSnap ? '★ Слепок' : '☆ Слепок',
      () => saveAdSnapshot({adId, card, owner: ownerFromCard(card, adId) || owner}),
      hasSnap ? 'Обновить слепок объявления' : 'Сохранить слепок объявления',
      hasSnap ? 'kp-card-btn kp-btn-snapshot kp-has-snapshot' : 'kp-card-btn kp-btn-snapshot'
    );

    const noteBtn = actionButton(
      hasNote ? 'Заметка ✓' : 'Заметка',
      () => {
        const curOwner = ownerFromCard(card, adId) || owner;
        openNoteModal({adId, sellerId: curOwner?.id || '', sellerName: curOwner?.name || '', card});
      },
      hasNote ? 'Изменить личную заметку' : 'Добавить личную заметку',
      hasNote ? 'kp-card-btn kp-btn-note kp-has-note' : 'kp-card-btn kp-btn-note'
    );

    if (peeked) {
      bar.appendChild(snapBtn);
      bar.appendChild(noteBtn);
      bar.appendChild(actionButton(
        'Свернуть',
        () => {
          peekedAds.delete(adId);
          applyCardState(card, adId);
          recomputeCounts();
          renderBadge();
        },
        'Снова свернуть это объявление',
        'kp-card-btn kp-btn-hide-ad'
      ));
      if (isSellerBlockedAny) {
        bar.appendChild(actionButton(
          'Разблокировать',
          () => restoreCard(adId, unblockTargetId, hiddenByAd, true),
          'Убрать продавца из чёрного списка и вернуть его объявления',
          'kp-card-btn kp-btn-unblock'
        ));
      } else if (hiddenByAd) {
        bar.appendChild(actionButton(
          'Вернуть лот',
          () => restoreCard(adId, sellerId, true, false),
          'Вернуть объявление в ленту постоянно',
          'kp-card-btn kp-btn-unblock'
        ));
      }
      return;
    }

    bar.appendChild(snapBtn);
    bar.appendChild(noteBtn);
    if (isSellerBlockedAny) {
      bar.appendChild(actionButton(
        'Разблокировать',
        () => restoreCard(adId, unblockTargetId, hiddenByAd, true),
        'Убрать продавца из чёрного списка и вернуть его объявления',
        'kp-card-btn kp-btn-unblock'
      ));
    } else if (hiddenByAd) {
      bar.appendChild(actionButton(
        'Вернуть лот',
        () => restoreCard(adId, sellerId, true, false),
        'Вернуть объявление в ленту',
        'kp-card-btn kp-btn-unblock'
      ));
    }
    if (!hiddenByAd) {
      bar.appendChild(actionButton(
        'Скрыть лот',
        () => hideAd(adId, card, ownerFromCard(card, adId)),
        'Скрыть только это объявление',
        'kp-card-btn kp-btn-hide-ad'
      ));
    }
    if (sellerId && !isSellerBlockedAny) {
      bar.appendChild(actionButton(
        trusted ? '✓ Надёжный' : '✓ В надёжные',
        () => toggleTrustedSeller(ownerFromCard(card, adId) || owner),
        trusted ? 'Убрать продавца из списка надёжных' : 'Добавить продавца в список надёжных',
        trusted ? 'kp-card-btn kp-btn-trust is-trusted' : 'kp-card-btn kp-btn-trust'
      ));
      bar.appendChild(actionButton(
        'Скрыть продавца',
        () => blockSeller(ownerFromCard(card, adId) || owner),
        'Добавить продавца в личный чёрный список',
        'kp-card-btn kp-btn-hide-seller'
      ));
    }
    if (!bar.hasChildNodes()) bar.remove();
  }

  function restoreCard(adId, sellerId, hiddenByAd, hiddenBySeller) {
    peekedAds.delete(adId);
    if (hiddenBySeller && sellerId) {
      if (hiddenByAd) {
        indexedAds.delete(adId);
        applySettings({
          ...settings,
          hiddenAds: settings.hiddenAds.filter(a => a.adId !== adId),
          blockedSellers: settings.blockedSellers.filter(x => x.id !== sellerId)
        });
        applyKnownCards();
        updateSettings(s => {
          s.hiddenAds = (Array.isArray(s.hiddenAds) ? s.hiddenAds : []).filter(a => a.adId !== adId);
          s.blockedSellers = s.blockedSellers.filter(x => x.id !== sellerId);
        }).then(() => refreshIndex());
      } else {
        unblockSeller(sellerId);
      }
      return;
    }
    if (indexedAds.has(adId)) {
      indexedAds.delete(adId);
    }
    if (hiddenByAd) {
      unhideAd(adId);
      return;
    }
    applyKnownCards();
  }

  // ---------- Basic Feed Filters (local, O(1)/semantic DOM, zero hashed classes) ----------
  const NEGOTIABLE_RE = /договорн/i;
  const PURE_PRICE_TEXT_RE = /^\s*[$€]?\s*\d[\d\s\u00a0.,]*(?:(?:р\.?|руб\.?|byn|br|б\.?)(?![\/a-zа-яё\d])|\$|usd|€|eur)?\s*$/i;
  const ZERO_ONE_BYN_RE = /(?:^|[^\d.,])(?:0(?:[.,]\d{1,2})?|1(?:[.,]0{1,2})?)\s*(?:р\.?|руб\.?|byn|br|б\.?)(?![\/a-zа-яё\d])/i;
  const POSITIVE_PRICE_RE = /(?:^|[^\d.,])(?:[1-9]\d*(?:[\s\u00a0]\d{3})*(?:[.,]\d{1,2})?|0[.,](?:[1-9]\d?|0[1-9]))\s*(?:(?:р\.?|руб\.?|byn|br|б\.?)(?![\/a-zа-яё\d])|\$|usd|€|eur)(?:$|[^a-zа-яё\d])|[$€]\s*[1-9]\d*(?:[\s\u00a0]\d{3})*(?:[.,]\d{1,2})?/i;
  const OVER_ONE_PRICE_RE = /(?:^|[^\d.,])(?:(?:[2-9]\d*|[1-9]\d+)(?:[\s\u00a0]\d{3})*(?:[.,]\d{1,2})?|[1-9](?:[\s\u00a0]\d{3})+(?:[.,]\d{1,2})?|1[.,](?:[1-9]\d?|0[1-9]))\s*(?:(?:р\.?|руб\.?|byn|br|б\.?)(?![\/a-zа-яё\d])|\$|usd|€|eur)(?:$|[^a-zа-яё\d])|[$€]\s*[1-9]\d*(?:[\s\u00a0]\d{3})*(?:[.,]\d{1,2})?/i;
  const COMPANY_BADGE_RE = /^(?:компания|магазин)$/i;
  const VIP_BADGE_RE = /^(?:vip|топ|премиум)$/i;
  const PROMO_AD_LABEL_RE = /^(?:реклама|ad|ads|promo|спонсор)$/i;
  const hiddenPromoNodes = new Set();

  function hasDomVipMarker(card) {
    if (!card || card.nodeType !== 1) return false;
    const stack = [card];
    let guard = 0;
    while (stack.length && guard++ < 300) {
      const el = stack.pop();
      if (!el || el.nodeType !== 1) continue;
      if (el !== card && el.hasAttribute?.('data-kp-ui')) continue;
      const tid = String(el.getAttribute?.('data-testid') || '');
      if (/(?:vip|promo)/i.test(tid)) return true;
      if (el.getAttribute?.('data-vip') === 'true' || el.getAttribute?.('data-promoted') === 'true') return true;
      const kids = el.children;
      if (kids && kids.length) {
        for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
      } else {
        const txt = String(el.textContent || '').trim();
        if (txt.length >= 3 && txt.length <= 10 && VIP_BADGE_RE.test(txt)) return true;
      }
    }
    return false;
  }

  function clearPromoAdFilter() {
    for (const el of hiddenPromoNodes) {
      try { el.classList?.remove?.('kp-hidden-promo-ad'); } catch { /* ignore */ }
    }
    hiddenPromoNodes.clear();
  }

  function looksLikePromoAdNode(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el === document.body || el === document.documentElement) return false;
    if (el.hasAttribute?.('data-kp-ui') || el.getAttribute?.('data-kp-card') === '1') return false;
    if (matchesItemLink(el) || el.querySelector?.(ITEM_LINK_SELECTOR)) return false;
    const stack = [el];
    let guard = 0;
    while (stack.length && guard++ < 200) {
      const node = stack.pop();
      if (!node || node.nodeType !== 1) continue;
      if (node.hasAttribute?.('data-kp-ui')) continue;
      const tag = String(node.tagName || '').toUpperCase();
      if (tag === 'IFRAME' || tag === 'INS') return true;
      const nodeId = String(node.id || node.getAttribute?.('id') || '');
      if (nodeId && /(?:adfox|yandex_rtb)/i.test(nodeId)) return true;
      const tid = String(node.getAttribute?.('data-testid') || '');
      if (tid && /(?:ad-slot|adslot|banner|advert)/i.test(tid)) return true;
      const kids = node.children;
      if (kids && kids.length) {
        for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
      } else {
        const txt = String(node.textContent || '').trim();
        if (txt.length >= 2 && txt.length <= 12 && PROMO_AD_LABEL_RE.test(txt)) return true;
      }
    }
    return false;
  }

  function applyPromoAdFilter() {
    if (typeof document === 'undefined' || !document.body) return 0;
    if (!settings.enabled || activeFilters().hideAds !== true) {
      clearPromoAdFilter();
      return 0;
    }
    const nextHidden = new Set();
    const containers = new Set();
    for (const slots of cardsByAd.values()) {
      for (const slot of slots) {
        if (slot.isConnected && slot.parentElement) containers.add(slot.parentElement);
      }
    }
    for (const container of containers) {
      const kids = container.children || [];
      for (const child of kids) {
        if (looksLikePromoAdNode(child)) {
          child.classList.add('kp-hidden-promo-ad');
          nextHidden.add(child);
        }
      }
    }
    // Also inspect explicit promo slots (adfox / yandex_rtb / ad-slot) via safe tree-walk
    const stack = [document.body];
    let guard = 0;
    while (stack.length && guard++ < 600) {
      const node = stack.pop();
      if (!node || node.nodeType !== 1) continue;
      if (node.hasAttribute?.('data-kp-ui') || node.getAttribute?.('data-kp-card') === '1') continue;
      if (node !== document.body) {
        const nodeId = String(node.id || node.getAttribute?.('id') || '');
        const tid = String(node.getAttribute?.('data-testid') || '');
        if ((/^adfox_/i.test(nodeId) || /yandex_rtb/i.test(nodeId) || /ad-slot/i.test(tid)) && !matchesItemLink(node) && !node.querySelector?.(ITEM_LINK_SELECTOR)) {
          node.classList.add('kp-hidden-promo-ad');
          nextHidden.add(node);
          continue;
        }
      }
      const kids = node.children;
      if (kids && kids.length) {
        for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
      }
    }
    for (const prev of hiddenPromoNodes) {
      if (!nextHidden.has(prev) || !prev.isConnected) {
        try { prev.classList?.remove?.('kp-hidden-promo-ad'); } catch { /* ignore */ }
      }
    }
    hiddenPromoNodes.clear();
    for (const el of nextHidden) hiddenPromoNodes.add(el);
    return hiddenPromoNodes.size;
  }

  const cardTextCache = new WeakMap();
  const cardSubdomainMetaCache = new WeakMap();

  function invalidateCardCaches(card) {
    if (!card || card.nodeType !== 1) return;
    cardTextCache.delete(card);
    cardSubdomainMetaCache.delete(card);
    cardImageCache.delete(card);
    domPriceCache.delete(card);
  }

  function setHideReason(card, reason) {
    const val = reason || '';
    try { card.setAttribute?.('data-kp-hide-reason', val); } catch { /* ignore */ }
    try { if (card.dataset) card.dataset.kpHideReason = val; } catch { /* ignore */ }
  }

  function getHideReason(card) {
    if (!card) return '';
    if (card.dataset && typeof card.dataset.kpHideReason === 'string') return card.dataset.kpHideReason;
    return card.getAttribute?.('data-kp-hide-reason') || '';
  }

  function collectCardCleanText(card) {
    if (!card || card.nodeType !== 1) return '';
    const isCard = card.getAttribute?.('data-kp-card') === '1';
    const cardAdId = isCard ? (card.getAttribute?.('data-kp-ad-id') || '') : '';
    if (isCard) {
      const cached = cardTextCache.get(card);
      if (cached && cached.adId === cardAdId) return cached.text;
    }
    const chunks = [];
    const stack = [card];
    let guard = 0;
    while (stack.length && guard++ < 400) {
      const node = stack.pop();
      if (!node || node.nodeType !== 1) continue;
      if (node !== card && node.hasAttribute?.('data-kp-ui')) continue;
      const kids = node.children;
      if (kids && kids.length) {
        for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
        if (node.childNodes && node.childNodes.length) {
          for (const cn of node.childNodes) {
            if (cn && cn.nodeType === 3 && cn.nodeValue) chunks.push(cn.nodeValue);
          }
        }
      } else if (node.textContent) {
        chunks.push(node.textContent);
      }
    }
    const text = chunks.join(' ').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
    if (isCard) cardTextCache.set(card, {adId: cardAdId, text});
    return text;
  }

  function extractFilterTitle(adId, card) {
    const metaTitle = adId ? adMetaByAd.get(String(adId))?.title : '';
    if (metaTitle && !PURE_PRICE_TEXT_RE.test(metaTitle)) return cleanAdTitle(metaTitle);
    if (!card || card.nodeType !== 1) return '';
    for (const el of card.querySelectorAll?.('h3,h2,h1,h4,[data-testid*="title"]') || []) {
      if (el.closest?.('[data-kp-ui]')) continue;
      const t = cleanAdTitle(el.textContent);
      if (t.length >= 2 && !PURE_PRICE_TEXT_RE.test(t)) return t;
    }
    const fallback = extractCardTitle(card, adId);
    return fallback && !PURE_PRICE_TEXT_RE.test(fallback) ? fallback : '';
  }

  function hasDomCompanyMarker(card) {
    if (!card || card.nodeType !== 1) return false;
    if (card.getAttribute?.('data-company-ad') === 'true') return true;
    const byAttr = card.querySelector?.('[data-testid*="company"],[data-company-ad="true"]');
    if (byAttr && !byAttr.closest?.('[data-kp-ui]')) return true;
    const stack = [card];
    let guard = 0;
    while (stack.length && guard++ < 300) {
      const el = stack.pop();
      if (!el || el.nodeType !== 1) continue;
      if (el !== card && el.hasAttribute?.('data-kp-ui')) continue;
      if (el.children && el.children.length) {
        for (let i = el.children.length - 1; i >= 0; i--) stack.push(el.children[i]);
      } else {
        const txt = String(el.textContent || '').trim();
        if (txt.length >= 7 && txt.length <= 12 && COMPANY_BADGE_RE.test(txt)) {
          return true;
        }
      }
    }
    return false;
  }

  function activeFilters() {
    return K.getActiveFilters(settings, safeLocationHostname());
  }

  function hasActiveFilters(filters = activeFilters()) {
    if (!filters || typeof filters !== 'object') return false;
    return (Array.isArray(filters.minusWords) && filters.minusWords.length > 0) ||
      filters.hideZeroOneByn === true ||
      filters.hideNegotiable === true ||
      filters.hideCompanies === true ||
      filters.hideShadowResellers === true ||
      filters.hideAds === true ||
      filters.hideVip === true;
  }

  // ---------- Local seen descriptions cache (strictly storage.local, max 500 entries, 1200 chars/entry) ----------
  const SEEN_DESC_STORAGE_KEY = 'kpSeenDescriptionsV1';
  const MAX_SEEN_DESCRIPTIONS = 500;
  const MAX_SEEN_DESC_LEN = 1200;
  const seenDescByAd = new Map();
  const dirtySeenDescIds = new Set();
  let seenDescFlushTimer = null;

  function loadSeenDescriptions() {
    return new Promise(resolve => {
      try {
        const getFn = globalThis.chrome?.storage?.local?.get;
        if (typeof getFn !== 'function') { resolve(); return; }
        let settled = false;
        const done = res => {
          if (settled) return;
          settled = true;
          const entries = Array.isArray(res?.[SEEN_DESC_STORAGE_KEY]?.entries) ? res[SEEN_DESC_STORAGE_KEY].entries : [];
          for (let i = 0; i < entries.length; i++) {
            const row = entries[i];
            if (!Array.isArray(row) || !row[0] || typeof row[1] !== 'string' || !row[1]) continue;
            const id = String(row[0]);
            if (!seenDescByAd.has(id)) {
              seenDescByAd.set(id, row[1].slice(0, MAX_SEEN_DESC_LEN));
              while (seenDescByAd.size > MAX_SEEN_DESCRIPTIONS) {
                const oldest = seenDescByAd.keys().next().value;
                if (oldest === undefined) break;
                seenDescByAd.delete(oldest);
              }
            }
          }
          resolve();
        };
        const ret = getFn.call(globalThis.chrome.storage.local, SEEN_DESC_STORAGE_KEY, res => {
          void globalThis.chrome?.runtime?.lastError;
          done(res);
        });
        if (ret && typeof ret.then === 'function') ret.then(done, () => done(null));
      } catch {
        resolve();
      }
    });
  }

  function flushSeenDescriptions() {
    if (seenDescFlushTimer) {
      clearTimeout(seenDescFlushTimer);
      seenDescFlushTimer = null;
    }
    if (!dirtySeenDescIds.size) return;
    const toWrite = [];
    for (const id of dirtySeenDescIds) {
      const val = seenDescByAd.get(id);
      if (val) toWrite.push([id, val]);
    }
    dirtySeenDescIds.clear();
    if (!toWrite.length) return;
    try {
      const area = globalThis.chrome?.storage?.local;
      if (!area || typeof area.get !== 'function' || typeof area.set !== 'function') return;
      const persist = res => {
        const merged = new Map();
        const existing = Array.isArray(res?.[SEEN_DESC_STORAGE_KEY]?.entries) ? res[SEEN_DESC_STORAGE_KEY].entries : [];
        for (let i = 0; i < existing.length; i++) {
          const row = existing[i];
          if (Array.isArray(row) && row[0] && typeof row[1] === 'string' && row[1]) {
            merged.set(String(row[0]), row[1].slice(0, MAX_SEEN_DESC_LEN));
          }
        }
        for (let i = 0; i < toWrite.length; i++) {
          const [id, val] = toWrite[i];
          if (merged.has(id)) merged.delete(id);
          merged.set(id, val);
        }
        while (merged.size > MAX_SEEN_DESCRIPTIONS) {
          const oldest = merged.keys().next().value;
          if (oldest === undefined) break;
          merged.delete(oldest);
        }
        const entries = Array.from(merged.entries());
        try {
          const setRet = area.set({[SEEN_DESC_STORAGE_KEY]: {v: 1, entries}}, () => { void globalThis.chrome?.runtime?.lastError; });
          if (setRet && typeof setRet.catch === 'function') setRet.catch(() => {});
        } catch { /* ignore */ }
      };
      let settled = false;
      const runPersist = res => {
        if (settled) return;
        settled = true;
        persist(res);
      };
      const getRet = area.get(SEEN_DESC_STORAGE_KEY, res => {
        void globalThis.chrome?.runtime?.lastError;
        runPersist(res);
      });
      if (getRet && typeof getRet.then === 'function') getRet.then(runPersist, () => runPersist(null));
    } catch { /* ignore */ }
  }

  function rememberSeenDescription(adId, rawText) {
    const id = cleanAdId(adId);
    if (!id) return false;
    const cleaned = String(rawText || '').replace(/\s+/g, ' ').trim().slice(0, MAX_SEEN_DESC_LEN);
    if (!cleaned) return false;
    const prev = seenDescByAd.get(id);
    if (prev === cleaned) return false;
    if (seenDescByAd.has(id)) seenDescByAd.delete(id);
    seenDescByAd.set(id, cleaned);
    while (seenDescByAd.size > MAX_SEEN_DESCRIPTIONS) {
      const oldest = seenDescByAd.keys().next().value;
      if (oldest === undefined) break;
      seenDescByAd.delete(oldest);
    }
    dirtySeenDescIds.add(id);
    if (!seenDescFlushTimer) {
      seenDescFlushTimer = setTimeout(flushSeenDescriptions, 600);
    }
    return true;
  }

  function evaluateCardPlusWords(adId, card) {
    if (!settings.enabled) return {matched: false};
    const filters = activeFilters();
    if (!Array.isArray(filters.plusWords) || !filters.plusWords.length) return {matched: false};
    const id = adId ? String(adId) : '';
    const meta = id ? adMetaByAd.get(id) : null;
    const extraDesc = (meta?.description || (id ? seenDescByAd.get(id) : '') || '');
    const extraParams = meta?.paramsText || '';
    const haystack = `${extractFilterTitle(id, card)} ${collectCardCleanText(card)} ${extraDesc} ${extraParams}`;
    if (!haystack.trim()) return {matched: false};
    for (const word of filters.plusWords) {
      if (word && (typeof K.matchesMinusWord === 'function' ? K.matchesMinusWord(haystack, word) : K.normalize(haystack).includes(K.normalize(word)))) {
        return {matched: true, word};
      }
    }
    return {matched: false};
  }

  function evaluateCardFilters(adId, card) {
    if (!settings.enabled) return {matched: false};
    const filters = activeFilters();
    if (!hasActiveFilters(filters)) return {matched: false};
    const id = adId ? String(adId) : '';
    const cardSeller = (card && typeof card.getAttribute === 'function' ? card.getAttribute('data-kp-seller-id') : '') || ownerByAd.get(id)?.id || '';
    if (cardSeller && trustedIndex.has(cardSeller)) return {matched: false};
    const meta = id ? adMetaByAd.get(id) : null;

    let domText = null;
    const getDomText = () => {
      if (domText === null) domText = collectCardCleanText(card);
      return domText;
    };

    // 1. Minus-words on combined title + card text + description + params (exact substring + Russian morphological stem match)
    if (Array.isArray(filters.minusWords) && filters.minusWords.length > 0) {
      const extraDesc = (meta?.description || (id ? seenDescByAd.get(id) : '') || '');
      const extraParams = meta?.paramsText || '';
      const haystack = `${extractFilterTitle(id, card)} ${getDomText()} ${extraDesc} ${extraParams}`;
      if (haystack.trim()) {
        for (const word of filters.minusWords) {
          if (word && (typeof K.matchesMinusWord === 'function' ? K.matchesMinusWord(haystack, word) : K.normalize(haystack).includes(K.normalize(word)))) {
            return {matched: true, reason: 'minusWord', detail: word, label: `Минус-слово: «${word}»`};
          }
        }
      }
    }

    // 2. Hide "Договорная"
    if (filters.hideNegotiable) {
      const txt = getDomText();
      const domNeg = NEGOTIABLE_RE.test(txt);
      const domPos = POSITIVE_PRICE_RE.test(txt);
      if (domNeg || (meta?.isNegotiable === true && !domPos)) {
        return {matched: true, reason: 'negotiable', detail: '', label: 'Договорная'};
      }
    }

    // 3. Hide 0 / 1 BYN (must NOT falsely trigger on "Договорная", USD listings, or "1500 BYN · Доставка 0 р.")
    if (filters.hideZeroOneByn) {
      const txt = getDomText();
      const domNeg = NEGOTIABLE_RE.test(txt);
      const hasMetaOverOne = typeof meta?.priceByn === 'number' && meta.priceByn > 1;
      const hasMetaSmallPositive = typeof meta?.priceByn === 'number' && meta.priceByn > 0 && meta.priceByn <= 1;
      const hasMetaExplicitZero = meta?.priceByn === 0 && meta?.isNegotiable !== true && !domNeg && !POSITIVE_PRICE_RE.test(txt);
      const hasDomZeroOne = !hasMetaOverOne && !domNeg && !OVER_ONE_PRICE_RE.test(txt) && ZERO_ONE_BYN_RE.test(txt);
      if (hasMetaSmallPositive || hasMetaExplicitZero || hasDomZeroOne) {
        return {matched: true, reason: 'zeroOneByn', detail: '', label: 'Цена 0 / 1 BYN'};
      }
    }

    // 4. Hide companies / shops
    if (filters.hideCompanies) {
      if (meta?.companyAd === true || hasDomCompanyMarker(card)) {
        return {matched: true, reason: 'company', detail: '', label: 'Магазин / компания'};
      }
    }

    // 4b. Hide shadow resellers (private accounts with many listings in one category; trusted sellers immune above)
    if (filters.hideShadowResellers) {
      const sr = SR();
      const isComp = meta?.companyAd === true || hasDomCompanyMarker(card);
      if (sr && cardSeller && !isComp) {
        const cls = sr.classify(cardSeller, {isCompany: false, isTrustedSeller: false});
        if (cls?.isShadowReseller) {
          return {matched: true, reason: 'shadowReseller', detail: '', label: cls.badgeText || 'Серийный продавец'};
        }
      }
    }

    // 5. Hide VIP / promoted listings
    if (filters.hideVip) {
      if (meta?.isVip === true || hasDomVipMarker(card)) {
        return {matched: true, reason: 'vip', detail: '', label: 'VIP / промо'};
      }
    }

    return {matched: false};
  }

  // ---------- Seen ads, price changes and visible-price stats bar ----------
  const PT = () => globalThis.KufarPriceTracker || null;
  const RD = () => globalThis.KufarPlusRepostDetector || null;
  const SR = () => globalThis.KufarPlusShadowReseller || null;
  const MI = () => globalThis.KufarPlusMissingInfo || null;
  const domPriceCache = new WeakMap();
  const SIDE_PRICE_RE = /(?:доставк[а-яё]*|рассрочк[а-яё]*|пересылк[а-яё]*)[^\d]{0,14}\d[\d\s.,]*\s*(?:р\.?|руб\.?|byn|br|б\.?)(?![\/a-zа-яё\d])/gi;
  const BYN_PRICE_RE = /(?:^|[^\d.,])(\d{1,3}(?:[\s\u00a0]\d{3})+|\d+)(?:[.,](\d{1,2}))?\s*(?:р\.?|руб\.?|byn|br|б\.?)(?![\/a-zа-яё\d])/i;

  function parseDomBynPrice(card) {
    if (!card || card.nodeType !== 1) return undefined;
    if (domPriceCache.has(card)) return domPriceCache.get(card);
    const txt = collectCardCleanText(card).replace(SIDE_PRICE_RE, ' ');
    if (!txt || NEGOTIABLE_RE.test(txt)) return undefined;
    const m = txt.match(BYN_PRICE_RE);
    if (!m) return undefined;
    const whole = Number(m[1].replace(/[\s\u00a0]/g, ''));
    const value = m[2] ? Number(`${whole}.${m[2]}`) : whole;
    if (!Number.isFinite(value) || value <= 1) return undefined;
    domPriceCache.set(card, value);
    return value;
  }

  function getCardBynPrice(adId, card) {
    const meta = adMetaByAd.get(String(adId));
    if (typeof meta?.priceByn === 'number' && Number.isFinite(meta.priceByn) && meta.priceByn > 1) return meta.priceByn;
    if (meta?.isNegotiable === true) return undefined;
    return parseDomBynPrice(card);
  }

  function markAdSeen(adId) {
    const id = cleanAdId(adId);
    const tracker = PT();
    if (!id || !tracker) return false;
    const isNew = tracker.markSeen(id);
    const slots = cardsByAd.get(id);
    if (slots) for (const slot of slots) if (slot.isConnected) applyCardState(slot, id);
    return isNew;
  }

  function clearTrustCardClasses(card) {
    card?.classList?.remove?.('kp-trust-card-green', 'kp-trust-card-amber', 'kp-trust-card-red', 'kp-shop-card');
  }

  function ensureCardTopBadgesContainer(card) {
    if (!card || card.nodeType !== 1) return null;
    if (typeof card.getBoundingClientRect === 'function') {
      try {
        const rect = card.getBoundingClientRect();
        if (rect && rect.width >= 480) card.setAttribute('data-kp-wide', '1');
        else card.removeAttribute?.('data-kp-wide');
      } catch { /* ignore */ }
    }
    let box = card.querySelector?.(':scope > .kp-card-top-badges');
    if (!box) {
      box = document.createElement('div');
      box.className = 'kp-card-top-badges';
      box.setAttribute('data-kp-ui', '1');
      card.appendChild(box);
    }
    return box;
  }

  function cleanupCardTopBadgesContainer(card) {
    const box = card?.querySelector?.(':scope > .kp-card-top-badges');
    if (box && (!box.hasChildNodes || !box.hasChildNodes())) box.remove();
  }

  function clearPriceAndSeen(card) {
    card.classList.remove('kp-seen-card', 'kp-plus-card');
    clearTrustCardClasses(card);
    card.querySelector?.(':scope > .kp-price-delta')?.remove();
    card.querySelector?.(':scope > .kp-trusted-badge')?.remove();
    card.querySelector?.(':scope > .kp-deal-badge')?.remove();
    card.querySelector?.(':scope > .kp-metric-badge')?.remove();
    card.querySelector?.(':scope > .kp-plus-badge')?.remove();
    card.querySelector?.(':scope > .kp-card-score-row')?.remove();
    card.querySelector?.(':scope > .kp-card-top-badges')?.remove();
    card.querySelector?.(':scope > .kp-seller-signal')?.remove();
    card.querySelector?.(':scope > .kp-trust-tooltip')?.remove();
  }

  const linkedResurrectedInSession = new Set();
  const repostInfoByAd = new Map();

  function linkResurrectedSnapshotOnce(repostRes, adId, url, priceByn, priceUsd) {
    if (!repostRes?.snapshotResurrected || !repostRes.snapshotId || !adId) return;
    const key = `${repostRes.snapshotId}:${adId}`;
    if (linkedResurrectedInSession.has(key)) return;
    linkedResurrectedInSession.add(key);
    sendRuntimeMessage({
      type: 'KP_SNAPSHOT_LINK_RESURRECTED',
      snapshotAdId: repostRes.snapshotId,
      payload: {
        adId: String(adId),
        url: url || extractCardUrl(null, adId),
        priceByn: typeof priceByn === 'number' ? priceByn : null,
        priceUsd: typeof priceUsd === 'number' ? priceUsd : null,
        at: Date.now()
      }
    });
  }

  function renderRepostBadge(card, adId, owner) {
    const rd = RD();
    const clearRepostBadges = () => {
      const box = card.querySelector?.(':scope > .kp-card-top-badges');
      box?.querySelector?.('.kp-repost-badge')?.remove();
      box?.querySelector?.('.kp-resurrected-badge')?.remove();
      cleanupCardTopBadgesContainer(card);
    };
    if (!settings.enabled || settings.showRepostBadge === false || !rd) {
      clearRepostBadges();
      return;
    }
    const meta = adMetaByAd.get(String(adId));
    const sellerId = K.cleanId(owner?.id || meta?.sellerId);
    if (!sellerId) { clearRepostBadges(); return; }
    const subMeta = extractDomSubdomainMeta(card, adId);
    const priceByn = subMeta.priceByn ?? meta?.priceByn;
    const priceUsd = subMeta.priceUsd ?? meta?.priceUsd;
    const res = rd.observeAndDetect({
      adId,
      sellerId,
      title: extractCardTitle(card, adId) || meta?.title || '',
      imageUrl: meta?.imageUrl || extractCardImageUrl(card),
      priceByn,
      priceUsd,
      subdomain: K.profileForHost(safeLocationHostname()),
      isCompany: meta?.companyAd === true || hasDomCompanyMarker(card)
    });
    if (res) setBoundedMap(repostInfoByAd, String(adId), res);
    else repostInfoByAd.delete(String(adId));

    if (!res?.isRepost) {
      clearRepostBadges();
      return;
    }

    const hostBox = ensureCardTopBadgesContainer(card);
    if (!hostBox) return;

    hostBox.querySelector?.('.kp-repost-badge')?.remove();
    hostBox.querySelector?.('.kp-resurrected-badge')?.remove();

    const badge = document.createElement('span');
    badge.className = res.snapshotResurrected ? 'kp-resurrected-badge' : 'kp-repost-badge';
    badge.setAttribute('data-kp-ui', '1');
    badge.textContent = res.badgeText;
    badge.title = res.tooltipText;
    hostBox.appendChild(badge);
    if (res.snapshotResurrected) {
      linkResurrectedSnapshotOnce(res, adId, extractCardUrl(card, adId), priceByn, priceUsd);
    }
  }

  function observeShadowResellerForCard(card, adId, owner) {
    const sr = SR();
    if (!sr || !adId) return null;
    const meta = adMetaByAd.get(String(adId));
    const sellerId = K.cleanId(owner?.id || meta?.sellerId);
    if (!sellerId) return null;
    const isCompany = meta?.companyAd === true || hasDomCompanyMarker(card);
    if (isCompany) return null;
    return sr.observe({
      adId,
      sellerId,
      title: extractCardTitle(card, adId) || meta?.title || '',
      categoryId: meta?.categoryId || '',
      subdomain: K.profileForHost(safeLocationHostname()),
      isCompany: false,
      isTrustedSeller: trustedIndex.has(sellerId)
    });
  }

  function renderShadowResellerBadge(card, adId, owner, precomputed = undefined) {
    const clearBadge = () => {
      const box = card.querySelector?.(':scope > .kp-card-top-badges');
      box?.querySelector?.('.kp-shadow-reseller-badge')?.remove();
      cleanupCardTopBadgesContainer(card);
    };
    const showHistory = settings.showRepostBadge !== false || settings.showSellerSignal !== false;
    if (!settings.enabled || !showHistory) {
      clearBadge();
      return;
    }
    const cls = precomputed !== undefined ? precomputed : observeShadowResellerForCard(card, adId, owner);
    if (!cls?.isShadowReseller) {
      clearBadge();
      return;
    }
    const hostBox = ensureCardTopBadgesContainer(card);
    if (!hostBox) return;
    hostBox.querySelector?.('.kp-shadow-reseller-badge')?.remove();
    const badge = document.createElement('span');
    badge.className = 'kp-shadow-reseller-badge';
    badge.setAttribute('data-kp-ui', '1');
    badge.textContent = cls.badgeText;
    badge.title = cls.tooltipText;
    hostBox.appendChild(badge);
  }

  const DOM_USD_PRICE_RE = /(?:^|[^\d.,])(\d{1,3}(?:[\s\u00a0]\d{3})+|\d+)(?:[.,]\d{1,2})?\s*(?:\$|usd\b)|\$\s*(\d{1,3}(?:[\s\u00a0]\d{3})+|\d+)/i;
  const DOM_AREA_SQM_RE = /(?:^|[^\d.,])(\d{1,4}(?:[.,]\d{1,2})?)\s*(?:м²|м2|кв\.?\s*м)/i;
  const DOM_MILEAGE_KM_RE = /(?:^|[^\d])(\d{1,3}(?:[\s\u00a0]\d{3})+|\d{3,7})\s*км(?![\/a-zа-яё\d])/i;
  const DOM_STRIP_UNITS_RE = /\d[\d\s\u00a0.,]*\s*(?:р\.?|руб\.?|byn|br|б\.?|\$|usd|€|eur|км|м²|м2)/gi;
  const DOM_CAR_YEAR_RE = /(?:^|[^\d])(19[7-9]\d|20[0-2]\d)(?:\s*(?:г\.?(?:в\.?)?|год(?:а)?))?(?:$|[^\d])/i;

  function extractDomSubdomainMeta(card, adId = '') {
    const id = adId ? String(adId) : '';
    const meta = id ? adMetaByAd.get(id) : null;
    const host = safeLocationHostname().toLowerCase();
    const isCard = !!(card && card.nodeType === 1 && card.getAttribute?.('data-kp-card') === '1');
    if (isCard) {
      const cached = cardSubdomainMetaCache.get(card);
      if (cached && cached.id === id && cached.host === host && cached.meta === meta) {
        return cached.value;
      }
    }
    const isAutoHost = host === 'auto.kufar.by' || host.endsWith('.auto.kufar.by') || host.startsWith('auto.');
    const priceByn = getCardBynPrice(id, card);
    let priceUsd = typeof meta?.priceUsd === 'number' && Number.isFinite(meta.priceUsd) && meta.priceUsd > 0 ? meta.priceUsd : undefined;
    let areaSqm = !isAutoHost && typeof meta?.areaSqm === 'number' && Number.isFinite(meta.areaSqm) ? meta.areaSqm : undefined;
    let carYear = typeof meta?.carYear === 'number' && Number.isFinite(meta.carYear) ? meta.carYear : undefined;
    let mileageKm = typeof meta?.mileageKm === 'number' && Number.isFinite(meta.mileageKm) ? meta.mileageKm : undefined;

    if (card && card.nodeType === 1 && (priceUsd === undefined || (!isAutoHost && areaSqm === undefined) || carYear === undefined || mileageKm === undefined)) {
      const txt = collectCardCleanText(card);
      if (txt) {
        if (priceUsd === undefined) {
          const m = txt.match(DOM_USD_PRICE_RE);
          const raw = m ? (m[1] || m[2] || '') : '';
          if (raw) {
            const val = Number(raw.replace(/[\s\u00a0]/g, ''));
            if (Number.isFinite(val) && val > 0) priceUsd = val;
          }
        }
        if (!isAutoHost && areaSqm === undefined) {
          const m = txt.match(DOM_AREA_SQM_RE);
          if (m) {
            const val = Number(m[1].replace(',', '.'));
            if (Number.isFinite(val) && val >= 8 && val <= 2000) areaSqm = Math.round(val * 100) / 100;
          }
        }
        if (mileageKm === undefined) {
          const m = txt.match(DOM_MILEAGE_KM_RE);
          if (m) {
            const val = Number(m[1].replace(/[\s\u00a0]/g, ''));
            if (Number.isFinite(val) && val >= 100 && val <= 2000000) mileageKm = Math.floor(val);
          }
        }
        if (carYear === undefined) {
          const curYear = new Date().getFullYear();
          const cleaned = txt.replace(DOM_STRIP_UNITS_RE, ' ');
          const m = cleaned.match(DOM_CAR_YEAR_RE);
          if (m) {
            const yr = Number(m[1]);
            if (Number.isFinite(yr) && yr >= 1970 && yr <= curYear) carYear = yr;
          }
        }
      }
    }

    const out = {};
    if (typeof priceByn === 'number') out.priceByn = priceByn;
    if (typeof priceUsd === 'number') out.priceUsd = priceUsd;
    if (typeof areaSqm === 'number') out.areaSqm = areaSqm;
    if (typeof carYear === 'number') out.carYear = carYear;
    if (typeof mileageKm === 'number') out.mileageKm = mileageKm;
    if (isCard) cardSubdomainMetaCache.set(card, {id, host, meta, value: out});
    return out;
  }

  function renderSubdomainMetricBadge(card, adId) {
    let badge = card.querySelector?.(':scope > .kp-metric-badge');
    const tracker = PT();
    if (!settings.enabled || settings.showSubdomainMetrics === false || !tracker || typeof tracker.computeSubdomainMetric !== 'function') {
      badge?.remove();
      return null;
    }
    const meta = extractDomSubdomainMeta(card, adId);
    const metric = tracker.computeSubdomainMetric(meta, safeLocationHostname());
    if (!metric) {
      badge?.remove();
      return null;
    }
    if (!badge) {
      badge = document.createElement('span');
      badge.setAttribute('data-kp-ui', '1');
      card.appendChild(badge);
    }
    badge.className = `kp-metric-badge kp-metric-${metric.tone || 'neutral'}`;
    badge.textContent = metric.label;
    badge.title = metric.title;
    return metric;
  }

  function renderPlusWordBadge(card, adId) {
    let badge = card.querySelector?.(':scope > .kp-plus-badge');
    if (!settings.enabled) {
      card.classList.remove('kp-plus-card');
      badge?.remove();
      return;
    }
    const match = evaluateCardPlusWords(adId, card);
    if (!match.matched) {
      card.classList.remove('kp-plus-card');
      badge?.remove();
      return;
    }
    card.classList.add('kp-plus-card');
    if (!badge) {
      badge = document.createElement('span');
      badge.className = 'kp-plus-badge';
      badge.setAttribute('data-kp-ui', '1');
      card.appendChild(badge);
    }
    badge.textContent = `✦ ${match.word}`;
    badge.title = `Совпадение по плюс-слову: «${match.word}»`;
  }

  function renderTrustedBadge(card, sellerId) {
    let badge = card.querySelector?.(':scope > .kp-trusted-badge');
    if (!settings.enabled || !sellerId || !trustedIndex.has(sellerId)) { badge?.remove(); return; }
    if (!badge) {
      badge = document.createElement('span');
      badge.className = 'kp-trusted-badge';
      badge.setAttribute('data-kp-ui', '1');
      badge.textContent = '✓ Надёжный';
      badge.title = 'Продавец из вашего списка надёжных';
      card.appendChild(badge);
    }
  }

  function buildTrustTooltip(cls, extraClass = '') {
    const tip = document.createElement('div');
    tip.className = extraClass ? `kp-trust-tooltip ${extraClass}` : 'kp-trust-tooltip';
    tip.setAttribute('data-kp-ui', '1');
    tip.setAttribute('role', 'tooltip');
    const head = document.createElement('div');
    head.className = 'kp-trust-tooltip-head';
    head.textContent = cls.levelLabel || '';
    tip.appendChild(head);
    const list = document.createElement('ul');
    list.className = 'kp-trust-tooltip-list';
    for (const reason of Array.isArray(cls.reasons) ? cls.reasons : []) {
      const li = document.createElement('li');
      li.textContent = String(reason);
      list.appendChild(li);
    }
    if (list.hasChildNodes()) tip.appendChild(list);
    return tip;
  }

  function renderSellerSignalBadge(card, adId, owner) {
    const existingBox = card.querySelector?.(':scope > .kp-card-top-badges');
    let badge = existingBox?.querySelector?.('.kp-seller-signal') || card.querySelector?.(':scope > .kp-seller-signal');
    let tooltip = card.querySelector?.(':scope > .kp-trust-tooltip');
    const tracker = PT();
    if (!settings.enabled || settings.showSellerSignal === false || !tracker || typeof tracker.classifySellerSignal !== 'function') {
      clearTrustCardClasses(card);
      badge?.remove();
      tooltip?.remove();
      cleanupCardTopBadgesContainer(card);
      return;
    }
    const sellerId = K.cleanId(owner?.id);
    const isTrusted = Boolean(sellerId && trustedIndex.has(sellerId));
    const meta = adMetaByAd.get(String(adId));
    const isDomCompany = meta?.companyAd === true || hasDomCompanyMarker(card);
    const domRating = extractDomRatingAndReviews(card, false);

    if (sellerId) {
      const patch = {};
      if (isDomCompany) patch.companyAd = true;
      if (typeof domRating.rating === 'number') patch.rating = domRating.rating;
      if (typeof domRating.reviewsCount === 'number') patch.reviewsCount = domRating.reviewsCount;
      if (Object.keys(patch).length) tracker.observeSellerSignal?.(sellerId, patch);
    }

    let rawSignal = sellerId ? tracker.getSellerSignal?.(sellerId) : null;
    if (!rawSignal && (isDomCompany || typeof domRating.rating === 'number' || typeof domRating.reviewsCount === 'number')) {
      rawSignal = {
        companyAd: isDomCompany ? true : null,
        registeredAt: null,
        activeAdsCount: null,
        rating: typeof domRating.rating === 'number' ? domRating.rating : null,
        reviewsCount: typeof domRating.reviewsCount === 'number' ? domRating.reviewsCount : null
      };
    }

    const clsRaw = tracker.classifySellerSignal(rawSignal, Date.now(), {isTrusted});
    if (!clsRaw || (clsRaw.level === 'shop' && !isTrusted)) {
      clearTrustCardClasses(card);
      badge?.remove();
      tooltip?.remove();
      cleanupCardTopBadgesContainer(card);
      return;
    }
    const trustedPhone = isTrusted ? cleanPhoneValue(trustedIndex.get(sellerId)?.phone || phoneBySeller.get(sellerId)) : '';
    const reasons = Array.isArray(clsRaw.reasons) ? [...clsRaw.reasons] : [];
    if (trustedPhone) reasons.push(`Телефон: ${trustedPhone}`);
    const cls = trustedPhone
      ? {...clsRaw, reasons, title: `${clsRaw.levelLabel}: ${reasons.join(' · ')}`}
      : clsRaw;

    clearTrustCardClasses(card);
    if (cls.level === 'shop') card.classList.add('kp-shop-card');
    else card.classList.add(`kp-trust-card-${cls.level}`);

    const hostBox = ensureCardTopBadgesContainer(card);
    if (!badge) {
      badge = document.createElement('span');
      badge.setAttribute('data-kp-ui', '1');
    }
    if (hostBox && badge.parentElement !== hostBox) {
      hostBox.insertBefore(badge, hostBox.firstChild || null);
    }
    badge.className = `kp-seller-signal kp-signal-${cls.level}`;
    badge.textContent = cls.label;
    badge.removeAttribute('title');
    badge.setAttribute('aria-label', cls.title);

    const nextTip = buildTrustTooltip(cls);
    if (tooltip) tooltip.remove();
    card.appendChild(nextTip);
  }

  function applySeenAndPrice(card, adId) {
    const tracker = PT();
    if (!tracker || !settings.enabled) { clearPriceAndSeen(card); return; }
    if (settings.dimSeenAds && tracker.isSeen(adId)) card.classList.add('kp-seen-card');
    else card.classList.remove('kp-seen-card');

    const price = getCardBynPrice(adId, card);
    const subMeta = extractDomSubdomainMeta(card, adId);
    const meta = adMetaByAd.get(String(adId));
    const priceUsd = subMeta.priceUsd ?? (typeof meta?.priceUsd === 'number' && meta.priceUsd > 1 ? meta.priceUsd : null);
    if (typeof price === 'number' || typeof priceUsd === 'number') {
      tracker.observePrice(adId, typeof price === 'number' ? price : null, Date.now(), priceUsd);
    }
    card.querySelector?.(':scope > .kp-price-delta')?.remove();
  }

  function isCardVisibleInFeed(slot) {
    const cl = slot.classList;
    return !(cl.contains('kp-hidden-card') || cl.contains('kp-collapsed-card'));
  }

  function getVisibleCardPrices() {
    const prices = [];
    let firstSlot = null;
    for (const [adId, slots] of cardsByAd) {
      for (const slot of slots) {
        if (!slot.isConnected || !isCardVisibleInFeed(slot)) continue;
        const price = getCardBynPrice(adId, slot);
        if (typeof price === 'number' && price > 1) {
          prices.push(price);
          if (!firstSlot) firstSlot = slot;
        }
        break;
      }
    }
    return {prices, firstSlot};
  }

  function formatBynValue(n) {
    const r = Math.round(n * 100) / 100;
    const s = Number.isInteger(r) ? String(r) : r.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
    return s.replace(/\B(?=(\d{3})+(?!\d))/g, '\u00a0');
  }

  function removePriceStatsBar() {
    if (typeof document === 'undefined') return;
    document.getElementById?.('kp-price-stats-bar')?.remove();
  }

  const NON_COMPARABLE_PATH_RE = /^\/(?:item|vi|user|users|seller|sellers|profile|profiles|account|accounts|chat|favorites|saved)(?:\/|$)/i;
  const COMPARABLE_QUERY_KEYS = ['query', 'q', 'text', 'search', 'cat', 'category', 'bra', 'mdl'];

  function findFirstPageH1Text(doc) {
    if (!doc) return '';
    try {
      const h1 = doc.querySelector?.('h1');
      if (h1 && !h1.closest?.('[data-kp-ui]')) return String(h1.textContent || '').trim();
    } catch { /* fallback below */ }
    const root = doc.body || doc.documentElement;
    if (!root || root.nodeType !== 1) return '';
    const stack = [root];
    let guard = 0;
    while (stack.length && guard++ < 400) {
      const el = stack.pop();
      if (!el || el.nodeType !== 1) continue;
      if (el.hasAttribute?.('data-kp-ui')) continue;
      if (el.tagName === 'H1') return String(el.textContent || '').trim();
      const kids = el.children;
      if (kids && kids.length) {
        for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
      }
    }
    return '';
  }

  function isComparableListingPage(href = safeLocationHref(), doc = (typeof document !== 'undefined' ? document : null)) {
    let u;
    try {
      u = new URL(String(href || ''), 'https://www.kufar.by/');
    } catch { return false; }
    const host = u.hostname.toLowerCase();
    if (!isKufarHostname(host)) return false;
    const pathname = u.pathname || '/';
    if (NON_COMPARABLE_PATH_RE.test(pathname)) return false;

    const hasSearchParam = COMPARABLE_QUERY_KEYS.some(k => String(u.searchParams.get(k) || '').trim().length > 0);
    if (hasSearchParam) return true;

    const isVerticalSubdomain = host === 'auto.kufar.by' || host.endsWith('.auto.kufar.by') || host === 're.kufar.by' || host.endsWith('.re.kufar.by');
    const startsWithL = /^\/l(?:\/|$)/i.test(pathname);
    if (!startsWithL && !isVerticalSubdomain) return false;

    const rawSegments = pathname.split('/').filter(Boolean);
    const segments = startsWithL ? rawSegments.slice(1) : rawSegments;
    const hasCategorySegment = segments.some(rawSeg => {
      let seg = rawSeg;
      try { seg = decodeURIComponent(rawSeg); } catch { /* keep raw */ }
      seg = seg.trim().toLowerCase();
      if (!seg) return false;
      if (/^(?:r|s|p)~/.test(seg)) return false;
      if (/^\d+$/.test(seg)) return false;
      if (seg === 'vse-obyavleniya') return false;
      return true;
    });
    if (!hasCategorySegment) return false;

    if (doc) {
      const h1Text = findFirstPageH1Text(doc).replace(/\s+/g, ' ').trim().toLowerCase();
      if (h1Text.startsWith('все объявления')) return false;
    }
    return true;
  }

  function buildMarketEvalEntry(adId, card = null) {
    const id = cleanAdId(adId);
    const meta = id ? adMetaByAd.get(id) : null;
    const owner = card ? ownerFromCard(card, id) : (id ? ownerByAd.get(id) : null);
    const sellerId = K.cleanId(owner?.id || meta?.sellerId);
    const subMeta = card ? extractDomSubdomainMeta(card, id) : {};
    const priceByn = subMeta.priceByn ?? (typeof meta?.priceByn === 'number' ? meta.priceByn : null);
    const priceUsd = subMeta.priceUsd ?? (typeof meta?.priceUsd === 'number' ? meta.priceUsd : null);
    const tracker = PT();
    const subProfile = K.profileForHost(safeLocationHostname());
    const delta = id && tracker?.getPriceDelta ? tracker.getPriceDelta(id, Date.now(), {preferUsd: subProfile === 'auto' || subProfile === 're'}) : null;
    const sig = sellerId && tracker?.getSellerSignal ? tracker.getSellerSignal(sellerId) : null;
    return {
      ad: {
        adId: id,
        sellerId,
        title: (card ? extractCardTitle(card, id) : '') || meta?.title || '',
        priceByn,
        priceUsd,
        isNegotiable: meta?.isNegotiable === true,
        condition: meta?.condition || 'unknown',
        photosCount: typeof meta?.photosCount === 'number' ? meta.photosCount : undefined,
        isCompany: meta?.companyAd === true || sig?.companyAd === true,
        subdomain: K.profileForHost(safeLocationHostname()),
        categoryId: meta?.categoryId || '',
        regionId: meta?.regionId || ''
      },
      context: {
        priceDropByn: delta && delta.direction === 'down' ? Math.abs(delta.delta) : 0,
        priceDropPct: delta && delta.direction === 'down' && delta.firstPrice > 0
          ? Math.round((Math.abs(delta.delta) / delta.firstPrice) * 100)
          : 0,
        isTrustedSeller: Boolean(sellerId && trustedIndex.has(sellerId)),
        registeredAt: sig?.registeredAt ?? null,
        isCompany: meta?.companyAd === true || sig?.companyAd === true,
        repostInfo: id ? (repostInfoByAd.get(id) || null) : null
      }
    };
  }

  function syncFeedMarketEval(comparable) {
    const me = globalThis.KufarPlusMarketEvalUI;
    if (!me || typeof me.syncFeed !== 'function') return;
    const cards = [];
    for (const [adId, slots] of cardsByAd) {
      for (const slot of slots) {
        if (!slot.isConnected || !isCardVisibleInFeed(slot) || slot.classList.contains('kp-shown-hidden-card')) continue;
        const entry = buildMarketEvalEntry(adId, slot);
        cards.push({adId, slot, ad: entry.ad, context: entry.context});
        break;
      }
    }
    me.syncFeed({
      enabled: settings.enabled,
      showDealScore: settings.showDealScore !== false,
      comparable,
      href: safeLocationHref(),
      hostname: safeLocationHostname(),
      statsBar: typeof document !== 'undefined' ? document.getElementById?.('kp-price-stats-bar') : null,
      cards,
      sendMessage: sendRuntimeMessage
    });
  }

  function updatePriceStatsBar() {
    if (typeof document === 'undefined' || !document.body) return null;
    const tracker = PT();
    const comparable = isComparableListingPage(safeLocationHref(), document);
    if (!tracker || !settings.enabled || !comparable) {
      removePriceStatsBar();
      syncFeedMarketEval(false);
      return null;
    }
    const {prices, firstSlot} = getVisibleCardPrices();
    const stats = tracker.computePriceStats(prices);
    let anySlot = firstSlot;
    if (!anySlot) {
      for (const slots of cardsByAd.values()) {
        for (const s of slots) { if (s.isConnected) { anySlot = s; break; } }
        if (anySlot) break;
      }
    }
    const container = anySlot?.parentElement;
    if (!container || !container.parentElement) {
      removePriceStatsBar();
      syncFeedMarketEval(comparable);
      return stats;
    }
    let bar = document.getElementById('kp-price-stats-bar');
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'kp-price-stats-bar';
      bar.className = 'kp-price-stats-bar';
      bar.setAttribute('data-kp-ui', '1');
      bar.setAttribute('role', 'status');
      bar.setAttribute('aria-live', 'polite');
    }
    if (bar.nextSibling !== container || bar.parentElement !== container.parentElement) {
      container.parentElement.insertBefore(bar, container);
    }
    const showDraft = settings.showPriceStatsBar !== false && stats.count >= 2 && stats.median !== null;
    if (!showDraft) {
      bar.classList.add('kp-stats-compact');
      bar.replaceChildren();
      syncFeedMarketEval(comparable);
      return stats;
    }
    bar.classList.remove('kp-stats-compact');
    const mk = (cls, label, value, unit = 'BYN') => {
      const chip = document.createElement('span');
      chip.className = `kp-stats-chip ${cls}`;
      chip.append(`${label}: `);
      const strong = document.createElement('strong');
      const displayVal = typeof value === 'number' && value >= 50 ? Math.round(value) : value;
      strong.textContent = `${formatBynValue(displayVal)} ${unit}`;
      chip.appendChild(strong);
      return chip;
    };
    const mkSep = () => {
      const s = document.createElement('span');
      s.className = 'kp-stats-sep';
      s.textContent = ' · ';
      return s;
    };
    const meta = document.createElement('span');
    meta.className = 'kp-stats-meta';
    meta.textContent = ` (по ${stats.count} ценам на странице)`;
    const draftWrap = document.createElement('span');
    draftWrap.className = 'kp-stats-draft-median';
    const parts = [mk('kp-stats-min', 'Мин', stats.min), mkSep(), mk('kp-stats-median', 'Медиана', stats.median)];

    if (safeLocationHostname().toLowerCase().startsWith('re.') && settings.showSubdomainMetrics !== false && typeof tracker.computeSqmPrice === 'function') {
      const sqmUsd = [];
      const sqmByn = [];
      for (const [adId, slots] of cardsByAd) {
        for (const slot of slots) {
          if (!slot.isConnected || !isCardVisibleInFeed(slot)) continue;
          const m = tracker.computeSqmPrice(extractDomSubdomainMeta(slot, adId), safeLocationHostname());
          if (m && typeof m.value === 'number' && m.value > 0) {
            if (m.currency === 'USD') sqmUsd.push(m.value);
            else if (m.currency === 'BYN') sqmByn.push(m.value);
          }
          break;
        }
      }
      const sqmList = sqmUsd.length >= 2 ? sqmUsd : (sqmByn.length >= 2 ? sqmByn : []);
      const sqmUnit = sqmUsd.length >= 2 ? '$/м²' : 'BYN/м²';
      if (sqmList.length >= 2) {
        const sqmStats = tracker.computePriceStats(sqmList);
        if (typeof sqmStats?.median === 'number' && sqmStats.median > 0) {
          parts.push(mkSep(), mk('kp-stats-sqm', 'Медиана за м²', Math.round(sqmStats.median), sqmUnit));
        }
      }
    }

    parts.push(meta);
    draftWrap.append(...parts);
    bar.replaceChildren(draftWrap);
    syncFeedMarketEval(comparable);
    return stats;
  }

  function onCardLinkClick(event) {
    const target = event?.target;
    if (!target || target.nodeType !== 1) return;
    if (target.closest?.('[data-kp-ui]')) return;
    const link = closestItemLink(target);
    if (!link) return;
    const id = idFromLink(link.getAttribute?.('href') || link.href || '');
    if (id) markAdSeen(id);
  }

  function markCurrentPageSeen() {
    const id = idFromLink(safeLocationHref());
    if (id) markAdSeen(id);
  }

  function renderCollapsedStrip(card, adId, owner, hiddenByAd, hiddenBySeller, filterMatch) {
    let strip = card.querySelector?.(':scope > .kp-collapsed-strip');
    if (!strip) {
      strip = document.createElement('div');
      strip.className = 'kp-collapsed-strip';
      strip.setAttribute('data-kp-ui', '1');
      card.appendChild(strip);
    }
    strip.replaceChildren();

    const sellerId = K.cleanId(owner?.id);
    const label = document.createElement('span');
    label.className = 'kp-collapsed-label';

    if (hiddenBySeller) {
      const seller = sellerIndex.get(sellerId);
      const sName = K.cleanSellerName(seller?.name || owner?.name, sellerId);
      label.textContent = sName ? `Скрыто: продавец ${sName}` : 'Скрыто: продавец в чёрном списке';
      label.title = seller?.note ? `Личная заметка: ${seller.note}` : label.textContent;
    } else if (hiddenByAd) {
      const adTitle = cleanAdTitle(hiddenAdIndex.get(adId)?.title || extractCardTitle(card, adId));
      label.textContent = adTitle ? `Объявление скрыто: ${adTitle}` : 'Объявление скрыто';
      label.title = label.textContent;
    } else if (filterMatch?.matched) {
      label.textContent = `Скрыто фильтром: ${filterMatch.label}`;
      label.title = label.textContent;
    } else {
      label.textContent = 'Объявление скрыто';
      label.title = label.textContent;
    }

    const controls = document.createElement('div');
    controls.className = 'kp-collapsed-controls';

    const peekBtn = actionButton(
      'Показать',
      () => {
        peekedAds.add(adId);
        applyCardState(card, adId);
        recomputeCounts();
        renderBadge();
      },
      'Временно показать объявление в этой вкладке',
      'kp-strip-btn kp-strip-peek'
    );
    controls.appendChild(peekBtn);

    if (hiddenByAd || hiddenBySeller) {
      const restoreBtn = actionButton(
        'Вернуть',
        () => restoreCard(adId, sellerId, hiddenByAd, hiddenBySeller),
        hiddenBySeller ? 'Разблокировать продавца и вернуть объявления' : 'Вернуть объявление в ленту',
        'kp-strip-btn kp-strip-restore'
      );
      controls.appendChild(restoreBtn);
    }

    strip.append(label, controls);
  }

  function renderBlockedMarker(card, owner, hiddenBySeller, hiddenByAd, filterMatch) {
    let marker = card.querySelector?.(':scope > .kp-blocked-marker');
    if (!marker) {
      marker = document.createElement('span');
      marker.className = 'kp-blocked-marker';
      marker.setAttribute('data-kp-ui', '1');
      card.appendChild(marker);
    }
    if (hiddenBySeller) {
      const seller = sellerIndex.get(owner?.id);
      marker.textContent = '⛔ Заблокированный продавец';
      marker.title = seller?.note ? `Личная заметка: ${seller.note}` : 'Объявление продавца из вашего чёрного списка';
    } else if (hiddenByAd) {
      marker.textContent = '🙈 Скрытое объявление';
      marker.title = 'Это объявление скрыто отдельно';
    } else if (filterMatch?.matched) {
      marker.textContent = `🔎 Фильтр: ${filterMatch.label}`;
      marker.title = `Скрыто фильтром: ${filterMatch.label}`;
    } else {
      marker.textContent = '🙈 Скрытое объявление';
      marker.title = 'Объявление скрыто';
    }
  }

  function applyCardState(card, adId) {
    if (!card || card.nodeType !== 1 || !adId) return false;
    const prevAdId = card.getAttribute?.('data-kp-ad-id') || '';
    if (prevAdId && prevAdId !== adId) invalidateCardCaches(card);
    const owner = ownerFromCard(card, adId);
    const sellerId = K.cleanId(owner?.id);

    card.classList.add('kp-card-wrapper');
    card.setAttribute('data-kp-card', '1');
    card.setAttribute('data-kp-ad-id', adId);
    card.setAttribute('data-kp-seller-id', sellerId);

    const hiddenByAd = isAdHidden(adId);
    const effectiveBlockedId = resolveBlockedSellerId(adId, sellerId);
    const hiddenBySeller = indexedAds.has(adId) || isBlocked(sellerId) || Boolean(effectiveBlockedId);
    const shadowCls = settings.enabled ? observeShadowResellerForCard(card, adId, owner) : null;
    const filterMatch = settings.enabled ? evaluateCardFilters(adId, card) : {matched: false};
    const hiddenByFilter = !!filterMatch.matched;
    const targetHidden = settings.enabled && (hiddenByAd || hiddenBySeller || hiddenByFilter);
    const hideReason = targetHidden ? (hiddenBySeller ? 'seller' : (hiddenByAd ? 'ad' : 'filter')) : '';
    setHideReason(card, hideReason);
    const revealedGlobal = targetHidden && (showHidden || settings.showHiddenCards === true);
    const peeked = targetHidden && !revealedGlobal && peekedAds.has(adId);

    if (!settings.enabled && hiddenBySeller) {
      card.classList.remove('kp-hidden-card', 'kp-collapsed-card');
      card.classList.add('kp-shown-hidden-card', 'kp-blocked-revealed');
      card.querySelector?.(':scope > .kp-collapsed-strip')?.remove();
      renderBlockedMarker(card, owner || {id: effectiveBlockedId}, true, false, {matched: false});
      card.querySelector?.(':scope > .kp-card-note-badge')?.remove();
      renderCardActions(card, adId, owner || {id: effectiveBlockedId}, false, hiddenByAd, true, true);
      clearPriceAndSeen(card);
      return false;
    }

    if (!targetHidden) {
      card.classList.remove('kp-hidden-card', 'kp-collapsed-card', 'kp-shown-hidden-card', 'kp-blocked-revealed');
      card.querySelector?.(':scope > .kp-collapsed-strip')?.remove();
      card.querySelector?.(':scope > .kp-blocked-marker')?.remove();
      renderNoteBadge(card, adId, owner);
      renderCardActions(card, adId, owner, false, false, false);
      applySeenAndPrice(card, adId);
      renderTrustedBadge(card, sellerId);
      renderSellerSignalBadge(card, adId, owner);
      renderSubdomainMetricBadge(card, adId);
      renderPlusWordBadge(card, adId);
      renderRepostBadge(card, adId, owner);
      renderShadowResellerBadge(card, adId, owner, shadowCls);
      return false;
    }

    if (revealedGlobal || peeked) {
      card.classList.remove('kp-hidden-card', 'kp-collapsed-card');
      card.classList.add('kp-shown-hidden-card', 'kp-blocked-revealed');
      card.querySelector?.(':scope > .kp-collapsed-strip')?.remove();
      renderBlockedMarker(card, owner, hiddenBySeller, hiddenByAd, filterMatch);
      renderNoteBadge(card, adId, owner);
      renderCardActions(card, adId, owner, peeked, hiddenByAd, hiddenBySeller);
      clearPriceAndSeen(card);
      return true;
    }

    if (settings.hiddenDisplayMode === 'collapse') {
      card.classList.remove('kp-hidden-card', 'kp-shown-hidden-card', 'kp-blocked-revealed');
      card.classList.add('kp-collapsed-card');
      card.querySelector?.(':scope > .kp-blocked-marker')?.remove();
      card.querySelector?.(':scope > .kp-card-note-badge')?.remove();
      card.querySelector?.(':scope > .kp-card-actions')?.remove();
      renderCollapsedStrip(card, adId, owner, hiddenByAd, hiddenBySeller, filterMatch);
      clearPriceAndSeen(card);
      return true;
    }

    // Default 'remove' mode
    card.classList.add('kp-hidden-card');
    card.classList.remove('kp-collapsed-card', 'kp-shown-hidden-card', 'kp-blocked-revealed');
    card.querySelector?.(':scope > .kp-collapsed-strip')?.remove();
    card.querySelector?.(':scope > .kp-blocked-marker')?.remove();
    card.querySelector?.(':scope > .kp-card-note-badge')?.remove();
    card.querySelector?.(':scope > .kp-card-actions')?.remove();
    clearPriceAndSeen(card);
    return true;
  }

  // ---------- Incremental & full DOM scanning ----------
  function registerCardSlot(adId, card) {
    let set = cardsByAd.get(adId);
    if (!set) {
      set = new Set();
      cardsByAd.set(adId, set);
    }
    set.add(card);
  }

  function scanRoot(root, seenCards = new Set()) {
    if (!root || root.nodeType !== 1) return;
    if (root.hasAttribute?.('data-kp-ui') || root.closest?.('[data-kp-ui]')) return;

    const currentItemPageId = idFromLink(safeLocationHref());
    const links = [];
    if (matchesItemLink(root)) links.push(root);
    else {
      const enclosingLink = closestItemLink(root);
      if (enclosingLink) links.push(enclosingLink);
    }
    const descendants = root.querySelectorAll?.(ITEM_LINK_SELECTOR);
    if (descendants) for (const a of descendants) links.push(a);

    for (const link of links) {
      if (link.closest?.('[data-kp-ui]')) continue;
      const adId = idFromLink(link.getAttribute?.('href') || link.href || '');
      if (!adId || adId === currentItemPageId) continue;
      const card = findCardSlot(link, adId);
      if (!card || card === document.body || card === document.documentElement) continue;
      if (seenCards.has(card)) continue;
      seenCards.add(card);
      registerCardSlot(adId, card);
      applyCardState(card, adId);
    }
  }

  function dispatchStats() {
    const visibleOnPage = Math.max(0, total - hidden);
    const detail = {
      totalOnPage: total,
      visibleOnPage,
      hiddenOnPage: hidden,
      hiddenBySeller: hiddenBySellerCount,
      hiddenByAd: hiddenByAdCount,
      hiddenByFilter: hiddenByFilterCount,
      totalBlockedSellers: settings.blockedSellers.length,
      totalHiddenAds: settings.hiddenAds.length,
      totalNotes: settings.sellerNotes.length + settings.adNotes.length,
      settings: {
        enabled: settings.enabled,
        showHiddenCards: settings.showHiddenCards,
        hiddenDisplayMode: settings.hiddenDisplayMode,
        siteTheme: settings.siteTheme
      }
    };
    try {
      globalThis.__kpLastStats = detail;
      if (typeof window !== 'undefined') {
        window.__kpLastStats = detail;
        if (typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
          window.dispatchEvent(new CustomEvent('kp:stats-updated', {detail}));
        }
      }
    } catch { /* ignore */ }
    return detail;
  }

  function handleQuickToggle(patch) {
    if (!patch || typeof patch !== 'object') return false;
    const cleanPatch = {};
    if (typeof patch.enabled === 'boolean') cleanPatch.enabled = patch.enabled;
    if (typeof patch.showHiddenCards === 'boolean') cleanPatch.showHiddenCards = patch.showHiddenCards;
    if (patch.hiddenDisplayMode === 'remove' || patch.hiddenDisplayMode === 'collapse') {
      cleanPatch.hiddenDisplayMode = patch.hiddenDisplayMode;
    }
    if (['light', 'dark', 'system'].includes(patch.siteTheme)) {
      cleanPatch.siteTheme = patch.siteTheme;
    }
    if (!Object.keys(cleanPatch).length) return false;

    applySettings({...settings, ...cleanPatch});
    applyKnownCards();
    updateSettings(s => Object.assign(s, cleanPatch));
    return true;
  }

  function recomputeCounts() {
    let resultTotal = 0;
    let resultHidden = 0;
    let bySeller = 0;
    let byAd = 0;
    let byFilter = 0;
    for (const [adId, slots] of cardsByAd) {
      let hasConnected = false;
      let anyHidden = false;
      let sellerHit = false;
      let adHit = false;
      let filterHit = false;
      for (const slot of slots) {
        if (!slot.isConnected) {
          slots.delete(slot);
          continue;
        }
        hasConnected = true;
        const reason = settings.enabled ? getHideReason(slot) : '';
        if (reason) {
          anyHidden = true;
          if (reason === 'seller') sellerHit = true;
          else if (reason === 'ad') adHit = true;
          else if (reason === 'filter') filterHit = true;
        }
      }
      if (!hasConnected) {
        cardsByAd.delete(adId);
        continue;
      }
      resultTotal++;
      if (anyHidden) {
        resultHidden++;
        if (sellerHit) bySeller++;
        else if (adHit) byAd++;
        else if (filterHit) byFilter++;
      }
    }
    total = resultTotal;
    hidden = resultHidden;
    hiddenBySellerCount = bySeller;
    hiddenByAdCount = byAd;
    hiddenByFilterCount = byFilter;
    dispatchStats();
    applyPromoAdFilter();
    updatePriceStatsBar();
  }

  async function refreshIndex(force = false) {
    const ids = settings.blockedSellers.map(s => s.id).sort();
    const key = ids.join('|');
    if (!force && key === currentIndexKey) return;
    currentIndexKey = key;
    indexedAds = new Set();
    blockedOwnerByAd.clear();
    indexError = '';
    const epoch = ++indexEpoch;
    if (!ids.length) {
      indexPending = false;
      scheduleFullRender();
      return;
    }
    indexPending = true;
    renderBadge();
    try {
      const reply = await globalThis.chrome?.runtime?.sendMessage?.({type: 'KP_FETCH_BLOCKED_ADS', sellers: ids, force});
      if (epoch !== indexEpoch) return;
      if (reply?.ok && Array.isArray(reply.adIds)) {
        indexedAds = new Set(reply.adIds.map(String));
        if (reply.adOwners && typeof reply.adOwners === 'object') {
          for (const [adId, sid] of Object.entries(reply.adOwners)) {
            const cleanSid = K.cleanId(sid);
            if (adId && cleanSid) blockedOwnerByAd.set(String(adId), cleanSid);
          }
        }
        if (reply.incomplete) indexError = `Не все объявления продавцов удалось проверить (${reply.incomplete}).`;
      } else if (reply) {
        indexError = reply.error || 'Не удалось проверить объявления продавцов';
      }
    } catch (error) {
      if (epoch === indexEpoch) indexError = String(error?.message || error);
    } finally {
      if (epoch === indexEpoch) {
        indexPending = false;
        scheduleFullRender();
      }
    }
  }

  function clampStatusBadgePos(badge, rawX, rawY) {
    const margin = 8;
    const vw = (typeof document !== 'undefined' && document.documentElement?.clientWidth) || (typeof window !== 'undefined' ? window.innerWidth : 1280) || 1280;
    const vh = (typeof window !== 'undefined' ? window.innerHeight : 720) || 720;
    const rect = typeof badge?.getBoundingClientRect === 'function' ? badge.getBoundingClientRect() : null;
    const bw = rect && rect.width > 0 ? rect.width : 220;
    const bh = rect && rect.height > 0 ? rect.height : 36;
    const maxX = Math.max(margin, vw - bw - margin);
    const maxY = Math.max(margin, vh - bh - margin);
    const x = Math.round(Math.min(maxX, Math.max(margin, Number(rawX) || margin)));
    const y = Math.round(Math.min(maxY, Math.max(margin, Number(rawY) || margin)));
    return {x, y};
  }

  function applyStatusBadgePos(badge, pos) {
    if (!badge || !pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y)) return;
    const clamped = clampStatusBadgePos(badge, pos.x, pos.y);
    statusBadgePos = clamped;
    if (badge.style) {
      badge.style.left = `${clamped.x}px`;
      badge.style.top = `${clamped.y}px`;
      badge.style.right = 'auto';
      badge.style.bottom = 'auto';
    }
  }

  function persistStatusBadgePos(pos) {
    try {
      globalThis.chrome?.storage?.local?.set?.({[STATUS_POS_KEY]: {x: pos.x, y: pos.y}});
    } catch { /* ignore */ }
  }

  function loadStatusBadgePos() {
    try {
      const getFn = globalThis.chrome?.storage?.local?.get;
      if (typeof getFn !== 'function') return;
      getFn.call(globalThis.chrome.storage.local, STATUS_POS_KEY, res => {
        void globalThis.chrome?.runtime?.lastError;
        const p = res?.[STATUS_POS_KEY];
        if (p && typeof p === 'object' && Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.y))) {
          statusBadgePos = {x: Number(p.x), y: Number(p.y)};
          const badge = typeof document !== 'undefined' ? document.getElementById?.('kp-blacklist-status') : null;
          if (badge) applyStatusBadgePos(badge, statusBadgePos);
        }
      });
    } catch { /* ignore */ }
  }

  function attachStatusBadgeDrag(badge) {
    if (!badge || badge.__kpDragAttached) return;
    badge.__kpDragAttached = true;
    let dragging = false;
    let pointerId = null;
    let offsetX = 0;
    let offsetY = 0;

    badge.addEventListener('pointerdown', event => {
      if (event.button !== undefined && event.button !== 0) return;
      if (event.target?.closest?.('button')) return;
      const rect = typeof badge.getBoundingClientRect === 'function' ? badge.getBoundingClientRect() : {left: 0, top: 0};
      dragging = true;
      pointerId = event.pointerId;
      offsetX = (Number(event.clientX) || 0) - (rect.left || 0);
      offsetY = (Number(event.clientY) || 0) - (rect.top || 0);
      try { badge.setPointerCapture?.(pointerId); } catch { /* ignore */ }
      event.preventDefault?.();
    });

    badge.addEventListener('pointermove', event => {
      if (!dragging || (pointerId !== null && event.pointerId !== pointerId)) return;
      const next = clampStatusBadgePos(badge, (Number(event.clientX) || 0) - offsetX, (Number(event.clientY) || 0) - offsetY);
      applyStatusBadgePos(badge, next);
    });

    const finishDrag = event => {
      if (!dragging || (pointerId !== null && event?.pointerId !== undefined && event.pointerId !== pointerId)) return;
      dragging = false;
      try { badge.releasePointerCapture?.(pointerId); } catch { /* ignore */ }
      pointerId = null;
      if (statusBadgePos) persistStatusBadgePos(statusBadgePos);
    };
    badge.addEventListener('pointerup', finishDrag);
    badge.addEventListener('pointercancel', finishDrag);
  }

  function renderBadge() {
    if (typeof document === 'undefined' || !document.body) return;
    let badge = document.getElementById('kp-blacklist-status');
    const hasRules = settings.blockedSellers.length > 0 || settings.hiddenAds.length > 0 || hasActiveFilters();
    if (!settings.enabled || !hasRules || (!hidden && !indexError && !indexPending)) {
      badge?.remove();
      return;
    }
    if (!badge) {
      badge = document.createElement('div');
      badge.id = 'kp-blacklist-status';
      badge.setAttribute('data-kp-ui', '1');
      document.body.appendChild(badge);
      attachStatusBadgeDrag(badge);
    }
    badge.replaceChildren();
    const grip = document.createElement('span');
    grip.className = 'kp-status-grip';
    grip.setAttribute('aria-hidden', 'true');
    grip.textContent = '⋮⋮';
    badge.appendChild(grip);

    const revealedAll = showHidden || settings.showHiddenCards === true;
    const label = document.createElement('span');
    label.textContent = indexPending
      ? 'Kufar+ · проверяем продавцов…'
      : (revealedAll ? `Kufar+ · выделено ${hidden}` : `Kufar+ · скрыто ${hidden}`);
    badge.appendChild(label);
    if (indexError) {
      const warning = document.createElement('span');
      warning.textContent = ' ⚠';
      warning.title = indexError;
      badge.appendChild(warning);
    }
    if (hidden) {
      const toggle = actionButton(
        revealedAll ? 'Снова скрыть' : 'Показать скрытые',
        () => {
          if (revealedAll) {
            showHidden = false;
            if (settings.showHiddenCards) {
              updateSettings(s => { s.showHiddenCards = false; });
              return;
            }
          } else {
            showHidden = true;
          }
          scheduleFullRender();
        }
      );
      badge.appendChild(toggle);
    }
    if (statusBadgePos) applyStatusBadgePos(badge, statusBadgePos);
  }

  function detailOwnerFromDOM() {
    if (detailOwner?.id) return detailOwner;
    const id = idFromLink(safeLocationHref());
    if (id && ownerByAd.has(id)) return ownerByAd.get(id);
    if (typeof document === 'undefined') return null;
    for (const a of document.querySelectorAll?.('a[href*="/user/"],a[href*="atid="]') || []) {
      const found = K.sellerIdFromUrl(a.href || a.getAttribute?.('href') || '');
      if (found && (a.textContent || '').length < 160) {
        return {id: found, name: K.cleanSellerName(a.textContent, found), profileUrl: K.sellerProfileUrl(found, a.href)};
      }
    }
    return null;
  }

  function renderDetailSnapshotButton(currentAdId, isRemovedPage) {
    if (typeof document === 'undefined' || !document.body || typeof document.createElement !== 'function') return;
    let btn = document.getElementById('kp-detail-snapshot-btn');
    if (!settings.enabled || !currentAdId || isRemovedPage) {
      btn?.remove();
      return;
    }
    const hasSnap = savedSnapshotIds.has(currentAdId);
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.id = 'kp-detail-snapshot-btn';
      btn.setAttribute('data-kp-ui', '1');
      btn.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        saveAdSnapshot({fromDetailPage: true});
      });
      document.body.appendChild(btn);
    }
    btn.className = hasSnap ? 'kp-detail-snapshot-btn kp-has-snapshot' : 'kp-detail-snapshot-btn';
    btn.textContent = hasSnap ? '★ Обновить слепок' : '★ Сохранить слепок';
    btn.title = hasSnap
      ? 'Обновить сохранённый слепок этого объявления'
      : 'Сохранить офлайн-слепок объявления (текст, фото и цену)';
  }

  function renderInactiveSnapshotNote(currentAdId, isRemovedPage) {
    if (typeof document === 'undefined' || !document.body || typeof document.createElement !== 'function') return;
    let note = document.getElementById('kp-inactive-snapshot-note');
    if (!settings.enabled || !currentAdId || !isRemovedPage) {
      note?.remove();
      return;
    }
    if (!note) {
      note = document.createElement('div');
      note.id = 'kp-inactive-snapshot-note';
      note.className = 'kp-inactive-snapshot-note';
      note.setAttribute('data-kp-ui', '1');
      const h1 = document.querySelector?.('h1');
      if (h1 && h1.parentElement) h1.parentElement.insertBefore(note, h1.nextSibling || null);
      else document.body.appendChild(note);
    }
    note.textContent = savedSnapshotIds.has(currentAdId)
      ? 'Объявление снято с публикации — у вас уже сохранён его слепок в Kufar+'
      : INACTIVE_SNAPSHOT_MSG;
  }

  const DETAIL_REG_LINE_RE = /(?:на\s+(?:куфаре?|kufar)(?:\s+с)?|зарегистрирован[а-яё]*|дата\s+регистрации)\s*[:—–-]?\s*([^|\n•·]{2,60})/i;
  const DETAIL_ACTIVE_ADS_RES = [
    /(?:активн[а-яё]*\s+объявлен[а-яё]*|объявлен[а-яё]*\s+(?:продавца|автора|пользователя)|все\s+объявления(?:\s+(?:продавца|автора|пользователя))?)\s*[:(]?\s*(\d{1,6})/i,
    /(\d{1,6})\s+(?:активн[а-яё]*\s+)?объявлен(?:ие|ия|ий)(?:\s+(?:продавца|автора|пользователя))?/i,
    /активн[а-яё]*\s*\((\d{1,6})\)/i
  ];
  const DETAIL_COMPANY_TEXT_RE = /^(?:компания|магазин|интернет-магазин|юридическое\s+лицо)$/i;

  function extractDetailSellerSignal(doc = (typeof document !== 'undefined' ? document : null), explicitUrl = safeLocationHref()) {
    if (!doc) return null;
    let pathname = '';
    let search = '';
    try {
      const u = new URL(String(explicitUrl || safeLocationHref()), 'https://www.kufar.by/');
      if (!isKufarHostname(u.hostname)) return null;
      pathname = u.pathname;
      search = u.search;
    } catch { return null; }

    const profileMatch = pathname.match(/^\/(?:user|users|seller|sellers|profile|profiles|account|accounts)\/([a-z\d:_-]{2,120})(?:\/|$)/i);
    const currentAdId = idFromLink(explicitUrl);
    const atid = /^\/l(?:\/|$)/i.test(pathname) ? K.cleanId(new URLSearchParams(search).get('atid')) : '';
    const isProfilePage = !!(profileMatch || atid);
    const isItemPage = !!currentAdId;
    if (!isProfilePage && !isItemPage) return null;
    if (isItemPage && detectRemovedAdPage(doc)) return null;

    let sellerId = profileMatch ? K.cleanId(profileMatch[1]) : (atid || '');
    const patch = {};

    // 1. Passive #__NEXT_DATA__ extraction (zero extra requests)
    if (isItemPage) {
      const adNode = findAdNodeInNextData(doc, currentAdId);
      if (adNode) {
        if (!sellerId) sellerId = K.cleanId(ownerFromData(adNode)?.id);
        const sig = extractSellerSignalFromJsonNode(adNode, true);
        if (typeof sig.companyAd === 'boolean') patch.companyAd = sig.companyAd;
        if (typeof sig.registeredAt === 'number') patch.registeredAt = sig.registeredAt;
        if (typeof sig.activeAdsCount === 'number') patch.activeAdsCount = sig.activeAdsCount;
        if (typeof sig.rating === 'number') patch.rating = sig.rating;
        if (typeof sig.reviewsCount === 'number') patch.reviewsCount = sig.reviewsCount;
      }
      if (!sellerId && doc === document && explicitUrl === safeLocationHref()) {
        sellerId = K.cleanId(detailOwnerFromDOM()?.id);
      }
      if (!sellerId && ownerByAd.has(currentAdId)) {
        sellerId = K.cleanId(ownerByAd.get(currentAdId)?.id);
      }
      if (!sellerId) {
        const links = doc.querySelectorAll?.('a[href*="/user/"],a[href*="atid="]') || [];
        for (const a of links) {
          if (a.closest?.('[data-kp-ui]') || a.closest?.('[data-kp-card="1"]')) continue;
          const found = K.sellerIdFromUrl(a.href || a.getAttribute?.('href') || '');
          if (found) { sellerId = found; break; }
        }
      }
    } else if (isProfilePage) {
      const script = doc.getElementById?.('__NEXT_DATA__');
      if (script?.textContent) {
        try {
          const data = JSON.parse(script.textContent);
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
            const o = ownerFromData(node);
            const matchesSeller = (o && o.id === sellerId) || K.cleanId(node.id) === sellerId;
            if (matchesSeller) {
              const sig = extractSellerSignalFromJsonNode(node, false);
              if (patch.companyAd === undefined && typeof sig.companyAd === 'boolean') patch.companyAd = sig.companyAd;
              if (patch.registeredAt === undefined && typeof sig.registeredAt === 'number') patch.registeredAt = sig.registeredAt;
              if (patch.activeAdsCount === undefined && typeof sig.activeAdsCount === 'number') patch.activeAdsCount = sig.activeAdsCount;
              if (patch.rating === undefined && typeof sig.rating === 'number') patch.rating = sig.rating;
              if (patch.reviewsCount === undefined && typeof sig.reviewsCount === 'number') patch.reviewsCount = sig.reviewsCount;
            }
            for (const [k, v] of Object.entries(node)) {
              if (v && typeof v === 'object' && !['images', 'photos', 'image', 'parameters', 'ad_parameters', 'translations'].includes(k)) {
                stack.push(v);
              }
            }
          }
        } catch { /* ignore */ }
      }
    }

    // 2. Semantic DOM extraction (zero hashed CSS classes; skips [data-kp-ui] and feed cards [data-kp-card="1"])
    const root = doc.body || doc.documentElement;
    if (root && root.nodeType === 1) {
      const stack = [root];
      let guard = 0;
      while (stack.length && guard++ < 800) {
        const el = stack.pop();
        if (!el || el.nodeType !== 1) continue;
        if (el.hasAttribute?.('data-kp-ui')) continue;
        if (el.getAttribute?.('data-kp-card') === '1') continue;
        if (el.tagName === 'SCRIPT' || el.tagName === 'STYLE') continue;

        if (!sellerId && el.tagName === 'A') {
          const href = el.getAttribute?.('href') || el.href || '';
          const found = K.sellerIdFromUrl(href);
          if (found) sellerId = found;
        }
        if (patch.companyAd === undefined) {
          const tid = String(el.getAttribute?.('data-testid') || '');
          if (el.getAttribute?.('data-company-ad') === 'true' || /company/i.test(tid)) {
            patch.companyAd = true;
          }
        }

        const kids = el.children;
        const isLeaf = !kids || !kids.length;
        if (!isLeaf) {
          for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
        }

        const rawText = String(el.textContent || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
        if (!rawText || rawText.length > 400) continue;

        if (patch.companyAd === undefined && isLeaf && rawText.length <= 24 && DETAIL_COMPANY_TEXT_RE.test(rawText)) {
          patch.companyAd = true;
        }
        if (patch.registeredAt === undefined) {
          const regMatch = rawText.match(DETAIL_REG_LINE_RE);
          if (regMatch) {
            const ts = parseSignalTimestamp(regMatch[1]);
            if (ts !== undefined) patch.registeredAt = ts;
          }
        }
        if (patch.activeAdsCount === undefined) {
          for (const re of DETAIL_ACTIVE_ADS_RES) {
            const m = rawText.match(re);
            if (m) {
              const cnt = parseSignalAdsCount(m[1]);
              if (cnt !== undefined) { patch.activeAdsCount = cnt; break; }
            }
          }
        }
      }
    }

    if (root && root.nodeType === 1) {
      const domRating = extractDomRatingAndReviews(root, true);
      if (patch.rating === undefined && typeof domRating.rating === 'number') patch.rating = domRating.rating;
      if (patch.reviewsCount === undefined && typeof domRating.reviewsCount === 'number') patch.reviewsCount = domRating.reviewsCount;
    }

    const hasPatch =
      typeof patch.companyAd === 'boolean' ||
      typeof patch.registeredAt === 'number' ||
      typeof patch.activeAdsCount === 'number' ||
      typeof patch.rating === 'number' ||
      typeof patch.reviewsCount === 'number';

    if (sellerId && hasPatch) {
      recordSellerSignal(sellerId, patch);
    }

    const tracker = PT();
    const isTrusted = Boolean(sellerId && trustedIndex.has(sellerId));
    const cached = sellerId ? tracker?.getSellerSignal?.(sellerId) : null;
    const mergedSignal = cached || (hasPatch ? {
      companyAd: typeof patch.companyAd === 'boolean' ? patch.companyAd : null,
      registeredAt: typeof patch.registeredAt === 'number' ? patch.registeredAt : null,
      activeAdsCount: typeof patch.activeAdsCount === 'number' ? patch.activeAdsCount : null,
      rating: typeof patch.rating === 'number' ? patch.rating : null,
      reviewsCount: typeof patch.reviewsCount === 'number' ? patch.reviewsCount : null,
      updatedAt: Date.now()
    } : null);

    if (!sellerId && !mergedSignal && !isTrusted) return null;
    const classification = tracker?.classifySellerSignal
      ? tracker.classifySellerSignal(mergedSignal, Date.now(), {isTrusted})
      : null;
    return {
      sellerId: sellerId || '',
      companyAd: mergedSignal ? mergedSignal.companyAd : null,
      registeredAt: mergedSignal ? mergedSignal.registeredAt : null,
      activeAdsCount: mergedSignal ? mergedSignal.activeAdsCount : null,
      rating: mergedSignal ? (mergedSignal.rating ?? null) : null,
      reviewsCount: mergedSignal ? (mergedSignal.reviewsCount ?? null) : null,
      level: classification ? classification.level : null,
      levelLabel: classification ? classification.levelLabel : '',
      label: classification ? classification.label : '',
      reasons: classification ? classification.reasons : [],
      title: classification ? classification.title : '',
      signal: mergedSignal,
      classification
    };
  }

  function renderDetailSellerSignal(isRemovedPage = false, panelHost = null) {
    if (typeof document === 'undefined' || !document.body || typeof document.createElement !== 'function') return;
    let badge = document.getElementById('kp-detail-seller-signal');
    if (!settings.enabled || settings.showSellerSignal === false || isRemovedPage) {
      badge?.remove();
      return;
    }
    const res = extractDetailSellerSignal(document, safeLocationHref());
    const clsRaw = res?.classification;
    if (!clsRaw) {
      badge?.remove();
      return;
    }
    const detailSellerId = K.cleanId(res?.sellerId);
    const trustedPhone = detailSellerId && trustedIndex.has(detailSellerId)
      ? cleanPhoneValue(trustedIndex.get(detailSellerId)?.phone || phoneBySeller.get(detailSellerId))
      : '';
    const detailReasons = Array.isArray(clsRaw.reasons) ? [...clsRaw.reasons] : [];
    if (trustedPhone) detailReasons.push(`Телефон: ${trustedPhone}`);
    const cls = trustedPhone
      ? {...clsRaw, reasons: detailReasons, title: `${clsRaw.levelLabel}: ${detailReasons.join(' · ')}`}
      : clsRaw;
    if (!badge) {
      badge = document.createElement('span');
      badge.id = 'kp-detail-seller-signal';
      badge.setAttribute('data-kp-ui', '1');
    }
    const host = panelHost || document.getElementById('kp-profile-action');
    if (host && host.nodeType === 1) {
      const firstChild = host.children ? host.children[0] : host.firstChild;
      if (badge.parentElement !== host || firstChild !== badge) {
        host.insertBefore(badge, firstChild || null);
      }
    } else if (badge.parentElement !== document.body) {
      document.body.appendChild(badge);
    }
    badge.className = `kp-seller-signal kp-detail-seller-signal kp-signal-${cls.level}`;
    badge.removeAttribute('title');
    badge.setAttribute('aria-label', cls.title);
    const labelEl = document.createElement('span');
    labelEl.className = 'kp-seller-signal-label';
    labelEl.textContent = cls.label;
    badge.replaceChildren(labelEl, buildTrustTooltip(cls, 'kp-detail-trust-tooltip'));
  }

  function extractDetailImageUrl(doc, currentAdId) {
    if (!doc) return '';
    const ogImg = doc.querySelector?.('meta[property="og:image"]')?.getAttribute?.('content') || '';
    let imageUrl = isSafeKufarImageUrl(ogImg);
    if (!imageUrl && currentAdId) {
      const adNode = findAdNodeInNextData(doc, currentAdId);
      if (adNode) imageUrl = extractSsrImageUrl(adNode);
    }
    if (!imageUrl) {
      const scope = doc.querySelector?.('main,article') || doc.body;
      if (scope) imageUrl = extractCardImageUrl(scope);
    }
    return imageUrl;
  }

  function renderPageAction() {
    if (typeof document === 'undefined' || !document.body || typeof document.createElement !== 'function') return;
    const profile = safePathname().match(/^\/user\/([a-z\d:_-]{2,120})(?:\/|$)/i);
    const currentAdId = idFromLink(safeLocationHref());
    const isItem = !!currentAdId;
    const isRemovedPage = isItem && detectRemovedAdPage(document);

    if (isItem && isRemovedPage && savedSnapshotIds.has(currentAdId) && !markedRemovedInSession.has(currentAdId)) {
      markedRemovedInSession.add(currentAdId);
      sendRuntimeMessage({type: 'KP_SNAPSHOT_MARK_REMOVED', adId: currentAdId});
    }
    renderDetailSnapshotButton(currentAdId, isRemovedPage);
    renderInactiveSnapshotNote(currentAdId, isRemovedPage);

    const owner = profile
      ? {id: profile[1], name: K.findProfileName(document, profile[1]), profileUrl: K.sellerProfileUrl(profile[1], safeLocationHref())}
      : (isItem && !isRemovedPage ? detailOwnerFromDOM() : null);
    if (owner?.id) captureDetailPhone(owner.id);
    let panel = document.getElementById('kp-profile-action');
    if (!settings.enabled || (!owner?.id && (!currentAdId || isRemovedPage))) {
      panel?.remove();
      document.getElementById?.('kp-item-repost-banner')?.remove();
      document.getElementById?.('kp-detail-word-match')?.remove();
      document.getElementById?.('kp-missing-info-widget')?.remove();
      lastMissingWidgetSig = '';
      lastWordMatchBannerSig = '';
      globalThis.KufarPlusMarketEvalUI?.syncItemWidget?.({enabled: false, showDealScore: false, isItem: false, isRemovedPage});
      renderDetailSellerSignal(isRemovedPage, null);
      return;
    }
    const blocked = owner?.id ? isBlocked(owner.id) : false;
    const hasNote = !!((owner?.id && noteIndexes.getSellerNote(owner.id)) || (currentAdId && noteIndexes.getAdNote(currentAdId)));
    if (!panel) {
      panel = document.createElement('div');
      panel.id = 'kp-profile-action';
      panel.setAttribute('data-kp-ui', '1');
      document.body.appendChild(panel);
    }
    panel.replaceChildren();
    panel.appendChild(actionButton(
      hasNote ? 'Заметка ✓' : 'Заметка',
      () => {
        const cleanDetailTitle = isItem
          ? cleanAdTitle(
              adMetaByAd.get(currentAdId)?.title ||
              document.querySelector?.('h1')?.textContent ||
              String(document.title || '').replace(/\s*[|—–-]\s*(?:куфар|kufar).*$/i, '')
            )
          : '';
        openNoteModal({
          adId: currentAdId || '',
          sellerId: owner?.id || '',
          sellerName: owner?.name || '',
          title: cleanDetailTitle,
          url: isItem ? safeLocationHref() : '',
          initialTab: profile ? 'seller' : (currentAdId ? 'ad' : 'seller')
        });
      },
      hasNote ? 'Изменить личную заметку' : 'Добавить личную заметку без блокировки',
      hasNote ? 'kp-action kp-btn-note kp-has-note' : 'kp-action kp-btn-note'
    ));
    if (owner?.id) {
      const trusted = trustedIndex.has(owner.id);
      const trustBtn = actionButton(
        trusted ? 'Убрать из надёжных' : '✓ В надёжные',
        () => toggleTrustedSeller(owner),
        trusted ? 'Убрать продавца из списка надёжных' : 'Отметить продавца как надёжного: его объявления не будут скрываться фильтрами',
        trusted ? 'kp-action kp-profile-trust-btn is-trusted' : 'kp-action kp-profile-trust-btn'
      );
      trustBtn.id = 'kp-profile-trust-btn';
      panel.appendChild(trustBtn);
    }
    if (owner?.id) {
      panel.appendChild(actionButton(blocked ? 'Разблокировать продавца' : 'В чёрный список', () => {
        if (blocked) {
          const name = K.cleanSellerName(owner.name, owner.id) || 'этого продавца';
          const noteHint = noteIndexes.getSellerNote(owner.id)
            ? '\n\nВаша личная заметка о продавце сохранится.'
            : '';
          if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
            if (!window.confirm(`Удалить ${name} из чёрного списка?\n\nЕго объявления снова будут показываться.${noteHint}`)) return;
          }
          unblockSeller(owner.id);
        } else {
          blockSeller(owner);
        }
      }));
    }
    renderDetailSellerSignal(isRemovedPage, panel);
    let detailEntry = null;
    let detailRepostRes = null;
    let detailImageUrl = '';
    if (isItem && !isRemovedPage) {
      detailEntry = buildMarketEvalEntry(currentAdId, null);
      if (!detailEntry.ad.sellerId && owner?.id) detailEntry.ad.sellerId = K.cleanId(owner.id);
      if (!detailEntry.ad.title) detailEntry.ad.title = cleanAdTitle(document.querySelector?.('h1')?.textContent || document.title || '');
      if (detailEntry.ad.priceByn === null && document.body) {
        const domP = parseDomBynPrice(document.body);
        if (typeof domP === 'number') detailEntry.ad.priceByn = domP;
      }
      if ((detailEntry.ad.priceUsd === null || detailEntry.ad.priceUsd === undefined) && document.body) {
        const bodyTxt = collectCardCleanText(document.body).slice(0, 6000);
        const mUsd = bodyTxt.match(DOM_USD_PRICE_RE);
        const rawUsd = mUsd ? (mUsd[1] || mUsd[2] || '') : '';
        if (rawUsd) {
          const valUsd = Number(rawUsd.replace(/[\s\u00a0]/g, ''));
          if (Number.isFinite(valUsd) && valUsd > 0) detailEntry.ad.priceUsd = valUsd;
        }
      }
      const meta = adMetaByAd.get(String(currentAdId));
      const detailAdNode = findAdNodeInNextData(document, currentAdId);
      const detailDesc = extractDetailDescription(document, currentAdId, detailAdNode);
      if (detailDesc) rememberSeenDescription(currentAdId, detailDesc);
      detailEntry.ad.description = detailDesc || meta?.description || '';
      detailEntry.ad.paramsText = extractDetailParamsText(document, detailAdNode);
      detailEntry.ad.noBargain = extractDetailNoBargain(document, detailAdNode, detailEntry.ad.paramsText);
      detailEntry.context.noBargain = detailEntry.ad.noBargain;
      detailEntry.context.paramsText = detailEntry.ad.paramsText;
      detailImageUrl = meta?.imageUrl || extractDetailImageUrl(document, currentAdId);
      const rd = RD();
      if (settings.enabled && settings.showRepostBadge !== false && rd && detailEntry.ad.sellerId) {
        detailRepostRes = rd.observeAndDetect({
          ...detailEntry.ad,
          imageUrl: detailImageUrl
        });
        if (detailRepostRes) setBoundedMap(repostInfoByAd, String(currentAdId), detailRepostRes);
        else repostInfoByAd.delete(String(currentAdId));
        detailEntry.context.repostInfo = detailRepostRes || null;
      }
    }
    const me = globalThis.KufarPlusMarketEvalUI;
    if (me && typeof me.syncItemWidget === 'function') {
      if (detailEntry) {
        me.syncItemWidget({
          enabled: settings.enabled,
          showDealScore: settings.showDealScore !== false,
          isItem: true,
          isRemovedPage: false,
          href: safeLocationHref(),
          hostname: safeLocationHostname(),
          ad: detailEntry.ad,
          context: detailEntry.context,
          imageUrl: detailImageUrl,
          anchorEl: document.querySelector?.('h1') || panel,
          sendMessage: sendRuntimeMessage,
          onBargainAdvice: (bargainAdId) => {
            if (String(bargainAdId) === String(currentAdId) && idFromLink(safeLocationHref()) === String(currentAdId)) {
              const anc = document.getElementById('kp-detail-word-match') ||
                document.getElementById('kp-item-repost-banner') ||
                document.getElementById('kp-item-market-widget') ||
                document.querySelector?.('h1') ||
                panel;
              renderDetailMissingInfoWidget(currentAdId, false, anc, detailEntry);
            }
          }
        });
      } else {
        me.syncItemWidget({enabled: false, showDealScore: false, isItem: false, isRemovedPage});
      }
    }
    renderDetailRepostBanner(
      currentAdId,
      isRemovedPage,
      document.getElementById('kp-item-market-widget') || document.querySelector?.('h1') || panel,
      detailEntry,
      owner,
      detailRepostRes
    );
    const detailWidgetAnchor = document.getElementById('kp-item-repost-banner') ||
      document.getElementById('kp-item-market-widget') ||
      document.querySelector?.('h1') ||
      panel;
    renderDetailShadowResellerBadge(currentAdId, isRemovedPage, panel, detailEntry, owner);
    renderDetailWordMatchBanner(currentAdId, isRemovedPage, detailWidgetAnchor, detailEntry, owner);
    const missingAnchor = document.getElementById('kp-detail-word-match') || detailWidgetAnchor;
    renderDetailMissingInfoWidget(currentAdId, isRemovedPage, missingAnchor, detailEntry);
  }

  function renderDetailRepostBanner(currentAdId, isRemovedPage, anchorEl, detailEntry = null, owner = null, precomputedRes = undefined) {
    if (typeof document === 'undefined' || !document.body) return;
    const rd = RD();
    let banner = document.getElementById('kp-item-repost-banner');
    if (!settings.enabled || settings.showRepostBadge === false || !currentAdId || isRemovedPage || !rd) {
      banner?.remove();
      return;
    }
    const entry = detailEntry || buildMarketEvalEntry(currentAdId, null);
    const sellerId = K.cleanId(entry.ad.sellerId || owner?.id);
    if (!sellerId) { banner?.remove(); return; }
    const title = entry.ad.title || cleanAdTitle(document.querySelector?.('h1')?.textContent || document.title || '');
    const meta = adMetaByAd.get(String(currentAdId));
    const res = precomputedRes !== undefined
      ? precomputedRes
      : rd.observeAndDetect({
          ...entry.ad,
          sellerId,
          title,
          imageUrl: meta?.imageUrl || extractDetailImageUrl(document, currentAdId)
        });
    if (res) setBoundedMap(repostInfoByAd, String(currentAdId), res);
    if (!res?.isRepost) { banner?.remove(); return; }
    if (!banner) {
      banner = document.createElement('div');
      banner.id = 'kp-item-repost-banner';
      banner.setAttribute('data-kp-ui', '1');
      if (anchorEl && anchorEl.parentElement) anchorEl.parentElement.insertBefore(banner, anchorEl.nextSibling || null);
      else document.body.appendChild(banner);
    }
    banner.className = 'kp-repost-banner';
    if (res.snapshotResurrected) {
      banner.classList.add('kp-repost-resurrected');
      linkResurrectedSnapshotOnce(res, currentAdId, safeLocationHref(), entry.ad.priceByn, entry.ad.priceUsd);
    }
    banner.textContent = res.bannerText;
    banner.title = res.tooltipText;
  }

  let lastWordMatchBannerSig = '';

  function renderDetailShadowResellerBadge(currentAdId, isRemovedPage, panelHost, detailEntry = null, owner = null) {
    if (typeof document === 'undefined' || !panelHost || panelHost.nodeType !== 1) return;
    panelHost.querySelector?.('#kp-detail-shadow-reseller')?.remove();
    const showHistory = settings.showRepostBadge !== false || settings.showSellerSignal !== false;
    const sr = SR();
    if (!settings.enabled || !showHistory || !currentAdId || isRemovedPage || !sr) return;
    const sellerId = K.cleanId(detailEntry?.ad?.sellerId || owner?.id);
    if (!sellerId || detailEntry?.ad?.isCompany === true) return;
    const cls = sr.observe({
      adId: currentAdId,
      sellerId,
      title: detailEntry?.ad?.title || '',
      categoryId: detailEntry?.ad?.categoryId || '',
      subdomain: K.profileForHost(safeLocationHostname()),
      isCompany: false,
      isTrustedSeller: trustedIndex.has(sellerId)
    });
    if (!cls?.isShadowReseller) return;
    const badge = document.createElement('span');
    badge.id = 'kp-detail-shadow-reseller';
    badge.className = 'kp-shadow-reseller-badge';
    badge.setAttribute('data-kp-ui', '1');
    badge.textContent = cls.badgeText;
    badge.title = cls.tooltipText;
    panelHost.appendChild(badge);
  }

  function renderDetailWordMatchBanner(currentAdId, isRemovedPage, anchorEl, detailEntry = null, owner = null) {
    if (typeof document === 'undefined' || !document.body) return;
    let banner = document.getElementById('kp-detail-word-match');
    if (!settings.enabled || !currentAdId || isRemovedPage) {
      banner?.remove();
      lastWordMatchBannerSig = '';
      return;
    }
    const filters = activeFilters();
    const minusWords = Array.isArray(filters.minusWords) ? filters.minusWords : [];
    const plusWords = Array.isArray(filters.plusWords) ? filters.plusWords : [];
    if (!minusWords.length && !plusWords.length) {
      banner?.remove();
      lastWordMatchBannerSig = '';
      return;
    }
    const sellerId = K.cleanId(detailEntry?.ad?.sellerId || owner?.id || ownerByAd.get(String(currentAdId))?.id);
    const isTrusted = Boolean(sellerId && trustedIndex.has(sellerId));
    const haystack = `${detailEntry?.ad?.description || seenDescByAd.get(String(currentAdId)) || ''} ${detailEntry?.ad?.paramsText || ''}`.trim();
    if (!haystack) {
      banner?.remove();
      lastWordMatchBannerSig = '';
      return;
    }
    const matchFn = (h, w) => (typeof K.matchesMinusWord === 'function'
      ? K.matchesMinusWord(h, w)
      : K.normalize(h).includes(K.normalize(w)));

    let kind = '';
    let matchedWord = '';
    if (!isTrusted && minusWords.length) {
      for (let i = 0; i < minusWords.length; i++) {
        const w = minusWords[i];
        if (w && matchFn(haystack, w)) { kind = 'minus'; matchedWord = w; break; }
      }
    }
    if (!kind && plusWords.length) {
      for (let i = 0; i < plusWords.length; i++) {
        const w = plusWords[i];
        if (w && matchFn(haystack, w)) { kind = 'plus'; matchedWord = w; break; }
      }
    }
    if (!kind || !matchedWord) {
      banner?.remove();
      lastWordMatchBannerSig = '';
      return;
    }
    const sig = `${currentAdId}|${kind}|${matchedWord}`;
    if (sig === lastWordMatchBannerSig && banner && banner.isConnected) return;
    lastWordMatchBannerSig = sig;
    if (!banner) {
      banner = document.createElement('div');
      banner.id = 'kp-detail-word-match';
      banner.setAttribute('data-kp-ui', '1');
      if (anchorEl && anchorEl.parentElement) anchorEl.parentElement.insertBefore(banner, anchorEl.nextSibling || null);
      else document.body.appendChild(banner);
    }
    banner.className = kind === 'minus'
      ? 'kp-detail-word-match kp-detail-word-minus'
      : 'kp-detail-word-match kp-detail-word-plus';
    banner.textContent = kind === 'minus'
      ? `⚠ В описании найдено минус-слово: «${matchedWord}»`
      : `★ В описании найдено плюс-слово: «${matchedWord}»`;
  }

  function copyTextToClipboard(text) {
    const str = String(text || '');
    if (!str) return Promise.resolve(false);
    try {
      if (globalThis.navigator?.clipboard?.writeText) {
        return globalThis.navigator.clipboard.writeText(str).then(() => true, () => fallbackCopyText(str));
      }
    } catch { /* fallback below */ }
    return Promise.resolve(fallbackCopyText(str));
  }

  function fallbackCopyText(str) {
    if (typeof document === 'undefined' || !document.body) return false;
    try {
      const ta = document.createElement('textarea');
      ta.value = str;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
      ta.remove();
      return Boolean(ok);
    } catch {
      return false;
    }
  }

  const DETAIL_NO_BARGAIN_RE = /(?:^|[^а-яa-z0-9])без\s+торг[ауе]?(?:$|[^а-яa-z0-9])/i;

  function extractDetailParamsText(doc, adNode) {
    const parts = [];
    if (adNode && Array.isArray(adNode.ad_parameters)) {
      for (let i = 0; i < adNode.ad_parameters.length; i++) {
        const p = adNode.ad_parameters[i];
        if (!p || typeof p !== 'object') continue;
        const lbl = p.pl || p.p || '';
        const val = Array.isArray(p.vl) ? p.vl.join(' ') : (p.vl || p.v || '');
        if (lbl || val) parts.push(`${lbl} ${val}`.trim());
      }
    }
    if (!parts.length && doc) {
      for (const el of doc.querySelectorAll?.('[data-testid*="param"],dl') || []) {
        if (el.closest?.('[data-kp-ui]')) continue;
        const t = String(el.textContent || '').replace(/\s+/g, ' ').trim();
        if (t) parts.push(t.slice(0, 600));
        if (parts.length >= 6) break;
      }
    }
    if (!parts.length && doc) {
      for (const heading of doc.querySelectorAll?.('h2,h3,h4') || []) {
        if (heading.closest?.('[data-kp-ui]')) continue;
        const hText = String(heading.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
        if (hText !== 'характеристики' && hText !== 'параметры') continue;
        let sibling = heading.nextElementSibling;
        if (!sibling && heading.parentElement) sibling = heading.parentElement.nextElementSibling;
        while (sibling && parts.length < 4) {
          if (!sibling.closest?.('[data-kp-ui]') && !sibling.hasAttribute?.('data-kp-ui')) {
            const t = String(sibling.textContent || '').replace(/\s+/g, ' ').trim();
            if (t) parts.push(t.slice(0, 1200));
          }
          sibling = sibling.nextElementSibling;
        }
        if (parts.length) break;
      }
    }
    return parts.join(' ').slice(0, 2000);
  }

  function extractDetailNoBargain(doc, adNode, paramsText = '') {
    if (adNode && (adNode.bargain === false || adNode.no_bargain === true || adNode.noBargain === true)) {
      return true;
    }
    if (paramsText && DETAIL_NO_BARGAIN_RE.test(String(paramsText).toLowerCase())) {
      return true;
    }
    if (doc?.body) {
      const bodyTxt = collectCardCleanText(doc.body).slice(0, 6000).toLowerCase();
      if (DETAIL_NO_BARGAIN_RE.test(bodyTxt)) return true;
    }
    return false;
  }

  const missingInfoSelectionByAd = new Map();
  let lastMissingWidgetSig = '';

  function getMissingInfoState(adId, missingItems) {
    const key = String(adId || '');
    let state = missingInfoSelectionByAd.get(key);
    if (!state) {
      state = {
        selectedIds: new Set((Array.isArray(missingItems) ? missingItems : []).slice(0, 4).map(m => m.id)),
        includeBargain: false
      };
      missingInfoSelectionByAd.set(key, state);
      while (missingInfoSelectionByAd.size > 40) {
        const oldest = missingInfoSelectionByAd.keys().next().value;
        if (oldest === undefined) break;
        missingInfoSelectionByAd.delete(oldest);
      }
    }
    return state;
  }

  function renderDetailMissingInfoWidget(currentAdId, isRemovedPage, anchorEl, detailEntry = null) {
    if (typeof document === 'undefined' || !document.body) return;
    const mi = MI();
    let widget = document.getElementById('kp-missing-info-widget');
    const showHistory = settings.showRepostBadge !== false || settings.showSellerSignal !== false;
    if (!settings.enabled || !showHistory || !currentAdId || isRemovedPage || !mi) {
      lastMissingWidgetSig = '';
      widget?.remove();
      return;
    }
    const adNode = findAdNodeInNextData(document, currentAdId);
    const description = extractDetailDescription(document, currentAdId, adNode);
    const paramsText = extractDetailParamsText(document, adNode);
    const analysis = mi.analyzeMissingInfo({
      title: detailEntry?.ad?.title || cleanAdTitle(document.querySelector?.('h1')?.textContent || document.title || ''),
      description,
      paramsText,
      subdomain: K.profileForHost(safeLocationHostname()),
      url: safeLocationHref(),
      isCompany: detailEntry?.ad?.isCompany === true,
      condition: detailEntry?.ad?.condition || 'unknown'
    });
    if (!analysis || !Array.isArray(analysis.missing) || !analysis.missing.length) {
      lastMissingWidgetSig = '';
      widget?.remove();
      return;
    }
    const bargainAdvice = globalThis.KufarPlusMarketEvalUI?.getLatestBargainAdvice?.(currentAdId) || null;
    const hasBargainTarget = Boolean(bargainAdvice && typeof bargainAdvice.targetHigh === 'number' && bargainAdvice.targetHigh > 0);
    const miSig = [
      currentAdId,
      analysis.category,
      analysis.missing.map(m => m.id).join(','),
      hasBargainTarget ? `${bargainAdvice.targetHigh}:${bargainAdvice.currency}` : 'nobargain'
    ].join('||');
    if (widget && lastMissingWidgetSig === miSig) {
      return;
    }
    if (!widget) {
      widget = document.createElement('section');
      widget.id = 'kp-missing-info-widget';
      widget.className = 'kp-missing-widget';
      widget.setAttribute('data-kp-ui', '1');
      if (anchorEl && anchorEl.parentElement) anchorEl.parentElement.insertBefore(widget, anchorEl.nextSibling || null);
      else document.body.appendChild(widget);
    }
    lastMissingWidgetSig = miSig;
    widget.replaceChildren();

    const state = getMissingInfoState(currentAdId, analysis.missing);

    const head = document.createElement('div');
    head.className = 'kp-mi-head';
    const titleEl = document.createElement('span');
    titleEl.className = 'kp-mi-title';
    titleEl.textContent = 'О чём продавец не написал';
    const catEl = document.createElement('span');
    catEl.className = 'kp-mi-cat';
    catEl.textContent = analysis.categoryLabel;
    head.append(titleEl, catEl);

    const list = document.createElement('div');
    list.className = 'kp-mi-list kp-mi-chips';

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.id = 'kp-mi-copy-btn';
    copyBtn.className = 'kp-mi-copy-btn';
    copyBtn.setAttribute('data-kp-ui', '1');

    const buildCurrentMessage = () => {
      if (typeof mi.buildMissingInfoMessage === 'function') {
        return mi.buildMissingInfoMessage(analysis.missing, {
          selectedIds: state.selectedIds,
          bargainOffer: hasBargainTarget
            ? { include: state.includeBargain, price: bargainAdvice.targetHigh, currency: bargainAdvice.currency }
            : null
        });
      }
      return analysis.messageText;
    };

    const syncCopyButton = () => {
      const msg = buildCurrentMessage();
      const selectedCount = analysis.missing.filter(m => state.selectedIds.has(m.id)).length;
      copyBtn.disabled = !msg;
      copyBtn.classList.remove('kp-mi-copied');
      if (selectedCount > 0) {
        copyBtn.textContent = `📋 Скопировать вопросы (${selectedCount})`;
      } else if (hasBargainTarget && state.includeBargain) {
        copyBtn.textContent = '📋 Скопировать сообщение';
      } else {
        copyBtn.textContent = '📋 Выберите вопросы для чата';
      }
    };

    for (let i = 0; i < analysis.missing.length; i++) {
      const item = analysis.missing[i];
      const isSelected = state.selectedIds.has(item.id);
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = isSelected ? 'kp-mi-chip kp-mi-chip-active' : 'kp-mi-chip kp-mi-chip-off';
      chip.setAttribute('data-kp-ui', '1');
      chip.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
      chip.textContent = item.label;
      chip.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        if (state.selectedIds.has(item.id)) state.selectedIds.delete(item.id);
        else state.selectedIds.add(item.id);
        const nowActive = state.selectedIds.has(item.id);
        chip.className = nowActive ? 'kp-mi-chip kp-mi-chip-active' : 'kp-mi-chip kp-mi-chip-off';
        chip.setAttribute('aria-pressed', nowActive ? 'true' : 'false');
        syncCopyButton();
      });
      list.appendChild(chip);
    }

    let bargainRow = null;
    if (hasBargainTarget) {
      bargainRow = document.createElement('label');
      bargainRow.className = 'kp-mi-bargain-toggle';
      bargainRow.setAttribute('data-kp-ui', '1');
      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.id = 'kp-mi-bargain-check';
      chk.checked = state.includeBargain === true;
      chk.addEventListener('change', () => {
        state.includeBargain = chk.checked === true;
        syncCopyButton();
      });
      const bUnit = bargainAdvice.currency === 'USD' ? '$' : 'Б';
      const lblSpan = document.createElement('span');
      lblSpan.textContent = `Добавить ориентир торга (${formatBynValue(bargainAdvice.targetHigh)} ${bUnit})`;
      bargainRow.append(chk, lblSpan);
    }

    syncCopyButton();

    copyBtn.addEventListener('click', async e => {
      e.preventDefault();
      e.stopPropagation();
      const msg = buildCurrentMessage();
      if (!msg) return;
      const ok = await copyTextToClipboard(msg);
      if (ok) {
        copyBtn.classList.add('kp-mi-copied');
        copyBtn.textContent = '✓ Скопировано!';
        setTimeout(() => {
          syncCopyButton();
        }, 2200);
      }
    });

    widget.append(head, list);
    if (bargainRow) widget.appendChild(bargainRow);
    widget.appendChild(copyBtn);
  }

  function captureName() {
    if (typeof document === 'undefined') return;
    const profile = safePathname().match(/^\/user\/([a-z\d:_-]{2,120})(?:\/|$)/i);
    const owner = profile ? {id: profile[1], name: K.findProfileName(document, profile[1])} : detailOwnerFromDOM();
    const id = owner?.id;
    const name = K.cleanSellerName(owner?.name, id);
    if (!id || !name || pendingNames.has(id)) return;
    const current = sellerIndex.get(id);
    if (!current || current.name === name || current.nameSource === 'manual') return;
    pendingNames.add(id);
    updateSettings(s => {
      const entry = s.blockedSellers.find(x => x.id === id);
      if (entry && entry.nameSource !== 'manual') {
        entry.name = name;
        entry.nameSource = 'auto';
      }
    }).finally(() => pendingNames.delete(id));
  }

  const UTILITY_ACCOUNT_PAGE_RE = /^\/account\/(?:messaging|settings|orders|payments)(?:\/|$)/i;
  let listingEngineStarted = false;
  let listingObserver = null;
  let listingObserverActive = false;

  function isUtilityAccountPagePath(pathnameOrUrl = safePathname()) {
    let p = String(pathnameOrUrl || '');
    if (/^https?:\/\//i.test(p)) {
      try { p = new URL(p).pathname; } catch { /* keep p */ }
    }
    return UTILITY_ACCOUNT_PAGE_RE.test(p);
  }

  function syncUtilityObserverState(pathnameOrUrl = safePathname()) {
    if (typeof MutationObserver !== 'function' || typeof document === 'undefined' || !document.body) return;
    if (!listingObserver) {
      listingObserver = new MutationObserver(records => {
        let shouldSchedule = false;
        for (const r of records) {
          if (isOwnMutation(r)) continue;
          const targetEl = r.target?.nodeType === 1 ? r.target : r.target?.parentElement;
          const mutatedCard = targetEl?.closest?.('[data-kp-card="1"]');
          if (mutatedCard) {
            invalidateCardCaches(mutatedCard);
            pendingRoots.add(mutatedCard);
            shouldSchedule = true;
          }
          if (r.addedNodes && r.addedNodes.length) {
            for (const n of r.addedNodes) {
              if (n && n.nodeType === 1 && !n.hasAttribute?.('data-kp-ui') && !n.closest?.('[data-kp-ui]')) {
                pendingRoots.add(n);
                shouldSchedule = true;
              }
            }
          }
          if (r.removedNodes && r.removedNodes.length) {
            for (const n of r.removedNodes) {
              if (n && n.nodeType === 1 && !n.hasAttribute?.('data-kp-ui')) {
                removedNodesSeen = true;
                shouldSchedule = true;
                break;
              }
            }
          }
        }
        if (shouldSchedule) scheduleRender(DEBOUNCE_MS);
      });
    }
    if (isUtilityAccountPagePath(pathnameOrUrl)) {
      if (listingObserverActive) {
        listingObserver.disconnect();
        listingObserverActive = false;
      }
    } else if (!listingObserverActive) {
      listingObserver.observe(document.body, {childList: true, subtree: true, characterData: true});
      listingObserverActive = true;
    }
  }

  async function ensureListingEngineStarted(pathnameOrUrl = safePathname()) {
    if (listingEngineStarted || isUtilityAccountPagePath(pathnameOrUrl)) return;
    listingEngineStarted = true;
    try { await PT()?.load(); } catch { /* ignore */ }
    try { await RD()?.load(); } catch { /* ignore */ }
    try { await SR()?.load(); } catch { /* ignore */ }
    try { await loadSeenDescriptions(); } catch { /* ignore */ }
    sendRuntimeMessage({type: 'KP_SNAPSHOT_REPOST_SEEDS'}).then(reply => {
      if (reply?.ok && Array.isArray(reply.seeds) && reply.seeds.length) {
        if (RD()?.seedFromSnapshots?.(reply.seeds) > 0) {
          applyKnownCards();
          renderPageAction();
        }
      }
    });
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('pagehide', () => {
        RD()?.flush?.();
        SR()?.flush?.();
        flushSeenDescriptions();
      });
    }
    fullScanNeeded = true;
    scheduleRender(25);
  }

  function handleNavigation(nextUrl = safeLocationHref()) {
    if (nextUrl === urlSeen && !fullScanNeeded) return;
    urlSeen = nextUrl;
    lastSSR = null;
    detailOwner = null;
    showHidden = false;
    peekedAds.clear();
    cardsByAd.clear();
    fullScanNeeded = true;
    if (typeof document !== 'undefined') {
      document.getElementById?.('kp-profile-action')?.remove();
      document.getElementById?.('kp-detail-snapshot-btn')?.remove();
      document.getElementById?.('kp-inactive-snapshot-note')?.remove();
      document.getElementById?.('kp-detail-seller-signal')?.remove();
      document.getElementById?.('kp-item-repost-banner')?.remove();
      document.getElementById?.('kp-detail-word-match')?.remove();
      document.getElementById?.('kp-missing-info-widget')?.remove();
      lastMissingWidgetSig = '';
      lastWordMatchBannerSig = '';
      globalThis.KufarPlusMarketEvalUI?.onRouteChange?.(sendRuntimeMessage);
    }
    removePriceStatsBar();
    syncUtilityObserverState(nextUrl);
    if (!isUtilityAccountPagePath(nextUrl)) {
      ensureListingEngineStarted(nextUrl);
    }
    markCurrentPageSeen();
    scheduleRender(25);
  }

  function deduplicateRoots(roots) {
    const connected = roots.filter(r => r && r.nodeType === 1 && r.isConnected);
    if (connected.length <= 1) return connected;
    const rootSet = new Set(connected);
    return connected.filter(node => {
      let p = node.parentElement;
      while (p) {
        if (rootSet.has(p)) return false;
        p = p.parentElement;
      }
      return true;
    });
  }

  function render() {
    clearTimeout(renderTimer);
    renderTimer = null;
    if (typeof document === 'undefined' || !document.body) return;

    const nowHref = safeLocationHref();
    if (urlSeen !== nowHref) {
      urlSeen = nowHref;
      lastSSR = null;
      detailOwner = null;
      showHidden = false;
      peekedAds.clear();
      cardsByAd.clear();
      fullScanNeeded = true;
      document.getElementById?.('kp-profile-action')?.remove();
      document.getElementById?.('kp-detail-snapshot-btn')?.remove();
      document.getElementById?.('kp-inactive-snapshot-note')?.remove();
      document.getElementById?.('kp-detail-seller-signal')?.remove();
      document.getElementById?.('kp-item-repost-banner')?.remove();
      document.getElementById?.('kp-detail-word-match')?.remove();
      document.getElementById?.('kp-missing-info-widget')?.remove();
      lastMissingWidgetSig = '';
      lastWordMatchBannerSig = '';
      globalThis.KufarPlusMarketEvalUI?.onRouteChange?.(sendRuntimeMessage);
      syncUtilityObserverState();
      if (!isUtilityAccountPagePath()) ensureListingEngineStarted();
    }

    indexSSR();

    if (fullScanNeeded) {
      fullScanNeeded = false;
      removedNodesSeen = false;
      pendingRoots.clear();
      cardsByAd.clear();
      scanRoot(document.body, new Set());
      captureName();
      refreshIndex();
      recomputeCounts();
      renderPageAction();
      renderBadge();
      return;
    }

    if (pendingRoots.size > 0) {
      const roots = deduplicateRoots([...pendingRoots]);
      pendingRoots.clear();
      const seenCards = new Set();
      for (const root of roots) scanRoot(root, seenCards);
      captureName();
      renderPageAction();
    }

    if (removedNodesSeen || pendingRoots.size === 0) {
      removedNodesSeen = false;
      recomputeCounts();
      renderBadge();
    }
  }

  function scheduleRender(delay = DEBOUNCE_MS) {
    if (!renderTimer) renderTimer = setTimeout(render, delay);
  }

  function scheduleFullRender() {
    fullScanNeeded = true;
    scheduleRender(DEBOUNCE_MS);
  }

  function isOwnMutation(record) {
    const targetEl = record.target?.nodeType === 1 ? record.target : record.target?.parentElement;
    if (targetEl && (targetEl.hasAttribute?.('data-kp-ui') || targetEl.closest?.('[data-kp-ui]'))) {
      return true;
    }
    const added = record.addedNodes ? [...record.addedNodes] : [];
    const removed = record.removedNodes ? [...record.removedNodes] : [];
    if (added.length && added.every(n => n.nodeType === 1 && n.hasAttribute?.('data-kp-ui'))) return true;
    if (removed.length && removed.every(n => n.nodeType === 1 && n.hasAttribute?.('data-kp-ui'))) return true;
    return false;
  }

  // ---------- MAIN <-> ISOLATED postMessage listener ----------
  function isTrustedOrigin(origin) {
    const curOrigin = safeLocationOrigin();
    if (curOrigin) return origin === curOrigin;
    return !origin || origin === 'null';
  }

  function onWindowMessage(event) {
    if (!event) return;
    const win = typeof window !== 'undefined' ? window : globalThis;
    if (event.source !== win && event.source !== globalThis) return;
    if (!isTrustedOrigin(event.origin)) return;
    const data = event.data;
    if (!data || typeof data !== 'object') return;

    if (data.__kp === MSG_DATA) {
      if (Array.isArray(data.records) && data.records.length) ingestInterceptorRecords(data.records);
      if (Array.isArray(data.sellerSignals) && data.sellerSignals.length) ingestSellerSignals(data.sellerSignals);
    } else if (data.__kp === MSG_NAV) {
      let navUrl = safeLocationHref();
      if (typeof data.url === 'string' && data.url) {
        const curOrigin = safeLocationOrigin();
        if (curOrigin) {
          try {
            const parsedNav = new URL(data.url, curOrigin);
            if (parsedNav.origin === curOrigin && parsedNav.pathname === safePathname()) {
              navUrl = parsedNav.href;
            }
          } catch { /* fall back to safeLocationHref() */ }
        } else {
          navUrl = data.url;
        }
      }
      handleNavigation(navUrl);
    }
  }

  function requestInterceptorCache() {
    try {
      const win = typeof window !== 'undefined' ? window : globalThis;
      const origin = safeLocationOrigin() || '*';
      win.postMessage?.({__kp: MSG_REQUEST_CACHE, requestId: 'kp-init'}, origin);
    } catch { /* ignore */ }
  }

  async function start() {
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('message', onWindowMessage);
      window.addEventListener('popstate', () => handleNavigation());
      window.addEventListener('pageshow', () => scheduleFullRender());
      window.addEventListener('resize', () => {
        const badge = typeof document !== 'undefined' ? document.getElementById?.('kp-blacklist-status') : null;
        if (badge && statusBadgePos) applyStatusBadgePos(badge, statusBadgePos);
      });
    } else if (typeof globalThis.addEventListener === 'function') {
      globalThis.addEventListener('message', onWindowMessage);
    }

    requestInterceptorCache();

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('click', onCardLinkClick, true);
      document.addEventListener('auxclick', onCardLinkClick, true);
    }
    await ensureListingEngineStarted();
    loadStatusBadgePos();
    loadSnapshotIds();
    markCurrentPageSeen();

    try {
      applySettings(await K.loadSettings());
    } catch (error) {
      console.warn('[Kufar+] Unable to load settings', error);
    }

    fullScanNeeded = true;
    render();

    K.watchSettings(next => {
      applySettings(next);
      scheduleFullRender();
    });

    globalThis.chrome?.runtime?.onMessage?.addListener?.((msg, sender, send) => {
      if (msg?.type === 'KP_CAPTURE_CURRENT_SNAPSHOT') {
        saveAdSnapshot({fromDetailPage: true})
          .then(res => send(res))
          .catch(err => send({ok: false, error: String(err?.message || 'Не удалось сохранить слепок')}));
        return true;
      }
      if (msg?.type === 'KP_GET_PAGE_CONTEXT') {
        const href = safeLocationHref();
        const adId = idFromLink(href);
        const profile = safePathname().match(/^\/(?:user|users|seller|sellers|profile|profiles|account|accounts)\/([a-z\d:_-]{2,120})(?:\/|$)/i);
        const owner = profile
          ? {id: profile[1], name: K.findProfileName(document, profile[1]), profileUrl: K.sellerProfileUrl(profile[1], href)}
          : (adId ? detailOwnerFromDOM() : null);
        const sellerId = K.cleanId(owner?.id);
        const sellerName = sellerId ? (K.cleanSellerName(owner?.name || adMetaByAd.get(adId)?.sellerName, sellerId) || '') : '';
        const title = adId
          ? cleanAdTitle(adMetaByAd.get(adId)?.title || (typeof document !== 'undefined' ? String(document.title || '').replace(/\s*[—–|-]\s*(?:куфар|kufar).*$/i, '') : ''))
          : '';
        send({
          ok: true,
          adId: adId || '',
          title,
          sellerId: sellerId || '',
          sellerName,
          profileUrl: sellerId ? K.sellerProfileUrl(sellerId, owner?.profileUrl || href) : ''
        });
        return false;
      }
      if (msg?.type === 'KP_ADD_MINUS_WORD') {
        send(handleAddMinusWord(msg.word, msg.profile));
        return false;
      }
      if (!['KP_PING', 'KP_APPLY_NOW'].includes(msg?.type)) return false;
      if (msg.type === 'KP_APPLY_NOW') {
        K.loadSettings().then(next => {
          applySettings(next);
          fullScanNeeded = true;
          render();
        }).catch(() => scheduleFullRender());
      }
      send({
        ok: true,
        isList: /^\/l(?:\/|$)/.test(safePathname()) || isComparableListingPage(safeLocationHref(), document),
        isItem: !!idFromLink(safeLocationHref()),
        total,
        totalOnPage: total,
        visibleOnPage: Math.max(0, total - hidden),
        hidden,
        hiddenByFilter: hiddenByFilterCount,
        hiddenBySeller: hiddenBySellerCount,
        hiddenByAd: hiddenByAdCount,
        indexPending,
        indexError
      });
      return false;
    });

    syncUtilityObserverState();
  }

  // Optional test export hook for Node vm unit tests
  try {
    if (globalThis.__KP_CONTENT_TEST_EXPORT__) {
      const api = Object.freeze({
        idFromLink,
        findCardSlot,
        extractCardTitle,
        evaluateCardFilters,
        evaluateCardPlusWords,
        rememberSeenDescription,
        flushSeenDescriptions,
        loadSeenDescriptions,
        renderDetailWordMatchBanner,
        applyPromoAdFilter,
        extractDomSubdomainMeta,
        isComparableListingPage,
        updatePriceStatsBar,
        getVisibleCardPrices,
        handleNavigation,
        isUtilityAccountPagePath,
        ensureListingEngineStarted,
        syncUtilityObserverState,
        markAdSeen,
        toggleTrustedSeller,
        handleAddMinusWord,
        getSessionHiddenCountForSeller,
        extractDetailSnapshotData,
        extractDetailSellerSignal,
        detectRemovedAdPage,
        saveAdSnapshot,
        applyCardState,
        applySettings,
        isBlocked,
        isAdHidden,
        isOwnMutation,
        ingestInterceptorRecords,
        ingestSellerSignals,
        onWindowMessage,
        hideAd,
        unhideAd,
        blockSeller,
        unblockSeller,
        dismissUndoToast,
        openNoteModal,
        closeNoteModal,
        saveNote,
        deleteNote,
        dispatchStats,
        handleQuickToggle,
        renderNow: () => { fullScanNeeded = true; render(); },
        scanSubtree: root => { scanRoot(root, new Set()); recomputeCounts(); renderBadge(); },
        getState: () => ({
          settings,
          total,
          hidden,
          hiddenBySeller: hiddenBySellerCount,
          hiddenByAd: hiddenByAdCount,
          hiddenByFilter: hiddenByFilterCount,
          ownerByAd,
          adMetaByAd,
          cardsByAd,
          peekedAds,
          savedSnapshotIds,
          seenDescByAd,
          pendingRoots
        })
      });
      if (typeof globalThis.__KP_CONTENT_TEST_EXPORT__ === 'function') {
        globalThis.__KP_CONTENT_TEST_EXPORT__(api);
      } else if (typeof globalThis.__KP_CONTENT_TEST_EXPORT__ === 'object') {
        Object.assign(globalThis.__KP_CONTENT_TEST_EXPORT__, api);
      } else {
        globalThis.__KP_CONTENT_TEST_EXPORT__ = api;
      }
    }
  } catch { /* ignore */ }

  if (!globalThis.__KP_CONTENT_NO_AUTOSTART__ && typeof document !== 'undefined') {
    start();
  }
})();
