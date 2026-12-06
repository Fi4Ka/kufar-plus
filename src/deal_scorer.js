/* Kufar+ pure deal scoring engine (Step 4.1, v2.7.0).
 * 100% deterministic: zero DOM, zero network, zero storage.
 * Computes 10%-trimmed market medians split by condition (new / used / all)
 * and evaluates individual listings on a 1.0–10.0 scale with plain-Russian explanations. */
(() => {
  'use strict';

  const DAY_MS = 24 * 60 * 60 * 1000;
  const MIN_SAMPLE_CONDITION = 5;
  const MIN_SAMPLE_ALL = 10;
  const BASE_SCORE = 6.0;

  const TRUST_MARKERS = Object.freeze([
    { key: 'оригинал', re: /(?:^|[^а-яa-z0-9])оригинал[а-я]*(?:$|[^а-яa-z0-9])/i },
    { key: 'чек', re: /(?:^|[^а-яa-z0-9])чек(?:а|ом|и|ов)?(?:$|[^а-яa-z0-9])/i },
    { key: 'коробка', re: /(?:^|[^а-яa-z0-9])коробк[аиеуой]+(?:$|[^а-яa-z0-9])/i },
    { key: 'гарантия', re: /(?:^|[^а-яa-z0-9])гаранти[яиюей]+(?:$|[^а-яa-z0-9])/i },
    { key: 'идеал', re: /(?:^|[^а-яa-z0-9])идеал(?:ьн[а-я]*)?(?:$|[^а-яa-z0-9])/i }
  ]);

  const RISK_MARKERS = Object.freeze([
    { key: 'копия', re: /(?:^|[^а-яa-z0-9])копи[яиюей]+(?:$|[^а-яa-z0-9])/i },
    { key: 'реплика', re: /(?:^|[^а-яa-z0-9])реплик[аиеуой]+(?:$|[^а-яa-z0-9])/i },
    { key: 'люкс', re: /(?:^|[^а-яa-z0-9])люкс(?:ов[а-я]*)?(?:$|[^а-яa-z0-9])/i, skipSubdomain: 're' },
    { key: 'нюанс', re: /(?:^|[^а-яa-z0-9])нюанс[а-я]*(?:$|[^а-яa-z0-9])/i },
    { key: 'трещина', re: /(?:^|[^а-яa-z0-9])трещин[а-я]*(?:$|[^а-яa-z0-9])/i },
    { key: 'на запчасти', re: /(?:^|[^а-яa-z0-9])на\s+запчаст[а-я]+(?:$|[^а-яa-z0-9])/i },
    { key: 'под ремонт', re: /(?:^|[^а-яa-z0-9])под\s+ремонт(?:$|[^а-яa-z0-9])/i }
  ]);

  function round1(n) {
    return Math.round(n * 10) / 10;
  }

  function round2(n) {
    return Math.round(n * 100) / 100;
  }

  function normalizeText(value) {
    return String(value ?? '')
      .toLowerCase()
      .replace(/ё/g, 'е')
      .replace(/\u00a0/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function percentile(sorted, q) {
    if (!sorted.length) return null;
    const pos = (sorted.length - 1) * q;
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    if (lo === hi) return sorted[lo];
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
  }

  function computeTrimmedMedian(prices, minValid = MIN_SAMPLE_CONDITION) {
    const validPrices = (Array.isArray(prices) ? prices : [])
      .filter(p => typeof p === 'number' && Number.isFinite(p) && p > 1)
      .sort((a, b) => a - b);

    const sampleSize = validPrices.length;
    if (sampleSize === 0) {
      return {
        median: null,
        p25: null,
        p75: null,
        iqrRatio: null,
        min: null,
        max: null,
        sampleSize: 0,
        trimmedSize: 0,
        valid: false
      };
    }

    const trim = Math.floor(sampleSize * 0.10);
    const trimmed = sampleSize - trim * 2 >= 1 ? validPrices.slice(trim, sampleSize - trim) : validPrices;
    const trimmedSize = trimmed.length;
    const mid = trimmedSize >> 1;
    const rawMedian = trimmedSize % 2 ? trimmed[mid] : (trimmed[mid - 1] + trimmed[mid]) / 2;
    const median = round2(rawMedian);
    const p25 = round2(percentile(trimmed, 0.25));
    const p75 = round2(percentile(trimmed, 0.75));
    const iqrRatio = p25 > 0 ? round2(p75 / p25) : null;

    return {
      median,
      p25,
      p75,
      iqrRatio,
      min: trimmed[0],
      max: trimmed[trimmedSize - 1],
      sampleSize,
      trimmedSize,
      valid: sampleSize >= minValid && median > 1
    };
  }

  function pickAdPrice(ad, currency) {
    if (!ad || typeof ad !== 'object' || ad.isNegotiable === true) return null;
    const raw = currency === 'USD' ? ad.priceUsd : ad.priceByn;
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 1) return null;
    return raw;
  }

  function buildMarketStats(ads, opts = {}) {
    const list = Array.isArray(ads) ? ads : [];
    let currency = opts.currency === 'USD' || opts.currency === 'BYN' ? opts.currency : '';

    if (!currency) {
      let bynCount = 0;
      let usdCount = 0;
      for (let i = 0; i < list.length; i++) {
        const ad = list[i];
        if (!ad || ad.isNegotiable === true) continue;
        if (typeof ad.priceByn === 'number' && Number.isFinite(ad.priceByn) && ad.priceByn > 1) bynCount++;
        if (typeof ad.priceUsd === 'number' && Number.isFinite(ad.priceUsd) && ad.priceUsd > 1) usdCount++;
      }
      currency = usdCount > bynCount ? 'USD' : 'BYN';
    }

    const allPrices = [];
    const newPrices = [];
    const usedPrices = [];

    for (let i = 0; i < list.length; i++) {
      const ad = list[i];
      const price = pickAdPrice(ad, currency);
      if (price === null) continue;
      allPrices.push(price);
      if (ad.condition === 'new') newPrices.push(price);
      else if (ad.condition === 'used') usedPrices.push(price);
    }

    const minSampleAll = Number.isFinite(Number(opts.minSampleAll))
      ? Math.max(1, Math.floor(Number(opts.minSampleAll)))
      : MIN_SAMPLE_ALL;

    return {
      currency,
      totalAds: list.length,
      validAds: allPrices.length,
      new: computeTrimmedMedian(newPrices, MIN_SAMPLE_CONDITION),
      used: computeTrimmedMedian(usedPrices, MIN_SAMPLE_CONDITION),
      all: computeTrimmedMedian(allPrices, minSampleAll)
    };
  }

  const STORAGE_TB_RE = /(?:^|[^0-9a-zа-я])([12])\s*(?:тб|tb)(?:$|[^0-9a-zа-я])/i;
  const STORAGE_SLASH_RE = /(?:^|[^0-9])(?:[2-9]|1[2468]|24|32|64)\s*\/\s*(32|64|128|256|512|1024)(?:$|[^0-9])/i;
  const STORAGE_GB_RE = /(?:^|[^0-9a-zа-я])(32|64|128|256|512)\s*(?:гб|gb)(?=$|[^0-9a-zа-я])/gi;
  const SMARTPHONE_MODEL_RE = /(?:^|[^а-яa-z0-9])(?:iphone|айфон|samsung|galaxy|xiaomi|redmi|poco|pixel|honor|huawei|oneplus|realme|nothing)(?:$|[^а-яa-z0-9])/i;
  const STANDALONE_STORAGE_RE = /(?:^|[^0-9a-zа-я])(64|128|256|512)(?=$|[^0-9a-zа-я])/gi;
  const AUTO_YEAR_RE = /(?:^|[^0-9])(19[89]\d|20[0-2]\d|2030)(?:$|[^0-9])/;
  const ROOMS_NUM_RE = /(?:^|[^0-9a-zа-я])([1-5])\s*-?\s*(?:комн|к\b)/i;
  const ROOMS_STUDIO_RE = /(?:^|[^а-яa-z0-9])студи[яиюей]+(?:$|[^а-яa-z0-9])/i;
  const ROOMS_WORD_RES = Object.freeze([
    { rooms: 1, re: /(?:^|[^а-яa-z0-9])(?:однушк[аиуе]|однокомнатн[а-я]*)(?:$|[^а-яa-z0-9])/i },
    { rooms: 2, re: /(?:^|[^а-яa-z0-9])(?:двушк[аиуе]|двухкомнатн[а-я]*)(?:$|[^а-яa-z0-9])/i },
    { rooms: 3, re: /(?:^|[^а-яa-z0-9])(?:трешк[аиуе]|трехкомнатн[а-я]*)(?:$|[^а-яa-z0-9])/i },
    { rooms: 4, re: /(?:^|[^а-яa-z0-9])(?:четырешк[аиуе]|четырехкомнатн[а-я]*)(?:$|[^а-яa-z0-9])/i }
  ]);

  function extractAdConfig(ad) {
    if (!ad || typeof ad !== 'object') return null;
    const sub = String(ad.subdomain || 'general').toLowerCase();
    const text = normalizeText(`${ad.title || ''} ${ad.paramsText || ''}`);

    // 1. Auto year
    const explicitYear = Number(ad.year ?? ad.carYear);
    if (sub === 'auto' || (Number.isFinite(explicitYear) && explicitYear >= 1980 && explicitYear <= 2030)) {
      let year = Number.isFinite(explicitYear) && explicitYear >= 1980 && explicitYear <= 2030 ? Math.floor(explicitYear) : null;
      if (year === null && text) {
        const m = text.match(AUTO_YEAR_RE);
        if (m) year = Number(m[1]);
      }
      if (year !== null && year >= 1980 && year <= 2030) {
        return {
          kind: 'auto_year',
          value: year,
          label: `${year} г.`,
          sliceLabel: `${year - 1}–${year + 1} г.`
        };
      }
      if (sub === 'auto') return null;
    }

    // 2. Real estate rooms
    const explicitRooms = ad.rooms !== undefined && ad.rooms !== null && ad.rooms !== '' ? Number(ad.rooms) : NaN;
    if (sub === 're' || (Number.isFinite(explicitRooms) && explicitRooms >= 0 && explicitRooms <= 5)) {
      let rooms = Number.isFinite(explicitRooms) && explicitRooms >= 0 && explicitRooms <= 5 ? Math.floor(explicitRooms) : null;
      if (rooms === null && text) {
        if (ROOMS_STUDIO_RE.test(text)) {
          rooms = 0;
        } else {
          const mNum = text.match(ROOMS_NUM_RE);
          if (mNum) {
            rooms = Number(mNum[1]);
          } else {
            for (let i = 0; i < ROOMS_WORD_RES.length; i++) {
              if (ROOMS_WORD_RES[i].re.test(text)) { rooms = ROOMS_WORD_RES[i].rooms; break; }
            }
          }
        }
      }
      if (rooms !== null && rooms >= 0 && rooms <= 5) {
        const label = rooms === 0 ? 'Студия' : `${rooms}-комн.`;
        return { kind: 'rooms', value: rooms, label, sliceLabel: label };
      }
      if (sub === 're') return null;
    }

    // 3. Storage capacity (non-auto, non-re)
    if (sub !== 'auto' && sub !== 're' && text) {
      const mTb = text.match(STORAGE_TB_RE);
      if (mTb) {
        const tb = Number(mTb[1]);
        const label = `${tb} ТБ`;
        return { kind: 'storage', value: tb * 1024, label, sliceLabel: label };
      }
      const mSlash = text.match(STORAGE_SLASH_RE);
      if (mSlash) {
        const gb = Number(mSlash[1]);
        const label = gb >= 1024 ? `${Math.round(gb / 1024)} ТБ` : `${gb} ГБ`;
        return { kind: 'storage', value: gb, label, sliceLabel: label };
      }
      STORAGE_GB_RE.lastIndex = 0;
      let maxGb = 0;
      let mGb;
      while ((mGb = STORAGE_GB_RE.exec(text)) !== null) {
        const gb = Number(mGb[1]);
        if (gb > maxGb) maxGb = gb;
      }
      if (maxGb > 0) {
        const label = `${maxGb} ГБ`;
        return { kind: 'storage', value: maxGb, label, sliceLabel: label };
      }
      if (SMARTPHONE_MODEL_RE.test(text)) {
        STANDALONE_STORAGE_RE.lastIndex = 0;
        let maxStandalone = 0;
        let mSt;
        while ((mSt = STANDALONE_STORAGE_RE.exec(text)) !== null) {
          const gb = Number(mSt[1]);
          if (gb > maxStandalone) maxStandalone = gb;
        }
        if (maxStandalone > 0) {
          const label = `${maxStandalone} ГБ`;
          return { kind: 'storage', value: maxStandalone, label, sliceLabel: label };
        }
      }
    }

    return null;
  }

  function buildComparableMarketStats(targetAd, ads, options = {}) {
    const list = Array.isArray(ads) ? ads : [];
    const fullStats = buildMarketStats(list, options);
    const targetCfg = extractAdConfig(targetAd);
    if (!targetCfg) {
      return { stats: fullStats, configMatch: null };
    }

    const matching = [];
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      const cfg = extractAdConfig(item);
      if (!cfg || cfg.kind !== targetCfg.kind) continue;
      const isMatch = targetCfg.kind === 'auto_year'
        ? Math.abs(cfg.value - targetCfg.value) <= 1
        : cfg.value === targetCfg.value;
      if (isMatch) matching.push(item);
    }

    const subStats = buildMarketStats(matching, { ...options, minSampleAll: 5 });
    const subBench = pickBenchmark(subStats, targetAd?.condition || 'unknown');
    if (subBench && matching.length >= 5) {
      return {
        stats: subStats,
        configMatch: {
          applied: true,
          kind: targetCfg.kind,
          label: targetCfg.label,
          sliceLabel: targetCfg.sliceLabel,
          sampleSize: matching.length,
          totalSampleSize: list.length
        }
      };
    }

    return {
      stats: fullStats,
      configMatch: {
        applied: false,
        kind: targetCfg.kind,
        label: targetCfg.label,
        sliceLabel: targetCfg.sliceLabel,
        matchingCount: matching.length,
        totalSampleSize: list.length
      }
    };
  }

  function pickBenchmark(stats, condition = 'unknown') {
    if (!stats || typeof stats !== 'object') return null;
    if (condition === 'new' && stats.new?.valid) {
      return { ...stats.new, basis: 'new', currency: stats.currency || 'BYN' };
    }
    if (condition === 'used' && stats.used?.valid) {
      return { ...stats.used, basis: 'used', currency: stats.currency || 'BYN' };
    }
    if (stats.all?.valid) {
      return { ...stats.all, basis: 'all', currency: stats.currency || 'BYN' };
    }
    return null;
  }

  function scoreAd(ad, marketStats, context = {}) {
    const ctx = context && typeof context === 'object' ? context : {};
    const benchmark = pickBenchmark(marketStats, ad?.condition || 'unknown');
    const adPrice = benchmark ? pickAdPrice(ad, benchmark.currency) : null;

    if (!benchmark || adPrice === null) {
      return {
        score: null,
        level: 'none',
        diffPct: null,
        median: benchmark?.median ?? null,
        basis: benchmark?.basis ?? null,
        sampleSize: benchmark?.sampleSize ?? 0,
        suspicious: false,
        reasons: [],
        factors: []
      };
    }

    const diffPct = Math.round(((adPrice - benchmark.median) / benchmark.median) * 100);
    let score = BASE_SCORE;
    let maxCap = 10.0;
    let suspicious = false;
    const reasons = [];
    const factors = [];

    const addFactor = (code, delta, reason) => {
      score += delta;
      factors.push({ code, delta: round2(delta) });
      if (reason) reasons.push(reason);
    };

    // 1. Price zone relative to trimmed median
    const highSpread = typeof benchmark.iqrRatio === 'number' && Number.isFinite(benchmark.iqrRatio) && benchmark.iqrRatio > 4.0;
    if (diffPct < -50) {
      suspicious = true;
      maxCap = Math.min(maxCap, 4.5);
      addFactor('price_suspicious_low', -2.0, 'Подозрительно дёшево — проверьте на дефекты/реплику');
    } else if (highSpread && diffPct <= -15) {
      factors.push({ code: 'price_high_spread', delta: 0 });
      reasons.push('Большой разброс цен в выдаче — цена оценена осторожно');
    } else if (diffPct < -35) {
      addFactor('price_very_low', 1.2, 'Сильно ниже рынка — проверьте состояние');
    } else if (diffPct <= -15) {
      const sweetBonus = round2(2.2 + ((-diffPct - 15) / 20) * 0.4);
      addFactor('price_good_deal', sweetBonus, `Выгодная цена: -${Math.abs(diffPct)}% от медианы`);
    } else if (diffPct <= 15) {
      factors.push({ code: 'price_market', delta: 0 });
      reasons.push('Цена в пределах рынка');
    } else if (diffPct <= 25) {
      addFactor('price_slightly_high', -0.4, `Немного выше рынка (+${diffPct}%)`);
    } else {
      const overPenalty = -Math.min(2.5, round2(1.0 + ((diffPct - 25) / 25) * 0.8));
      addFactor('price_overpriced', overPenalty, `Выше рынка на +${diffPct}%`);
    }

    // 2. Text trust & risk markers (title + description, ё -> е)
    const text = normalizeText(`${ad?.title || ''} ${ad?.description || ''}`);
    const subdomain = String(ad?.subdomain || ctx.subdomain || 'general').toLowerCase();

    if (text) {
      const matchedTrust = [];
      for (let i = 0; i < TRUST_MARKERS.length; i++) {
        if (TRUST_MARKERS[i].re.test(text)) matchedTrust.push(TRUST_MARKERS[i].key);
      }
      if (matchedTrust.length > 0) {
        const trustBonus = Math.min(1.0, round2(matchedTrust.length * 0.35));
        addFactor('text_trust', trustBonus, `Хорошие признаки в описании: ${matchedTrust.slice(0, 3).join(', ')}`);
      }

      const matchedRisk = [];
      for (let i = 0; i < RISK_MARKERS.length; i++) {
        const m = RISK_MARKERS[i];
        if (m.skipSubdomain && m.skipSubdomain === subdomain) continue;
        if (m.re.test(text)) matchedRisk.push(m.key);
      }
      if (matchedRisk.length > 0) {
        const riskPenalty = -Math.min(2.7, round2(matchedRisk.length * 0.9));
        addFactor('text_risk', riskPenalty, `Слова риска в описании: ${matchedRisk.slice(0, 3).join(', ')}`);
      }
    }

    // 3. Listing photo quality
    if (typeof ad?.photosCount === 'number' && Number.isFinite(ad.photosCount) && ad.photosCount >= 0) {
      if (ad.photosCount >= 5) {
        addFactor('photos_many', 0.4, 'Подробные фотографии');
      } else if (ad.photosCount === 1) {
        addFactor('photos_one', -0.3, 'Только одно фото');
      } else if (ad.photosCount === 0) {
        addFactor('photos_none', -0.7, 'Нет фотографий');
      }
    }

    // 4. KufarPlus context integration (price drops, trusted sellers, account age)
    const hasPriceDrop = (typeof ctx.priceDropPct === 'number' && Number.isFinite(ctx.priceDropPct) && ctx.priceDropPct > 0) ||
      (typeof ctx.priceDropByn === 'number' && Number.isFinite(ctx.priceDropByn) && ctx.priceDropByn > 0);
    if (hasPriceDrop) {
      const dropBonus = typeof ctx.priceDropPct === 'number' && ctx.priceDropPct >= 10 ? 0.6 : 0.4;
      addFactor('price_drop', dropBonus, 'Продавец уже снижал цену');
    }

    if (ctx.isTrustedSeller === true) {
      addFactor('trusted_seller', 0.6, 'Продавец из вашего списка надёжных');
    }

    const now = typeof ctx.now === 'number' && Number.isFinite(ctx.now) && ctx.now > 0 ? ctx.now : Date.now();
    const regAt = typeof ctx.registeredAt === 'number' && Number.isFinite(ctx.registeredAt) && ctx.registeredAt > 0
      ? ctx.registeredAt
      : null;
    const isCompany = Boolean(ad?.isCompany === true || ctx.isCompany === true);

    if (regAt !== null && now >= regAt) {
      const ageDays = Math.floor((now - regAt) / DAY_MS);
      if (!isCompany && ageDays >= 730) {
        addFactor('veteran_private', 0.5, 'Давний частный продавец');
      }
      if (ageDays < 90 && diffPct <= -30) {
        suspicious = true;
        maxCap = Math.min(maxCap, 4.2);
        addFactor('fresh_account_cheap', -2.0, 'Свежий аккаунт и подозрительно низкая цена');
      }
    }

    // 5. Local repost context
    const rp = ctx.repostInfo && typeof ctx.repostInfo === 'object' ? ctx.repostInfo : null;
    if (rp) {
      const repostDropped = (typeof rp.priceDiffByn === 'number' && rp.priceDiffByn < 0) ||
        (typeof rp.priceDiffUsd === 'number' && rp.priceDiffUsd < 0);
      if (repostDropped && !hasPriceDrop) {
        addFactor('repost_price_drop', 0.5, 'Цена снижена при перевыложении');
      }
      const noDropOnRepost = (rp.priceDiffByn === null || rp.priceDiffByn === undefined || rp.priceDiffByn >= 0) &&
        (rp.priceDiffUsd === null || rp.priceDiffUsd === undefined || rp.priceDiffUsd >= 0);
      if (rp.isRepost && (rp.repostCount || 0) >= 2 && (rp.daysSinceFirst || 0) >= 14 && noDropOnRepost) {
        factors.push({ code: 'repost_stale', delta: 0 });
        reasons.push(`Долго продаётся (перевыложено ${rp.repostCount} раз) — повод для торга`);
      }
    }

    const finalScore = round1(Math.max(1.0, Math.min(maxCap, score)));
    let level = 'fair';
    if (suspicious) level = 'suspicious';
    else if (finalScore >= 7.8) level = 'great';
    else if (finalScore >= 6.0) level = 'good';
    else if (finalScore >= 4.5) level = 'fair';
    else level = 'poor';

    return {
      score: finalScore,
      level,
      diffPct,
      median: benchmark.median,
      basis: benchmark.basis,
      sampleSize: benchmark.sampleSize,
      suspicious,
      reasons,
      factors
    };
  }

  function roundNicePrice(n) {
    if (!Number.isFinite(n) || n <= 1) return 1;
    if (n >= 10000) return Math.round(n / 100) * 100;
    if (n >= 1000) return Math.round(n / 10) * 10;
    if (n >= 100) return Math.round(n / 5) * 5;
    return Math.round(n);
  }

  const BARGAIN_STOP_RE = /(?:^|[^а-яa-z0-9])(?:копи[яиюей]+|реплик[аиеуой]+|на\s+запчаст[а-я]+|под\s+ремонт|без\s+торг[ауе]?)(?:$|[^а-яa-z0-9])/i;

  function computeBargainAdvice(ad, marketStats, context = {}) {
    const ctx = context && typeof context === 'object' ? context : {};
    if (ad?.noBargain === true || ctx.noBargain === true) return null;
    const benchmark = pickBenchmark(marketStats, ad?.condition || 'unknown');
    if (!benchmark) return null;

    const currency = benchmark.currency || 'BYN';
    const adPrice = pickAdPrice(ad, currency);
    if (adPrice === null) return null;

    if ((currency === 'BYN' && adPrice < 30) || (currency === 'USD' && adPrice < 10)) return null;
    const isCompany = Boolean(ad?.isCompany === true || ctx.isCompany === true);
    if (isCompany && ad?.condition === 'new') return null;

    const text = normalizeText(`${ad?.title || ''} ${ad?.description || ''} ${ad?.paramsText || ''} ${ctx.paramsText || ''}`);
    if (text && BARGAIN_STOP_RE.test(text)) return null;

    const evaluation = (ctx.evaluation && typeof ctx.evaluation === 'object')
      ? ctx.evaluation
      : scoreAd(ad, marketStats, ctx);
    if (evaluation?.suspicious === true) return null;

    const rp = ctx.repostInfo && typeof ctx.repostInfo === 'object' ? ctx.repostInfo : null;
    const hasRepost = Boolean(rp && rp.isRepost);

    const diffPct = Math.round(((adPrice - benchmark.median) / benchmark.median) * 100);
    const days = hasRepost ? (rp.daysSinceFirst || 0) : 0;
    const repostCount = hasRepost ? (rp.repostCount || 1) : 0;
    const hasDrop = (typeof ctx.priceDropPct === 'number' && ctx.priceDropPct > 0) ||
      (typeof ctx.priceDropByn === 'number' && ctx.priceDropByn > 0) ||
      (hasRepost && ((rp.priceDiffByn ?? 0) < 0 || (rp.priceDiffUsd ?? 0) < 0));

    let points = 0;
    const cues = [];
    if (diffPct >= 15) {
      points += 2;
      cues.push(`цена выше медианы на ${diffPct}%`);
    } else if (diffPct >= 5) {
      points += 1;
      cues.push('цена чуть выше середины рынка');
    } else if (diffPct <= -15) {
      points -= 2;
      cues.push(`цена уже ниже медианы на ${Math.abs(diffPct)}%`);
    }

    if (hasRepost && (days >= 14 || repostCount >= 2)) {
      points += 2;
      cues.push(days >= 14 ? `продаётся уже ${days} дн.` : `перевыложено ${repostCount} раз`);
    } else if (hasRepost) {
      points += 1;
      cues.push('объявление уже перевыкладывали');
    }
    if (hasDrop) {
      points += 1;
      cues.push('продавец уже уступал в цене');
    }

    let power = 'medium';
    let label = 'Умеренный торг возможен';
    let lowFactor = 0.90;
    let highFactor = 0.95;

    if (points >= 3) {
      power = 'strong';
      label = 'Отличный повод для торга';
      lowFactor = 0.82;
      highFactor = 0.90;
    } else if (points <= -1) {
      power = 'low';
      label = 'Цена уже выгодная';
      lowFactor = 0.95;
      highFactor = 0.98;
    }

    let targetLow = roundNicePrice(adPrice * lowFactor);
    let targetHigh = roundNicePrice(adPrice * highFactor);
    if (diffPct > 0) {
      const medTarget = roundNicePrice(benchmark.median * 0.96);
      if (medTarget > 1 && medTarget < targetHigh) targetHigh = medTarget;
      if (targetLow >= targetHigh) targetLow = roundNicePrice(targetHigh * 0.93);
    }
    if (targetLow > targetHigh) {
      const tmp = targetLow; targetLow = targetHigh; targetHigh = tmp;
    }

    const summary = cues.length
      ? `Аргументы: ${cues.slice(0, 3).join(', ')}.`
      : 'Можно аккуратно предложить небольшую скидку при быстрой сделке.';

    return {
      power,
      label,
      targetLow,
      targetHigh,
      currency,
      summary
    };
  }

  const scorer = Object.freeze({
    MIN_SAMPLE_CONDITION,
    MIN_SAMPLE_ALL,
    BASE_SCORE,
    computeTrimmedMedian,
    buildMarketStats,
    extractAdConfig,
    buildComparableMarketStats,
    pickBenchmark,
    scoreAd,
    computeBargainAdvice
  });

  globalThis.KufarPlusDealScorer = scorer;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = scorer;
  }
})();
