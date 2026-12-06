/* Kufar+ Market Evaluation & Deal Score UI module (Step 4.2, v2.7.0).
 * Runs in ISOLATED content script world (before content.js) and in Node.js unit tests.
 * Strict DOM-only rendering, zero tech jargon, local cache only (kpMarketCacheV1). */
(() => {
  'use strict';

  const CACHE_KEY = 'kpMarketCacheV1';
  const CACHE_TTL_MS = 10 * 60 * 1000;
  const MAX_CACHE_ENTRIES = 40;
  const PRICE_SORT_RE = /^(?:prc\.[ad]|price_(?:asc|desc))$/i;
  const NOISE_WORDS = new Set([
    'срочно', 'торг', 'минск', 'минске', 'беларусь', 'беларуси', 'доставка', 'обмен',
    'новый', 'новая', 'новое', 'новые', 'бу', 'оригинал', 'продам', 'продаю', 'продается',
    'продаётся', 'купить', 'отличном', 'хорошем', 'состоянии', 'идеал', 'идеальном',
    'цена', 'дешево', 'дёшево', 'недорого', 'возможен', 'рассрочка', 'халва', 'гарантия',
    'гарантии', 'не', 'на', 'в', 'с', 'по', 'для', 'от', 'до', 'и', 'или', 'без', 'под'
  ]);

  const memoryCache = new Map();
  let cacheLoaded = false;
  let cacheLoadPromise = null;
  let reqSeq = 0;

  let activeFeedUrl = '';
  let activeFeedRequestId = '';
  let activeFeedLoading = false;
  let activeFeedStatusText = '';
  let activeFeedExactStats = null;
  let activeFeedExactSample = 0;

  let activeItemAdId = '';
  let activeItemRequestId = '';
  let activeItemLoading = false;
  let activeItemStatusText = '';
  let activeItemResult = null;
  let lastFeedCtx = null;
  let lastItemCtx = null;
  let lastRenderedItemSig = '';
  const latestBargainByAd = new Map();
  let bargainAdviceListener = null;

  let tooltipPinnedBy = null;
  let tooltipListenersAttached = false;

  // ---------- Pure helpers ----------
  function scorer() {
    return globalThis.KufarPlusDealScorer || null;
  }

  function formatMoney(n) {
    if (typeof n !== 'number' || !Number.isFinite(n)) return '—';
    const r = Math.round(n * 100) / 100;
    const s = Number.isInteger(r) ? String(r) : r.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
    return s.replace(/\B(?=(\d{3})+(?!\d))/g, '\u00a0');
  }

  function isPriceSortedUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
    try {
      const u = new URL(rawUrl, 'https://www.kufar.by/');
      const sort = String(u.searchParams.get('sort') || '').trim();
      if (PRICE_SORT_RE.test(sort)) return true;
      const segs = u.pathname.split('/').filter(Boolean);
      for (let i = 0; i < segs.length; i++) {
        const seg = segs[i];
        if (/^s~(?:prc\.[ad]|price_(?:asc|desc))$/i.test(seg)) return true;
      }
    } catch { /* ignore */ }
    return false;
  }

  function isSafeKufarImageUrl(rawUrl) {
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

  function buildItemSearchQuery(title) {
    const cleaned = String(title || '')
      .toLowerCase()
      .replace(/ё/g, 'е')
      .replace(/б\/у/gi, ' ')
      .replace(/[^a-zа-я0-9+\-.]+/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned) return '';
    const tokens = cleaned.split(' ');
    const out = [];
    const seen = new Set();
    for (let i = 0; i < tokens.length && out.length < 5; i++) {
      const t = tokens[i].replace(/^[+\-.]+|[+\-.]+$/g, '');
      const isShortModel = /^[a-z]$/i.test(t) && out.length > 0;
      const isRoomToken = /^[1-6]-?комн\.?$/i.test(t);
      if ((!isShortModel && !isRoomToken && t.length < 2) || NOISE_WORDS.has(t) || seen.has(t)) continue;
      if (/^\d{1,2}$/.test(t) && out.length === 0) continue;
      seen.add(t);
      out.push(t);
    }
    return out.join(' ').slice(0, 60).trim();
  }

  function computeScalePositionPct(diffPct) {
    if (typeof diffPct !== 'number' || !Number.isFinite(diffPct)) return 50;
    const clamped = Math.max(-50, Math.min(50, diffPct));
    const pct = Math.round(50 + (clamped / 50) * 46);
    return Math.max(4, Math.min(96, pct));
  }

  function scoreTone(evaluation) {
    if (!evaluation || typeof evaluation.score !== 'number') return 'neutral';
    if (evaluation.suspicious || evaluation.score < 5.0) return 'warn';
    if (evaluation.score >= 7.5) return 'great';
    return 'neutral';
  }

  function formatScoreLabel(evaluation) {
    const val = evaluation.score.toFixed(1);
    const tone = scoreTone(evaluation);
    if (tone === 'warn') return `⚠ ${val}`;
    if (evaluation.level === 'great' && typeof evaluation.diffPct === 'number' && evaluation.diffPct <= -10) {
      return `★ ${val} · −${Math.abs(evaluation.diffPct)}%`;
    }
    return `★ ${val}`;
  }

  function basisLabel(basis) {
    if (basis === 'new') return 'Новое';
    if (basis === 'used') return 'Б/У';
    return 'все похожие';
  }

  function feedCacheKey(rawUrl) {
    try {
      const u = new URL(String(rawUrl || ''), 'https://www.kufar.by/');
      const pairs = [];
      for (const [k, v] of u.searchParams.entries()) {
        if (k === 'sort' || k === 'cursor' || k === 'page') continue;
        pairs.push(`${k}=${v}`);
      }
      pairs.sort();
      return `feed|${u.hostname.toLowerCase()}${u.pathname}|${pairs.join('&')}`;
    } catch {
      return `feed|${String(rawUrl || '')}`;
    }
  }

  function itemCacheKey(subdomain, categoryId, query, regionId = '', configKey = '') {
    return `item|${subdomain || 'general'}|cat=${categoryId || ''}|rgn=${regionId || ''}|cfg=${configKey || ''}|q=${String(query || '').toLowerCase()}`;
  }

  function adConfigCachePart(ad) {
    const sc = scorer();
    if (!sc || typeof sc.extractAdConfig !== 'function' || !ad) return '';
    const cfg = sc.extractAdConfig(ad);
    return cfg ? `${cfg.kind}:${cfg.value}` : '';
  }

  function recordBargainAdvice(adId, advice, ctxCallback = null) {
    const id = String(adId || '').trim();
    if (!id) return;
    const prev = latestBargainByAd.get(id) || null;
    const same = (!prev && !advice) || (
      prev && advice &&
      prev.power === advice.power &&
      prev.targetLow === advice.targetLow &&
      prev.targetHigh === advice.targetHigh &&
      prev.currency === advice.currency
    );
    if (latestBargainByAd.has(id)) latestBargainByAd.delete(id);
    if (advice) {
      latestBargainByAd.set(id, { ...advice });
      while (latestBargainByAd.size > MAX_CACHE_ENTRIES) {
        const oldest = latestBargainByAd.keys().next().value;
        if (oldest === undefined) break;
        latestBargainByAd.delete(oldest);
      }
    }
    if (!same) {
      try { if (typeof ctxCallback === 'function') ctxCallback(id, advice || null); } catch { /* ignore */ }
      try { if (typeof bargainAdviceListener === 'function') bargainAdviceListener(id, advice || null); } catch { /* ignore */ }
    }
  }

  function getLatestBargainAdvice(adId) {
    const id = String(adId || '').trim();
    if (!id) return null;
    const val = latestBargainByAd.get(id);
    return val ? { ...val } : null;
  }

  function setBargainAdviceListener(fn) {
    bargainAdviceListener = typeof fn === 'function' ? fn : null;
  }

  // ---------- Fast in-memory cache (TTL 10 min, max 40; zero disk churn) ----------
  function hydrateCache() {
    cacheLoaded = true;
    return Promise.resolve();
  }

  function getCachedEntry(key, now = Date.now()) {
    const entry = memoryCache.get(key);
    if (!entry) return null;
    if (now - entry.ts >= CACHE_TTL_MS) {
      memoryCache.delete(key);
      return null;
    }
    memoryCache.delete(key);
    memoryCache.set(key, entry);
    return entry.value;
  }

  function setCachedEntry(key, value, now = Date.now()) {
    if (memoryCache.has(key)) memoryCache.delete(key);
    memoryCache.set(key, { ts: now, value });
    while (memoryCache.size > MAX_CACHE_ENTRIES) {
      const oldest = memoryCache.keys().next().value;
      if (oldest === undefined) break;
      memoryCache.delete(oldest);
    }
  }

  // ---------- Portal tooltip (#kp-score-tooltip) ----------
  function closeTooltip() {
    tooltipPinnedBy = null;
    if (typeof document !== 'undefined') {
      document.getElementById?.('kp-score-tooltip')?.remove();
    }
  }

  function attachTooltipGlobalListeners() {
    if (tooltipListenersAttached || typeof window === 'undefined' || typeof document === 'undefined') return;
    tooltipListenersAttached = true;
    try {
      window.addEventListener('keydown', e => {
        if (e.key === 'Escape') closeTooltip();
      });
      window.addEventListener('scroll', () => {
        if (document.getElementById?.('kp-score-tooltip')) closeTooltip();
      }, true);
      document.addEventListener('click', e => {
        const tip = document.getElementById?.('kp-score-tooltip');
        if (!tip) return;
        if (e.target && (e.target === tooltipPinnedBy || tip.contains?.(e.target))) return;
        closeTooltip();
      });
    } catch { /* ignore in minimal mocks */ }
  }

  function positionTooltip(tip, anchor) {
    if (!tip || !tip.style || !anchor || typeof anchor.getBoundingClientRect !== 'function') return;
    try {
      const r = anchor.getBoundingClientRect();
      const vw = (typeof window !== 'undefined' && window.innerWidth) || 1280;
      const vh = (typeof window !== 'undefined' && window.innerHeight) || 720;
      const tipW = 290;
      const tipH = 180;
      const left = Math.max(8, Math.min(vw - tipW - 8, Math.round(r.left)));
      const showAbove = r.bottom + tipH + 12 > vh && r.top > tipH + 12;
      const top = showAbove ? Math.max(8, Math.round(r.top - tipH - 8)) : Math.min(vh - 40, Math.round(r.bottom + 8));
      tip.style.left = `${left}px`;
      tip.style.top = `${top}px`;
    } catch { /* ignore */ }
  }

  function openTooltip(anchor, evaluation, currency, pinned = false) {
    if (typeof document === 'undefined' || !document.body || !evaluation) return null;
    attachTooltipGlobalListeners();
    closeTooltip();
    if (pinned) tooltipPinnedBy = anchor;

    const tip = document.createElement('div');
    tip.id = 'kp-score-tooltip';
    tip.className = 'kp-score-tooltip';
    tip.setAttribute('data-kp-ui', '1');
    tip.setAttribute('role', 'tooltip');

    const head = document.createElement('div');
    head.className = 'kp-score-tooltip-head';
    head.textContent = evaluation.suspicious
      ? `Осторожно: оценка ${evaluation.score.toFixed(1)} из 10`
      : `Оценка сделки: ${evaluation.score.toFixed(1)} из 10`;
    tip.appendChild(head);

    const sub = document.createElement('div');
    sub.className = 'kp-score-tooltip-sub';
    const curLabel = currency === 'USD' ? '$' : 'BYN';
    const diffStr = typeof evaluation.diffPct === 'number'
      ? (evaluation.diffPct > 0 ? `+${evaluation.diffPct}%` : `${evaluation.diffPct}%`)
      : '';
    sub.textContent = `Медиана: ${formatMoney(evaluation.median)} ${curLabel} (${basisLabel(evaluation.basis)}, ${evaluation.sampleSize} шт.)${diffStr ? ` · ${diffStr}` : ''}`;
    tip.appendChild(sub);

    const list = document.createElement('ul');
    list.className = 'kp-score-tooltip-list';
    const reasons = Array.isArray(evaluation.reasons) ? evaluation.reasons.slice(0, 5) : [];
    for (let i = 0; i < reasons.length; i++) {
      const li = document.createElement('li');
      const isWarn = evaluation.suspicious && i === 0;
      li.className = isWarn ? 'kp-score-tooltip-item kp-score-tooltip-warn' : 'kp-score-tooltip-item';
      li.textContent = String(reasons[i]);
      list.appendChild(li);
    }
    if (list.hasChildNodes()) tip.appendChild(list);

    document.body.appendChild(tip);
    positionTooltip(tip, anchor);
    return tip;
  }

  // ---------- Card score badge ----------
  function clearCardScoreBadge(card) {
    if (!card || card.nodeType !== 1) return;
    const row = card.querySelector?.(':scope > .kp-card-score-row');
    if (!row) return;
    row.querySelector?.('.kp-score-badge')?.remove();
    if (!row.hasChildNodes || !row.hasChildNodes()) row.remove();
  }

  function renderCardScoreBadge(card, evaluation, currency) {
    if (!card || card.nodeType !== 1 || typeof document === 'undefined') return;
    if (!evaluation || typeof evaluation.score !== 'number') {
      clearCardScoreBadge(card);
      return;
    }
    let row = card.querySelector?.(':scope > .kp-card-score-row');
    if (!row) {
      row = document.createElement('div');
      row.className = 'kp-card-score-row';
      row.setAttribute('data-kp-ui', '1');
      card.appendChild(row);
    }
    row.querySelector?.('.kp-score-badge')?.remove();
    const tone = scoreTone(evaluation);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `kp-score-badge kp-score-${tone}`;
    btn.setAttribute('data-kp-ui', '1');
    btn.textContent = formatScoreLabel(evaluation);
    btn.setAttribute('aria-label', `Оценка объявления ${evaluation.score.toFixed(1)} из 10`);

    btn.addEventListener('mouseenter', () => {
      if (!tooltipPinnedBy) openTooltip(btn, evaluation, currency, false);
    });
    btn.addEventListener('mouseleave', () => {
      if (!tooltipPinnedBy) closeTooltip();
    });
    btn.addEventListener('focus', () => {
      if (!tooltipPinnedBy) openTooltip(btn, evaluation, currency, false);
    });
    btn.addEventListener('blur', () => {
      if (!tooltipPinnedBy) closeTooltip();
    });
    btn.addEventListener('click', e => {
      e.preventDefault();
      e.stopPropagation();
      if (tooltipPinnedBy === btn) closeTooltip();
      else openTooltip(btn, evaluation, currency, true);
    });

    const firstChild = row.children ? row.children[0] : row.firstChild;
    if (firstChild) row.insertBefore(btn, firstChild);
    else row.appendChild(btn);
  }

  // ---------- Stats bar controls & Feed sync ----------
  function formatExactSummary(stats, sampleCount) {
    if (!stats || typeof stats !== 'object') return '';
    const unit = stats.currency === 'USD' ? '$' : 'BYN';
    const parts = [];
    if (stats.new?.valid && stats.used?.valid) {
      parts.push(`Новое: ${formatMoney(stats.new.median)} ${unit}`);
      parts.push(`Б/У: ${formatMoney(stats.used.median)} ${unit}`);
    } else if (stats.all?.valid) {
      parts.push(`Рынок: ${formatMoney(stats.all.median)} ${unit}`);
    } else if (stats.used?.valid) {
      parts.push(`Б/У: ${formatMoney(stats.used.median)} ${unit}`);
    } else if (stats.new?.valid) {
      parts.push(`Новое: ${formatMoney(stats.new.median)} ${unit}`);
    }
    if (!parts.length) return `Недостаточно цен для оценки (${sampleCount || 0} шт.)`;
    const cnt = stats.validAds || sampleCount || 0;
    return `${parts.join(' · ')} (${cnt} цен)`;
  }

  function removeFeedControls(statsBar) {
    if (!statsBar || statsBar.nodeType !== 1) return;
    statsBar.querySelector?.('.kp-market-sort-hint')?.remove();
    statsBar.querySelector?.('#kp-market-eval-btn')?.remove();
    statsBar.querySelector?.('#kp-market-eval-cancel')?.remove();
    statsBar.querySelector?.('#kp-market-eval-status')?.remove();
    statsBar.querySelector?.('#kp-add-multisearch-btn')?.remove();
    statsBar.querySelector?.('#kp-open-multisearch-link')?.remove();
  }

  function renderFeedControls(ctx, priceSorted) {
    const bar = ctx?.statsBar;
    if (!bar || bar.nodeType !== 1 || typeof document === 'undefined') return;
    removeFeedControls(bar);
    const draftMedian = bar.querySelector?.('.kp-stats-draft-median');
    if (draftMedian) draftMedian.hidden = Boolean(activeFeedExactStats);

    if (priceSorted && !activeFeedExactStats && !activeFeedLoading) {
      const hint = document.createElement('span');
      hint.className = 'kp-market-sort-hint';
      hint.setAttribute('data-kp-ui', '1');
      hint.textContent = 'Сортировка по цене — нажмите «Оценить рынок»';
      bar.appendChild(hint);
    }

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'kp-market-eval-btn';
    btn.className = 'kp-market-eval-btn';
    btn.setAttribute('data-kp-ui', '1');
    btn.disabled = activeFeedLoading;
    btn.textContent = activeFeedLoading ? 'Оцениваем…' : (activeFeedExactStats ? 'Обновить оценку' : 'Оценить рынок');
    btn.addEventListener('click', e => {
      e.preventDefault();
      e.stopPropagation();
      triggerFeedMarketEval(ctx, Boolean(activeFeedExactStats));
    });
    bar.appendChild(btn);

    if (activeFeedLoading) {
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.id = 'kp-market-eval-cancel';
      cancelBtn.className = 'kp-market-eval-cancel';
      cancelBtn.setAttribute('data-kp-ui', '1');
      cancelBtn.textContent = 'Отмена';
      cancelBtn.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        cancelFeedEval(ctx.sendMessage);
      });
      bar.appendChild(cancelBtn);
    }

    const addMsBtn = document.createElement('button');
    addMsBtn.type = 'button';
    addMsBtn.id = 'kp-add-multisearch-btn';
    addMsBtn.className = 'kp-ms-add-btn';
    addMsBtn.setAttribute('data-kp-ui', '1');
    addMsBtn.textContent = '+ В мультипоиск';
    addMsBtn.title = 'Добавить текущий поиск в активную подборку Мультипоиска';
    addMsBtn.addEventListener('click', async e => {
      e.preventDefault();
      e.stopPropagation();
      if (typeof ctx.sendMessage !== 'function') return;
      addMsBtn.disabled = true;
      const res = await ctx.sendMessage({ type: 'KP_MULTISEARCH_ADD_SOURCE', url: ctx.href });
      addMsBtn.disabled = false;
      if (!res || !res.ok) {
        activeFeedStatusText = res?.message || 'Не удалось добавить в мультипоиск.';
      } else if (res.full) {
        activeFeedStatusText = `В подборке «${res.presetName}» уже ${res.count} из ${res.max} источников`;
      } else if (res.duplicate) {
        activeFeedStatusText = `Уже в подборке «${res.presetName}» (${res.count}/${res.max})`;
      } else {
        activeFeedStatusText = `Добавлено в «${res.presetName}» (${res.count}/${res.max})`;
      }
      renderFeedControls(ctx, priceSorted);
      const curBar = ctx?.statsBar;
      if (curBar && res?.ok && !curBar.querySelector?.('#kp-open-multisearch-link')) {
        const openLink = document.createElement('button');
        openLink.type = 'button';
        openLink.id = 'kp-open-multisearch-link';
        openLink.className = 'kp-ms-open-link';
        openLink.setAttribute('data-kp-ui', '1');
        openLink.textContent = 'Открыть';
        openLink.addEventListener('click', ev => {
          ev.preventDefault();
          ev.stopPropagation();
          ctx.sendMessage({ type: 'KP_OPEN_MULTISEARCH' });
        });
        curBar.appendChild(openLink);
      }
    });
    bar.appendChild(addMsBtn);

    const status = document.createElement('span');
    status.id = 'kp-market-eval-status';
    status.className = 'kp-market-eval-status';
    status.setAttribute('data-kp-ui', '1');
    status.textContent = activeFeedStatusText || (activeFeedExactStats ? formatExactSummary(activeFeedExactStats, activeFeedExactSample) : '');
    if (status.textContent) bar.appendChild(status);
  }

  function cancelFeedEval(sendMessage) {
    if (!activeFeedRequestId) return;
    const reqId = activeFeedRequestId;
    activeFeedRequestId = '';
    activeFeedLoading = false;
    activeFeedStatusText = 'Оценка отменена';
    if (typeof sendMessage === 'function') {
      try { sendMessage({ type: 'KP_API_CANCEL', requestId: reqId }); } catch { /* ignore */ }
    }
    if (lastFeedCtx) syncFeed(lastFeedCtx);
  }

  async function triggerFeedMarketEval(ctx, force = false) {
    if (!ctx || typeof ctx.sendMessage !== 'function') return;
    await hydrateCache();
    const key = feedCacheKey(ctx.href);
    if (!force) {
      const cached = getCachedEntry(key);
      if (cached?.marketStats) {
        activeFeedExactStats = cached.marketStats;
        activeFeedExactSample = cached.sampleCount || 0;
        activeFeedStatusText = formatExactSummary(cached.marketStats, activeFeedExactSample);
        syncFeed(ctx);
        return;
      }
    }

    const reqId = `kp-feed-${Date.now()}-${++reqSeq}`;
    activeFeedRequestId = reqId;
    activeFeedLoading = true;
    activeFeedStatusText = 'Собираем цены по 3 страницам…';
    renderFeedControls(ctx, isPriceSortedUrl(ctx.href));

    const res = await ctx.sendMessage({
      type: 'KP_MARKET_EVAL',
      url: ctx.href,
      pages: 3,
      requestId: reqId,
      force
    });

    if (activeFeedRequestId !== reqId) return;
    activeFeedRequestId = '';
    activeFeedLoading = false;

    if (!res || !res.ok) {
      activeFeedStatusText = res?.message || 'Не удалось оценить рынок. Попробуйте позже.';
      renderFeedControls(ctx, isPriceSortedUrl(ctx.href));
      return;
    }

    activeFeedExactStats = res.marketStats || null;
    activeFeedExactSample = res.sampleCount || 0;
    activeFeedStatusText = formatExactSummary(activeFeedExactStats, activeFeedExactSample);
    if (activeFeedExactStats) {
      setCachedEntry(key, { marketStats: activeFeedExactStats, sampleCount: activeFeedExactSample });
    }
    syncFeed(lastFeedCtx || ctx);
  }

  function syncFeed(ctx) {
    if (!ctx || typeof ctx !== 'object') return;
    lastFeedCtx = ctx;
    const cards = Array.isArray(ctx.cards) ? ctx.cards : [];
    const sc = scorer();

    if (!ctx.enabled || ctx.showDealScore === false || !ctx.comparable || !sc) {
      for (let i = 0; i < cards.length; i++) clearCardScoreBadge(cards[i].slot);
      removeFeedControls(ctx.statsBar);
      closeTooltip();
      return;
    }

    if (activeFeedUrl !== ctx.href) {
      if (activeFeedRequestId && typeof ctx.sendMessage === 'function') {
        try { ctx.sendMessage({ type: 'KP_API_CANCEL', requestId: activeFeedRequestId }); } catch { /* ignore */ }
      }
      activeFeedRequestId = '';
      activeFeedLoading = false;
      activeFeedUrl = ctx.href;
      activeFeedExactStats = null;
      activeFeedExactSample = 0;
      activeFeedStatusText = '';
      const cached = getCachedEntry(feedCacheKey(ctx.href));
      if (cached?.marketStats) {
        activeFeedExactStats = cached.marketStats;
        activeFeedExactSample = cached.sampleCount || 0;
      } else if (!cacheLoaded) {
        hydrateCache().then(() => {
          if (activeFeedUrl === ctx.href && !activeFeedExactStats) {
            const late = getCachedEntry(feedCacheKey(ctx.href));
            if (late?.marketStats) {
              activeFeedExactStats = late.marketStats;
              activeFeedExactSample = late.sampleCount || 0;
              if (lastFeedCtx) syncFeed(lastFeedCtx);
            }
          }
        });
      }
    }

    const priceSorted = isPriceSortedUrl(ctx.href);
    renderFeedControls(ctx, priceSorted);

    let stats = activeFeedExactStats;
    if (!stats && !priceSorted) {
      const ads = cards.map(c => c.ad).filter(Boolean);
      const passive = sc.buildMarketStats(ads);
      if (passive && passive.all && passive.all.valid) {
        stats = passive;
      }
    }

    if (!stats) {
      for (let i = 0; i < cards.length; i++) clearCardScoreBadge(cards[i].slot);
      return;
    }

    for (let i = 0; i < cards.length; i++) {
      const item = cards[i];
      const ev = sc.scoreAd(item.ad, stats, item.context || {});
      renderCardScoreBadge(item.slot, ev, stats.currency);
    }
  }

  // ---------- Item detail page widget (#kp-item-market-widget) ----------
  function removeItemWidget() {
    lastRenderedItemSig = '';
    if (typeof document !== 'undefined') {
      document.getElementById?.('kp-item-market-widget')?.remove();
    }
  }

  function cancelItemEval(sendMessage) {
    if (!activeItemRequestId) return;
    const reqId = activeItemRequestId;
    activeItemRequestId = '';
    activeItemLoading = false;
    activeItemStatusText = 'Оценка отменена';
    if (typeof sendMessage === 'function') {
      try { sendMessage({ type: 'KP_API_CANCEL', requestId: reqId }); } catch { /* ignore */ }
    }
    if (lastItemCtx) syncItemWidget(lastItemCtx);
  }

  async function triggerItemMarketEval(ctx, force = false) {
    if (!ctx || !ctx.ad || typeof ctx.sendMessage !== 'function') return;
    await hydrateCache();
    const query = buildItemSearchQuery(ctx.ad.title);
    const params = {};
    if (ctx.ad.categoryId) params.cat = String(ctx.ad.categoryId);
    if (ctx.ad.regionId) params.rgn = String(ctx.ad.regionId);
    if (query) params.query = query;
    const key = itemCacheKey(ctx.ad.subdomain, ctx.ad.categoryId, query, ctx.ad.regionId, adConfigCachePart(ctx.ad));

    if (!force) {
      const cached = getCachedEntry(key);
      if (cached?.marketStats && scorer()) {
        const ev = scorer().scoreAd(ctx.ad, cached.marketStats, ctx.context || {});
        activeItemResult = {
          marketStats: cached.marketStats,
          configMatch: cached.configMatch || null,
          evaluation: ev,
          sampleCount: cached.sampleCount || 0
        };
        activeItemStatusText = cached.broadened ? 'Мало аналогов в области — показана оценка по всей Беларуси' : '';
        syncItemWidget(ctx);
        return;
      }
    }

    if (!query && !params.cat) {
      activeItemStatusText = 'Недостаточно данных в заголовке для поиска аналогов.';
      syncItemWidget(ctx);
      return;
    }

    const reqId = `kp-item-${Date.now()}-${++reqSeq}`;
    activeItemRequestId = reqId;
    activeItemLoading = true;
    activeItemStatusText = 'Ищем похожие объявления…';
    syncItemWidget(ctx);

    let res = await ctx.sendMessage({
      type: 'KP_MARKET_EVAL',
      query,
      params,
      subdomain: ctx.ad.subdomain || 'general',
      pages: 2,
      targetAd: ctx.ad,
      context: ctx.context || {},
      requestId: reqId,
      force
    });

    if (activeItemRequestId !== reqId) return;

    let broadened = false;
    const shouldBroaden = Boolean(
      res?.ok && params.rgn && (
        (res.sampleCount || 0) < 10 ||
        res.evaluation?.score === null ||
        res.configMatch?.applied === false
      )
    );
    if (shouldBroaden) {
      const wideParams = { ...params };
      delete wideParams.rgn;
      const wideRes = await ctx.sendMessage({
        type: 'KP_MARKET_EVAL',
        query,
        params: wideParams,
        subdomain: ctx.ad.subdomain || 'general',
        pages: 2,
        targetAd: ctx.ad,
        context: ctx.context || {},
        requestId: reqId,
        force
      });
      if (activeItemRequestId !== reqId) return;
      const gainedConfig = Boolean(wideRes?.configMatch?.applied && !res.configMatch?.applied);
      if (wideRes?.ok && (gainedConfig || (wideRes.sampleCount || 0) > (res.sampleCount || 0))) {
        res = wideRes;
        broadened = true;
      }
    }

    activeItemRequestId = '';
    activeItemLoading = false;

    if (!res || !res.ok) {
      activeItemStatusText = res?.message || 'Не удалось оценить объявление. Попробуйте позже.';
      syncItemWidget(lastItemCtx || ctx);
      return;
    }

    activeItemResult = {
      marketStats: res.marketStats,
      configMatch: res.configMatch || null,
      evaluation: res.evaluation,
      sampleCount: res.sampleCount || 0
    };
    activeItemStatusText = res.evaluation?.score === null
      ? 'Недостаточно похожих объявлений с ценой для расчёта.'
      : (broadened ? 'Мало аналогов в области — показана оценка по всей Беларуси' : '');
    if (res.marketStats) {
      setCachedEntry(key, {
        marketStats: res.marketStats,
        configMatch: res.configMatch || null,
        sampleCount: res.sampleCount || 0,
        broadened
      });
    }
    syncItemWidget(lastItemCtx || ctx);
  }

  function renderItemWidgetBody(bodyEl, result, ctx = null) {
    bodyEl.replaceChildren();
    const ev = result?.evaluation;
    const stats = result?.marketStats;
    if (!ev || typeof ev.score !== 'number') {
      if (ctx?.ad?.adId) recordBargainAdvice(ctx.ad.adId, null, ctx.onBargainAdvice);
      bodyEl.hidden = true;
      return;
    }
    bodyEl.hidden = false;

    const unit = stats?.currency === 'USD' ? '$' : 'BYN';
    const tone = scoreTone(ev);

    const cm = result?.configMatch;
    if (cm && cm.sliceLabel) {
      const cfgPill = document.createElement('div');
      cfgPill.className = cm.applied ? 'kp-imw-config-pill' : 'kp-imw-config-pill kp-imw-config-fallback';
      cfgPill.textContent = cm.applied
        ? `Сравнение: ${cm.sliceLabel} (${cm.sampleSize} лотов)`
        : `По ${cm.sliceLabel} мало аналогов — общая выборка`;
      bodyEl.appendChild(cfgPill);
    }

    const summary = document.createElement('div');
    summary.className = 'kp-imw-summary';

    const pill = document.createElement('span');
    pill.className = `kp-imw-score kp-score-${tone}`;
    pill.textContent = formatScoreLabel(ev);

    const diff = document.createElement('span');
    diff.className = 'kp-imw-diff';
    if (typeof ev.diffPct === 'number') {
      diff.textContent = ev.diffPct === 0
        ? 'Ровно по медиане'
        : (ev.diffPct < 0 ? `${ev.diffPct}% от медианы` : `+${ev.diffPct}% от медианы`);
    }

    const med = document.createElement('span');
    med.className = 'kp-imw-median';
    med.textContent = `Медиана: ${formatMoney(ev.median)} ${unit} (${basisLabel(ev.basis)}, ${ev.sampleSize} шт.)`;

    summary.append(pill, diff, med);
    bodyEl.appendChild(summary);

    // Horizontal scale
    const scale = document.createElement('div');
    scale.className = 'kp-imw-scale';

    const labels = document.createElement('div');
    labels.className = 'kp-imw-scale-labels';
    for (const lbl of ['Дёшево', 'Медиана', 'Дорого']) {
      const s = document.createElement('span');
      s.textContent = lbl;
      labels.appendChild(s);
    }

    const track = document.createElement('div');
    track.className = 'kp-imw-scale-track';
    const mid = document.createElement('span');
    mid.className = 'kp-imw-scale-mid';
    const dot = document.createElement('span');
    dot.className = 'kp-imw-scale-dot';
    dot.style.left = `${computeScalePositionPct(ev.diffPct)}%`;
    track.append(mid, dot);

    scale.append(labels, track);
    bodyEl.appendChild(scale);

    // Reasons list (3-4 factors)
    const reasons = Array.isArray(ev.reasons) ? ev.reasons.slice(0, 4) : [];
    if (reasons.length) {
      const ul = document.createElement('ul');
      ul.className = 'kp-imw-reasons';
      for (let i = 0; i < reasons.length; i++) {
        const li = document.createElement('li');
        li.className = 'kp-imw-reason';
        li.textContent = String(reasons[i]);
        ul.appendChild(li);
      }
      bodyEl.appendChild(ul);
    }

    // Bargain Advisor block (.kp-imw-bargain)
    const sc = scorer();
    if (sc && typeof sc.computeBargainAdvice === 'function' && ctx?.ad) {
      const advice = sc.computeBargainAdvice(ctx.ad, stats, { ...(ctx.context || {}), evaluation: ev });
      recordBargainAdvice(ctx.ad.adId, advice, ctx.onBargainAdvice);
      if (advice) {
        const bWrap = document.createElement('div');
        bWrap.className = 'kp-imw-bargain';

        const bHead = document.createElement('div');
        bHead.className = 'kp-imw-bargain-head';

        const bBadge = document.createElement('span');
        bBadge.className = `kp-imw-bargain-badge kp-bargain-${advice.power}`;
        bBadge.textContent = advice.label;

        const bUnit = advice.currency === 'USD' ? '$' : 'BYN';
        const bTarget = document.createElement('span');
        bTarget.className = 'kp-imw-bargain-target';
        bTarget.textContent = advice.targetLow === advice.targetHigh
          ? `Ориентир: ${formatMoney(advice.targetLow)} ${bUnit}`
          : `Ориентир: ${formatMoney(advice.targetLow)}–${formatMoney(advice.targetHigh)} ${bUnit}`;

        bHead.append(bBadge, bTarget);

        const bText = document.createElement('div');
        bText.className = 'kp-imw-bargain-text';
        bText.textContent = advice.summary;

        bWrap.append(bHead, bText);
        bodyEl.appendChild(bWrap);
      }
    }
  }

  function syncItemWidget(ctx) {
    if (!ctx || typeof ctx !== 'object' || typeof document === 'undefined' || !document.body) return;
    lastItemCtx = ctx;

    if (!ctx.enabled || ctx.showDealScore === false || !ctx.isItem || ctx.isRemovedPage || !ctx.ad || !scorer()) {
      removeItemWidget();
      return;
    }

    const adId = String(ctx.ad.adId || '');
    const query = buildItemSearchQuery(ctx.ad.title);
    const key = itemCacheKey(ctx.ad.subdomain, ctx.ad.categoryId, query, ctx.ad.regionId, adConfigCachePart(ctx.ad));

    if (activeItemAdId !== adId) {
      if (activeItemRequestId && typeof ctx.sendMessage === 'function') {
        try { ctx.sendMessage({ type: 'KP_API_CANCEL', requestId: activeItemRequestId }); } catch { /* ignore */ }
      }
      activeItemRequestId = '';
      activeItemLoading = false;
      activeItemAdId = adId;
      activeItemResult = null;
      activeItemStatusText = '';
      const cached = getCachedEntry(key);
      if (cached?.marketStats) {
        const ev = scorer().scoreAd(ctx.ad, cached.marketStats, ctx.context || {});
        activeItemResult = {
          marketStats: cached.marketStats,
          configMatch: cached.configMatch || null,
          evaluation: ev,
          sampleCount: cached.sampleCount || 0
        };
      } else if (!cacheLoaded) {
        hydrateCache().then(() => {
          if (activeItemAdId === adId && !activeItemResult) {
            const late = getCachedEntry(key);
            if (late?.marketStats && scorer()) {
              const ev = scorer().scoreAd(ctx.ad, late.marketStats, ctx.context || {});
              activeItemResult = {
                marketStats: late.marketStats,
                configMatch: late.configMatch || null,
                evaluation: ev,
                sampleCount: late.sampleCount || 0
              };
              if (lastItemCtx) syncItemWidget(lastItemCtx);
            }
          }
        });
      }
    }

    let widget = document.getElementById('kp-item-market-widget');
    const safePhotoUrl = isSafeKufarImageUrl(ctx.imageUrl || ctx.ad?.imageUrl);
    const evSnap = activeItemResult?.evaluation;
    const cmSnap = activeItemResult?.configMatch;
    const itemSig = [
      adId,
      activeItemLoading ? '1' : '0',
      activeItemStatusText || '',
      safePhotoUrl,
      evSnap ? `${evSnap.score}|${evSnap.diffPct}|${evSnap.median}|${evSnap.sampleSize}|${evSnap.suspicious ? 1 : 0}` : 'none',
      cmSnap ? `${cmSnap.applied ? 1 : 0}|${cmSnap.sliceLabel}|${cmSnap.sampleSize || cmSnap.matchingCount || 0}` : 'nocfg',
      ctx.ad?.noBargain === true ? 'nb1' : 'nb0',
      ctx.ad?.priceByn ?? '',
      ctx.ad?.priceUsd ?? ''
    ].join('||');
    if (widget && lastRenderedItemSig === itemSig) {
      return;
    }
    if (!widget) {
      widget = document.createElement('section');
      widget.id = 'kp-item-market-widget';
      widget.className = 'kp-item-market-widget';
      widget.setAttribute('data-kp-ui', '1');
      const anchor = ctx.anchorEl;
      if (anchor && anchor.parentElement) {
        anchor.parentElement.insertBefore(widget, anchor.nextSibling || null);
      } else {
        document.body.appendChild(widget);
      }
    }
    lastRenderedItemSig = itemSig;

    widget.replaceChildren();

    const head = document.createElement('div');
    head.className = 'kp-imw-head';
    const titleEl = document.createElement('span');
    titleEl.className = 'kp-imw-title';
    titleEl.textContent = 'Оценка рынка';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'kp-imw-btn';
    btn.disabled = activeItemLoading;
    btn.textContent = activeItemLoading ? 'Оцениваем…' : (activeItemResult ? 'Обновить' : 'Оценить рынок');
    btn.addEventListener('click', e => {
      e.preventDefault();
      e.stopPropagation();
      triggerItemMarketEval(ctx, Boolean(activeItemResult));
    });
    head.append(titleEl, btn);

    if (activeItemLoading) {
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'kp-imw-cancel';
      cancelBtn.textContent = 'Отмена';
      cancelBtn.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        cancelItemEval(ctx.sendMessage);
      });
      head.appendChild(cancelBtn);
    }

    if (safePhotoUrl) {
      const photoLink = document.createElement('a');
      photoLink.id = 'kp-photo-search-btn';
      photoLink.className = 'kp-imw-photo-btn';
      photoLink.setAttribute('data-kp-ui', '1');
      photoLink.textContent = '🔍 Проверить фото';
      photoLink.title = 'Найти это фото в Google Lens';
      photoLink.href = `https://lens.google.com/uploadbyurl?url=${encodeURIComponent(safePhotoUrl)}`;
      photoLink.target = '_blank';
      photoLink.rel = 'noopener noreferrer';
      head.appendChild(photoLink);
    }
    widget.appendChild(head);

    const status = document.createElement('div');
    status.className = 'kp-imw-status';
    status.textContent = activeItemStatusText || '';
    status.hidden = !status.textContent;
    widget.appendChild(status);

    const body = document.createElement('div');
    body.className = 'kp-imw-body';
    renderItemWidgetBody(body, activeItemResult, ctx);
    widget.appendChild(body);
  }

  function onRouteChange(sendMessage) {
    if (activeFeedRequestId && typeof sendMessage === 'function') {
      try { sendMessage({ type: 'KP_API_CANCEL', requestId: activeFeedRequestId }); } catch { /* ignore */ }
    }
    if (activeItemRequestId && typeof sendMessage === 'function') {
      try { sendMessage({ type: 'KP_API_CANCEL', requestId: activeItemRequestId }); } catch { /* ignore */ }
    }
    activeFeedUrl = '';
    activeFeedRequestId = '';
    activeFeedLoading = false;
    activeFeedStatusText = '';
    activeFeedExactStats = null;
    activeFeedExactSample = 0;

    activeItemAdId = '';
    activeItemRequestId = '';
    activeItemLoading = false;
    activeItemStatusText = '';
    activeItemResult = null;
    lastFeedCtx = null;
    lastItemCtx = null;

    closeTooltip();
    removeItemWidget();
  }

  function clearMemoryCache() {
    memoryCache.clear();
    cacheLoaded = false;
    cacheLoadPromise = null;
  }

  const api = Object.freeze({
    CACHE_KEY,
    CACHE_TTL_MS,
    MAX_CACHE_ENTRIES,
    isPriceSortedUrl,
    buildItemSearchQuery,
    computeScalePositionPct,
    feedCacheKey,
    itemCacheKey,
    syncFeed,
    syncItemWidget,
    getLatestBargainAdvice,
    setBargainAdviceListener,
    clearCardScoreBadge,
    closeTooltip,
    onRouteChange,
    clearMemoryCache
  });

  globalThis.KufarPlusMarketEvalUI = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})();
