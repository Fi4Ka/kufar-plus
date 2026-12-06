/* Kufar+ v2.2. Instant document_start dark cache + context-aware graphite colors.
   A neutral/pastel light or translucent surface is recolored together with its text.
   Text over advertisements, images/gradients and branded promo elements is left untouched. */
(() => {
  'use strict';
  if (globalThis.__kpThemeLoaded || globalThis.__kufarPlusThemeLoaded) return;
  globalThis.__kpThemeLoaded = true;
  globalThis.__kufarPlusThemeLoaded = true;

  const STORAGE_KEY = 'settings';
  const THEME_CACHE_KEY = 'kp_site_theme_cache';
  const valid = value => ['light', 'dark', 'system'].includes(value);
  const systemDark = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : {matches: false};
  const markers = ['data-kp-bg', 'data-kp-fg', 'data-kp-line', 'data-kp-fade', 'data-kp-fade-before', 'data-kp-fade-after'];
  const ICON_STYLE_ID = 'kp-theme-icon-style';
  const excluded = /^(SCRIPT|STYLE|LINK|META|NOSCRIPT|IMG|PICTURE|SOURCE|VIDEO|CANVAS|SVG|PATH|IFRAME|OBJECT)$/;
  const skipPseudoTags = /^(SPAN|A|P|LI|B|STRONG|EM|SMALL|SVG|PATH|IMG|LABEL|BR|HR)$/;
  const SIDES = ['Top', 'Bottom', 'Left', 'Right'];
  const pending = new Set();
  const pendingNodes = new Set();
  const MAX_NODES_PER_FRAME = 600;
  let preference = 'light';
  let storedChoiceReceived = false;
  let lastUserChange = 0;
  let scheduled = false;
  let rootObserved = null;
  let documentRootObserver;
  const known = new WeakMap();

  function readThemeCache() {
    try {
      const raw = globalThis.localStorage?.getItem?.(THEME_CACHE_KEY);
      if (raw === 'auto') return 'system';
      return valid(raw) ? raw : null;
    } catch { return null; }
  }
  function writeThemeCache(val) {
    try {
      if (valid(val)) globalThis.localStorage?.setItem?.(THEME_CACHE_KEY, val);
    } catch { /* ignore */ }
  }

  // Synchronous anti-FOUC at document_start: paint dark canvas before storage.local responds.
  const cachedTheme = readThemeCache();
  if (cachedTheme) {
    preference = cachedTheme;
    const html = typeof document !== 'undefined' ? document.documentElement : null;
    if (html && (cachedTheme === 'dark' || (cachedTheme === 'system' && systemDark.matches))) {
      html.setAttribute('data-kp-theme', 'dark');
    }
  }

  function parseColor(s) {
    if (!s || s === 'transparent') return null;
    const nums = s.match(/[\d.]+/g);
    if (!nums || nums.length < 3) return null;
    const [r, g, b] = nums.map(Number);
    const a = nums.length >= 4 ? Number(nums[3]) : 1;
    if ([r, g, b, a].some(n => !Number.isFinite(n))) return null;
    return {r, g, b, a};
  }
  function lum({r, g, b}) {
    return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  }
  function chroma({r, g, b}) { return Math.max(r, g, b) - Math.min(r, g, b); }
  function isNeutralLight(c) {
    return Boolean(c && c.a >= 0.45 && lum(c) >= 0.76 && chroma(c) <= 12);
  }
  function isSoftLightSurface(c) {
    return Boolean(c && c.a >= 0.45 && lum(c) >= 0.72 && chroma(c) <= 48);
  }
  function isLightOnlyLinearGradient(bgImage) {
    if (!bgImage || typeof bgImage !== 'string') return false;
    if (/(?:url|radial-gradient|conic-gradient|image-set|cross-fade|element)\s*\(/i.test(bgImage)) return false;
    if (!/\blinear-gradient\s*\(/i.test(bgImage)) return false;
    const stops = bgImage.match(/\btransparent\b|rgba?\([^)]+\)/gi);
    if (!stops || !stops.length) return false;
    let opaqueStops = 0;
    for (const stop of stops) {
      if (/^transparent$/i.test(stop)) continue;
      const c = parseColor(stop);
      if (!c) return false;
      if (c.a < 0.1) continue;
      opaqueStops++;
      if (lum(c) < 0.72 || chroma(c) > 48) return false;
    }
    return opaqueStops > 0;
  }
  function isDark(c) { return Boolean(c && c.a >= 0.45 && lum(c) < 0.48); }
  function wantsDark() { return preference === 'dark' || (preference === 'system' && systemDark.matches); }
  function resetMarkers(el) {
    for (const name of markers) el.removeAttribute(name);
    if (el.matches?.('button, [role="button"]')) {
      el.querySelectorAll?.('svg[data-kp-icon]')?.forEach?.(svg => svg.removeAttribute('data-kp-icon'));
    }
  }

  function ensureIconStyle() {
    try {
      if (typeof document === 'undefined' || typeof document.getElementById !== 'function' || typeof document.createElement !== 'function') return;
      if (document.getElementById(ICON_STYLE_ID)) return;
      const target = document.head || document.documentElement;
      if (!target || typeof target.appendChild !== 'function') return;
      const st = document.createElement('style');
      st.id = ICON_STYLE_ID;
      st.textContent =
        'html[data-kp-theme="dark"] svg[data-kp-icon="color"]{color:#e8eef5!important;}' +
        'html[data-kp-theme="dark"] svg[data-kp-icon="invert"]{filter:invert(0.9) hue-rotate(180deg) brightness(1.06)!important;}';
      target.appendChild(st);
    } catch { /* ignore */ }
  }

  function inspectButtonSvgIcons(el, context) {
    if (context !== 'dark') return null;
    if (!el.matches?.('button, [role="button"]')) return null;
    if (el.closest?.('a[href="/"], [aria-label*="Kufar" i], [aria-label*="Куфар" i], [data-kp-preserve-colors], [data-kp-ui]')) return null;
    if (el.querySelector?.('img, picture, video')) return null;
    const svgs = el.querySelectorAll?.('svg');
    if (!svgs || !svgs.length || svgs.length > 4) return null;

    const btnClass = String(el.getAttribute?.('class') || '');
    const icons = [];
    for (const svg of svgs) {
      if (!svg || svg.closest?.('[data-kp-preserve-colors], [data-kp-ui]')) continue;
      const cls = `${btnClass} ${String(svg.getAttribute?.('class') || '')}`;
      if (/\blogo\b/i.test(cls)) continue;
      const rect = svg.getBoundingClientRect?.();
      if (rect && (rect.width > 30 || rect.height > 30)) continue;
      const wAttr = parseFloat(svg.getAttribute?.('width') || '');
      const hAttr = parseFloat(svg.getAttribute?.('height') || '');
      if (wAttr > 30 || hAttr > 30) continue;

      const svgStyle = getComputedStyle(svg);
      const svgColor = parseColor(svgStyle?.color);
      if (svgColor && chroma(svgColor) > 48) continue;

      const rootFill = String(svg.getAttribute?.('fill') || '').trim().toLowerCase();
      const rootStroke = String(svg.getAttribute?.('stroke') || '').trim().toLowerCase();
      let usesCurrentColor = rootFill === 'currentcolor' || rootStroke === 'currentcolor';
      let hasHardcodedDark = false;
      let hasChromaticShape = false;

      const shapes = svg.querySelectorAll?.('path, rect, circle, polygon, polyline, line') || [];
      for (const shape of shapes) {
        const fAttr = String(shape.getAttribute?.('fill') || '').trim().toLowerCase();
        const sAttr = String(shape.getAttribute?.('stroke') || '').trim().toLowerCase();
        if (fAttr === 'currentcolor' || sAttr === 'currentcolor') usesCurrentColor = true;

        const shStyle = getComputedStyle(shape);
        const fc = fAttr === 'none' ? null : parseColor(shStyle?.fill);
        if (fc && fc.a >= 0.35) {
          if (chroma(fc) > 48) { hasChromaticShape = true; break; }
          if (lum(fc) < 0.58 && fAttr !== 'currentcolor' && rootFill !== 'currentcolor') {
            hasHardcodedDark = true;
          }
        }
        const sc = sAttr === 'none' ? null : parseColor(shStyle?.stroke);
        if (sc && sc.a >= 0.35) {
          if (chroma(sc) > 48) { hasChromaticShape = true; break; }
          if (lum(sc) < 0.58 && sAttr !== 'currentcolor' && rootStroke !== 'currentcolor') {
            hasHardcodedDark = true;
          }
        }
      }
      if (hasChromaticShape) continue;

      if (hasHardcodedDark) {
        icons.push({ svg, mode: 'invert' });
      } else if (usesCurrentColor && (!svgColor || lum(svgColor) < 0.68)) {
        icons.push({ svg, mode: 'color' });
      }
    }
    return icons.length ? icons : null;
  }

  function backgroundKind(el, bgKindCache, plannedMap) {
    const chain = [];
    let result = 'dark'; // the root is dark when the theme is on
    for (let p = el; p && p.nodeType === 1; p = p.parentElement) {
      if (bgKindCache && bgKindCache.has(p)) {
        result = bgKindCache.get(p);
        break;
      }
      chain.push(p);
      const plan = plannedMap ? plannedMap.get(p) : null;
      if (p.hasAttribute('data-kp-bg') || plan?.bg) {
        result = 'dark';
        break;
      }
      const s = getComputedStyle(p);
      const hasFade = p.hasAttribute('data-kp-fade') || Boolean(plan?.fade);
      if (s.backgroundImage && s.backgroundImage !== 'none' && !hasFade) {
        result = 'decorative';
        break;
      }
      const c = parseColor(s.backgroundColor);
      if (c && c.a >= 0.45) {
        result = isDark(c) ? 'dark' : 'light-or-colored';
        break;
      }
    }
    if (bgKindCache) {
      for (const node of chain) bgKindCache.set(node, result);
    }
    return result;
  }

  function hasDirectText(el) {
    for (const n of el.childNodes) {
      if (n.nodeType === 3 && n.nodeValue.trim()) return true;
    }
    return el.matches('input, textarea, select');
  }

  function hasLightBorder(style) {
    for (const side of SIDES) {
      const width = style[`border${side}Width`];
      const bStyle = style[`border${side}Style`];
      if (!width || width === '0px' || bStyle === 'none') continue;
      const border = parseColor(style[`border${side}Color`]);
      if (border && border.a > 0.45 && lum(border) > 0.65 && chroma(border) < 48) {
        return true;
      }
    }
    return false;
  }

  function isEligible(el) {
    return Boolean(
      el &&
      el.nodeType === 1 &&
      !excluded.test(el.tagName) &&
      !el.closest('svg, [data-kp-preserve-colors], [data-kp-ui]')
    );
  }

  function inspectElement(el, bgKindCache, plannedMap) {
    const plan = {
      el,
      bg: null,
      fg: null,
      line: false,
      fade: false,
      fadeBefore: false,
      fadeAfter: false,
      icons: null
    };
    const style = getComputedStyle(el);
    const bg = parseColor(style.backgroundColor);
    const rawBgImage = style.backgroundImage;
    const hasBgImage = Boolean(rawBgImage && rawBgImage !== 'none');
    const isLightFade = hasBgImage && isLightOnlyLinearGradient(rawBgImage);
    const gradientOrImage = hasBgImage && !isLightFade;
    if (isLightFade && el.style?.getPropertyPriority?.('background-image') !== 'important') {
      plan.fade = true;
    }
    if (!skipPseudoTags.test(el.tagName)) {
      const beforeStyle = getComputedStyle(el, '::before');
      if (beforeStyle?.backgroundImage && beforeStyle.backgroundImage !== 'none' && isLightOnlyLinearGradient(beforeStyle.backgroundImage)) {
        plan.fadeBefore = true;
      }
      const afterStyle = getComputedStyle(el, '::after');
      if (afterStyle?.backgroundImage && afterStyle.backgroundImage !== 'none' && isLightOnlyLinearGradient(afterStyle.backgroundImage)) {
        plan.fadeAfter = true;
      }
    }
    const isPromoColor = Boolean(bg && chroma(bg) > 48);
    const isLightSurface = (isLightFade || !hasBgImage) && isSoftLightSurface(bg);
    if (isLightSurface) {
      // Inline !important cannot be overridden by extension CSS; skip tagging so text keeps its contrast.
      const inlineImportant = el.style?.getPropertyPriority?.('background-color') === 'important';
      if (!inlineImportant) {
        const tag = el.tagName;
        const structural = /^(HTML|BODY|MAIN|ARTICLE|SECTION)$/.test(tag) || /^(root|__next)$/.test(el.id);
        const raised = lum(bg) < 0.95;
        plan.bg = structural ? 'page' : raised ? 'raised' : 'surface';
      }
    }
    if (plannedMap) plannedMap.set(el, plan);
    const context = isPromoColor || gradientOrImage ? 'decorative' : backgroundKind(el, bgKindCache, plannedMap);
    const text = parseColor(style.color);
    if (context === 'dark' && hasDirectText(el) && text && text.a >= 0.6) {
      const l = lum(text);
      if (l < 0.68) {
        const blue = text.b > text.r * 1.22 && text.b > text.g * 1.05;
        plan.fg = blue && el.closest('a') ? 'link' : l > 0.40 ? 'muted' : 'primary';
      }
    }
    if (context === 'dark' && hasLightBorder(style)) {
      plan.line = true;
    }
    if (context === 'dark') {
      plan.icons = inspectButtonSvgIcons(el, context);
    }
    return plan;
  }

  function applyPlan(plan) {
    const { el } = plan;
    if (plan.fade) el.setAttribute('data-kp-fade', '1');
    if (plan.fadeBefore) el.setAttribute('data-kp-fade-before', '1');
    if (plan.fadeAfter) el.setAttribute('data-kp-fade-after', '1');
    if (plan.bg) el.setAttribute('data-kp-bg', plan.bg);
    if (plan.fg) el.setAttribute('data-kp-fg', plan.fg);
    if (plan.line) el.setAttribute('data-kp-line', '1');
    if (plan.icons) {
      for (const item of plan.icons) {
        item.svg.setAttribute('data-kp-icon', item.mode);
      }
    }
    known.set(el, true);
  }

  function recolor(el) {
    if (!isEligible(el) || !wantsDark()) return;
    const hadMarkers = known.has(el);
    if (hadMarkers) {
      el.setAttribute('data-kp-recheck', '1');
      resetMarkers(el);
    }
    try {
      applyPlan(inspectElement(el, null, new Map()));
    } finally {
      if (hadMarkers) el.removeAttribute('data-kp-recheck');
    }
  }

  let tasks = [];
  function addSubtree(root) {
    if (root?.nodeType !== 1 || excluded.test(root.tagName)) return;
    tasks.push(root);
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    let node;
    while ((node = walker.nextNode())) {
      if (!excluded.test(node.tagName)) tasks.push(node);
    }
  }
  function scheduleFlush() {
    if (!scheduled) { scheduled = true; requestAnimationFrame(flush); }
  }
  function flush() {
    scheduled = false;
    if (!wantsDark()) { pending.clear(); pendingNodes.clear(); tasks = []; return; }
    const selected = [];
    if (pending.size) {
      const roots = [...pending]; pending.clear();
      roots.sort((a, b) => a.contains(b) ? -1 : b.contains(a) ? 1 : 0);
      for (const root of roots) if (!selected.some(parent => parent.contains(root))) selected.push(root);
      for (const root of selected) addSubtree(root);
    }
    if (pendingNodes.size) {
      const nodes = [...pendingNodes]; pendingNodes.clear();
      for (const node of nodes) {
        if (!excluded.test(node.tagName) && !selected.some(parent => parent.contains(node))) {
          tasks.push(node);
        }
      }
    }
    const batch = tasks.splice(0, MAX_NODES_PER_FRAME);
    const eligible = [];
    const recheckNodes = [];
    // Phase 1a: reset existing markers on batch nodes before reading computed styles.
    for (const element of batch) {
      if (!element.isConnected || !isEligible(element)) continue;
      if (known.has(element)) {
        element.setAttribute('data-kp-recheck', '1');
        resetMarkers(element);
        recheckNodes.push(element);
      }
      eligible.push(element);
    }
    // Phase 1b (Read) -> Phase 2 (Write): avoid layout thrashing from interleaved reads/writes.
    const bgKindCache = new WeakMap();
    const plannedMap = new WeakMap();
    const plans = [];
    try {
      for (const element of eligible) {
        plans.push(inspectElement(element, bgKindCache, plannedMap));
      }
      for (const plan of plans) {
        applyPlan(plan);
      }
    } finally {
      for (const element of recheckNodes) {
        element.removeAttribute('data-kp-recheck');
      }
    }
    if (tasks.length || pending.size || pendingNodes.size) requestAnimationFrame(flush);
  }
  function queue(root) {
    if (!wantsDark() || !root || root.nodeType !== 1) return;
    pending.add(root);
    scheduleFlush();
  }
  function queueNode(el) {
    if (!wantsDark() || !el || el.nodeType !== 1 || excluded.test(el.tagName)) return;
    pendingNodes.add(el);
    scheduleFlush();
  }

  const observer = typeof MutationObserver === 'function' ? new MutationObserver(changes => {
    if (!wantsDark()) return;
    for (const m of changes) {
      if (m.type === 'childList') {
        for (const n of m.addedNodes) if (n.nodeType === 1) queue(n);
      } else if (m.type === 'attributes') {
        queueNode(m.target);
      }
    }
  }) : null;

  function apply() {
    const html = typeof document !== 'undefined' ? document.documentElement : null;
    if (!html) return;
    if (observer && html !== rootObserved) {
      rootObserved = html;
      observer.disconnect();
      observer.observe(html, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ['class', 'style', 'aria-selected', 'aria-current', 'aria-checked', 'data-active', 'data-selected']
      });
    }
    const dark = wantsDark();
    if (dark) {
      ensureIconStyle();
      if (html.getAttribute('data-kp-theme') !== 'dark') html.setAttribute('data-kp-theme', 'dark');
      queue(html);
    } else {
      html.removeAttribute('data-kp-theme');
      pending.clear(); pendingNodes.clear(); tasks = [];
      html.querySelectorAll?.('[data-kp-bg], [data-kp-fg], [data-kp-line], [data-kp-fade], [data-kp-fade-before], [data-kp-fade-after]')?.forEach?.(resetMarkers);
      html.querySelectorAll?.('[data-kp-icon]')?.forEach?.(n => n.removeAttribute('data-kp-icon'));
    }
  }

  if (typeof MutationObserver === 'function' && typeof document !== 'undefined') {
    documentRootObserver = new MutationObserver(() => {
      if (document.documentElement !== rootObserved) apply();
    });
    documentRootObserver.observe(document, {childList: true});
  }

  globalThis.chrome?.storage?.onChanged?.addListener?.((changes, area) => {
    if (area !== 'local') return;
    const modern = changes[STORAGE_KEY]?.newValue?.siteTheme;
    if (valid(modern)) {
      const prevPreference = preference;
      const wasStored = storedChoiceReceived;
      lastUserChange++;
      storedChoiceReceived = true;
      preference = modern;
      writeThemeCache(modern);
      const htmlDark = typeof document !== 'undefined' && document.documentElement?.getAttribute?.('data-kp-theme') === 'dark';
      if (wasStored && modern === prevPreference && htmlDark === wantsDark()) return;
      apply();
      return;
    }
    const legacy = changes.kcTheme?.newValue;
    if (!storedChoiceReceived && valid(legacy)) {
      lastUserChange++;
      preference = legacy;
      writeThemeCache(legacy);
      apply();
    }
  });

  const beforeLoad = lastUserChange;
  globalThis.chrome?.storage?.local?.get?.([STORAGE_KEY, 'kcTheme'], data => {
    if (globalThis.chrome?.runtime?.lastError || lastUserChange !== beforeLoad) return;
    const modern = data?.settings?.siteTheme;
    const legacy = data?.kcTheme;
    if (valid(modern)) {
      preference = modern;
      storedChoiceReceived = true;
      writeThemeCache(modern);
    } else if (valid(legacy)) {
      preference = legacy;
      writeThemeCache(legacy);
    }
    apply();
  });

  function applyIfThemeChanged() {
    const htmlDark = typeof document !== 'undefined' && document.documentElement?.getAttribute?.('data-kp-theme') === 'dark';
    if (htmlDark !== wantsDark()) apply();
  }

  if (systemDark.addEventListener) systemDark.addEventListener('change', apply);
  else if (systemDark.addListener) systemDark.addListener(apply);
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('pageshow', apply);
    window.addEventListener('popstate', applyIfThemeChanged);
    window.addEventListener('load', () => {
      if (wantsDark() && typeof document !== 'undefined' && document.documentElement) {
        queue(document.documentElement);
      }
    });
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => { if (!document.hidden) applyIfThemeChanged(); });
  }
  apply();

  // Optional test export hook for Node vm unit tests
  try {
    if (globalThis.__KP_THEME_TEST_EXPORT__) {
      const api = Object.freeze({
        THEME_CACHE_KEY,
        MAX_NODES_PER_FRAME,
        parseColor,
        lum,
        chroma,
        isNeutralLight,
        isSoftLightSurface,
        isLightOnlyLinearGradient,
        isDark,
        backgroundKind,
        hasLightBorder,
        recolor,
        apply,
        wantsDark: () => wantsDark(),
        getPreference: () => preference
      });
      if (typeof globalThis.__KP_THEME_TEST_EXPORT__ === 'function') {
        globalThis.__KP_THEME_TEST_EXPORT__(api);
      } else if (typeof globalThis.__KP_THEME_TEST_EXPORT__ === 'object') {
        Object.assign(globalThis.__KP_THEME_TEST_EXPORT__, api);
      } else {
        globalThis.__KP_THEME_TEST_EXPORT__ = api;
      }
    }
  } catch { /* ignore */ }
})();
