/* Kufar+ local interaction trail & outcome memory (Step 6.2, v2.9.0).
 * 100% offline local storage: zero network activity, stores history strictly in chrome.storage.local
 * under kpInteractionTrailV1 with bounded capacity, cross-tab merge on flush, and TTL expiration.
 * Exposes globalThis.KufarPlusInteractionTrail and module.exports for Node.js tests. */
(() => {
  'use strict';

  const STORAGE_KEY = 'kpInteractionTrailV1';
  const MAX_SELLERS = 3000;
  const TTL_DAYS = 180;
  const DWELL_MS = 45000;
  const MAX_EVENTS_PER_SELLER = 8;
  const DAY_MS = 24 * 60 * 60 * 1000;
  const WRITE_DEBOUNCE_MS = 400;

  const AD_ID_RE = /^\d{4,16}$/;
  const SELLER_ID_RE = /^[a-z\d:_-]{1,120}$/i;
  const VALID_ACTIONS = new Set(['phone', 'message', 'dwell', 'outcome']);

  const OUTCOME_PRESETS = Object.freeze([
    Object.freeze({ id: 'no_answer', label: 'Не отвечает' }),
    Object.freeze({ id: 'reseller', label: 'Перекуп' }),
    Object.freeze({ id: 'defect', label: 'Скрытый дефект' }),
    Object.freeze({ id: 'thinking', label: 'Подумать' })
  ]);
  const OUTCOME_BY_ID = new Map(OUTCOME_PRESETS.map(p => [p.id, p.label]));

  const ACTION_PRIORITY = Object.freeze({
    phone: 3,
    message: 3,
    dwell: 2,
    outcome: 1
  });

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

  function cleanTitle(v) {
    return String(v ?? '').replace(/<[^>]*>/g, ' ').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);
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

  function mergeEvents(listA, listB, now, ttlMs) {
    const byKey = new Map();
    const ingest = list => {
      if (!Array.isArray(list)) return;
      for (let i = 0; i < list.length; i++) {
        const ev = list[i];
        if (!ev || typeof ev !== 'object') continue;
        const action = VALID_ACTIONS.has(ev.action) ? ev.action : '';
        const at = Number(ev.at);
        if (!action || !Number.isFinite(at) || at <= 0 || now - at > ttlMs) continue;
        const adId = cleanAdId(ev.adId);
        const key = `${adId}|${action}`;
        const prev = byKey.get(key);
        if (!prev || at >= prev.at) {
          byKey.set(key, {
            adId,
            title: cleanTitle(ev.title) || prev?.title || '',
            priceByn: cleanPositivePrice(ev.priceByn) ?? prev?.priceByn ?? null,
            priceUsd: cleanPositivePrice(ev.priceUsd) ?? prev?.priceUsd ?? null,
            action,
            at: Math.floor(at)
          });
        }
      }
    };
    ingest(listA);
    ingest(listB);
    const out = Array.from(byKey.values()).sort((a, b) => a.at - b.at);
    return out.length > MAX_EVENTS_PER_SELLER ? out.slice(out.length - MAX_EVENTS_PER_SELLER) : out;
  }

  function mergeRecords(a, b, now, ttlMs) {
    if (!a && !b) return null;
    const events = mergeEvents(a?.events, b?.events, now, ttlMs);
    const aOutAt = Number(a?.outcomeAt) || 0;
    const bOutAt = Number(b?.outcomeAt) || 0;
    let outcome = '';
    let outcomeAt = 0;
    if (bOutAt >= aOutAt && b) {
      outcome = OUTCOME_BY_ID.has(b.outcome) ? b.outcome : '';
      outcomeAt = bOutAt;
    } else if (a) {
      outcome = OUTCOME_BY_ID.has(a.outcome) ? a.outcome : '';
      outcomeAt = aOutAt;
    }
    if (outcomeAt > 0 && now - outcomeAt > ttlMs) {
      outcome = '';
      outcomeAt = 0;
    }
    const maxEvAt = events.length ? events[events.length - 1].at : 0;
    const lastAt = Math.max(maxEvAt, outcomeAt, a?.lastAt || 0, b?.lastAt || 0);
    if ((!events.length && !outcome) || now - lastAt > ttlMs) return null;
    return { lastAt, outcome, outcomeAt, events };
  }

  function deserializePayload(rawVal, now, ttlMs) {
    const map = new Map();
    const rows = rawVal && typeof rawVal === 'object' && Array.isArray(rawVal.sellers) ? rawVal.sellers : [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (!Array.isArray(row)) continue;
      const sellerId = cleanSellerId(row[0]);
      const lastAt = Number(row[1]);
      if (!sellerId || !Number.isFinite(lastAt) || now - lastAt > ttlMs) continue;
      const outcome = typeof row[2] === 'string' && OUTCOME_BY_ID.has(row[2]) ? row[2] : '';
      const rawOutcomeAt = Number(row[3]);
      const outcomeAt = Number.isFinite(rawOutcomeAt) && rawOutcomeAt > 0 ? Math.floor(rawOutcomeAt) : 0;
      const rawEvents = Array.isArray(row[4]) ? row[4] : [];
      const parsedEvents = [];
      for (let j = 0; j < rawEvents.length; j++) {
        const er = rawEvents[j];
        if (!Array.isArray(er)) continue;
        parsedEvents.push({
          adId: er[0],
          title: er[1],
          priceByn: er[2],
          priceUsd: er[3],
          action: er[4],
          at: er[5]
        });
      }
      const events = mergeEvents(parsedEvents, null, now, ttlMs);
      if (events.length || outcome) {
        map.set(sellerId, { lastAt: Math.floor(lastAt), outcome, outcomeAt, events });
      }
    }
    return map;
  }

  function createTrail(opts = {}) {
    const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : () => Date.now();
    const maxSellers = Number.isFinite(Number(opts.maxSellers)) ? Math.max(10, Number(opts.maxSellers)) : MAX_SELLERS;
    const ttlMs = (Number.isFinite(Number(opts.ttlDays)) ? Math.max(1, Number(opts.ttlDays)) : TTL_DAYS) * DAY_MS;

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
      const map = deserializePayload(raw?.[STORAGE_KEY], nowFn(), ttlMs);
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
      const disk = deserializePayload(existingRaw?.[STORAGE_KEY], now, ttlMs);

      const merged = new Map();
      for (const [k, v] of disk) merged.set(k, v);
      for (const [k, v] of sellers) {
        const next = mergeRecords(merged.get(k), v, now, ttlMs);
        if (next) merged.set(k, next);
        else merged.delete(k);
      }

      let sorted = Array.from(merged.entries()).sort((a, b) => a[1].lastAt - b[1].lastAt);
      if (sorted.length > maxSellers) {
        sorted = sorted.slice(sorted.length - maxSellers);
      }

      sellers.clear();
      const rows = [];
      for (let i = 0; i < sorted.length; i++) {
        const [sid, rec] = sorted[i];
        sellers.set(sid, rec);
        const evRows = rec.events.map(e => [e.adId, e.title, e.priceByn, e.priceUsd, e.action, e.at]);
        rows.push([sid, rec.lastAt, rec.outcome || '', rec.outcomeAt || 0, evRows]);
      }

      if (epoch !== clearEpoch) return false;
      await storageCall('set', { [STORAGE_KEY]: { v: 1, sellers: rows } });
      return true;
    }

    function getSellerHistory(sellerId, currentAdId = '') {
      const sid = cleanSellerId(sellerId);
      if (!sid) return null;
      const rec = sellers.get(sid);
      if (!rec) return null;

      const now = nowFn();
      if (now - rec.lastAt > ttlMs) {
        sellers.delete(sid);
        return null;
      }

      const curId = cleanAdId(currentAdId);
      const activeEvents = rec.events.filter(e => now - e.at <= ttlMs);
      const outcome = OUTCOME_BY_ID.has(rec.outcome) ? rec.outcome : '';
      const outcomeLabel = outcome ? OUTCOME_BY_ID.get(outcome) : '';
      if (!activeEvents.length && !outcome) return null;

      const otherEvents = curId ? activeEvents.filter(e => e.adId && e.adId !== curId) : activeEvents;
      const pool = otherEvents.length ? otherEvents : activeEvents;

      // Pick highest-signal recent event (phone/message > dwell > outcome)
      let best = null;
      for (let i = 0; i < pool.length; i++) {
        const ev = pool[i];
        if (!best) { best = ev; continue; }
        const pCur = ACTION_PRIORITY[ev.action] || 0;
        const pBest = ACTION_PRIORITY[best.action] || 0;
        if (pCur > pBest || (pCur === pBest && ev.at >= best.at)) best = ev;
      }

      const refAt = best ? best.at : (rec.outcomeAt || rec.lastAt);
      const daysAgo = Math.max(0, Math.floor((now - refAt) / DAY_MS));
      const whenPart = daysAgo === 0 ? 'сегодня' : (daysAgo === 1 ? 'вчера' : `${daysAgo} дн. назад`);

      let summaryText = '';
      if (best) {
        let verb = 'Вы уже взаимодействовали с этим продавцом';
        if (best.action === 'phone') verb = 'Вы уже открывали телефон этого продавца';
        else if (best.action === 'message') verb = 'Вы уже писали этому продавцу';
        else if (best.action === 'dwell') verb = 'Вы уже изучали объявление этого продавца';

        let adPart = '';
        if (best.title) {
          const shortTitle = best.title.length > 42 ? `${best.title.slice(0, 41)}…` : best.title;
          adPart = ` в «${shortTitle}»`;
        }
        let pricePart = '';
        if (best.priceByn !== null) pricePart = ` (${formatMoney(best.priceByn)} Б)`;
        else if (best.priceUsd !== null) pricePart = ` (${formatMoney(best.priceUsd)} $)`;

        summaryText = `${verb} ${whenPart}${adPart}${pricePart}`;
      } else if (outcomeLabel) {
        summaryText = `Ваша отметка по продавцу: ${outcomeLabel}`;
      }

      const uniqueOtherAds = new Set(otherEvents.map(e => e.adId).filter(Boolean));
      const hasPriorOtherAd = otherEvents.length > 0;

      if (!hasPriorOtherAd) {
        if (outcomeLabel) {
          summaryText = `Отметка для этого продавца: «${outcomeLabel}»`;
        } else if (best?.action === 'phone') {
          summaryText = 'Вы открывали телефон в этом объявлении — можно оставить быструю метку для этого продавца:';
        } else if (best?.action === 'message') {
          summaryText = 'Вы открывали чат по этому объявлению — можно оставить быструю метку для этого продавца:';
        } else {
          summaryText = 'Вы изучаете это объявление — можно оставить быструю метку для этого продавца:';
        }
      }

      return {
        sellerId: sid,
        hasHistory: true,
        hasPriorOtherAd,
        lastAt: rec.lastAt,
        lastAction: best?.action || 'outcome',
        daysAgo,
        outcome,
        outcomeLabel,
        eventCount: activeEvents.length,
        otherAdCount: uniqueOtherAds.size,
        summaryText,
        lastEvent: best ? { ...best } : null
      };
    }

    function getSellerOutcome(sellerId) {
      const sid = cleanSellerId(sellerId);
      if (!sid) return null;
      const rec = sellers.get(sid);
      if (!rec) return null;
      const now = nowFn();
      if (now - rec.lastAt > ttlMs) {
        sellers.delete(sid);
        return null;
      }
      const outcome = OUTCOME_BY_ID.has(rec.outcome) ? rec.outcome : '';
      if (!outcome) return null;
      return { outcome, label: OUTCOME_BY_ID.get(outcome) };
    }

    function recordAction(input = {}) {
      const sellerId = cleanSellerId(input?.sellerId);
      const action = VALID_ACTIONS.has(input?.action) ? input.action : '';
      if (!sellerId || !action) return null;

      const now = Math.floor(nowFn());
      const adId = cleanAdId(input.adId);
      const ev = {
        adId,
        title: cleanTitle(input.title),
        priceByn: cleanPositivePrice(input.priceByn),
        priceUsd: cleanPositivePrice(input.priceUsd),
        action,
        at: now
      };

      const prev = sellers.get(sellerId);
      const next = {
        lastAt: now,
        outcome: prev?.outcome || '',
        outcomeAt: prev?.outcomeAt || 0,
        events: mergeEvents(prev?.events, [ev], now, ttlMs)
      };
      touchBounded(sellerId, next);
      scheduleWrite();
      return getSellerHistory(sellerId, adId);
    }

    function setOutcome(sellerId, outcomeId, meta = {}) {
      const sid = cleanSellerId(sellerId);
      if (!sid) return null;
      const now = Math.floor(nowFn());
      const prev = sellers.get(sid);
      const cleanOut = typeof outcomeId === 'string' && OUTCOME_BY_ID.has(outcomeId) ? outcomeId : '';

      const toggledOff = Boolean(cleanOut && prev?.outcome === cleanOut);
      const nextOutcome = toggledOff ? '' : cleanOut;
      const nextOutcomeAt = now;

      let events = prev?.events ? [...prev.events] : [];
      if (nextOutcome && !events.length && meta?.adId) {
        events = mergeEvents(events, [{
          adId: cleanAdId(meta.adId),
          title: cleanTitle(meta.title),
          priceByn: cleanPositivePrice(meta.priceByn),
          priceUsd: cleanPositivePrice(meta.priceUsd),
          action: 'outcome',
          at: now
        }], now, ttlMs);
      }

      const next = {
        lastAt: now,
        outcome: nextOutcome,
        outcomeAt: nextOutcomeAt,
        events
      };
      touchBounded(sid, next);
      scheduleWrite();
      return getSellerHistory(sid, meta?.adId || '');
    }

    function getStats() {
      let sellerCount = 0;
      for (const rec of sellers.values()) {
        if (rec && (rec.outcome || (Array.isArray(rec.events) && rec.events.length > 0))) sellerCount++;
      }
      return { sellerCount, loaded };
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
      recordAction,
      setOutcome,
      getSellerHistory,
      getSellerOutcome,
      flush,
      getStats,
      clear
    });
  }

  const defaultTrail = createTrail();

  const api = Object.freeze({
    STORAGE_KEY,
    MAX_SELLERS,
    TTL_DAYS,
    DWELL_MS,
    OUTCOME_PRESETS,
    createTrail,
    load: defaultTrail.load,
    recordAction: defaultTrail.recordAction,
    setOutcome: defaultTrail.setOutcome,
    getSellerHistory: defaultTrail.getSellerHistory,
    getSellerOutcome: defaultTrail.getSellerOutcome,
    flush: defaultTrail.flush,
    getStats: defaultTrail.getStats,
    clear: defaultTrail.clear
  });

  globalThis.KufarPlusInteractionTrail = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})();
