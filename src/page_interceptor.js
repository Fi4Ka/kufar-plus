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
  const ITEM_PATH_RE = /\/(?:item|vi)\/(?:[^/?#]+\/)*(\d{4,16})(?:[/?#]|$)/;
  const USER_PATH_RE = /^\/(?:user|users|seller|sellers|profile|profiles|account|accounts)\/([a-z\d:_-]{2,120})(?:\/|$)/i;
  const STATIC_ASSET_RE = /\.(?:png|jpe?g|webp|gif|svg|ico|woff2?|ttf|eot|css|js|mjs|map|mp4|webm|mp3|pdf)(?:$|[?#])/i;
  const JSON_URL_HINT_RE = /\.json(?:$|[?#])|\/_next\/data\/|\/api\/|\/ads-search\/|\/items-search\/|\/search-api\/|rendered-paginated/i;
  const MIN_REG_TS = 946684800000; // 2000-01-01T00:00:00Z

  const SELLER_REG_KEYS = [
    'registration_date', 'registrationDate',
    'registered_at', 'registeredAt',
    'member_since', 'memberSince',
    'seller_registered_at', 'sellerRegisteredAt',
    'account_registered_at', 'accountRegisteredAt'
  ];

  const CREATED_DATE_KEYS = [
    'created_at', 'createdAt',
    'date_created', 'dateCreated'
  ];

  const ACTIVE_ADS_KEYS = [
    'active_ads_count', 'activeAdsCount',
    'ads_count', 'adsCount',
    'listings_count', 'listingsCount',
    'total_ads', 'totalAds',
    'ad_count', 'adCount'
  ];

  const RATING_KEYS = [
    'rating', 'average_rating', 'averageRating', 'avg_rating', 'avgRating',
    'seller_rating', 'sellerRating', 'reviews_rating', 'reviewsRating',
    'score', 'stars'
  ];

  const REVIEWS_COUNT_KEYS = [
    'reviews_count', 'reviewsCount', 'review_count', 'reviewCount',
    'feedback_count', 'feedbackCount', 'ratings_count', 'ratingsCount',
    'total_reviews', 'totalReviews'
  ];

  const MONTH_STEMS = [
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

  const OWNER_ID_KEYS = [
    'account_id', 'accountId',
    'seller_account_id', 'sellerAccountId',
    'seller_id', 'sellerId',
    'user_id', 'userId',
    'owner_id', 'ownerId',
    'author_id', 'authorId',
    'account_uuid', 'accountUuid',
    'user_uuid', 'userUuid'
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
    if (typeof usd === 'number' && Number.isFinite(usd) && usd > 0) {
      out.priceUsd = usd;
    }

    if (textNegotiable || (explicitZeroOrEmpty && noPositiveByn && noPositiveUsd && !hasPositiveTextPrice)) {
      out.isNegotiable = true;
    }
    return out;
  }

  function isTruthyPaidValue(v) {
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

  function extractVipFromNode(node) {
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
      // Explicitly ignore halva / installment fields; only promo/VIP placement flags count.
      const vipKeys = ['vip', 'polepos', 'ribbons', 'highlight', 'top', 'promoted', 'premium'];
      for (let i = 0; i < vipKeys.length; i++) {
        if (isTruthyPaidValue(ps[vipKeys[i]])) return true;
      }
    }
    return undefined;
  }

  function parseNumericParam(raw, allowFloat) {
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

  function safeLocationHostname() {
    try {
      const u = new URL(safeLocationHref(), 'https://www.kufar.by/');
      return String(u.hostname || '').toLowerCase();
    } catch {
      return '';
    }
  }

  function extractSubdomainMetaFromNode(node) {
    if (!node || typeof node !== 'object') return {};
    const out = {};
    const curYear = new Date().getFullYear();
    const host = safeLocationHostname();
    const isAutoHost = host === 'auto.kufar.by' || host.endsWith('.auto.kufar.by') || host.startsWith('auto.');
    const isReHost = host === 're.kufar.by' || host.endsWith('.re.kufar.by') || host.startsWith('re.');

    const applyArea = raw => {
      if (isAutoHost || out.areaSqm !== undefined) return;
      const n = parseNumericParam(raw, true);
      if (typeof n === 'number' && n >= 8 && n <= 2000) out.areaSqm = Math.round(n * 100) / 100;
    };
    const applyYear = raw => {
      if (out.carYear !== undefined) return;
      const n = parseNumericParam(raw, false);
      if (typeof n === 'number' && n >= 1970 && n <= curYear) out.carYear = Math.floor(n);
    };
    const applyMileage = raw => {
      if (out.mileageKm !== undefined) return;
      const n = parseNumericParam(raw, false);
      if (typeof n === 'number' && n >= 100 && n <= 2000000) out.mileageKm = Math.floor(n);
    };

    const params = node.ad_parameters || node.adParameters || node.parameters;
    if (Array.isArray(params)) {
      for (let i = 0; i < params.length; i++) {
        const entry = params[i];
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

  function extractListingEvalMetaFromNode(node) {
    if (!node || typeof node !== 'object') return {};
    const out = {};

    const classifyCond = v => {
      if (v === undefined || v === null || v === '') return '';
      const s = String(v).trim().toLowerCase();
      if (s === '2' || s === 'new' || /^нов/.test(s)) return 'new';
      if (s === '1' || s === 'used' || /^б\/?у/.test(s) || s === 'бывшее в употреблении') return 'used';
      return '';
    };
    const cleanNumId = v => {
      if (v === undefined || v === null || v === '') return '';
      const s = String(v).trim();
      return /^[a-z0-9_-]{1,32}$/i.test(s) ? s : '';
    };

    const params = node.ad_parameters || node.adParameters || node.parameters;
    if (Array.isArray(params)) {
      for (let i = 0; i < params.length; i++) {
        const entry = params[i];
        if (!entry || typeof entry !== 'object') continue;
        const p = String(entry.p ?? entry.key ?? entry.name ?? '').toLowerCase();
        if (!p) continue;
        if (!out.condition && (p === 'cnd' || p === 'condition' || p === 'state')) {
          const c = classifyCond(entry.v) || classifyCond(entry.vl);
          if (c) out.condition = c;
        } else if (!out.categoryId && (p === 'cat' || p === 'category')) {
          const cid = cleanNumId(entry.v);
          if (cid) out.categoryId = cid;
        } else if (!out.regionId && (p === 'rgn' || p === 'region')) {
          const rid = cleanNumId(entry.v);
          if (rid) out.regionId = rid;
        }
      }
    }

    if (!out.condition) {
      const c = classifyCond(node.condition ?? node.cnd);
      if (c) out.condition = c;
    }
    if (!out.categoryId) {
      const cid = cleanNumId(node.category ?? node.category_id ?? node.categoryId ?? node.cat);
      if (cid) out.categoryId = cid;
    }
    if (!out.regionId) {
      const rid = cleanNumId(node.region ?? node.region_id ?? node.regionId ?? node.rgn);
      if (rid) out.regionId = rid;
    }

    if (Array.isArray(node.images)) {
      out.photosCount = node.images.length;
    } else if (Array.isArray(node.photos)) {
      out.photosCount = node.photos.length;
    } else {
      const rawCnt = node.photos_count ?? node.photosCount ?? node.images_count;
      if (typeof rawCnt === 'number' && Number.isFinite(rawCnt) && rawCnt >= 0) {
        out.photosCount = Math.floor(rawCnt);
      }
    }

    const imgs = Array.isArray(node.images) ? node.images : (Array.isArray(node.photos) ? node.photos : null);
    if (imgs && imgs.length) {
      for (let i = 0; i < imgs.length && !out.imageUrl; i++) {
        const img = imgs[i];
        let cand = '';
        if (typeof img === 'string') cand = img.trim();
        else if (img && typeof img === 'object') {
          cand = String(img.url || img.src || img.big || img.medium || img.small || '').trim();
          if (!cand && typeof img.path === 'string' && img.path.trim()) {
            const base = img.yams_storage
              ? 'https://yams.kufar.by/api/v1/kufar-ads/images/'
              : 'https://rms.kufar.by/v1/list_thumbs_2x/';
            cand = base + img.path.trim().replace(/^\/+/, '');
          }
        }
        if (cand) {
          try {
            const u = new URL(cand);
            const h = u.hostname.toLowerCase();
            if (u.protocol === 'https:' && (h === 'kufar.by' || h.endsWith('.kufar.by')) && !/\.svg(?:$|[?#])/i.test(u.pathname)) {
              out.imageUrl = u.href;
            }
          } catch { /* ignore */ }
        }
      }
    }

    return out;
  }

  function sellerIdFromProfileUrl(urlStr) {
    if (typeof urlStr !== 'string' || !urlStr) return '';
    try {
      const u = new URL(urlStr, 'https://www.kufar.by/');
      const host = u.hostname.toLowerCase();
      if (host !== 'kufar.by' && !host.endsWith('.kufar.by')) return '';
      const m = u.pathname.match(USER_PATH_RE);
      if (m) return cleanSellerId(m[1]);
      if (/^\/l(?:\/|$)/i.test(u.pathname)) {
        const atid = cleanSellerId(u.searchParams.get('atid'));
        if (atid) return atid;
      }
    } catch { /* ignore */ }
    return '';
  }

  function parseSellerTimestamp(raw) {
    if (raw === undefined || raw === null || raw === '') return undefined;
    const maxTs = Date.now() + 7 * 86400000;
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
    if (!s || s.length > 120) return undefined;
    if (/^\d{10}$/.test(s)) {
      const ms = Number(s) * 1000;
      return ms >= MIN_REG_TS && ms <= maxTs ? ms : undefined;
    }
    if (/^\d{12,13}$/.test(s)) {
      const ms = Number(s);
      return ms >= MIN_REG_TS && ms <= maxTs ? ms : undefined;
    }
    const dmy = s.match(/(?:^|\b)(\d{1,2})[./](\d{1,2})[./](20\d{2})(?:\b|$)/);
    if (dmy) {
      const d = Number(dmy[1]), m = Number(dmy[2]), y = Number(dmy[3]);
      if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
        const ms = Date.UTC(y, m - 1, d);
        if (ms >= MIN_REG_TS && ms <= maxTs) return ms;
      }
    }
    // Russian / Belarusian month + year (optional day), e.g. "На Куфаре с мая 2021", "14 октября 2020 г."
    const ruMatch = s.match(/(?:^|[^\d])(?:(\d{1,2})\s+)?([а-яёіў]+\.?)\s+(20\d{2})(?:\s*(?:г\.?|года?))?(?:$|[^а-яё\d])/i);
    if (ruMatch) {
      const day = ruMatch[1] ? Number(ruMatch[1]) : 1;
      const monthWord = ruMatch[2];
      const year = Number(ruMatch[3]);
      for (let i = 0; i < MONTH_STEMS.length; i++) {
        if (MONTH_STEMS[i][0].test(monthWord)) {
          const safeDay = day >= 1 && day <= 31 ? day : 1;
          const ms = Date.UTC(year, MONTH_STEMS[i][1], safeDay);
          if (ms >= MIN_REG_TS && ms <= maxTs) return ms;
          break;
        }
      }
    }
    const yearOnly = s.match(/^(?:(?:на\s+(?:куфаре?|kufar)\s+)?(?:с\s*)?)?(20\d{2})(?:\s*(?:г\.?|года?))?$/i);
    if (yearOnly) {
      const ms = Date.UTC(Number(yearOnly[1]), 0, 1);
      if (ms >= MIN_REG_TS && ms <= maxTs) return ms;
    }
    if (/20\d{2}/.test(s) && /[-T/]/.test(s)) {
      const ms = Date.parse(s);
      if (Number.isFinite(ms) && ms >= MIN_REG_TS && ms <= maxTs) return Math.floor(ms);
    }
    return undefined;
  }

  function parseActiveAdsCount(raw) {
    if (raw === undefined || raw === null || raw === '') return undefined;
    if (typeof raw === 'number') {
      return Number.isInteger(raw) && raw >= 0 && raw <= 1000000 ? raw : undefined;
    }
    if (typeof raw === 'string') {
      const s = raw.trim();
      if (/^\d{1,7}$/.test(s)) {
        const n = Number(s);
        if (n >= 0 && n <= 1000000) return n;
      }
    }
    return undefined;
  }

  function parsePhoneValue(raw) {
    if (raw === undefined || raw === null) return undefined;
    if (Array.isArray(raw)) {
      for (let i = 0; i < raw.length; i++) {
        const p = parsePhoneValue(raw[i]);
        if (p) return p;
      }
      return undefined;
    }
    if (typeof raw === 'object') {
      return parsePhoneValue(raw.phone ?? raw.number ?? raw.value ?? raw.formatted);
    }
    if (typeof raw !== 'string' && typeof raw !== 'number') return undefined;
    const cleaned = String(raw).replace(/<[^>]*>/g, ' ').replace(/[^\d+\s()-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 32);
    const digits = cleaned.replace(/\D/g, '');
    return digits.length >= 7 && digits.length <= 15 ? cleaned : undefined;
  }

  function extractPhoneFromNode(node) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return undefined;
    const keys = ['phone', 'phones', 'phone_number', 'phoneNumber', 'contact_phone', 'contactPhone'];
    for (let i = 0; i < keys.length; i++) {
      const p = parsePhoneValue(node[keys[i]]);
      if (p) return p;
    }
    return undefined;
  }

  function parseRatingValue(raw) {
    if (raw === undefined || raw === null || raw === '' || typeof raw === 'boolean') return undefined;
    let n = NaN;
    if (typeof raw === 'number') {
      n = raw;
    } else if (typeof raw === 'string') {
      const s = raw.replace(/\u00a0/g, ' ').trim().replace(',', '.');
      if (/^\d(?:\.\d{1,2})?$/.test(s)) n = Number(s);
    }
    if (!Number.isFinite(n) || n < 0 || n > 5) return undefined;
    return Math.round(n * 100) / 100;
  }

  function extractRatingPairFromNode(obj, out) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
    if (out.reviewsCount === undefined) {
      for (let i = 0; i < REVIEWS_COUNT_KEYS.length; i++) {
        const cnt = parseActiveAdsCount(obj[REVIEWS_COUNT_KEYS[i]]);
        if (cnt !== undefined) { out.reviewsCount = cnt; break; }
      }
    }
    if (out.rating === undefined) {
      for (let i = 0; i < RATING_KEYS.length; i++) {
        const val = obj[RATING_KEYS[i]];
        const r = parseRatingValue(val);
        if (r !== undefined) { out.rating = r; break; }
      }
    }
    const rObj = obj.rating;
    if (rObj && typeof rObj === 'object' && !Array.isArray(rObj)) {
      if (out.rating === undefined) {
        const r = parseRatingValue(rObj.value ?? rObj.score ?? rObj.avg ?? rObj.average ?? rObj.rating);
        if (r !== undefined) out.rating = r;
      }
      if (out.reviewsCount === undefined) {
        const cnt = parseActiveAdsCount(rObj.count ?? rObj.total ?? rObj.total_count ?? rObj.reviews_count);
        if (cnt !== undefined) out.reviewsCount = cnt;
      }
    }
    const revObj = obj.reviews;
    if (revObj && typeof revObj === 'object' && !Array.isArray(revObj)) {
      if (out.rating === undefined) {
        const r = parseRatingValue(revObj.rating ?? revObj.value ?? revObj.avg ?? revObj.average ?? revObj.score);
        if (r !== undefined) out.rating = r;
      }
      if (out.reviewsCount === undefined) {
        const cnt = parseActiveAdsCount(revObj.count ?? revObj.total ?? revObj.total_count);
        if (cnt !== undefined) out.reviewsCount = cnt;
      }
    }
  }

  function extractSignalFromAccountParams(params) {
    const out = {};
    if (!Array.isArray(params)) return out;
    for (let i = 0; i < params.length; i++) {
      const entry = params[i];
      if (!entry || typeof entry !== 'object') continue;
      const p = String(entry.p ?? entry.key ?? entry.name ?? '').toLowerCase();
      const pl = String(entry.pl ?? entry.label ?? '').toLowerCase();
      if (!p && !pl) continue;
      if (
        out.registeredAt === undefined &&
        (p === 'registration_date' || p === 'registered_at' || p === 'created_at' || p === 'member_since' ||
          p === 'date_created' || p === 'reg_date' || p === 'since' || /на\s+куфаре|регистрац|зарегистр/i.test(pl))
      ) {
        const ts = parseSellerTimestamp(entry.v) ?? parseSellerTimestamp(entry.vl) ?? parseSellerTimestamp(entry.value);
        if (ts !== undefined) out.registeredAt = ts;
      }
      if (
        out.activeAdsCount === undefined &&
        (p === 'active_ads_count' || p === 'ads_count' || p === 'listings_count' || p === 'total_ads' || p === 'ad_count' ||
          /активн[а-яё]*\s+объявлен|объявлен[а-яё]*\s+продавца|всего\s+объявлен/i.test(pl))
      ) {
        const cnt = parseActiveAdsCount(entry.v) ?? parseActiveAdsCount(entry.vl) ?? parseActiveAdsCount(entry.value);
        if (cnt !== undefined) out.activeAdsCount = cnt;
      }
      if (
        out.rating === undefined &&
        (p === 'rating' || p === 'average_rating' || p === 'avg_rating' || p === 'seller_rating' || p === 'reviews_rating' ||
          /рейтинг|оценк/i.test(pl))
      ) {
        const r = parseRatingValue(entry.v) ?? parseRatingValue(entry.vl) ?? parseRatingValue(entry.value);
        if (r !== undefined) out.rating = r;
      }
      if (
        out.reviewsCount === undefined &&
        (p === 'reviews_count' || p === 'review_count' || p === 'feedback_count' || p === 'ratings_count' || p === 'total_reviews' ||
          /отзыв/i.test(pl))
      ) {
        const cnt = parseActiveAdsCount(entry.v) ?? parseActiveAdsCount(entry.vl) ?? parseActiveAdsCount(entry.value);
        if (cnt !== undefined) out.reviewsCount = cnt;
      }
      if (out.companyAd === undefined && (p === 'company_ad' || p === 'is_company')) {
        if (typeof entry.v === 'boolean') out.companyAd = entry.v;
        else if (entry.v === '1' || entry.v === 'true') out.companyAd = true;
        else if (entry.v === '0' || entry.v === 'false') out.companyAd = false;
      }
    }
    return out;
  }

  function extractSellerSignalFromNode(node, isListingNode) {
    const out = {};
    if (!node || typeof node !== 'object') return out;

    if (typeof node.company_ad === 'boolean') out.companyAd = node.company_ad;
    else if (typeof node.companyAd === 'boolean') out.companyAd = node.companyAd;
    else if (!isListingNode && typeof node.is_company === 'boolean') out.companyAd = node.is_company;
    else if (!isListingNode && typeof node.isCompany === 'boolean') out.companyAd = node.isCompany;

    for (let i = 0; i < SELLER_REG_KEYS.length; i++) {
      const ts = parseSellerTimestamp(node[SELLER_REG_KEYS[i]]);
      if (ts !== undefined) { out.registeredAt = ts; break; }
    }

    for (let i = 0; i < ACTIVE_ADS_KEYS.length; i++) {
      const cnt = parseActiveAdsCount(node[ACTIVE_ADS_KEYS[i]]);
      if (cnt !== undefined) { out.activeAdsCount = cnt; break; }
    }

    extractRatingPairFromNode(node, out);
    const directPhone = extractPhoneFromNode(node);
    if (directPhone) out.phone = directPhone;

    const fromParams = extractSignalFromAccountParams(node.account_parameters || node.accountParameters);
    if (out.registeredAt === undefined && fromParams.registeredAt !== undefined) out.registeredAt = fromParams.registeredAt;
    if (out.activeAdsCount === undefined && fromParams.activeAdsCount !== undefined) out.activeAdsCount = fromParams.activeAdsCount;
    if (out.companyAd === undefined && typeof fromParams.companyAd === 'boolean') out.companyAd = fromParams.companyAd;
    if (out.rating === undefined && fromParams.rating !== undefined) out.rating = fromParams.rating;
    if (out.reviewsCount === undefined && fromParams.reviewsCount !== undefined) out.reviewsCount = fromParams.reviewsCount;

    for (let i = 0; i < OWNER_OBJ_KEYS.length; i++) {
      const sub = node[OWNER_OBJ_KEYS[i]];
      if (!sub || typeof sub !== 'object' || Array.isArray(sub)) continue;
      if (out.companyAd === undefined) {
        if (typeof sub.company_ad === 'boolean') out.companyAd = sub.company_ad;
        else if (typeof sub.companyAd === 'boolean') out.companyAd = sub.companyAd;
        else if (typeof sub.is_company === 'boolean') out.companyAd = sub.is_company;
        else if (typeof sub.isCompany === 'boolean') out.companyAd = sub.isCompany;
      }
      if (out.registeredAt === undefined) {
        for (let j = 0; j < SELLER_REG_KEYS.length; j++) {
          const ts = parseSellerTimestamp(sub[SELLER_REG_KEYS[j]]);
          if (ts !== undefined) { out.registeredAt = ts; break; }
        }
      }
      if (out.registeredAt === undefined) {
        for (let j = 0; j < CREATED_DATE_KEYS.length; j++) {
          const ts = parseSellerTimestamp(sub[CREATED_DATE_KEYS[j]]);
          if (ts !== undefined) { out.registeredAt = ts; break; }
        }
      }
      if (out.activeAdsCount === undefined) {
        for (let j = 0; j < ACTIVE_ADS_KEYS.length; j++) {
          const cnt = parseActiveAdsCount(sub[ACTIVE_ADS_KEYS[j]]);
          if (cnt !== undefined) { out.activeAdsCount = cnt; break; }
        }
      }
      extractRatingPairFromNode(sub, out);
      if (!out.phone) {
        const subPhone = extractPhoneFromNode(sub);
        if (subPhone) out.phone = subPhone;
      }
      const subParams = extractSignalFromAccountParams(sub.account_parameters || sub.accountParameters);
      if (out.registeredAt === undefined && subParams.registeredAt !== undefined) out.registeredAt = subParams.registeredAt;
      if (out.activeAdsCount === undefined && subParams.activeAdsCount !== undefined) out.activeAdsCount = subParams.activeAdsCount;
      if (out.companyAd === undefined && typeof subParams.companyAd === 'boolean') out.companyAd = subParams.companyAd;
      if (out.rating === undefined && subParams.rating !== undefined) out.rating = subParams.rating;
      if (out.reviewsCount === undefined && subParams.reviewsCount !== undefined) out.reviewsCount = subParams.reviewsCount;
    }

    if (out.registeredAt === undefined) {
      for (let i = 0; i < CREATED_DATE_KEYS.length; i++) {
        const raw = node[CREATED_DATE_KEYS[i]];
        if (raw === undefined || raw === null) continue;
        if (isListingNode && (raw === node.list_time || raw === node.listTime)) continue;
        const ts = parseSellerTimestamp(raw);
        if (ts !== undefined) { out.registeredAt = ts; break; }
      }
    }

    if (out.rating === 0 && out.reviewsCount === 0) delete out.rating;
    return out;
  }

  function hasDirectSellerSignalField(node) {
    for (let i = 0; i < SELLER_REG_KEYS.length; i++) if (SELLER_REG_KEYS[i] in node) return true;
    for (let i = 0; i < ACTIVE_ADS_KEYS.length; i++) if (ACTIVE_ADS_KEYS[i] in node) return true;
    for (let i = 0; i < RATING_KEYS.length; i++) if (RATING_KEYS[i] in node) return true;
    for (let i = 0; i < REVIEWS_COUNT_KEYS.length; i++) if (REVIEWS_COUNT_KEYS[i] in node) return true;
    if ('phone' in node || 'phones' in node || 'phone_number' in node || 'phoneNumber' in node) return true;
    if ('reviews' in node && node.reviews && typeof node.reviews === 'object') return true;
    if ('company_ad' in node || 'companyAd' in node || 'is_company' in node || 'isCompany' in node) return true;
    if (Array.isArray(node.account_parameters) || Array.isArray(node.accountParameters)) return true;
    return false;
  }

  function mergeSellerSignal(prev, next) {
    if (!prev) return next;
    const out = { sellerId: prev.sellerId };
    if (typeof next.companyAd === 'boolean') out.companyAd = next.companyAd;
    else if (typeof prev.companyAd === 'boolean') out.companyAd = prev.companyAd;
    if (typeof next.registeredAt === 'number') out.registeredAt = next.registeredAt;
    else if (typeof prev.registeredAt === 'number') out.registeredAt = prev.registeredAt;
    if (typeof next.activeAdsCount === 'number') out.activeAdsCount = next.activeAdsCount;
    else if (typeof prev.activeAdsCount === 'number') out.activeAdsCount = prev.activeAdsCount;
    if (typeof next.rating === 'number') out.rating = next.rating;
    else if (typeof prev.rating === 'number') out.rating = prev.rating;
    if (typeof next.reviewsCount === 'number') out.reviewsCount = next.reviewsCount;
    else if (typeof prev.reviewsCount === 'number') out.reviewsCount = prev.reviewsCount;
    if (typeof next.phone === 'string' && next.phone) out.phone = next.phone;
    else if (typeof prev.phone === 'string' && prev.phone) out.phone = prev.phone;
    return out;
  }

  function sellerSignalChanged(prev, next) {
    if (!prev) return true;
    return (
      prev.companyAd !== next.companyAd ||
      prev.registeredAt !== next.registeredAt ||
      prev.activeAdsCount !== next.activeAdsCount ||
      prev.rating !== next.rating ||
      prev.reviewsCount !== next.reviewsCount ||
      (prev.phone || '') !== (next.phone || '')
    );
  }

  function extractParamsTextFromNode(node) {
    if (!node || typeof node !== 'object') return '';
    const params = node.ad_parameters || node.adParameters || node.parameters;
    if (!Array.isArray(params) || !params.length) return '';
    const parts = [];
    for (let i = 0; i < params.length; i++) {
      const entry = params[i];
      if (!entry || typeof entry !== 'object') continue;
      const pl = typeof entry.pl === 'string' ? entry.pl.trim() : '';
      const rawVl = entry.vl;
      let vl = '';
      if (typeof rawVl === 'string') vl = rawVl.trim();
      else if (Array.isArray(rawVl)) vl = rawVl.filter(x => typeof x === 'string' || typeof x === 'number').map(x => String(x).trim()).filter(Boolean).join(' ');
      else if (typeof rawVl === 'number' && Number.isFinite(rawVl)) vl = String(rawVl);
      if (pl && vl) parts.push(`${pl} ${vl}`);
      else if (vl) parts.push(vl);
      else if (pl) parts.push(pl);
    }
    if (!parts.length) return '';
    return parts.join(' ').replace(/\s+/g, ' ').trim().slice(0, 800);
  }

  function extractDescriptionFromNode(node) {
    if (!node || typeof node !== 'object') return '';
    const raw = (typeof node.body === 'string' && node.body.trim())
      ? node.body
      : ((typeof node.body_short === 'string' && node.body_short.trim())
        ? node.body_short
        : (typeof node.description === 'string' ? node.description : ''));
    if (!raw) return '';
    return raw.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 1200);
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
    if (typeof next.priceUsd === 'number') out.priceUsd = next.priceUsd;
    else if (typeof prev.priceUsd === 'number') out.priceUsd = prev.priceUsd;
    if (typeof next.isNegotiable === 'boolean') out.isNegotiable = next.isNegotiable;
    else if (typeof prev.isNegotiable === 'boolean') out.isNegotiable = prev.isNegotiable;
    if (typeof next.isVip === 'boolean') out.isVip = next.isVip;
    else if (typeof prev.isVip === 'boolean') out.isVip = prev.isVip;
    if (typeof next.areaSqm === 'number') out.areaSqm = next.areaSqm;
    else if (typeof prev.areaSqm === 'number') out.areaSqm = prev.areaSqm;
    if (typeof next.carYear === 'number') out.carYear = next.carYear;
    else if (typeof prev.carYear === 'number') out.carYear = prev.carYear;
    if (typeof next.mileageKm === 'number') out.mileageKm = next.mileageKm;
    else if (typeof prev.mileageKm === 'number') out.mileageKm = prev.mileageKm;
    if (next.condition) out.condition = next.condition;
    else if (prev.condition) out.condition = prev.condition;
    if (typeof next.photosCount === 'number') out.photosCount = next.photosCount;
    else if (typeof prev.photosCount === 'number') out.photosCount = prev.photosCount;
    if (next.categoryId) out.categoryId = next.categoryId;
    else if (prev.categoryId) out.categoryId = prev.categoryId;
    if (next.regionId) out.regionId = next.regionId;
    else if (prev.regionId) out.regionId = prev.regionId;
    if (next.imageUrl) out.imageUrl = next.imageUrl;
    else if (prev.imageUrl) out.imageUrl = prev.imageUrl;
    if (typeof next.registeredAt === 'number') out.registeredAt = next.registeredAt;
    else if (typeof prev.registeredAt === 'number') out.registeredAt = prev.registeredAt;
    if (typeof next.activeAdsCount === 'number') out.activeAdsCount = next.activeAdsCount;
    else if (typeof prev.activeAdsCount === 'number') out.activeAdsCount = prev.activeAdsCount;
    if (typeof next.rating === 'number') out.rating = next.rating;
    else if (typeof prev.rating === 'number') out.rating = prev.rating;
    if (typeof next.reviewsCount === 'number') out.reviewsCount = next.reviewsCount;
    else if (typeof prev.reviewsCount === 'number') out.reviewsCount = prev.reviewsCount;
    const prevParams = typeof prev.paramsText === 'string' ? prev.paramsText : '';
    const nextParams = typeof next.paramsText === 'string' ? next.paramsText : '';
    if (nextParams.length >= prevParams.length && nextParams) out.paramsText = nextParams;
    else if (prevParams) out.paramsText = prevParams;
    const prevDesc = typeof prev.description === 'string' ? prev.description : '';
    const nextDesc = typeof next.description === 'string' ? next.description : '';
    if (nextDesc.length >= prevDesc.length && nextDesc) out.description = nextDesc;
    else if (prevDesc) out.description = prevDesc;
    return out;
  }

  function extractAllSellerIdsFromNode(node, primaryId = '') {
    const ids = new Set();
    if (primaryId) ids.add(primaryId);
    if (!node || typeof node !== 'object') return ids;
    for (let i = 0; i < OWNER_ID_KEYS.length; i++) {
      const candidate = cleanSellerId(node[OWNER_ID_KEYS[i]]);
      if (candidate) ids.add(candidate);
    }
    for (let i = 0; i < OWNER_OBJ_KEYS.length; i++) {
      const sub = node[OWNER_OBJ_KEYS[i]];
      if (!sub || typeof sub !== 'object' || Array.isArray(sub)) continue;
      for (let j = 0; j < OWNER_ID_KEYS.length; j++) {
        const candidate = cleanSellerId(sub[OWNER_ID_KEYS[j]]);
        if (candidate) ids.add(candidate);
      }
      const subId = cleanSellerId(sub.id);
      if (subId) ids.add(subId);
    }
    return ids;
  }

  function scanPayload(payload) {
    if (!payload || typeof payload !== 'object') return { records: [], sellerSignals: [] };
    const byAdId = new Map();
    const bySellerId = new Map();
    const seen = new WeakSet();
    const stack = [];
    const pageSellerId = sellerIdFromProfileUrl(safeLocationHref());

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
          const sig = extractSellerSignalFromNode(node, true);
          if (typeof sig.companyAd === 'boolean') rec.companyAd = sig.companyAd;
          if (typeof sig.registeredAt === 'number') rec.registeredAt = sig.registeredAt;
          if (typeof sig.activeAdsCount === 'number') rec.activeAdsCount = sig.activeAdsCount;
          if (typeof sig.rating === 'number') rec.rating = sig.rating;
          if (typeof sig.reviewsCount === 'number') rec.reviewsCount = sig.reviewsCount;
          if (sig.phone) rec.phone = sig.phone;
          const priceInfo = extractPriceInfo(node);
          if (typeof priceInfo.priceByn === 'number') rec.priceByn = priceInfo.priceByn;
          if (typeof priceInfo.priceUsd === 'number') rec.priceUsd = priceInfo.priceUsd;
          if (priceInfo.isNegotiable === true) rec.isNegotiable = true;
          if (extractVipFromNode(node) === true) rec.isVip = true;
          const subMeta = extractSubdomainMetaFromNode(node);
          if (typeof subMeta.areaSqm === 'number') rec.areaSqm = subMeta.areaSqm;
          if (typeof subMeta.carYear === 'number') rec.carYear = subMeta.carYear;
          if (typeof subMeta.mileageKm === 'number') rec.mileageKm = subMeta.mileageKm;
          const evalMeta = extractListingEvalMetaFromNode(node);
          if (evalMeta.condition) rec.condition = evalMeta.condition;
          if (typeof evalMeta.photosCount === 'number') rec.photosCount = evalMeta.photosCount;
          if (evalMeta.categoryId) rec.categoryId = evalMeta.categoryId;
          if (evalMeta.regionId) rec.regionId = evalMeta.regionId;
          if (evalMeta.imageUrl) rec.imageUrl = evalMeta.imageUrl;
          const paramsText = extractParamsTextFromNode(node);
          if (paramsText) rec.paramsText = paramsText;
          const description = extractDescriptionFromNode(node);
          if (description) rec.description = description;
          byAdId.set(adId, mergeRecord(byAdId.get(adId), rec));

          if (typeof sig.companyAd === 'boolean' || typeof sig.registeredAt === 'number' || typeof sig.activeAdsCount === 'number' || typeof sig.rating === 'number' || typeof sig.reviewsCount === 'number' || sig.phone) {
            const allIds = extractAllSellerIdsFromNode(node, owner.sellerId);
            allIds.forEach(sid => {
              const sEntry = { sellerId: sid };
              if (typeof sig.companyAd === 'boolean') sEntry.companyAd = sig.companyAd;
              if (typeof sig.registeredAt === 'number') sEntry.registeredAt = sig.registeredAt;
              if (typeof sig.activeAdsCount === 'number') sEntry.activeAdsCount = sig.activeAdsCount;
              if (typeof sig.rating === 'number') sEntry.rating = sig.rating;
              if (typeof sig.reviewsCount === 'number') sEntry.reviewsCount = sig.reviewsCount;
              if (sig.phone) sEntry.phone = sig.phone;
              bySellerId.set(sid, mergeSellerSignal(bySellerId.get(sid), sEntry));
            });
          }
        }
      } else {
        const owner = extractOwnerFromNode(node);
        let sellerId = owner && owner.sellerId ? owner.sellerId : '';
        if (!sellerId && pageSellerId && cleanSellerId(node.id) === pageSellerId) {
          sellerId = pageSellerId;
        }
        if (!sellerId && hasDirectSellerSignalField(node)) {
          sellerId = cleanSellerId(node.id) || pageSellerId;
        }
        if (sellerId) {
          const sig = extractSellerSignalFromNode(node, false);
          if (typeof sig.companyAd === 'boolean' || typeof sig.registeredAt === 'number' || typeof sig.activeAdsCount === 'number' || typeof sig.rating === 'number' || typeof sig.reviewsCount === 'number' || sig.phone) {
            const allIds = extractAllSellerIdsFromNode(node, sellerId);
            if (pageSellerId && (sellerId === pageSellerId || allIds.has(pageSellerId))) allIds.add(pageSellerId);
            allIds.forEach(sid => {
              const sEntry = { sellerId: sid };
              if (typeof sig.companyAd === 'boolean') sEntry.companyAd = sig.companyAd;
              if (typeof sig.registeredAt === 'number') sEntry.registeredAt = sig.registeredAt;
              if (typeof sig.activeAdsCount === 'number') sEntry.activeAdsCount = sig.activeAdsCount;
              if (typeof sig.rating === 'number') sEntry.rating = sig.rating;
              if (typeof sig.reviewsCount === 'number') sEntry.reviewsCount = sig.reviewsCount;
              if (sig.phone) sEntry.phone = sig.phone;
              bySellerId.set(sid, mergeSellerSignal(bySellerId.get(sid), sEntry));
            });
          }
        } else {
          const standalonePhone = extractPhoneFromNode(node);
          const pageAdId = adIdFromUrl(safeLocationHref());
          const cachedAd = pageAdId ? adCache.get(pageAdId) : null;
          if (standalonePhone && cachedAd && cachedAd.sellerId) {
            bySellerId.set(cachedAd.sellerId, mergeSellerSignal(bySellerId.get(cachedAd.sellerId), {
              sellerId: cachedAd.sellerId,
              phone: standalonePhone
            }));
          }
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

    // On a /user/<id> profile page, root paginated payload.total represents that seller's active listings count.
    if (pageSellerId && !Array.isArray(payload) && Array.isArray(payload.ads)) {
      const totalCnt = parseActiveAdsCount(payload.total);
      if (totalCnt !== undefined) {
        const allForSeller = payload.ads.every(a => {
          if (!a || typeof a !== 'object') return true;
          const o = extractOwnerFromNode(a);
          return !o || !o.sellerId || o.sellerId === pageSellerId;
        });
        if (allForSeller && bySellerId.get(pageSellerId)?.activeAdsCount === undefined) {
          bySellerId.set(pageSellerId, mergeSellerSignal(bySellerId.get(pageSellerId), {
            sellerId: pageSellerId,
            activeAdsCount: totalCnt
          }));
        }
      }
    }

    return {
      records: Array.from(byAdId.values()),
      sellerSignals: Array.from(bySellerId.values())
    };
  }

  function extractRecordsFromPayload(payload) {
    return scanPayload(payload).records;
  }

  function extractSellerSignalsFromPayload(payload) {
    return scanPayload(payload).sellerSignals;
  }

  // ---------- LRU cache & postMessage bridge ----------
  const adCache = new Map();
  const sellerSignalCache = new Map();
  const pendingBatch = new Map();
  const pendingSellerSignals = new Map();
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
      prev.priceUsd !== next.priceUsd ||
      prev.isNegotiable !== next.isNegotiable ||
      prev.isVip !== next.isVip ||
      prev.areaSqm !== next.areaSqm ||
      prev.carYear !== next.carYear ||
      prev.mileageKm !== next.mileageKm ||
      prev.condition !== next.condition ||
      prev.photosCount !== next.photosCount ||
      prev.categoryId !== next.categoryId ||
      prev.regionId !== next.regionId ||
      (prev.imageUrl || '') !== (next.imageUrl || '') ||
      prev.registeredAt !== next.registeredAt ||
      prev.activeAdsCount !== next.activeAdsCount ||
      prev.rating !== next.rating ||
      prev.reviewsCount !== next.reviewsCount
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

  function upsertSellerSignalCache(sig) {
    const prev = sellerSignalCache.get(sig.sellerId);
    const merged = mergeSellerSignal(prev, sig);
    const changed = sellerSignalChanged(prev, merged);
    if (prev) sellerSignalCache.delete(sig.sellerId);
    sellerSignalCache.set(sig.sellerId, merged);
    while (sellerSignalCache.size > MAX_CACHE_SIZE) {
      const oldest = sellerSignalCache.keys().next().value;
      if (oldest === undefined) break;
      sellerSignalCache.delete(oldest);
    }
    return { signal: merged, changed };
  }

  function sendRecords(records, source, requestId, sellerSignals) {
    const hasSignals = Array.isArray(sellerSignals) && sellerSignals.length > 0;
    if (!records.length && !hasSignals && source !== 'cache') return;
    if (!records.length) {
      const msg = { __kp: MSG_DATA, records: [], source };
      if (hasSignals) msg.sellerSignals = sellerSignals;
      if (requestId !== undefined) msg.requestId = requestId;
      safePostMessage(msg);
      return;
    }
    for (let i = 0; i < records.length; i += POST_CHUNK_SIZE) {
      const slice = records.slice(i, i + POST_CHUNK_SIZE);
      const msg = { __kp: MSG_DATA, records: slice, source };
      if (i === 0 && hasSignals) msg.sellerSignals = sellerSignals;
      if (requestId !== undefined) msg.requestId = requestId;
      safePostMessage(msg);
    }
  }

  function flushBatch() {
    flushTimer = null;
    if (pendingBatch.size === 0 && pendingSellerSignals.size === 0) return;
    const batch = Array.from(pendingBatch.values());
    const signals = Array.from(pendingSellerSignals.values());
    pendingBatch.clear();
    pendingSellerSignals.clear();
    sendRecords(batch, 'live', undefined, signals);
  }

  function scheduleFlush() {
    if (pendingBatch.size + pendingSellerSignals.size >= 500) {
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
    let scanned;
    try {
      scanned = scanPayload(payload);
    } catch {
      return;
    }
    const { records, sellerSignals } = scanned;
    if (!records.length && !sellerSignals.length) return;
    let queued = 0;
    for (let i = 0; i < records.length; i++) {
      const res = upsertCache(records[i]);
      if (res.changed) {
        pendingBatch.set(res.record.adId, res.record);
        queued++;
      }
    }
    for (let i = 0; i < sellerSignals.length; i++) {
      const res = upsertSellerSignalCache(sellerSignals[i]);
      if (res.changed) {
        pendingSellerSignals.set(res.signal.sellerId, res.signal);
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

  function getSellerSignalSnapshot() {
    const out = [];
    sellerSignalCache.forEach(v => out.push({ ...v }));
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
          pendingSellerSignals.clear();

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
          sendRecords(records, 'cache', data.requestId, getSellerSignalSnapshot());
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
        extractSellerSignalsFromPayload,
        parseSellerTimestamp,
        isKufarUrl,
        getCacheSnapshot,
        getSellerSignalSnapshot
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
