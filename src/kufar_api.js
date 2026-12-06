/* Kufar+ read-only public search API client (Step 4.1, v2.7.0).
 * Runs in Chrome MV3 service worker, Firefox background scripts, and Node.js tests.
 * Zero storage.sync usage, zero background polling, strict SSRF guard, rate-limited queue,
 * 10-minute in-memory TTL cache, and soft handling for 429/CAPTCHA/network errors. */
(() => {
  'use strict';

  const ENDPOINTS = Object.freeze([
    'https://api.kufar.by/search-api/v2/search/rendered-paginated',
    'https://cre-api-v2.kufar.by/items-search/v1/engine/v1/search/rendered-paginated',
    'https://cre-api.kufar.by/ads-search/v1/engine/v1/search/rendered-paginated'
  ]);

  const CACHE_TTL_MS = 10 * 60 * 1000;
  const MAX_CACHE_ENTRIES = 150;
  const SESSION_CACHE_KEY = 'kpApiSessionCacheV1';
  const DEFAULT_TIMEOUT_MS = 10000;
  const DEFAULT_MIN_DELAY_MS = 300;
  const DEFAULT_MAX_DELAY_MS = 450;
  const DEFAULT_PAGE_SIZE = 30;
  const MAX_PAGES = 10;

  const AD_ID_RE = /^\d{4,16}$/;
  const SELLER_ID_RE = /^[a-z\d:_-]{1,120}$/i;
  const ITEM_PATH_RE = /\/(?:item|vi)\/(?:[^/?#]+\/)*(\d{4,16})(?:[/?#]|$)/i;
  const CAPTCHA_BODY_RE = /(?:captcha|cf-challenge|cloudflare|access\s+denied|verify\s+you\s+are\s+human|just\s+a\s+moment|hcaptcha|recaptcha)/i;

  const EXPLICIT_SEARCH_KEYS = new Set([
    'query', 'q', 'cat', 'prn', 'rgn', 'ar', 'prc', 'cnd', 'typ', 'rms', 'ot', 'cmp',
    'dlv', 'oph', 'yr', 'mlg', 'gbx', 'crg', 'vlm', 'gtsy', 'atid', 'bra', 'mdl'
  ]);
  const SSR_SEARCH_PARAM_KEYS = new Set([...EXPLICIT_SEARCH_KEYS, 'cur', 'sort', 'lang']);
  const PLACEHOLDER_NAME_RE = /^(?:продавец|seller|пользователь|куфар|kufar|имя пока неизвестно|профиль)$/i;

  const KNOWN_SEARCH_PARAM_RE = /^[a-z][a-z0-9_.-]{0,31}$/i;
  const SKIP_QUERY_KEYS = new Set(['cursor', 'page', 'offset', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term']);

  const USER_MESSAGES = Object.freeze({
    INVALID_URL: 'Некорректная ссылка на поиск Куфара.',
    RATE_LIMITED: 'Куфар временно ограничил частоту запросов. Попробуйте повторить через минуту.',
    CAPTCHA: 'Куфар запросил дополнительную проверку страницы. Откройте поиск в обычной вкладке и повторите позже.',
    ABORTED: 'Запрос отменён.',
    HTTP_ERROR: 'Куфар временно не отвечает. Попробуйте повторить чуть позже.',
    NETWORK_ERROR: 'Не удалось связаться с Куфаром. Проверьте подключение к интернету.'
  });

  // ---------- Pure URL & host validators ----------
  function isKufarHost(hostname) {
    const h = String(hostname || '').trim().toLowerCase().replace(/\.$/, '');
    return h === 'kufar.by' || (h.endsWith('.kufar.by') && /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.kufar\.by$/.test(h));
  }

  function subdomainForHost(hostname) {
    const h = String(hostname || '').trim().toLowerCase();
    if (h === 'auto.kufar.by' || h.endsWith('.auto.kufar.by')) return 'auto';
    if (h === 're.kufar.by' || h.endsWith('.re.kufar.by')) return 're';
    return 'general';
  }

  function hostForSubdomain(subdomain) {
    if (subdomain === 'auto') return 'auto.kufar.by';
    if (subdomain === 're') return 're.kufar.by';
    return 'www.kufar.by';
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
        const u = new URL(value);
        if (u.protocol !== 'https:' || !isKufarHost(u.hostname)) return '';
      } catch {
        return '';
      }
    }
    return m[1];
  }

  function cleanSafeAdUrl(rawUrl, adId, subdomain = 'general') {
    const fallback = `https://${hostForSubdomain(subdomain)}/item/${adId}`;
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) return fallback;
    try {
      const u = new URL(rawUrl.trim(), `https://${hostForSubdomain(subdomain)}/`);
      if (u.protocol !== 'https:' || u.username || u.password || !isKufarHost(u.hostname)) return fallback;
      if (!ITEM_PATH_RE.test(u.pathname)) return fallback;
      return `https://${u.hostname.toLowerCase()}${u.pathname.replace(/\/$/, '')}`;
    } catch {
      return fallback;
    }
  }

  function cleanSafeImageUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
    try {
      const u = new URL(rawUrl.trim());
      if (u.protocol !== 'https:' || u.username || u.password || !isKufarHost(u.hostname)) return '';
      if (/\.svg(?:$|[?#])/i.test(u.pathname)) return '';
      return u.href;
    } catch {
      return '';
    }
  }

  function cleanText(value, maxLen = 200) {
    if (value === null || value === undefined) return '';
    return String(value)
      .replace(/<[^>]*>/g, ' ')
      .replace(/[<>]/g, '')
      .replace(/\u00a0/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, maxLen);
  }

  // ---------- Search URL parser ----------
  function parseSearchUrl(rawUrl, opts = {}) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
      return { ok: false, code: 'INVALID_URL', message: USER_MESSAGES.INVALID_URL };
    }
    let u;
    try {
      u = new URL(rawUrl.trim());
    } catch {
      return { ok: false, code: 'INVALID_URL', message: USER_MESSAGES.INVALID_URL };
    }
    if (u.protocol !== 'https:' || u.username || u.password || !isKufarHost(u.hostname)) {
      return { ok: false, code: 'INVALID_URL', message: USER_MESSAGES.INVALID_URL };
    }

    const host = u.hostname.toLowerCase();
    const subdomain = subdomainForHost(host);
    const params = {};
    let hasExplicitSearch = false;

    for (const [k, v] of u.searchParams.entries()) {
      const key = String(k || '').trim();
      const val = String(v || '').trim();
      if (!key || !val || SKIP_QUERY_KEYS.has(key.toLowerCase()) || !KNOWN_SEARCH_PARAM_RE.test(key)) continue;
      const mappedKey = key === 'q' ? 'query' : key;
      params[mappedKey] = val;
      if (EXPLICIT_SEARCH_KEYS.has(mappedKey.toLowerCase())) hasExplicitSearch = true;
    }

    if (!params.lang) params.lang = 'ru';
    if (opts.stripPriceSort === true) {
      if (typeof params.sort === 'string' && /^prc\./i.test(params.sort)) {
        params.sort = 'lst.d';
      }
      const cleanSegs = u.pathname.split('/').filter(seg => seg && !/^s~(?:prc\.[ad]|price_(?:asc|desc))$/i.test(seg));
      u.pathname = cleanSegs.length ? `/${cleanSegs.join('/')}` : '/';
      if (u.searchParams.has('sort') && /^prc\./i.test(u.searchParams.get('sort') || '')) {
        u.searchParams.delete('sort');
      }
    }
    if (!params.sort) params.sort = 'lst.d';

    const isSeoPath = /^\/l(?:\/|$)/i.test(u.pathname) || subdomain === 'auto' || subdomain === 're';
    const hasPathCategory = u.pathname.split('/').filter(Boolean).some(seg => seg !== 'l' && !/^(?:r|s|p)~/.test(seg));
    const needsSsrFallback = !hasExplicitSearch && isSeoPath && hasPathCategory;

    return {
      ok: true,
      url: u.href,
      host,
      pathname: u.pathname,
      subdomain,
      params,
      needsSsrFallback
    };
  }

  // ---------- Ad normalizer & deduplicator ----------
  function parseKopecks(val) {
    if (val === undefined || val === null || val === '') return null;
    if (typeof val === 'number') {
      if (!Number.isFinite(val) || val < 0) return null;
      return Math.round(val) / 100;
    }
    const s = String(val).trim();
    if (!/^\d+$/.test(s)) return null;
    const n = Number(s);
    return Number.isFinite(n) ? Math.round(n) / 100 : null;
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

  function parseNumericParam(raw, allowFloat) {
    if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
    if (typeof raw !== 'string') return null;
    const cleaned = raw.replace(/\u00a0/g, ' ').trim();
    if (!cleaned) return null;
    const m = allowFloat
      ? cleaned.match(/(\d+(?:[.,]\d+)?)/)
      : cleaned.replace(/\s+/g, '').match(/(\d+)/);
    if (!m) return null;
    const n = Number(m[1].replace(',', '.'));
    return Number.isFinite(n) ? n : null;
  }

  function extractCondition(rawAd, params) {
    const classify = v => {
      if (v === undefined || v === null || v === '') return '';
      const s = String(v).trim().toLowerCase();
      if (s === '2' || s === 'new' || /^нов/.test(s)) return 'new';
      if (s === '1' || s === 'used' || /^б\/?у/.test(s) || s === 'бывшее в употреблении') return 'used';
      return '';
    };
    if (Array.isArray(params)) {
      for (let i = 0; i < params.length; i++) {
        const entry = params[i];
        if (!entry || typeof entry !== 'object') continue;
        const p = String(entry.p ?? entry.key ?? entry.name ?? '').toLowerCase();
        if (p === 'cnd' || p === 'condition' || p === 'state') {
          const hit = classify(entry.v) || classify(entry.vl);
          if (hit) return hit;
        }
      }
    }
    return classify(rawAd.condition ?? rawAd.cnd) || 'unknown';
  }

  function extractRegion(rawAd, params) {
    if (Array.isArray(params)) {
      let region = '';
      let area = '';
      for (let i = 0; i < params.length; i++) {
        const entry = params[i];
        if (!entry || typeof entry !== 'object') continue;
        const p = String(entry.p ?? entry.key ?? '').toLowerCase();
        const label = cleanText(entry.vl || (typeof entry.v === 'string' && !/^\d+$/.test(entry.v) ? entry.v : ''), 60);
        if (!label) continue;
        if (p === 'region' || p === 'rgn') region = label;
        else if (p === 'area' || p === 'ar') area = label;
      }
      if (area && region && area !== region) return `${region}, ${area}`;
      if (area || region) return area || region;
    }
    return cleanText(rawAd.region || rawAd.location || '', 80);
  }

  function extractImageAndCount(rawAd) {
    const imgs = Array.isArray(rawAd.images) ? rawAd.images : (Array.isArray(rawAd.photos) ? rawAd.photos : []);
    let imageUrl = '';
    for (let i = 0; i < imgs.length && !imageUrl; i++) {
      const img = imgs[i];
      if (typeof img === 'string') {
        imageUrl = cleanSafeImageUrl(img);
      } else if (img && typeof img === 'object') {
        for (const k of ['url', 'src', 'big', 'medium', 'small']) {
          const cand = cleanSafeImageUrl(img[k]);
          if (cand) { imageUrl = cand; break; }
        }
        if (!imageUrl && typeof img.path === 'string' && img.path.trim()) {
          const cleanPath = img.path.trim().replace(/^\/+/, '');
          const base = img.yams_storage
            ? 'https://yams.kufar.by/api/v1/kufar-ads/images/'
            : 'https://rms.kufar.by/v1/list_thumbs_2x/';
          imageUrl = cleanSafeImageUrl(base + cleanPath);
        }
      }
    }
    if (!imageUrl && typeof rawAd.imageUrl === 'string') {
      imageUrl = cleanSafeImageUrl(rawAd.imageUrl);
    }
    const rawCount = Number(rawAd.photos_count ?? rawAd.photosCount ?? rawAd.images_count);
    const photosCount = imgs.length > 0
      ? imgs.length
      : (Number.isFinite(rawCount) && rawCount >= 0 ? Math.floor(rawCount) : (imageUrl ? 1 : 0));
    return { imageUrl, photosCount };
  }

  function extractSellerId(rawAd) {
    const direct = [
      rawAd.account_id, rawAd.accountId,
      rawAd.seller_account_id, rawAd.sellerAccountId,
      rawAd.seller_id, rawAd.sellerId,
      rawAd.user_id, rawAd.userId,
      rawAd.owner_id, rawAd.ownerId,
      rawAd.account?.id, rawAd.seller?.id, rawAd.user?.id
    ];
    for (let i = 0; i < direct.length; i++) {
      const id = cleanSellerId(direct[i]);
      if (id) return id;
    }
    return '';
  }

  function extractSellerName(rawAd, sellerId) {
    const clean = v => {
      const s = cleanText(v, 100);
      if (s.length < 2) return '';
      if (sellerId && (s === sellerId || s === `Продавец ${sellerId}`)) return '';
      if (PLACEHOLDER_NAME_RE.test(s)) return '';
      return s;
    };
    const accParams = rawAd.account_parameters || rawAd.accountParameters;
    if (Array.isArray(accParams)) {
      let fallback = '';
      for (let i = 0; i < accParams.length; i++) {
        const e = accParams[i];
        if (!e || typeof e !== 'object') continue;
        const p = String(e.p ?? e.key ?? e.name ?? '').toLowerCase();
        const cand = clean(typeof e.v === 'string' ? e.v : e.vl);
        if (!cand) continue;
        if (p === 'name') return cand;
        if (!fallback && (p === 'seller_name' || p === 'contact_person' || p === 'company_name')) fallback = cand;
      }
      if (fallback) return fallback;
    }
    const direct = [
      rawAd.seller?.name, rawAd.account?.name, rawAd.owner?.name,
      rawAd.seller_name, rawAd.sellerName, rawAd.account_name, rawAd.accountName
    ];
    for (let i = 0; i < direct.length; i++) {
      const cand = clean(direct[i]);
      if (cand) return cand;
    }
    return '';
  }

  function parsePublishedAt(rawAd) {
    const raw = rawAd.list_time ?? rawAd.listTime ?? rawAd.published_at ?? rawAd.publishedAt ?? rawAd.created_at;
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
      return raw < 100000000000 ? Math.floor(raw * 1000) : Math.floor(raw);
    }
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (!trimmed) return null;
      if (/^\d{9,13}$/.test(trimmed)) {
        const num = Number(trimmed);
        if (Number.isFinite(num) && num > 0) {
          return num < 100000000000 ? Math.floor(num * 1000) : Math.floor(num);
        }
      }
      const ms = Date.parse(trimmed);
      if (Number.isFinite(ms) && ms > 0) return Math.floor(ms);
    }
    return null;
  }

  function normalizeAd(rawAd, opts = {}) {
    if (!rawAd || typeof rawAd !== 'object') return null;
    const rawLink = rawAd.ad_link || rawAd.adLink || rawAd.url || '';
    const adId = cleanAdId(rawAd.ad_id ?? rawAd.adId ?? rawAd.list_id ?? rawAd.listing_id ?? rawAd.id) || adIdFromUrl(rawLink);
    if (!adId) return null;

    let subdomain = opts.subdomain || 'general';
    if (typeof rawLink === 'string' && /^https?:\/\//i.test(rawLink)) {
      try {
        const h = new URL(rawLink).hostname.toLowerCase();
        if (isKufarHost(h)) subdomain = subdomainForHost(h);
      } catch { /* keep opts.subdomain */ }
    }

    const params = Array.isArray(rawAd.ad_parameters)
      ? rawAd.ad_parameters
      : (Array.isArray(rawAd.adParameters) ? rawAd.adParameters : []);

    const hasByn = 'price_byn' in rawAd || 'priceByn' in rawAd;
    const hasUsd = 'price_usd' in rawAd || 'priceUsd' in rawAd;
    const rawByn = 'price_byn' in rawAd ? rawAd.price_byn : rawAd.priceByn;
    const rawUsd = 'price_usd' in rawAd ? rawAd.price_usd : rawAd.priceUsd;
    const priceByn = 'price_byn' in rawAd
      ? parseKopecks(rawByn)
      : (typeof rawAd.priceByn === 'number' && Number.isFinite(rawAd.priceByn) ? rawAd.priceByn : parseKopecks(rawByn));
    const priceUsd = 'price_usd' in rawAd
      ? parseKopecks(rawUsd)
      : (typeof rawAd.priceUsd === 'number' && Number.isFinite(rawAd.priceUsd) ? rawAd.priceUsd : parseKopecks(rawUsd));

    const textPrice = [rawByn, rawUsd, rawAd.price].filter(v => typeof v === 'string').join(' ');
    const textNegotiable = /договорн/i.test(textPrice);
    const noPosByn = priceByn === null || priceByn <= 0;
    const noPosUsd = priceUsd === null || priceUsd <= 0;
    const explicitZero = (hasByn && (rawByn === '0' || rawByn === 0 || rawByn === '')) ||
      (hasUsd && (rawUsd === '0' || rawUsd === 0 || rawUsd === ''));
    const isNegotiable = Boolean(rawAd.isNegotiable === true || textNegotiable || (explicitZero && noPosByn && noPosUsd));

    let currency = '';
    if (subdomain === 're' || subdomain === 'auto') {
      currency = (priceUsd !== null && priceUsd > 0) ? 'USD' : ((priceByn !== null && priceByn > 0) ? 'BYN' : '');
    } else {
      currency = (priceByn !== null && priceByn > 0) ? 'BYN' : ((priceUsd !== null && priceUsd > 0) ? 'USD' : '');
    }

    const ps = rawAd.paid_services || rawAd.paidServices;
    let isVip = Boolean(
      rawAd.isVip === true || rawAd.is_vip === true ||
      rawAd.isTop === true || rawAd.is_top === true ||
      rawAd.isPromoted === true || rawAd.is_promoted === true
    );
    if (!isVip && ps && typeof ps === 'object' && !Array.isArray(ps)) {
      for (const k of ['vip', 'polepos', 'ribbons', 'highlight', 'top', 'promoted', 'premium']) {
        if (isTruthyPaidFlag(ps[k])) { isVip = true; break; }
      }
    }

    // Subdomain metrics: NEVER extract areaSqm on auto.kufar.by (cars use `size` for engine/other params).
    const isAuto = subdomain === 'auto';
    const isRe = subdomain === 're';
    const curYear = new Date().getFullYear();
    let areaSqm = null;
    let carYear = null;
    let mileageKm = null;

    const applyArea = raw => {
      if (isAuto || areaSqm !== null) return;
      const n = parseNumericParam(raw, true);
      if (n !== null && n >= 8 && n <= 2000) areaSqm = Math.round(n * 100) / 100;
    };
    const applyYear = raw => {
      if (carYear !== null) return;
      const n = parseNumericParam(raw, false);
      if (n !== null && n >= 1970 && n <= curYear) carYear = Math.floor(n);
    };
    const applyMileage = raw => {
      if (mileageKm !== null) return;
      const n = parseNumericParam(raw, false);
      if (n !== null && n >= 100 && n <= 2000000) mileageKm = Math.floor(n);
    };

    for (let i = 0; i < params.length; i++) {
      const entry = params[i];
      if (!entry || typeof entry !== 'object') continue;
      const p = String(entry.p ?? entry.key ?? entry.name ?? '').toLowerCase();
      if (!p) continue;
      const raw = entry.v !== undefined && entry.v !== null && entry.v !== '' ? entry.v : entry.vl;
      if (!isAuto && (p === 'total_area' || p === 'ploshchad' || p === 'total_square' || (isRe && (p === 'size' || p === 'area' || p === 'square')))) {
        applyArea(raw);
      } else if (p === 'regdate' || p === 'year' || p === 'car_year' || p === 'manufacture_year') {
        applyYear(raw);
      } else if (p === 'mileage' || p === 'cars_mileage' || p === 'car_mileage' || p === 'run' || p === 'odometer') {
        applyMileage(raw);
      }
    }
    if (!isAuto && areaSqm === null) {
      applyArea(rawAd.areaSqm ?? rawAd.area_sqm ?? rawAd.total_area ?? rawAd.totalArea ?? (isRe ? rawAd.size : null));
    }
    if (carYear === null) applyYear(rawAd.carYear ?? rawAd.car_year ?? rawAd.regdate ?? rawAd.year);
    if (mileageKm === null) applyMileage(rawAd.mileageKm ?? rawAd.mileage_km ?? rawAd.mileage ?? rawAd.cars_mileage);

    const paramsParts = [];
    for (let i = 0; i < params.length; i++) {
      const entry = params[i];
      if (!entry || typeof entry !== 'object') continue;
      const pl = typeof entry.pl === 'string' ? entry.pl.trim() : '';
      const rawVl = entry.vl;
      let vl = '';
      if (typeof rawVl === 'string') vl = rawVl.trim();
      else if (Array.isArray(rawVl)) vl = rawVl.filter(x => typeof x === 'string' || typeof x === 'number').map(x => String(x).trim()).filter(Boolean).join(' ');
      else if (typeof rawVl === 'number' && Number.isFinite(rawVl)) vl = String(rawVl);
      if (pl && vl) paramsParts.push(`${pl} ${vl}`);
      else if (vl) paramsParts.push(vl);
      else if (pl) paramsParts.push(pl);
    }
    const paramsText = cleanText(paramsParts.join(' '), 800);

    const { imageUrl, photosCount } = extractImageAndCount(rawAd);
    const sellerId = extractSellerId(rawAd);

    return {
      adId,
      sellerId,
      sellerName: extractSellerName(rawAd, sellerId),
      title: cleanText(rawAd.subject || rawAd.title || '', 200),
      priceByn: priceByn !== null && priceByn > 0 ? priceByn : (priceByn === 0 ? 0 : null),
      priceUsd: priceUsd !== null && priceUsd > 0 ? priceUsd : null,
      currency,
      isNegotiable,
      condition: extractCondition(rawAd, params),
      photosCount,
      imageUrl,
      url: cleanSafeAdUrl(rawLink, adId, subdomain),
      publishedAt: parsePublishedAt(rawAd),
      isCompany: Boolean(rawAd.company_ad === true || rawAd.companyAd === true || rawAd.isCompany === true),
      region: extractRegion(rawAd, params),
      isVip,
      description: cleanText(rawAd.body || rawAd.body_short || rawAd.description || '', 1200),
      paramsText,
      subdomain,
      areaSqm,
      carYear,
      mileageKm
    };
  }

  function deduplicateAds(items) {
    if (!Array.isArray(items) || !items.length) return [];
    const map = new Map();
    for (let i = 0; i < items.length; i++) {
      const ad = items[i];
      if (!ad || !ad.adId) continue;
      const prev = map.get(ad.adId);
      if (!prev) {
        map.set(ad.adId, { ...ad });
      } else {
        const merged = { ...prev };
        for (const key of Object.keys(ad)) {
          const curVal = merged[key];
          const nextVal = ad[key];
          if ((curVal === '' || curVal === null || curVal === undefined || curVal === 'unknown') &&
              nextVal !== '' && nextVal !== null && nextVal !== undefined && nextVal !== 'unknown') {
            merged[key] = nextVal;
          }
        }
        if (ad.photosCount > merged.photosCount) merged.photosCount = ad.photosCount;
        if (ad.isVip) merged.isVip = true;
        if (ad.isCompany) merged.isCompany = true;
        map.set(ad.adId, merged);
      }
    }
    return Array.from(map.values());
  }

  // ---------- Response & SSR helpers ----------
  function extractPageFromApiData(data) {
    if (!data || typeof data !== 'object') return null;
    const ads = data.ads ?? data.items ?? data.listings ?? data.data?.ads;
    if (!Array.isArray(ads)) return null;
    const next = data.pagination?.pages?.find(x => x?.label === 'next')?.token
      ?? data.pagination?.next_cursor ?? data.next_cursor ?? data.nextCursor ?? null;
    const total = Number(data.total ?? data.pagination?.total);
    return {
      ads,
      nextCursor: typeof next === 'string' && next.length > 0 && next.length < 2000 ? next : null,
      total: Number.isFinite(total) && total >= 0 ? Math.floor(total) : null
    };
  }

  function extractSsrSearchPage(html, subdomain = 'general') {
    const sample = String(html || '').slice(0, 2000000);
    const m = sample.match(/<script[^>]+id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
    if (!m || !m[1]) return null;
    let data;
    try { data = JSON.parse(m[1]); } catch { return null; }

    const foundAds = [];
    let nextCursor = null;
    const inferredParams = {};
    const absorbSearchObj = obj => {
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
      for (const [k, v] of Object.entries(obj)) {
        const key = String(k || '').toLowerCase();
        if (!SSR_SEARCH_PARAM_KEYS.has(key)) continue;
        const mapped = key === 'q' ? 'query' : key;
        if ((typeof v === 'string' || typeof v === 'number') && String(v).trim()) {
          if (!inferredParams[mapped]) inferredParams[mapped] = String(v).trim();
        }
      }
    };
    absorbSearchObj(data?.query);

    const stack = [data?.props?.initialState || data?.props?.pageProps || data];
    const seen = new WeakSet();
    let scanned = 0;

    while (stack.length && scanned++ < 25000) {
      const node = stack.pop();
      if (!node || typeof node !== 'object' || seen.has(node)) continue;
      seen.add(node);
      if (Array.isArray(node)) {
        for (let i = node.length - 1; i >= 0; i--) {
          if (node[i] && typeof node[i] === 'object') stack.push(node[i]);
        }
        continue;
      }

      if (Array.isArray(node.ads) && node.ads.length) {
        for (let i = 0; i < node.ads.length; i++) {
          const norm = normalizeAd(node.ads[i], { subdomain });
          if (norm) foundAds.push(norm);
        }
      }
      if (!nextCursor && node.pagination && Array.isArray(node.pagination.pages)) {
        const nxt = node.pagination.pages.find(x => x?.label === 'next')?.token;
        if (typeof nxt === 'string' && nxt.length > 0 && nxt.length < 2000) nextCursor = nxt;
      }
      // Strictly read search params from Next.js query / listing filter bags, never Adfox node.params
      absorbSearchObj(node.query);
      absorbSearchObj(node.values);
      absorbSearchObj(node.prevQuery);

      for (const [k, v] of Object.entries(node)) {
        if (v && typeof v === 'object' && !['images', 'photos', 'translations', 'i18n', 'dictionaries', 'seo', 'breadcrumbs'].includes(k)) {
          stack.push(v);
        }
      }
    }

    return {
      items: deduplicateAds(foundAds),
      nextCursor,
      inferredParams
    };
  }

  function detectBlockOrCaptcha(status, contentType, bodyText, expectJson) {
    if (status === 429) return 'RATE_LIMITED';
    if (status === 403) return 'CAPTCHA';
    const ct = String(contentType || '').toLowerCase();
    const sample = String(bodyText || '').slice(0, 8000);
    if (CAPTCHA_BODY_RE.test(sample)) return 'CAPTCHA';
    if (expectJson && ct.includes('text/html')) return 'CAPTCHA';
    return null;
  }

  function parseRetryAfterMs(headerVal) {
    if (!headerVal) return null;
    const s = String(headerVal).trim();
    if (/^\d+$/.test(s)) return Math.min(300000, Math.max(1000, Number(s) * 1000));
    const ts = Date.parse(s);
    if (Number.isFinite(ts)) return Math.min(300000, Math.max(1000, ts - Date.now()));
    return null;
  }

  function buildCacheKey(params, subdomain, pages, stripPriceSort, ssrUrl = '', startCursor = '') {
    const keys = Object.keys(params || {}).sort();
    const pairs = keys.map(k => `${k}=${params[k]}`);
    return `${subdomain}|p=${pages}|s=${stripPriceSort ? 1 : 0}|u=${ssrUrl}|c=${startCursor}|${pairs.join('&')}`;
  }

  // ---------- Rate-limited client factory ----------
  function createClient(opts = {}) {
    const fetchFn = opts.fetchFn || (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
    const sleepFn = opts.sleepFn || (ms => new Promise(r => setTimeout(r, ms)));
    const nowFn = opts.nowFn || (() => Date.now());
    const minDelayMs = Number.isFinite(Number(opts.minDelayMs)) ? Math.max(0, Number(opts.minDelayMs)) : DEFAULT_MIN_DELAY_MS;
    const maxDelayMs = Number.isFinite(Number(opts.maxDelayMs)) ? Math.max(minDelayMs, Number(opts.maxDelayMs)) : DEFAULT_MAX_DELAY_MS;
    const timeoutMs = Number.isFinite(Number(opts.timeoutMs)) ? Math.max(200, Number(opts.timeoutMs)) : DEFAULT_TIMEOUT_MS;
    const cacheTtlMs = Number.isFinite(Number(opts.cacheTtlMs)) ? Math.max(0, Number(opts.cacheTtlMs)) : CACHE_TTL_MS;
    const maxCacheEntries = Number.isFinite(Number(opts.maxCacheEntries)) ? Math.max(1, Number(opts.maxCacheEntries)) : MAX_CACHE_ENTRIES;
    const endpoints = Array.isArray(opts.endpoints) && opts.endpoints.length ? opts.endpoints : ENDPOINTS;

    const cache = new Map();
    const inferredParamsCache = new Map();
    const activeRequests = new Map();
    let queueTail = Promise.resolve();
    let lastNetAt = 0;
    let sessionHydrated = false;
    let sessionHydratePromise = null;

    const getSessionArea = () => {
      if (opts.sessionStorage === false) return null;
      if (opts.sessionStorage) return opts.sessionStorage;
      try { return globalThis.chrome?.storage?.session || null; } catch { return null; }
    };

    function sessionCall(method, arg) {
      return new Promise(resolve => {
        const area = getSessionArea();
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

    function hydrateSessionCache() {
      if (sessionHydrated || cacheTtlMs <= 0) return Promise.resolve();
      if (!getSessionArea()) { sessionHydrated = true; return Promise.resolve(); }
      if (sessionHydratePromise) return sessionHydratePromise;
      sessionHydratePromise = sessionCall('get', SESSION_CACHE_KEY).then(raw => {
        sessionHydrated = true;
        const box = raw?.[SESSION_CACHE_KEY];
        if (!box || typeof box !== 'object') return;
        const now = nowFn();
        if (Array.isArray(box.cache)) {
          for (let i = 0; i < box.cache.length; i++) {
            const row = box.cache[i];
            if (!Array.isArray(row) || typeof row[0] !== 'string') continue;
            const ts = Number(row[1]);
            const val = row[2];
            if (!Number.isFinite(ts) || now - ts >= cacheTtlMs || !val || typeof val !== 'object') continue;
            if (!cache.has(row[0])) {
              cache.set(row[0], { ts, value: val });
              while (cache.size > maxCacheEntries) {
                const oldest = cache.keys().next().value;
                if (oldest === undefined) break;
                cache.delete(oldest);
              }
            }
          }
        }
        if (Array.isArray(box.inferred)) {
          for (let i = 0; i < box.inferred.length; i++) {
            const row = box.inferred[i];
            if (!Array.isArray(row) || typeof row[0] !== 'string') continue;
            const ts = Number(row[1]);
            const paramsObj = row[2];
            if (!Number.isFinite(ts) || now - ts >= cacheTtlMs || !paramsObj || typeof paramsObj !== 'object') continue;
            if (!inferredParamsCache.has(row[0])) {
              inferredParamsCache.set(row[0], { ts, params: { ...paramsObj } });
              while (inferredParamsCache.size > maxCacheEntries) {
                const oldest = inferredParamsCache.keys().next().value;
                if (oldest === undefined) break;
                inferredParamsCache.delete(oldest);
              }
            }
          }
        }
      }, () => { sessionHydrated = true; });
      return sessionHydratePromise;
    }

    function persistSessionCache() {
      if (cacheTtlMs <= 0 || !getSessionArea()) return;
      const now = nowFn();
      const cacheRows = [];
      for (const [k, entry] of cache) {
        if (!entry || now - entry.ts >= cacheTtlMs) { cache.delete(k); continue; }
        cacheRows.push([k, entry.ts, entry.value]);
      }
      const inferredRows = [];
      for (const [k, entry] of inferredParamsCache) {
        if (!entry || now - entry.ts >= cacheTtlMs) { inferredParamsCache.delete(k); continue; }
        inferredRows.push([k, entry.ts, entry.params]);
      }
      const boundedCache = cacheRows.length > maxCacheEntries ? cacheRows.slice(cacheRows.length - maxCacheEntries) : cacheRows;
      const boundedInferred = inferredRows.length > maxCacheEntries ? inferredRows.slice(inferredRows.length - maxCacheEntries) : inferredRows;
      sessionCall('set', { [SESSION_CACHE_KEY]: { v: 1, cache: boundedCache, inferred: boundedInferred } });
    }

    function getInferredParams(pathKey) {
      const entry = inferredParamsCache.get(pathKey);
      if (!entry) return null;
      if (nowFn() - entry.ts >= cacheTtlMs) {
        inferredParamsCache.delete(pathKey);
        return null;
      }
      inferredParamsCache.delete(pathKey);
      inferredParamsCache.set(pathKey, entry);
      return entry.params;
    }

    function setInferredParams(pathKey, paramsObj) {
      if (!pathKey || !paramsObj || !Object.keys(paramsObj).length) return;
      if (inferredParamsCache.has(pathKey)) inferredParamsCache.delete(pathKey);
      inferredParamsCache.set(pathKey, { ts: nowFn(), params: { ...paramsObj } });
      while (inferredParamsCache.size > maxCacheEntries) {
        const oldest = inferredParamsCache.keys().next().value;
        if (oldest === undefined) break;
        inferredParamsCache.delete(oldest);
      }
      persistSessionCache();
    }

    function getCached(key) {
      if (cacheTtlMs <= 0) return null;
      const entry = cache.get(key);
      if (!entry) return null;
      if (nowFn() - entry.ts >= cacheTtlMs) {
        cache.delete(key);
        return null;
      }
      // Refresh order
      cache.delete(key);
      cache.set(key, entry);
      return entry.value;
    }

    function setCached(key, value) {
      if (cacheTtlMs <= 0) return;
      if (cache.has(key)) cache.delete(key);
      cache.set(key, { ts: nowFn(), value });
      while (cache.size > maxCacheEntries) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cache.delete(oldest);
      }
      persistSessionCache();
    }

    function clearCache() {
      cache.clear();
      inferredParamsCache.clear();
      sessionCall('remove', SESSION_CACHE_KEY);
    }

    function getCacheSize() {
      return cache.size;
    }

    function cancelRequest(requestId) {
      const id = String(requestId || '').trim();
      if (!id) return false;
      const entry = activeRequests.get(id);
      if (!entry) return false;
      entry.cancelled = true;
      try { entry.controller.abort(); } catch { /* ignore */ }
      activeRequests.delete(id);
      return true;
    }

    function enqueueNetwork(taskFn, signal) {
      const run = async () => {
        if (signal?.aborted) {
          const err = new Error(USER_MESSAGES.ABORTED);
          err.code = 'ABORTED';
          throw err;
        }
        const elapsed = lastNetAt > 0 ? nowFn() - lastNetAt : maxDelayMs;
        const targetDelay = minDelayMs === maxDelayMs
          ? minDelayMs
          : minDelayMs + Math.floor(Math.random() * (maxDelayMs - minDelayMs + 1));
        const waitMs = Math.max(0, targetDelay - elapsed);
        if (waitMs > 0) {
          await sleepFn(waitMs);
          if (signal?.aborted) {
            const err = new Error(USER_MESSAGES.ABORTED);
            err.code = 'ABORTED';
            throw err;
          }
        }
        lastNetAt = nowFn();
        return await taskFn();
      };
      const next = queueTail.then(run, run);
      queueTail = next.catch(() => {});
      return next;
    }

    async function doFetch(urlStr, { accept, expectJson, signal }) {
      if (!fetchFn) {
        return { ok: false, code: 'NETWORK_ERROR', status: 0, retryAfterMs: null, message: USER_MESSAGES.NETWORK_ERROR };
      }
      // Validate host strictly before every single network call
      try {
        const parsed = new URL(urlStr);
        if (parsed.protocol !== 'https:' || !isKufarHost(parsed.hostname)) {
          return { ok: false, code: 'INVALID_URL', status: 0, retryAfterMs: null, message: USER_MESSAGES.INVALID_URL };
        }
      } catch {
        return { ok: false, code: 'INVALID_URL', status: 0, retryAfterMs: null, message: USER_MESSAGES.INVALID_URL };
      }

      const localCtrl = typeof AbortController === 'function' ? new AbortController() : null;
      const onParentAbort = () => { try { localCtrl?.abort(); } catch { /* ignore */ } };
      if (signal) {
        if (signal.aborted) {
          return { ok: false, code: 'ABORTED', status: 0, retryAfterMs: null, message: USER_MESSAGES.ABORTED };
        }
        signal.addEventListener?.('abort', onParentAbort, { once: true });
      }
      const timer = localCtrl ? setTimeout(() => { try { localCtrl.abort(); } catch { /* ignore */ } }, timeoutMs) : null;

      try {
        const res = await fetchFn(urlStr, {
          method: 'GET',
          credentials: 'omit',
          redirect: 'follow',
          signal: localCtrl?.signal || signal,
          headers: { Accept: accept }
        });
        const status = Number(res?.status) || 0;
        const contentType = res?.headers?.get?.('content-type') || '';
        const retryAfterMs = parseRetryAfterMs(res?.headers?.get?.('retry-after'));

        if (res?.url) {
          try {
            const finalUrl = new URL(res.url);
            if (finalUrl.protocol !== 'https:' || !isKufarHost(finalUrl.hostname)) {
              return { ok: false, code: 'CAPTCHA', status, retryAfterMs, message: USER_MESSAGES.CAPTCHA };
            }
          } catch { /* ignore */ }
        }

        const text = typeof res?.text === 'function' ? await res.text() : '';
        const blockCode = detectBlockOrCaptcha(status, contentType, text, expectJson);
        if (blockCode) {
          return { ok: false, code: blockCode, status, retryAfterMs, message: USER_MESSAGES[blockCode] };
        }
        if (!res?.ok) {
          return { ok: false, code: 'HTTP_ERROR', status, retryAfterMs, message: USER_MESSAGES.HTTP_ERROR };
        }
        if (expectJson) {
          try {
            const json = JSON.parse(text);
            return { ok: true, status, data: json };
          } catch {
            return { ok: false, code: 'CAPTCHA', status, retryAfterMs, message: USER_MESSAGES.CAPTCHA };
          }
        }
        return { ok: true, status, text };
      } catch (err) {
        if (signal?.aborted || err?.name === 'AbortError' || err?.code === 'ABORTED') {
          if (signal?.aborted) {
            return { ok: false, code: 'ABORTED', status: 0, retryAfterMs: null, message: USER_MESSAGES.ABORTED };
          }
          return { ok: false, code: 'NETWORK_ERROR', status: 0, retryAfterMs: null, message: USER_MESSAGES.NETWORK_ERROR };
        }
        return { ok: false, code: 'NETWORK_ERROR', status: 0, retryAfterMs: null, message: USER_MESSAGES.NETWORK_ERROR };
      } finally {
        if (timer !== null) clearTimeout(timer);
        if (signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onParentAbort);
        }
      }
    }

    async function fetchApiPage(params, cursor, pageSize, signal) {
      let lastErr = { ok: false, code: 'HTTP_ERROR', status: 0, retryAfterMs: null, message: USER_MESSAGES.HTTP_ERROR };
      for (let i = 0; i < endpoints.length; i++) {
        if (signal?.aborted) {
          return { ok: false, code: 'ABORTED', status: 0, retryAfterMs: null, message: USER_MESSAGES.ABORTED };
        }
        const u = new URL(endpoints[i]);
        for (const [k, v] of Object.entries(params)) {
          if (v !== undefined && v !== null && String(v).trim() !== '') {
            u.searchParams.set(k, String(v));
          }
        }
        u.searchParams.set('size', String(pageSize));
        if (cursor) u.searchParams.set('cursor', cursor);

        const res = await enqueueNetwork(
          () => doFetch(u.toString(), { accept: 'application/json', expectJson: true, signal }),
          signal
        ).catch(err => ({
          ok: false,
          code: err?.code === 'ABORTED' ? 'ABORTED' : 'NETWORK_ERROR',
          status: 0,
          retryAfterMs: null,
          message: err?.code === 'ABORTED' ? USER_MESSAGES.ABORTED : USER_MESSAGES.NETWORK_ERROR
        }));

        if (res.ok) {
          const parsed = extractPageFromApiData(res.data);
          if (parsed) return { ok: true, ...parsed };
          lastErr = { ok: false, code: 'HTTP_ERROR', status: res.status, retryAfterMs: null, message: USER_MESSAGES.HTTP_ERROR };
          continue;
        }
        // Hard stop on 429 / CAPTCHA / ABORTED — never retry spam!
        if (res.code === 'RATE_LIMITED' || res.code === 'CAPTCHA' || res.code === 'ABORTED') {
          return res;
        }
        lastErr = res;
      }
      return lastErr;
    }

    async function search(input, opts = {}) {
      const cfg = typeof input === 'string' ? { ...opts, url: input } : { ...(input || {}), ...opts };
      const pages = Math.max(1, Math.min(MAX_PAGES, Math.floor(Number(cfg.pages) || 2)));
      const pageSize = Math.max(10, Math.min(100, Math.floor(Number(cfg.pageSize) || DEFAULT_PAGE_SIZE)));
      const stripPriceSort = cfg.stripPriceSort === true;
      const force = cfg.force === true;
      const requestId = cfg.requestId ? String(cfg.requestId).trim() : '';
      const startCursor = typeof cfg.startCursor === 'string' && cfg.startCursor.trim().length > 0 && cfg.startCursor.trim().length < 2000
        ? cfg.startCursor.trim()
        : '';

      let subdomain = ['general', 'auto', 're'].includes(cfg.subdomain) ? cfg.subdomain : 'general';
      let resolvedUrlParams = {};
      let params = {};
      let ssrUrl = '';
      let ssrPathKey = '';
      let isSeoUrl = false;
      let needsSsrFallback = false;

      await hydrateSessionCache();

      if (typeof cfg.url === 'string' && cfg.url.trim()) {
        const parsed = parseSearchUrl(cfg.url, { stripPriceSort });
        if (!parsed.ok) {
          return { ok: false, code: parsed.code, status: 0, retryAfterMs: null, message: parsed.message, items: [], nextCursor: null, resolvedParams: {} };
        }
        subdomain = parsed.subdomain;
        isSeoUrl = Boolean(parsed.needsSsrFallback);
        resolvedUrlParams = { ...parsed.params };
        ssrPathKey = `${parsed.host}${parsed.pathname.replace(/\/+$/, '')}`;
        const cachedInferred = getInferredParams(ssrPathKey);
        if (cachedInferred) {
          for (const [k, v] of Object.entries(cachedInferred)) {
            if (!resolvedUrlParams[k]) resolvedUrlParams[k] = v;
          }
        }
        if (cfg.resolvedParams && typeof cfg.resolvedParams === 'object') {
          for (const [k, v] of Object.entries(cfg.resolvedParams)) {
            if (SSR_SEARCH_PARAM_KEYS.has(k.toLowerCase()) && v !== undefined && v !== null && String(v).trim() !== '' && !resolvedUrlParams[k]) {
              resolvedUrlParams[k] = String(v).trim();
            }
          }
        }
        const hasResolvedExplicit = Object.keys(resolvedUrlParams).some(k => EXPLICIT_SEARCH_KEYS.has(k.toLowerCase()));
        needsSsrFallback = !startCursor && isSeoUrl && !hasResolvedExplicit;
        if (needsSsrFallback) ssrUrl = parsed.url;
        params = { ...resolvedUrlParams };
      } else {
        if (cfg.params && typeof cfg.params === 'object') {
          for (const [k, v] of Object.entries(cfg.params)) {
            if (KNOWN_SEARCH_PARAM_RE.test(k) && v !== undefined && v !== null && String(v).trim() !== '') {
              resolvedUrlParams[k] = String(v).trim();
            }
          }
        }
        if (typeof cfg.query === 'string' && cfg.query.trim()) resolvedUrlParams.query = cfg.query.trim();
        if (!resolvedUrlParams.lang) resolvedUrlParams.lang = 'ru';
        if (stripPriceSort && typeof resolvedUrlParams.sort === 'string' && /^prc\./i.test(resolvedUrlParams.sort)) {
          resolvedUrlParams.sort = 'lst.d';
        }
        if (!resolvedUrlParams.sort) resolvedUrlParams.sort = 'lst.d';
        params = { ...resolvedUrlParams };
      }

      const appliedOverrides = {};
      if (cfg.filterOverrides && typeof cfg.filterOverrides === 'object') {
        for (const k of ['rgn', 'cnd', 'prc']) {
          const val = cfg.filterOverrides[k];
          if (val !== undefined && val !== null && String(val).trim() !== '') {
            appliedOverrides[k] = String(val).trim();
            params[k] = appliedOverrides[k];
          }
        }
      }

      const cacheKey = buildCacheKey(params, subdomain, pages, stripPriceSort, ssrUrl, startCursor);
      if (!force) {
        const cached = getCached(cacheKey);
        if (cached) {
          return { ...cached, fromCache: true, items: cached.items.map(x => ({ ...x })) };
        }
      }

      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const extSignal = cfg.signal || null;
      const onExtAbort = () => { try { controller?.abort(); } catch { /* ignore */ } };
      if (extSignal) {
        if (extSignal.aborted) {
          return { ok: false, code: 'ABORTED', status: 0, retryAfterMs: null, message: USER_MESSAGES.ABORTED, items: [], nextCursor: null };
        }
        extSignal.addEventListener?.('abort', onExtAbort, { once: true });
      }
      if (requestId && controller) {
        cancelRequest(requestId);
        activeRequests.set(requestId, { controller, cancelled: false });
      }
      const activeSignal = controller?.signal || extSignal;

      const collected = [];
      let cursor = startCursor;
      let pagesFetched = 0;
      let total = null;
      const visitedCursors = new Set();
      if (startCursor) visitedCursors.add(startCursor);

      try {
        if (needsSsrFallback && ssrUrl) {
          const ssrRes = await enqueueNetwork(
            () => doFetch(ssrUrl, { accept: 'text/html,application/xhtml+xml', expectJson: false, signal: activeSignal }),
            activeSignal
          ).catch(err => ({
            ok: false,
            code: err?.code === 'ABORTED' ? 'ABORTED' : 'NETWORK_ERROR',
            status: 0,
            retryAfterMs: null,
            message: err?.code === 'ABORTED' ? USER_MESSAGES.ABORTED : USER_MESSAGES.NETWORK_ERROR
          }));

          if (!ssrRes.ok) {
            return { ok: false, code: ssrRes.code, status: ssrRes.status || 0, retryAfterMs: ssrRes.retryAfterMs || null, message: ssrRes.message, items: [] };
          }
          const extracted = extractSsrSearchPage(ssrRes.text, subdomain);
          if (extracted) {
            collected.push(...extracted.items);
            pagesFetched = 1;
            if (extracted.nextCursor) {
              cursor = extracted.nextCursor;
              visitedCursors.add(cursor);
            }
            for (const [k, v] of Object.entries(extracted.inferredParams)) {
              if (!resolvedUrlParams[k]) resolvedUrlParams[k] = v;
              if (!params[k]) params[k] = v;
            }
            for (const [k, v] of Object.entries(appliedOverrides)) {
              params[k] = v;
            }
            if (ssrPathKey && Object.keys(extracted.inferredParams).length) {
              setInferredParams(ssrPathKey, extracted.inferredParams);
            }
          }
        }

        const hasResolvedUrlParams = Object.keys(resolvedUrlParams).some(k => EXPLICIT_SEARCH_KEYS.has(k.toLowerCase()));
        const startPage = pagesFetched;

        for (let p = startPage; p < pages; p++) {
          if (p > 0 && !cursor) break;
          if (isSeoUrl && !hasResolvedUrlParams) break;
          if (activeSignal?.aborted) {
            return {
              ok: false,
              code: 'ABORTED',
              status: 0,
              retryAfterMs: null,
              message: USER_MESSAGES.ABORTED,
              items: deduplicateAds(collected)
            };
          }

          const pageRes = await fetchApiPage(params, cursor, pageSize, activeSignal);
          if (!pageRes.ok) {
            return {
              ok: false,
              code: pageRes.code,
              status: pageRes.status || 0,
              retryAfterMs: pageRes.retryAfterMs || null,
              message: pageRes.message,
              items: deduplicateAds(collected)
            };
          }

          for (let i = 0; i < pageRes.ads.length; i++) {
            const norm = normalizeAd(pageRes.ads[i], { subdomain });
            if (norm) collected.push(norm);
          }
          pagesFetched++;
          if (total === null && pageRes.total !== null) total = pageRes.total;

          if (!pageRes.nextCursor || visitedCursors.has(pageRes.nextCursor)) {
            cursor = '';
            break;
          }
          visitedCursors.add(pageRes.nextCursor);
          cursor = pageRes.nextCursor;
        }

        const deduped = deduplicateAds(collected);
        const safeNextCursor = (isSeoUrl && !hasResolvedUrlParams) ? null : (cursor || null);
        const result = {
          ok: true,
          subdomain,
          params: { ...params },
          resolvedParams: { ...resolvedUrlParams },
          items: deduped,
          pagesFetched,
          total,
          nextCursor: safeNextCursor,
          hasMore: Boolean(safeNextCursor),
          fromCache: false
        };
        setCached(cacheKey, result);
        return result;
      } finally {
        if (requestId) activeRequests.delete(requestId);
        if (extSignal && typeof extSignal.removeEventListener === 'function') {
          extSignal.removeEventListener('abort', onExtAbort);
        }
      }
    }

    return Object.freeze({
      search,
      cancelRequest,
      clearCache,
      getCacheSize
    });
  }

  const defaultClient = createClient();

  const api = Object.freeze({
    ENDPOINTS,
    CACHE_TTL_MS,
    MAX_CACHE_ENTRIES,
    DEFAULT_MIN_DELAY_MS,
    DEFAULT_MAX_DELAY_MS,
    isKufarHost,
    subdomainForHost,
    parseSearchUrl,
    normalizeAd,
    deduplicateAds,
    extractSsrSearchPage,
    detectBlockOrCaptcha,
    createClient,
    search: defaultClient.search,
    cancelRequest: defaultClient.cancelRequest,
    clearCache: defaultClient.clearCache,
    getCacheSize: defaultClient.getCacheSize
  });

  globalThis.KufarPlusApi = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})();
