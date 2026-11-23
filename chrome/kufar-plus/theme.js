/* Kufar+ v1.5. Context-aware graphite colors, NO geometry/filters/inversion.
   A neutral light surface is recolored together with its OWN dark text. Text
   over advertisements, image/gradient surfaces and branded colored elements
   is deliberately left untouched. The observer updates React/SPA content. */
(() => {
  'use strict';
  if (globalThis.__kufarPlusThemeLoaded) return;
  globalThis.__kufarPlusThemeLoaded = true;

  const STORAGE_KEY = 'settings';
  const valid = value => ['light', 'dark', 'system'].includes(value);
  const systemDark = matchMedia('(prefers-color-scheme: dark)');
  const markers = ['data-kp-bg', 'data-kp-fg', 'data-kp-line'];
  const excluded = /^(SCRIPT|STYLE|LINK|META|NOSCRIPT|IMG|PICTURE|SOURCE|VIDEO|CANVAS|SVG|PATH|IFRAME|OBJECT)$/;
  const graphRoot = document.documentElement;
  const pending = new Set();
  const MAX_NODES_PER_FRAME = 220;
  let preference = 'light';
  let storedChoiceReceived = false;
  let lastUserChange = 0;
  let scheduled = false;
  let rootObserved = null;
  let documentRootObserver;
  const known = new WeakMap();

  function parseColor(s) {
    if (!s || s === 'transparent') return null;
    const nums = s.match(/[\d.]+/g);
    if (!nums || nums.length < 3) return null;
    const [r,g,b] = nums.map(Number);
    const a = nums.length >= 4 ? Number(nums[3]) : 1;
    if ([r,g,b,a].some(n => !Number.isFinite(n))) return null;
    return {r,g,b,a};
  }
  function lum({r,g,b}) {
    return (0.2126*r + 0.7152*g + 0.0722*b) / 255;
  }
  function chroma({r,g,b}) { return Math.max(r,g,b) - Math.min(r,g,b); }
  function isNeutralLight(c) {
    return c && c.a >= 0.85 && lum(c) >= 0.76 && chroma(c) <= 12;
  }
  function isDark(c) { return c && c.a >= 0.85 && lum(c) < 0.48; }
  function wantsDark() { return preference === 'dark' || (preference === 'system' && systemDark.matches); }
  function resetMarkers(el) { for (const name of markers) el.removeAttribute(name); }

  function backgroundKind(el) {
    for (let p = el; p && p.nodeType === 1; p = p.parentElement) {
      if (p.hasAttribute('data-kp-bg')) return 'dark';
      const s = getComputedStyle(p);
      if (s.backgroundImage && s.backgroundImage !== 'none') return 'decorative';
      const c = parseColor(s.backgroundColor);
      if (c && c.a >= 0.85) {
        if (isDark(c)) return 'dark';
        return 'light-or-colored';
      }
    }
    return 'dark'; // the root is graphite when the theme is on
  }

  function hasDirectText(el) {
    // Avoid touching images and graphics. Only text-bearing nodes need fg updates.
    for (const n of el.childNodes) {
      if (n.nodeType === 3 && n.nodeValue.trim()) return true;
    }
    return el.matches('input, textarea, select');
  }

  function recolor(el) {
    if (!el || el.nodeType !== 1 || excluded.test(el.tagName) || el.closest('svg, [data-kp-preserve-colors]')) return;
    if (!wantsDark()) return;

    // Rechecking removes only OUR previous markers, never a site's own styles.
    if (known.has(el)) resetMarkers(el);
    const style = getComputedStyle(el);
    const bg = parseColor(style.backgroundColor);
    const gradientOrImage = style.backgroundImage && style.backgroundImage !== 'none';
    const isPromoColor = bg && chroma(bg) > 46;
    const isLightSurface = !gradientOrImage && isNeutralLight(bg);
    if (isLightSurface) {
      const tag = el.tagName;
      const structural = /^(HTML|BODY|MAIN|ARTICLE|SECTION)$/.test(tag) || /^(root|__next)$/.test(el.id);
      const raised = lum(bg) < 0.95;
      el.setAttribute('data-kp-bg', structural ? 'page' : raised ? 'raised' : 'surface');
      // An inline !important background may outrank extension CSS. In that
      // case keep the site's original light surface AND its dark text.
      if (isNeutralLight(parseColor(getComputedStyle(el).backgroundColor))) {
        el.removeAttribute('data-kp-bg');
      }
    }
    // Decorations remain as-is. Their text must NOT be made pale unconditionally.
    const context = isPromoColor || gradientOrImage ? 'decorative' : backgroundKind(el);
    const text = parseColor(style.color);
    if (context === 'dark' && hasDirectText(el) && text && text.a >= 0.6) {
      const l = lum(text);
      if (l < 0.68) {
        // Dim gray should remain secondary; blue links receive a distinct hue.
        const blue = text.b > text.r * 1.22 && text.b > text.g * 1.05;
        el.setAttribute('data-kp-fg', blue && el.closest('a') ? 'link' : l > 0.40 ? 'muted' : 'primary');
      }
    }
    if (context === 'dark') {
      const border = parseColor(style.borderTopColor);
      if (border && border.a > .7 && lum(border) > .74 && chroma(border) < 45 && style.borderTopWidth !== '0px') {
        el.setAttribute('data-kp-line', '1');
      }
    }
    known.set(el, true);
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
  function flush() {
    scheduled = false;
    if (!wantsDark()) { pending.clear(); tasks = []; return; }
    if (pending.size) {
      // Avoid scanning all content repeatedly when multiple DOM mutations occur.
      const roots = [...pending]; pending.clear();
      roots.sort((a,b) => a.contains(b) ? -1 : b.contains(a) ? 1 : 0);
      const selected = [];
      for (const root of roots) if (!selected.some(parent => parent.contains(root))) selected.push(root);
      for (const root of selected) addSubtree(root);
    }
    const batch = tasks.splice(0, MAX_NODES_PER_FRAME);
    for (const element of batch) if (element.isConnected) recolor(element);
    if (tasks.length || pending.size) requestAnimationFrame(flush);
  }
  function queue(root) {
    if (!wantsDark() || !root || root.nodeType !== 1) return;
    pending.add(root);
    if (!scheduled) { scheduled = true; requestAnimationFrame(flush); }
  }

  const observer = new MutationObserver(changes => {
    if (!wantsDark()) return;
    for (const m of changes) {
      if (m.type === 'childList') {
        for (const n of m.addedNodes) if (n.nodeType === 1) queue(n);
      } else if (m.type === 'attributes') {
        queue(m.target);
      }
    }
  });

  function apply() {
    const html = document.documentElement;
    if (!html) return;
    if (html !== rootObserved) {
      rootObserved = html;
      observer.disconnect();
      observer.observe(html, {subtree: true, childList: true, attributes: true, attributeFilter: ['class','style']});
    }
    const dark = wantsDark();
    if (dark) {
      if (html.getAttribute('data-kp-theme') !== 'dark') html.setAttribute('data-kp-theme','dark');
      queue(html);
    } else {
      html.removeAttribute('data-kp-theme');
      // Remove attributes so saved light mode and future site changes behave normally.
      pending.clear(); tasks = [];
      html.querySelectorAll('[data-kp-bg], [data-kp-fg], [data-kp-line]').forEach(resetMarkers);
    }
  }

  // A replaced root can occur during client-side navigation.
  documentRootObserver = new MutationObserver(() => {
    if (document.documentElement !== rootObserved) apply();
  });
  documentRootObserver.observe(document, {childList: true});
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    const modern = changes[STORAGE_KEY]?.newValue?.siteTheme;
    if (valid(modern)) {
      lastUserChange++;
      storedChoiceReceived = true;
      preference = modern;
      apply();
      return;
    }
    const legacy = changes.kcTheme?.newValue;
    if (!storedChoiceReceived && valid(legacy)) {
      lastUserChange++;
      preference = legacy;
      apply();
    }
  });
  const beforeLoad = lastUserChange;
  chrome.storage.local.get([STORAGE_KEY, 'kcTheme'], data => {
    if (chrome.runtime.lastError || lastUserChange !== beforeLoad) return;
    const modern = data?.settings?.siteTheme;
    const legacy = data?.kcTheme;
    if (valid(modern)) { preference = modern; storedChoiceReceived = true; }
    else if (valid(legacy)) preference = legacy;
    apply();
  });
  if (systemDark.addEventListener) systemDark.addEventListener('change', apply);
  else if (systemDark.addListener) systemDark.addListener(apply);
  window.addEventListener('pageshow', apply);
  window.addEventListener('popstate', apply);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) apply(); });
  apply();
})();
