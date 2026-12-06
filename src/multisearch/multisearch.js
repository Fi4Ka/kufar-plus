/* Kufar+ Multisearch unified feed controller (Step 4.3, v2.7.0).
 * Strict DOM-only rendering, zero tech jargon, local storage presets,
 * full integration with KufarPlus filters, notes, snapshots, and deal scorer. */
(() => {
  'use strict';

  const K = () => globalThis.KufarPlus || null;
  const PT = () => globalThis.KufarPriceTracker || null;
  const RD = () => globalThis.KufarPlusRepostDetector || null;
  const SR = () => globalThis.KufarPlusShadowReseller || null;
  const Scorer = () => globalThis.KufarPlusDealScorer || null;
  const Store = () => globalThis.KufarPlusMultisearchStore || null;

  const SEEN_DESC_STORAGE_KEY = 'kpSeenDescriptionsV1';
  const CATEGORY_PRESETS = Object.freeze({
    '': { label: 'Весь Куфар', url: '' },
    phones: { label: 'Телефоны', url: 'https://www.kufar.by/l/mobilnye-telefony' },
    laptops: { label: 'Компьютеры', url: 'https://www.kufar.by/l/kompyuternaya-tehnika' },
    auto: { label: 'Авто', url: 'https://auto.kufar.by/l/cars' },
    rent: { label: 'Аренда квартир', url: 'https://re.kufar.by/l/snyat/kvartiru' },
    realty: { label: 'Покупка квартир', url: 'https://re.kufar.by/l/kupit/kvartiru' },
    furniture: { label: 'Мебель', url: 'https://www.kufar.by/l/mebel' },
    bikes: { label: 'Велосипеды', url: 'https://www.kufar.by/l/velosipedy' }
  });

  function buildSourceInput(rawInput, categoryKey = '') {
    const text = String(rawInput ?? '').trim();
    if (text && /^https?:\/\//i.test(text)) {
      return { type: 'url', value: text };
    }
    const cat = CATEGORY_PRESETS[String(categoryKey || '')] || null;
    if (cat && cat.url) {
      if (text) {
        const u = new URL(cat.url);
        u.searchParams.set('query', text);
        return { type: 'url', value: u.href, label: `${cat.label}: ${text}` };
      }
      return { type: 'url', value: cat.url, label: cat.label };
    }
    if (text) {
      return { type: 'keyword', value: text };
    }
    return null;
  }

  // ---------- Pure helpers (exported for unit tests) ----------
  const REGION_MATCH_RE = Object.freeze({
    '7': /минск(?!ая)/i,
    '5': /минск(?:ая|ой|ий)|борисов|солигорск|молодечно|жодино|слуцк|дзержинск|вилейк/i,
    '1': /брест|баранович|пинск|кобрин|берёз|берез/i,
    '2': /гомел|мозыр|жлобин|светлогорск|речиц|калинкович/i,
    '3': /гродн|лид[аеуы]|слоним|волковыск|сморгон|новогруд/i,
    '4': /могил[её]в|бобруйск|горк[иа]|осипович|кричев/i,
    '6': /витебск|орш[аеу]|новополоцк|полоцк|постав|глубок/i
  });

  function buildFilterOverrides(filters = {}) {
    const out = {};
    if (filters.region) out.rgn = String(filters.region);
    if (filters.condition === 'new') out.cnd = '2';
    else if (filters.condition === 'used') out.cnd = '1';
    const minNum = filters.priceMin !== '' && filters.priceMin !== undefined ? Number(filters.priceMin) : NaN;
    const maxNum = filters.priceMax !== '' && filters.priceMax !== undefined ? Number(filters.priceMax) : NaN;
    const hasMin = Number.isFinite(minNum) && minNum > 0;
    const hasMax = Number.isFinite(maxNum) && maxNum > 0;
    if (hasMin || hasMax) {
      const lo = hasMin ? Math.floor(minNum * 100) : 0;
      const hi = hasMax ? Math.floor(maxNum * 100) : 1000000000;
      out.prc = `r:${lo},${hi}`;
    }
    return out;
  }

  function effectiveNumericPrice(ad) {
    if (!ad) return null;
    if (typeof ad.priceByn === 'number' && Number.isFinite(ad.priceByn) && ad.priceByn > 1) return ad.priceByn;
    if (typeof ad.priceUsd === 'number' && Number.isFinite(ad.priceUsd) && ad.priceUsd > 1) return ad.priceUsd;
    return null;
  }

  function buildKeywordParams(source, filters = {}) {
    const params = { lang: 'ru', sort: 'lst.d', ...buildFilterOverrides(filters) };
    if (source?.value) params.query = String(source.value).trim();
    return params;
  }

  function mergeAndDeduplicateResults(sourceBatches) {
    const map = new Map();
    for (let b = 0; b < (Array.isArray(sourceBatches) ? sourceBatches.length : 0); b++) {
      const batch = sourceBatches[b];
      if (!batch || !Array.isArray(batch.items)) continue;
      const chip = {
        sourceId: String(batch.sourceId || `src_${b}`),
        label: String(batch.label || 'Поиск'),
        colorIdx: Number.isFinite(Number(batch.colorIdx)) ? (Math.abs(Math.floor(Number(batch.colorIdx))) % 5) : (b % 5)
      };
      for (let i = 0; i < batch.items.length; i++) {
        const ad = batch.items[i];
        if (!ad || !ad.adId) continue;
        const prev = map.get(ad.adId);
        if (!prev) {
          map.set(ad.adId, { ...ad, _sources: [chip] });
        } else {
          if (!prev._sources.some(s => s.sourceId === chip.sourceId)) {
            prev._sources.push(chip);
          }
          if (!prev.imageUrl && ad.imageUrl) prev.imageUrl = ad.imageUrl;
          if (!prev.description && ad.description) prev.description = ad.description;
          if (!prev.paramsText && ad.paramsText) prev.paramsText = ad.paramsText;
          if ((prev.priceByn === null || prev.priceByn === undefined) && typeof ad.priceByn === 'number') prev.priceByn = ad.priceByn;
        }
      }
    }
    return Array.from(map.values());
  }

  const QUICK_MINUS_STOP_WORDS = new Set([
    'для', 'под', 'или', 'при', 'без', 'над', 'про', 'как', 'что', 'это', 'все',
    'продам', 'продаю', 'отдам', 'куплю', 'новый', 'новая', 'новое', 'новые',
    'хорошем', 'отличном', 'состоянии', 'срочно', 'торг', 'минск', 'беларусь', 'доставка'
  ]);

  function extractQuickMinusTokens(title, existingMinusWords = []) {
    const normTitle = String(title ?? '')
      .toLocaleLowerCase('ru-RU')
      .replace(/ё/g, 'е');
    const existingSet = new Set(
      (Array.isArray(existingMinusWords) ? existingMinusWords : [])
        .map(w => String(w ?? '').toLocaleLowerCase('ru-RU').replace(/ё/g, 'е').trim())
        .filter(Boolean)
    );
    const rawTokens = normTitle.match(/[a-zа-я0-9]+/gi) || [];
    const out = [];
    const seen = new Set();
    for (let i = 0; i < rawTokens.length && out.length < 6; i++) {
      const tok = rawTokens[i].trim();
      if (tok.length < 3 || QUICK_MINUS_STOP_WORDS.has(tok) || existingSet.has(tok) || seen.has(tok)) continue;
      seen.add(tok);
      out.push(tok);
    }
    return out;
  }

  function matchesWord(haystack, word) {
    const kp = K();
    if (kp && typeof kp.matchesMinusWord === 'function') return kp.matchesMinusWord(haystack, word);
    const norm = s => String(s || '').toLowerCase().replace(/ё/g, 'е');
    return norm(haystack).includes(norm(word));
  }

  function filterAndScoreItems(items, settings, opts = {}) {
    const list = Array.isArray(items) ? items : [];
    const s = settings && typeof settings === 'object' ? settings : {};
    const filtersObj = opts.filters || {};
    const showHidden = opts.showHidden === true;
    const sc = opts.scorer || Scorer();
    const tracker = opts.tracker || PT();
    const repostDet = opts.repostDetector || RD();
    const shadowDet = opts.shadowReseller || SR();
    const descCache = opts.seenDescByAd instanceof Map ? opts.seenDescByAd : seenDescByAd;
    const kp = K();

    const blockedIds = new Set((Array.isArray(s.blockedSellers) ? s.blockedSellers : []).map(x => String(x?.id || '')).filter(Boolean));
    const trustedIds = new Set((Array.isArray(s.trustedSellers) ? s.trustedSellers : []).map(x => String(x?.id || '')).filter(Boolean));
    const hiddenAdIds = new Set((Array.isArray(s.hiddenAds) ? s.hiddenAds : []).map(x => String(x?.adId || '')).filter(Boolean));
    const adNotesById = new Map((Array.isArray(s.adNotes) ? s.adNotes : []).map(n => [String(n.adId), n.note]));

    // Build strictly per-source market stats (never mix unrelated sources in an overall fallback!)
    const statsBySource = new Map();
    if (sc) {
      const grouped = new Map();
      for (const ad of list) {
        const srcId = ad._sources?.[0]?.sourceId || 'all';
        if (!grouped.has(srcId)) grouped.set(srcId, []);
        grouped.get(srcId).push(ad);
      }
      for (const [srcId, arr] of grouped) {
        const st = sc.buildMarketStats(arr);
        if (st && (st.all?.valid || st.new?.valid || st.used?.valid)) statsBySource.set(srcId, st);
      }
    }

    const minBound = filtersObj.priceMin !== '' && filtersObj.priceMin !== undefined ? Number(filtersObj.priceMin) : NaN;
    const maxBound = filtersObj.priceMax !== '' && filtersObj.priceMax !== undefined ? Number(filtersObj.priceMax) : NaN;
    const hasMin = Number.isFinite(minBound) && minBound > 0;
    const hasMax = Number.isFinite(maxBound) && maxBound > 0;
    const condFilter = String(filtersObj.condition || '');
    const regionFilter = String(filtersObj.region || '');
    const regionRe = regionFilter ? REGION_MATCH_RE[regionFilter] : null;
    const nowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
    const maxAgeHours = Number(filtersObj.maxAgeHours) || 0;
    const maxAgeMs = maxAgeHours > 0 ? maxAgeHours * 3600000 : 0;
    const onlyNew = filtersObj.onlyNew === true || opts.onlyNew === true;
    const baselineSeenIds = opts.baselineSeenIds instanceof Set
      ? opts.baselineSeenIds
      : (Array.isArray(opts.baselineSeenIds) ? new Set(opts.baselineSeenIds.map(String)) : null);
    const hasVisitBaseline = opts.hasVisitBaseline === true || Boolean(baselineSeenIds && baselineSeenIds.size > 0);

    const out = [];
    let hiddenCount = 0;
    let newCount = 0;

    for (let i = 0; i < list.length; i++) {
      const ad = list[i];
      if (!ad || !ad.adId) continue;

      // Client-side universal filter checks (covers URL sources too, supports BYN or USD fallback)
      if (condFilter && ad.condition !== condFilter) continue;
      if (regionRe && ad.region && !regionRe.test(ad.region)) continue;
      const effPrice = effectiveNumericPrice(ad);
      if (hasMin && (effPrice === null || effPrice < minBound)) continue;
      if (hasMax && (effPrice === null || effPrice > maxBound)) continue;

      const sellerId = String(ad.sellerId || '');
      const isTrusted = Boolean(sellerId && trustedIds.has(sellerId));
      const isBlockedSeller = Boolean(sellerId && blockedIds.has(sellerId));
      const isHiddenAd = hiddenAdIds.has(ad.adId);

      // Active KufarPlus profile filters for this ad's subdomain
      const activeProf = kp && typeof kp.getActiveFilters === 'function'
        ? kp.getActiveFilters(s, ad.subdomain || 'general')
        : (s.filterProfiles?.general || s.filters || {});
      const cachedDesc = descCache && typeof descCache.get === 'function' ? (descCache.get(String(ad.adId)) || '') : '';
      const haystack = `${ad.title || ''} ${ad.description || ''} ${ad.paramsText || ''} ${cachedDesc}`;

      const shadowReseller = (!ad.isCompany && shadowDet)
        ? shadowDet.observe({ ...ad, isTrustedSeller: isTrusted })
        : null;

      const combinedMinusWords = [];
      const seenMinus = new Set();
      for (const listSrc of [filtersObj.minusWords, activeProf.minusWords]) {
        if (!Array.isArray(listSrc)) continue;
        for (let m = 0; m < listSrc.length; m++) {
          const w = String(listSrc[m] || '').trim();
          if (w && !seenMinus.has(w)) { seenMinus.add(w); combinedMinusWords.push(w); }
        }
      }

      const isNewSinceLastVisit = typeof ad.isNewSinceLastVisit === 'boolean'
        ? ad.isNewSinceLastVisit
        : (hasVisitBaseline ? !(baselineSeenIds && baselineSeenIds.has(String(ad.adId))) : false);

      let hideReason = '';
      if (isBlockedSeller) hideReason = 'Продавец в чёрном списке';
      else if (isHiddenAd) hideReason = 'Скрытое объявление';
      else if (maxAgeMs > 0) {
        const pub = Number(ad.publishedAt);
        if (!Number.isFinite(pub) || pub <= 0 || (nowMs - pub) > maxAgeMs) {
          hideReason = 'Старше выбранного срока';
        }
      }
      if (!hideReason && !isTrusted) {
        for (let m = 0; m < combinedMinusWords.length; m++) {
          const w = combinedMinusWords[m];
          if (matchesWord(haystack, w)) { hideReason = `Минус-слово: «${w}»`; break; }
        }
        if (!hideReason && activeProf.hideNegotiable && ad.isNegotiable) hideReason = 'Договорная цена';
        if (!hideReason && activeProf.hideZeroOneByn && !ad.isNegotiable && typeof ad.priceByn === 'number' && ad.priceByn <= 1) hideReason = 'Цена 0 / 1 BYN';
        if (!hideReason && activeProf.hideCompanies && ad.isCompany) hideReason = 'Магазин / компания';
        if (!hideReason && activeProf.hideShadowResellers && shadowReseller?.isShadowReseller) hideReason = shadowReseller.badgeText || 'Серийный продавец';
        if (!hideReason && activeProf.hideVip && ad.isVip) hideReason = 'VIP / промо';
      }

      if (!hideReason && isNewSinceLastVisit) {
        newCount++;
      }

      if (onlyNew && hasVisitBaseline && !isNewSinceLastVisit) {
        hiddenCount++;
        continue;
      }

      if (hideReason) {
        hiddenCount++;
        if (!showHidden) continue;
      }

      // Plus-words highlight
      let matchedPlusWord = '';
      if (!hideReason && Array.isArray(activeProf.plusWords)) {
        for (const w of activeProf.plusWords) {
          if (w && matchesWord(haystack, w)) { matchedPlusWord = w; break; }
        }
      }

      // Local price tracker & seller signals
      if (tracker && s.trackPriceChanges !== false && typeof ad.priceByn === 'number' && ad.priceByn > 1) {
        tracker.observePrice?.(ad.adId, ad.priceByn);
      }
      const priceDelta = tracker?.getPriceDelta ? tracker.getPriceDelta(ad.adId) : null;
      const sellerSig = sellerId && tracker?.getSellerSignal ? tracker.getSellerSignal(sellerId) : null;

      const repost = (!hideReason && s.showRepostBadge !== false && repostDet)
        ? repostDet.observeAndDetect(ad)
        : null;

      // Deal score (strictly within own source stats — never mix unrelated sources)
      const primarySrcId = ad._sources?.[0]?.sourceId || 'all';
      const benchStats = statsBySource.get(primarySrcId) || null;
      const evaluation = sc && benchStats
        ? sc.scoreAd(ad, benchStats, {
            priceDropByn: priceDelta && priceDelta.direction === 'down' ? Math.abs(priceDelta.delta) : 0,
            priceDropPct: priceDelta && priceDelta.direction === 'down' && priceDelta.firstPrice > 0
              ? Math.round((Math.abs(priceDelta.delta) / priceDelta.firstPrice) * 100)
              : 0,
            isTrustedSeller: isTrusted,
            registeredAt: sellerSig?.registeredAt ?? null,
            isCompany: ad.isCompany === true,
            repostInfo: repost
          })
        : null;

      out.push({
        ad,
        sources: ad._sources || [],
        isTrusted,
        isHidden: Boolean(hideReason),
        isNewSinceLastVisit,
        hideReason,
        matchedPlusWord,
        priceDelta,
        repost,
        shadowReseller,
        note: adNotesById.get(ad.adId) || '',
        evaluation,
        currency: benchStats?.currency || ad.currency || 'BYN'
      });
    }

    return { items: out, hiddenCount, newCount };
  }

  function sortResultItems(items, sortMode = 'newest') {
    const arr = Array.isArray(items) ? [...items] : [];
    const priceOf = row => effectiveNumericPrice(row.ad);
    const tsOf = row => {
      const t = Number(row.ad?.publishedAt);
      return Number.isFinite(t) && t > 0 ? t : null;
    };
    arr.sort((a, b) => {
      if (sortMode === 'price_asc') {
        const pa = priceOf(a), pb = priceOf(b);
        if (pa === null && pb === null) return 0;
        if (pa === null) return 1;
        if (pb === null) return -1;
        return pa - pb;
      }
      if (sortMode === 'price_desc') {
        const pa = priceOf(a), pb = priceOf(b);
        if (pa === null && pb === null) return 0;
        if (pa === null) return 1;
        if (pb === null) return -1;
        return pb - pa;
      }
      if (sortMode === 'deal_score') {
        const sa = typeof a.evaluation?.score === 'number' ? a.evaluation.score : -1;
        const sb = typeof b.evaluation?.score === 'number' ? b.evaluation.score : -1;
        if (sb !== sa) return sb - sa;
      }
      const ta = tsOf(a);
      const tb = tsOf(b);
      if (ta === null && tb === null) return 0;
      if (ta === null) return 1;
      if (tb === null) return -1;
      if (sortMode === 'oldest') return ta - tb;
      return tb - ta;
    });
    return arr;
  }

  const MONTHS_SHORT_RU = Object.freeze([
    'янв.', 'фев.', 'мар.', 'апр.', 'мая', 'июн.',
    'июл.', 'авг.', 'сен.', 'окт.', 'ноя.', 'дек.'
  ]);

  function formatPublishedDate(ts, nowMs = Date.now()) {
    const num = Number(ts);
    if (!Number.isFinite(num) || num <= 0) return '';
    const d = new Date(num);
    if (!Number.isFinite(d.getTime())) return '';
    const now = new Date(Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now());
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const sameDay = d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate();
    if (sameDay) return `Сегодня, ${hh}:${mm}`;
    const yest = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    const isYesterday = d.getFullYear() === yest.getFullYear() &&
      d.getMonth() === yest.getMonth() &&
      d.getDate() === yest.getDate();
    if (isYesterday) return `Вчера, ${hh}:${mm}`;
    const monthStr = MONTHS_SHORT_RU[d.getMonth()] || '';
    if (d.getFullYear() === now.getFullYear()) {
      return `${d.getDate()} ${monthStr}, ${hh}:${mm}`;
    }
    return `${d.getDate()} ${monthStr} ${d.getFullYear()}`;
  }

  // ---------- Safe URL / formatting helpers ----------
  function isSafeKufarLink(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
    try {
      const u = new URL(rawUrl.trim());
      if (u.protocol !== 'https:' || u.username || u.password) return '';
      const host = u.hostname.toLowerCase();
      if (host !== 'kufar.by' && !host.endsWith('.kufar.by')) return '';
      return u.href;
    } catch {
      return '';
    }
  }

  function formatPrice(ad) {
    if (!ad) return 'Цена не указана';
    if (ad.isNegotiable) return 'Договорная';
    const fmt = n => {
      const r = Math.round(n * 100) / 100;
      const s = Number.isInteger(r) ? String(r) : r.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
      return s.replace(/\B(?=(\d{3})+(?!\d))/g, '\u00a0');
    };
    if (typeof ad.priceByn === 'number' && ad.priceByn > 0) return `${fmt(ad.priceByn)} BYN`;
    if (typeof ad.priceUsd === 'number' && ad.priceUsd > 0) return `${fmt(ad.priceUsd)} $`;
    return 'Договорная';
  }

  function sendRuntimeMessage(payload) {
    return new Promise(resolve => {
      const sendFn = globalThis.chrome?.runtime?.sendMessage;
      if (typeof sendFn !== 'function') { resolve(null); return; }
      let settled = false;
      const done = val => { if (!settled) { settled = true; resolve(val || null); } };
      try {
        const ret = sendFn.call(globalThis.chrome.runtime, payload, reply => {
          void globalThis.chrome?.runtime?.lastError;
          done(reply);
        });
        if (ret && typeof ret.then === 'function') ret.then(done, () => done(null));
      } catch {
        done(null);
      }
    });
  }

  // ---------- UI Controller ----------
  let store = null;
  let settings = null;
  let sourceBatches = [];
  let cursorsBySource = new Map();
  let resolvedParamsBySource = new Map();
  let running = false;
  let activeRequestId = '';
  let stopRequested = false;
  let toastTimer = null;
  let presetDialogMode = 'create';
  let noteDialogAd = null;
  let savedSnapshotIds = new Set();
  const seenDescByAd = new Map();
  const linkedResurrectedInSession = new Set();
  let sessionBaselineSeenIds = new Set();
  let sessionHasBaseline = false;

  function loadSeenDescriptions() {
    return new Promise(resolve => {
      try {
        const getFn = globalThis.chrome?.storage?.local?.get;
        if (typeof getFn !== 'function') { resolve(); return; }
        let settled = false;
        const done = res => {
          if (settled) return;
          settled = true;
          const raw = res?.[SEEN_DESC_STORAGE_KEY];
          const entries = Array.isArray(raw?.entries) ? raw.entries : [];
          for (let i = 0; i < entries.length; i++) {
            const row = entries[i];
            if (Array.isArray(row) && row[0] && typeof row[1] === 'string' && row[1]) {
              seenDescByAd.set(String(row[0]), row[1]);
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

  function initTooltips() {
    if (typeof document === 'undefined' || !document.body) return;
    if (document.getElementById('kp-ms-tooltip')) return;
    const tooltip = document.createElement('div');
    tooltip.className = 'kp-float-tooltip';
    tooltip.id = 'kp-ms-tooltip';
    tooltip.setAttribute('role', 'tooltip');
    tooltip.hidden = true;
    document.body.appendChild(tooltip);
    let owner = null;
    let pinnedByClick = false;
    const find = target => target?.closest?.('[data-kp-tip]');
    const hide = () => {
      if (owner) owner.removeAttribute('aria-describedby');
      owner = null;
      pinnedByClick = false;
      tooltip.hidden = true;
    };
    const reposition = () => {
      if (!owner || tooltip.hidden) return;
      const r = owner.getBoundingClientRect();
      const rect = tooltip.getBoundingClientRect();
      const margin = 10;
      const left = Math.max(margin, Math.min(window.innerWidth - rect.width - margin, r.left + r.width / 2 - rect.width / 2));
      let top = r.bottom + 9;
      if (top + rect.height > window.innerHeight - margin) top = Math.max(margin, r.top - rect.height - 9);
      tooltip.style.left = left + 'px';
      tooltip.style.top = top + 'px';
    };
    const show = (el, pin = false) => {
      if (!el) return hide();
      const message = el.dataset?.kpTip || el.getAttribute?.('data-kp-tip') || '';
      if (!message) return hide();
      if (owner && owner !== el) owner.removeAttribute('aria-describedby');
      owner = el;
      pinnedByClick = Boolean(pin);
      tooltip.textContent = message;
      tooltip.hidden = false;
      owner.setAttribute('aria-describedby', tooltip.id);
      reposition();
    };
    const onHoverIn = e => {
      const el = find(e.target);
      if (el) {
        if (pinnedByClick && owner === el) return;
        show(el, false);
      }
    };
    const onHoverOut = e => {
      if (!pinnedByClick && owner && !owner.contains(e.relatedTarget)) hide();
    };
    document.addEventListener('pointerover', onHoverIn);
    document.addEventListener('mouseover', onHoverIn);
    document.addEventListener('pointerout', onHoverOut);
    document.addEventListener('mouseout', onHoverOut);
    document.addEventListener('focusin', e => {
      const el = find(e.target);
      if (el) {
        if (pinnedByClick && owner === el) return;
        show(el, false);
      }
    });
    document.addEventListener('focusout', e => {
      if (!pinnedByClick && owner && !owner.contains(e.relatedTarget)) hide();
    });
    document.addEventListener('click', e => {
      const el = find(e.target);
      if (el && el.classList?.contains('kp-hint')) {
        e.preventDefault();
        e.stopPropagation();
        if (owner === el && !tooltip.hidden && pinnedByClick) hide();
        else show(el, true);
        return;
      }
      if (pinnedByClick && owner && !owner.contains(e.target)) hide();
    }, true);
    document.addEventListener('keydown', e => { if (e.key === 'Escape') hide(); });
    window.addEventListener('scroll', hide, true);
    window.addEventListener('resize', hide);
  }

  const $ = id => (typeof document !== 'undefined' ? document.getElementById(id) : null);

  function applyTheme(mode) {
    if (typeof document === 'undefined') return;
    const m = ['light', 'dark', 'system'].includes(mode) ? mode : 'light';
    let isDark = m === 'dark';
    if (m === 'system' && typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      isDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    }
    document.documentElement.setAttribute('data-kp-theme', isDark ? 'dark' : 'light');
    const sel = $('msThemeSelect');
    if (sel) sel.value = m;
  }

  function showNotice(text, isError = false) {
    const el = $('msNotice');
    if (!el) return;
    if (!text) {
      el.hidden = true;
      el.textContent = '';
      el.classList.remove('is-error');
      return;
    }
    el.hidden = false;
    el.textContent = text;
    el.classList.toggle('is-error', isError);
  }

  function showToast(text, onUndo = null) {
    const el = $('msToast');
    if (!el) return;
    clearTimeout(toastTimer);
    el.replaceChildren();
    const span = document.createElement('span');
    span.textContent = text;
    el.appendChild(span);
    if (typeof onUndo === 'function') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ms-toast-undo';
      btn.textContent = 'Отменить';
      btn.addEventListener('click', () => {
        clearTimeout(toastTimer);
        el.hidden = true;
        onUndo();
      });
      el.appendChild(btn);
    }
    el.hidden = false;
    toastTimer = setTimeout(() => { el.hidden = true; }, onUndo ? 6000 : 3200);
  }

  function setProgress(visible, pct = 0, text = '') {
    const wrap = $('msProgressWrap');
    const fill = $('msProgressFill');
    const label = $('msProgressText');
    if (wrap) wrap.hidden = !visible;
    if (fill) fill.style.width = `${Math.max(0, Math.min(100, Math.round(pct)))}%`;
    if (label) label.textContent = text;
  }

  function activePreset() {
    return Store().getActivePreset(store);
  }

  function renderPresetsAndSources() {
    const preset = activePreset();
    const sel = $('msPresetSelect');
    if (sel) {
      sel.replaceChildren();
      for (const p of store.presets) {
        const opt = document.createElement('option');
        opt.value = p.id;
        opt.textContent = `${p.name} (${p.sources.length})`;
        sel.appendChild(opt);
      }
      sel.value = preset.id;
    }

    const cnt = $('msSourcesCount');
    if (cnt) cnt.textContent = `${preset.sources.length} / ${Store().MAX_SOURCES}`;

    const list = $('msSourcesList');
    if (list) {
      list.replaceChildren();
      preset.sources.forEach((src, idx) => {
        const chip = document.createElement('span');
        chip.className = `ms-source-chip ms-src-c${idx % 5}`;
        chip.title = src.value;

        const txt = document.createElement('span');
        txt.textContent = src.type === 'url' ? `🔗 ${src.label}` : src.label;

        const rm = document.createElement('button');
        rm.type = 'button';
        rm.className = 'ms-source-remove';
        rm.textContent = '×';
        rm.title = 'Удалить источник';
        rm.addEventListener('click', async () => {
          store = await Store().saveStore(Store().removeSourceFromPreset(store, preset.id, src.id));
          sourceBatches = sourceBatches.filter(b => b.sourceId !== src.id);
          cursorsBySource.delete(src.id);
          resolvedParamsBySource.delete(src.id);
          renderPresetsAndSources();
          renderResults();
        });

        chip.append(txt, rm);
        list.appendChild(chip);
      });
    }

    const f = preset.filters || Store().defaultFilters();
    if ($('msRegionSelect')) $('msRegionSelect').value = f.region || '';
    if ($('msPriceMin')) $('msPriceMin').value = f.priceMin || '';
    if ($('msPriceMax')) $('msPriceMax').value = f.priceMax || '';
    if ($('msConditionSelect')) $('msConditionSelect').value = f.condition || '';
    if ($('msAgeSelect')) $('msAgeSelect').value = String(f.maxAgeHours || 0);
    if ($('msSortSelect')) $('msSortSelect').value = f.sort || 'newest';
    if ($('msShowHiddenToggle')) $('msShowHiddenToggle').checked = f.showHidden === true;
    if ($('msOnlyNewToggle')) $('msOnlyNewToggle').checked = f.onlyNew === true;

    const minusList = $('msMinusList');
    if (minusList) {
      minusList.replaceChildren();
      const words = Array.isArray(f.minusWords) ? f.minusWords : [];
      for (let i = 0; i < words.length; i++) {
        const w = words[i];
        const chip = document.createElement('span');
        chip.className = 'ms-minus-chip';
        const txt = document.createElement('span');
        txt.textContent = w;
        const rm = document.createElement('button');
        rm.type = 'button';
        rm.className = 'ms-minus-chip-remove';
        rm.textContent = '×';
        rm.title = 'Удалить минус-слово';
        rm.addEventListener('click', () => {
          store = Store().removeMinusWordFromPreset(store, preset.id, w);
          renderPresetsAndSources();
          renderResults();
          Store().saveStore(store).catch(() => {});
        });
        chip.append(txt, rm);
        minusList.appendChild(chip);
      }
    }

    const full = preset.sources.length >= Store().MAX_SOURCES;
    if ($('msAddKeywordBtn')) $('msAddKeywordBtn').disabled = full;
    if ($('msGrabOpenTabBtn')) $('msGrabOpenTabBtn').disabled = full;
    if ($('msSearchBtn')) $('msSearchBtn').disabled = running || preset.sources.length === 0;
  }

  async function mutateSettings(mutator) {
    const kp = K();
    if (!kp) return;
    const run = async () => {
      const cur = await kp.loadSettings();
      mutator(cur);
      settings = await kp.saveSettings(cur);
    };
    if (typeof kp.withSettingsLock === 'function') await kp.withSettingsLock(run);
    else await run();
    renderResults();
  }

  function renderResults() {
    const grid = $('msGrid');
    const empty = $('msEmptyState');
    const statsBar = $('msStatsBar');
    const loadMoreWrap = $('msLoadMoreWrap');
    if (!grid) return;

    const preset = activePreset();
    const filters = preset.filters || Store().defaultFilters();
    const merged = mergeAndDeduplicateResults(sourceBatches);
    const { items: filtered, hiddenCount, newCount } = filterAndScoreItems(merged, settings, {
      filters,
      showHidden: filters.showHidden,
      baselineSeenIds: sessionBaselineSeenIds,
      hasVisitBaseline: sessionHasBaseline
    });
    const sorted = sortResultItems(filtered, filters.sort);

    const onlyNewLbl = $('msOnlyNewLabel');
    if (onlyNewLbl) {
      onlyNewLbl.textContent = sessionHasBaseline && merged.length > 0
        ? `Только новые (${newCount})`
        : 'Только новые';
    }

    if (statsBar) {
      if (!merged.length) {
        statsBar.textContent = '';
      } else {
        const hiddenPart = hiddenCount > 0
          ? (filters.showHidden ? ` · выделено скрытых: ${hiddenCount}` : ` · скрыто правилами: ${hiddenCount}`)
          : '';
        statsBar.textContent = `Показано: ${sorted.length} из ${merged.length}${hiddenPart}`;
      }
    }

    const hasMoreAny = Array.from(cursorsBySource.values()).some(Boolean);
    if (loadMoreWrap) loadMoreWrap.hidden = running || !hasMoreAny || !merged.length;

    grid.replaceChildren();
    if (!sorted.length) {
      if (empty) {
        empty.hidden = false;
        empty.textContent = merged.length
          ? (filters.onlyNew && sessionHasBaseline
            ? 'С прошлого визита новых объявлений пока нет.'
            : 'Все найденные объявления скрыты вашими фильтрами или чёрным списком.')
          : (preset.sources.length
            ? 'Нажмите «Собрать ленту», чтобы загрузить объявления из выбранных источников.'
            : 'Введите до 5 запросов, выберите раздел или нажмите «Взять с открытого Куфара», затем — «Собрать ленту».');
      }
      return;
    }
    if (empty) empty.hidden = true;

    for (const row of sorted) {
      const { ad, sources, isTrusted, isHidden, hideReason, matchedPlusWord, priceDelta, note, evaluation } = row;
      const card = document.createElement('article');
      card.className = 'ms-card';
      if (matchedPlusWord) card.classList.add('ms-card-plus');
      if (isTrusted) card.classList.add('ms-card-trusted');
      if (isHidden) card.classList.add('ms-card-hidden');
      if (ad.isCompany) card.classList.add('ms-card-company');

      const safeHref = isSafeKufarLink(ad.url) || `https://www.kufar.by/item/${encodeURIComponent(ad.adId)}`;
      const safeImg = isSafeKufarLink(ad.imageUrl);

      const media = document.createElement('a');
      media.className = 'ms-card-media';
      media.href = safeHref;
      media.target = '_blank';
      media.rel = 'noopener noreferrer';
      if (safeImg) {
        const img = document.createElement('img');
        img.className = 'ms-card-img';
        img.src = safeImg;
        img.alt = ad.title || 'Фото объявления';
        img.loading = 'lazy';
        media.appendChild(img);
      } else {
        const ph = document.createElement('div');
        ph.className = 'ms-card-img-placeholder';
        ph.textContent = 'Нет фото';
        media.appendChild(ph);
      }
      card.appendChild(media);

      const chips = document.createElement('div');
      chips.className = 'ms-card-chips';
      if (row.isNewSinceLastVisit) {
        const nb = document.createElement('span');
        nb.className = 'ms-new-badge';
        nb.setAttribute('data-kp-ui', '1');
        nb.textContent = 'Новое';
        chips.appendChild(nb);
      }
      for (const s of sources) {
        const ch = document.createElement('span');
        ch.className = `ms-source-chip ms-src-c${s.colorIdx}`;
        ch.textContent = s.label;
        chips.appendChild(ch);
      }
      if (matchedPlusWord) {
        const pw = document.createElement('span');
        pw.className = 'ms-source-chip ms-plus-chip';
        pw.textContent = `✦ ${matchedPlusWord}`;
        chips.appendChild(pw);
      }
      if (isTrusted) {
        const tr = document.createElement('span');
        tr.className = 'ms-source-chip ms-trusted-chip';
        tr.textContent = '✓ Надёжный';
        chips.appendChild(tr);
      }
      if (row.repost?.isRepost) {
        const rp = document.createElement('span');
        rp.className = row.repost.snapshotResurrected ? 'kp-resurrected-badge' : 'kp-repost-badge';
        rp.setAttribute('data-kp-ui', '1');
        rp.textContent = row.repost.badgeText;
        rp.title = row.repost.tooltipText;
        chips.appendChild(rp);
        if (row.repost.snapshotResurrected && row.repost.snapshotId) {
          const linkKey = `${row.repost.snapshotId}:${ad.adId}`;
          if (!linkedResurrectedInSession.has(linkKey)) {
            linkedResurrectedInSession.add(linkKey);
            sendRuntimeMessage({
              type: 'KP_SNAPSHOT_LINK_RESURRECTED',
              snapshotAdId: row.repost.snapshotId,
              payload: { adId: ad.adId, url: safeHref, priceByn: ad.priceByn, priceUsd: ad.priceUsd, at: Date.now() }
            });
          }
        }
      }
      if (row.shadowReseller?.isShadowReseller && (settings?.showRepostBadge !== false || settings?.showSellerSignal !== false)) {
        const srBadge = document.createElement('span');
        srBadge.className = 'kp-shadow-reseller-badge';
        srBadge.setAttribute('data-kp-ui', '1');
        srBadge.textContent = row.shadowReseller.badgeText;
        srBadge.title = row.shadowReseller.tooltipText;
        chips.appendChild(srBadge);
      }
      card.appendChild(chips);

      const body = document.createElement('div');
      body.className = 'ms-card-body';

      const priceRow = document.createElement('div');
      priceRow.className = 'ms-card-price-row';
      const priceEl = document.createElement('strong');
      priceEl.className = 'ms-card-price';
      priceEl.textContent = formatPrice(ad);
      priceRow.appendChild(priceEl);

      if (priceDelta && priceDelta.label) {
        const dropEl = document.createElement('span');
        dropEl.className = 'ms-card-price-drop';
        dropEl.textContent = priceDelta.label;
        priceRow.appendChild(dropEl);
      }

      if (evaluation && typeof evaluation.score === 'number') {
        const tone = evaluation.suspicious || evaluation.score < 5.0
          ? 'warn'
          : (evaluation.score >= 7.5 ? 'great' : 'neutral');
        const scEl = document.createElement('span');
        scEl.className = `ms-card-score kp-score-${tone}`;
        scEl.textContent = tone === 'warn' ? `⚠ ${evaluation.score.toFixed(1)}` : `★ ${evaluation.score.toFixed(1)}`;
        scEl.title = (evaluation.reasons || []).join(' · ');
        priceRow.appendChild(scEl);
      }
      body.appendChild(priceRow);

      const titleLink = document.createElement('a');
      titleLink.className = 'ms-card-title';
      titleLink.href = safeHref;
      titleLink.target = '_blank';
      titleLink.rel = 'noopener noreferrer';
      titleLink.textContent = ad.title || `Объявление ${ad.adId}`;
      body.appendChild(titleLink);

      const metaParts = [];
      if (ad.region) metaParts.push(ad.region);
      if (ad.condition === 'new') metaParts.push('Новое');
      else if (ad.condition === 'used') metaParts.push('Б/У');
      if (ad.isCompany) metaParts.push('Магазин');
      if (hideReason) metaParts.push(`Скрыто: ${hideReason}`);
      const dateStr = formatPublishedDate(ad.publishedAt);
      if (metaParts.length || dateStr) {
        const metaEl = document.createElement('div');
        metaEl.className = 'ms-card-meta';
        if (metaParts.length) {
          const txtSpan = document.createElement('span');
          txtSpan.textContent = metaParts.join(' · ');
          metaEl.appendChild(txtSpan);
        }
        if (dateStr) {
          if (metaParts.length) {
            const sep = document.createElement('span');
            sep.textContent = ' · ';
            metaEl.appendChild(sep);
          }
          const dateEl = document.createElement('span');
          dateEl.className = 'ms-card-date';
          dateEl.textContent = dateStr;
          metaEl.appendChild(dateEl);
        }
        body.appendChild(metaEl);
      }

      if (note) {
        const noteEl = document.createElement('div');
        noteEl.className = 'ms-card-note';
        noteEl.textContent = `📝 ${note}`;
        body.appendChild(noteEl);
      }

      if (evaluation && Array.isArray(evaluation.reasons) && evaluation.reasons.length) {
        const reasonsEl = document.createElement('div');
        reasonsEl.className = 'ms-card-reasons';
        reasonsEl.textContent = evaluation.reasons.slice(0, 2).join(' · ');
        body.appendChild(reasonsEl);
      }

      const actions = document.createElement('div');
      actions.className = 'ms-card-actions';

      const snapBtn = document.createElement('button');
      snapBtn.type = 'button';
      snapBtn.className = 'ms-act-btn';
      snapBtn.textContent = savedSnapshotIds.has(ad.adId) ? '★ Слепок ✓' : '★ Слепок';
      snapBtn.addEventListener('click', async () => {
        snapBtn.disabled = true;
        const reply = await sendRuntimeMessage({
          type: 'KP_SNAPSHOT_SAVE',
          snapshot: {
            adId: ad.adId,
            title: ad.title,
            url: safeHref,
            priceByn: ad.priceByn,
            priceUsd: typeof ad.priceUsd === 'number' && ad.priceUsd > 0 ? ad.priceUsd : null,
            priceText: formatPrice(ad),
            description: ad.description || '',
            imageUrl: safeImg,
            sellerId: ad.sellerId || ''
          }
        });
        snapBtn.disabled = false;
        if (reply?.ok) {
          savedSnapshotIds.add(ad.adId);
          if (reply.snapshot) RD()?.seedFromSnapshots?.([reply.snapshot]);
          snapBtn.textContent = '★ Слепок ✓';
          showToast('Слепок объявления сохранён');
        } else {
          showToast(reply?.error || 'Не удалось сохранить слепок');
        }
      });
      actions.appendChild(snapBtn);

      const noteBtn = document.createElement('button');
      noteBtn.type = 'button';
      noteBtn.className = 'ms-act-btn';
      noteBtn.textContent = note ? 'Заметка ✓' : 'Заметка';
      noteBtn.addEventListener('click', () => openNoteDialog(ad, safeHref, note));
      actions.appendChild(noteBtn);

      const hideAdBtn = document.createElement('button');
      hideAdBtn.type = 'button';
      hideAdBtn.className = 'ms-act-btn';
      hideAdBtn.textContent = 'Скрыть лот';
      hideAdBtn.addEventListener('click', async () => {
        const entry = { adId: ad.adId, title: ad.title || '', sellerId: ad.sellerId || '', url: safeHref, hiddenAt: Date.now() };
        await mutateSettings(s => {
          s.hiddenAds = [entry, ...(Array.isArray(s.hiddenAds) ? s.hiddenAds : []).filter(x => x.adId !== ad.adId)];
        });
        showToast('Объявление скрыто', () => mutateSettings(s => {
          s.hiddenAds = (Array.isArray(s.hiddenAds) ? s.hiddenAds : []).filter(x => x.adId !== ad.adId);
        }));
      });
      actions.appendChild(hideAdBtn);

      if (ad.sellerId) {
        const hideSellerBtn = document.createElement('button');
        hideSellerBtn.type = 'button';
        hideSellerBtn.className = 'ms-act-btn';
        hideSellerBtn.textContent = 'Скрыть продавца';
        hideSellerBtn.addEventListener('click', async () => {
          const sid = ad.sellerId;
          const kp = K();
          const sName = String(ad.sellerName || '').trim();
          const rec = { id: sid, name: sName, nameSource: sName ? 'auto' : 'unknown', profileUrl: kp ? kp.sellerProfileUrl(sid) : `https://www.kufar.by/user/${sid}`, note: '' };
          await mutateSettings(s => {
            s.trustedSellers = (Array.isArray(s.trustedSellers) ? s.trustedSellers : []).filter(x => x.id !== sid);
            if (!s.blockedSellers.some(x => x.id === sid)) s.blockedSellers.push(rec);
          });
          showToast('Продавец добавлен в чёрный список', () => mutateSettings(s => {
            s.blockedSellers = (Array.isArray(s.blockedSellers) ? s.blockedSellers : []).filter(x => x.id !== sid);
          }));
        });
        actions.appendChild(hideSellerBtn);
      }

      const quickMinusBtn = document.createElement('button');
      quickMinusBtn.type = 'button';
      quickMinusBtn.className = 'ms-act-btn ms-act-minus';
      quickMinusBtn.textContent = '− Минус-слово';
      quickMinusBtn.addEventListener('click', () => {
        const existingBar = body.querySelector?.('.ms-quick-minus-bar');
        if (existingBar) {
          existingBar.remove();
          return;
        }
        const curPreset = activePreset();
        const tokens = extractQuickMinusTokens(ad.title, curPreset.filters?.minusWords || []);
        if (!tokens.length) {
          showToast('Нет подходящих слов для исключения');
          return;
        }
        const bar = document.createElement('div');
        bar.className = 'ms-quick-minus-bar';
        const lbl = document.createElement('span');
        lbl.className = 'ms-quick-minus-label';
        lbl.textContent = 'Исключить слово:';
        bar.appendChild(lbl);
        for (let t = 0; t < tokens.length; t++) {
          const word = tokens[t];
          const wBtn = document.createElement('button');
          wBtn.type = 'button';
          wBtn.className = 'ms-quick-minus-word';
          wBtn.textContent = word;
          wBtn.addEventListener('click', () => {
            const pId = activePreset().id;
            const res = Store().addMinusWordToPreset(store, pId, word);
            if (!res.ok) { showToast(res.error); return; }
            if (res.full && !res.added.length) { showToast(`Максимум ${Store().MAX_MINUS_WORDS} минус-слов в одной подборке`); return; }
            if (res.duplicate) { showToast('Это минус-слово уже добавлено'); return; }
            store = res.store;
            renderPresetsAndSources();
            renderResults();
            Store().saveStore(store).catch(() => {});
            showToast(`Добавлено в минус-слова: «${word}»`, () => {
              store = Store().removeMinusWordFromPreset(store, pId, word);
              renderPresetsAndSources();
              renderResults();
              Store().saveStore(store).catch(() => {});
            });
          });
          bar.appendChild(wBtn);
        }
        body.appendChild(bar);
      });
      actions.appendChild(quickMinusBtn);

      body.appendChild(actions);
      card.appendChild(body);
      grid.appendChild(card);
    }
  }

  async function runSearch(loadMore = false) {
    const preset = activePreset();
    if (!preset || !preset.sources.length || running) return;
    const runPresetId = preset.id;

    running = true;
    stopRequested = false;
    showNotice('');
    if ($('msSearchBtn')) $('msSearchBtn').disabled = true;
    if ($('msStopBtn')) $('msStopBtn').hidden = false;
    if ($('msLoadMoreWrap')) $('msLoadMoreWrap').hidden = true;

    if (!loadMore) {
      sourceBatches = [];
      cursorsBySource.clear();
      resolvedParamsBySource.clear();
      sessionBaselineSeenIds = new Set(Array.isArray(preset.lastVisitSeenIds) ? preset.lastVisitSeenIds : []);
      sessionHasBaseline = sessionBaselineSeenIds.size > 0;
    }

    const totalSources = preset.sources.length;
    const filters = preset.filters || Store().defaultFilters();
    const filterOverrides = buildFilterOverrides(filters);

    try {
      for (let i = 0; i < totalSources; i++) {
        if (stopRequested) break;
        const src = preset.sources[i];
        const prevCursor = loadMore ? cursorsBySource.get(src.id) : '';
        if (loadMore && !prevCursor) continue;

        setProgress(true, (i / totalSources) * 100, `Загружаем источник ${i + 1} из ${totalSources}: «${src.label}»…`);
        const reqId = `ms-${Date.now()}-${i}`;
        activeRequestId = reqId;

        const payload = src.type === 'url'
          ? {
              type: 'KP_API_SEARCH',
              url: src.value,
              resolvedParams: loadMore ? resolvedParamsBySource.get(src.id) : undefined,
              filterOverrides,
              pages: 1,
              pageSize: 30,
              startCursor: prevCursor || undefined,
              requestId: reqId
            }
          : { type: 'KP_API_SEARCH', params: buildKeywordParams(src, filters), subdomain: 'general', pages: 1, pageSize: 30, startCursor: prevCursor || undefined, requestId: reqId };

        const res = await sendRuntimeMessage(payload);
        activeRequestId = '';

        if (stopRequested) break;
        if (!res || !res.ok) {
          showNotice(res?.message || `Не удалось загрузить источник «${src.label}».`, true);
          if (res?.code === 'RATE_LIMITED' || res?.code === 'CAPTCHA') break;
          continue;
        }

        const existing = sourceBatches.find(b => b.sourceId === src.id);
        if (existing) existing.items.push(...(res.items || []));
        else sourceBatches.push({ sourceId: src.id, label: src.label, colorIdx: i % 5, items: [...(res.items || [])] });

        cursorsBySource.set(src.id, res.nextCursor || '');
        if (res.resolvedParams && typeof res.resolvedParams === 'object') {
          resolvedParamsBySource.set(src.id, res.resolvedParams);
        }
        renderResults();
      }
      const stillSamePreset = activePreset()?.id === runPresetId;
      setProgress(true, 100, stopRequested ? 'Сбор остановлен' : 'Готово');
      if (!stopRequested && stillSamePreset) {
        const allLoadedIds = mergeAndDeduplicateResults(sourceBatches).map(a => a.adId).filter(Boolean);
        if (allLoadedIds.length > 0 && typeof Store().updatePresetVisitSnapshot === 'function') {
          store = Store().updatePresetVisitSnapshot(store, runPresetId, allLoadedIds, Date.now());
          Store().saveStore(store).catch(() => {});
        }
      }
    } finally {
      running = false;
      activeRequestId = '';
      if ($('msStopBtn')) $('msStopBtn').hidden = true;
      const curPreset = activePreset();
      if ($('msSearchBtn')) $('msSearchBtn').disabled = !curPreset || curPreset.sources.length === 0;
      setTimeout(() => { if (!running) setProgress(false); }, 900);
      if (curPreset?.id === runPresetId) renderResults();
    }
  }

  function stopSearch() {
    stopRequested = true;
    if (activeRequestId) {
      const reqId = activeRequestId;
      activeRequestId = '';
      sendRuntimeMessage({ type: 'KP_API_CANCEL', requestId: reqId });
    }
  }

  function openPresetDialog(mode) {
    const dlg = $('msPresetDialog');
    const title = $('msPresetDialogTitle');
    const input = $('msPresetNameInput');
    if (!dlg || !input) return;
    presetDialogMode = mode;
    if (mode === 'rename') {
      if (title) title.textContent = 'Переименовать подборку';
      input.value = activePreset().name;
    } else {
      if (title) title.textContent = 'Новая подборка';
      input.value = '';
    }
    if (typeof dlg.showModal === 'function') dlg.showModal();
    else dlg.setAttribute('open', '');
    input.focus();
  }

  function closeDialog(dlg) {
    if (!dlg) return;
    if (typeof dlg.close === 'function') dlg.close();
    else dlg.removeAttribute('open');
  }

  function openNoteDialog(ad, safeHref, currentNote) {
    const dlg = $('msNoteDialog');
    const title = $('msNoteDialogTitle');
    const input = $('msNoteInput');
    if (!dlg || !input) return;
    noteDialogAd = { ad, safeHref };
    if (title) title.textContent = ad.title ? `Заметка: ${ad.title.slice(0, 50)}` : `Заметка к объявлению ${ad.adId}`;
    input.value = currentNote || '';
    if (typeof dlg.showModal === 'function') dlg.showModal();
    else dlg.setAttribute('open', '');
    input.focus();
  }

  async function init() {
    if (typeof document === 'undefined' || !$('msGrid')) return;
    const kp = K();
    const st = Store();
    if (!kp || !st) return;

    settings = await kp.loadSettings();
    applyTheme(settings.siteTheme);
    try { await PT()?.load(); } catch { /* ignore */ }
    try { await RD()?.load(); } catch { /* ignore */ }
    try { await SR()?.load(); } catch { /* ignore */ }
    try { await loadSeenDescriptions(); } catch { /* ignore */ }
    initTooltips();
    const seedsReply = await sendRuntimeMessage({ type: 'KP_SNAPSHOT_REPOST_SEEDS' });
    if (seedsReply?.ok && Array.isArray(seedsReply.seeds) && seedsReply.seeds.length) {
      RD()?.seedFromSnapshots?.(seedsReply.seeds);
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('pagehide', () => {
        RD()?.flush?.();
        SR()?.flush?.();
      });
    }
    store = await st.loadStore();

    const idsReply = await sendRuntimeMessage({ type: 'KP_SNAPSHOT_IDS' });
    if (idsReply?.ok && Array.isArray(idsReply.ids)) {
      savedSnapshotIds = new Set(idsReply.ids.map(String));
    }

    renderPresetsAndSources();
    renderResults();

    kp.watchSettings(next => {
      settings = next;
      applyTheme(next.siteTheme);
      renderResults();
    });

    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      try {
        window.matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => {
          if (settings?.siteTheme === 'system') applyTheme('system');
        });
      } catch { /* ignore */ }
    }

    $('msThemeSelect')?.addEventListener('change', async e => {
      const nextTheme = e.target.value;
      applyTheme(nextTheme);
      await mutateSettings(s => { s.siteTheme = nextTheme; });
    });

    $('msPresetSelect')?.addEventListener('change', async e => {
      stopSearch();
      store.activePresetId = e.target.value;
      store = await st.saveStore(store);
      sourceBatches = [];
      cursorsBySource.clear();
      resolvedParamsBySource.clear();
      sessionBaselineSeenIds = new Set();
      sessionHasBaseline = false;
      renderPresetsAndSources();
      renderResults();
    });

    $('msNewPresetBtn')?.addEventListener('click', () => openPresetDialog('create'));
    $('msRenamePresetBtn')?.addEventListener('click', () => openPresetDialog('rename'));
    $('msDeletePresetBtn')?.addEventListener('click', async () => {
      stopSearch();
      const prevSnapshot = st.normalizeStore(store);
      const p = activePreset();
      const res = st.deletePreset(store, p.id);
      store = await st.saveStore(res.store);
      sourceBatches = [];
      cursorsBySource.clear();
      resolvedParamsBySource.clear();
      sessionBaselineSeenIds = new Set();
      sessionHasBaseline = false;
      renderPresetsAndSources();
      renderResults();
      showToast(res.clearedLast ? 'Подборка очищена' : 'Подборка удалена', async () => {
        store = await st.saveStore(prevSnapshot);
        renderPresetsAndSources();
        renderResults();
      });
    });

    $('msPresetDialogCancel')?.addEventListener('click', () => closeDialog($('msPresetDialog')));
    $('msPresetDialogSave')?.addEventListener('click', async () => {
      const val = $('msPresetNameInput')?.value || '';
      const res = presetDialogMode === 'rename'
        ? st.renamePreset(store, activePreset().id, val)
        : st.createPreset(store, val);
      if (!res.ok) { showToast(res.error); return; }
      if (presetDialogMode === 'create') {
        stopSearch();
        sourceBatches = [];
        cursorsBySource.clear();
        resolvedParamsBySource.clear();
        sessionBaselineSeenIds = new Set();
        sessionHasBaseline = false;
      }
      store = await st.saveStore(res.store);
      closeDialog($('msPresetDialog'));
      renderPresetsAndSources();
      renderResults();
    });

    $('msNoteDialogCancel')?.addEventListener('click', () => closeDialog($('msNoteDialog')));
    $('msNoteDialogSave')?.addEventListener('click', async () => {
      if (!noteDialogAd) return;
      const { ad, safeHref } = noteDialogAd;
      const noteText = kp.cleanNoteText($('msNoteInput')?.value || '');
      await mutateSettings(s => {
        const rest = (Array.isArray(s.adNotes) ? s.adNotes : []).filter(n => n.adId !== ad.adId);
        if (noteText) {
          rest.unshift({ adId: ad.adId, title: ad.title || '', sellerId: ad.sellerId || '', url: safeHref, note: noteText, updatedAt: Date.now() });
        }
        s.adNotes = rest;
      });
      closeDialog($('msNoteDialog'));
      showToast(noteText ? 'Заметка сохранена' : 'Заметка удалена');
    });

    const addUnifiedSource = async () => {
      const inp = $('msKeywordInput');
      const catSel = $('msCategorySelect');
      const rawVal = inp ? inp.value : '';
      const catKey = catSel ? catSel.value : '';
      const built = buildSourceInput(rawVal, catKey);
      if (!built) { showToast('Введите запрос или выберите раздел'); return; }
      const res = st.addSourceToPreset(store, activePreset().id, built);
      if (!res.ok) { showToast(res.error); return; }
      if (res.full) { showToast(`Максимум ${st.MAX_SOURCES} источников в одной подборке`); return; }
      if (res.duplicate) { showToast('Этот источник уже добавлен'); return; }
      store = await st.saveStore(res.store);
      if (inp) inp.value = '';
      renderPresetsAndSources();
    };
    $('msAddKeywordBtn')?.addEventListener('click', addUnifiedSource);
    $('msKeywordInput')?.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); addUnifiedSource(); } });

    $('msGrabOpenTabBtn')?.addEventListener('click', async () => {
      const btn = $('msGrabOpenTabBtn');
      if (btn) btn.disabled = true;
      try {
        const reply = await sendRuntimeMessage({ type: 'KP_GRAB_OPEN_KUFAR_TAB' });
        if (!reply?.ok || !reply.url) {
          showToast(reply?.message || 'Откройте поиск или категорию на Kufar.by в соседней вкладке');
          return;
        }
        const res = st.addSourceToPreset(store, activePreset().id, { type: 'url', value: reply.url, label: reply.title || '' });
        if (!res.ok) { showToast(res.error || 'Не удалось добавить открытый поиск'); return; }
        if (res.full) { showToast(`Максимум ${st.MAX_SOURCES} источников в одной подборке`); return; }
        if (res.duplicate) { showToast('Этот поиск уже добавлен в подборку'); return; }
        store = await st.saveStore(res.store);
        renderPresetsAndSources();
        showToast('Поиск из открытой вкладки Куфара добавлен');
      } finally {
        const full = activePreset().sources.length >= st.MAX_SOURCES;
        if (btn) btn.disabled = full;
      }
    });

    const addMinusWord = () => {
      const inp = $('msMinusInput');
      if (!inp) return;
      const res = st.addMinusWordToPreset(store, activePreset().id, inp.value);
      if (!res.ok) { showToast(res.error); return; }
      if (res.full && !res.added.length) { showToast(`Максимум ${st.MAX_MINUS_WORDS} минус-слов в одной подборке`); return; }
      if (res.duplicate) { showToast('Это минус-слово уже добавлено'); return; }
      store = res.store;
      inp.value = '';
      renderPresetsAndSources();
      renderResults();
      st.saveStore(store).catch(() => {});
    };
    $('msAddMinusBtn')?.addEventListener('click', addMinusWord);
    $('msMinusInput')?.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); addMinusWord(); } });

    const onFilterChange = () => {
      const patch = {
        region: $('msRegionSelect')?.value || '',
        priceMin: $('msPriceMin')?.value || '',
        priceMax: $('msPriceMax')?.value || '',
        condition: $('msConditionSelect')?.value || '',
        maxAgeHours: Number($('msAgeSelect')?.value) || 0,
        sort: $('msSortSelect')?.value || 'newest',
        showHidden: Boolean($('msShowHiddenToggle')?.checked),
        onlyNew: Boolean($('msOnlyNewToggle')?.checked)
      };
      // Synchronously update in-memory store before async persist to prevent race with Search click
      store = st.updatePresetSettings(store, activePreset().id, patch);
      renderResults();
      st.saveStore(store).catch(() => {});
    };
    for (const id of ['msRegionSelect', 'msPriceMin', 'msPriceMax', 'msConditionSelect', 'msAgeSelect', 'msSortSelect', 'msShowHiddenToggle', 'msOnlyNewToggle']) {
      $(id)?.addEventListener('change', onFilterChange);
    }
    for (const id of ['msPriceMin', 'msPriceMax']) {
      $(id)?.addEventListener('keydown', e => {
        if (e.key === 'Enter') {
          e.preventDefault();
          onFilterChange();
          runSearch(false);
        }
      });
    }

    $('msSearchBtn')?.addEventListener('click', () => runSearch(false));
    $('msStopBtn')?.addEventListener('click', stopSearch);
    $('msLoadMoreBtn')?.addEventListener('click', () => runSearch(true));
    $('msClearResultsBtn')?.addEventListener('click', () => {
      stopSearch();
      sourceBatches = [];
      cursorsBySource.clear();
      sessionBaselineSeenIds = new Set();
      sessionHasBaseline = false;
      showNotice('');
      renderResults();
    });
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
  }

  const exported = Object.freeze({
    CATEGORY_PRESETS,
    buildSourceInput,
    buildKeywordParams,
    mergeAndDeduplicateResults,
    filterAndScoreItems,
    sortResultItems,
    formatPublishedDate,
    extractQuickMinusTokens,
    isSafeKufarLink,
    formatPrice
  });

  globalThis.KufarPlusMultisearch = exported;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exported;
  }
})();
