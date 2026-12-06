const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('node:assert/strict');
const { webcrypto } = require('node:crypto');
const zlib = require('node:zlib');

const root = path.resolve(__dirname, '..');
const distChrome = path.join(root, 'dist', 'chrome');
const distFirefox = path.join(root, 'dist', 'firefox');

const JARGON_RE = /json|oauth|чанк|индекс|\blru\b|\bindexeddb\b|\bblob\b/i;

function utf8Bytes(str) {
  return Buffer.byteLength(String(str), 'utf8');
}

function collectJsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectJsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

function collectManifestFiles(manifest) {
  const files = new Set();
  for (const cs of manifest.content_scripts || []) {
    for (const f of cs.js || []) files.add(f);
    for (const f of cs.css || []) files.add(f);
  }
  if (manifest.background?.service_worker) files.add(manifest.background.service_worker);
  for (const f of manifest.background?.scripts || []) files.add(f);
  for (const war of manifest.web_accessible_resources || []) {
    for (const f of war.resources || []) files.add(f);
  }
  for (const f of Object.values(manifest.icons || {})) files.add(f);
  for (const f of Object.values(manifest.action?.default_icon || {})) files.add(f);
  return [...files];
}

function verifyBuilds() {
  const targets = [
    { name: 'chrome', dir: distChrome },
    { name: 'firefox', dir: distFirefox },
  ];
  const forbiddenPerms = new Set(['identity', 'alarms']);
  const forbiddenHosts = ['googleapis.com', 'accounts.google.com', 'openidconnect.googleapis.com'];

  for (const { name, dir } of targets) {
    assert(fs.existsSync(dir), `${name} dist directory must exist`);
    assert(!fs.existsSync(path.join(dir, 'cloud.js')), `${name} must NOT contain cloud.js`);
    assert(!fs.existsSync(path.join(dir, 'manifest.base.json')), `${name} must NOT contain manifest.base.json`);

    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const manifestRaw = fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8');
    const manifest = JSON.parse(manifestRaw);
    assert.equal(manifest.manifest_version, 3, `${name} manifest_version === 3`);
    assert.equal(manifest.version, '2.12.2', `${name} version === 2.12.2`);
    assert.equal(manifest.version, pkg.version, `${name} manifest version matches package.json`);

    for (const perm of manifest.permissions || []) {
      assert(!forbiddenPerms.has(perm), `${name} must NOT have permission: ${perm}`);
    }
    assert((manifest.permissions || []).includes('contextMenus'), `${name} permissions include contextMenus`);
    assert(!manifest.oauth2, `${name} must NOT have oauth2`);
    for (const host of manifest.host_permissions || []) {
      for (const bad of forbiddenHosts) {
        assert(!host.includes(bad), `${name} must NOT have Google host_permission: ${host}`);
      }
    }
    assert((manifest.host_permissions || []).includes('https://kufar.by/*'), `${name} host_permissions includes kufar.by`);
    assert((manifest.host_permissions || []).includes('https://*.kufar.by/*'), `${name} host_permissions includes *.kufar.by`);

    assert.equal((manifest.content_scripts || []).length, 4, `${name} has 4 content_scripts blocks`);
    for (const cs of manifest.content_scripts || []) {
      assert((cs.matches || []).includes('https://kufar.by/*'), `${name} content_script matches kufar.by`);
      assert((cs.matches || []).includes('https://*.kufar.by/*'), `${name} content_script matches *.kufar.by`);
    }
    for (const war of manifest.web_accessible_resources || []) {
      assert((war.matches || []).includes('https://kufar.by/*'), `${name} web_accessible_resources matches kufar.by`);
      assert((war.matches || []).includes('https://*.kufar.by/*'), `${name} web_accessible_resources matches *.kufar.by`);
    }

    if (name === 'chrome') {
      assert.equal(manifest.background?.service_worker, 'background.js', 'chrome service_worker');
      assert(!manifest.browser_specific_settings, 'chrome has no browser_specific_settings');
    } else {
      assert.deepStrictEqual(manifest.background?.scripts, ['storage.js', 'shared.js', 'snapshots_db.js', 'kufar_api.js', 'deal_scorer.js', 'multisearch/multisearch_store.js', 'background.js'], 'firefox background.scripts');
      assert(manifest.browser_specific_settings?.gecko?.id, 'firefox gecko.id');
    }

    // page_interceptor.js first in content_scripts with document_start + MAIN world
    const firstCs = (manifest.content_scripts || [])[0];
    assert(firstCs, `${name} has first content_script`);
    assert.deepStrictEqual(firstCs.js, ['page_interceptor.js'], `${name} first content_script is page_interceptor.js`);
    assert.equal(firstCs.run_at, 'document_start', `${name} page_interceptor run_at === document_start`);
    assert.equal(firstCs.world, 'MAIN', `${name} page_interceptor world === MAIN`);

    // storage.js before shared.js, price_tracker.js between shared.js and content.js
    const coreCs = (manifest.content_scripts || []).find(cs => (cs.js || []).includes('shared.js'));
    assert(coreCs, `${name} content_scripts includes shared.js`);
    const storageIdx = coreCs.js.indexOf('storage.js');
    const sharedIdx = coreCs.js.indexOf('shared.js');
    const trackerIdx = coreCs.js.indexOf('price_tracker.js');
    const repostIdx = coreCs.js.indexOf('repost_detector.js');
    const shadowIdx = coreCs.js.indexOf('shadow_reseller.js');
    const missingIdx = coreCs.js.indexOf('missing_info.js');
    const scorerIdx = coreCs.js.indexOf('deal_scorer.js');
    const marketEvalIdx = coreCs.js.indexOf('market_eval_ui.js');
    const contentIdx = coreCs.js.indexOf('content.js');
    assert(storageIdx !== -1 && storageIdx < sharedIdx, `${name} storage.js precedes shared.js in content_scripts`);
    assert(trackerIdx > sharedIdx && trackerIdx < contentIdx, `${name} price_tracker.js between shared.js and content.js`);
    assert(repostIdx > trackerIdx && repostIdx < contentIdx, `${name} repost_detector.js after price_tracker.js and before content.js`);
    assert(shadowIdx > repostIdx && missingIdx > repostIdx && shadowIdx < contentIdx && missingIdx < contentIdx, `${name} shadow_reseller.js, missing_info.js after repost_detector.js and before content.js`);
    assert(scorerIdx !== -1 && marketEvalIdx > scorerIdx && marketEvalIdx < contentIdx, `${name} deal_scorer.js -> market_eval_ui.js -> content.js order`);

    const warResources = (manifest.web_accessible_resources || []).flatMap(w => w.resources || []);
    assert.deepEqual(
      [...warResources],
      ['popup/popup.html'],
      `${name} web_accessible_resources exposes only popup/popup.html`
    );
    assert(!warResources.includes('price_tracker.js'), `${name} web_accessible_resources excludes price_tracker.js`);
    assert.equal(manifest.name, 'Kufar+ — фильтры, ЧС, цены и мультипоиск', `${name} manifest.name updated`);
    assert(!(manifest.permissions || []).includes('activeTab'), `${name} does NOT request activeTab`);

    for (const rel of collectManifestFiles(manifest)) {
      assert(fs.existsSync(path.join(dir, rel)), `${name} missing manifest file: ${rel}`);
    }

    assert(fs.existsSync(path.join(dir, 'snapshots_db.js')), `${name} includes snapshots_db.js`);
    assert(fs.existsSync(path.join(dir, 'repost_detector.js')), `${name} includes repost_detector.js`);
    assert(fs.existsSync(path.join(dir, 'shadow_reseller.js')), `${name} includes shadow_reseller.js`);
    assert(!fs.existsSync(path.join(dir, 'interaction_trail.js')), `${name} excludes removed interaction_trail.js`);
    assert(fs.existsSync(path.join(dir, 'missing_info.js')), `${name} includes missing_info.js`);
    assert(fs.existsSync(path.join(dir, 'kufar_api.js')), `${name} includes kufar_api.js`);
    assert(fs.existsSync(path.join(dir, 'deal_scorer.js')), `${name} includes deal_scorer.js`);
    assert(fs.existsSync(path.join(dir, 'market_eval_ui.js')), `${name} includes market_eval_ui.js`);
    for (const msRel of ['multisearch/multisearch.html', 'multisearch/multisearch.css', 'multisearch/multisearch.js', 'multisearch/multisearch_store.js']) {
      assert(fs.existsSync(path.join(dir, msRel)), `${name} includes ${msRel}`);
    }
    const bg = fs.readFileSync(path.join(dir, 'background.js'), 'utf8');
    assert(!bg.includes("importScripts('cloud.js')"), `${name} background.js must NOT include importScripts('cloud.js')`);
    assert(bg.includes("importScripts('storage.js', 'shared.js', 'snapshots_db.js', 'kufar_api.js', 'deal_scorer.js', 'multisearch/multisearch_store.js')"), `${name} background.js includes guarded importScripts`);

    const panel = fs.readFileSync(path.join(dir, 'panel.js'), 'utf8');
    assert(panel.includes('runtimeIsAlive'), `${name} panel.js includes runtimeIsAlive`);
    assert(panel.includes("getElementById('kp-floating-panel-host')"), `${name} panel.js includes kp-floating-panel-host cleanup`);

    const popupHtml = fs.readFileSync(path.join(dir, 'popup', 'popup.html'), 'utf8');
    assert(popupHtml.includes('v2.12.2'), `${name} popup.html includes v2.12.2`);
    assert(popupHtml.includes('href="https://t.me/killmmrs" target="_blank" rel="noopener noreferrer"'), `${name} popup.html has safe Telegram contact link`);
    assert(!popupHtml.includes('v2.1.2') && !popupHtml.includes('v2.1.4') && !popupHtml.includes('v2.1.6') && !popupHtml.includes('v2.2.0') && !popupHtml.includes('v2.2.1') && !popupHtml.includes('v2.3.0') && !popupHtml.includes('v2.4.0') && !popupHtml.includes('v2.5.0') && !popupHtml.includes('v2.6.0') && !popupHtml.includes('v2.7.0') && !popupHtml.includes('v2.8.0') && !popupHtml.includes('v2.9.0') && !popupHtml.includes('v2.10.0') && !popupHtml.includes('v2.10.1') && !popupHtml.includes('v2.11.0') && !popupHtml.includes('v2.11.1') && !popupHtml.includes('v2.12.0'), `${name} popup.html has no stale version`);
    const scriptStorageIdx = popupHtml.indexOf('<script src="../storage.js"');
    const scriptSharedIdx = popupHtml.indexOf('<script src="../shared.js"');
    assert(scriptStorageIdx !== -1 && scriptStorageIdx < scriptSharedIdx, `${name} popup.html loads ../storage.js before ../shared.js`);

    const contentSrc = fs.readFileSync(path.join(dir, 'content.js'), 'utf8');
    assert(!/\bsetInterval\s*\(/.test(contentSrc), `${name} content.js must NOT use setInterval`);

    const jsFiles = collectJsFiles(dir);
    assert(jsFiles.length >= 7, `${name} has expected js files`);
    for (const jsFile of jsFiles) {
      new vm.Script(fs.readFileSync(jsFile, 'utf8'), { filename: jsFile });
    }
  }

  // Static check: no hashed React/Next.js CSS class selectors in src/
  const srcDir = path.join(root, 'src');
  const hashedClassRe = /\bstyles_[A-Za-z0-9_]+__[A-Za-z0-9]{4,}\b|\b[a-z]+_[a-zA-Z0-9]+__[A-Za-z0-9]{5,}\b/;
  const srcFiles = [
    ...fs.readdirSync(srcDir).filter(f => f.endsWith('.js') || f.endsWith('.css')).map(f => path.join(srcDir, f)),
    ...fs.readdirSync(path.join(srcDir, 'popup')).map(f => path.join(srcDir, 'popup', f)),
  ];
  for (const file of srcFiles) {
    const text = fs.readFileSync(file, 'utf8');
    const m = text.match(hashedClassRe);
    assert(!m, `hashed React/Next.js CSS class found in ${path.relative(root, file)}: ${m?.[0]}`);
  }
  console.log('PASS: build manifests, page_interceptor MAIN/document_start, no setInterval, no hashed CSS, and JS syntax.');
}

function verifyNoTechJargon() {
  const popupHtml = fs.readFileSync(path.join(distChrome, 'popup', 'popup.html'), 'utf8');
  const visibleText = popupHtml
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ');
  const POPUP_JARGON_RE = /json|oauth|чанк|индекс|gzip|base64|\blru\b|\bindexeddb\b|\bblob\b/i;
  assert(!POPUP_JARGON_RE.test(visibleText), `popup.html visible text contains tech jargon: ${visibleText.match(POPUP_JARGON_RE)?.[0]}`);

  const manifest = JSON.parse(fs.readFileSync(path.join(distChrome, 'manifest.json'), 'utf8'));
  assert(!JARGON_RE.test(manifest.name || ''), 'manifest.name must not contain tech jargon');
  assert(!JARGON_RE.test(manifest.description || ''), 'manifest.description must not contain tech jargon');

  const bg = fs.readFileSync(path.join(distChrome, 'background.js'), 'utf8');
  const errorMatches = [...bg.matchAll(/(?:new Error|error\s*:)\s*(['"`])((?:\\.|(?!\1).)*)\1/g)];
  assert(errorMatches.length > 0, 'background.js error strings extracted');
  for (const m of errorMatches) {
    assert(!JARGON_RE.test(m[2]), `background.js error text contains tech jargon: ${m[2]}`);
  }

  for (const filePath of [
    path.join(distChrome, 'content.js'),
    path.join(distChrome, 'background.js'),
    path.join(root, 'src', 'panel.js'),
    path.join(root, 'src', 'popup', 'popup.js'),
  ]) {
    const srcText = fs.readFileSync(filePath, 'utf8');
    const uiLiterals = [...srcText.matchAll(/(['"`])((?:\\.|(?!\1).)*[а-яА-ЯёЁ](?:\\.|(?!\1).)*)\1/g)];
    assert(uiLiterals.length > 0, `${path.basename(filePath)} Cyrillic UI strings extracted`);
    const re = filePath.endsWith('popup.js') ? /json|oauth|чанк|индекс|gzip|base64|\blru\b|\bindexeddb\b|\bblob\b/i : JARGON_RE;
    for (const m of uiLiterals) {
      assert(!re.test(m[2]), `${path.basename(filePath)} UI string contains tech jargon: ${m[2]}`);
    }
  }
  console.log('PASS: UI visible text, manifest metadata, content/panel/popup UI strings, and background.js error strings are free of tech jargon.');
}

function createStorageArea(initial = {}, { enforceSyncQuota = false } = {}) {
  const data = structuredClone(initial);
  const listeners = [];

  function syncTotals(candidate) {
    let total = 0;
    for (const [k, v] of Object.entries(candidate)) {
      const itemBytes = utf8Bytes(k) + utf8Bytes(JSON.stringify(v));
      if (itemBytes >= 8192) {
        return `QUOTA_BYTES_PER_ITEM quota exceeded for ${k} (${itemBytes} bytes)`;
      }
      total += itemBytes;
    }
    if (total > 102400) {
      return `QUOTA_BYTES quota exceeded (${total} bytes)`;
    }
    return null;
  }

  return {
    data,
    listeners,
    area: {
      get(keys, cb) {
        let res = {};
        if (keys === null || keys === undefined) {
          res = structuredClone(data);
        } else if (typeof keys === 'string') {
          if (keys in data) res[keys] = structuredClone(data[keys]);
        } else if (Array.isArray(keys)) {
          for (const k of keys) if (k in data) res[k] = structuredClone(data[k]);
        } else {
          for (const [k, defVal] of Object.entries(keys)) {
            res[k] = k in data ? structuredClone(data[k]) : structuredClone(defVal);
          }
        }
        cb(res);
      },
      set(items, cb) {
        if (enforceSyncQuota) {
          const next = { ...data };
          for (const [k, v] of Object.entries(items)) next[k] = structuredClone(v);
          const err = syncTotals(next);
          if (err) {
            cb?.(err);
            return;
          }
        }
        const changes = {};
        for (const [k, v] of Object.entries(items)) {
          const oldValue = data[k];
          const newValue = structuredClone(v);
          data[k] = newValue;
          if (JSON.stringify(oldValue) !== JSON.stringify(newValue)) {
            changes[k] = { oldValue: structuredClone(oldValue), newValue: structuredClone(newValue) };
          }
        }
        cb?.(null);
        if (Object.keys(changes).length) {
          queueMicrotask(() => listeners.forEach(fn => fn(changes)));
        }
      },
      remove(keys, cb) {
        const list = Array.isArray(keys) ? keys : [keys];
        const changes = {};
        for (const k of list) {
          if (k in data) {
            changes[k] = { oldValue: structuredClone(data[k]) };
            delete data[k];
          }
        }
        cb?.();
        if (Object.keys(changes).length) {
          queueMicrotask(() => listeners.forEach(fn => fn(changes)));
        }
      }
    }
  };
}

function createBrowserEnv({ local = {}, sync = {}, loadBackground = false, loadShared = false } = {}) {
  const localStore = createStorageArea(local, { enforceSyncQuota: false });
  const syncStore = createStorageArea(sync, { enforceSyncQuota: true });
  const changeListeners = [];
  const onInstalled = [];
  const onMessage = [];

  localStore.listeners.push(changes => changeListeners.forEach(fn => fn(changes, 'local')));
  syncStore.listeners.push(changes => changeListeners.forEach(fn => fn(changes, 'sync')));

  const runtime = {
    id: 'ext',
    lastError: null,
    getURL: p => 'chrome-extension://ext/' + p,
    onMessage: { addListener: fn => onMessage.push(fn) },
    onInstalled: { addListener: fn => onInstalled.push(fn) },
  };

  function wrapArea(store) {
    return {
      get(keys, cb) { runtime.lastError = null; store.area.get(keys, cb); },
      set(items, cb) {
        store.area.set(items, err => {
          runtime.lastError = err ? { message: err } : null;
          cb?.();
          runtime.lastError = null;
        });
      },
      remove(keys, cb) { runtime.lastError = null; store.area.remove(keys, cb); },
    };
  }

  const chrome = {
    runtime,
    storage: {
      local: wrapArea(localStore),
      sync: wrapArea(syncStore),
      onChanged: { addListener: fn => changeListeners.push(fn) },
    },
    action: { onClicked: { addListener() {} } },
    contextMenus: { create() {}, removeAll(cb) { cb?.(); }, onClicked: { addListener() {} } },
    tabs: { create() {}, sendMessage() { return Promise.resolve(null); } },
    scripting: { executeScript() { return Promise.resolve(); } },
  };

  const context = vm.createContext({
    chrome,
    importScripts() {},
    crypto: webcrypto,
    TextEncoder,
    URL,
    URLSearchParams,
    AbortController,
    fetch: async () => { throw new Error('Network disabled in unit test'); },
    setTimeout,
    clearTimeout,
    console,
    globalThis: null,
  });
  context.globalThis = context;

  const storageSrc = fs.readFileSync(path.join(distChrome, 'storage.js'), 'utf8');
  vm.runInContext(storageSrc, context, { filename: 'storage.js' });

  if (loadShared) {
    const sharedSrc = fs.readFileSync(path.join(distChrome, 'shared.js'), 'utf8');
    vm.runInContext(sharedSrc, context, { filename: 'shared.js' });
  }

  if (loadBackground) {
    const bgSrc = fs.readFileSync(path.join(distChrome, 'background.js'), 'utf8');
    vm.runInContext(bgSrc, context, { filename: 'background.js' });
  }

  return {
    storage: context.KufarStorage,
    localData: localStore.data,
    syncData: syncStore.data,
    triggerInstalled: () => onInstalled.forEach(fn => fn({ reason: 'update' })),
  };
}

function makeSeller(i, note = '', nameSource = 'manual') {
  return {
    id: `u${i}`,
    name: `Прод_${i} 🔥`,
    profileUrl: `https://www.kufar.by/user/u${i}`,
    note,
    nameSource,
  };
}

function assertSyncQuotaValid(syncData) {
  let total = 0;
  for (const [k, v] of Object.entries(syncData)) {
    const bytes = utf8Bytes(k) + utf8Bytes(JSON.stringify(v));
    assert(bytes < 8192, `sync key ${k} exceeds 8192 bytes (${bytes})`);
    total += bytes;
  }
  assert(total <= 102400, `total sync bytes exceed 102400 (${total})`);
}

async function verifyStorageAndBackup() {
  // 1. 1200 records (Cyrillic + notes + emoji) -> sync + clean second browser load()
  const env1 = createBrowserEnv();
  const sellers1200 = Array.from({ length: 1200 }, (_, i) =>
    makeSeller(i, `Зам #${i} 😊`)
  );
  const saved1 = await env1.storage.save({
    enabled: true,
    siteTheme: 'dark',
    showHiddenCards: true,
    blockedSellers: sellers1200,
  });
  assert.equal(saved1.status.mode, 'sync', '1200 sellers fit into storage.sync');
  assertSyncQuotaValid(env1.syncData);

  const env2 = createBrowserEnv({ sync: env1.syncData });
  const loaded2 = await env2.storage.load();
  assert.equal(loaded2.blockedSellers.length, 1200, 'second browser restores all 1200 sellers');
  assert.equal(loaded2.showHiddenCards, true, 'second browser restores showHiddenCards');
  assert.equal(loaded2.blockedSellers[1199].note, 'Зам #1199 😊', 'notes & emoji preserved');

  // 2. Trailing chunk cleanup: 1200 -> 5 sellers removes extra kpSync_* keys
  const prevChunkCount = Object.keys(env1.syncData).filter(k => k.startsWith('kpSync_')).length;
  assert(prevChunkCount > 1, '1200 sellers span multiple sync chunks');
  const savedSmall = await env1.storage.save({
    enabled: true,
    siteTheme: 'dark',
    showHiddenCards: false,
    blockedSellers: sellers1200.slice(0, 5),
  });
  assert.equal(savedSmall.status.mode, 'sync');
  const nextChunkKeys = Object.keys(env1.syncData).filter(k => k.startsWith('kpSync_'));
  assert.equal(nextChunkKeys.length, 1, 'shrinking to 5 sellers leaves only 1 chunk');
  assert(env1.syncData.kpSyncMeta.count === 1, 'meta count updated to 1');

  // 3. Overflow (> 100 KB, fallback to storage.local) with 3000 records + long Cyrillic notes
  const envOverflow = createBrowserEnv();
  const longNote = 'Длинная заметка кириллицей для проверки переполнения квоты синхронизации. ';
  const sellers3000 = Array.from({ length: 3000 }, (_, i) =>
    makeSeller(i, `${longNote}${i}`)
  );
  const savedOverflow = await envOverflow.storage.save({
    enabled: true,
    siteTheme: 'light',
    showHiddenCards: false,
    blockedSellers: sellers3000,
  });
  assert.equal(savedOverflow.status.mode, 'local_fallback', '3000 long records trigger local_fallback');
  assert.equal(savedOverflow.status.reason, 'quota', 'fallback reason is quota');
  assert.equal(envOverflow.localData.settings.blockedSellers.length, 3000, 'all 3000 records saved in storage.local');
  const loadedOverflow = await envOverflow.storage.load();
  assert.equal(loadedOverflow.blockedSellers.length, 3000, 'all 3000 records readable via load()');

  // 4. Migration v2.1.6 + background.js onInstalled cleanup
  const legacySettings = {
    enabled: true,
    siteTheme: 'dark',
    showHiddenCards: true,
    blockedSellers: [makeSeller(42, 'Старая заметка')],
  };
  const envMigrate = createBrowserEnv({
    loadBackground: true,
    local: {
      settings: legacySettings,
      kpCloudState: { connected: true },
      kpCloudRecords: { a: 1 },
      kpCloudAppliedTransition: 'x',
      kpCloudDeviceId: 'dev1',
      kpGoogleToken: 'tok',
      kpFirefoxDesktopClientSecret: 'sec',
    },
  });
  const migrated = await envMigrate.storage.load();
  assert.equal(migrated.blockedSellers.length, 1, 'legacy local settings preserved on load');
  assert.equal(migrated.blockedSellers[0].id, 'u42');
  assert(envMigrate.syncData.kpSyncMeta?.count >= 1, 'legacy local settings pushed to sync');

  envMigrate.triggerInstalled();
  await new Promise(r => setTimeout(r, 20));
  for (const staleKey of [
    'kpCloudState',
    'kpCloudRecords',
    'kpCloudAppliedTransition',
    'kpCloudDeviceId',
    'kpGoogleToken',
    'kpFirefoxDesktopClientSecret',
  ]) {
    assert(!(staleKey in envMigrate.localData), `onInstalled must remove ${staleKey}`);
  }
  assert.equal(envMigrate.localData.settings.blockedSellers.length, 1, 'onInstalled must NOT touch settings');

  // 5. Protection against broken/partial sync (missing chunk does not corrupt local mirror)
  const envBroken = createBrowserEnv({
    local: {
      settings: { enabled: true, siteTheme: 'light', showHiddenCards: false, blockedSellers: [makeSeller(99, 'Локальная')] },
      kpSyncRev: 1,
    },
    sync: structuredClone(env2.syncData),
  });
  delete envBroken.syncData.kpSync_1;
  const afterBroken = await envBroken.storage.load();
  assert.equal(afterBroken.blockedSellers.length, 1, 'broken sync keeps local mirror intact');
  assert.equal(afterBroken.blockedSellers[0].id, 'u99');

  // 6. O(1) sellerIndex + content.js usage check
  const sellers1500 = Array.from({ length: 1500 }, (_, i) => makeSeller(i, `n${i}`));
  const idx = env1.storage.buildSellerIndex(sellers1500);
  assert(
    Object.prototype.toString.call(idx.idSet) === '[object Set]' &&
    Object.prototype.toString.call(idx.byId) === '[object Map]',
    'index exposes Set and Map'
  );
  assert.equal(idx.size, 1500, 'index size === 1500');
  assert.equal(idx.has('u1499'), true);
  assert.equal(idx.has('missing_user'), false);
  assert.equal(idx.get('u7')?.note, 'n7');

  const contentJs = fs.readFileSync(path.join(distChrome, 'content.js'), 'utf8');
  const isBlockedMatch = contentJs.match(/function\s+isBlocked\s*\([^)]*\)\s*\{[^}]*\}/);
  assert(isBlockedMatch, 'content.js defines isBlocked');
  assert(isBlockedMatch[0].includes('sellerIndex.has'), 'isBlocked uses O(1) sellerIndex.has');
  assert(!isBlockedMatch[0].includes('blockedSellers.some'), 'isBlocked does not scan blockedSellers.some');

  // 7. Backup export/parse/merge
  const { exportBackup, parseBackup, mergeBackup } = env1.storage;
  const exported = exportBackup({
    enabled: true,
    siteTheme: 'dark',
    showHiddenCards: true,
    blockedSellers: [makeSeller(1, 'Первая заметка')],
  });
  const parsedV2 = parseBackup(JSON.stringify(exported));
  assert.equal(parsedV2.ok, true);
  assert.equal(parsedV2.format, 'v2');
  assert.equal(parsedV2.sellerCount, 1);

  const parsedLegacyObj = parseBackup(JSON.stringify({ blockedSellers: [{ id: '10', name: 'Ten' }] }));
  assert.equal(parsedLegacyObj.ok, true);
  assert.equal(parsedLegacyObj.format, 'legacy');

  const parsedLegacyList = parseBackup(JSON.stringify(['20', { id: '21', name: 'TwentyOne' }]));
  assert.equal(parsedLegacyList.ok, true);
  assert.equal(parsedLegacyList.format, 'list');
  assert.equal(parsedLegacyList.sellerCount, 2);

  const brokenRes = parseBackup('broken');
  assert.equal(brokenRes.ok, false);
  assert(!JARGON_RE.test(brokenRes.error), `parseBackup error contains tech jargon: ${brokenRes.error}`);

  const merged = mergeBackup(
    {
      enabled: true,
      siteTheme: 'dark',
      showHiddenCards: false,
      blockedSellers: [
        { id: '1', name: 'Продавец 1', note: 'Моя заметка', nameSource: 'auto' },
        { id: '2', name: 'Иван', note: 'Заметка А', nameSource: 'manual' },
      ],
    },
    {
      blockedSellers: [
        { id: '1', name: 'Алексей', note: '', nameSource: 'manual' },
        { id: '2', name: 'Продавец 2', note: 'Заметка Б', nameSource: 'auto' },
        { id: '3', name: 'Новый', note: 'Новая', nameSource: 'manual' },
        { id: '3', name: 'Дубль', note: 'Дубль', nameSource: 'manual' },
      ],
    }
  );
  assert.equal(merged.stats.total, 3, 'mergeBackup produces 3 unique sellers');
  assert.equal(merged.stats.added, 1, 'mergeBackup added 1 new seller');
  const m1 = merged.settings.blockedSellers.find(s => s.id === '1');
  const m2 = merged.settings.blockedSellers.find(s => s.id === '2');
  assert.equal(m1.note, 'Моя заметка', 'existing note not overwritten by empty');
  assert.equal(m1.name, 'Алексей', 'manual name beats placeholder');
  assert(m2.note.includes('Заметка А') && m2.note.includes('Заметка Б'), 'different notes preserved together');
  assert.equal(m2.name, 'Иван', 'manual name kept over placeholder');

  // Regression: mergeBackup with real KufarPlus.sanitize (XSS/placeholder manual name & invalid ID)
  const envSan = createBrowserEnv({ loadShared: true });
  const regMerge = envSan.storage.mergeBackup(
    {
      enabled: true,
      siteTheme: 'light',
      showHiddenCards: false,
      blockedSellers: [{ id: '123', name: 'Иван', note: 'Старая', nameSource: 'auto' }],
    },
    {
      blockedSellers: [
        { id: '123', name: '<img src=x onerror=alert(1)>', nameSource: 'manual' },
        { id: '123', name: 'Продавец 123', nameSource: 'manual' },
        { id: 'bad id!!', name: 'Test' },
      ],
    }
  );
  assert.equal(regMerge.settings.blockedSellers.length, 1, 'invalid ID excluded from blockedSellers');
  assert.equal(regMerge.settings.blockedSellers[0].name, 'Иван', 'XSS/placeholder manual import must not erase valid name');
  assert.equal(regMerge.settings.blockedSellers[0].note, 'Старая');
  assert.equal(regMerge.stats.added, 0, 'invalid ID must not increment stats.added');
  assert.equal(regMerge.stats.total, 1, 'stats.total matches final blockedSellers length');
  assert.equal(
    regMerge.stats.added + regMerge.stats.updated + regMerge.stats.kept,
    regMerge.stats.total,
    'stats invariant added + updated + kept === total'
  );

  console.log('PASS: storage.sync chunking, quota fallback, migration/cleanup, broken-sync guard, O(1) index, and backup merge.');
}

async function verifyPageInterceptor() {
  const posted = [];
  const winListeners = new Map();
  const docListeners = new Map();
  let currentHref = 'https://www.kufar.by/l';

  const origResponsePayload = {
    ads: [{
      ad_id: '111222333',
      account_id: 'seller_777',
      subject: 'Ноутбук',
      company_ad: false,
      account_parameters: [{ p: 'name', v: 'Иван' }]
    }]
  };
  const origRes = new Response(JSON.stringify(origResponsePayload), {
    status: 200,
    headers: { 'content-type': 'application/json' }
  });

  function FakeXHR() {
    this._headers = {};
    this._listeners = new Map();
    this.status = 0;
    this.responseType = '';
    this.responseText = '';
    this.response = null;
  }
  FakeXHR.prototype.open = function(method, url) { this._url = url; };
  FakeXHR.prototype.addEventListener = function(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  };
  FakeXHR.prototype.send = function() {
    this.status = 200;
    this.responseText = JSON.stringify({ ads: [{ ad_link: 'https://www.kufar.by/item/444555666', seller_id: 'seller_888', title: 'Велосипед' }] });
    for (const fn of this._listeners.get('load') || []) fn.call(this, { type: 'load' });
  };
  FakeXHR.prototype.getResponseHeader = function() { return 'application/json'; };

  const nextDataEl = {
    textContent: JSON.stringify({
      props: {
        initialState: {
          ads: [{ ad_id: '777888999', owner_id: 'seller_999', subject: 'Монитор' }]
        }
      }
    })
  };

  const sandbox = {
    __KP_TEST_EXPORT__: {},
    URL,
    URLSearchParams,
    Response,
    WeakMap,
    WeakSet,
    Map,
    Set,
    Array,
    Object,
    JSON,
    Math,
    Date,
    setTimeout,
    clearTimeout,
    console,
    XMLHttpRequest: FakeXHR,
    fetch: async () => origRes,
    history: {
      pushState(_state, _title, nextUrl) {
        currentHref = new URL(nextUrl, currentHref).href;
      },
      replaceState(_state, _title, nextUrl) {
        currentHref = new URL(nextUrl, currentHref).href;
      }
    },
    document: {
      readyState: 'complete',
      getElementById(id) { return id === '__NEXT_DATA__' ? nextDataEl : null; },
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, []);
        docListeners.get(type).push(fn);
      }
    },
    location: {
      get href() { return currentHref; },
      origin: 'https://www.kufar.by',
      hostname: 'www.kufar.by'
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    postMessage(data, targetOrigin) {
      posted.push({ data, targetOrigin });
    },
    globalThis: null,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  const ctx = vm.createContext(sandbox);
  const src = fs.readFileSync(path.join(distChrome, 'page_interceptor.js'), 'utf8');
  vm.runInContext(src, ctx, { filename: 'page_interceptor.js' });
  const api = sandbox.__KP_TEST_EXPORT__;

  // 1. isKufarUrl
  assert.equal(api.isKufarUrl('https://api.kufar.by/search-api/v2/search/rendered-paginated'), true);
  assert.equal(api.isKufarUrl('https://cre-api-v2.kufar.by/items-search/v1/engine/v1/search/rendered-paginated'), true);
  assert.equal(api.isKufarUrl('https://www.kufar.by/_next/data/abc/item.json'), true);
  assert.equal(api.isKufarUrl('/api/v1/ads'), true);
  assert.equal(api.isKufarUrl('https://evil.com/api'), false);
  assert.equal(api.isKufarUrl('//evil.com/api'), false);
  assert.equal(api.isKufarUrl('https://www.kufar.by/logo.png'), false);
  assert.equal(api.isKufarUrl('https://www.kufar.by/app.css'), false);

  // 2. extractRecordsFromPayload + circular refs
  const circular = { ads: [{ ad_id: '123456', account_id: 'acc_1', subject: 'Тест', company_ad: true, account_parameters: [{ p: 'name', v: 'Олег' }] }] };
  circular.self = circular;
  const extracted = api.extractRecordsFromPayload(circular);
  assert.equal(extracted.length, 1);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(extracted[0])), {
    adId: '123456',
    sellerId: 'acc_1',
    sellerName: 'Олег',
    title: 'Тест',
    companyAd: true
  });

  // 3. Passive fetch returns exact original Response
  const fetched = await sandbox.fetch('https://api.kufar.by/search-api/v2/search/rendered-paginated');
  assert.equal(fetched, origRes, 'fetch returns original Response unchanged');
  await new Promise(r => setTimeout(r, 80));

  // 4. Passive XHR
  const xhr = new sandbox.XMLHttpRequest();
  xhr.open('GET', 'https://cre-api.kufar.by/ads-search/v1/engine/v1/search/rendered-paginated');
  xhr.send();
  await new Promise(r => setTimeout(r, 80));

  // 5. Cache request (KUFAR_PLUS_REQUEST_CACHE_V1) + strict origin/source rejection
  const vmGlobal = vm.runInContext('globalThis', ctx);
  for (const fn of winListeners.get('message') || []) {
    fn({ source: null, origin: 'https://www.kufar.by', data: { __kp: api.MSG_REQUEST_CACHE, requestId: 'bad_src' } });
    fn({ source: vmGlobal, origin: '', data: { __kp: api.MSG_REQUEST_CACHE, requestId: 'bad_empty_origin' } });
    fn({ source: vmGlobal, origin: 'https://sub.kufar.by', data: { __kp: api.MSG_REQUEST_CACHE, requestId: 'bad_sub_origin' } });
  }
  assert(!posted.some(p => ['bad_src', 'bad_empty_origin', 'bad_sub_origin'].includes(p.data?.requestId)), 'interceptor rejects null source and empty/mismatched origin');

  for (const fn of winListeners.get('message') || []) {
    fn({
      source: vmGlobal,
      origin: 'https://www.kufar.by',
      data: { __kp: api.MSG_REQUEST_CACHE, requestId: 'req_1' }
    });
  }
  const cacheMsg = posted.find(p => p.data?.__kp === api.MSG_DATA && p.data?.source === 'cache' && p.data?.requestId === 'req_1');
  assert(cacheMsg, 'responds to KUFAR_PLUS_REQUEST_CACHE_V1 with source: cache');
  const cachedIds = new Set(cacheMsg.data.records.map(r => r.adId));
  assert(cachedIds.has('111222333') && cachedIds.has('444555666') && cachedIds.has('777888999'), 'cache includes fetch, XHR, and __NEXT_DATA__ records');

  // 6. SPA navigation (KUFAR_PLUS_NAV_V1)
  sandbox.history.pushState({}, '', '/l?page=2');
  const navMsg = posted.find(p => p.data?.__kp === api.MSG_NAV);
  assert(navMsg, 'history.pushState posts KUFAR_PLUS_NAV_V1');
  assert(navMsg.data.url.includes('/l?page=2'), 'KUFAR_PLUS_NAV_V1 carries updated url');

  console.log('PASS: page_interceptor.js URL filter, payload extraction, passive fetch/XHR, cache bridge, and SPA nav.');
}

async function verifyHiddenAdsAndModes() {
  const env1 = createBrowserEnv({ loadShared: true });
  const ads220 = Array.from({ length: 220 }, (_, i) => ({
    adId: String(100000 + i),
    title: `Товар №${i}`,
    sellerId: `s_${i}`,
    hiddenAt: 1700000000000 + i,
  }));

  const saved = await env1.storage.save({
    enabled: true,
    siteTheme: 'dark',
    showHiddenCards: false,
    hiddenDisplayMode: 'collapse',
    blockedSellers: [makeSeller(1, 'Зам')],
    hiddenAds: ads220,
  });
  assert.equal(saved.status.mode, 'sync', 'collapse mode + 220 hiddenAds fit into storage.sync');
  assertSyncQuotaValid(env1.syncData);

  const env2 = createBrowserEnv({ sync: env1.syncData, loadShared: true });
  const loaded2 = await env2.storage.load();
  assert.equal(loaded2.hiddenDisplayMode, 'collapse', 'hiddenDisplayMode restored from sync');
  assert.equal(loaded2.hiddenAds.length, 220, 'all 220 hiddenAds restored from sync');

  const adIndex = env2.storage.buildAdIndex(loaded2.hiddenAds);
  assert(Object.prototype.toString.call(adIndex.idSet) === '[object Set]', 'adIndex uses Set');
  assert(Object.prototype.toString.call(adIndex.byId) === '[object Map]', 'adIndex uses Map');
  assert.equal(adIndex.size, 220);
  assert.equal(adIndex.has('100219'), true);
  assert.equal(adIndex.get('100219')?.title, 'Товар №219');

  const backup = env2.storage.exportBackup(loaded2);
  const parsed = env2.storage.parseBackup(JSON.stringify(backup));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.settings.hiddenDisplayMode, 'collapse');
  assert.equal(parsed.settings.hiddenAds.length, 220);

  const merged = env2.storage.mergeBackup(
    {
      enabled: true,
      siteTheme: 'dark',
      showHiddenCards: false,
      hiddenDisplayMode: 'collapse',
      blockedSellers: [{ id: '1', name: 'Иван', note: 'Н1', nameSource: 'manual' }],
      hiddenAds: [{ adId: '100000', title: 'Товар №0', sellerId: 's_0', hiddenAt: 1 }],
    },
    parsed.settings
  );
  assert.equal(merged.settings.hiddenAds.length, 220, 'mergeBackup deduplicates hiddenAds by adId');
  assert.equal(
    merged.stats.added + merged.stats.updated + merged.stats.kept,
    merged.stats.total,
    'blockedSellers stats invariant holds with hiddenAds merge'
  );

  console.log('PASS: hiddenDisplayMode, 220 hiddenAds sync/backup/merge, and O(1) buildAdIndex.');
}

function createDomMock() {
  class MockElement {
    constructor(tagName) {
      this.tagName = String(tagName || 'DIV').toUpperCase();
      this.nodeType = 1;
      this.children = [];
      this.parentElement = null;
      this.attrs = new Map();
      this.style = {};
      this.textContent = '';
      this._listeners = new Map();
      this.classList = {
        _set: new Set(),
        add: (...cls) => { for (const c of cls) this.classList._set.add(c); },
        remove: (...cls) => { for (const c of cls) this.classList._set.delete(c); },
        contains: c => this.classList._set.has(c),
      };
    }
    get className() {
      return [...this.classList._set].join(' ');
    }
    set className(val) {
      this.classList._set = new Set(String(val || '').split(/\s+/).filter(Boolean));
    }
    get isConnected() {
      for (let n = this; n; n = n.parentElement) {
        if (n.tagName === 'HTML') return true;
      }
      return false;
    }
    setAttribute(k, v) {
      const val = String(v);
      this.attrs.set(k, val);
      if (k === 'id') this.id = val;
      if (k === 'href') this.href = val;
    }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    hasAttribute(k) { return this.attrs.has(k); }
    removeAttribute(k) { this.attrs.delete(k); }
    appendChild(child) {
      if (child.parentElement) child.remove();
      child.parentElement = this;
      this.children.push(child);
      return child;
    }
    insertBefore(child, ref) {
      if (child.parentElement) child.remove();
      const idx = ref ? this.children.indexOf(ref) : -1;
      child.parentElement = this;
      if (idx === -1) this.children.push(child);
      else this.children.splice(idx, 0, child);
      return child;
    }
    replaceChildren(...nodes) {
      for (const c of [...this.children]) c.parentElement = null;
      this.children = [];
      for (const n of nodes) {
        if (n && typeof n === 'object') this.appendChild(n);
      }
    }
    append(...nodes) {
      for (const n of nodes) {
        if (n && typeof n === 'object') this.appendChild(n);
      }
    }
    hasChildNodes() { return this.children.length > 0; }
    remove() {
      if (!this.parentElement) return;
      const arr = this.parentElement.children;
      const i = arr.indexOf(this);
      if (i !== -1) arr.splice(i, 1);
      this.parentElement = null;
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    matches(sel) {
      if (sel.startsWith('#')) return this.id === sel.slice(1);
      if (sel === '[data-kp-card="1"]') return this.getAttribute('data-kp-card') === '1';
      if (/^\.[a-zA-Z0-9_-]+(\.[a-zA-Z0-9_-]+)*$/.test(sel)) {
        return sel.slice(1).split('.').every(c => this.classList.contains(c));
      }
      if (sel === 'a[href]') return this.tagName === 'A' && this.hasAttribute('href');
      if (sel === 'a[href*="/item/"]') return this.tagName === 'A' && String(this.getAttribute('href') || '').includes('/item/');
      if (sel === 'a[href*="/vi/"]') return this.tagName === 'A' && String(this.getAttribute('href') || '').includes('/vi/');
      if (sel === 'a[href*="/user/"]') return this.tagName === 'A' && String(this.getAttribute('href') || '').includes('/user/');
      if (sel === 'h3') return this.tagName === 'H3';
      if (sel === 'img') return this.tagName === 'IMG';
      return false;
    }
    closest(sel) {
      for (let n = this; n; n = n.parentElement) {
        if (n.matches(sel)) return n;
      }
      return null;
    }
    querySelectorAll(sel) {
      const parts = sel.split(',').map(s => s.trim());
      const out = [];
      const walk = node => {
        for (const c of node.children) {
          if (parts.some(p => c.matches(p))) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) {
      if (sel.startsWith(':scope > ')) {
        const sub = sel.slice(':scope > '.length).trim();
        return this.children.find(c => c.matches(sub)) || null;
      }
      return this.querySelectorAll(sel)[0] || null;
    }
  }

  const body = new MockElement('BODY');
  const documentElement = new MockElement('HTML');
  documentElement.appendChild(body);
  return {
    MockElement,
    document: {
      readyState: 'complete',
      body,
      documentElement,
      createElement: tag => new MockElement(tag),
      getElementById: id => {
        const all = [body];
        while (all.length) {
          const n = all.shift();
          if (n.id === id) return n;
          all.push(...n.children);
        }
        return null;
      },
      querySelectorAll: sel => body.querySelectorAll(sel),
      querySelector: sel => body.querySelector(sel),
    }
  };
}

async function verifyContentCardHidingAndUndo() {
  const { MockElement, document } = createDomMock();
  const grid = new MockElement('DIV');
  grid.style.display = 'grid';
  document.body.appendChild(grid);

  const slots = ['100001', '100002', '100003'].map((adId, i) => {
    const slot = new MockElement('DIV');
    const inner = new MockElement('DIV');
    const link = new MockElement('A');
    link.setAttribute('href', `/item/${adId}`);
    const title = new MockElement('H3');
    title.textContent = `Лот ${adId}`;
    const userLink = new MockElement('A');
    userLink.setAttribute('href', `https://www.kufar.by/user/seller_${i}`);
    inner.appendChild(link);
    inner.appendChild(title);
    inner.appendChild(userLink);
    slot.appendChild(inner);
    grid.appendChild(slot);
    return { slot, inner, link, adId, sellerId: `seller_${i}` };
  });

  const localStore = createStorageArea({
    settings: {
      enabled: true,
      showHiddenCards: true,
      showSellerSignal: true,
      blockedSellers: [{ id: 'num_999', name: 'Продавец', nameSource: 'manual' }],
      trustedSellers: [{ id: 'tr_ph', name: 'Павел', phone: '', addedAt: 1 }],
    },
  }, { enforceSyncQuota: false });
  const syncStore = createStorageArea({}, { enforceSyncQuota: true });
  const chromeMock = {
    runtime: {
      id: 'ext',
      lastError: null,
      onMessage: { addListener() {} },
      sendMessage(msg, cb) {
        const res = msg?.type === 'KP_FETCH_BLOCKED_ADS' ? { ok: true, adIds: ['888777'] } : { ok: true, results: {} };
        cb?.(res);
        return Promise.resolve(res);
      }
    },
    storage: {
      local: {
        get(k, cb) { chromeMock.runtime.lastError = null; localStore.area.get(k, cb); },
        set(v, cb) { localStore.area.set(v, () => { chromeMock.runtime.lastError = null; cb?.(); }); },
        remove(k, cb) { localStore.area.remove(k, cb); },
      },
      sync: {
        get(k, cb) { chromeMock.runtime.lastError = null; syncStore.area.get(k, cb); },
        set(v, cb) { syncStore.area.set(v, err => { chromeMock.runtime.lastError = err ? { message: err } : null; cb?.(); chromeMock.runtime.lastError = null; }); },
        remove(k, cb) { syncStore.area.remove(k, cb); },
      },
      onChanged: { addListener() {} },
    },
  };

  const sandbox = {
    __KP_CONTENT_NO_AUTOSTART__: true,
    __KP_CONTENT_TEST_EXPORT__: {},
    chrome: chromeMock,
    crypto: webcrypto,
    TextEncoder,
    document,
    location: { href: 'https://www.kufar.by/l?query=shorty', origin: 'https://www.kufar.by', hostname: 'www.kufar.by', pathname: '/l', search: '?query=shorty' },
    getComputedStyle: el => ({ display: el.style?.display || 'block' }),
    setTimeout,
    clearTimeout,
    console,
    URL,
    URLSearchParams,
    URLSearchParams,
    AbortController,
    fetch: async () => ({ ok: false }),
    Map,
    Set,
    WeakSet,
    MutationObserver: class { observe() {} disconnect() {} },
    addEventListener() {},
    postMessage() {},
    globalThis: null,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'storage.js'), 'utf8'), ctx, { filename: 'storage.js' });
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'shared.js'), 'utf8'), ctx, { filename: 'shared.js' });
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'content.js'), 'utf8'), ctx, { filename: 'content.js' });
  const api = sandbox.__KP_CONTENT_TEST_EXPORT__;
  const storage = sandbox.KufarStorage;

  // 1. findCardSlot returns the direct child slot of the grid container
  const foundSlot = api.findCardSlot(slots[0].link, slots[0].adId);
  assert.equal(foundSlot, slots[0].slot, 'findCardSlot picks direct child of grid container');
  assert.notEqual(foundSlot, grid, 'findCardSlot does not pick the entire grid');

  // 2. Mode 'remove' -> .kp-hidden-card without removing child nodes; Undo -> restores
  const initialChildrenCount = slots[0].slot.children.length;
  await api.hideAd(slots[0].adId, 'Лот 100001', slots[0].sellerId);
  api.applyCardState(slots[0].slot, slots[0].adId);
  assert.equal(slots[0].slot.classList.contains('kp-hidden-card'), true, 'remove mode adds .kp-hidden-card');
  assert(slots[0].slot.children.length >= initialChildrenCount, 'remove mode keeps original child nodes intact');

  await api.unhideAd(slots[0].adId);
  await new Promise(r => setTimeout(r, 20));
  api.applyCardState(slots[0].slot, slots[0].adId);
  assert.equal(slots[0].slot.classList.contains('kp-hidden-card'), false, 'unhideAd (Undo) removes .kp-hidden-card');

  // 3. Mode 'collapse' -> .kp-collapsed-card + .kp-collapsed-strip; Undo -> restores
  await storage.save({
    enabled: true,
    siteTheme: 'light',
    showHiddenCards: false,
    hiddenDisplayMode: 'collapse',
    blockedSellers: [],
    hiddenAds: [{ adId: slots[1].adId, title: 'Лот 100002', sellerId: slots[1].sellerId, hiddenAt: Date.now() }],
  });
  const loadedCollapse = await storage.load();
  assert.equal(loadedCollapse.hiddenDisplayMode, 'collapse', 'storage.load() returns collapse');
  api.applySettings(loadedCollapse);
  assert.equal(api.isAdHidden(slots[1].adId), true, 'slot 1 adId is hidden');
  const applied = api.applyCardState(slots[1].slot, slots[1].adId);
  assert.equal(applied, true, 'applyCardState returns true');
  assert.equal(slots[1].slot.classList.contains('kp-collapsed-card'), true, 'collapse mode adds .kp-collapsed-card');
  assert(slots[1].slot.querySelector(':scope > .kp-collapsed-strip'), 'collapse mode adds .kp-collapsed-strip');
  assert(slots[1].slot.children.includes(slots[1].inner), 'collapse mode preserves original card DOM');

  await api.unhideAd(slots[1].adId);
  api.applyCardState(slots[1].slot, slots[1].adId);
  assert.equal(slots[1].slot.classList.contains('kp-collapsed-card'), false, 'Undo removes .kp-collapsed-card');
  assert.equal(slots[1].slot.querySelector(':scope > .kp-collapsed-strip'), null, 'Undo removes .kp-collapsed-strip');

  // 4. Seller block & Undo
  await api.blockSeller({ id: slots[2].sellerId, name: 'Продавец 2' });
  api.applyCardState(slots[2].slot, slots[2].adId);
  assert.equal(slots[2].slot.classList.contains('kp-collapsed-card'), true, 'blockSeller hides seller card');
  await api.unblockSeller(slots[2].sellerId);
  await new Promise(r => setTimeout(r, 20));
  api.applyCardState(slots[2].slot, slots[2].adId);
  assert.equal(slots[2].slot.classList.contains('kp-collapsed-card'), false, 'unblockSeller (Undo) restores seller card');

  // 5. Strict postMessage source & origin rejection in content.js
  const vmContentGlobal = vm.runInContext('globalThis', ctx);
  const vmWin = vm.runInContext('window', ctx);
  api.onWindowMessage({
    source: null,
    origin: 'https://www.kufar.by',
    data: { __kp: 'KUFAR_PLUS_DATA_V1', records: [{ adId: '900001', sellerId: 'spoof_null_src' }] }
  });
  api.onWindowMessage({
    source: vmWin,
    origin: '',
    data: { __kp: 'KUFAR_PLUS_DATA_V1', records: [{ adId: '900002', sellerId: 'spoof_empty_origin' }] }
  });
  api.onWindowMessage({
    source: vmWin,
    origin: 'https://sub.kufar.by',
    data: { __kp: 'KUFAR_PLUS_DATA_V1', records: [{ adId: '900003', sellerId: 'spoof_sub_origin' }] }
  });
  assert.equal(api.getState().ownerByAd.has('900001'), false, 'content.js rejects event.source === null');
  assert.equal(api.getState().ownerByAd.has('900002'), false, 'content.js rejects empty event.origin');
  assert.equal(api.getState().ownerByAd.has('900003'), false, 'content.js rejects mismatched subdomain origin');

  api.onWindowMessage({
    source: vmWin,
    origin: 'https://www.kufar.by',
    data: { __kp: 'KUFAR_PLUS_DATA_V1', records: [{ adId: '900004', sellerId: 'valid_seller' }] }
  });
  assert.equal(api.getState().ownerByAd.get('900004')?.id, 'valid_seller', 'content.js accepts exact window + origin');

  // 6. Restore button when card has no sellerId in DOM and is in BOTH hiddenAds and indexedAds
  const noSellerSlot = new MockElement('DIV');
  const noSellerLink = new MockElement('A');
  noSellerLink.setAttribute('href', '/item/888777');
  noSellerSlot.appendChild(noSellerLink);
  grid.appendChild(noSellerSlot);
  api.applySettings({
    enabled: true,
    siteTheme: 'light',
    showHiddenCards: false,
    hiddenDisplayMode: 'collapse',
    blockedSellers: [{ id: 'unknown_owner', name: 'Блок', nameSource: 'manual' }],
    hiddenAds: [{ adId: '888777', title: 'Без продавца', sellerId: '', hiddenAt: Date.now() }],
  });
  api.renderNow();
  await new Promise(r => setTimeout(r, 30));
  api.applyCardState(noSellerSlot, '888777');
  const restoreBtn = noSellerSlot.querySelector('.kp-strip-restore');
  assert(restoreBtn, 'collapsed strip renders restore button');
  for (const fn of restoreBtn._listeners.get('click') || []) {
    fn({ preventDefault() {}, stopPropagation() {} });
  }
  api.applyCardState(noSellerSlot, '888777');
  assert.equal(api.isAdHidden('888777'), false, 'restore button unhides ad even when in both hiddenAds and indexedAds without sellerId');
  assert.equal(noSellerSlot.classList.contains('kp-collapsed-card'), false, 'card restored cleanly');

  console.log('PASS: content.js findCardSlot, remove/collapse modes, strict postMessage guards, and Undo/Restore.');
}

async function verifyStandaloneNotesAndSubdomains() {
  // 1. K.isKufarHost & /vi/<digits> URL parsing
  const env = createBrowserEnv({ loadShared: true });
  const sharedSandbox = {
    chrome: {
      runtime: { id: 'ext', lastError: null },
      storage: { local: { get: (_k, cb) => cb({}), set: (_v, cb) => cb?.() }, sync: { get: (_k, cb) => cb({}) }, onChanged: { addListener() {} } },
    },
    KufarStorage: env.storage,
    URL,
    URLSearchParams,
    AbortController,
    fetch: async () => ({ ok: false }),
    setTimeout,
    clearTimeout,
    console,
    globalThis: null,
  };
  sharedSandbox.globalThis = sharedSandbox;
  const sharedCtx = vm.createContext(sharedSandbox);
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'shared.js'), 'utf8'), sharedCtx, { filename: 'shared.js' });
  const K = sharedSandbox.KufarPlus;

  assert.equal(K.isKufarHost('kufar.by'), true);
  assert.equal(K.isKufarHost('www.kufar.by'), true);
  assert.equal(K.isKufarHost('auto.kufar.by'), true);
  assert.equal(K.isKufarHost('re.kufar.by'), true);
  assert.equal(K.isKufarHost('evil-kufar.by'), false);
  assert.equal(K.isKufarHost('kufar.by.evil.com'), false);

  assert.equal(K.adIdFromUrl('https://re.kufar.by/vi/555666777'), '555666777');
  assert.equal(K.adIdFromUrl('https://auto.kufar.by/item/123456789'), '123456789');

  // page_interceptor.js extracts /vi/<digits>
  const piSandbox = {
    __KP_TEST_EXPORT__: {},
    URL,
    URLSearchParams,
    Response,
    WeakMap,
    WeakSet,
    Map,
    Set,
    Array,
    Object,
    JSON,
    Math,
    Date,
    setTimeout,
    clearTimeout,
    console,
    XMLHttpRequest: function() {},
    fetch: async () => {},
    history: { pushState() {}, replaceState() {} },
    document: { readyState: 'loading', getElementById: () => null, addEventListener() {} },
    location: { href: 'https://auto.kufar.by/l', origin: 'https://auto.kufar.by', hostname: 'auto.kufar.by' },
    addEventListener() {},
    postMessage() {},
    globalThis: null,
  };
  piSandbox.window = piSandbox;
  piSandbox.globalThis = piSandbox;
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'page_interceptor.js'), 'utf8'), vm.createContext(piSandbox), { filename: 'page_interceptor.js' });
  const viRecs = piSandbox.__KP_TEST_EXPORT__.extractRecordsFromPayload({
    ads: [{ ad_link: 'https://auto.kufar.by/vi/555666777', seller_id: 'auto_seller', subject: 'BMW' }]
  });
  assert.equal(viRecs.length, 1);
  assert.equal(viRecs[0].adId, '555666777');
  assert.equal(viRecs[0].sellerId, 'auto_seller');

  // 2. Migration blockedSellers[].note -> sellerNotes, O(1) buildNoteIndexes, storage.sync (<8192 B), backup merge
  const sanitized = K.sanitize({
    enabled: true,
    siteTheme: 'dark',
    blockedSellers: [{ id: 's_mig', name: 'Миграция', note: 'Старая заметка', nameSource: 'manual' }],
  });
  assert.equal(sanitized.sellerNotes.length, 1, 'migrates blockedSellers[].note into sellerNotes');
  assert.equal(sanitized.sellerNotes[0].note, 'Старая заметка');

  const sellerNotesBatch = Array.from({ length: 120 }, (_, i) => ({
    sellerId: `sn_${i}`,
    name: `Продавец ${i}`,
    note: `Заметка продавцу #${i}`,
    updatedAt: 1700000000000 + i,
  }));
  const adNotesBatch = Array.from({ length: 120 }, (_, i) => ({
    adId: String(900000 + i),
    title: `Лот ${i}`,
    url: `https://re.kufar.by/vi/${900000 + i}`,
    note: `Заметка объявлению #${i}`,
    updatedAt: 1700000000000 + i,
  }));

  const env1 = createBrowserEnv({ loadShared: true });
  const saved = await env1.storage.save({
    enabled: true,
    siteTheme: 'dark',
    blockedSellers: [{ id: 's_mig', name: 'Миграция', note: 'Старая заметка', nameSource: 'manual' }],
    sellerNotes: sellerNotesBatch,
    adNotes: adNotesBatch,
  });
  assert.equal(saved.status.mode, 'sync', 'sellerNotes + adNotes fit into storage.sync');
  assertSyncQuotaValid(env1.syncData);

  const env2 = createBrowserEnv({ sync: env1.syncData, loadShared: true });
  const loaded2 = await env2.storage.load();
  assert.equal(loaded2.sellerNotes.length, 121, 'sellerNotes (120 + 1 migrated) restored from sync');
  assert.equal(loaded2.adNotes.length, 120, 'adNotes restored from sync');

  const nIdx = env2.storage.buildNoteIndexes(loaded2.sellerNotes, loaded2.adNotes);
  assert.equal(nIdx.sellerNoteById.has('sn_119'), true);
  assert.equal(nIdx.getSellerNote('sn_119')?.note, 'Заметка продавцу #119');
  assert.equal(nIdx.adNoteById.has('900119'), true);
  assert.equal(nIdx.getAdNote('900119')?.note, 'Заметка объявлению #119');

  const backup = env2.storage.exportBackup(loaded2);
  const parsed = env2.storage.parseBackup(JSON.stringify(backup));
  assert.equal(parsed.ok, true);
  const merged = env2.storage.mergeBackup(
    {
      enabled: true,
      siteTheme: 'dark',
      blockedSellers: [{ id: 's_mig', name: 'Миграция', note: 'Старая заметка', nameSource: 'manual' }],
      sellerNotes: [{ sellerId: 'sn_0', name: 'Продавец 0', note: 'Локальная заметка', updatedAt: 1 }],
      adNotes: [{ adId: '900000', title: 'Лот 0', url: 'https://re.kufar.by/vi/900000', note: 'Локальный лот', updatedAt: 1 }],
    },
    parsed.settings
  );
  const mergedSn0 = merged.settings.sellerNotes.find(x => x.sellerId === 'sn_0');
  const mergedAn0 = merged.settings.adNotes.find(x => x.adId === '900000');
  assert(mergedSn0.note.includes('Локальная заметка') && mergedSn0.note.includes('Заметка продавцу #0'), 'mergeBackup combines different sellerNotes');
  assert(mergedAn0.note.includes('Локальный лот') && mergedAn0.note.includes('Заметка объявлению #0'), 'mergeBackup combines different adNotes');
  assert.equal(
    merged.stats.added + merged.stats.updated + merged.stats.kept,
    merged.stats.total,
    'blockedSellers stats invariant holds with standalone notes merge'
  );

  // Regression A/B: mergeBackup keeps blockedSellers[].note and sellerNotes[].note in sync
  const baseCur = {
    enabled: true,
    siteTheme: 'light',
    blockedSellers: [{ id: 's_sync', name: 'Иван', note: 'Старая', nameSource: 'manual' }],
    sellerNotes: [{ sellerId: 's_sync', name: 'Иван', note: 'Старая', updatedAt: 100 }],
  };
  const caseA = env2.storage.mergeBackup(baseCur, {
    blockedSellers: [{ id: 's_sync', name: 'Иван', note: 'Новая из v2.1.6', nameSource: 'manual' }],
  });
  assert.equal(caseA.settings.blockedSellers[0].note, 'Старая | Новая из v2.1.6', 'caseA updates blockedSellers[].note');
  assert.equal(caseA.settings.sellerNotes[0].note, 'Старая | Новая из v2.1.6', 'caseA syncs sellerNotes[].note');

  const caseB = env2.storage.mergeBackup(baseCur, {
    blockedSellers: [],
    sellerNotes: [{ sellerId: 's_sync', name: 'Иван', note: 'Новая v2.2', updatedAt: 200 }],
  });
  assert.equal(caseB.settings.sellerNotes[0].note, 'Старая | Новая v2.2', 'caseB updates sellerNotes[].note');
  assert.equal(caseB.settings.blockedSellers[0].note, 'Старая | Новая v2.2', 'caseB syncs blockedSellers[].note');

  // Regression: background.js subdomain support (KP_FETCH_BLOCKED_ADS & action.onClicked)
  const bgMsgListeners = [];
  const bgClickListeners = [];
  const tabMessages = [];
  const tabCreates = [];
  const bgSandbox = {
    importScripts() {},
    chrome: {
      runtime: {
        id: 'ext',
        lastError: null,
        getURL: p => 'chrome-extension://ext/' + p,
        onMessage: { addListener: fn => bgMsgListeners.push(fn) },
        onInstalled: { addListener() {} },
      },
      storage: { local: { get: (_k, cb) => cb({}), remove: (_k, cb) => cb?.() } },
      action: { onClicked: { addListener: fn => bgClickListeners.push(fn) } },
      contextMenus: { create() {}, removeAll(cb) { cb?.(); }, onClicked: { addListener() {} } },
      tabs: {
        sendMessage: async (tabId, msg) => { tabMessages.push({ tabId, msg }); return true; },
        create: opts => { tabCreates.push(opts); },
      },
      scripting: { executeScript: async () => {} },
    },
    URL,
    URLSearchParams,
    AbortController,
    fetch: async () => ({ ok: false, status: 404, json: async () => ({}) }),
    setTimeout,
    clearTimeout,
    console,
    Map,
    Set,
    globalThis: null,
  };
  bgSandbox.globalThis = bgSandbox;
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'background.js'), 'utf8'), vm.createContext(bgSandbox), { filename: 'background.js' });
  const msgListener = bgMsgListeners[0];
  assert.equal(
    msgListener({ type: 'KP_FETCH_BLOCKED_ADS', sellers: [] }, { id: 'ext', url: 'https://auto.kufar.by/l' }, () => {}),
    true,
    'background.js accepts KP_FETCH_BLOCKED_ADS from auto.kufar.by'
  );
  assert.equal(
    msgListener({ type: 'KP_FETCH_BLOCKED_ADS', sellers: [] }, { id: 'ext', url: 'https://evil-kufar.by/l' }, () => {}),
    false,
    'background.js rejects KP_FETCH_BLOCKED_ADS from evil-kufar.by'
  );
  await bgClickListeners[0]({ id: 10, url: 'https://re.kufar.by/vi/123456' });
  assert.equal(tabMessages.length, 1, 'action.onClicked sends KP_PANEL_TOGGLE on re.kufar.by');
  assert.equal(tabMessages[0].msg.type, 'KP_PANEL_TOGGLE');
  assert.equal(tabCreates.length, 0, 'action.onClicked does not open popup.html tab on re.kufar.by');

  // 3. content.js: standalone notes, .kp-card-note-badge, note preserved on unblock, kp:stats-updated, kp:quick-toggle
  const { MockElement, document } = createDomMock();
  const grid = new MockElement('DIV');
  grid.style.display = 'grid';
  document.body.appendChild(grid);
  const card = new MockElement('DIV');
  const link = new MockElement('A');
  link.setAttribute('href', 'https://auto.kufar.by/vi/777111');
  const title = new MockElement('H3');
  title.textContent = 'Авто 777111';
  const userLink = new MockElement('A');
  userLink.setAttribute('href', 'https://auto.kufar.by/user/free_seller');
  card.appendChild(link);
  card.appendChild(title);
  card.appendChild(userLink);
  grid.appendChild(card);

  const localStore = createStorageArea({
    settings: {
      enabled: true,
      showHiddenCards: true,
      showSellerSignal: true,
      blockedSellers: [{ id: 'num_999', name: 'Продавец', nameSource: 'manual' }],
      trustedSellers: [{ id: 'tr_ph', name: 'Павел', phone: '', addedAt: 1 }],
    },
  }, { enforceSyncQuota: false });
  const syncStore = createStorageArea({}, { enforceSyncQuota: true });
  const dispatchedEvents = [];
  const chromeMock = {
    runtime: { id: 'ext', lastError: null, onMessage: { addListener() {} }, sendMessage(_m, cb) { cb?.({ ok: true, results: {} }); } },
    storage: {
      local: {
        get(k, cb) { chromeMock.runtime.lastError = null; localStore.area.get(k, cb); },
        set(v, cb) { localStore.area.set(v, () => { chromeMock.runtime.lastError = null; cb?.(); }); },
        remove(k, cb) { localStore.area.remove(k, cb); },
      },
      sync: {
        get(k, cb) { chromeMock.runtime.lastError = null; syncStore.area.get(k, cb); },
        set(v, cb) { syncStore.area.set(v, err => { chromeMock.runtime.lastError = err ? { message: err } : null; cb?.(); chromeMock.runtime.lastError = null; }); },
        remove(k, cb) { syncStore.area.remove(k, cb); },
      },
      onChanged: { addListener() {} },
    },
  };
  const cSandbox = {
    __KP_CONTENT_NO_AUTOSTART__: false,
    __KP_CONTENT_TEST_EXPORT__: {},
    chrome: chromeMock,
    crypto: webcrypto,
    TextEncoder,
    document,
    location: { href: 'https://auto.kufar.by/l', origin: 'https://auto.kufar.by', hostname: 'auto.kufar.by' },
    getComputedStyle: el => ({ display: el.style?.display || 'block' }),
    setTimeout,
    clearTimeout,
    console,
    URL,
    URLSearchParams,
    URLSearchParams,
    AbortController,
    fetch: async () => ({ ok: false }),
    CustomEvent: class CustomEvent { constructor(type, opts) { this.type = type; this.detail = opts?.detail; } },
    dispatchEvent(ev) { dispatchedEvents.push(ev); },
    Map,
    Set,
    WeakSet,
    MutationObserver: class { observe() {} disconnect() {} },
    addEventListener() {},
    postMessage() {},
    globalThis: null,
  };
  cSandbox.window = cSandbox;
  cSandbox.globalThis = cSandbox;
  const cCtx = vm.createContext(cSandbox);
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'storage.js'), 'utf8'), cCtx, { filename: 'storage.js' });
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'shared.js'), 'utf8'), cCtx, { filename: 'shared.js' });
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'content.js'), 'utf8'), cCtx, { filename: 'content.js' });
  const cApi = cSandbox.__KP_CONTENT_TEST_EXPORT__;
  await cSandbox.KufarPriceTracker?.load();

  // Note to non-blocked seller & specific ad
  cApi.saveNote('seller', { sellerId: 'free_seller', name: 'Свободный' }, 'Торгуется хорошо');
  cApi.saveNote('ad', { adId: '777111', title: 'Авто 777111', url: 'https://auto.kufar.by/vi/777111' }, 'Проверить пробег');
  cApi.applyCardState(card, '777111');
  const noteBadge = card.querySelector('.kp-card-note-badge');
  assert(noteBadge, 'renders .kp-card-note-badge on card with standalone note');
  const noteBadgeText = card.querySelector('.kp-note-badge-text');
  assert(noteBadgeText?.textContent.includes('Проверить пробег'), 'note badge shows ad note preview');
  assert.equal(cApi.isBlocked('free_seller'), false, 'seller remains unblocked when only note is added');

  // Block then unblock seller -> sellerNotes preserved!
  cApi.blockSeller({ id: 'free_seller', name: 'Свободный' });
  cApi.unblockSeller('free_seller');
  assert.equal(cApi.getState().settings.sellerNotes.some(n => n.sellerId === 'free_seller' && n.note === 'Торгуется хорошо'), true, 'sellerNote preserved after unblockSeller');

  // Delete ad note -> badge falls back to seller note, then delete seller note -> badge removed
  cApi.deleteNote('ad', { adId: '777111' });
  cApi.applyCardState(card, '777111');
  assert(card.querySelector('.kp-note-badge-text')?.textContent.includes('Торгуется хорошо'), 'falls back to seller note');
  cApi.deleteNote('seller', { sellerId: 'free_seller' });
  cApi.applyCardState(card, '777111');
  assert.equal(card.querySelector('.kp-card-note-badge'), null, 'badge removed when all notes deleted');

  // kp:stats-updated & window.__kpLastStats
  cApi.dispatchStats();
  assert(cSandbox.__kpLastStats && typeof cSandbox.__kpLastStats.totalNotes === 'number', 'window.__kpLastStats populated');
  assert(dispatchedEvents.some(e => e.type === 'kp:stats-updated'), 'kp:stats-updated event dispatched');

  // kp:quick-toggle whitelist of 4 keys
  assert.equal(cApi.handleQuickToggle({ hiddenDisplayMode: 'collapse', siteTheme: 'dark', blockedSellers: [{ id: 'hack' }] }), true);
  assert.equal(cApi.getState().settings.hiddenDisplayMode, 'collapse');
  assert.equal(cApi.getState().settings.siteTheme, 'dark');
  assert.equal(cApi.isBlocked('hack'), false, 'handleQuickToggle ignores non-whitelisted keys');
  assert.equal(cApi.handleQuickToggle({ unknownKey: 123 }), false);

  console.log('PASS: standalone notes, /vi/ & subdomains, note badge, kp:stats-updated, and kp:quick-toggle.');
}

function verifyPanelAndDarkTheme() {
  // 1. theme.js: synchronous anti-flash before chrome.storage.local.get resolves + contrast helpers
  const attrs = new Map();
  let setAttrCalls = 0;
  const docEl = {
    style: { colorScheme: '' },
    setAttribute(k, v) { setAttrCalls++; attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    removeAttribute(k) { attrs.delete(k); },
    hasAttribute(k) { return attrs.has(k); },
  };
  const localStorageStore = new Map([['kp_site_theme_cache', 'dark']]);
  let pendingStorageCb = null;
  const onChangedListeners = [];

  const tSandbox = {
    __KP_THEME_TEST_EXPORT__: {},
    chrome: {
      storage: {
        local: { get(_k, cb) { pendingStorageCb = cb; } },
        onChanged: { addListener: fn => onChangedListeners.push(fn) },
      },
    },
    localStorage: {
      getItem: k => (localStorageStore.has(k) ? localStorageStore.get(k) : null),
      setItem: (k, v) => localStorageStore.set(k, String(v)),
    },
    document: {
      documentElement: docEl,
      readyState: 'loading',
      addEventListener() {},
      querySelectorAll: () => [],
    },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    MutationObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: () => 0,
    getComputedStyle: el => {
      if (el._onGetStyle) el._onGetStyle(el);
      return {
        backgroundColor: el._bg || '',
        backgroundImage: el._bgImg || 'none',
        color: el._color || '',
        borderTopColor: '',
        borderBottomColor: '',
        borderLeftColor: '',
        borderRightColor: '',
        borderTopWidth: '0px',
        borderBottomWidth: '0px',
        borderLeftWidth: '0px',
        borderRightWidth: '0px',
      };
    },
    Map,
    Set,
    WeakSet,
    console,
    globalThis: null,
  };
  tSandbox.window = tSandbox;
  tSandbox.globalThis = tSandbox;
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'theme.js'), 'utf8'), vm.createContext(tSandbox), { filename: 'theme.js' });
  const tApi = tSandbox.__KP_THEME_TEST_EXPORT__;

  // Synchronous anti-flash BEFORE chrome.storage.local.get callback fires
  assert.equal(docEl.getAttribute('data-kp-theme'), 'dark', 'theme.js sets data-kp-theme="dark" synchronously from localStorage cache');
  assert.equal(docEl.style.colorScheme, '', 'theme.js does NOT mutate html.style.colorScheme');
  assert(typeof pendingStorageCb === 'function', 'chrome.storage.local.get was called asynchronously');

  // Resolve initial storage callback with dark theme, then verify non-theme storage.onChanged does NOT re-run apply()
  pendingStorageCb({ settings: { siteTheme: 'dark' } });
  const callsBeforeNonThemeChange = setAttrCalls;
  onChangedListeners[0]({ settings: { newValue: { siteTheme: 'dark', dimSeenAds: false } } }, 'local');
  assert.equal(setAttrCalls, callsBeforeNonThemeChange, 'storage.onChanged without siteTheme change does NOT call apply()');

  // recolor() sets data-kp-recheck during style check and removes it afterwards
  const pillAttrs = new Map([['data-kp-bg', '1']]);
  let sawRecheck = false;
  const pillEl = {
    nodeType: 1,
    tagName: 'DIV',
    parentElement: null,
    closest: () => null,
    matches: () => false,
    childNodes: [],
    style: { getPropertyPriority: () => '' },
    _bg: 'rgb(255, 255, 255)',
    _onGetStyle(el) { if (el.hasAttribute('data-kp-recheck')) sawRecheck = true; },
    setAttribute(k, v) { pillAttrs.set(k, String(v)); },
    getAttribute(k) { return pillAttrs.get(k) ?? null; },
    hasAttribute(k) { return pillAttrs.has(k); },
    removeAttribute(k) { pillAttrs.delete(k); },
  };
  tApi.recolor(pillEl); // 1st pass adds to known WeakSet
  sawRecheck = false;
  tApi.recolor(pillEl); // 2nd pass triggers hadMarkers -> data-kp-recheck
  assert.equal(sawRecheck, true, 'recolor sets data-kp-recheck while checking computed style');
  assert.equal(pillEl.hasAttribute('data-kp-recheck'), false, 'recolor removes data-kp-recheck afterwards');
  assert.equal(pillEl.getAttribute('data-kp-bg'), 'surface', 'recolor restores data-kp-bg="surface" on white surface');

  // isLightOnlyLinearGradient: catches white gradients (data-kp-fade="1"), ignores colored & url()
  assert.equal(tApi.isLightOnlyLinearGradient('linear-gradient(to bottom, rgba(255,255,255,0), rgba(255,255,255,0.95))'), true);
  assert.equal(tApi.isLightOnlyLinearGradient('linear-gradient(to right, rgb(255,0,0), rgb(0,0,255))'), false);
  assert.equal(tApi.isLightOnlyLinearGradient('url(/img.png)'), false);

  const fadeAttrs = new Map();
  const fadeEl = {
    nodeType: 1,
    tagName: 'DIV',
    parentElement: null,
    closest: () => null,
    matches: () => false,
    childNodes: [],
    style: { getPropertyPriority: () => '' },
    _bg: 'rgba(0, 0, 0, 0)',
    _bgImg: 'linear-gradient(to bottom, rgba(255, 255, 255, 0), rgba(255, 255, 255, 0.9))',
    setAttribute(k, v) { fadeAttrs.set(k, String(v)); },
    getAttribute(k) { return fadeAttrs.get(k) ?? null; },
    hasAttribute(k) { return fadeAttrs.has(k); },
    removeAttribute(k) { fadeAttrs.delete(k); },
  };
  tApi.recolor(fadeEl);
  assert.equal(fadeEl.getAttribute('data-kp-fade'), '1', 'recolor sets data-kp-fade="1" on light-only linear gradient');

  const popupCss = fs.readFileSync(path.join(root, 'src', 'popup', 'popup.css'), 'utf8');
  assert(popupCss.includes('html[data-kp-theme="dark"] .toggle-row input:checked'), 'popup.css styles dark mode checked toggles');

  // Semi-transparent light overlay rgba(255,255,255,0.75) & pastel chat bubble
  const semiLight = tApi.parseColor('rgba(255, 255, 255, 0.75)');
  assert(semiLight, 'parses rgba(255, 255, 255, 0.75)');
  assert.equal(tApi.isNeutralLight(semiLight), true, 'semi-transparent white overlay (a=0.75 >= 0.45) detected as neutral light');
  const semiEl = { nodeType: 1, parentElement: null, hasAttribute: () => false, _bg: 'rgba(255, 255, 255, 0.75)' };
  assert.equal(tApi.backgroundKind(semiEl), 'light-or-colored', 'semi-transparent white backgroundKind === light-or-colored');

  const pastelBubble = tApi.parseColor('rgb(220, 238, 255)');
  assert.equal(tApi.isSoftLightSurface(pastelBubble), true, 'pastel chat bubble detected as soft light surface');
  const pastelEl = { nodeType: 1, parentElement: null, hasAttribute: () => false, _bg: 'rgb(220, 238, 255)' };
  assert.equal(tApi.backgroundKind(pastelEl), 'light-or-colored', 'pastel chat bubble backgroundKind === light-or-colored');

  // 2. panel.js in both Chrome & Firefox retains runtimeIsAlive, cleanup, and magnetic tab events
  for (const dir of [distChrome, distFirefox]) {
    const panelSrc = fs.readFileSync(path.join(dir, 'panel.js'), 'utf8');
    assert(panelSrc.includes('runtimeIsAlive'), 'panel.js has runtimeIsAlive');
    assert(panelSrc.includes("getElementById('kp-floating-panel-host')"), 'panel.js cleans up previous host');
    assert(panelSrc.includes('kp:stats-updated'), 'panel.js listens to kp:stats-updated');
    assert(!panelSrc.includes('kp-quick'), 'panel.js removed .kp-quick bar');
    assert(panelSrc.includes('kp-topbar') && panelSrc.includes('Скрыто:') && panelSrc.includes('kp-launcher'), 'panel.js keeps topbar, counter, and K+ launcher');
  }

  console.log('PASS: theme.js synchronous anti-flash & contrast logic, and panel.js magnetic tab checks.');
}

function makeTransferSandbox({ withCompression = true } = {}) {
  const localStore = createStorageArea({
    settings: {
      enabled: true,
      showHiddenCards: true,
      showSellerSignal: true,
      blockedSellers: [{ id: 'num_999', name: 'Продавец', nameSource: 'manual' }],
      trustedSellers: [{ id: 'tr_ph', name: 'Павел', phone: '', addedAt: 1 }],
    },
  }, { enforceSyncQuota: false });
  const syncStore = createStorageArea({}, { enforceSyncQuota: true });
  const sandbox = {
    chrome: {
      runtime: { id: 'ext', lastError: null },
      storage: {
        local: {
          get(k, cb) { localStore.area.get(k, cb); },
          set(v, cb) { localStore.area.set(v, () => cb?.()); },
          remove(k, cb) { localStore.area.remove(k, cb); },
        },
        sync: {
          get(k, cb) { syncStore.area.get(k, cb); },
          set(v, cb) { syncStore.area.set(v, () => cb?.()); },
          remove(k, cb) { syncStore.area.remove(k, cb); },
        },
        onChanged: { addListener() {} },
      },
    },
    crypto: webcrypto,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    btoa,
    atob,
    Blob,
    Response,
    URL,
    URLSearchParams,
    AbortController,
    fetch: async () => ({ ok: false }),
    setTimeout,
    clearTimeout,
    console,
    globalThis: null,
  };
  if (withCompression) {
    sandbox.CompressionStream = CompressionStream;
    sandbox.DecompressionStream = DecompressionStream;
  }
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'storage.js'), 'utf8'), ctx, { filename: 'storage.js' });
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'shared.js'), 'utf8'), ctx, { filename: 'shared.js' });
  return sandbox.KufarPlus;
}

async function verifyTransferCodeAndCleanPopup() {
  const K = makeTransferSandbox({ withCompression: true });
  const KnoGzip = makeTransferSandbox({ withCompression: false });

  // 1. 200 sellers with Cyrillic notes, adNotes, and hiddenAds
  const sampleSettings = {
    enabled: true,
    siteTheme: 'dark',
    showHiddenCards: false,
    hiddenDisplayMode: 'collapse',
    blockedSellers: Array.from({ length: 200 }, (_, i) => makeSeller(i, `Заметка продавцу №${i} 🔥`)),
    sellerNotes: [{ sellerId: 'extra_s', name: 'Отдельный', note: 'Отдельная заметка', updatedAt: 1700000000000 }],
    adNotes: Array.from({ length: 20 }, (_, i) => ({
      adId: String(800000 + i),
      title: `Объявление ${i}`,
      url: `https://re.kufar.by/vi/${800000 + i}`,
      note: `Заметка к лоту ${i}`,
      updatedAt: 1700000000000 + i,
    })),
    hiddenAds: Array.from({ length: 20 }, (_, i) => ({
      adId: String(700000 + i),
      title: `Скрытый ${i}`,
      sellerId: `u${i}`,
      hiddenAt: 1700000000000 + i,
    })),
  };

  const rawBackupLen = JSON.stringify(K.exportBackup(sampleSettings)).length;
  const code = await K.encodeTransferCode(sampleSettings);
  assert(typeof code === 'string' && code.startsWith('KUFARPLUS:'), 'encodeTransferCode produces KUFARPLUS: prefix');
  assert(code.length < rawBackupLen, `transfer code (${code.length}) is shorter than raw backup (${rawBackupLen})`);

  // Simulate messenger line wraps & spaces every 40 chars
  const wrappedCode = code.replace(/(.{40})/g, '$1\r\n ');
  const decoded = await K.decodeTransferCode(wrappedCode);
  assert.equal(decoded.ok, true, 'decodeTransferCode handles wrapped KUFARPLUS: code');
  assert.equal(decoded.settings.blockedSellers.length, 200);
  assert.equal(decoded.settings.adNotes.length, 20);
  assert.equal(decoded.settings.hiddenAds.length, 20);

  const merged = K.mergeBackup(
    {
      enabled: true,
      siteTheme: 'light',
      blockedSellers: [{ id: 'u0', name: 'Прод_0 🔥', note: 'Локальная', nameSource: 'manual' }],
    },
    decoded.settings
  );
  assert.equal(merged.settings.blockedSellers.length, 200);
  assert(merged.settings.blockedSellers.find(s => s.id === 'u0').note.includes('Локальная'));
  assert(merged.settings.blockedSellers.find(s => s.id === 'u0').note.includes('Заметка продавцу №0'));

  // 2. Fallback KUFARPLUS0: without CompressionStream + transparent legacy/plain .txt backup
  const code0 = await KnoGzip.encodeTransferCode(sampleSettings);
  assert(code0.startsWith('KUFARPLUS0:'), 'fallback produces KUFARPLUS0: without CompressionStream');
  const decoded0 = await K.decodeTransferCode(code0);
  assert.equal(decoded0.ok, true, 'K decodes KUFARPLUS0: fallback');
  assert.equal(decoded0.settings.blockedSellers.length, 200);

  const plainDecoded = await K.decodeTransferCode(JSON.stringify(K.exportBackup(sampleSettings)));
  assert.equal(plainDecoded.ok, true, 'decodeTransferCode transparently supports plain backup');

  // 3. Negative tests: broken code (no tech jargon) + >512 KB input + zip-bomb
  const JARGON_TRANSFER_RE = /json|oauth|чанк|индекс|gzip|base64/i;
  const broken = await K.decodeTransferCode('KUFARPLUS:not_valid_payload!!!');
  assert.equal(broken.ok, false);
  assert(!JARGON_TRANSFER_RE.test(broken.error), `decodeTransferCode error has tech jargon: ${broken.error}`);

  const oversized = await K.decodeTransferCode('KUFARPLUS:' + 'A'.repeat(600 * 1024));
  assert.equal(oversized.ok, false, 'rejects >512 KB transfer code');
  assert(!JARGON_TRANSFER_RE.test(oversized.error), 'oversized error free of tech jargon');

  const bombGz = zlib.gzipSync(Buffer.alloc(2.5 * 1024 * 1024, 65));
  const bombB64Url = bombGz.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const bombRes = await K.decodeTransferCode('KUFARPLUS:' + bombB64Url);
  assert.equal(bombRes.ok, false, 'zip-bomb safely rejected');
  assert(!JARGON_TRANSFER_RE.test(bombRes.error), 'zip-bomb error free of tech jargon');

  // 4. DOM/markup check for dist/{chrome,firefox}/popup/popup.html
  for (const dir of [distChrome, distFirefox]) {
    const html = fs.readFileSync(path.join(dir, 'popup', 'popup.html'), 'utf8');
    for (const removedId of ['id="addSeller"', 'id="sellerId"', 'id="addNoteForm"', 'id="noteTargetInput"']) {
      assert(!html.includes(removedId), `${path.basename(dir)} popup.html must NOT contain ${removedId}`);
    }
    for (const requiredToken of ['id="transferCopyBtn"', 'id="transferPasteBtn"', 'id="transferPasteBox"', 'id="currentPageBar"', 'backup-file-details']) {
      assert(html.includes(requiredToken), `${path.basename(dir)} popup.html must contain ${requiredToken}`);
    }
  }

  console.log('PASS: transfer code (gzip + KUFARPLUS0 fallback + zip-bomb guard) and clean popup.html markup.');
}

async function verifyBasicFeedFilters() {
  // 1. page_interceptor.js: priceByn, isNegotiable, companyAd
  const piSandbox = {
    __KP_TEST_EXPORT__: {},
    URL,
    URLSearchParams,
    Response,
    WeakMap,
    WeakSet,
    Map,
    Set,
    Array,
    Object,
    JSON,
    Math,
    Date,
    setTimeout,
    clearTimeout,
    console,
    XMLHttpRequest: function() {},
    fetch: async () => {},
    history: { pushState() {}, replaceState() {} },
    document: { readyState: 'loading', getElementById: () => null, addEventListener() {} },
    location: { href: 'https://www.kufar.by/l', origin: 'https://www.kufar.by', hostname: 'www.kufar.by' },
    addEventListener() {},
    postMessage() {},
    globalThis: null,
  };
  piSandbox.window = piSandbox;
  piSandbox.globalThis = piSandbox;
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'page_interceptor.js'), 'utf8'), vm.createContext(piSandbox), { filename: 'page_interceptor.js' });
  const piRecs = piSandbox.__KP_TEST_EXPORT__.extractRecordsFromPayload({
    ads: [
      { ad_id: '100001', account_id: 's1', subject: 'Лот 1', price_byn: '100', company_ad: true },
      { ad_id: '100002', account_id: 's2', subject: 'Лот 2', price_byn: '15000' },
      { ad_id: '100003', account_id: 's3', subject: 'Лот 3', price_byn: '0' },
      { ad_id: '100004', account_id: 's4', subject: 'Лот 4', price_byn: '' },
    ]
  });
  const byId = new Map(piRecs.map(r => [r.adId, r]));
  assert.equal(byId.get('100001').priceByn, 1);
  assert.equal(byId.get('100001').companyAd, true);
  assert.equal(byId.get('100002').priceByn, 150);
  assert.equal(byId.get('100003').priceByn, 0);
  assert.equal(byId.get('100003').isNegotiable, true);
  assert.equal(byId.get('100004').isNegotiable, true);

  // 2. shared.js + storage.js: sanitize, sync round-trip (fl omitted on defaults, 80 minus-words < 8192 B), transfer + mergeBackup
  const K = makeTransferSandbox({ withCompression: true });
  const dirtyWords = [
    '  <b>Тест</b>  ',
    'ТЕСТ',
    'x'.repeat(80),
    ...Array.from({ length: 110 }, (_, i) => `слово_${i}`)
  ];
  const san = K.sanitize({
    enabled: true,
    filters: { minusWords: dirtyWords, hideZeroOneByn: true, hideNegotiable: false, hideCompanies: true },
  });
  assert.equal(san.filters.minusWords.length, 100, 'minusWords capped at 100');
  assert.equal(san.filters.minusWords[0], 'тест', 'minusWords trimmed, lowercased, HTML-stripped');
  assert.equal(san.filters.minusWords[1].length, 60, 'minusWord capped at 60 chars');

  // Default filters should not write `fl` into compact sync payload
  const envDef = createBrowserEnv({ loadShared: true });
  await envDef.storage.save({ enabled: true, siteTheme: 'light', blockedSellers: [{ id: 'u1', name: 'A', nameSource: 'manual' }] });
  const rawSyncStr = Object.entries(envDef.syncData).filter(([k]) => k.startsWith('kpSync_')).map(([, v]) => v).join('');
  assert(!rawSyncStr.includes("'fl'") && !rawSyncStr.includes('"fl"'), 'default filters omit fl from sync payload');

  // 80 Russian minus-words + 3 toggles fit < 8192 B/key
  const envF1 = createBrowserEnv({ loadShared: true });
  const words80 = Array.from({ length: 80 }, (_, i) => `минус_слово_${i}`);
  const savedF = await envF1.storage.save({
    enabled: true,
    siteTheme: 'dark',
    blockedSellers: [makeSeller(1, 'Зам')],
    filters: { minusWords: words80, hideZeroOneByn: true, hideNegotiable: true, hideCompanies: true },
  });
  assert.equal(savedF.status.mode, 'sync');
  assertSyncQuotaValid(envF1.syncData);

  const envF2 = createBrowserEnv({ sync: envF1.syncData, loadShared: true });
  const loadedF2 = await envF2.storage.load();
  assert.equal(loadedF2.filters.minusWords.length, 80);
  assert.equal(loadedF2.filters.hideZeroOneByn, true);
  assert.equal(loadedF2.filters.hideNegotiable, true);
  assert.equal(loadedF2.filters.hideCompanies, true);

  const codeF = await K.encodeTransferCode(loadedF2);
  const decF = await K.decodeTransferCode(codeF);
  assert.equal(decF.ok, true);
  const mergedF = K.mergeBackup(
    {
      enabled: true,
      blockedSellers: [{ id: 'u1', name: 'Прод_1 🔥', note: 'Н', nameSource: 'manual' }],
      filters: { minusWords: ['минус_слово_0', 'локальное_слово'], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false },
    },
    decF.settings
  );
  assert.equal(mergedF.settings.filters.minusWords.length, 81, 'mergeBackup deduplicates minusWords');
  assert.equal(mergedF.stats.added + mergedF.stats.updated + mergedF.stats.kept, mergedF.stats.total);

  // Regression (#80): transferring into clean browser preserves all 3 filter toggles
  const mergedClean = K.mergeBackup(K.sanitize(K.defaults), decF.settings);
  assert.equal(mergedClean.settings.filters.hideZeroOneByn, true, 'clean browser transfer keeps hideZeroOneByn');
  assert.equal(mergedClean.settings.filters.hideNegotiable, true, 'clean browser transfer keeps hideNegotiable');
  assert.equal(mergedClean.settings.filters.hideCompanies, true, 'clean browser transfer keeps hideCompanies');

  // 3. content.js: evaluateCardFilters + applyCardState + dispatchStats
  const { MockElement, document } = createDomMock();
  const grid = new MockElement('DIV');
  grid.style.display = 'grid';
  document.body.appendChild(grid);

  function makeCard(adId, titleTxt, priceTxt, sellerId, extraBadge = '') {
    const slot = new MockElement('DIV');
    const a = new MockElement('A');
    a.setAttribute('href', `https://www.kufar.by/item/${adId}`);
    const h3 = new MockElement('H3');
    h3.textContent = titleTxt;
    const price = new MockElement('SPAN');
    price.textContent = priceTxt;
    const u = new MockElement('A');
    u.setAttribute('href', `https://www.kufar.by/user/${sellerId}`);
    slot.appendChild(a);
    slot.appendChild(h3);
    slot.appendChild(price);
    slot.appendChild(u);
    if (extraBadge) {
      const b = new MockElement('SPAN');
      b.textContent = extraBadge;
      slot.appendChild(b);
    }
    slot.textContent = [titleTxt, priceTxt, extraBadge].filter(Boolean).join(' ');
    grid.appendChild(slot);
    return slot;
  }

  const cMinusDom = makeCard('200001', 'Продам Срочно iPhone', '500 р.', 'sel_1');
  const cMinusMeta = makeCard('200002', 'Телефон', '500 р.', 'sel_2');
  const cZero = makeCard('200003', 'Стул', '0 р.', 'sel_3');
  const cOne = makeCard('200004', 'Стол', '1 BYN', 'sel_4');
  const cTen = makeCard('200005', 'Лампа', '10 р.', 'sel_5');
  const cOneHalf = makeCard('200006', 'Кружка', '1,50 р.', 'sel_6');
  const cNeg = makeCard('200007', 'Услуги', 'Договорная', 'sel_7');
  const cCompMeta = makeCard('200008', 'Диван', '300 р.', 'sel_8');
  const cCompDom = makeCard('200009', 'Шкаф', '400 р.', 'sel_9', 'Магазин');
  const cPriv = makeCard('200010', 'Книга', '100 р.', 'sel_10');

  const localStore = createStorageArea({
    settings: {
      enabled: true,
      showHiddenCards: true,
      showSellerSignal: true,
      blockedSellers: [{ id: 'num_999', name: 'Продавец', nameSource: 'manual' }],
      trustedSellers: [{ id: 'tr_ph', name: 'Павел', phone: '', addedAt: 1 }],
    },
  }, { enforceSyncQuota: false });
  const syncStore = createStorageArea({}, { enforceSyncQuota: true });
  const chromeMock = {
    runtime: { id: 'ext', lastError: null, onMessage: { addListener() {} }, sendMessage(_m, cb) { cb?.({ ok: true, results: {} }); } },
    storage: {
      local: {
        get(k, cb) { localStore.area.get(k, cb); },
        set(v, cb) { localStore.area.set(v, () => cb?.()); },
        remove(k, cb) { localStore.area.remove(k, cb); },
      },
      sync: {
        get(k, cb) { syncStore.area.get(k, cb); },
        set(v, cb) { syncStore.area.set(v, () => cb?.()); },
        remove(k, cb) { syncStore.area.remove(k, cb); },
      },
      onChanged: { addListener() {} },
    },
  };
  const cSandbox = {
    __KP_CONTENT_NO_AUTOSTART__: false,
    __KP_CONTENT_TEST_EXPORT__: {},
    chrome: chromeMock,
    crypto: webcrypto,
    TextEncoder,
    document,
    location: { href: 'https://www.kufar.by/l?query=shorty', origin: 'https://www.kufar.by', hostname: 'www.kufar.by', pathname: '/l', search: '?query=shorty' },
    getComputedStyle: el => ({ display: el.style?.display || 'block' }),
    setTimeout,
    clearTimeout,
    console,
    URL,
    URLSearchParams,
    URLSearchParams,
    AbortController,
    fetch: async () => ({ ok: false }),
    CustomEvent: class CustomEvent { constructor(type, opts) { this.type = type; this.detail = opts?.detail; } },
    dispatchEvent() {},
    Map,
    Set,
    WeakSet,
    MutationObserver: class { observe() {} disconnect() {} },
    addEventListener() {},
    postMessage() {},
    globalThis: null,
  };
  cSandbox.window = cSandbox;
  cSandbox.globalThis = cSandbox;
  const cCtx = vm.createContext(cSandbox);
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'storage.js'), 'utf8'), cCtx, { filename: 'storage.js' });
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'shared.js'), 'utf8'), cCtx, { filename: 'shared.js' });
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'content.js'), 'utf8'), cCtx, { filename: 'content.js' });
  const cApi = cSandbox.__KP_CONTENT_TEST_EXPORT__;
  await cSandbox.KufarPriceTracker?.load();

  cApi.ingestInterceptorRecords([
    { adId: '200002', sellerId: 'sel_2', title: 'Бронь до завтра', priceByn: 500 },
    { adId: '200008', sellerId: 'sel_8', title: 'Диван', priceByn: 300, companyAd: true },
  ]);

  // A) hideZeroOneByn ONLY (hideNegotiable=false)
  cApi.applySettings({
    enabled: true,
    hiddenDisplayMode: 'remove',
    showHiddenCards: false,
    blockedSellers: [],
    filters: { minusWords: ['срочно', 'бронь'], hideZeroOneByn: true, hideNegotiable: false, hideCompanies: false },
  });
  assert.equal(cApi.evaluateCardFilters('200001', cMinusDom).matched, true, 'minusWord matches DOM title');
  assert.equal(cApi.evaluateCardFilters('200002', cMinusMeta).matched, true, 'minusWord matches meta title');
  assert.equal(cApi.evaluateCardFilters('200003', cZero).matched, true, 'hideZeroOneByn matches 0 р.');
  assert.equal(cApi.evaluateCardFilters('200004', cOne).matched, true, 'hideZeroOneByn matches 1 BYN');
  assert.equal(cApi.evaluateCardFilters('200005', cTen).matched, false, 'hideZeroOneByn ignores 10 р.');
  assert.equal(cApi.evaluateCardFilters('200006', cOneHalf).matched, false, 'hideZeroOneByn ignores 1,50 р.');
  assert.equal(cApi.evaluateCardFilters('200007', cNeg).matched, false, 'hideZeroOneByn does NOT false-match Договорная');

  // Regression (#80): USD ad (price_byn:'0', price_usd:'50000', $500) and 1 500 BYN + Доставка 0 р. NOT hidden by hideZeroOneByn
  const usdPi = piSandbox.__KP_TEST_EXPORT__.extractRecordsFromPayload({
    ads: [{ ad_id: '777001', account_id: 'u1', subject: 'Авто', price_byn: '0', price_usd: '50000' }]
  });
  assert.equal(usdPi[0].priceByn, undefined, 'USD listing does not set priceByn: 0');
  const cUsd = makeCard('777001', 'Авто', '$500', 'sel_usd');
  const cDelivery = makeCard('777002', 'Диван', '1 500 BYN · Доставка 0 р.', 'sel_del');
  cApi.ingestInterceptorRecords([
    usdPi[0],
    { adId: '777002', sellerId: 'sel_del', title: 'Диван', priceByn: 1500 },
  ]);
  cApi.applySettings({
    enabled: true,
    hiddenDisplayMode: 'remove',
    showHiddenCards: false,
    blockedSellers: [],
    filters: { minusWords: [], hideZeroOneByn: true, hideNegotiable: false, hideCompanies: false },
  });
  assert.equal(cApi.evaluateCardFilters('777001', cUsd).matched, false, 'USD listing ($500) NOT hidden by hideZeroOneByn');
  assert.equal(cApi.evaluateCardFilters('777002', cDelivery).matched, false, '1 500 BYN + Доставка 0 р. NOT hidden by hideZeroOneByn');

  // B) hideNegotiable ONLY (hideZeroOneByn=false)
  cApi.applySettings({
    enabled: true,
    hiddenDisplayMode: 'remove',
    showHiddenCards: false,
    blockedSellers: [],
    filters: { minusWords: [], hideZeroOneByn: false, hideNegotiable: true, hideCompanies: false },
  });
  assert.equal(cApi.evaluateCardFilters('200007', cNeg).matched, true, 'hideNegotiable matches Договорная');
  assert.equal(cApi.evaluateCardFilters('200004', cOne).matched, false, 'hideNegotiable does NOT match 1 BYN');

  // C) hideCompanies ONLY
  cApi.applySettings({
    enabled: true,
    hiddenDisplayMode: 'remove',
    showHiddenCards: false,
    blockedSellers: [],
    filters: { minusWords: [], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: true },
  });
  assert.equal(cApi.evaluateCardFilters('200008', cCompMeta).matched, true, 'hideCompanies matches companyAd meta');
  assert.equal(cApi.evaluateCardFilters('200009', cCompDom).matched, true, 'hideCompanies matches DOM Магазин marker');
  assert.equal(cApi.evaluateCardFilters('200010', cPriv).matched, false, 'hideCompanies keeps private seller');

  // D) Modes: remove, collapse, showHiddenCards=true, enabled=false + dispatchStats without double counting
  cApi.applySettings({
    enabled: true,
    hiddenDisplayMode: 'remove',
    showHiddenCards: false,
    blockedSellers: [{ id: 'sel_1', name: 'S1', nameSource: 'manual' }],
    filters: { minusWords: ['срочно'], hideZeroOneByn: true, hideNegotiable: false, hideCompanies: false },
  });
  cApi.renderNow();
  assert.equal(cMinusDom.classList.contains('kp-hidden-card'), true, 'remove mode hides filtered card');
  const st1 = cApi.getState();
  assert.equal(st1.hidden, 3, 'hiddenOnPage=3 (200001 both BL+filter counted once, 200003, 200004)');
  assert.equal(cSandbox.__kpLastStats.hiddenOnPage, 3);
  assert.equal(cSandbox.__kpLastStats.hiddenByFilter, 2, 'hiddenByFilter=2 (cards hidden solely by filter)');

  cApi.applySettings({
    enabled: true,
    hiddenDisplayMode: 'collapse',
    showHiddenCards: false,
    blockedSellers: [],
    filters: { minusWords: ['срочно'], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false },
  });
  cApi.applyCardState(cMinusDom, '200001');
  assert.equal(cMinusDom.classList.contains('kp-collapsed-card'), true, 'collapse mode adds .kp-collapsed-card');
  const strip = cMinusDom.querySelector(':scope > .kp-collapsed-strip');
  assert(strip && strip.querySelector('.kp-strip-peek'), 'collapse strip has reason and peek button');

  cApi.applySettings({
    enabled: true,
    hiddenDisplayMode: 'remove',
    showHiddenCards: true,
    blockedSellers: [],
    filters: { minusWords: ['срочно'], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false },
  });
  cApi.applyCardState(cMinusDom, '200001');
  assert.equal(cMinusDom.classList.contains('kp-shown-hidden-card'), true, 'showHiddenCards=true reveals filtered card');

  cApi.applySettings({
    enabled: false,
    hiddenDisplayMode: 'remove',
    showHiddenCards: false,
    blockedSellers: [],
    filters: { minusWords: ['срочно'], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false },
  });
  cApi.applyCardState(cMinusDom, '200001');
  assert.equal(cMinusDom.classList.contains('kp-hidden-card'), false, 'enabled=false shows all');
  assert.equal(cMinusDom.classList.contains('kp-shown-hidden-card'), false);

  // 4. UI checks: popup.html filters elements & panel.js .kp-header-count
  for (const dir of [distChrome, distFirefox]) {
    const html = fs.readFileSync(path.join(dir, 'popup', 'popup.html'), 'utf8');
    for (const idToken of [
      'id="filtersSection"',
      'id="filterHideZeroOneByn"',
      'id="filterHideNegotiable"',
      'id="filterHideCompanies"',
      'id="filterMinusInput"',
      'id="filterMinusChips"',
      'id="activeFiltersCount"',
    ]) {
      assert(html.includes(idToken), `${path.basename(dir)} popup.html contains ${idToken}`);
    }
    const panelSrc = fs.readFileSync(path.join(dir, 'panel.js'), 'utf8');
    assert(panelSrc.includes('.kp-header-count'), `${path.basename(dir)} panel.js contains .kp-header-count`);
  }

  console.log('PASS: basic feed filters (interceptor, storage/sync/merge, content engine/modes/stats, and UI checks).');
}

async function verifyPriceTrackerSeenAndMedian() {
  function makeTrackerSandbox(localStore) {
    const sandbox = {
      chrome: {
        runtime: { id: 'ext', lastError: null },
        storage: {
          local: {
            get(k, cb) { localStore.area.get(k, cb); },
            set(v, cb) { localStore.area.set(v, () => cb?.()); },
          },
        },
      },
      document: { visibilityState: 'visible', addEventListener() {} },
      addEventListener() {},
      Map,
      Set,
      Math,
      Date,
      setTimeout,
      clearTimeout,
      console,
      globalThis: null,
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    vm.runInContext(
      fs.readFileSync(path.join(distChrome, 'price_tracker.js'), 'utf8'),
      vm.createContext(sandbox),
      { filename: 'price_tracker.js' }
    );
    return sandbox.KufarPriceTracker;
  }

  // 1. LRU 10 000 for prices & seen + flush/load + ignore 0/1 BYN
  const ptStore = createStorageArea({}, { enforceSyncQuota: false });
  const pt1 = makeTrackerSandbox(ptStore);
  await pt1.load();
  const t0 = 1700000000000;
  assert.equal(pt1.observePrice('999999', 0, t0), false, 'ignores 0 BYN');
  assert.equal(pt1.observePrice('999999', 1, t0), false, 'ignores 1 BYN');

  for (let i = 0; i < 10050; i++) {
    pt1.observePrice(String(100000 + i), 100 + (i % 50), t0 + i);
    if (i === 10049) pt1.observePrice('100000', 100, t0 + 20000); // touch first -> MRU
  }
  for (let i = 0; i < 10050; i++) {
    pt1.markSeen(String(200000 + i), t0 + i);
    if (i === 10049) pt1.markSeen('200000', t0 + 20000); // touch first -> MRU
  }
  assert.equal(pt1.getCounts().priceCount, 10000, 'priceMap capped at 10000 LRU');
  assert.equal(pt1.getCounts().seenCount, 10000, 'seenMap capped at 10000 LRU');
  assert.equal(pt1.isSeen('200000'), true, 'MRU seen item kept');
  assert.equal(pt1.isSeen('200001'), false, 'oldest untouched seen item evicted');

  // 2. Price delta: 500 -> 400 over 12 days; unchanged -> null
  pt1.observePrice('555111', 500, t0);
  pt1.observePrice('555111', 400, t0 + 12 * 86400000);
  const deltaInfo = pt1.getPriceDelta('555111', t0 + 12 * 86400000);
  assert.equal(deltaInfo.direction, 'down');
  assert.equal(deltaInfo.delta, -100);
  assert.equal(deltaInfo.days, 12);
  assert.equal(deltaInfo.label, '↓ -100 BYN • 12 дн.');

  pt1.observePrice('555222', 350, t0);
  assert.equal(pt1.getPriceDelta('555222', t0), null, 'unchanged price returns null delta');

  await pt1.flush();
  const pt2 = makeTrackerSandbox(ptStore);
  await pt2.load();
  assert.equal(pt2.getCounts().priceCount, 10000, 'load() restores 10000 prices');
  assert.equal(pt2.getCounts().seenCount, 10000, 'load() restores 10000 seen');
  assert.equal(pt2.isSeen('200000'), true, 'MRU seen preserved after flush+load');
  assert.equal(pt2.isSeen('200001'), false, 'evicted seen stays evicted after flush+load');
  assert.equal(pt2.getPriceDelta('555111', t0 + 12 * 86400000)?.label, '↓ -100 BYN • 12 дн.');

  // 3. computePriceStats
  const stOdd = pt2.computePriceStats([0, 1, 100, 200, 500, NaN, -5]);
  assert.equal(stOdd.count, 3);
  assert.equal(stOdd.min, 100);
  assert.equal(stOdd.median, 200);
  assert.equal(stOdd.p25, 150);
  assert.equal(stOdd.p75, 350);
  assert.equal(stOdd.spreadRatio, 2.33);

  const stEven = pt2.computePriceStats([100, 200, 300, 900]);
  assert.equal(stEven.count, 4);
  assert.equal(stEven.min, 100);
  assert.equal(stEven.median, 250);
  assert.equal(stEven.p25, 175);
  assert.equal(stEven.p75, 450);
  assert.equal(stEven.spreadRatio, 2.57);

  const stOne = pt2.computePriceStats([0, 1, 150]);
  assert.equal(stOne.count, 1);
  assert.equal(stOne.min, 150);
  assert.equal(stOne.median, null, '< 2 valid prices -> median: null');
  assert.equal(stOne.p25, null);
  assert.equal(stOne.p75, null);
  assert.equal(stOne.spreadRatio, null);

  // 4. Integration in content.js: .kp-seen-card, .kp-price-delta.kp-price-down, #kp-price-stats-bar dynamic recalc
  const { MockElement, document } = createDomMock();
  const grid = new MockElement('DIV');
  grid.style.display = 'grid';
  document.body.appendChild(grid);

  function makeCard(adId, titleTxt, priceTxt, sellerId) {
    const slot = new MockElement('DIV');
    const a = new MockElement('A');
    a.setAttribute('href', `https://www.kufar.by/item/${adId}`);
    const h3 = new MockElement('H3');
    h3.textContent = titleTxt;
    const price = new MockElement('SPAN');
    price.textContent = priceTxt;
    const u = new MockElement('A');
    u.setAttribute('href', `https://www.kufar.by/user/${sellerId}`);
    slot.appendChild(a);
    slot.appendChild(h3);
    slot.appendChild(price);
    slot.appendChild(u);
    slot.textContent = `${titleTxt} ${priceTxt}`;
    grid.appendChild(slot);
    return slot;
  }

  const c1 = makeCard('300001', 'Товар А', '400 р.', 's1');
  const c2 = makeCard('300002', 'Товар Б срочно', '200 р.', 's2');
  const c3 = makeCard('300003', 'Товар В', '600 р.', 's3');
  const cZero = makeCard('300004', 'Даром', '0 р.', 's4');

  const localStore = createStorageArea({
    settings: {
      enabled: true,
      showHiddenCards: true,
      showSellerSignal: true,
      blockedSellers: [{ id: 'num_999', name: 'Продавец', nameSource: 'manual' }],
      trustedSellers: [{ id: 'tr_ph', name: 'Павел', phone: '', addedAt: 1 }],
    },
  }, { enforceSyncQuota: false });
  const syncStore = createStorageArea({}, { enforceSyncQuota: true });
  const chromeMock = {
    runtime: { id: 'ext', lastError: null, onMessage: { addListener() {} }, sendMessage(_m, cb) { cb?.({ ok: true, results: {} }); } },
    storage: {
      local: {
        get(k, cb) { localStore.area.get(k, cb); },
        set(v, cb) { localStore.area.set(v, () => cb?.()); },
        remove(k, cb) { localStore.area.remove(k, cb); },
      },
      sync: {
        get(k, cb) { syncStore.area.get(k, cb); },
        set(v, cb) { syncStore.area.set(v, () => cb?.()); },
        remove(k, cb) { syncStore.area.remove(k, cb); },
      },
      onChanged: { addListener() {} },
    },
  };
  const cSandbox = {
    __KP_CONTENT_NO_AUTOSTART__: false,
    __KP_CONTENT_TEST_EXPORT__: {},
    chrome: chromeMock,
    crypto: webcrypto,
    TextEncoder,
    document,
    location: { href: 'https://www.kufar.by/l?query=shorty', origin: 'https://www.kufar.by', hostname: 'www.kufar.by', pathname: '/l', search: '?query=shorty' },
    getComputedStyle: el => ({ display: el.style?.display || 'block' }),
    setTimeout,
    clearTimeout,
    console,
    URL,
    URLSearchParams,
    URLSearchParams,
    AbortController,
    fetch: async () => ({ ok: false }),
    CustomEvent: class CustomEvent { constructor(type, opts) { this.type = type; this.detail = opts?.detail; } },
    dispatchEvent() {},
    Map,
    Set,
    WeakSet,
    MutationObserver: class { observe() {} disconnect() {} },
    addEventListener() {},
    postMessage() {},
    globalThis: null,
  };
  cSandbox.window = cSandbox;
  cSandbox.globalThis = cSandbox;
  const cCtx = vm.createContext(cSandbox);
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'storage.js'), 'utf8'), cCtx, { filename: 'storage.js' });
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'shared.js'), 'utf8'), cCtx, { filename: 'shared.js' });
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'price_tracker.js'), 'utf8'), cCtx, { filename: 'price_tracker.js' });
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'content.js'), 'utf8'), cCtx, { filename: 'content.js' });
  const cApi = cSandbox.__KP_CONTENT_TEST_EXPORT__;
  await cSandbox.KufarPriceTracker?.load();
  const tracker = cSandbox.KufarPriceTracker;
  await tracker.load();
  // Pre-seed price drop 500 -> 400 for 300001
  tracker.observePrice('300001', 500, Date.now() - 5 * 86400000);
  tracker.observePrice('300001', 400, Date.now());

  cApi.applySettings({
    enabled: true,
    dimSeenAds: true,
    trackPriceChanges: true,
    showPriceStatsBar: true,
    blockedSellers: [],
    filters: { minusWords: [], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false },
  });
  cApi.markAdSeen('300001');
  cApi.renderNow();
  assert.equal(c1.classList.contains('kp-seen-card'), true, 'dimSeenAds=true adds .kp-seen-card');
  assert.equal(c1.querySelector('.kp-price-delta'), null, 'feed card does NOT render .kp-price-delta');
  assert.equal(tracker.getPriceDelta('300001')?.direction, 'down', 'observePrice still records price drop for snapshots');

  const readText = el => (el ? [el.textContent, ...el.children.map(readText)].filter(Boolean).join(' ') : '');
  const bar1 = document.getElementById('kp-price-stats-bar');
  assert(bar1, '#kp-price-stats-bar rendered');
  const minText1 = readText(bar1.querySelector('.kp-stats-min'));
  const medText1 = readText(bar1.querySelector('.kp-stats-median'));
  const metaText1 = readText(bar1.querySelector('.kp-stats-meta'));
  assert(minText1.includes('200'), `min is 200 (ignoring 0 BYN), got: ${minText1}`);
  assert(medText1.includes('400'), `median of [200, 400, 600] is 400, got: ${medText1}`);
  assert(metaText1.includes('(по 3 ценам на странице)'), `meta shows "(по 3 ценам на странице)", got: ${metaText1}`);

  // Turn off dimSeenAds -> .kp-seen-card removed; enable minusWord 'срочно' -> c2 (200 BYN) hidden -> min=400, median=500
  cApi.applySettings({
    enabled: true,
    dimSeenAds: false,
    trackPriceChanges: true,
    showPriceStatsBar: true,
    blockedSellers: [],
    filters: { minusWords: ['срочно'], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false },
  });
  cApi.renderNow();
  assert.equal(c1.classList.contains('kp-seen-card'), false, 'dimSeenAds=false removes .kp-seen-card');
  const bar2 = document.getElementById('kp-price-stats-bar');
  const minText2 = readText(bar2.querySelector('.kp-stats-min'));
  const medText2 = readText(bar2.querySelector('.kp-stats-median'));
  assert(minText2.includes('400'), `after filter min recalculates to 400, got: ${minText2}`);
  assert(medText2.includes('500'), `after filter median of [400, 600] is 500, got: ${medText2}`);

  // 5. Settings sync (omit when true, ds/tp/ps: 0 when false) + transfer code + UI IDs
  const envTrue = createBrowserEnv({ loadShared: true });
  await envTrue.storage.save({
    enabled: true,
    dimSeenAds: true,
    trackPriceChanges: true,
    showPriceStatsBar: true,
    blockedSellers: [{ id: 'u1', name: 'A', nameSource: 'manual' }],
  });
  const syncTrueStr = Object.entries(envTrue.syncData).filter(([k]) => k.startsWith('kpSync_')).map(([, v]) => v).join('');
  assert(!syncTrueStr.includes("'ds'") && !syncTrueStr.includes("'tp'") && !syncTrueStr.includes("'ps'"), 'default true flags omitted from sync');

  const envFalse = createBrowserEnv({ loadShared: true });
  await envFalse.storage.save({
    enabled: true,
    dimSeenAds: false,
    trackPriceChanges: false,
    showPriceStatsBar: false,
    blockedSellers: [{ id: 'u1', name: 'A', nameSource: 'manual' }],
  });
  assertSyncQuotaValid(envFalse.syncData);
  const envFalse2 = createBrowserEnv({ sync: envFalse.syncData, loadShared: true });
  const loadedFalse = await envFalse2.storage.load();
  assert.equal(loadedFalse.dimSeenAds, false);
  assert.equal(loadedFalse.trackPriceChanges, false);
  assert.equal(loadedFalse.showPriceStatsBar, false);

  const K = makeTransferSandbox({ withCompression: true });
  const codeA = await K.encodeTransferCode(loadedFalse);
  const decA = await K.decodeTransferCode(codeA);
  assert.equal(decA.ok, true);
  assert.equal(decA.settings.dimSeenAds, false);
  assert.equal(decA.settings.trackPriceChanges, false);
  assert.equal(decA.settings.showPriceStatsBar, false);

  for (const dir of [distChrome, distFirefox]) {
    const html = fs.readFileSync(path.join(dir, 'popup', 'popup.html'), 'utf8');
    assert(!html.includes('id="trackPriceChanges"'), `${path.basename(dir)} popup.html does NOT contain #trackPriceChanges`);
    for (const idTok of ['id="analyticsSection"', 'id="dimSeenAds"', 'id="showMarketAnalytics"', 'id="showHistoryAndSeller"']) {
      assert(html.includes(idTok), `${path.basename(dir)} popup.html contains ${idTok}`);
    }
  }

  console.log('PASS: price_tracker (LRU 10k, delta, median), seen/price-drop UI, dynamic stats bar, and settings.');
}

function createIndexedDbMock() {
  const stores = new Map();
  function makeReq(executor) {
    const req = { result: undefined, error: null, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null };
    queueMicrotask(() => {
      try {
        req.result = executor(req);
        req.onsuccess?.({ target: req });
      } catch (e) {
        req.error = e;
        req.onerror?.({ target: req });
      }
    });
    return req;
  }
  const db = {
    objectStoreNames: { contains: name => stores.has(name) },
    createObjectStore(name) {
      const m = new Map();
      stores.set(name, m);
      return { createIndex() {} };
    },
    close() {},
    transaction(name) {
      const m = stores.get(name);
      const tx = { oncomplete: null, onerror: null, onabort: null, error: null };
      queueMicrotask(() => tx.oncomplete?.());
      return {
        ...tx,
        objectStore() {
          return {
            get: key => makeReq(() => (m.has(key) ? structuredClone(m.get(key)) : undefined)),
            put: val => makeReq(() => { m.set(val.adId, structuredClone(val)); return val.adId; }),
            delete: key => makeReq(() => { m.delete(key); return undefined; }),
            getAll: () => makeReq(() => [...m.values()].map(v => structuredClone(v))),
            getAllKeys: () => makeReq(() => [...m.keys()]),
            count: () => makeReq(() => m.size),
          };
        },
      };
    },
  };
  return {
    open() {
      const req = { result: db, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
      queueMicrotask(() => {
        if (!stores.has('snapshots')) {
          req.onupgradeneeded?.({ target: req });
        }
        req.onsuccess?.({ target: req });
      });
      return req;
    },
  };
}

async function verifySnapshotBookmarks() {
  // 1. IndexedDB CRUD, sanitization & protection (snapshots_db.js)
  const indexedDB = createIndexedDbMock();
  const dbSandbox = {
    indexedDB,
    URL,
    URLSearchParams,
    AbortController,
    fetch: async () => ({ ok: false }),
    setTimeout,
    clearTimeout,
    console,
    Map,
    Set,
    Date,
    Math,
    JSON,
    globalThis: null,
  };
  dbSandbox.globalThis = dbSandbox;
  vm.runInContext(
    fs.readFileSync(path.join(distChrome, 'snapshots_db.js'), 'utf8'),
    vm.createContext(dbSandbox),
    { filename: 'snapshots_db.js' }
  );
  const DB = dbSandbox.KufarSnapshotsDB;

  assert.equal(DB.isAllowedKufarImageUrl('https://rms.kufar.by/v1/gallery/1.jpg'), true);
  assert.equal(DB.isAllowedKufarImageUrl('https://evil.com/1.jpg'), false);

  const svgSan = DB.sanitizeSnapshot({
    adId: '910001',
    url: 'https://evil.com/phish',
    thumbnailDataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
  });
  assert.equal(svgSan.thumbnailDataUrl, '', 'rejects image/svg+xml data URL');
  assert(!svgSan.url.includes('evil.com'), 'rejects external URL');

  const validJpeg = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/';
  const firstSave = await DB.saveSnapshot({
    adId: '910001',
    url: 'https://auto.kufar.by/vi/910001',
    title: 'Ёлка новогодняя',
    priceByn: 250,
    priceHistory: [{ priceByn: 300, ts: 1700000000000 }],
    description: 'Отличное состояние, торг',
    thumbnailDataUrl: validJpeg,
    sellerId: 'sel_auto',
    sellerName: 'Алексей',
    note: 'Позвонить вечером',
    folder: 'Авто',
    tags: ['зима', 'срочно'],
  });
  assert.equal(firstSave.folder, 'Авто');
  assert.equal(firstSave.thumbnailDataUrl, validJpeg);

  // Soft-upsert preserves savedAt, description, thumbnail, note, folder, tags & merges priceHistory
  const secondSave = await DB.saveSnapshot({
    adId: '910001',
    title: 'Ёлка новогодняя',
    priceByn: 220,
  });
  assert.equal(secondSave.savedAt, firstSave.savedAt, 'soft-upsert preserves savedAt');
  assert.equal(secondSave.description, 'Отличное состояние, торг', 'soft-upsert preserves description');
  assert.equal(secondSave.thumbnailDataUrl, validJpeg, 'soft-upsert preserves thumbnail');
  assert.equal(secondSave.note, 'Позвонить вечером', 'soft-upsert preserves note');
  assert.equal(secondSave.folder, 'Авто', 'soft-upsert preserves folder');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(secondSave.tags)), ['зима', 'срочно'], 'soft-upsert preserves tags');
  assert(secondSave.priceHistory.length >= 2, 'soft-upsert merges priceHistory');

  // Filtering: folder, unfiledOnly, tag, query (ё -> е), status + listFoldersAndTags
  await DB.saveSnapshot({ adId: '910002', title: 'Велосипед', priceByn: 500, folder: '', tags: ['лето'] });
  const byFolder = await DB.listSnapshots({ folder: 'Авто' });
  assert.equal(byFolder.length, 1);
  const unfiled = await DB.listSnapshots({ unfiledOnly: true });
  assert.equal(unfiled.length, 1);
  assert.equal(unfiled[0].adId, '910002');
  const byTag = await DB.listSnapshots({ tag: 'зима' });
  assert.equal(byTag.length, 1);
  const byQuery = await DB.listSnapshots({ query: 'елка' });
  assert.equal(byQuery.length, 1, 'query normalizes ё -> е');

  const metaCounts = await DB.listFoldersAndTags();
  assert.equal(metaCounts.total, 2);
  assert.equal(metaCounts.folders[0].name, 'Авто');
  assert.equal(metaCounts.folders[0].count, 1);
  assert.equal(metaCounts.tags.length, 3);

  const afterMeta = await DB.updateSnapshotMeta('910001', { note: 'Новая заметка', folder: 'Избранное', tags: ['топ'] });
  assert.equal(afterMeta.description, 'Отличное состояние, торг', 'updateSnapshotMeta does not overwrite description');
  assert.equal(afterMeta.thumbnailDataUrl, validJpeg, 'updateSnapshotMeta does not overwrite thumbnail');

  // 2. Removed ad ('removed') & bridge protection in dist/chrome/background.js
  const bgMsgListeners = [];
  const bgSandbox = {
    importScripts() {},
    KufarSnapshotsDB: DB,
    chrome: {
      runtime: {
        id: 'ext',
        lastError: null,
        getURL: p => 'chrome-extension://ext/' + p,
        onMessage: { addListener: fn => bgMsgListeners.push(fn) },
        onInstalled: { addListener() {} },
      },
      storage: { local: { get: (_k, cb) => cb({}), remove: (_k, cb) => cb?.() } },
      action: { onClicked: { addListener() {} } },
    contextMenus: { create() {}, removeAll(cb) { cb?.(); }, onClicked: { addListener() {} } },
      tabs: { sendMessage: async () => null, create() {} },
      scripting: { executeScript: async () => {} },
    },
    URL,
    URLSearchParams,
    AbortController,
    fetch: async () => ({ ok: false, status: 404, text: async () => 'Not Found' }),
    setTimeout,
    clearTimeout,
    console,
    Map,
    Set,
    globalThis: null,
  };
  bgSandbox.globalThis = bgSandbox;
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'background.js'), 'utf8'), vm.createContext(bgSandbox), { filename: 'background.js' });
  const callBg = (msg, sender = { id: 'ext', url: 'https://www.kufar.by/item/910001' }) =>
    new Promise(resolve => {
      for (const fn of bgMsgListeners) {
        if (fn(msg, sender, resolve) === true) return;
      }
      resolve({ rejected: true });
    });

  // Foreign sender.id rejected
  const foreignRes = await callBg({ type: 'KP_SNAPSHOT_LIST' }, { id: 'evil_ext', url: 'https://www.kufar.by/l' });
  assert.equal(foreignRes.rejected, true, 'rejects foreign sender.id');

  // 404 -> status 'removed', all fields preserved
  const checkRes = await callBg({ type: 'KP_SNAPSHOT_CHECK_STATUS', adId: '910001' });
  assert.equal(checkRes.ok, true);
  assert.equal(checkRes.snapshot.status, 'removed');

  const getRes = await callBg({ type: 'KP_SNAPSHOT_GET', adId: '910001' });
  assert.equal(getRes.snapshot.status, 'removed');
  assert.equal(getRes.snapshot.title, 'Ёлка новогодняя');
  assert.equal(getRes.snapshot.description, 'Отличное состояние, торг');
  assert.equal(getRes.snapshot.thumbnailDataUrl, validJpeg);
  assert.equal(getRes.snapshot.note, 'Новая заметка');

  const listRemoved = await callBg({ type: 'KP_SNAPSHOT_LIST', filter: { status: 'removed' } });
  assert.equal(listRemoved.snapshots.length, 1);

  // 3. Page capture & removed ad auto-detect in dist/chrome/content.js
  const { MockElement, document } = createDomMock();
  const h1 = new MockElement('H1');
  h1.textContent = 'Шкаф купе';
  const desc = new MockElement('DIV');
  desc.setAttribute('itemprop', 'description');
  desc.textContent = 'Самовывоз Минск';
  const ogImg = new MockElement('META');
  ogImg.setAttribute('property', 'og:image');
  ogImg.setAttribute('content', 'https://rms.kufar.by/v1/gallery/920001.jpg');
  document.body.appendChild(h1);
  document.body.appendChild(desc);
  document.body.appendChild(ogImg);

  const sentBg = [];
  const origQuerySelector = document.querySelector;
  document.querySelector = sel => {
    if (sel === 'h1') return h1;
    if (sel === '[itemprop="description"]') return desc;
    if (sel === 'meta[property="og:image"]') return ogImg;
    return origQuerySelector(sel);
  };
  const origQuerySelectorAll = document.querySelectorAll;
  document.querySelectorAll = sel => {
    if (sel === '[itemprop="description"]') return [desc];
    return origQuerySelectorAll(sel);
  };

  const localStore = createStorageArea({
    settings: {
      enabled: true,
      showHiddenCards: true,
      showSellerSignal: true,
      blockedSellers: [{ id: 'num_999', name: 'Продавец', nameSource: 'manual' }],
      trustedSellers: [{ id: 'tr_ph', name: 'Павел', phone: '', addedAt: 1 }],
    },
  }, { enforceSyncQuota: false });
  const syncStore = createStorageArea({}, { enforceSyncQuota: true });
  const cSandbox = {
    __KP_CONTENT_NO_AUTOSTART__: false,
    __KP_CONTENT_TEST_EXPORT__: {},
    chrome: {
      runtime: {
        id: 'ext',
        lastError: null,
        onMessage: { addListener() {} },
        sendMessage(msg, cb) {
          sentBg.push(msg);
          cb?.({ ok: true, snapshot: msg.snapshot || { adId: msg.adId, status: 'active' } });
        },
      },
      storage: {
        local: { get: (k, cb) => localStore.area.get(k, cb), set: (v, cb) => localStore.area.set(v, () => cb?.()), remove: (k, cb) => localStore.area.remove(k, cb) },
        sync: { get: (k, cb) => syncStore.area.get(k, cb), set: (v, cb) => syncStore.area.set(v, () => cb?.()), remove: (k, cb) => syncStore.area.remove(k, cb) },
        onChanged: { addListener() {} },
      },
    },
    crypto: webcrypto,
    TextEncoder,
    document,
    location: { href: 'https://www.kufar.by/item/920001', origin: 'https://www.kufar.by', hostname: 'www.kufar.by', pathname: '/item/920001', search: '' },
    getComputedStyle: el => ({ display: el.style?.display || 'block' }),
    setTimeout,
    clearTimeout,
    console,
    URL,
    URLSearchParams,
    URLSearchParams,
    AbortController,
    fetch: async () => ({ ok: false }),
    CustomEvent: class CustomEvent { constructor(type, opts) { this.type = type; this.detail = opts?.detail; } },
    dispatchEvent() {},
    Map,
    Set,
    WeakSet,
    MutationObserver: class { observe() {} disconnect() {} },
    addEventListener() {},
    postMessage() {},
    globalThis: null,
  };
  cSandbox.window = cSandbox;
  cSandbox.globalThis = cSandbox;
  const cCtx = vm.createContext(cSandbox);
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'storage.js'), 'utf8'), cCtx, { filename: 'storage.js' });
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'shared.js'), 'utf8'), cCtx, { filename: 'shared.js' });
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'price_tracker.js'), 'utf8'), cCtx, { filename: 'price_tracker.js' });
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'content.js'), 'utf8'), cCtx, { filename: 'content.js' });
  const cApi = cSandbox.__KP_CONTENT_TEST_EXPORT__;
  await cSandbox.KufarPriceTracker?.load();

  const extracted = cApi.extractDetailSnapshotData();
  assert.equal(extracted.adId, '920001');
  assert.equal(extracted.title, 'Шкаф купе');
  assert.equal(extracted.description, 'Самовывоз Минск');
  assert.equal(extracted.imageUrl, 'https://rms.kufar.by/v1/gallery/920001.jpg');

  await cApi.saveAdSnapshot({ fromDetailPage: true });
  assert(sentBg.some(m => m.type === 'KP_SNAPSHOT_SAVE' && m.snapshot?.adId === '920001'), 'saveAdSnapshot sends KP_SNAPSHOT_SAVE');

  h1.textContent = 'Объявление не найдено';
  document.body.textContent = 'Объявление не найдено';
  const isRemoved = cApi.detectRemovedAdPage();
  assert.equal(isRemoved, true, 'detectRemovedAdPage recognizes removed ad');
  cApi.renderNow();
  assert(sentBg.some(m => m.type === 'KP_SNAPSHOT_MARK_REMOVED' && m.adId === '920001'), 'sends KP_SNAPSHOT_MARK_REMOVED');

  // 4. UI IDs in dist/{chrome,firefox}/popup/popup.html
  for (const dir of [distChrome, distFirefox]) {
    const html = fs.readFileSync(path.join(dir, 'popup', 'popup.html'), 'utf8');
    for (const idTok of [
      'id="snapshotsDetails"',
      'id="snapshotsCount"',
      'id="snapshotFolderFilter"',
      'id="snapshotTagFilter"',
      'id="snapshotSearch"',
      'id="snapshotsList"',
      'id="snapshotViewerDialog"',
      'id="currentPageSnapshotBtn"',
    ]) {
      assert(html.includes(idTok), `${path.basename(dir)} popup.html contains ${idTok}`);
    }
  }

  console.log('PASS: snapshot bookmarks (IndexedDB CRUD, soft-upsert, 404 removed preservation, capture, and UI IDs).');
}

async function verifyProfilesTrustedContextAndSafeCheck() {
  const K = makeTransferSandbox({ withCompression: true });

  // 1. Filter profiles: profileForHost, legacy migration, sync (< 8192 B), mergeBackup
  assert.equal(K.profileForHost('www.kufar.by'), 'general');
  assert.equal(K.profileForHost('auto.kufar.by'), 'auto');
  assert.equal(K.profileForHost('re.kufar.by'), 're');

  const legacySan = K.sanitize({
    enabled: true,
    filters: { minusWords: ['Срочно'], hideZeroOneByn: true, hideNegotiable: false, hideCompanies: false },
  });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(legacySan.filterProfiles.general.minusWords)), ['срочно']);
  assert.equal(legacySan.filterProfiles.general.hideZeroOneByn, true);
  assert.equal(legacySan.filters.hideZeroOneByn, true, 'mirrors general profile into filters');

  const envP1 = createBrowserEnv({ loadShared: true });
  const savedP = await envP1.storage.save({
    enabled: true,
    blockedSellers: [makeSeller(1, 'Заметка')],
    trustedSellers: [{ id: 'tr_1', name: 'Надёжный Иван', addedAt: 1700000000000 }],
    filterProfiles: {
      general: { minusWords: ['хлам'], hideZeroOneByn: true, hideNegotiable: false, hideCompanies: false },
      auto: { minusWords: ['битый', 'распил'], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: true },
      re: { minusWords: ['агентство'], hideZeroOneByn: false, hideNegotiable: true, hideCompanies: false },
    },
  });
  assert.equal(savedP.status.mode, 'sync');
  assertSyncQuotaValid(envP1.syncData);

  const envP2 = createBrowserEnv({ sync: envP1.syncData, loadShared: true });
  const loadedP2 = await envP2.storage.load();
  assert.deepStrictEqual(JSON.parse(JSON.stringify(loadedP2.filterProfiles.auto.minusWords)), ['битый', 'распил']);
  assert.equal(loadedP2.trustedSellers.length, 1);
  assert.equal(loadedP2.trustedSellers[0].id, 'tr_1');

  const mergedP = K.mergeBackup(
    { enabled: true, blockedSellers: [{ id: 'u1', name: 'Прод_1 🔥', note: 'Лок', nameSource: 'manual' }] },
    loadedP2
  );
  assert.equal(mergedP.stats.added + mergedP.stats.updated + mergedP.stats.kept, mergedP.stats.total);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(mergedP.settings.filterProfiles.re.minusWords)), ['агентство']);

  // 2. O(1) buildTrustedIndex
  const tIdx = K.buildTrustedIndex(loadedP2.trustedSellers);
  assert.equal(tIdx.size, 1);
  assert.equal(tIdx.has('tr_1'), true);
  assert.equal(tIdx.get('tr_1')?.name, 'Надёжный Иван');

  // 3. Share without personal notes (stripNotes: true)
  const withNotes = {
    enabled: true,
    blockedSellers: [{ id: 'b1', name: 'Плохой', note: 'Личная тайна', nameSource: 'manual' }],
    trustedSellers: [{ id: 'tr_1', name: 'Надёжный Иван', addedAt: 1700000000000 }],
    sellerNotes: [{ sellerId: 'b1', name: 'Плохой', note: 'Личная тайна', updatedAt: 100 }],
    adNotes: [{ adId: '555444', title: 'Лот', url: 'https://www.kufar.by/item/555444', note: 'Секрет', updatedAt: 100 }],
    filterProfiles: loadedP2.filterProfiles,
  };
  const strippedCode = await K.encodeTransferCode(withNotes, { stripNotes: true });
  const strippedDec = await K.decodeTransferCode(strippedCode);
  assert.equal(strippedDec.ok, true);
  assert.equal(strippedDec.settings.sellerNotes.length, 0, 'stripNotes clears sellerNotes');
  assert.equal(strippedDec.settings.adNotes.length, 0, 'stripNotes clears adNotes');
  assert.equal(strippedDec.settings.blockedSellers.length, 1, 'stripNotes keeps blockedSellers');
  assert.equal(strippedDec.settings.blockedSellers[0].note, '', 'stripNotes clears blockedSellers[].note');
  assert.equal(strippedDec.settings.trustedSellers.length, 1, 'stripNotes keeps trustedSellers');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(strippedDec.settings.filterProfiles.auto.minusWords)), ['битый', 'распил']);

  // 4. content.js on auto.kufar.by: auto profile isolation, trusted immunity + badge, 3-ad session offer, handleAddMinusWord
  const { MockElement, document } = createDomMock();
  const grid = new MockElement('DIV');
  grid.style.display = 'grid';
  document.body.appendChild(grid);

  function makeAutoCard(adId, titleTxt, priceTxt, sellerId) {
    const slot = new MockElement('DIV');
    const a = new MockElement('A');
    a.setAttribute('href', `https://auto.kufar.by/vi/${adId}`);
    const h3 = new MockElement('H3');
    h3.textContent = titleTxt;
    const price = new MockElement('SPAN');
    price.textContent = priceTxt;
    const u = new MockElement('A');
    u.setAttribute('href', `https://auto.kufar.by/user/${sellerId}`);
    slot.appendChild(a);
    slot.appendChild(h3);
    slot.appendChild(price);
    slot.appendChild(u);
    slot.textContent = `${titleTxt} ${priceTxt}`;
    grid.appendChild(slot);
    return slot;
  }

  const cGenWord = makeAutoCard('400001', 'Продам хлам', '500 р.', 's_gen');
  const cAutoWord = makeAutoCard('400002', 'Битый бампер', '500 р.', 's_auto');
  const cTrusted = makeAutoCard('400003', 'Битый мотор', '0 р.', 'tr_1');
  const cSess1 = makeAutoCard('400004', 'Лот 1', '100 р.', 's_repeat');
  const cSess2 = makeAutoCard('400005', 'Лот 2', '100 р.', 's_repeat');
  const cSess3 = makeAutoCard('400006', 'Лот 3', '100 р.', 's_repeat');

  const localStore = createStorageArea({
    settings: {
      enabled: true,
      showHiddenCards: true,
      showSellerSignal: true,
      blockedSellers: [{ id: 'num_999', name: 'Продавец', nameSource: 'manual' }],
      trustedSellers: [{ id: 'tr_ph', name: 'Павел', phone: '', addedAt: 1 }],
    },
  }, { enforceSyncQuota: false });
  const syncStore = createStorageArea({}, { enforceSyncQuota: true });
  const cSandbox = {
    __KP_CONTENT_NO_AUTOSTART__: false,
    __KP_CONTENT_TEST_EXPORT__: {},
    chrome: {
      runtime: { id: 'ext', lastError: null, onMessage: { addListener() {} }, sendMessage(_m, cb) { cb?.({ ok: true, results: {} }); } },
      storage: {
        local: { get: (k, cb) => localStore.area.get(k, cb), set: (v, cb) => localStore.area.set(v, () => cb?.()), remove: (k, cb) => localStore.area.remove(k, cb) },
        sync: { get: (k, cb) => syncStore.area.get(k, cb), set: (v, cb) => syncStore.area.set(v, () => cb?.()), remove: (k, cb) => syncStore.area.remove(k, cb) },
        onChanged: { addListener() {} },
      },
    },
    crypto: webcrypto,
    TextEncoder,
    document,
    location: { href: 'https://auto.kufar.by/l', origin: 'https://auto.kufar.by', hostname: 'auto.kufar.by' },
    getComputedStyle: el => ({ display: el.style?.display || 'block' }),
    setTimeout,
    clearTimeout,
    console,
    URL,
    URLSearchParams,
    URLSearchParams,
    AbortController,
    fetch: async () => ({ ok: false }),
    CustomEvent: class CustomEvent { constructor(type, opts) { this.type = type; this.detail = opts?.detail; } },
    dispatchEvent() {},
    Map,
    Set,
    WeakSet,
    MutationObserver: class { observe() {} disconnect() {} },
    addEventListener() {},
    postMessage() {},
    globalThis: null,
  };
  cSandbox.window = cSandbox;
  cSandbox.globalThis = cSandbox;
  const cCtx = vm.createContext(cSandbox);
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'storage.js'), 'utf8'), cCtx, { filename: 'storage.js' });
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'shared.js'), 'utf8'), cCtx, { filename: 'shared.js' });
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'price_tracker.js'), 'utf8'), cCtx, { filename: 'price_tracker.js' });
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'content.js'), 'utf8'), cCtx, { filename: 'content.js' });
  const cApi = cSandbox.__KP_CONTENT_TEST_EXPORT__;
  await cSandbox.KufarPriceTracker?.load();

  cApi.applySettings({
    enabled: true,
    blockedSellers: [],
    trustedSellers: [{ id: 'tr_1', name: 'Надёжный Иван', addedAt: 1 }],
    sellerNotes: [{ sellerId: 'tr_1', name: 'Надёжный Иван', note: 'Проверен лично', updatedAt: 1 }],
    filterProfiles: {
      general: { minusWords: ['хлам'], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false },
      auto: { minusWords: ['битый'], hideZeroOneByn: true, hideNegotiable: false, hideCompanies: true },
      re: { minusWords: [], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false },
    },
  });
  cApi.renderNow();

  assert.equal(cApi.evaluateCardFilters('400001', cGenWord).matched, false, 'general minus-word does NOT trigger on auto.kufar.by');
  assert.equal(cApi.evaluateCardFilters('400002', cAutoWord).matched, true, 'auto minus-word triggers on auto.kufar.by');
  assert.equal(cApi.evaluateCardFilters('400003', cTrusted).matched, false, 'trusted seller has full filter immunity');
  const trustedBadge = cTrusted.querySelector('.kp-trusted-badge');
  assert(trustedBadge && trustedBadge.textContent.includes('Надёжный'), 'renders .kp-trusted-badge');

  // Mutual exclusion trustedSellers <-> blockedSellers preserving sellerNotes
  cApi.blockSeller({ id: 'tr_1', name: 'Надёжный Иван' });
  assert.equal(cApi.isBlocked('tr_1'), true);
  assert.equal(cApi.getState().settings.trustedSellers.some(x => x.id === 'tr_1'), false, 'blockSeller removes from trustedSellers');
  assert.equal(cApi.getState().settings.sellerNotes.some(n => n.sellerId === 'tr_1' && n.note === 'Проверен лично'), true, 'sellerNotes preserved');

  cApi.toggleTrustedSeller({ id: 'tr_1', name: 'Надёжный Иван' });
  assert.equal(cApi.isBlocked('tr_1'), false, 'toggleTrustedSeller removes from blockedSellers');
  assert.equal(cApi.getState().settings.trustedSellers.some(x => x.id === 'tr_1'), true, 'added back to trustedSellers');
  assert.equal(cApi.getState().settings.sellerNotes.some(n => n.sellerId === 'tr_1' && n.note === 'Проверен лично'), true, 'sellerNotes still preserved');

  // 3-ad session offer in toast
  cApi.hideAd('400004', 'Лот 1', 's_repeat');
  assert.equal(cApi.getSessionHiddenCountForSeller('s_repeat'), 1);
  assert.equal(document.getElementById('kp-undo-toast')?.querySelector('.kp-toast-action'), null, '1st hidden ad has no block-seller toast action');
  cApi.hideAd('400005', 'Лот 2', 's_repeat');
  assert.equal(cApi.getSessionHiddenCountForSeller('s_repeat'), 2);
  assert.equal(document.getElementById('kp-undo-toast')?.querySelector('.kp-toast-action'), null, '2nd hidden ad has no block-seller toast action');
  cApi.hideAd('400006', 'Лот 3', 's_repeat');
  assert.equal(cApi.getSessionHiddenCountForSeller('s_repeat'), 3);
  const toastAction = document.getElementById('kp-undo-toast')?.querySelector('.kp-toast-action');
  assert(toastAction && toastAction.textContent.includes('Скрыть все объявления продавца'), '3rd hidden ad shows block-seller toast action');

  // handleAddMinusWord
  const addRes = cApi.handleAddMinusWord('  Перекуп  ', 'auto');
  assert.equal(addRes.ok, true);
  assert(cApi.getState().settings.filterProfiles.auto.minusWords.includes('перекуп'), 'handleAddMinusWord adds word to target profile');

  // 5. background.js contextMenus: onInstalled + click on auto.kufar.by + storage.local fallback
  const createdMenus = [];
  const menuClickListeners = [];
  const installedListeners = [];
  const sentToTab = [];
  let failTabSend = false;
  const bgLocal = createStorageArea({
    settings: {
      enabled: true,
      filterProfiles: {
        general: { minusWords: [], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false },
        auto: { minusWords: [], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false },
        re: { minusWords: [], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false },
      },
    },
  });
  const bgSandbox = {
    importScripts() {},
    chrome: {
      runtime: {
        id: 'ext',
        lastError: null,
        getURL: p => 'chrome-extension://ext/' + p,
        onMessage: { addListener() {} },
        onInstalled: { addListener: fn => installedListeners.push(fn) },
      },
      storage: {
        local: {
          get: (k, cb) => bgLocal.area.get(k, cb),
          set: (v, cb) => bgLocal.area.set(v, () => cb?.()),
          remove: (k, cb) => bgLocal.area.remove(k, cb),
        },
      },
      action: { onClicked: { addListener() {} } },
      contextMenus: {
        removeAll(cb) { cb?.(); },
        create(opts) { createdMenus.push(opts); },
        onClicked: { addListener: fn => menuClickListeners.push(fn) },
      },
      tabs: {
        async sendMessage(tabId, msg) {
          if (failTabSend) throw new Error('Receiving end does not exist');
          sentToTab.push({ tabId, msg });
          return { ok: true };
        },
        create() {},
      },
      scripting: { executeScript: async () => {} },
    },
    URL,
    URLSearchParams,
    AbortController,
    fetch: async () => ({ ok: false }),
    setTimeout,
    clearTimeout,
    console,
    Map,
    Set,
    globalThis: null,
  };
  bgSandbox.globalThis = bgSandbox;
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'background.js'), 'utf8'), vm.createContext(bgSandbox), { filename: 'background.js' });

  installedListeners[0]({ reason: 'install' });
  const menuItem = createdMenus.find(m => m.id === 'kp-add-minus-word');
  assert(menuItem, 'onInstalled creates kp-add-minus-word context menu');
  assert(menuItem.contexts.includes('selection'), 'menu uses selection context');
  assert(menuItem.documentUrlPatterns.includes('https://*.kufar.by/*'), 'menu restricted to kufar.by subdomains');

  await menuClickListeners[0]({ menuItemId: 'kp-add-minus-word', selectionText: '  СРОЧНО!  ' }, { id: 77, url: 'https://auto.kufar.by/l' });
  assert.equal(sentToTab.length, 1);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(sentToTab[0].msg)), { type: 'KP_ADD_MINUS_WORD', word: 'срочно!', profile: 'auto' });

  failTabSend = true;
  await menuClickListeners[0]({ menuItemId: 'kp-add-minus-word', selectionText: '  БИТЫЙ  ' }, { id: 78, url: 'https://auto.kufar.by/l' });
  assert(bgLocal.data.settings.filterProfiles.auto.minusWords.includes('битый'), 'falls back to storage.local when tab send fails');

  // 6. UI IDs in dist/{chrome,firefox}/popup/popup.html
  for (const dir of [distChrome, distFirefox]) {
    const html = fs.readFileSync(path.join(dir, 'popup', 'popup.html'), 'utf8');
    for (const idTok of [
      'id="filterProfileTabs"',
      'id="trustedDetails"',
      'id="trustedCount"',
      'id="trustedList"',
      'id="currentPageTrustBtn"',
      'id="transferCopyNoNotesBtn"',
      'id="safeCheckBanner"',
      'id="safeCheckCopyBtn"',
      'id="safeCheckFileBtn"',
      'id="safeCheckSnoozeBtn"',
    ]) {
      assert(html.includes(idTok), `${path.basename(dir)} popup.html contains ${idTok}`);
    }
  }

  console.log('PASS: filter profiles, trusted sellers, 3-ad offer, stripNotes transfer, contextMenus, and Safe-check UI.');
}

async function verifyDealBadgeAndSellerSignal() {
  // Helper to instantiate price_tracker.js in vm
  function makeTracker(localStore) {
    const sb = {
      chrome: {
        runtime: { id: 'ext', lastError: null },
        storage: {
          local: {
            get(k, cb) { localStore.area.get(k, cb); },
            set(v, cb) { localStore.area.set(v, () => cb?.()); },
          },
        },
      },
      document: { visibilityState: 'visible', addEventListener() {} },
      addEventListener() {},
      Map,
      Set,
      Math,
      Date,
      setTimeout,
      clearTimeout,
      console,
      globalThis: null,
    };
    sb.window = sb;
    sb.globalThis = sb;
    vm.runInContext(
      fs.readFileSync(path.join(distChrome, 'price_tracker.js'), 'utf8'),
      vm.createContext(sb),
      { filename: 'price_tracker.js' }
    );
    return sb.KufarPriceTracker;
  }

  // a) computeDealDiscount
  const ptStore = createStorageArea({}, { enforceSyncQuota: false });
  const pt = makeTracker(ptStore);
  await pt.load();

  assert.equal(pt.DEAL_MAX_SPREAD_RATIO, 4);
  assert.equal(pt.DEAL_MAX_DISCOUNT_PCT, 75);
  assert.equal(pt.computeDealDiscount(700, { count: 9, median: 1000 }), null, 'null when count === 9 (< 10)');
  assert.equal(pt.computeDealDiscount(0, { count: 10, median: 1000 }), null, 'null for 0 BYN');
  assert.equal(pt.computeDealDiscount(1, { count: 10, median: 1000 }), null, 'null for 1 BYN');
  assert.equal(pt.computeDealDiscount(760, { count: 10, median: 1000 }), null, 'null for 24% discount (< 25%)');
  assert.equal(pt.computeDealDiscount(240, { count: 10, median: 1000, p25: 700, p75: 1400 }), null, 'null for 76% discount (> 75%)');
  assert.equal(pt.computeDealDiscount(110, { count: 10, median: 1000, p25: 700, p75: 1400 }), null, 'null for 89% discount (> 75%)');
  assert.equal(pt.computeDealDiscount(10, { count: 10, median: 1000 }), null, 'null for 99% discount (> 75%)');
  assert.equal(pt.computeDealDiscount(700, { count: 10, median: 1000, p25: 200, p75: 900 }), null, 'null when p75/p25 > 4 (heterogeneous spread)');
  const edge75Deal = pt.computeDealDiscount(250, { count: 10, median: 1000, p25: 700, p75: 1400 });
  assert.equal(edge75Deal?.pct, 75, '75% discount allowed on homogeneous sample (p75/p25 <= 4)');
  const validDeal = pt.computeDealDiscount(700, { count: 10, median: 1000, p25: 700, p75: 1400 });
  assert(validDeal, 'valid deal for 700 vs median 1000 (count 10, p75/p25 <= 4)');
  assert.equal(validDeal.pct, 30);
  assert.equal(validDeal.label, 'Выгодно: -30% от медианы');

  // c) Seller signals: LRU 10 000 + flush/load + classifySellerSignal
  const now = 1750000000000;
  const DAY = 86400000;
  for (let i = 0; i < 10050; i++) {
    pt.observeSellerSignal(`sig_${i}`, { companyAd: false, activeAdsCount: 2 }, now + i);
    if (i === 10049) pt.observeSellerSignal('sig_0', { activeAdsCount: 3 }, now + 20000);
  }
  assert.equal(pt.getCounts().sellerSignalCount, 10000, 'sellerSignalMap capped at 10000 LRU');
  assert(pt.getSellerSignal('sig_0'), 'MRU seller signal kept');
  assert.equal(pt.getSellerSignal('sig_1'), null, 'oldest untouched seller signal evicted');

  await pt.flush();
  const pt2 = makeTracker(ptStore);
  await pt2.load();
  assert.equal(pt2.getCounts().sellerSignalCount, 10000, 'load() restores 10000 seller signals');
  assert.equal(pt2.getSellerSignal('sig_0')?.activeAdsCount, 3);

  assert.equal(pt2.classifySellerSignal({}, now), null, 'empty signal -> null');
  const sigRedFresh = pt2.classifySellerSignal({ registeredAt: now - 10 * DAY, companyAd: false }, now);
  assert.equal(sigRedFresh?.level, 'red', 'new < 14d -> red');
  assert(Array.isArray(sigRedFresh?.reasons) && sigRedFresh.reasons.length > 0, 'red has non-empty reasons');

  const sigRedRating = pt2.classifySellerSignal({ rating: 3.1, reviewsCount: 4, companyAd: false }, now);
  assert.equal(sigRedRating?.level, 'red', 'rating < 3.5 -> red');

  const sigAmberYoung = pt2.classifySellerSignal({ registeredAt: now - 180 * DAY, companyAd: false }, now);
  assert.equal(sigAmberYoung?.level, 'amber', '3-12 months -> amber');
  assert(Array.isArray(sigAmberYoung?.reasons) && sigAmberYoung.reasons.length > 0, 'amber has non-empty reasons');

  const sigGreen = pt2.classifySellerSignal({ registeredAt: now - 400 * DAY, activeAdsCount: 3, rating: 4.9, reviewsCount: 15, companyAd: false }, now);
  assert.equal(sigGreen?.level, 'green', '>= 365d & high rating -> green');
  assert(Array.isArray(sigGreen?.reasons) && sigGreen.reasons.length > 0, 'green has non-empty reasons');

  const sigTrusted = pt2.classifySellerSignal({}, now, { isTrusted: true });
  assert.equal(sigTrusted?.level, 'green', 'trusted seller -> green');

  const sigShopOnly = pt2.classifySellerSignal({ companyAd: true }, now);
  assert.equal(sigShopOnly?.level, 'shop', 'companyAd without trust data -> shop');
  assert.equal(sigShopOnly?.label, 'Магазин');

  const sigShopGreen = pt2.classifySellerSignal({ companyAd: true, registeredAt: now - 400 * DAY, rating: 4.9, reviewsCount: 15 }, now);
  assert.equal(sigShopGreen?.level, 'green', 'companyAd with high rating/age -> green');

  const sigShopRed = pt2.classifySellerSignal({ companyAd: true, rating: 3.1, reviewsCount: 4 }, now);
  assert.equal(sigShopRed?.level, 'red', 'companyAd with low rating -> red');

  const sigShopTrusted = pt2.classifySellerSignal({ companyAd: true }, now, { isTrusted: true });
  assert.equal(sigShopTrusted?.level, 'green', 'trusted companyAd -> green');

  // Passive rating/reviewsCount extraction in page_interceptor.js + storage in kpSellerSignalsV1
  const piSb = {
    __KP_TEST_EXPORT__: {},
    URL,
    URLSearchParams,
    Response,
    WeakMap,
    WeakSet,
    Map,
    Set,
    Array,
    Object,
    JSON,
    Math,
    Date,
    setTimeout,
    clearTimeout,
    console,
    XMLHttpRequest: function() {},
    fetch: async () => {},
    history: { pushState() {}, replaceState() {} },
    document: { readyState: 'loading', getElementById: () => null, addEventListener() {} },
    location: { href: 'https://www.kufar.by/l?query=shorty', origin: 'https://www.kufar.by', hostname: 'www.kufar.by' },
    addEventListener() {},
    postMessage() {},
    globalThis: null,
  };
  piSb.window = piSb;
  piSb.globalThis = piSb;
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'page_interceptor.js'), 'utf8'), vm.createContext(piSb), { filename: 'page_interceptor.js' });
  const ratingRecs = piSb.__KP_TEST_EXPORT__.extractRecordsFromPayload({
    ads: [{ ad_id: '555001', account_id: 's_rate', subject: 'Куртка', rating: 4.9, reviews_count: 18 }]
  });
  assert.equal(ratingRecs[0].rating, 4.9);
  assert.equal(ratingRecs[0].reviewsCount, 18);
  pt2.observeSellerSignal('s_rate', ratingRecs[0], now + 30000);
  await pt2.flush();
  const pt3 = makeTracker(ptStore);
  await pt3.load();
  assert.equal(pt3.getSellerSignal('s_rate')?.rating, 4.9, 'rating persisted in kpSellerSignalsV1');
  assert.equal(pt3.getSellerSignal('s_rate')?.reviewsCount, 18, 'reviewsCount persisted in kpSellerSignalsV1');

  // b) & c) Integration in content.js with 0 background fetch() calls
  const { MockElement, document } = createDomMock();
  const grid = new MockElement('DIV');
  grid.style.display = 'grid';
  document.body.appendChild(grid);

  function makeCard(adId, titleTxt, priceTxt, sellerId) {
    const slot = new MockElement('DIV');
    const a = new MockElement('A');
    a.setAttribute('href', `https://www.kufar.by/item/${adId}`);
    const h3 = new MockElement('H3');
    h3.textContent = titleTxt;
    const price = new MockElement('SPAN');
    price.textContent = priceTxt;
    const u = new MockElement('A');
    u.setAttribute('href', `https://www.kufar.by/user/${sellerId}`);
    slot.appendChild(a);
    slot.appendChild(h3);
    slot.appendChild(price);
    slot.appendChild(u);
    slot.textContent = `${titleTxt} ${priceTxt}`;
    grid.appendChild(slot);
    return slot;
  }

  // 9 cards initially (prices around 1000, one cheap 600)
  const cards = [];
  const prices = [600, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000];
  for (let i = 0; i < prices.length; i++) {
    cards.push(makeCard(String(500001 + i), `Лот ${i}`, `${prices[i]} р.`, `s_${i}`));
  }

  const localStore = createStorageArea({
    settings: {
      enabled: true,
      showHiddenCards: true,
      showSellerSignal: true,
      blockedSellers: [{ id: 'num_999', name: 'Продавец', nameSource: 'manual' }],
      trustedSellers: [{ id: 'tr_ph', name: 'Павел', phone: '', addedAt: 1 }],
    },
  }, { enforceSyncQuota: false });
  const syncStore = createStorageArea({}, { enforceSyncQuota: true });
  let fetchCalls = 0;
  let currentHref = 'https://www.kufar.by/l?query=shorty';
  const cSandbox = {
    __KP_CONTENT_NO_AUTOSTART__: false,
    __KP_CONTENT_TEST_EXPORT__: {},
    chrome: {
      runtime: { id: 'ext', lastError: null, onMessage: { addListener() {} }, sendMessage(_m, cb) { cb?.({ ok: true, results: {} }); } },
      storage: {
        local: { get: (k, cb) => localStore.area.get(k, cb), set: (v, cb) => localStore.area.set(v, () => cb?.()), remove: (k, cb) => localStore.area.remove(k, cb) },
        sync: { get: (k, cb) => syncStore.area.get(k, cb), set: (v, cb) => syncStore.area.set(v, () => cb?.()), remove: (k, cb) => syncStore.area.remove(k, cb) },
        onChanged: { addListener() {} },
      },
    },
    crypto: webcrypto,
    TextEncoder,
    document,
    location: {
      get href() { return currentHref; },
      origin: 'https://www.kufar.by',
      hostname: 'www.kufar.by',
      get pathname() { return new URL(currentHref).pathname; },
      get search() { return new URL(currentHref).search; },
    },
    getComputedStyle: el => ({ display: el.style?.display || 'block' }),
    setTimeout,
    clearTimeout,
    console,
    URL,
    URLSearchParams,
    URLSearchParams,
    AbortController,
    fetch: async () => { fetchCalls++; throw new Error('Passive mode forbids background fetch()'); },
    CustomEvent: class CustomEvent { constructor(type, opts) { this.type = type; this.detail = opts?.detail; } },
    dispatchEvent() {},
    Map,
    Set,
    WeakSet,
    MutationObserver: class { observe() {} disconnect() {} },
    addEventListener() {},
    postMessage() {},
    globalThis: null,
  };
  cSandbox.window = cSandbox;
  cSandbox.globalThis = cSandbox;
  const cCtx = vm.createContext(cSandbox);
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'storage.js'), 'utf8'), cCtx, { filename: 'storage.js' });
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'shared.js'), 'utf8'), cCtx, { filename: 'shared.js' });
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'price_tracker.js'), 'utf8'), cCtx, { filename: 'price_tracker.js' });
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'content.js'), 'utf8'), cCtx, { filename: 'content.js' });
  const cApi = cSandbox.__KP_CONTENT_TEST_EXPORT__;
  await cSandbox.KufarPriceTracker?.load();
  await cSandbox.KufarPriceTracker?.load();

  cApi.applySettings({
    enabled: true,
    showDealBadge: true,
    showSellerSignal: true,
    showPriceStatsBar: true,
    blockedSellers: [],
    filters: { minusWords: [], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false },
  });
  cApi.ingestSellerSignals([
    { sellerId: 's_0', companyAd: false, registeredAt: Date.now() - 400 * DAY, activeAdsCount: 2, rating: 4.9, reviewsCount: 15 },
    { sellerId: 's_1', companyAd: false, registeredAt: Date.now() - 180 * DAY, activeAdsCount: 1 },
    { sellerId: 's_2', companyAd: false, registeredAt: Date.now() - 5 * DAY, activeAdsCount: 30, rating: 3.0, reviewsCount: 2 },
    { sellerId: 's_3', companyAd: true },
  ]);
  cApi.renderNow();

  // With 9 cards, NO .kp-deal-badge should appear
  assert.equal(cards[0].querySelector('.kp-deal-badge'), null, 'no .kp-deal-badge when only 9 priced cards');
  // 3-level trust borders + signals + tooltips appear passively on cards
  assert.equal(cards[0].classList.contains('kp-trust-card-green'), true, 'green trust border');
  assert(cards[0].querySelector('.kp-seller-signal.kp-signal-green'), 'renders .kp-signal-green');
  assert(cards[0].querySelector('.kp-trust-tooltip')?.querySelector('.kp-trust-tooltip-head'), 'renders .kp-trust-tooltip-head');
  assert(cards[0].querySelector('.kp-trust-tooltip')?.querySelector('.kp-trust-tooltip-list'), 'renders .kp-trust-tooltip-list');
  assert.equal(cards[1].classList.contains('kp-trust-card-amber'), true, 'amber trust border');
  assert(cards[1].querySelector('.kp-seller-signal.kp-signal-amber'), 'renders .kp-signal-amber');
  assert.equal(cards[2].classList.contains('kp-trust-card-red'), true, 'red trust border');
  assert(cards[2].querySelector('.kp-seller-signal.kp-signal-red'), 'renders .kp-signal-red');
  assert.equal(cards[3].classList.contains('kp-shop-card'), false, 'no duplicate shop card border in feed');
  assert.equal(cards[3].querySelector('.kp-seller-signal.kp-signal-shop'), null, 'no duplicate .kp-signal-shop in feed');

  // isComparableListingPage checks
  assert.equal(cApi.isComparableListingPage('https://www.kufar.by/'), false);
  assert.equal(cApi.isComparableListingPage('https://www.kufar.by/l'), false);
  assert.equal(cApi.isComparableListingPage('https://www.kufar.by/l/r~belarus'), false);
  assert.equal(cApi.isComparableListingPage('https://www.kufar.by/user/1'), false);
  assert.equal(cApi.isComparableListingPage('https://www.kufar.by/item/1'), false);
  assert.equal(cApi.isComparableListingPage('https://www.kufar.by/l?query=шорты'), true);
  assert.equal(cApi.isComparableListingPage('https://www.kufar.by/l/r~minsk/odezhda'), true);
  const allAdsH1 = new MockElement('H1');
  allAdsH1.textContent = 'Все объявления в Беларуси';
  assert.equal(cApi.isComparableListingPage('https://www.kufar.by/l/r~minsk/odezhda', { querySelector: () => allAdsH1 }), false);

  // Add 10th card -> #kp-price-stats-bar appears in search (/l?query=shorty); legacy .kp-deal-badge is not rendered
  const card10 = makeCard('500010', 'Лот 9 удалить', '1000 р.', 's_9');
  cApi.renderNow();
  assert.equal(cards[0].querySelector('.kp-deal-badge'), null, 'legacy .kp-deal-badge is not rendered');
  assert(document.getElementById('kp-price-stats-bar'), 'renders #kp-price-stats-bar in search');

  // On main page (/l), neither #kp-price-stats-bar nor .kp-deal-badge renders even with 10 cards
  currentHref = 'https://www.kufar.by/l';
  cApi.renderNow();
  assert.equal(document.getElementById('kp-price-stats-bar'), null, 'no #kp-price-stats-bar on main /l');
  assert.equal(cards[0].querySelector('.kp-deal-badge'), null, 'no .kp-deal-badge on main /l');
  currentHref = 'https://www.kufar.by/l?query=shorty';
  cApi.renderNow();

  // Filter drops sample back to 9 -> .kp-deal-badge disappears immediately
  cApi.applySettings({
    enabled: true,
    showDealBadge: true,
    showSellerSignal: true,
    showPriceStatsBar: true,
    blockedSellers: [],
    filters: { minusWords: ['удалить'], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false },
  });
  cApi.renderNow();
  assert.equal(cards[0].querySelector('.kp-deal-badge'), null, '.kp-deal-badge removed when filter drops sample < 10');

  // Disable showDealBadge & showSellerSignal -> badges, borders & tooltips removed
  cApi.applySettings({
    enabled: true,
    showDealBadge: false,
    showSellerSignal: false,
    showPriceStatsBar: true,
    blockedSellers: [],
    filters: { minusWords: [], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false },
  });
  cApi.renderNow();
  assert.equal(cards[0].querySelector('.kp-deal-badge'), null, 'showDealBadge=false removes .kp-deal-badge');
  assert.equal(cards[0].querySelector('.kp-seller-signal'), null, 'showSellerSignal=false removes .kp-seller-signal');
  assert.equal(cards[0].classList.contains('kp-trust-card-green'), false, 'showSellerSignal=false removes trust border');
  assert.equal(cards[0].querySelector('.kp-trust-tooltip'), null, 'showSellerSignal=false removes .kp-trust-tooltip');

  // Detail page /item/500001 -> #kp-detail-seller-signal + .kp-detail-trust-tooltip via extractDetailSellerSignal + 0 fetch calls
  currentHref = 'https://www.kufar.by/item/500001';
  const userAnchor = new MockElement('A');
  userAnchor.setAttribute('href', 'https://www.kufar.by/user/s_0');
  const h1 = new MockElement('H1');
  h1.textContent = 'Лот 0';
  document.body.appendChild(h1);
  document.body.appendChild(userAnchor);
  const detailSig = cApi.extractDetailSellerSignal();
  assert(detailSig && detailSig.sellerId === 's_0' && detailSig.level === 'green', 'extractDetailSellerSignal returns green signal for s_0');
  cApi.applySettings({
    enabled: true,
    showDealBadge: true,
    showSellerSignal: true,
    blockedSellers: [],
    filters: { minusWords: [], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false },
  });
  cApi.renderNow();
  const detailSigEl = document.getElementById('kp-detail-seller-signal');
  assert(detailSigEl, 'renders #kp-detail-seller-signal on /item/ page');
  assert(detailSigEl.querySelector('.kp-detail-trust-tooltip'), 'renders .kp-detail-trust-tooltip on /item/ page');
  assert.equal(fetchCalls, 0, 'passive seller signal makes 0 background fetch() calls');

  // d) Settings sync (ss: 0 only when false) + transfer + UI IDs + stripNotes Safe-check
  const envT = createBrowserEnv({ loadShared: true });
  await envT.storage.save({ enabled: true, showSellerSignal: true, blockedSellers: [{ id: 'u1', name: 'A', nameSource: 'manual' }] });
  const syncTStr = Object.entries(envT.syncData).filter(([k]) => k.startsWith('kpSync_')).map(([, v]) => v).join('');
  assert(!syncTStr.includes("'db'") && !syncTStr.includes("'ss'"), 'legacy db and default true showSellerSignal omitted from sync');

  const envF = createBrowserEnv({ loadShared: true });
  await envF.storage.save({ enabled: true, showSellerSignal: false, blockedSellers: [{ id: 'u1', name: 'A', nameSource: 'manual' }] });
  assertSyncQuotaValid(envF.syncData);
  const envF2 = createBrowserEnv({ sync: envF.syncData, loadShared: true });
  const loadedF = await envF2.storage.load();
  assert.equal(loadedF.showDealBadge, undefined, 'legacy showDealBadge removed from settings');
  assert.equal(loadedF.showSellerSignal, false);

  const K = makeTransferSandbox({ withCompression: true });
  const decDS = await K.decodeTransferCode(await K.encodeTransferCode(loadedF));
  assert.equal(decDS.ok, true);
  assert.equal(decDS.settings.showSellerSignal, false);

  for (const dir of [distChrome, distFirefox]) {
    const html = fs.readFileSync(path.join(dir, 'popup', 'popup.html'), 'utf8');
    assert(!html.includes('id="showDealBadge"'), `${path.basename(dir)} popup.html removed legacy #showDealBadge`);
    assert(html.includes('id="showMarketAnalytics"'), `${path.basename(dir)} popup.html contains #showMarketAnalytics`);
    assert(html.includes('id="showHistoryAndSeller"'), `${path.basename(dir)} popup.html contains #showHistoryAndSeller`);
  }
  const popupJs = fs.readFileSync(path.join(root, 'src', 'popup', 'popup.js'), 'utf8');
  assert(popupJs.includes('if (!stripNotes) await markSafeCheckBackedUp()'), 'stripNotes export does not reset Safe-check timer');

  console.log('PASS: deal badge (>=10 sample guard), passive seller signal (0 fetch, LRU 10k), and v2.5.0 settings.');
}

async function verifyScreenshotBugfixes() {
  const K = makeTransferSandbox({ withCompression: true });

  // 1. /vi/<slug>/<id> & Б / Br currency
  assert.equal(K.adIdFromUrl('https://auto.kufar.by/vi/cars/dodge/1090715892'), '1090715892');
  assert.equal(K.adIdFromUrl('https://re.kufar.by/vi/minsk/kupit/kvartiru/1090715892'), '1090715892');

  const { MockElement, document } = createDomMock();
  const grid = new MockElement('DIV');
  grid.style.display = 'grid';
  document.body.appendChild(grid);

  function makeAutoCard(adId, h3Txt, fullTxt, sellerId = 's_auto') {
    const slot = new MockElement('DIV');
    const a = new MockElement('A');
    a.setAttribute('href', `https://auto.kufar.by/vi/cars/dodge/${adId}`);
    const h3 = new MockElement('H3');
    h3.textContent = h3Txt;
    const p = new MockElement('SPAN');
    p.textContent = fullTxt;
    const u = new MockElement('A');
    u.setAttribute('href', `https://auto.kufar.by/user/${sellerId}`);
    slot.appendChild(a);
    slot.appendChild(h3);
    slot.appendChild(p);
    slot.appendChild(u);
    slot.textContent = `${h3Txt} ${fullTxt}`;
    grid.appendChild(slot);
    return slot;
  }

  const cB1 = makeAutoCard('1090715891', '350 Б', 'Шины Б/у', 's_1');
  const cB2 = makeAutoCard('1090715892', '2 500 Б', 'Диски литые', 's_2');
  const cBr = makeAutoCard('1090715893', '150 Br', 'Колпаки Б/у', 's_3');
  const cDodge = makeAutoCard('1090715894', '18 500 Б', 'Dodge Caravan 2016', 's_4');
  const cWheels = makeAutoCard('1090715895', '400 Б', 'Колёса зимние', 's_5');

  const localStore = createStorageArea({
    settings: {
      enabled: true,
      showHiddenCards: true,
      showSellerSignal: true,
      blockedSellers: [{ id: 'num_999', name: 'Продавец', nameSource: 'manual' }],
      trustedSellers: [{ id: 'tr_ph', name: 'Павел', phone: '', addedAt: 1 }],
    },
  }, { enforceSyncQuota: false });
  const syncStore = createStorageArea({}, { enforceSyncQuota: true });
  const msgListeners = [];
  let currentHref = 'https://auto.kufar.by/shiny-diski?query=шины';
  const cSandbox = {
    __KP_CONTENT_NO_AUTOSTART__: false,
    __KP_CONTENT_TEST_EXPORT__: {},
    chrome: {
      runtime: {
        id: 'ext',
        lastError: null,
        onMessage: { addListener: fn => msgListeners.push(fn) },
        sendMessage(_m, cb) { cb?.({ ok: true, results: {} }); },
      },
      storage: {
        local: { get: (k, cb) => localStore.area.get(k, cb), set: (v, cb) => localStore.area.set(v, () => cb?.()), remove: (k, cb) => localStore.area.remove(k, cb) },
        sync: { get: (k, cb) => syncStore.area.get(k, cb), set: (v, cb) => syncStore.area.set(v, () => cb?.()), remove: (k, cb) => syncStore.area.remove(k, cb) },
        onChanged: { addListener() {} },
      },
    },
    crypto: webcrypto,
    TextEncoder,
    document,
    location: {
      get href() { return currentHref; },
      origin: 'https://auto.kufar.by',
      hostname: 'auto.kufar.by',
      get pathname() { return new URL(currentHref).pathname; },
      get search() { return new URL(currentHref).search; },
    },
    getComputedStyle: el => ({ display: el.style?.display || 'block' }),
    setTimeout,
    clearTimeout,
    console,
    URL,
    URLSearchParams,
    URLSearchParams,
    AbortController,
    fetch: async () => ({ ok: false }),
    CustomEvent: class CustomEvent { constructor(type, opts) { this.type = type; this.detail = opts?.detail; } },
    dispatchEvent() {},
    Map,
    Set,
    WeakSet,
    MutationObserver: class { observe() {} disconnect() {} },
    addEventListener() {},
    postMessage() {},
    globalThis: null,
  };
  cSandbox.window = cSandbox;
  cSandbox.globalThis = cSandbox;
  const cCtx = vm.createContext(cSandbox);
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'storage.js'), 'utf8'), cCtx, { filename: 'storage.js' });
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'shared.js'), 'utf8'), cCtx, { filename: 'shared.js' });
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'price_tracker.js'), 'utf8'), cCtx, { filename: 'price_tracker.js' });
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'content.js'), 'utf8'), cCtx, { filename: 'content.js' });
  const cApi = cSandbox.__KP_CONTENT_TEST_EXPORT__;
  await cSandbox.KufarPriceTracker?.load();

  assert.equal(cApi.idFromLink('https://auto.kufar.by/vi/cars/dodge/1090715892'), '1090715892');
  assert.equal(cApi.idFromLink('https://re.kufar.by/vi/minsk/kupit/kvartiru/1090715892'), '1090715892');

  cApi.applySettings({
    enabled: true,
    showPriceStatsBar: true,
    blockedSellers: [],
    filterProfiles: {
      general: { minusWords: [], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false },
      auto: { minusWords: [], hideZeroOneByn: true, hideNegotiable: false, hideCompanies: false },
      re: { minusWords: [], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false },
    },
  });
  cApi.renderNow();

  // Б / Br parsed, Б/у not false-triggered, median built on shiny-diski?query=шины & cars?bra=dodge
  assert.equal(cB1.classList.contains('kp-hidden-card'), false, 'Б/у does not false-trigger hideZeroOneByn');
  const readText = el => (el ? [el.textContent, ...el.children.map(readText)].filter(Boolean).join(' ') : '');
  const bar1 = document.getElementById('kp-price-stats-bar');
  assert(bar1 && readText(bar1.querySelector('.kp-stats-min')).includes('150'), 'parses 150 Br as min');
  assert(readText(bar1.querySelector('.kp-stats-median')).includes('400'), 'median of [150, 350, 400, 2500, 18500] === 400');

  currentHref = 'https://auto.kufar.by/cars?bra=dodge';
  cApi.renderNow();
  assert(document.getElementById('kp-price-stats-bar'), 'renders median on auto.kufar.by/cars?bra=dodge');

  // 2. Minus-words on full card text + ё -> е
  cApi.applySettings({
    enabled: true,
    blockedSellers: [],
    filterProfiles: {
      general: { minusWords: [], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false },
      auto: { minusWords: ['dodge', 'колеса'], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false },
      re: { minusWords: [], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false },
    },
  });
  cApi.renderNow();
  assert.equal(cDodge.classList.contains('kp-hidden-card'), true, 'minus-word dodge matches card body when h3 is price');
  assert.equal(cWheels.classList.contains('kp-hidden-card'), true, 'minus-word колеса matches Колёса (ё -> е)');

  // 3. Card buttons (.kp-btn-unblock, .kp-btn-unhide, .kp-btn-trust), CSS hover rules, #kp-profile-action, findCardSlot with sidebar
  cApi.applySettings({
    enabled: true,
    showHiddenCards: true,
    blockedSellers: [{ id: 's_1', name: 'S1', nameSource: 'manual' }],
    hiddenAds: [{ adId: '1090715892', title: 'Диски', sellerId: 's_2', hiddenAt: Date.now() }],
    filterProfiles: {
      general: { minusWords: [], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false },
      auto: { minusWords: [], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false },
      re: { minusWords: [], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false },
    },
  });
  cApi.renderNow();
  assert(cB1.querySelector('.kp-card-actions')?.querySelector('.kp-btn-unblock'), 'revealed blocked card has .kp-btn-unblock');
  assert.equal(cB2.querySelector('.kp-card-actions')?.querySelector('.kp-btn-unblock')?.textContent, 'Вернуть лот', 'revealed hidden ad has Вернуть лот button');
  assert(cBr.querySelector('.kp-card-actions')?.querySelector('.kp-btn-trust'), 'normal card with sellerId has .kp-btn-trust');

  const contentCss = fs.readFileSync(path.join(root, 'src', 'content.css'), 'utf8');
  assert(contentCss.includes('.kp-blocked-marker') && contentCss.includes(':hover'), 'content.css hides markers on hover');
  assert(contentCss.includes('.kp-card-note-badge') && contentCss.includes('.kp-price-delta'), 'content.css covers note-badge and price-delta on hover');
  assert(contentCss.includes('#kp-profile-action > #kp-detail-seller-signal'), 'content.css styles #kp-profile-action > #kp-detail-seller-signal');

  // Detail page /item/1090715893 -> #kp-profile-trust-btn & #kp-detail-seller-signal inside #kp-profile-action + KP_GET_PAGE_CONTEXT
  grid.remove();
  currentHref = 'https://www.kufar.by/item/1090715893';
  const userLinkDetail = new MockElement('A');
  userLinkDetail.setAttribute('href', 'https://www.kufar.by/user/detail_seller_99');
  const h1Detail = new MockElement('H1');
  h1Detail.textContent = 'Лот';
  document.body.appendChild(h1Detail);
  document.body.appendChild(userLinkDetail);
  cApi.ingestSellerSignals([{ sellerId: 'detail_seller_99', companyAd: false, registeredAt: Date.now() - 400 * 86400000, activeAdsCount: 2 }]);
  cApi.renderNow();
  const profileAction = document.getElementById('kp-profile-action');
  assert(profileAction?.querySelector('#kp-profile-trust-btn'), '#kp-profile-trust-btn inside #kp-profile-action');
  assert(profileAction?.querySelector('#kp-detail-seller-signal'), '#kp-detail-seller-signal inside #kp-profile-action');

  await new Promise(r => setTimeout(r, 30));
  let pageCtxRes = null;
  for (const fn of msgListeners) {
    fn({ type: 'KP_GET_PAGE_CONTEXT' }, { id: 'ext' }, r => { pageCtxRes = r; });
  }
  assert.equal(pageCtxRes?.sellerId, 'detail_seller_99', 'KP_GET_PAGE_CONTEXT returns sellerId');

  // findCardSlot on /user/<id> with 1 ad + sidebar (<aside>/<select>/<input type="checkbox">) must NOT pick layout wrapper
  const layout = new MockElement('DIV');
  const aside = new MockElement('ASIDE');
  const sel = new MockElement('SELECT');
  const chk = new MockElement('INPUT');
  chk.setAttribute('type', 'checkbox');
  aside.appendChild(sel);
  aside.appendChild(chk);
  const singleSlot = new MockElement('DIV');
  const singleLink = new MockElement('A');
  singleLink.setAttribute('href', 'https://www.kufar.by/item/777888999');
  singleSlot.appendChild(singleLink);
  layout.appendChild(aside);
  layout.appendChild(singleSlot);
  document.body.appendChild(layout);
  const picked = cApi.findCardSlot(singleLink, '777888999');
  assert.notEqual(picked, layout, 'findCardSlot does not climb onto layout with sidebar');

  // 4. Dark theme: transparent gradient + white bg sets both data-kp-fade="1" and data-kp-bg, ::before/::after, theme.css rules
  const fadeAttrs = new Map();
  const tSandbox = {
    __KP_THEME_TEST_EXPORT__: {},
    chrome: { storage: { local: { get: (_k, cb) => cb({ settings: { siteTheme: 'dark' } }) }, onChanged: { addListener() {} } } },
    localStorage: { getItem: () => 'dark', setItem() {} },
    document: { documentElement: { style: {}, setAttribute() {}, getAttribute: () => 'dark', removeAttribute() {} }, readyState: 'loading', addEventListener() {}, querySelectorAll: () => [] },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    MutationObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: () => 0,
    getComputedStyle: (el, pseudo) => {
      if (pseudo === '::before') return { backgroundColor: 'rgba(0,0,0,0)', backgroundImage: 'linear-gradient(90deg, transparent, rgb(255, 255, 255))' };
      if (pseudo === '::after') return { backgroundColor: 'rgba(0,0,0,0)', backgroundImage: 'none' };
      return { backgroundColor: el._bg || '', backgroundImage: el._bgImg || 'none', color: '', borderTopColor: '', borderBottomColor: '', borderLeftColor: '', borderRightColor: '' };
    },
    Map,
    Set,
    WeakSet,
    console,
    globalThis: null,
  };
  tSandbox.window = tSandbox;
  tSandbox.globalThis = tSandbox;
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'theme.js'), 'utf8'), vm.createContext(tSandbox), { filename: 'theme.js' });
  const tApi = tSandbox.__KP_THEME_TEST_EXPORT__;
  assert.equal(tApi.isLightOnlyLinearGradient('linear-gradient(90deg, transparent, rgb(255, 255, 255))'), true);
  const dualEl = {
    nodeType: 1, tagName: 'DIV', parentElement: null, closest: () => null, matches: () => false, childNodes: [],
    style: { getPropertyPriority: () => '' },
    _bg: 'rgb(255, 255, 255)',
    _bgImg: 'linear-gradient(90deg, transparent, rgb(255, 255, 255))',
    setAttribute(k, v) { fadeAttrs.set(k, String(v)); },
    getAttribute(k) { return fadeAttrs.get(k) ?? null; },
    hasAttribute(k) { return fadeAttrs.has(k); },
    removeAttribute(k) { fadeAttrs.delete(k); },
  };
  tApi.recolor(dualEl);
  assert.equal(dualEl.getAttribute('data-kp-fade'), '1', 'sets data-kp-fade="1"');
  assert.equal(dualEl.getAttribute('data-kp-bg'), 'surface', 'sets data-kp-bg="surface"');
  assert.equal(dualEl.getAttribute('data-kp-fade-before'), '1', 'sets data-kp-fade-before="1"');

  const themeCss = fs.readFileSync(path.join(root, 'src', 'theme.css'), 'utf8');
  assert(themeCss.includes('[data-kp-fade-before="1"]::before'), 'theme.css has ::before fade rule');
  assert(themeCss.includes('[data-kp-fade-after="1"]::after'), 'theme.css has ::after fade rule');
  assert(themeCss.includes('[role="listbox"] [role="option"]'), 'theme.css has listbox option rule');

  // 5. Snapshots ping (kpSnapshotsUpdatedAt) + popup.js/popup.html
  const bgSrc = fs.readFileSync(path.join(root, 'src', 'background.js'), 'utf8');
  assert(bgSrc.includes('kpSnapshotsUpdatedAt'), 'background.js writes kpSnapshotsUpdatedAt');
  const popupJs = fs.readFileSync(path.join(root, 'src', 'popup', 'popup.js'), 'utf8');
  assert(popupJs.includes('changes?.kpSnapshotsUpdatedAt'), 'popup.js reacts to kpSnapshotsUpdatedAt');
  assert(popupJs.includes("$('snapshotViewerDialog')?.close()"), 'popup.js closes #snapshotViewerDialog on save');
  for (const dir of [distChrome, distFirefox]) {
    const html = fs.readFileSync(path.join(dir, 'popup', 'popup.html'), 'utf8');
    assert(html.includes('id="filterProfileHint"'), `${path.basename(dir)} popup.html contains #filterProfileHint`);
  }

  console.log('PASS: screenshot bugfixes (/vi/ slug, Б/Br, full-text minus-words, card hover/buttons, theme fade, snapshots ping).');
}

function verifyPopupTabsRedesign() {
  const requiredTabTokens = [
    'id="kpMainTabs"',
    'role="tablist"',
    'id="tabBtnLists"',
    'id="tabBtnFilters"',
    'id="tabBtnNotes"',
    'id="tabBtnSnapshots"',
    'id="tabBtnBackup"',
    'id="tabPanelLists"',
    'id="tabPanelFilters"',
    'id="tabPanelNotes"',
    'id="tabPanelSnapshots"',
    'id="tabPanelBackup"',
    'id="tabCountLists"',
    'id="tabCountFilters"',
    'id="tabCountNotes"',
    'id="tabCountSnapshots"',
    'id="tabBackupDot"',
  ];
  const preservedIds = [
    'id="currentPageBar"',
    'id="contextRecovery"',
    'id="helpPage"',
    'id="sellerDetails"',
    'id="trustedDetails"',
    'id="notesDetails"',
    'id="snapshotsDetails"',
    'id="hiddenAdsDetails"',
    'id="filtersSection"',
    'id="analyticsSection"',
    'id="safeCheckBanner"',
    'id="filterProfileHint"',
  ];

  for (const dir of [distChrome, distFirefox]) {
    const html = fs.readFileSync(path.join(dir, 'popup', 'popup.html'), 'utf8');
    const label = path.basename(dir);
    for (const tok of [...requiredTabTokens, ...preservedIds]) {
      assert(html.includes(tok), `${label} popup.html contains ${tok}`);
    }
    assert(html.includes('v2.12.2'), `${label} popup.html footer has v2.12.2`);
  }

  const popupCss = fs.readFileSync(path.join(root, 'src', 'popup', 'popup.css'), 'utf8');
  assert(popupCss.includes('.kp-main-tabs'), 'popup.css styles .kp-main-tabs');
  assert(popupCss.includes('.kp-tab-btn.is-active'), 'popup.css styles active tab');
  assert(popupCss.includes('.kp-tab-solo-details'), 'popup.css styles solo details on Notes/Snapshots tabs');
  assert(/prefers-reduced-motion\s*:\s*reduce/.test(popupCss), 'popup.css respects prefers-reduced-motion');

  const popupJs = fs.readFileSync(path.join(root, 'src', 'popup', 'popup.js'), 'utf8');
  assert(!/\binnerHTML\b/.test(popupJs), 'popup.js has zero innerHTML usage');
  assert(popupJs.includes('kpPopupActiveTab'), 'popup.js persists active tab in sessionStorage');
  for (const key of ['ArrowLeft', 'ArrowRight', 'Home', 'End']) {
    assert(popupJs.includes(key), `popup.js handles ${key} keyboard navigation`);
  }
  assert(popupJs.includes("$('notesDetails').open = true"), 'popup.js auto-opens notesDetails on Notes tab');
  assert(popupJs.includes("$('snapshotsDetails').open = true") && popupJs.includes('refreshSnapshots()'), 'popup.js auto-opens snapshotsDetails and refreshes on Snapshots tab');
  assert(popupJs.includes("if ($('kpMainTabs')) $('kpMainTabs').hidden = helpOpen"), 'popup.js hides kpMainTabs in helpPage');

  console.log('PASS: 5-tab popup redesign (DOM IDs, keyboard nav, solo-tab auto-open, helpPage, zero innerHTML).');
}

async function verifySnapshotPriceCheckAndUnifiedFilters() {
  // 1. Snapshot price-drop check (background.js, snapshots_db.js, popup/*)
  const indexedDB = createIndexedDbMock();
  const dbSandbox = {
    indexedDB, URL, AbortController, fetch: async () => ({ ok: false }),
    setTimeout, clearTimeout, console, Map, Set, Date, Math, JSON, globalThis: null,
  };
  dbSandbox.globalThis = dbSandbox;
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'snapshots_db.js'), 'utf8'), vm.createContext(dbSandbox), { filename: 'snapshots_db.js' });
  const DB = dbSandbox.KufarSnapshotsDB;

  await DB.saveSnapshot({
    adId: '610001',
    url: 'https://auto.kufar.by/vi/cars/dodge/610001',
    title: 'Dodge',
    priceByn: 500,
    priceText: '500 BYN',
    priceHistory: [{ price: 500, at: 1700000000000 }],
  });

  const bgMsgListeners = [];
  let fetchCount = 0;
  let mockHtml = '<html><head></head><body><script id="__NEXT_DATA__">{"props":{"initialState":{"adView":{"data":{"ad_id":"610001","price_byn":"42000"}}}}}</script></body></html>';
  const bgSandbox = {
    importScripts() {},
    KufarSnapshotsDB: DB,
    chrome: {
      runtime: {
        id: 'ext',
        lastError: null,
        getURL: p => 'chrome-extension://ext/' + p,
        onMessage: { addListener: fn => bgMsgListeners.push(fn) },
        onInstalled: { addListener() {} },
      },
      storage: { local: { get: (_k, cb) => cb({}), set: (_v, cb) => cb?.(), remove: (_k, cb) => cb?.() } },
      action: { onClicked: { addListener() {} } },
      contextMenus: { removeAll: cb => cb?.(), create() {}, onClicked: { addListener() {} } },
      tabs: { sendMessage: async () => null, create() {} },
      scripting: { executeScript: async () => {} },
    },
    URL,
    URLSearchParams,
    AbortController,
    fetch: async () => {
      fetchCount++;
      return { ok: true, status: 200, url: 'https://auto.kufar.by/vi/cars/dodge/610001', text: async () => mockHtml };
    },
    setTimeout,
    clearTimeout,
    console,
    Map,
    Set,
    globalThis: null,
  };
  bgSandbox.globalThis = bgSandbox;
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'background.js'), 'utf8'), vm.createContext(bgSandbox), { filename: 'background.js' });

  // extractBynPriceFromHtml checks
  const extract = bgSandbox.extractBynPriceFromHtml;
  assert.equal(extract(mockHtml, '610001').priceByn, 420, 'extracts price_byn 42000 -> 420 from __NEXT_DATA__');
  assert.equal(extract('<div><span>350 Б</span></div>').priceByn, 350, 'extracts 350 Б');
  assert.equal(extract('<div><span>2 500 Br</span></div>').priceByn, 2500, 'extracts 2 500 Br');
  assert.equal(extract('<div><span>199 BYN</span></div>').priceByn, 199, 'extracts 199 BYN');
  assert.equal(extract('<div>Б/у • Доставка 15 р. • Договорная</div>').priceByn, null, 'ignores Б/у, delivery, Договорная');

  const callBg = msg => new Promise(resolve => {
    for (const fn of bgMsgListeners) {
      if (fn(msg, { id: 'ext', url: 'chrome-extension://ext/popup/popup.html' }, resolve) === true) return;
    }
    resolve({ rejected: true });
  });

  // 500 -> 420 BYN in 1 fetch
  const check1 = await callBg({ type: 'KP_SNAPSHOT_CHECK_STATUS', adId: '610001' });
  assert.equal(fetchCount, 1, 'exactly 1 fetch for KP_SNAPSHOT_CHECK_STATUS');
  assert.equal(check1.ok, true);
  assert.equal(check1.status, 'active');
  assert.equal(check1.priceChanged, true);
  assert.equal(check1.oldPrice, 500);
  assert.equal(check1.newPrice, 420);
  assert.equal(check1.deltaByn, -80);
  assert.equal(check1.snapshot.priceByn, 420);
  assert.equal(check1.snapshot.priceText, '420 BYN');
  assert.equal(check1.snapshot.priceHistory.length, 2, 'appends new price point');
  assert.equal(check1.snapshot.priceHistory[0].price, 500, 'preserves original first price');

  // Unchanged price -> priceChanged: false, no duplicate in priceHistory
  const check2 = await callBg({ type: 'KP_SNAPSHOT_CHECK_STATUS', adId: '610001' });
  assert.equal(check2.priceChanged, false);
  assert.equal(check2.snapshot.priceHistory.length, 2, 'no duplicate priceHistory entry when unchanged');

  // popup.js & popup.css delta badge checks
  const popupJs = fs.readFileSync(path.join(root, 'src', 'popup', 'popup.js'), 'utf8');
  const popupCss = fs.readFileSync(path.join(root, 'src', 'popup', 'popup.css'), 'utf8');
  assert(popupJs.includes('createSnapshotDeltaBadge'), 'popup.js defines createSnapshotDeltaBadge');
  assert(popupJs.includes('res.priceChanged') && popupJs.includes('res.deltaByn'), 'popup.js handles res.priceChanged & res.deltaByn');
  assert(!/\binnerHTML\b/.test(popupJs), 'popup.js has 0 innerHTML');
  assert(popupCss.includes('.snapshot-price-delta') && popupCss.includes('.is-down') && popupCss.includes('.is-up'), 'popup.css styles .snapshot-price-delta .is-down .is-up');

  // 2. unifiedFilters (shared.js, storage.js, content.js, background.js, popup/*)
  const K = makeTransferSandbox({ withCompression: true });
  const profSettings = {
    enabled: true,
    unifiedFilters: false,
    blockedSellers: [{ id: 'u1', name: 'A', nameSource: 'manual' }],
    filterProfiles: {
      general: { minusWords: ['общее'], hideZeroOneByn: true, hideNegotiable: false, hideCompanies: false },
      auto: { minusWords: ['авто_слово'], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: true },
      re: { minusWords: ['недв_слово'], hideZeroOneByn: false, hideNegotiable: true, hideCompanies: false },
    },
  };
  assert.deepStrictEqual(JSON.parse(JSON.stringify(K.getActiveFilters(profSettings, 'auto.kufar.by').minusWords)), ['авто_слово']);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(K.getActiveFilters(profSettings, 're.kufar.by').minusWords)), ['недв_слово']);

  const unifiedSettings = { ...profSettings, unifiedFilters: true };
  assert.deepStrictEqual(JSON.parse(JSON.stringify(K.getActiveFilters(unifiedSettings, 'auto.kufar.by').minusWords)), ['общее']);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(K.getActiveFilters(unifiedSettings, 're.kufar.by').minusWords)), ['общее']);

  // Compact sync: uf omitted when false, uf: 1 when true
  const envUfFalse = createBrowserEnv({ loadShared: true });
  await envUfFalse.storage.save(profSettings);
  const ufFalseStr = Object.entries(envUfFalse.syncData).filter(([k]) => k.startsWith('kpSync_')).map(([, v]) => v).join('');
  assert(!ufFalseStr.includes("'uf'"), 'unifiedFilters: false omitted from sync');

  const envUfTrue = createBrowserEnv({ loadShared: true });
  await envUfTrue.storage.save(unifiedSettings);
  const ufTrueStr = Object.entries(envUfTrue.syncData).filter(([k]) => k.startsWith('kpSync_')).map(([, v]) => v).join('');
  assert(ufTrueStr.includes("'uf':1") || ufTrueStr.includes('"uf":1'), 'unifiedFilters: true writes uf:1 to sync');
  assertSyncQuotaValid(envUfTrue.syncData);

  const decUf = await K.decodeTransferCode(await K.encodeTransferCode(unifiedSettings));
  assert.equal(decUf.ok, true);
  assert.equal(decUf.settings.unifiedFilters, true, 'transfer code preserves unifiedFilters');
  const mergedUf = K.mergeBackup(K.sanitize(K.defaults), decUf.settings);
  assert.equal(mergedUf.settings.unifiedFilters, true, 'mergeBackup preserves unifiedFilters');

  // content.js handleAddMinusWord & background.js contextMenus write to 'general' when unifiedFilters: true
  const { document } = createDomMock();
  const cLocal = createStorageArea({}, { enforceSyncQuota: false });
  const cSync = createStorageArea({}, { enforceSyncQuota: true });
  const cSb = {
    __KP_CONTENT_NO_AUTOSTART__: true,
    __KP_CONTENT_TEST_EXPORT__: {},
    chrome: {
      runtime: { id: 'ext', lastError: null, onMessage: { addListener() {} }, sendMessage(_m, cb) { cb?.({ ok: true, results: {} }); } },
      storage: {
        local: { get: (k, cb) => cLocal.area.get(k, cb), set: (v, cb) => cLocal.area.set(v, () => cb?.()), remove: (k, cb) => cLocal.area.remove(k, cb) },
        sync: { get: (k, cb) => cSync.area.get(k, cb), set: (v, cb) => cSync.area.set(v, () => cb?.()), remove: (k, cb) => cSync.area.remove(k, cb) },
        onChanged: { addListener() {} },
      },
    },
    crypto: webcrypto, TextEncoder, document,
    location: { href: 'https://auto.kufar.by/l', origin: 'https://auto.kufar.by', hostname: 'auto.kufar.by', pathname: '/l', search: '' },
    getComputedStyle: () => ({ display: 'block' }),
    setTimeout, clearTimeout, console, URL, URLSearchParams, AbortController, fetch: async () => ({ ok: false }),
    CustomEvent: class CustomEvent { constructor(type, opts) { this.type = type; this.detail = opts?.detail; } },
    dispatchEvent() {}, Map, Set, WeakSet,
    MutationObserver: class { observe() {} disconnect() {} },
    addEventListener() {}, postMessage() {}, globalThis: null,
  };
  cSb.window = cSb;
  cSb.globalThis = cSb;
  const cCtx = vm.createContext(cSb);
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'storage.js'), 'utf8'), cCtx, { filename: 'storage.js' });
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'shared.js'), 'utf8'), cCtx, { filename: 'shared.js' });
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'price_tracker.js'), 'utf8'), cCtx, { filename: 'price_tracker.js' });
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'content.js'), 'utf8'), cCtx, { filename: 'content.js' });
  const cApi = cSb.__KP_CONTENT_TEST_EXPORT__;
  cApi.applySettings(unifiedSettings);
  cApi.handleAddMinusWord('  НовоеСлово  ', 'auto');
  assert(cApi.getState().settings.filterProfiles.general.minusWords.includes('новоеслово'), 'content.js writes minus-word to general when unifiedFilters: true');
  assert(!cApi.getState().settings.filterProfiles.auto.minusWords.includes('новоеслово'), 'content.js does NOT write to auto when unifiedFilters: true');

  const menuClicks = [];
  const bgMenuLocal = createStorageArea({ settings: unifiedSettings });
  const bgMenuSb = {
    importScripts() {},
    chrome: {
      runtime: { id: 'ext', lastError: null, getURL: p => 'chrome-extension://ext/' + p, onMessage: { addListener() {} }, onInstalled: { addListener() {} } },
      storage: { local: { get: (k, cb) => bgMenuLocal.area.get(k, cb), set: (v, cb) => bgMenuLocal.area.set(v, () => cb?.()), remove: (k, cb) => bgMenuLocal.area.remove(k, cb) } },
      action: { onClicked: { addListener() {} } },
      contextMenus: { removeAll: cb => cb?.(), create() {}, onClicked: { addListener: fn => menuClicks.push(fn) } },
      tabs: { sendMessage: async () => { throw new Error('no tab'); }, create() {} },
      scripting: { executeScript: async () => {} },
    },
    URL,
    URLSearchParams, AbortController, fetch: async () => ({ ok: false }), setTimeout, clearTimeout, console, Map, Set, globalThis: null,
  };
  bgMenuSb.globalThis = bgMenuSb;
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'background.js'), 'utf8'), vm.createContext(bgMenuSb), { filename: 'background.js' });
  await menuClicks[0]({ menuItemId: 'kp-add-minus-word', selectionText: '  ПкмСлово  ' }, { id: 88, url: 'https://auto.kufar.by/l' });
  assert(bgMenuLocal.data.settings.filterProfiles.general.minusWords.includes('пкмслово'), 'background.js context menu writes to general when unifiedFilters: true');

  for (const dir of [distChrome, distFirefox]) {
    const html = fs.readFileSync(path.join(dir, 'popup', 'popup.html'), 'utf8');
    assert(html.includes('id="unifiedFilters"'), `${path.basename(dir)} popup.html contains #unifiedFilters`);
    assert(html.includes('id="snapshotCheckAllBtn"'), `${path.basename(dir)} popup.html contains #snapshotCheckAllBtn`);
    assert(html.includes('id="snapshotBatchStatus"'), `${path.basename(dir)} popup.html contains #snapshotBatchStatus`);
    assert(html.includes('id="snapshotSortSelect"'), `${path.basename(dir)} popup.html contains #snapshotSortSelect`);
    for (const opt of ['value="newest"', 'value="price_drop"', 'value="price_asc"', 'value="price_desc"']) {
      assert(html.includes(opt), `${path.basename(dir)} popup.html contains sort option ${opt}`);
    }
  }

  assert(popupCss.includes('.snapshots-batch-bar') && popupCss.includes('.snapshots-check-all-btn'), 'popup.css styles .snapshots-batch-bar and .snapshots-check-all-btn');
  assert(popupJs.includes('const BATCH_CHECK_DELAY_MS = 1500'), 'popup.js defines BATCH_CHECK_DELAY_MS = 1500');
  assert(popupJs.includes('const MAX_BATCH_SNAPSHOT_CHECKS = 25'), 'popup.js defines MAX_BATCH_SNAPSHOT_CHECKS = 25');
  assert(popupJs.includes('stopBatchSnapshotCheck') && popupJs.includes("addEventListener('pagehide', stopBatchSnapshotCheck)"), 'popup.js cancels batch check on stop & pagehide');
  assert(popupJs.includes('consecutiveErrors >= 2'), 'popup.js auto-pauses batch check after >= 2 consecutive errors');
  assert(!/Promise\.all\([^)]*KP_SNAPSHOT_CHECK_STATUS/.test(popupJs), 'popup.js checks snapshots sequentially without Promise.all');
  assert(popupJs.includes('sortSnapshots') && popupJs.includes('getSnapshotDeltaByn') && popupJs.includes('kpSnapshotSort'), 'popup.js implements snapshot sorting and kpSnapshotSort persistence');

  console.log('PASS: snapshot price-drop check (1 fetch, history), batch check, sorting, and unifiedFilters.');
}

function verifyRussianStemmingTooltipsAndPanelCleanup() {
  // 1. K.russianStem & K.matchesMinusWord + evaluateCardFilters
  const K = makeTransferSandbox({ withCompression: true });
  assert.equal(K.russianStem('ламповый'), K.russianStem('ламповые'));
  assert.equal(K.russianStem('ламповый'), K.russianStem('ламповая'));
  assert.equal(K.russianStem('ламповый'), K.russianStem('лампового'));
  assert.equal(K.matchesMinusWord('Ламповые часы', 'ламповый'), true);
  assert.equal(K.matchesMinusWord('Люстра четырех ламповая', 'ламповый'), true);
  assert.equal(K.matchesMinusWord('для лампового усилителя', 'ламповый'), true);
  assert.equal(K.matchesMinusWord('лампа настольная', 'ламповый'), false);

  assert.equal(K.matchesMinusWord('битая фара', 'битый'), true);
  assert.equal(K.matchesMinusWord('битое стекло', 'битый'), true);
  assert.equal(K.matchesMinusWord('битые детали', 'битый'), true);
  assert.equal(K.matchesMinusWord('кабинет руководителя', 'битый'), false);
  assert.equal(K.matchesMinusWord('орбита спутника', 'битый'), false);

  assert.equal(K.matchesMinusWord('для лампового усилителя', 'ламповый усилитель'), true);
  assert.equal(K.matchesMinusWord('Dodge Caravan 2016', 'dodge'), true);
  assert.equal(K.matchesMinusWord('Шины б/у R15', 'б/у'), true);

  // evaluateCardFilters + no duplicate title on .kp-seller-signal & #kp-detail-seller-signal
  const { MockElement, document } = createDomMock();
  const grid = new MockElement('DIV');
  grid.style.display = 'grid';
  document.body.appendChild(grid);

  function makeCard(adId, titleTxt, sellerId) {
    const slot = new MockElement('DIV');
    const a = new MockElement('A');
    a.setAttribute('href', `https://www.kufar.by/item/${adId}`);
    const h3 = new MockElement('H3');
    h3.textContent = titleTxt;
    const u = new MockElement('A');
    u.setAttribute('href', `https://www.kufar.by/user/${sellerId}`);
    slot.appendChild(a);
    slot.appendChild(h3);
    slot.appendChild(u);
    slot.textContent = titleTxt;
    grid.appendChild(slot);
    return slot;
  }

  const cLamp = makeCard('810001', 'Люстра четырех ламповая', 's_lamp');
  const cTableLamp = makeCard('810002', 'Лампа настольная', 's_tlamp');
  const cCabinet = makeCard('810003', 'Кабинет офисный', 's_cab');

  const localStore = createStorageArea({
    settings: {
      enabled: true,
      showHiddenCards: true,
      showSellerSignal: true,
      blockedSellers: [{ id: 'num_999', name: 'Продавец', nameSource: 'manual' }],
      trustedSellers: [{ id: 'tr_ph', name: 'Павел', phone: '', addedAt: 1 }],
    },
  }, { enforceSyncQuota: false });
  const syncStore = createStorageArea({}, { enforceSyncQuota: true });
  let currentHref = 'https://www.kufar.by/l?query=lamp';
  const cSb = {
    __KP_CONTENT_NO_AUTOSTART__: true,
    __KP_CONTENT_TEST_EXPORT__: {},
    chrome: {
      runtime: { id: 'ext', lastError: null, onMessage: { addListener() {} }, sendMessage(_m, cb) { cb?.({ ok: true, results: {} }); } },
      storage: {
        local: { get: (k, cb) => localStore.area.get(k, cb), set: (v, cb) => localStore.area.set(v, () => cb?.()), remove: (k, cb) => localStore.area.remove(k, cb) },
        sync: { get: (k, cb) => syncStore.area.get(k, cb), set: (v, cb) => syncStore.area.set(v, () => cb?.()), remove: (k, cb) => syncStore.area.remove(k, cb) },
        onChanged: { addListener() {} },
      },
    },
    crypto: webcrypto, TextEncoder, document,
    location: {
      get href() { return currentHref; },
      origin: 'https://www.kufar.by', hostname: 'www.kufar.by',
      get pathname() { return new URL(currentHref).pathname; },
      get search() { return new URL(currentHref).search; },
    },
    getComputedStyle: el => ({ display: el.style?.display || 'block' }),
    setTimeout, clearTimeout, console, URL, URLSearchParams, AbortController, fetch: async () => ({ ok: false }),
    CustomEvent: class CustomEvent { constructor(type, opts) { this.type = type; this.detail = opts?.detail; } },
    dispatchEvent() {}, Map, Set, WeakSet,
    MutationObserver: class { observe() {} disconnect() {} },
    addEventListener() {}, postMessage() {}, globalThis: null,
  };
  cSb.window = cSb;
  cSb.globalThis = cSb;
  const cCtx = vm.createContext(cSb);
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'storage.js'), 'utf8'), cCtx, { filename: 'storage.js' });
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'shared.js'), 'utf8'), cCtx, { filename: 'shared.js' });
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'price_tracker.js'), 'utf8'), cCtx, { filename: 'price_tracker.js' });
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'content.js'), 'utf8'), cCtx, { filename: 'content.js' });
  const cApi = cSb.__KP_CONTENT_TEST_EXPORT__;

  cApi.applySettings({
    enabled: true,
    showSellerSignal: true,
    blockedSellers: [],
    filters: { minusWords: ['ламповый', 'битый'], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false },
  });
  cApi.ingestSellerSignals([{ sellerId: 's_tlamp', companyAd: false, registeredAt: Date.now() - 400 * 86400000, activeAdsCount: 2 }]);
  cApi.renderNow();

  assert.equal(cApi.evaluateCardFilters('810001', cLamp).matched, true, 'evaluateCardFilters matches stemmed ламповая');
  assert.equal(cApi.evaluateCardFilters('810002', cTableLamp).matched, false, 'evaluateCardFilters does NOT match лампа');
  assert.equal(cApi.evaluateCardFilters('810003', cCabinet).matched, false, 'evaluateCardFilters does NOT match кабинет');

  const cardSig = cTableLamp.querySelector('.kp-seller-signal');
  assert(cardSig, 'card seller signal rendered');
  assert.equal(cardSig.getAttribute('title'), null, '.kp-seller-signal has no native title');
  assert(cardSig.getAttribute('aria-label'), '.kp-seller-signal has aria-label');

  grid.remove();
  currentHref = 'https://www.kufar.by/item/810002';
  const uDetail = new MockElement('A');
  uDetail.setAttribute('href', 'https://www.kufar.by/user/s_tlamp');
  const h1Detail = new MockElement('H1');
  h1Detail.textContent = 'Лампа настольная';
  document.body.appendChild(h1Detail);
  document.body.appendChild(uDetail);
  cApi.renderNow();
  cApi.ingestSellerSignals([{ sellerId: 's_tlamp', companyAd: false, registeredAt: Date.now() - 400 * 86400000, activeAdsCount: 2 }]);
  cApi.renderNow();
  const detailSig = document.getElementById('kp-detail-seller-signal');
  assert(detailSig, '#kp-detail-seller-signal rendered');
  assert.equal(detailSig.getAttribute('title'), null, '#kp-detail-seller-signal has no native title');
  assert(detailSig.getAttribute('aria-label'), '#kp-detail-seller-signal has aria-label');

  // 2. content.css checks
  const contentCss = fs.readFileSync(path.join(root, 'src', 'content.css'), 'utf8');
  assert(contentCss.includes('#kp-profile-action .kp-btn-note'), 'content.css styles #kp-profile-action .kp-btn-note');
  assert(/\.kp-seen-card:hover[\s\S]*?opacity:\s*1/.test(contentCss), 'content.css sets opacity: 1 on .kp-seen-card:hover');

  console.log('PASS: Russian stemming for minus-words, no native title on signal badges, content.css note button & panel cleanup.');
}

async function verifyTenScreenshotsFixes() {
  // 1. background.js KP_FETCH_BLOCKED_ADS returns adOwners
  const bgMsgListeners = [];
  const bgSb = {
    importScripts() {},
    chrome: {
      runtime: { id: 'ext', lastError: null, getURL: p => 'chrome-extension://ext/' + p, onMessage: { addListener: fn => bgMsgListeners.push(fn) }, onInstalled: { addListener() {} } },
      storage: { local: { get: (_k, cb) => cb({}), set: (_v, cb) => cb?.(), remove: (_k, cb) => cb?.() } },
      action: { onClicked: { addListener() {} } },
      contextMenus: { removeAll: cb => cb?.(), create() {}, onClicked: { addListener() {} } },
      tabs: { sendMessage: async () => null, create() {} },
      scripting: { executeScript: async () => {} },
    },
    URL,
    URLSearchParams, AbortController,
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ads: [{ ad_id: '991122', account_id: 'num_999' }],
        pagination: { pages: [] },
      }),
    }),
    setTimeout, clearTimeout, console, Map, Set, globalThis: null,
  };
  bgSb.globalThis = bgSb;
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'background.js'), 'utf8'), vm.createContext(bgSb), { filename: 'background.js' });
  const bgReply = await new Promise(resolve => {
    for (const fn of bgMsgListeners) {
      if (fn({ type: 'KP_FETCH_BLOCKED_ADS', sellers: ['num_999'] }, { id: 'ext', url: 'https://www.kufar.by/user/uuid_123' }, resolve) === true) return;
    }
    resolve(null);
  });
  assert.equal(bgReply?.ok, true);
  assert.equal(bgReply?.adOwners?.['991122'], 'num_999', 'KP_FETCH_BLOCKED_ADS returns adOwners map');

  // 2. shared.js & storage.js: K.cleanPhone, trustedSellers 5th element (phone) sync & mergeBackup
  const K = makeTransferSandbox({ withCompression: true });
  const cleanedPhone = K.cleanPhone('+375 (29) 123-45-67');
  assert(cleanedPhone.includes('375') && cleanedPhone.includes('123'), `K.cleanPhone normalizes phone: ${cleanedPhone}`);

  const envT1 = createBrowserEnv({ loadShared: true });
  await envT1.storage.save({
    enabled: true,
    blockedSellers: [{ id: 'u1', name: 'A', nameSource: 'manual' }],
    trustedSellers: [{ id: 'tr_ph', name: 'Павел', phone: '+375 (29) 123-45-67', addedAt: 1700000000000 }],
  });
  assertSyncQuotaValid(envT1.syncData);
  const envT2 = createBrowserEnv({ sync: envT1.syncData, loadShared: true });
  const loadedT2 = await envT2.storage.load();
  assert.equal(loadedT2.trustedSellers[0].phone, cleanedPhone, 'trustedSellers phone survives storage.sync');
  const mergedT = K.mergeBackup(
    { enabled: true, trustedSellers: [{ id: 'tr_ph', name: 'Павел', phone: '', addedAt: 1 }], blockedSellers: [] },
    loadedT2
  );
  assert.equal(mergedT.settings.trustedSellers[0].phone, cleanedPhone, 'mergeBackup preserves phone');

  // 3. content.js: resolveBlockedSellerId on /user/uuid, no duplicate buttons, enabled=false reveal, tel: passive capture, stats
  const { MockElement, document } = createDomMock();
  const grid = new MockElement('DIV');
  grid.style.display = 'grid';
  document.body.appendChild(grid);

  const cardBlocked = new MockElement('DIV');
  const a1 = new MockElement('A');
  a1.setAttribute('href', 'https://www.kufar.by/item/991122');
  const u1 = new MockElement('A');
  u1.setAttribute('href', 'https://www.kufar.by/user/uuid_123');
  cardBlocked.appendChild(a1);
  cardBlocked.appendChild(u1);
  grid.appendChild(cardBlocked);

  const cardTrusted = new MockElement('DIV');
  const a2 = new MockElement('A');
  a2.setAttribute('href', 'https://www.kufar.by/item/991133');
  const u2 = new MockElement('A');
  u2.setAttribute('href', 'https://www.kufar.by/user/tr_ph');
  const telLink = new MockElement('A');
  telLink.setAttribute('href', 'tel:+375291234567');
  cardTrusted.appendChild(a2);
  cardTrusted.appendChild(u2);
  cardTrusted.appendChild(telLink);
  grid.appendChild(cardTrusted);

  let fetchCalls = 0;
  const localStore = createStorageArea({
    settings: {
      enabled: true,
      showHiddenCards: true,
      showSellerSignal: true,
      blockedSellers: [{ id: 'num_999', name: 'Продавец', nameSource: 'manual' }],
      trustedSellers: [{ id: 'tr_ph', name: 'Павел', phone: '', addedAt: 1 }],
    },
  }, { enforceSyncQuota: false });
  const syncStore = createStorageArea({}, { enforceSyncQuota: true });
  const runtimeMsgListeners = [];
  let currentHref = 'https://www.kufar.by/user/uuid_123';
  const cSb = {
    __KP_CONTENT_NO_AUTOSTART__: false,
    __KP_CONTENT_TEST_EXPORT__: {},
    chrome: {
      runtime: {
        id: 'ext',
        lastError: null,
        onMessage: { addListener: fn => runtimeMsgListeners.push(fn) },
        sendMessage(msg, cb) {
          const reply = msg?.type === 'KP_FETCH_BLOCKED_ADS'
            ? { ok: true, adIds: ['991122'], adOwners: { '991122': 'num_999' }, complete: true }
            : { ok: true };
          if (typeof cb === 'function') {
            cb(reply);
            return undefined;
          }
          return Promise.resolve(reply);
        },
      },
      storage: {
        local: { get: (k, cb) => localStore.area.get(k, cb), set: (v, cb) => localStore.area.set(v, () => cb?.()), remove: (k, cb) => localStore.area.remove(k, cb) },
        sync: { get: (k, cb) => syncStore.area.get(k, cb), set: (v, cb) => syncStore.area.set(v, () => cb?.()), remove: (k, cb) => syncStore.area.remove(k, cb) },
        onChanged: { addListener() {} },
      },
    },
    crypto: webcrypto, TextEncoder, document,
    location: {
      get href() { return currentHref; },
      origin: 'https://www.kufar.by', hostname: 'www.kufar.by',
      get pathname() { return new URL(currentHref).pathname; },
      get search() { return new URL(currentHref).search; },
    },
    getComputedStyle: el => ({ display: el.style?.display || 'block' }),
    setTimeout, clearTimeout, console, URL, URLSearchParams, AbortController,
    fetch: async () => { fetchCalls++; throw new Error('0 background fetch allowed'); },
    CustomEvent: class CustomEvent { constructor(type, opts) { this.type = type; this.detail = opts?.detail; } },
    dispatchEvent() {}, Map, Set, WeakSet,
    MutationObserver: class { observe() {} disconnect() {} },
    addEventListener() {}, postMessage() {}, globalThis: null,
  };
  cSb.window = cSb;
  cSb.globalThis = cSb;
  const cCtx = vm.createContext(cSb);
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'storage.js'), 'utf8'), cCtx, { filename: 'storage.js' });
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'shared.js'), 'utf8'), cCtx, { filename: 'shared.js' });
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'price_tracker.js'), 'utf8'), cCtx, { filename: 'price_tracker.js' });
  vm.runInContext(fs.readFileSync(path.join(distChrome, 'content.js'), 'utf8'), cCtx, { filename: 'content.js' });
  await new Promise(r => setTimeout(r, 30));
  const cApi = cSb.__KP_CONTENT_TEST_EXPORT__;

  // Set blockedSellers=[num_999] + showHiddenCards=true -> indexedAds + adOwners maps 991122 -> num_999
  cApi.applySettings({
    enabled: true,
    showHiddenCards: true,
    showSellerSignal: true,
    blockedSellers: [{ id: 'num_999', name: 'Продавец', nameSource: 'manual' }],
    trustedSellers: [{ id: 'tr_ph', name: 'Павел', phone: '', addedAt: 1 }],
  });
  cApi.renderNow();
  await new Promise(r => setTimeout(r, 30));
  cApi.applyCardState(cardBlocked, '991122');
  const actionsBar = cardBlocked.querySelector('.kp-card-actions');
  assert(actionsBar?.querySelector('.kp-btn-unblock'), 'blocked card shows Разблокировать');
  assert.equal(actionsBar?.querySelector('.kp-btn-hide-seller'), null, 'blocked card does NOT duplicate Скрыть продавца');
  assert.equal(actionsBar?.querySelector('.kp-btn-trust'), null, 'blocked card does NOT show ✓ В надёжные');

  // enabled: false -> NOT hidden, but revealed with .kp-blocked-revealed, .kp-blocked-marker, and Разблокировать
  cApi.applySettings({
    enabled: false,
    showHiddenCards: false,
    blockedSellers: [{ id: 'num_999', name: 'Продавец', nameSource: 'manual' }],
    trustedSellers: [{ id: 'tr_ph', name: 'Павел', phone: '+375 29 123-45-67', addedAt: 1 }],
  });
  cApi.renderNow();
  assert.equal(cardBlocked.classList.contains('kp-hidden-card'), false, 'enabled=false does not hide blocked card');
  assert.equal(cardBlocked.classList.contains('kp-blocked-revealed'), true, 'enabled=false adds .kp-blocked-revealed');
  assert(cardBlocked.querySelector('.kp-blocked-marker'), 'enabled=false renders .kp-blocked-marker');
  assert(cardBlocked.querySelector('.kp-btn-unblock'), 'enabled=false renders Разблокировать');

  // Unblock via clicking Разблокировать button (resolves uuid_123 card to num_999 via adOwners)
  const unblockBtn = cardBlocked.querySelector('.kp-btn-unblock');
  assert(unblockBtn, 'Разблокировать button present');
  for (const fn of unblockBtn._listeners.get('click') || []) {
    fn({ preventDefault() {}, stopPropagation() {} });
  }
  assert.equal(cApi.isBlocked('num_999'), false, 'clicking Разблокировать unblocks num_999 cleanly');

  // Passive tel: capture & stats (totalOnPage / visibleOnPage)
  cApi.applySettings({
    enabled: true,
    showSellerSignal: true,
    blockedSellers: [],
    trustedSellers: [{ id: 'tr_ph', name: 'Павел', phone: '+375 29 123-45-67', addedAt: 1 }],
  });
  cApi.renderNow();
  const tooltipText = cardTrusted.querySelector('.kp-trust-tooltip')?.querySelector('.kp-trust-tooltip-list')?.children.map(c => c.textContent).join(' ') || '';
  assert(tooltipText.includes('Телефон:'), 'trust tooltip includes Телефон');
  assert.equal(fetchCalls, 0, '0 background fetch() calls');

  let pingRes = null;
  for (const fn of runtimeMsgListeners) {
    fn({ type: 'KP_PING' }, { id: 'ext' }, r => { pingRes = r; });
  }
  assert.equal(typeof pingRes?.totalOnPage, 'number', 'KP_PING returns totalOnPage');
  assert.equal(typeof pingRes?.visibleOnPage, 'number', 'KP_PING returns visibleOnPage');

  // 4. Static checks: .kp-status-grip / kpStatusBadgePos, panel.js TAB_W=44 & dark theme, popup/*
  const contentJsSrc = fs.readFileSync(path.join(root, 'src', 'content.js'), 'utf8');
  const contentCssSrc = fs.readFileSync(path.join(root, 'src', 'content.css'), 'utf8');
  assert(contentJsSrc.includes('kp-status-grip') && contentJsSrc.includes('kpStatusBadgePos'), 'content.js supports draggable #kp-blacklist-status');
  assert(contentCssSrc.includes('.kp-status-grip'), 'content.css styles .kp-status-grip');

  const panelSrc = fs.readFileSync(path.join(root, 'src', 'panel.js'), 'utf8');
  assert(/\bTAB_W\s*=\s*44\b/.test(panelSrc) && /document\.documentElement\??\.clientWidth/.test(panelSrc), 'panel.js uses TAB_W=44 and clientWidth');
  assert(!/color-scheme\s*:\s*light\s*!important/i.test(panelSrc), 'panel.js has no forced color-scheme:light!important on :host');
  assert(panelSrc.includes('.kp-window.kp-dark') && panelSrc.includes('prefers-color-scheme: dark'), 'panel.js supports dark theme');

  const popupJsSrc = fs.readFileSync(path.join(root, 'src', 'popup', 'popup.js'), 'utf8');
  assert(popupJsSrc.includes('renderTrustedList') && popupJsSrc.includes('phone'), 'popup.js supports editing trusted seller note & phone');
  assert(!/\binnerHTML\b/.test(popupJsSrc), 'popup.js has 0 innerHTML');
  assert(!popupJsSrc.includes("if (!$('notesDetails').open) $('notesDetails').open = true"), 'popup.js does not block collapsing notesDetails');
  for (const dir of [distChrome, distFirefox]) {
    const html = fs.readFileSync(path.join(dir, 'popup', 'popup.html'), 'utf8');
    assert(html.includes('id="filtersMatchSummary"'), `${path.basename(dir)} popup.html contains #filtersMatchSummary`);
  }

  console.log('PASS: 10-screenshot fixes (adOwners unblock, enabled=false reveal, trusted phone, draggable badge, panel TAB_W=44, stats).');
}

async function verifyV26Features() {
  // 1. page_interceptor.js: isVip (ignoring halva), priceUsd, areaSqm, carYear, mileageKm
  const piSb = {
    __KP_TEST_EXPORT__: {},
    URL,
    URLSearchParams,
    Response,
    WeakMap,
    WeakSet,
    Map,
    Set,
    Array,
    Object,
    JSON,
    Math,
    Date,
    setTimeout,
    clearTimeout,
    console,
    XMLHttpRequest: function() {},
    fetch: async () => {},
    history: { pushState() {}, replaceState() {} },
    document: { readyState: 'loading', getElementById: () => null, querySelector: () => null, addEventListener: () => {} },
    location: { href: 'https://re.kufar.by/l', origin: 'https://re.kufar.by', hostname: 're.kufar.by' },
    window: null,
    globalThis: null,
    addEventListener: () => {},
    postMessage: () => {},
  };
  piSb.window = piSb;
  piSb.globalThis = piSb;
  vm.runInNewContext(fs.readFileSync(path.join(root, 'src', 'page_interceptor.js'), 'utf8'), piSb);
  const piApi = piSb.__KP_TEST_EXPORT__;

  const extracted = piApi.extractRecordsFromPayload({
    ads: [
      {
        ad_id: 901001,
        account_id: 'vip_seller',
        subject: 'VIP Квартира',
        price_byn: 21000000,
        price_usd: 7000000,
        paid_services: { halva: false, ribbons: ['VIP'] },
        ad_parameters: [
          { p: 'size', v: 50, pl: 'Общая площадь' },
          { p: 'regdate', v: 2020, pl: 'Год выпуска' },
          { p: 'mileage', v: 75000, pl: 'Пробег' },
        ],
      },
      {
        ad_id: 901002,
        account_id: 'halva_seller',
        subject: 'Обычный стол',
        price_byn: 15000,
        paid_services: { halva: true },
      },
    ],
  });
  const byId = new Map(extracted.map(x => [x.adId, x]));
  assert.equal(byId.get('901001')?.isVip, true, 'extracts isVip=true for VIP ribbon');
  assert.equal(byId.get('901001')?.priceUsd, 70000, 'extracts priceUsd in USD');
  assert.equal(byId.get('901001')?.areaSqm, 50, 'extracts areaSqm');
  assert.equal(byId.get('901001')?.carYear, 2020, 'extracts carYear');
  assert.equal(byId.get('901001')?.mileageKm, 75000, 'extracts mileageKm');
  assert.equal(byId.get('901002')?.isVip, undefined, 'halva does NOT set isVip');

  // On auto.kufar.by, page_interceptor.js MUST NOT extract areaSqm even if size param exists
  const piAutoSb = { ...piSb, location: { href: 'https://auto.kufar.by/l/cars', origin: 'https://auto.kufar.by', hostname: 'auto.kufar.by' } };
  piAutoSb.window = piAutoSb;
  piAutoSb.globalThis = piAutoSb;
  piAutoSb.__KP_TEST_EXPORT__ = {};
  vm.runInNewContext(fs.readFileSync(path.join(root, 'src', 'page_interceptor.js'), 'utf8'), piAutoSb);
  const autoExtracted = piAutoSb.__KP_TEST_EXPORT__.extractRecordsFromPayload({
    ads: [{ ad_id: 901003, account_id: 'auto_u', subject: 'BMW', price_usd: 1500000, ad_parameters: [{ p: 'size', v: 95 }, { p: 'regdate', v: 2020 }, { p: 'mileage', v: 75000 }] }],
  });
  assert.equal(autoExtracted[0]?.areaSqm, undefined, 'auto.kufar.by does NOT extract areaSqm');
  assert.equal(autoExtracted[0]?.carYear, 2020);
  assert.equal(autoExtracted[0]?.mileageKm, 75000);

  // 2. computeSubdomainMetric (auto.kufar.by km_per_year only) & computeSqmPrice (re.kufar.by only)
  const ptStore = createStorageArea({}, { enforceSyncQuota: false });
  const ptSb = {
    chrome: { runtime: { id: 'ext', lastError: null }, storage: { local: { get: (k, cb) => ptStore.area.get(k, cb), set: (v, cb) => ptStore.area.set(v, () => cb?.()) } } },
    document: { visibilityState: 'visible', addEventListener() {} },
    addEventListener() {},
    Map, Set, Math, Date, setTimeout, clearTimeout, console,
    globalThis: null,
  };
  ptSb.globalThis = ptSb;
  vm.runInNewContext(fs.readFileSync(path.join(root, 'src', 'price_tracker.js'), 'utf8'), ptSb);
  const pt = ptSb.KufarPriceTracker;
  await pt.load();

  assert.equal(pt.computeSubdomainMetric({ priceUsd: 70000, areaSqm: 50 }, 're.kufar.by', 2025), null, 'computeSubdomainMetric returns null on re.kufar.by');
  assert.equal(pt.computeSubdomainMetric({ carYear: 2020, mileageKm: 75000 }, 'www.kufar.by', 2025), null, 'computeSubdomainMetric returns null on www.kufar.by');

  const sqmUsd = pt.computeSqmPrice({ priceUsd: 70000, areaSqm: 50 }, 're.kufar.by');
  assert.deepEqual({ ...sqmUsd }, { currency: 'USD', value: 1400 });
  const sqmByn = pt.computeSqmPrice({ priceByn: 3000, areaSqm: 50 }, 're.kufar.by');
  assert.deepEqual({ ...sqmByn }, { currency: 'BYN', value: 60 });
  assert.equal(pt.computeSqmPrice({ priceUsd: 70000, areaSqm: 50 }, 'auto.kufar.by'), null, 'computeSqmPrice returns null on auto.kufar.by');
  assert.equal(pt.computeSqmPrice({ priceUsd: 70000, areaSqm: 50 }, 'www.kufar.by'), null, 'computeSqmPrice returns null on www.kufar.by');

  const autoNorm = pt.computeSubdomainMetric({ carYear: 2020, mileageKm: 75000 }, 'auto.kufar.by', 2025);
  assert.equal(autoNorm?.kind, 'km_per_year');
  assert.equal(autoNorm?.tone, 'neutral');
  assert(autoNorm?.label.includes('15 тыс. км/год'), `expected ~15 тыс. км/год, got: ${autoNorm?.label}`);

  const autoRollback = pt.computeSubdomainMetric({ carYear: 2010, mileageKm: 40000 }, 'auto.kufar.by', 2025);
  assert.equal(autoRollback?.tone, 'amber', 'old car with <6000 km/yr -> amber');

  const autoTaxi = pt.computeSubdomainMetric({ carYear: 2023, mileageKm: 120000 }, 'auto.kufar.by', 2025);
  assert.equal(autoTaxi?.tone, 'amber', 'car with >35000 km/yr -> amber');

  // 3. content.js: hideVip (with trusted immunity), hideAds, plusWords stemming, re.kufar.by metrics, and /item/ photo search
  const { MockElement, document } = createDomMock();
  let currentHref = 'https://re.kufar.by/l/minsk/kvartiry';
  const grid = new MockElement('DIV');
  grid.style.display = 'grid';
  document.body.appendChild(grid);

  function makeCard(adId, title, priceText, sellerId, opts = {}) {
    const slot = new MockElement('SECTION');
    const a = new MockElement('A');
    a.setAttribute('href', `https://re.kufar.by/vi/minsk/kvartiry/${adId}`);
    const t = new MockElement('SPAN');
    t.textContent = title;
    const p = new MockElement('SPAN');
    p.textContent = priceText;
    a.appendChild(t);
    a.appendChild(p);
    if (opts.vipText) {
      const vipBadge = new MockElement('SPAN');
      vipBadge.textContent = opts.vipText;
      a.appendChild(vipBadge);
    }
    if (opts.halvaText) {
      const halvaBadge = new MockElement('SPAN');
      halvaBadge.textContent = opts.halvaText;
      a.appendChild(halvaBadge);
    }
    slot.appendChild(a);
    if (sellerId) {
      const u = new MockElement('A');
      u.setAttribute('href', `https://www.kufar.by/user/${sellerId}`);
      u.textContent = sellerId;
      slot.appendChild(u);
    }
    grid.appendChild(slot);
    return slot;
  }

  const cVipMeta = makeCard('910001', 'Квартира 50 м² без торга', '70 000 $', 'vip_u1');
  const cVipDom = makeCard('910002', 'Квартира 40 м² на гарантии', '60 000 $', 'vip_u2', { vipText: 'VIP' });
  const cTrustedVip = makeCard('910003', 'Квартира от надёжного', '80 000 $', 'trusted_vip', { vipText: 'ТОП' });
  const cHalva = makeCard('910004', 'Обычная 50 м²', '50 000 $', 'u_halva', { halvaText: 'Халва' });

  // Promo ad slot inside grid (no /item/ or /vi/ link + Реклама / adfox_)
  const promoSlot = new MockElement('DIV');
  const promoText = new MockElement('SPAN');
  promoText.textContent = 'Реклама';
  const promoIframe = new MockElement('IFRAME');
  promoIframe.id = 'adfox_12345';
  promoSlot.appendChild(promoText);
  promoSlot.appendChild(promoIframe);
  grid.appendChild(promoSlot);

  const storageStub = {
    async load() {
      return {
        enabled: true,
        showHiddenCards: false,
        hiddenDisplayMode: 'remove',
        showPriceStatsBar: true,
        showSubdomainMetrics: true,
        blockedSellers: [],
        trustedSellers: [{ id: 'trusted_vip', name: 'Надёжный VIP' }],
        hiddenAds: [],
        sellerNotes: {},
        adNotes: {},
        unifiedFilters: true,
        filterProfiles: {
          general: { minusWords: [], plusWords: ['гарантия'], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false, hideAds: true, hideVip: true },
          auto: { minusWords: [], plusWords: [], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false, hideAds: false, hideVip: false },
          re: { minusWords: [], plusWords: [], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false, hideAds: false, hideVip: false },
        },
        filters: { minusWords: [], plusWords: ['гарантия'], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false, hideAds: true, hideVip: true },
      };
    },
    async save(next) { return next; },
    async update(fn) { return fn(await this.load()); },
    onChanged() {},
  };

  let cApi = null;
  const cSb = {
    __KP_CONTENT_TEST_EXPORT__: api => { cApi = api; },
    window: null,
    document,
    navigator: { clipboard: { writeText: async () => {} } },
    location: {
      get href() { return currentHref; },
      get hostname() { return new URL(currentHref).hostname; },
      get pathname() { return new URL(currentHref).pathname; },
      get search() { return new URL(currentHref).search; },
    },
    chrome: {
      storage: { local: ptStore.area, sync: createStorageArea({}).area, onChanged: { addListener: () => {} } },
      runtime: { id: 'ext', onMessage: { addListener: () => {} }, sendMessage: async () => ({}) },
    },
    MutationObserver: class { observe() {} disconnect() {} },
    URL,
    URLSearchParams,
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    getComputedStyle: () => ({ display: 'grid', position: 'static', opacity: '1' }),
    setTimeout,
    clearTimeout,
    requestAnimationFrame: cb => cb(),
    console,
    Node: { ELEMENT_NODE: 1 },
  };
  cSb.window = cSb;
  cSb.globalThis = cSb;
  vm.runInNewContext(fs.readFileSync(path.join(root, 'src', 'shared.js'), 'utf8'), cSb);
  vm.runInNewContext(fs.readFileSync(path.join(root, 'src', 'price_tracker.js'), 'utf8'), cSb);
  cSb.KufarPlusStorage = storageStub;
  vm.runInNewContext(fs.readFileSync(path.join(root, 'src', 'content.js'), 'utf8'), cSb);

  await new Promise(r => setTimeout(r, 30));

  cApi.applySettings({
    enabled: true,
    showHiddenCards: false,
    hiddenDisplayMode: 'remove',
    showPriceStatsBar: true,
    showSubdomainMetrics: true,
    blockedSellers: [],
    trustedSellers: [{ id: 'trusted_vip', name: 'Надёжный VIP' }],
    hiddenAds: [],
    sellerNotes: {},
    adNotes: {},
    unifiedFilters: true,
    filterProfiles: {
      general: { minusWords: [], plusWords: ['гарантия'], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false, hideAds: true, hideVip: true },
      auto: { minusWords: [], plusWords: [], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false, hideAds: false, hideVip: false },
      re: { minusWords: [], plusWords: [], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false, hideAds: false, hideVip: false },
    },
  });

  cApi.ingestInterceptorRecords([
    { adId: '910001', sellerId: 'vip_u1', title: 'Квартира 50 м² без торга', priceByn: 210000, priceUsd: 70000, areaSqm: 50, isVip: true },
    { adId: '910002', sellerId: 'vip_u2', title: 'Квартира 40 м² на гарантии', priceByn: 180000, priceUsd: 60000, areaSqm: 40 },
    { adId: '910003', sellerId: 'trusted_vip', title: 'Квартира от надёжного', priceByn: 240000, priceUsd: 80000, areaSqm: 50, isVip: true },
    { adId: '910004', sellerId: 'u_halva', title: 'Обычная 50 м²', priceByn: 150000, priceUsd: 50000, areaSqm: 50 },
  ]);
  cApi.renderNow();

  assert.equal(cVipMeta.classList.contains('kp-hidden-card'), true, 'hideVip hides meta.isVip card');
  assert.equal(cVipDom.classList.contains('kp-hidden-card'), true, 'hideVip hides DOM VIP marker card');
  assert.equal(cTrustedVip.classList.contains('kp-hidden-card'), false, 'hideVip respects trusted seller immunity');
  assert.equal(cHalva.classList.contains('kp-hidden-card'), false, 'hideVip ignores Halva badge');
  assert.equal(promoSlot.classList.contains('kp-hidden-promo-ad'), true, 'hideAds hides promo ad slot');

  // Metrics & stats bar on re.kufar.by (no duplicate .kp-metric-badge on apartment cards, .kp-stats-sqm in stats bar)
  assert.equal(cHalva.querySelector('.kp-metric-badge'), null, 're.kufar.by card does NOT render duplicate .kp-metric-badge');
  const readText = el => (el ? [el.textContent, ...el.children.map(readText)].filter(Boolean).join(' ') : '');
  const statsBar = document.getElementById('kp-price-stats-bar');
  const sqmChipText = readText(statsBar?.querySelector('.kp-stats-sqm'));
  assert(statsBar?.querySelector('.kp-stats-sqm') && sqmChipText.includes('$/м²'), `re.kufar.by stats bar renders .kp-stats-sqm chip, got: ${sqmChipText}`);

  // Disable hideAds, hideVip, showSubdomainMetrics
  cApi.applySettings({
    enabled: true,
    showSubdomainMetrics: false,
    trustedSellers: [{ id: 'trusted_vip', name: 'Надёжный VIP' }],
    unifiedFilters: true,
    filterProfiles: {
      general: { minusWords: [], plusWords: ['гарантия'], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false, hideAds: false, hideVip: false },
      auto: { minusWords: [], plusWords: [], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false, hideAds: false, hideVip: false },
      re: { minusWords: [], plusWords: [], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false, hideAds: false, hideVip: false },
    },
  });
  cApi.renderNow();

  assert.equal(promoSlot.classList.contains('kp-hidden-promo-ad'), false, 'hideAds=false restores promo ad slot');
  assert.equal(cVipDom.classList.contains('kp-hidden-card'), false, 'hideVip=false restores VIP card');
  assert.equal(cHalva.querySelector('.kp-metric-badge'), null, 'showSubdomainMetrics=false removes .kp-metric-badge');
  assert.equal(cApi.evaluateCardPlusWords('910002', cVipDom).matched, true, 'plusWords matches Russian stemmed word (гарантия -> на гарантии)');
  assert.equal(cVipDom.classList.contains('kp-plus-card'), true, 'plusWords adds .kp-plus-card');
  assert(cVipDom.querySelector('.kp-plus-badge'), 'plusWords renders .kp-plus-badge');

  // Detail page /item/ photo search widget
  grid.remove();
  currentHref = 'https://www.kufar.by/item/910099';
  const mainEl = new MockElement('MAIN');
  const imgEl = new MockElement('IMG');
  imgEl.setAttribute('src', 'https://rms.kufar.by/v1/gallery/test_photo.jpg');
  mainEl.appendChild(imgEl);
  document.body.appendChild(mainEl);
  const h1Item = new MockElement('H1');
  h1Item.textContent = 'Тест лот';
  const sellerLinkItem = new MockElement('A');
  sellerLinkItem.setAttribute('href', 'https://www.kufar.by/user/photo_seller');
  document.body.appendChild(h1Item);
  document.body.appendChild(sellerLinkItem);
  cApi.renderNow();

  // Photo search button is now rendered inside #kp-item-market-widget (.kp-imw-head) by market_eval_ui.js
  assert.equal(document.getElementById('kp-photo-search-wrap'), null, 'no #kp-photo-search-wrap dropdown');
  assert.equal(document.querySelector('.kp-photo-search-menu'), null, 'no .kp-photo-search-menu dropdown');
  const meJsPhoto = fs.readFileSync(path.join(root, 'src', 'market_eval_ui.js'), 'utf8');
  assert(meJsPhoto.includes('kp-photo-search-btn') && meJsPhoto.includes('lens.google.com/uploadbyurl'), 'market_eval_ui.js renders direct Google Lens #kp-photo-search-btn in widget head');

  const contentCssV26 = fs.readFileSync(path.join(root, 'src', 'content.css'), 'utf8');
  const metricCssMatch = contentCssV26.match(/\[data-kp-card="1"\]\s*>\s*\.kp-metric-badge\s*\{[^}]*\}/);
  assert(metricCssMatch && /position:\s*static\s*!important/.test(metricCssMatch[0]), 'content.css positions .kp-metric-badge statically');

  // 4. storage.js sync (da, vp, pw, sm) + mergeBackup + 7 new popup.html IDs + 0 innerHTML
  const envV26 = createBrowserEnv({ loadShared: true });
  await envV26.storage.save({
    enabled: true,
    showSubdomainMetrics: false,
    blockedSellers: [{ id: 'u1', name: 'A', nameSource: 'manual' }],
    filterProfiles: {
      general: { minusWords: [], plusWords: ['гарантия'], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false, hideAds: true, hideVip: true },
      auto: { minusWords: [], plusWords: [], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false, hideAds: false, hideVip: false },
      re: { minusWords: [], plusWords: [], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false, hideAds: false, hideVip: false },
    },
  });
  assertSyncQuotaValid(envV26.syncData);
  const syncV26Str = Object.entries(envV26.syncData).filter(([k]) => k.startsWith('kpSync_')).map(([, v]) => v).join('');
  assert(syncV26Str.includes("'da'") && syncV26Str.includes("'vp'") && syncV26Str.includes("'pw'") && syncV26Str.includes("'sm'"), 'sync includes compact v2.6.0 keys (da, vp, pw, sm)');
  const loadedV26 = await createBrowserEnv({ sync: envV26.syncData, loadShared: true }).storage.load();
  assert.equal(loadedV26.showSubdomainMetrics, false);
  assert.equal(loadedV26.filterProfiles.general.hideAds, true);
  assert.equal(loadedV26.filterProfiles.general.hideVip, true);
  assert.deepEqual([...loadedV26.filterProfiles.general.plusWords], ['гарантия']);

  const mergedV26 = envV26.storage.mergeBackup(
    { blockedSellers: [], filterProfiles: { general: { minusWords: [], plusWords: [], hideAds: false, hideVip: false } }, showSubdomainMetrics: true },
    loadedV26
  );
  assert.equal(mergedV26.settings.filterProfiles.general.hideAds, true, 'mergeBackup preserves hideAds');
  assert.equal(mergedV26.settings.filterProfiles.general.hideVip, true, 'mergeBackup preserves hideVip');
  assert.deepEqual([...mergedV26.settings.filterProfiles.general.plusWords], ['гарантия'], 'mergeBackup preserves plusWords');

  const v26Ids = ['filterHideAds', 'filterHideVip', 'filterPlusInput', 'filterPlusAddBtn', 'filterPlusChips', 'showMarketAnalytics', 'snapshotLensLink'];
  for (const dir of [distChrome, distFirefox]) {
    const html = fs.readFileSync(path.join(dir, 'popup', 'popup.html'), 'utf8');
    for (const id of v26Ids) {
      assert(html.includes(`id="${id}"`), `${path.basename(dir)} popup.html contains #${id}`);
    }
  }
  for (const rel of ['popup/popup.js', 'panel.js', 'content.js']) {
    const src = fs.readFileSync(path.join(root, 'src', rel), 'utf8');
    assert(!/\binnerHTML\b/.test(src), `${rel} has 0 innerHTML`);
  }

  console.log('PASS: v2.6.0 features (hideVip, hideAds, photo search, re/auto metrics, plusWords, sync/backup, 7 UI IDs).');
}

async function verifyAuditV26Fixes() {
  // 1. P0 manifests (Chrome + Firefox)
  const ffRaw = fs.readFileSync(path.join(distFirefox, 'manifest.json'), 'utf8');
  assert(!ffRaw.includes('@example.org'), 'Firefox manifest has no @example.org');
  const ffManifest = JSON.parse(ffRaw);
  assert.equal(ffManifest.browser_specific_settings?.gecko?.id, 'kufar-plus@kufarplus.addon');
  assert(
    Array.isArray(ffManifest.browser_specific_settings?.gecko?.data_collection_permissions?.required) &&
      ffManifest.browser_specific_settings.gecko.data_collection_permissions.required.includes('none'),
    'Firefox manifest declares data_collection_permissions.required = ["none"]'
  );
  assert.deepStrictEqual(ffManifest.background?.scripts, ['storage.js', 'shared.js', 'snapshots_db.js', 'kufar_api.js', 'deal_scorer.js', 'multisearch/multisearch_store.js', 'background.js']);

  const chManifest = JSON.parse(fs.readFileSync(path.join(distChrome, 'manifest.json'), 'utf8'));
  assert.equal(chManifest.web_accessible_resources?.[0]?.use_dynamic_url, true, 'Chrome web_accessible_resources[0].use_dynamic_url === true');
  assert.deepStrictEqual(
    chManifest.web_accessible_resources?.[0]?.resources,
    ['popup/popup.html'],
    'Chrome web_accessible_resources[0].resources exposes only popup/popup.html'
  );
  assert(!chManifest.web_accessible_resources?.[0]?.resources?.includes('price_tracker.js'), 'price_tracker.js excluded from web_accessible_resources');
  assert.equal(chManifest.name, 'Kufar+ — фильтры, ЧС, цены и мультипоиск');
  assert.equal(new Set(chManifest.host_permissions || []).size, (chManifest.host_permissions || []).length, 'Chrome host_permissions has no duplicates');

  // 2. P1 #4 + P2 #10/#11b: snapshots_db.js imageUrl validation, listSnapshotsAndSummary, mergePriceHistory
  const indexedDB = createIndexedDbMock();
  const dbSb = {
    indexedDB,
    URL,
    Date,
    Math,
    Map,
    Set,
    Array,
    Object,
    JSON,
    console,
    globalThis: null,
  };
  dbSb.globalThis = dbSb;
  vm.runInNewContext(fs.readFileSync(path.join(root, 'src', 'snapshots_db.js'), 'utf8'), dbSb);
  const DB = dbSb.KufarSnapshotsDB;

  const s1 = await DB.saveSnapshot({ adId: '880001', title: 'Фото', imageUrl: 'https://rms.kufar.by/v1/gallery/a.jpg', priceByn: 500 });
  assert.equal(s1.imageUrl, 'https://rms.kufar.by/v1/gallery/a.jpg', 'saveSnapshot keeps valid https kufar.by imageUrl');
  const s2 = await DB.saveSnapshot({ adId: '880002', title: 'Чужое', imageUrl: 'https://evil.example/x.jpg', priceByn: 300 });
  assert.equal(s2.imageUrl, '', 'saveSnapshot drops foreign imageUrl');

  const summaryRes = await DB.listSnapshotsAndSummary();
  assert.equal(summaryRes.totalCount, 2, 'listSnapshotsAndSummary returns totalCount');
  assert(Array.isArray(summaryRes.items) && summaryRes.items.length === 2, 'listSnapshotsAndSummary returns items');
  assert(Array.isArray(summaryRes.folders) && Array.isArray(summaryRes.tags), 'listSnapshotsAndSummary returns folders and tags');

  const updSnap = await DB.markSnapshotStatus('880001', 'active', { priceByn: 450, checkedAt: Date.now() + 1000 });
  assert.equal(updSnap.priceHistory.length, 2, 'markSnapshotStatus updates priceHistory via mergePriceHistory');
  assert.equal(updSnap.priceHistory[1].price, 450);

  // 3. P1 #5: background.js fallbackSaveMinusWordToLocal preserves plusWords/hideAds/hideVip and increments kpSyncRev
  const bgLocal = createStorageArea({
    settings: {
      enabled: true,
      unifiedFilters: true,
      filterProfiles: {
        general: { minusWords: [], plusWords: ['гарантия'], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false, hideAds: true, hideVip: true },
        auto: { minusWords: [], plusWords: [], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false, hideAds: false, hideVip: false },
        re: { minusWords: [], plusWords: [], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false, hideAds: false, hideVip: false },
      },
    },
    kpSyncRev: 5,
  }, { enforceSyncQuota: false });
  const bgSync = createStorageArea({});
  let cmClickHandler = null;
  const bgSb = {
    chrome: {
      runtime: { id: 'ext', lastError: null, onMessage: { addListener() {} }, onInstalled: { addListener() {} }, onStartup: { addListener() {} } },
      storage: { local: bgLocal.area, sync: bgSync.area, onChanged: { addListener() {} } },
      contextMenus: { create() {}, removeAll(cb) { cb?.(); }, onClicked: { addListener(fn) { cmClickHandler = fn; } } },
      action: { onClicked: { addListener() {} } },
      tabs: { sendMessage: async () => { throw new Error('no tab'); } },
    },
    URL,
    Date,
    Math,
    Map,
    Set,
    Array,
    Object,
    JSON,
    setTimeout,
    clearTimeout,
    console,
    globalThis: null,
  };
  bgSb.globalThis = bgSb;
  vm.runInNewContext(fs.readFileSync(path.join(root, 'src', 'storage.js'), 'utf8'), bgSb);
  vm.runInNewContext(fs.readFileSync(path.join(root, 'src', 'shared.js'), 'utf8'), bgSb);
  vm.runInNewContext(fs.readFileSync(path.join(root, 'src', 'background.js'), 'utf8'), bgSb);

  assert(typeof cmClickHandler === 'function', 'background.js registered contextMenus.onClicked');
  await cmClickHandler({ menuItemId: 'kp-add-minus-word', selectionText: 'выкуп', pageUrl: 'https://www.kufar.by/l' }, { id: 1, url: 'https://www.kufar.by/l' });
  await new Promise(r => setTimeout(r, 40));

  const savedBgSettings = bgLocal.data.settings;
  assert(savedBgSettings.filterProfiles.general.minusWords.includes('выкуп'), 'fallbackSaveMinusWordToLocal adds minus word');
  assert.deepEqual([...savedBgSettings.filterProfiles.general.plusWords], ['гарантия'], 'fallbackSaveMinusWordToLocal preserves plusWords');
  assert.equal(savedBgSettings.filterProfiles.general.hideAds, true, 'fallbackSaveMinusWordToLocal preserves hideAds');
  assert.equal(savedBgSettings.filterProfiles.general.hideVip, true, 'fallbackSaveMinusWordToLocal preserves hideVip');
  assert(bgLocal.data.kpSyncRev > 5, 'fallbackSaveMinusWordToLocal increments kpSyncRev via KufarPlus.saveSettings');

  // 4. P1 #6: theme.js does not mutate html.style.colorScheme
  const themeSrc = fs.readFileSync(path.join(root, 'src', 'theme.js'), 'utf8');
  assert(!/\.style\.colorScheme\s*=/.test(themeSrc), 'theme.js does NOT mutate style.colorScheme');

  // 5. P1 #7/#8: price_tracker.js dirty flags (markSeen + flush writes ONLY kpSeenAdsV1)
  const ptDirtyStore = createStorageArea({}, { enforceSyncQuota: false });
  const setCalls = [];
  const ptDirtySb = {
    chrome: {
      runtime: { id: 'ext', lastError: null },
      storage: {
        local: {
          get: (k, cb) => ptDirtyStore.area.get(k, cb),
          set: (v, cb) => {
            setCalls.push(Object.keys(v));
            ptDirtyStore.area.set(v, () => cb?.());
          },
        },
      },
    },
    document: { visibilityState: 'visible', addEventListener() {} },
    addEventListener() {},
    Map, Set, Math, Date, setTimeout, clearTimeout, console,
    globalThis: null,
  };
  ptDirtySb.globalThis = ptDirtySb;
  vm.runInNewContext(fs.readFileSync(path.join(root, 'src', 'price_tracker.js'), 'utf8'), ptDirtySb);
  const ptDirty = ptDirtySb.KufarPriceTracker;
  await ptDirty.load();
  setCalls.length = 0;
  ptDirty.markSeen('770001');
  await ptDirty.flush();
  assert.deepStrictEqual(setCalls, [['kpSeenAdsV1']], 'markSeen + flush writes ONLY kpSeenAdsV1');

  // 6. P1 #9, P2 #12, P3 #13-#15 + Round 2: withSettingsLock (extension-only), panel.js, popup.js, content.js, theme.js
  assert.equal(typeof bgSb.KufarPlus.withSettingsLock, 'function', 'K.withSettingsLock is exported');
  for (const [proto, shouldLock] of [['chrome-extension:', true], ['moz-extension:', true], ['https:', false]]) {
    const lockNames = [];
    const lockSb = {
      chrome: { runtime: { id: 'ext', lastError: null }, storage: { local: bgLocal.area, sync: bgSync.area, onChanged: { addListener() {} } } },
      location: { protocol: proto, hostname: proto === 'https:' ? 'www.kufar.by' : 'ext' },
      navigator: {
        locks: {
          request(name, cb) {
            lockNames.push(name);
            return Promise.resolve().then(() => cb());
          },
        },
      },
      URL, Date, Math, Map, Set, Array, Object, JSON, setTimeout, clearTimeout, console, globalThis: null,
    };
    lockSb.globalThis = lockSb;
    vm.runInNewContext(fs.readFileSync(path.join(root, 'src', 'storage.js'), 'utf8'), lockSb);
    vm.runInNewContext(fs.readFileSync(path.join(root, 'src', 'shared.js'), 'utf8'), lockSb);
    assert.equal(await lockSb.KufarPlus.withSettingsLock(async () => 'ok'), 'ok');
    assert.deepStrictEqual(
      lockNames,
      shouldLock ? ['kp-settings'] : [],
      `withSettingsLock on ${proto} ${shouldLock ? 'uses' : 'skips'} navigator.locks.request`
    );
  }

  const envUrl = createBrowserEnv({ loadShared: true });
  const customHiddenUrl = 'https://auto.kufar.by/vi/minsk/cars/990001';
  await envUrl.storage.save({
    enabled: true,
    blockedSellers: [],
    hiddenAds: [{ adId: '990001', title: 'Audi', sellerId: 'u_a', hiddenAt: Date.now(), url: customHiddenUrl }],
  });
  assertSyncQuotaValid(envUrl.syncData);
  const loadedUrl = await createBrowserEnv({ sync: envUrl.syncData, loadShared: true }).storage.load();
  assert.equal(loadedUrl.hiddenAds[0]?.url, customHiddenUrl, 'hiddenAds custom url survives storage.sync');
  const mergedUrl = envUrl.storage.mergeBackup({ blockedSellers: [], hiddenAds: [] }, loadedUrl);
  assert.equal(mergedUrl.settings.hiddenAds[0]?.url, customHiddenUrl, 'mergeBackup preserves hiddenAds url');

  const popupJsSrc = fs.readFileSync(path.join(root, 'src', 'popup', 'popup.js'), 'utf8');
  assert(!/postMessage\s*\([^)]*['"]\*['"]\s*\)/.test(popupJsSrc), 'popup.js has no postMessage(..., "*")');
  assert(popupJsSrc.includes('function confirmSnapshotRemoval') && popupJsSrc.includes('function safeAdUrl'), 'popup.js defines confirmSnapshotRemoval and safeAdUrl');
  assert(popupJsSrc.includes("get('parentOrigin')") && popupJsSrc.includes('isKufarHostName'), 'popup.js trustedParentOrigin falls back to validated parentOrigin query param');
  assert(/'content\.js',\s*'panel\.js'/.test(popupJsSrc), 'popup.js connectToOpenTab injects panel.js after content.js');

  const panelJsSrc = fs.readFileSync(path.join(root, 'src', 'panel.js'), 'utf8');
  assert(panelJsSrc.includes('setIframeSrc') && panelJsSrc.includes('parentOrigin=') && panelJsSrc.includes('trustedPanelOrigin'), 'panel.js sets parentOrigin and tracks trustedPanelOrigin');
  assert(panelJsSrc.includes('chrome-extension://') && panelJsSrc.includes('moz-extension://') && panelJsSrc.includes('iframe?.contentWindow'), 'panel.js validates extension origin and iframe.contentWindow');

  const contentJsSrc = fs.readFileSync(path.join(root, 'src', 'content.js'), 'utf8');
  assert(contentJsSrc.includes('data-kp-hide-reason') && contentJsSrc.includes('kpHideReason'), 'content.js sets data-kp-hide-reason');
  assert(contentJsSrc.includes('kp-note-modal-title') && contentJsSrc.includes('aria-labelledby'), 'content.js modal has aria-labelledby="kp-note-modal-title"');
  assert(contentJsSrc.includes('characterData: true') && contentJsSrc.includes('invalidateCardCaches(mutatedCard)') && contentJsSrc.includes('pendingRoots.add(mutatedCard)'), 'content.js MutationObserver observes characterData and invalidates mutated card caches');

  assert(themeSrc.includes('applyIfThemeChanged') && themeSrc.includes('visibilitychange') && themeSrc.includes('popstate'), 'theme.js guards visibilitychange and popstate with applyIfThemeChanged');

  console.log('PASS: audit v2.6.0 fixes (manifests, snapshots_db, background syncRev, theme, dirty flags, locks, hiddenAds url, a11y, Round 2).');
}

async function verifyStep41ApiAndScorer() {
  const apiSb = {
    URL,
    URLSearchParams,
    AbortController,
    Response,
    Map,
    Set,
    Array,
    Object,
    JSON,
    Math,
    Date,
    setTimeout,
    clearTimeout,
    console,
    globalThis: null,
  };
  apiSb.globalThis = apiSb;
  vm.runInNewContext(fs.readFileSync(path.join(root, 'src', 'kufar_api.js'), 'utf8'), apiSb);
  const Api = apiSb.KufarPlusApi;

  const scorerSb = { Map, Set, Array, Object, Math, Date, JSON, console, globalThis: null };
  scorerSb.globalThis = scorerSb;
  vm.runInNewContext(fs.readFileSync(path.join(root, 'src', 'deal_scorer.js'), 'utf8'), scorerSb);
  const Scorer = scorerSb.KufarPlusDealScorer;

  // 1. kufar_api.js: normalizeAd, deduplicateAds, parseSearchUrl
  const normWww = Api.normalizeAd({
    ad_id: 710001,
    account_id: 'sel_1',
    subject: 'iPhone 15 Pro оригинал',
    price_byn: 250000,
    price_usd: 78000,
    paid_services: { halva: true, ribbons: [] },
    images: [{ path: '12/123456.jpg' }, { path: '12/123457.jpg' }],
    ad_parameters: [{ p: 'condition', v: '1', pl: 'Состояние', vl: 'Б/у' }],
  }, { subdomain: 'general' });
  assert.equal(normWww.priceByn, 2500);
  assert.equal(normWww.priceUsd, 780);
  assert.equal(normWww.condition, 'used');
  assert.equal(normWww.photosCount, 2);
  assert(normWww.imageUrl.startsWith('https://') && normWww.imageUrl.includes('kufar.by'));
  assert.equal(normWww.isVip, false, 'halva alone is not isVip');

  const normAuto = Api.normalizeAd({
    ad_id: 710002,
    account_id: 'sel_2',
    subject: 'Mazda 6',
    price_byn: 4500000,
    paid_services: { ribbons: ['VIP'] },
    ad_parameters: [
      { p: 'size', v: 95 },
      { p: 'regdate', v: 2019 },
      { p: 'mileage', v: 110000 },
    ],
  }, { subdomain: 'auto' });
  assert.equal(normAuto.areaSqm, null, 'size on auto does NOT produce areaSqm');
  assert.equal(normAuto.carYear, 2019);
  assert.equal(normAuto.mileageKm, 110000);
  assert.equal(normAuto.isVip, true);

  const normRe = Api.normalizeAd({
    ad_id: 710003,
    account_id: 'sel_3',
    subject: '2-комн. квартира',
    price_byn: 0,
    price_usd: 7000000,
    ad_parameters: [{ p: 'size', v: 55 }],
  }, { subdomain: 're' });
  assert.equal(normRe.areaSqm, 55);
  assert.equal(normRe.isNegotiable, false, 'has valid priceUsd -> not negotiable');
  const normNeg = Api.normalizeAd({ ad_id: 710004, account_id: 'sel_4', subject: 'Договорная', price_byn: 0 });
  assert.equal(normNeg.isNegotiable, true, '0 BYN without USD -> isNegotiable');

  const deduped = Api.deduplicateAds([normWww, { ...normWww }, normAuto]);
  assert.equal(deduped.length, 2, 'deduplicateAds removes duplicates by adId');

  const badUrl = Api.parseSearchUrl('https://evil.example/l?query=iphone');
  assert.equal(badUrl.ok, false);
  assert.equal(badUrl.code, 'INVALID_URL');
  const parsedSearch = Api.parseSearchUrl('https://www.kufar.by/l?query=iphone&sort=prc.a', { stripPriceSort: true });
  assert.equal(parsedSearch.ok, true);
  assert.equal(parsedSearch.params.sort, 'lst.d', 'stripPriceSort resets prc.a to lst.d');

  // 2. createClient: rate-limit sleepFn (300-450ms), 10-min TTL cache, cancelRequest, 429 RATE_LIMITED, 403/HTML CAPTCHA, SEO __NEXT_DATA__
  let nowMs = 1_000_000;
  const sleeps = [];
  let fetchCount = 0;
  const client = Api.createClient({
    nowFn: () => nowMs,
    sleepFn: async ms => { sleeps.push(ms); },
    fetchFn: async (url) => {
      fetchCount += 1;
      if (url.includes('trigger429')) {
        return new Response('rate limited', { status: 429, headers: { 'content-type': 'text/plain', 'retry-after': '12' } });
      }
      if (url.includes('triggerCaptcha')) {
        return new Response('<html>Подозрительная активность captcha</html>', { status: 403, headers: { 'content-type': 'text/html' } });
      }
      if (url.startsWith('https://www.kufar.by/l/r~minsk/telefony')) {
        const nextJson = JSON.stringify({
          props: {
            initialState: {
              listing: {
                ads: [
                  { ad_id: 720001, account_id: 's_seo', subject: 'iPhone SEO', price_byn: 180000 },
                ],
                pagination: { pages: [{ label: 'next', token: 'tok2' }] },
              },
            },
          },
        });
        return new Response(`<script id="__NEXT_DATA__" type="application/json">${nextJson}</script>`, {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      }
      const isPage2 = url.includes('cursor=c2');
      return new Response(JSON.stringify({
        ads: [
          {
            ad_id: isPage2 ? 730002 : 730001,
            account_id: 's_api',
            subject: isPage2 ? 'Лот 2' : 'Лот 1',
            price_byn: isPage2 ? 120000 : 100000,
          },
        ],
        pagination: isPage2 ? { pages: [] } : { pages: [{ label: 'next', token: 'c2' }] },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });

  const res2Pages = await client.search('https://www.kufar.by/l?query=iphone', { pages: 2, stripPriceSort: true });
  assert.equal(res2Pages.ok, true);
  assert.equal(res2Pages.items.length, 2);
  assert(sleeps.length >= 1 && sleeps.every(ms => ms >= 300 && ms <= 450), `rate-limit sleep in 300-450ms, got: ${sleeps}`);

  const countBeforeCache = fetchCount;
  const resCached = await client.search('https://www.kufar.by/l?query=iphone', { pages: 2, stripPriceSort: true });
  assert.equal(resCached.ok, true);
  assert.equal(fetchCount, countBeforeCache, '10-min TTL cache avoids network fetch');

  nowMs += 601_000;
  const resExpired = await client.search('https://www.kufar.by/l?query=iphone', { pages: 1, stripPriceSort: true });
  assert.equal(resExpired.ok, true);
  assert(fetchCount > countBeforeCache, 'expired TTL triggers fresh fetch');

  const res429 = await client.search('https://www.kufar.by/l?query=trigger429', { pages: 1 });
  assert.equal(res429.ok, false);
  assert.equal(res429.code, 'RATE_LIMITED');

  const resCaptcha = await client.search('https://www.kufar.by/l?query=triggerCaptcha', { pages: 1 });
  assert.equal(resCaptcha.ok, false);
  assert.equal(resCaptcha.code, 'CAPTCHA');

  const resSeo = await client.search('https://www.kufar.by/l/r~minsk/telefony', { pages: 1 });
  assert.equal(resSeo.ok, true);
  assert.equal(resSeo.items[0]?.adId, '720001', 'SEO __NEXT_DATA__ fallback extracts 1st page ad');

  // AbortController / cancelRequest
  let sawAbortSignal = false;
  const abortClient = Api.createClient({
    sleepFn: async () => {},
    fetchFn: (_url, init) => new Promise((_res, rej) => {
      if (init?.signal?.aborted) { sawAbortSignal = true; rej(Object.assign(new Error('Aborted'), { name: 'AbortError' })); return; }
      init?.signal?.addEventListener?.('abort', () => {
        sawAbortSignal = true;
        rej(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      });
    }),
  });
  const pendingReq = abortClient.search('https://www.kufar.by/l?query=cancelme', { requestId: 'req_cancel_1', pages: 1 });
  setTimeout(() => abortClient.cancelRequest('req_cancel_1'), 10);
  const abortedRes = await pendingReq;
  assert.equal(abortedRes.ok, false);
  assert.equal(abortedRes.code, 'ABORTED');
  assert.equal(sawAbortSignal, true);

  // 3. deal_scorer.js: computeTrimmedMedian, buildMarketStats, pickBenchmark, scoreAd
  const tm = Scorer.computeTrimmedMedian([0, 1, 10, 950, 980, 1000, 1020, 1050, 1080, 1100, 1120, 99999], 5);
  assert.equal(tm.valid, true);
  assert.equal(tm.sampleSize, 10, 'ignores 0/1 BYN');
  assert(tm.median >= 980 && tm.median <= 1080, `10% trimmed median ignores extreme outliers (10, 99999), got: ${tm.median}`);

  const usedAds = Array.from({ length: 6 }, (_, i) => ({ adId: `u_${i}`, priceByn: 950 + i * 20, condition: 'used' }));
  const newAds = Array.from({ length: 3 }, (_, i) => ({ adId: `n_${i}`, priceByn: 1500 + i * 50, condition: 'new' }));
  const statsMixed = Scorer.buildMarketStats([...usedAds, ...newAds]);
  assert.equal(Scorer.pickBenchmark(statsMixed, 'used')?.basis, 'used', 'used >= 5 uses used benchmark');
  assert.equal(Scorer.pickBenchmark(statsMixed, 'new'), null, 'new < 5 and all < 10 returns null');

  const tenAllAds = Array.from({ length: 10 }, (_, i) => ({ adId: `a_${i}`, priceByn: 900 + i * 25, condition: 'unknown' }));
  const statsAll = Scorer.buildMarketStats(tenAllAds);
  assert.equal(Scorer.pickBenchmark(statsAll, 'new')?.basis, 'all', 'new < 5 falls back to all when all >= 10');

  const goodDeal = Scorer.scoreAd(
    { adId: 'd1', title: 'iPhone оригинал гарантия', priceByn: 780, photosCount: 6, condition: 'unknown', isCompany: false },
    statsAll,
    { priceDropPct: 10, isTrustedSeller: true, registeredAt: Date.now() - 800 * 86400000, now: Date.now() }
  );
  assert(goodDeal.score >= 8.0 && goodDeal.score <= 10.0, `good deal (-23%, trusted, photos, drop) scores high, got: ${goodDeal.score}`);
  assert.equal(goodDeal.suspicious, false);

  const trapDeal = Scorer.scoreAd(
    { adId: 'd2', title: 'iPhone дёшево', priceByn: 300, photosCount: 1 },
    statsAll
  );
  assert.equal(trapDeal.suspicious, true, 'diffPct < -50% sets suspicious: true');
  assert(trapDeal.score <= 4.5 && trapDeal.score >= 1.0, `trap deal capped <= 4.5, got: ${trapDeal.score}`);

  const freshTrap = Scorer.scoreAd(
    { adId: 'd3', title: 'iPhone срочно', priceByn: 650, photosCount: 0 },
    statsAll,
    { registeredAt: Date.now() - 15 * 86400000, now: Date.now() }
  );
  assert.equal(freshTrap.suspicious, true);
  assert(freshTrap.score <= 4.2, `fresh account (<90d) + diffPct <= -30% capped <= 4.2, got: ${freshTrap.score}`);

  const overPriced = Scorer.scoreAd({ adId: 'd4', title: 'iPhone копия реплика', priceByn: 1400, photosCount: 0 }, statsAll);
  assert(overPriced.score < 6.0, `overpriced + risk words penalizes below base 6.0, got: ${overPriced.score}`);

  const reLux = Scorer.scoreAd({ adId: 'd5', title: 'Квартира люкс', priceByn: 1000, photosCount: 5 }, statsAll, { subdomain: 're' });
  assert(!reLux.reasons.some(r => /копи|реплик|люкс/i.test(r)), 'lux ignored on re subdomain');

  console.log('PASS: Step 4.1 kufar_api.js + deal_scorer.js (client, queue, TTL cache, abort, 429/captcha, trimmed median, scorer).');
}

async function verifyStep42MarketEvalUI() {
  // 1. showDealScore: default true, compact sync sc: 0 without collision with ds (dimSeenAds), backup, popup.html & popup.js
  const envDef = createBrowserEnv({ loadShared: true });
  const loadedDef = await envDef.storage.load();
  assert.equal(loadedDef.showDealScore, true, 'showDealScore defaults to true');

  const envScFalse = createBrowserEnv({ loadShared: true });
  await envScFalse.storage.save({
    enabled: true,
    dimSeenAds: true,
    showDealScore: false,
    blockedSellers: [{ id: 'u1', name: 'A', nameSource: 'manual' }],
  });
  assertSyncQuotaValid(envScFalse.syncData);
  const syncScStr = Object.entries(envScFalse.syncData).filter(([k]) => k.startsWith('kpSync_')).map(([, v]) => v).join('');
  assert(syncScStr.includes("'sc'") && !syncScStr.includes("'ds'"), 'sync encodes showDealScore=false as sc:0 without colliding with ds (dimSeenAds)');

  const loadedScFalse = await createBrowserEnv({ sync: envScFalse.syncData, loadShared: true }).storage.load();
  assert.equal(loadedScFalse.showDealScore, false, 'showDealScore=false restored from sync');
  assert.equal(loadedScFalse.dimSeenAds, true, 'dimSeenAds stays true');

  const rawBackup = envScFalse.storage.exportBackup(loadedScFalse);
  const parsedBackup = envScFalse.storage.parseBackup(rawBackup);
  assert.equal(parsedBackup.settings.showDealScore, false, 'exportBackup/parseBackup preserves showDealScore');
  const mergedSc = envScFalse.storage.mergeBackup({ enabled: true, blockedSellers: [] }, parsedBackup.settings);
  assert.equal(mergedSc.settings.showDealScore, false, 'mergeBackup preserves showDealScore=false');

  for (const dir of [distChrome, distFirefox]) {
    const html = fs.readFileSync(path.join(dir, 'popup', 'popup.html'), 'utf8');
    assert(html.includes('id="showMarketAnalytics"'), `${path.basename(dir)} popup.html contains #showMarketAnalytics`);
  }
  const popupJsSrc = fs.readFileSync(path.join(root, 'src', 'popup', 'popup.js'), 'utf8');
  assert(popupJsSrc.includes("'showMarketAnalytics'") && popupJsSrc.includes('showDealScore'), 'popup.js binds #showMarketAnalytics -> showDealScore');

  // 2. page_interceptor.js: passive extraction of condition, photosCount, categoryId, regionId
  const piSb = {
    __KP_TEST_EXPORT__: {},
    URL, Response, WeakMap, WeakSet, Map, Set, Array, Object, JSON, Math, Date, setTimeout, clearTimeout, console,
    XMLHttpRequest: function() {},
    fetch: async () => {},
    history: { pushState() {}, replaceState() {} },
    document: { readyState: 'loading', getElementById: () => null, querySelector: () => null, addEventListener: () => {} },
    location: { href: 'https://www.kufar.by/l', origin: 'https://www.kufar.by', hostname: 'www.kufar.by' },
    window: null,
    globalThis: null,
    addEventListener: () => {},
    postMessage: () => {},
  };
  piSb.window = piSb;
  piSb.globalThis = piSb;
  vm.runInNewContext(fs.readFileSync(path.join(root, 'src', 'page_interceptor.js'), 'utf8'), piSb);
  const piRecs = piSb.__KP_TEST_EXPORT__.extractRecordsFromPayload({
    ads: [
      {
        ad_id: 810001,
        account_id: 's_new',
        subject: 'Новый телефон',
        price_byn: 100000,
        category: '17010',
        region: 7,
        images: [{ path: '1/a.jpg' }, { path: '1/b.jpg' }, { path: '1/c.jpg' }],
        ad_parameters: [{ p: 'condition', v: '2', vl: 'Новое' }],
      },
      {
        ad_id: 810002,
        account_id: 's_used',
        subject: 'Б/у ноутбук',
        price_byn: 150000,
        category_id: 17020,
        region_id: '1',
        images: [{ path: '2/a.jpg' }],
        ad_parameters: [{ p: 'condition', v: '1', vl: 'Б/у' }],
      },
    ],
  });
  const piMap = new Map(piRecs.map(r => [r.adId, r]));
  assert.equal(piMap.get('810001')?.condition, 'new');
  assert.equal(piMap.get('810001')?.photosCount, 3);
  assert.equal(piMap.get('810001')?.categoryId, '17010');
  assert.equal(piMap.get('810001')?.regionId, '7');
  assert.equal(piMap.get('810002')?.condition, 'used');
  assert.equal(piMap.get('810002')?.photosCount, 1);
  assert.equal(piMap.get('810002')?.categoryId, '17020');
  assert.equal(piMap.get('810002')?.regionId, '1');

  // 3. market_eval_ui.js: isPriceSortedUrl, buildItemSearchQuery, computeScalePositionPct, kpMarketCacheV1 in storage.local, 0 storage.sync, 0 innerHTML
  const meSrc = fs.readFileSync(path.join(root, 'src', 'market_eval_ui.js'), 'utf8');
  const meCode = meSrc.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');
  assert(!/\bstorage\.sync\b/.test(meCode), 'market_eval_ui.js has 0 storage.sync references');
  assert(!/\binnerHTML\b|\bouterHTML\b|\binsertAdjacentHTML\b/.test(meCode), 'market_eval_ui.js has 0 innerHTML');

  const localStoreMe = createStorageArea({}, { enforceSyncQuota: false });
  const meSb = {
    URL, URLSearchParams, Map, Set, Array, Object, JSON, Math, Date, setTimeout, clearTimeout, console,
    chrome: { runtime: { id: 'ext', sendMessage: async () => ({ ok: false }) }, storage: { local: localStoreMe.area } },
    globalThis: null,
  };
  meSb.globalThis = meSb;
  vm.runInNewContext(meSrc, meSb);
  const Me = meSb.KufarPlusMarketEvalUI;

  assert.equal(Me.CACHE_KEY, 'kpMarketCacheV1');
  assert.equal(Me.isPriceSortedUrl('https://www.kufar.by/l?query=iphone&sort=prc.a'), true);
  assert.equal(Me.isPriceSortedUrl('https://www.kufar.by/l?query=iphone&sort=prc.d'), true);
  assert.equal(Me.isPriceSortedUrl('https://www.kufar.by/l?query=iphone&sort=price_asc'), true);
  assert.equal(Me.isPriceSortedUrl('https://www.kufar.by/l?query=iphone&sort=price_desc'), true);
  assert.equal(Me.isPriceSortedUrl('https://www.kufar.by/l?query=iphone&sort=lst.d'), false);
  assert.equal(Me.isPriceSortedUrl('https://www.kufar.by/l?query=iphone'), false);

  const qClean = Me.buildItemSearchQuery('Срочно! iPhone 15 Pro 256GB торг Минск');
  assert(!/срочно|торг|минск/i.test(qClean) && /iPhone/i.test(qClean) && /15/.test(qClean), `clean item query keeps model and strips noise, got: "${qClean}"`);

  assert.equal(Me.computeScalePositionPct(0), 50, '0% diff -> 50% on scale');
  assert.equal(Me.computeScalePositionPct(-200), 4, 'extreme low clamped to 4%');
  assert.equal(Me.computeScalePositionPct(200), 96, 'extreme high clamped to 96%');

  // 4. content.css & content.js hooks
  const contentCss = fs.readFileSync(path.join(root, 'src', 'content.css'), 'utf8');
  for (const sel of ['.kp-score-badge', '#kp-score-tooltip', '#kp-item-market-widget', '.kp-imw-scale', '.kp-imw-scale-dot', '[data-kp-theme="dark"]']) {
    assert(contentCss.includes(sel), `content.css includes ${sel}`);
  }
  const contentJs = fs.readFileSync(path.join(root, 'src', 'content.js'), 'utf8');
  assert(contentJs.includes('KufarPlusMarketEvalUI') && contentJs.includes('onRouteChange'), 'content.js integrates KufarPlusMarketEvalUI hooks');

  console.log('PASS: Step 4.2 market_eval_ui.js (showDealScore sc:0, interceptor meta, query/scale/sort helpers, CSS, hooks).');
}

async function verifyStep43MultisearchAndV270() {
  // 1. multisearch_store.js: MAX_SOURCES=5, no duplicates, SSRF URL validation, extractSourceLabelFromUrl, presets CRUD, 0 storage.sync
  const storeSrc = fs.readFileSync(path.join(root, 'src', 'multisearch', 'multisearch_store.js'), 'utf8');
  assert(!/\bstorage\.sync\b/.test(storeSrc), 'multisearch_store.js has 0 storage.sync references');
  const msLocal = createStorageArea({}, { enforceSyncQuota: false });
  const storeSb = {
    URL, URLSearchParams, Map, Set, Array, Object, JSON, Math, Date, console,
    chrome: { runtime: { id: 'ext', lastError: null }, storage: { local: msLocal.area } },
    globalThis: null,
  };
  storeSb.globalThis = storeSb;
  vm.runInNewContext(storeSrc, storeSb);
  const Store = storeSb.KufarPlusMultisearchStore;

  assert.equal(Store.STORAGE_KEY, 'kpMultisearchPresetsV1');
  assert.equal(Store.MAX_SOURCES, 5);
  assert(Store.extractSourceLabelFromUrl('https://www.kufar.by/l?query=iphone').length > 0);
  assert(Store.extractSourceLabelFromUrl('https://auto.kufar.by/l/cars?bra=bmw').length > 0);
  assert(Store.extractSourceLabelFromUrl('https://re.kufar.by/l/minsk/kvartiry').length > 0);

  let st = Store.normalizeStore({});
  assert.equal(st.presets.length, 1, 'normalizeStore creates at least 1 default preset');
  const pId = st.activePresetId;

  // Reject unsafe URLs (SSRF / non-https / javascript:)
  for (const bad of ['http://www.kufar.by/l?query=a', 'https://evil.example/l?query=a', 'javascript:alert(1)']) {
    const rBad = Store.addSourceToPreset(st, pId, { type: 'url', value: bad });
    assert.equal(rBad.ok, false, `rejects unsafe URL: ${bad}`);
  }
  const rGoodUrl = Store.addSourceToPreset(st, pId, { type: 'url', value: 'https://www.kufar.by/l?query=iphone' });
  assert.equal(rGoodUrl.ok, true);
  st = rGoodUrl.store;

  // Reject duplicate
  const rDup = Store.addSourceToPreset(st, pId, { type: 'url', value: 'https://www.kufar.by/l?query=iphone' });
  assert.equal(rDup.duplicate, true, 'detects duplicate URL source');
  assert.equal(Store.getActivePreset(rDup.store).sources.length, 1);

  // Fill up to 5 sources, reject 6th
  for (const kw of ['macbook', 'ipad', 'airpods', 'watch']) {
    const r = Store.addSourceToPreset(st, pId, { type: 'keyword', value: kw });
    assert.equal(r.ok, true, `adds keyword ${kw}`);
    st = r.store;
  }
  assert.equal(Store.getActivePreset(st).sources.length, 5);
  const r6 = Store.addSourceToPreset(st, pId, { type: 'keyword', value: 'sixth' });
  assert.equal(r6.full, true, '6th source rejected (MAX_SOURCES=5)');
  assert.equal(Store.getActivePreset(r6.store).sources.length, 5);

  // Presets CRUD: create, rename, delete (min 1 preset remains)
  const rNew = Store.createPreset(st, 'Ноутбуки');
  assert.equal(rNew.ok, true);
  st = rNew.store;
  assert.equal(st.presets.length, 2);
  const p2 = st.activePresetId;
  st = Store.renamePreset(st, p2, 'Apple Ноутбуки').store;
  assert.equal(Store.getActivePreset(st).name, 'Apple Ноутбуки');
  st = Store.deletePreset(st, p2).store;
  assert.equal(st.presets.length, 1);
  const rDelLast = Store.deletePreset(st, st.presets[0].id);
  assert.equal(rDelLast.clearedLast, true, 'min 1 preset remains');
  assert.equal(rDelLast.store.presets.length, 1);

  // 2. multisearch.js: buildKeywordParams, mergeAndDeduplicateResults, filterAndScoreItems, sortResultItems
  const msSrc = fs.readFileSync(path.join(root, 'src', 'multisearch', 'multisearch.js'), 'utf8');
  const msSb = {
    URL, URLSearchParams, Map, Set, Array, Object, JSON, Math, Date, console,
    chrome: { runtime: { id: 'ext', sendMessage: async () => ({ ok: false }) }, storage: { local: msLocal.area } },
    globalThis: null,
  };
  msSb.globalThis = msSb;
  vm.runInNewContext(fs.readFileSync(path.join(root, 'src', 'storage.js'), 'utf8'), msSb);
  vm.runInNewContext(fs.readFileSync(path.join(root, 'src', 'shared.js'), 'utf8'), msSb);
  vm.runInNewContext(fs.readFileSync(path.join(root, 'src', 'deal_scorer.js'), 'utf8'), msSb);
  vm.runInNewContext(msSrc, msSb);
  const Ms = msSb.KufarPlusMultisearch;

  const kwParams = Ms.buildKeywordParams({ type: 'keyword', value: 'iphone 15' }, { region: '7', priceMin: 500, priceMax: 3000, condition: 'used' });
  assert.equal(kwParams.query, 'iphone 15');
  assert.equal(kwParams.rgn, '7');
  assert.equal(kwParams.prc, 'r:50000,300000');
  assert.equal(kwParams.cnd, '1');

  const mergedRes = Ms.mergeAndDeduplicateResults([
    {
      sourceId: 'src1',
      label: 'iPhone',
      colorIdx: 0,
      items: [
        { adId: '101', sellerId: 's_ok', title: 'iPhone 15 оригинал', priceByn: 1900, photosCount: 5, publishedAt: 200 },
        { adId: '102', sellerId: 's_blk', title: 'iPhone 15 чехол', priceByn: 50, photosCount: 2, publishedAt: 300 },
        { adId: '103', sellerId: 's_tru', title: 'iPhone 15 выкуп', priceByn: 2100, photosCount: 4, publishedAt: 400 },
        { adId: '104', sellerId: 's_vip', title: 'iPhone 15 VIP', priceByn: 2200, isVip: true, photosCount: 3, publishedAt: 100 },
      ],
    },
    {
      sourceId: 'src2',
      label: 'Apple',
      colorIdx: 1,
      items: [
        { adId: '101', sellerId: 's_ok', title: 'iPhone 15 оригинал', priceByn: 1900, photosCount: 5, publishedAt: 200 },
        { adId: '105', sellerId: 's_ok2', title: 'iPhone 15 договорная', priceByn: 0, isNegotiable: true, photosCount: 1, publishedAt: 500 },
        { adId: '106', sellerId: 's_co', title: 'iPhone 15 магазин', priceByn: 2300, isCompany: true, photosCount: 5, publishedAt: 250 },
      ],
    },
  ]);
  assert.equal(mergedRes.length, 6, 'mergeAndDeduplicateResults deduplicates adId 101');
  assert.equal(mergedRes.find(x => x.adId === '101')?._sources?.length, 2, 'adId 101 preserves chips of both sources');

  const benchItems = Array.from({ length: 10 }, (_, i) => ({
    adId: `b_${i}`,
    sellerId: `sb_${i}`,
    title: 'iPhone 15',
    priceByn: 2000 + i * 50,
    photosCount: 3,
    publishedAt: 10 + i,
    _sources: [{ sourceId: 'src1', label: 'iPhone', colorIdx: 0 }],
  }));
  const scoredRes = Ms.filterAndScoreItems(
    [...mergedRes, ...benchItems],
    {
      enabled: true,
      blockedSellers: [{ id: 's_blk', name: 'Blk' }],
      trustedSellers: [{ id: 's_tru', name: 'Tru' }],
      hiddenAds: [{ adId: '106' }],
      unifiedFilters: true,
      filterProfiles: {
        general: { minusWords: ['выкуп', 'чехол'], plusWords: ['оригинал'], hideZeroOneByn: true, hideNegotiable: true, hideCompanies: true, hideAds: false, hideVip: true },
        auto: { minusWords: [], plusWords: [], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false, hideAds: false, hideVip: false },
        re: { minusWords: [], plusWords: [], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false, hideAds: false, hideVip: false },
      },
    },
    { showHidden: false }
  );
  const scored = scoredRes.items;
  assert.equal(scoredRes.hiddenCount, 4, '4 items hidden (blocked, VIP, negotiable, hiddenAd)');
  const scoredIds = new Set(scored.map(x => x.ad.adId));
  assert.equal(scoredIds.has('101'), true, 'normal item kept');
  assert.equal(scoredIds.has('103'), true, 'trusted seller immune to minus-word выкуп');
  assert.equal(scoredIds.has('102'), false, 'blocked seller hidden');
  assert.equal(scoredIds.has('104'), false, 'VIP hidden');
  assert.equal(scoredIds.has('105'), false, 'negotiable hidden');
  assert.equal(scoredIds.has('106'), false, 'hiddenAd hidden');
  assert.equal(scored.find(x => x.ad.adId === '101')?.matchedPlusWord, 'оригинал', 'plusWord оригинал highlighted');
  assert(typeof scored.find(x => x.ad.adId === '101')?.evaluation?.score === 'number', 'deal_scorer computes score');

  const byPriceAsc = Ms.sortResultItems(scored, 'price_asc');
  assert(byPriceAsc[0].ad.priceByn <= byPriceAsc[byPriceAsc.length - 1].ad.priceByn, 'sort price_asc');
  const byPriceDesc = Ms.sortResultItems(scored, 'price_desc');
  assert(byPriceDesc[0].ad.priceByn >= byPriceDesc[byPriceAsc.length - 1].ad.priceByn, 'sort price_desc');
  const byNewest = Ms.sortResultItems(scored, 'newest');
  assert(byNewest[0].ad.publishedAt >= byNewest[byNewest.length - 1].ad.publishedAt, 'sort newest');
  const byDeal = Ms.sortResultItems(scored, 'deal_score');
  assert((byDeal[0].evaluation?.score ?? -1) >= (byDeal[byDeal.length - 1].evaluation?.score ?? -1), 'sort deal_score');

  // 3. kufar_api.js: startCursor + nextCursor & separate cache keys for different cursors
  let apiCalls = 0;
  const apiSb = {
    URL, URLSearchParams, AbortController, Response, Map, Set, Array, Object, JSON, Math, Date, setTimeout, clearTimeout, console,
    globalThis: null,
  };
  apiSb.globalThis = apiSb;
  vm.runInNewContext(fs.readFileSync(path.join(root, 'src', 'kufar_api.js'), 'utf8'), apiSb);
  const cursorClient = apiSb.KufarPlusApi.createClient({
    sleepFn: async () => {},
    fetchFn: async (url) => {
      apiCalls += 1;
      const u = new URL(url);
      const cur = u.searchParams.get('cursor') || '';
      return new Response(JSON.stringify({
        ads: [{ ad_id: cur === 'page2' ? 9902 : 9901, account_id: 's_c', subject: 'Item', price_byn: 10000 }],
        pagination: { pages: [{ label: 'next', token: cur === 'page2' ? 'page3' : 'page2' }] },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  const cRes1 = await cursorClient.search('https://www.kufar.by/l?query=test', { pages: 1, startCursor: '' });
  const cRes2 = await cursorClient.search('https://www.kufar.by/l?query=test', { pages: 1, startCursor: 'page2' });
  assert.equal(cRes1.nextCursor, 'page2');
  assert.equal(cRes2.nextCursor, 'page3');
  assert.equal(cRes2.items[0]?.adId, '9902');
  assert.equal(apiCalls, 2, 'different startCursor uses separate cache key');

  // 4. UI contract: #ms... IDs, #openMultisearchBtn, #kp-panel-multisearch, #kp-add-multisearch-btn, 0 inline JS, 0 unsafe DOM/eval
  const msHtml = fs.readFileSync(path.join(root, 'src', 'multisearch', 'multisearch.html'), 'utf8');
  assert(!/<script(?![^>]*\bsrc=)/i.test(msHtml), 'multisearch.html has 0 inline <script>');
  for (const m of msSrc.matchAll(/\$\(\s*['"](ms[A-Za-z0-9_]+)['"]\s*\)/g)) {
    assert(msHtml.includes(`id="${m[1]}"`), `multisearch.html contains #${m[1]} referenced by multisearch.js`);
  }
  const popupHtml = fs.readFileSync(path.join(root, 'src', 'popup', 'popup.html'), 'utf8');
  const popupJs = fs.readFileSync(path.join(root, 'src', 'popup', 'popup.js'), 'utf8');
  assert(popupHtml.includes('id="openMultisearchBtn"') && popupJs.includes('openMultisearchBtn'), 'popup has #openMultisearchBtn');
  const panelJs = fs.readFileSync(path.join(root, 'src', 'panel.js'), 'utf8');
  assert(panelJs.includes('kp-panel-multisearch'), 'panel.js has #kp-panel-multisearch');
  const meJs = fs.readFileSync(path.join(root, 'src', 'market_eval_ui.js'), 'utf8');
  const contentCss = fs.readFileSync(path.join(root, 'src', 'content.css'), 'utf8');
  assert(meJs.includes('kp-add-multisearch-btn') && contentCss.includes('#kp-add-multisearch-btn'), 'market_eval_ui.js & content.css have #kp-add-multisearch-btn');

  const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]
  );
  const unsafeRe = /\binnerHTML\b|\bouterHTML\b|\binsertAdjacentHTML\b|\beval\s*\(|\bnew\s+Function\s*\(/;
  for (const jf of walk(path.join(root, 'src')).filter(f => f.endsWith('.js'))) {
    assert(!unsafeRe.test(fs.readFileSync(jf, 'utf8')), `0 forbidden DOM/eval pattern in ${path.relative(root, jf)}`);
  }

  console.log('PASS: Step 4.3 Multisearch & v2.7.0 (store, filters/scoring, sort, startCursor/nextCursor, UI contract, 0 unsafe DOM).');
}

async function verifyAuditV27Fixes() {
  // 1. Manifests Chrome & Firefox: name <= 45, description <= 132, no activeTab
  for (const dir of [distChrome, distFirefox]) {
    const m = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    assert(m.name.length <= 45, `${path.basename(dir)} name <= 45 chars (${m.name.length})`);
    assert(m.description.length <= 132, `${path.basename(dir)} description <= 132 chars (${m.description.length})`);
    assert(!(m.permissions || []).includes('activeTab'), `${path.basename(dir)} has no activeTab`);
  }

  // 2. kufar_api.js: extractSsrSearchPage (ignores Adfox node.params p1/p2), parseSearchUrl strips /s~prc.a, resolvedParams + filterOverrides, blocks empty API call, sellerName in normalizeAd
  const apiSb = {
    URL, URLSearchParams, AbortController, Response, Map, Set, Array, Object, JSON, Math, Date, setTimeout, clearTimeout, console,
    globalThis: null,
  };
  apiSb.globalThis = apiSb;
  vm.runInNewContext(fs.readFileSync(path.join(root, 'src', 'kufar_api.js'), 'utf8'), apiSb);
  const Api = apiSb.KufarPlusApi;

  const ssrHtml = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
    props: {
      pageProps: {
        adfox: { params: { p1: 'adfox_1', p2: 'adfox_2' } },
      },
      initialState: {
        listing: {
          query: { cat: '17010', rgn: '7' },
          ads: [{ ad_id: 880001, account_id: 's_nm', company_name: 'ТехноМир', subject: 'MacBook', price_byn: 300000 }],
          pagination: { pages: [{ label: 'next', token: 'tok_ssr' }] },
        },
      },
    },
  })}</script>`;
  const ssrRes = Api.extractSsrSearchPage(ssrHtml, 'general');
  assert.equal(ssrRes.inferredParams?.cat, '17010', 'extractSsrSearchPage reads cat from listing.query');
  assert.equal(ssrRes.inferredParams?.rgn, '7', 'extractSsrSearchPage reads rgn from listing.query');
  assert.equal(ssrRes.inferredParams?.p1, undefined, 'extractSsrSearchPage ignores Adfox p1');
  assert.equal(ssrRes.inferredParams?.p2, undefined, 'extractSsrSearchPage ignores Adfox p2');

  const normSeller = Api.normalizeAd({ ad_id: 880002, account_id: 's_1', seller_name: 'Иван', subject: 'Лот', price_byn: 5000 });
  assert.equal(normSeller.sellerName, 'Иван', 'normalizeAd extracts sellerName');

  const parsedStripped = Api.parseSearchUrl('https://www.kufar.by/l/r~minsk/telefony/s~prc.a', { stripPriceSort: true });
  assert.equal(parsedStripped.ok, true);
  assert(!String(parsedStripped.ssrUrl || '').includes('s~prc.a'), 'stripPriceSort removes /s~prc.a from ssrUrl');

  // Empty params on p >= 1 blocked without network call, resolvedParams + filterOverrides passed
  let calledUrls = [];
  const apiClient = Api.createClient({
    sleepFn: async () => {},
    fetchFn: async (url) => {
      calledUrls.push(url);
      if (url.startsWith('https://www.kufar.by/l/r~minsk/telefony')) {
        return new Response(`<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
          props: { initialState: { listing: { ads: [{ ad_id: 880003, account_id: 's_seo', subject: 'Лот', price_byn: 10000 }], pagination: { pages: [{ label: 'next', token: 'tok_no_params' }] } } } },
        })}</script>`, { status: 200, headers: { 'content-type': 'text/html' } });
      }
      return new Response(JSON.stringify({ ads: [], pagination: { pages: [] } }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  const seoNoParamsRes = await apiClient.search(
    { url: 'https://www.kufar.by/l/r~minsk/telefony', filterOverrides: { rgn: '7' } },
    { pages: 2 }
  );
  assert.equal(seoNoParamsRes.items.length, 1);
  assert.equal(calledUrls.filter(u => u.includes('rendered-paginated')).length, 0, 'blocks API call on p >= 1 even with filterOverrides when SSR inferred no search params');
  assert.equal(seoNoParamsRes.nextCursor, null, 'unresolved SEO-URL returns nextCursor: null');
  assert.equal(seoNoParamsRes.hasMore, false, 'unresolved SEO-URL returns hasMore: false');
  assert.equal(seoNoParamsRes.resolvedParams?.rgn, undefined, 'filterOverrides do not leak into resolvedParams');

  calledUrls = [];
  const seoCursorRes = await apiClient.search('https://www.kufar.by/l/r~minsk/telefony', { pages: 1, startCursor: 'tok_no_params' });
  assert.equal(calledUrls.filter(u => u.includes('rendered-paginated')).length, 0, 'startCursor on unresolved SEO-URL makes 0 API calls');
  assert.equal(seoCursorRes.nextCursor, null);
  assert.equal(seoCursorRes.hasMore, false);

  calledUrls = [];
  await apiClient.search(
    { params: { query: 'iphone' }, filterOverrides: { rgn: '5', prc: 'r:10000,50000' } },
    { pages: 1 }
  );
  assert(calledUrls[0]?.includes('rgn=5') && calledUrls[0]?.includes('prc=r%3A10000%2C50000'), 'filterOverrides applied to API request');

  // 3. deal_scorer.js: iqrRatio > 4.0 gives no discount bonus
  const scorerSb = { Map, Set, Array, Object, Math, Date, JSON, console, globalThis: null };
  scorerSb.globalThis = scorerSb;
  vm.runInNewContext(fs.readFileSync(path.join(root, 'src', 'deal_scorer.js'), 'utf8'), scorerSb);
  const Scorer = scorerSb.KufarPlusDealScorer;
  const wideMarket = [
    ...Array.from({ length: 5 }, (_, i) => ({ adId: `w1_${i}`, priceByn: 100 + i * 10 })),
    ...Array.from({ length: 5 }, (_, i) => ({ adId: `w2_${i}`, priceByn: 1000 + i * 100 })),
  ];
  const wideStats = Scorer.buildMarketStats(wideMarket);
  assert(wideStats.all.iqrRatio > 4.0, `wide market has iqrRatio > 4.0 (${wideStats.all.iqrRatio})`);
  const wideEval = Scorer.scoreAd({ adId: 'w_test', title: 'Лот', priceByn: 120, photosCount: 3 }, wideStats);
  assert(!wideEval.reasons.some(r => /Выгодная цена/i.test(r)), 'no discount bonus when iqrRatio > 4.0');

  // 4. multisearch.js: no cross-source overallStats fallback, priceUsd filter/sort, region filter, trackPriceChanges=false, onUndo & matchMedia
  const msSrc = fs.readFileSync(path.join(root, 'src', 'multisearch', 'multisearch.js'), 'utf8');
  const msLocal = createStorageArea({}, { enforceSyncQuota: false });
  const msSb = {
    URL, URLSearchParams, Map, Set, Array, Object, JSON, Math, Date, console,
    chrome: { runtime: { id: 'ext', sendMessage: async () => ({ ok: false }) }, storage: { local: msLocal.area } },
    globalThis: null,
  };
  msSb.globalThis = msSb;
  vm.runInNewContext(fs.readFileSync(path.join(root, 'src', 'storage.js'), 'utf8'), msSb);
  vm.runInNewContext(fs.readFileSync(path.join(root, 'src', 'shared.js'), 'utf8'), msSb);
  vm.runInNewContext(fs.readFileSync(path.join(root, 'src', 'deal_scorer.js'), 'utf8'), msSb);
  vm.runInNewContext(msSrc, msSb);
  const Ms = msSb.KufarPlusMultisearch;

  const macbooks = Array.from({ length: 25 }, (_, i) => ({
    adId: `mac_${i}`, sellerId: `sm_${i}`, title: 'MacBook Pro', priceByn: 4000 + i * 50, regionId: '7',
    _sources: [{ sourceId: 'src_mac', label: 'MacBook', colorIdx: 0 }],
  }));
  const mice = Array.from({ length: 7 }, (_, i) => ({
    adId: `mouse_${i}`, sellerId: `smm_${i}`, title: 'Мышь Logitech', priceByn: 80 + i * 5, regionId: '7',
    _sources: [{ sourceId: 'src_mouse', label: 'Мышь', colorIdx: 1 }],
  }));
  const noCrossRes = Ms.filterAndScoreItems([...macbooks, ...mice], { enabled: true }, { showHidden: true });
  const mouseScored = noCrossRes.items.filter(x => x.ad.adId.startsWith('mouse_'));
  assert(mouseScored.every(x => x.evaluation === null), '7 mice next to 25 MacBooks get evaluation=null (no cross-source overallStats fallback)');

  const usdAndRegion = Ms.filterAndScoreItems(
    [
      { adId: 'u_in', sellerId: 'su1', title: 'Авто Минск', priceUsd: 10000, region: 'Минск', _sources: [{ sourceId: 's1', label: 'Auto', colorIdx: 0 }] },
      { adId: 'u_out', sellerId: 'su2', title: 'Авто Брест', priceUsd: 12000, region: 'Брест', _sources: [{ sourceId: 's1', label: 'Auto', colorIdx: 0 }] },
    ],
    { enabled: true },
    { filters: { region: '7', priceMin: 5000, priceMax: 15000 } }
  );
  assert.deepStrictEqual([...usdAndRegion.items.map(x => x.ad.adId)], ['u_in'], 'multisearch filters by priceUsd and region');
  assert(!msSrc.includes('overallStats'), 'multisearch.js has no overallStats cross-source fallback');
  assert(msSrc.includes('trackPriceChanges') && msSrc.includes('matchMedia') && msSrc.includes('deletePreset'), 'multisearch.js checks trackPriceChanges, matchMedia and deletePreset undo');

  // 5. market_eval_ui.js & content.js: buildItemSearchQuery keeps iPhone X / 3-комн., itemCacheKey includes regionId, scroll closes tooltip, isOwnMutation handles nodeType=3, compact & draft stats bar
  const meSrc = fs.readFileSync(path.join(root, 'src', 'market_eval_ui.js'), 'utf8');
  const meSb = { URL, URLSearchParams, Map, Set, Array, Object, JSON, Math, Date, setTimeout, clearTimeout, console, globalThis: null };
  meSb.globalThis = meSb;
  vm.runInNewContext(meSrc, meSb);
  const Me = meSb.KufarPlusMarketEvalUI;

  const qIphoneX = Me.buildItemSearchQuery('Продам iPhone X 64GB Минск срочно');
  assert(/iphone\s+x/i.test(qIphoneX), `buildItemSearchQuery keeps iPhone X, got: "${qIphoneX}"`);
  const qFlat = Me.buildItemSearchQuery('3-комн. квартира 72 м² Минск');
  assert(/3-комн/i.test(qFlat), `buildItemSearchQuery keeps 3-комн., got: "${qFlat}"`);
  assert.notEqual(
    Me.itemCacheKey('1', '17010', '7', 'iphone'),
    Me.itemCacheKey('1', '17010', '1', 'iphone'),
    'itemCacheKey differentiates regionId'
  );
  assert(meSrc.includes("addEventListener('scroll'") && meSrc.includes('closeTooltip'), 'market_eval_ui.js closes tooltip on scroll');

  const contentJs = fs.readFileSync(path.join(root, 'src', 'content.js'), 'utf8');
  assert(contentJs.includes('nodeType === 3') && contentJs.includes('isOwnMutation'), 'content.js isOwnMutation handles Text nodes (nodeType === 3)');
  assert(contentJs.includes('kp-stats-compact') && contentJs.includes('kp-stats-draft-median'), 'content.js supports compact & draft-median stats bar');

  console.log('PASS: Audit v2.7.0 fixes (manifests, kufar_api SSR/overrides, iqrRatio, multisearch isolation, market_eval_ui, content.js).');
}

async function verifyStep51RepostDetector() {
  const rdSrc = fs.readFileSync(path.join(root, 'src', 'repost_detector.js'), 'utf8');
  assert(!/\bfetch\s*\(|\bXMLHttpRequest\b|\bsendBeacon\b|\bstorage\.sync\b/.test(rdSrc), 'repost_detector.js has 0 network calls and 0 storage.sync');

  let nowMs = 1_750_000_000_000;
  const rdStore = createStorageArea({}, { enforceSyncQuota: false });
  const rdSb = {
    URL, Map, Set, Array, Object, JSON, Math, Date, setTimeout, clearTimeout, console,
    chrome: { runtime: { id: 'ext', lastError: null }, storage: { local: rdStore.area } },
    globalThis: null,
  };
  rdSb.globalThis = rdSb;
  vm.runInNewContext(rdSrc, rdSb);
  const RD = rdSb.KufarPlusRepostDetector;

  assert.equal(RD.STORAGE_KEY, 'kpRepostIndexV1');
  assert.equal(RD.MAX_RECORDS, 5000);
  assert.equal(RD.TTL_DAYS, 180);

  // 1. normalizeTitleForFingerprint & normalizeImagePath
  const tNorm = RD.normalizeTitleForFingerprint('Срочно! Колёса зимние 205/55 R16 торг цена снижена доставка');
  assert(!/срочно|торг|цена снижена|доставка/i.test(tNorm) && tNorm.includes('колеса'), `title normalized: "${tNorm}"`);
  const p1 = RD.normalizeImagePath('https://rms.kufar.by/v1/list_thumbs_2x/ad_photos/12/1234567890.jpg');
  const p2 = RD.normalizeImagePath('https://rms.kufar.by/v1/gallery/ad_photos/12/1234567890.jpg');
  assert(p1 && p1 === p2, `list_thumbs_2x and gallery normalize identically: ${p1}`);
  assert.equal(RD.normalizeImagePath('https://rms.kufar.by/a.jpg'), '', 'short path < 8 chars ignored');

  // 2. Shop false-positive guard & parallel listings age guard
  const det = RD.createDetector({
    nowFn: () => nowMs,
    storage: rdStore.area,
    maxRecords: 10,
    ttlDays: 30,
  });
  await det.load();

  // Shop with short generic title should NOT trigger repost after 25 hours
  det.observeAndDetect({ adId: '1001', sellerId: 'shop_1', isCompany: true, title: 'Шины зимние', priceByn: 300 });
  nowMs += 25 * 3600 * 1000;
  const shopShort = det.observeAndDetect({ adId: '1002', sellerId: 'shop_1', isCompany: true, title: 'Шины зимние', priceByn: 300 });
  assert.equal(shopShort, null, 'shop with short generic title does not false-positive');

  // Shop with specific long title (>=22 chars, >=4 words) DOES trigger after >= 20h
  det.observeAndDetect({ adId: '1003', sellerId: 'shop_1', isCompany: true, title: 'Комплект зимних шин Michelin Alpin 205 55 R16', priceByn: 900 });
  nowMs += 21 * 3600 * 1000;
  const shopSpecific = det.observeAndDetect({ adId: '1004', sellerId: 'shop_1', isCompany: true, title: 'Комплект зимних шин Michelin Alpin 205 55 R16', priceByn: 850 });
  assert.equal(shopSpecific?.isRepost, true, 'shop with specific long title triggers repost');

  // Private seller parallel listings: < 20h by title and < 2h by image do NOT trigger
  det.observeAndDetect({ adId: '2001', sellerId: 'priv_1', title: 'Велосипед горный Trek', imageUrl: 'https://rms.kufar.by/v1/gallery/12/unique_bike_999.jpg', priceByn: 700 });
  nowMs += 1 * 3600 * 1000;
  const tooSoonImg = det.observeAndDetect({ adId: '2002', sellerId: 'priv_1', title: 'Велосипед горный Trek', imageUrl: 'https://rms.kufar.by/v1/list_thumbs_2x/12/unique_bike_999.jpg', priceByn: 700 });
  assert.equal(tooSoonImg, null, '< 2h by image does not trigger repost');

  nowMs += 2 * 3600 * 1000; // 3h total (>= 2h for image)
  const repostImg = det.observeAndDetect({ adId: '2003', sellerId: 'priv_1', title: 'Другой заголовок', imageUrl: 'https://rms.kufar.by/v1/gallery/12/unique_bike_999.jpg', priceByn: 620 });
  assert.equal(repostImg.isRepost, true, '>= 2h by image triggers repost');
  assert.equal(repostImg.firstPriceByn, 700);
  assert.equal(repostImg.priceDiffByn, -80);
  assert.equal(repostImg.repostCount, 1);
  assert(repostImg.badgeText.includes('Перевыложено') && repostImg.bannerText.includes('Перевыложено') && repostImg.tooltipText.length > 0);
  const jargonRe = /json|oauth|чанк|индекс|gzip|base64|\blru\b|\bindexeddb\b|\bblob\b|\burl\b|\bid\b/i;
  assert(!jargonRe.test(`${repostImg.badgeText} ${repostImg.bannerText} ${repostImg.tooltipText}`), 'repost texts free of tech jargon');

  // Repeat call on same adId keeps repostCount === 1
  const repeatSame = det.observeAndDetect({ adId: '2003', sellerId: 'priv_1', title: 'Другой заголовок', imageUrl: 'https://rms.kufar.by/v1/gallery/12/unique_bike_999.jpg', priceByn: 620 });
  assert.equal(repeatSame.isRepost, true);
  assert.equal(repeatSame.repostCount, 1, 'repeat call on same adId keeps repostCount === 1');

  // 3. seedFromSnapshots detects repost of previously saved snapshot
  const snapSeedCount = det.seedFromSnapshots([
    { adId: '3001', sellerId: 'priv_snap', title: 'Синтезатор Yamaha PSR E373', priceByn: 800, savedAt: nowMs - 5 * 86400000 },
  ]);
  assert(snapSeedCount >= 1);
  const repostFromSnap = det.observeAndDetect({ adId: '3002', sellerId: 'priv_snap', title: 'Синтезатор Yamaha PSR E373', priceByn: 750 });
  assert.equal(repostFromSnap.isRepost, true, 'seedFromSnapshots detects repost of saved snapshot');
  assert.equal(repostFromSnap.daysSinceFirst, 5);

  // 4. LRU eviction (maxRecords=10) + TTL cleanup + flush strictly to kpRepostIndexV1
  for (let i = 0; i < 15; i++) {
    det.observeAndDetect({ adId: `400${i}`, sellerId: `lru_${i}`, title: `Уникальный товар номер ${i} тест`, priceByn: 100 + i });
  }
  assert(det.getStats().recordCount <= 10, `LRU capped at maxRecords=10, got ${det.getStats().recordCount}`);
  await det.flush();
  assert(rdStore.data.kpRepostIndexV1, 'flush persists strictly to kpRepostIndexV1 in storage.local');

  // TTL cleanup on load
  nowMs += 31 * 86400000;
  const det2 = RD.createDetector({ nowFn: () => nowMs, storage: rdStore.area, maxRecords: 10, ttlDays: 30 });
  await det2.load();
  assert.equal(det2.getStats().recordCount, 0, 'expired records (> ttlDays) purged on load');

  // 5. showRepostBadge (rb: 0), backup, popup/*, CSS, page_interceptor imageUrl, multisearch.html & popup.js
  const envRb = createBrowserEnv({ loadShared: true });
  assert.equal((await envRb.storage.load()).showRepostBadge, true, 'showRepostBadge defaults to true');
  await envRb.storage.save({ enabled: true, showRepostBadge: false, blockedSellers: [{ id: 'u1', name: 'A', nameSource: 'manual' }] });
  const syncRbStr = Object.entries(envRb.syncData).filter(([k]) => k.startsWith('kpSync_')).map(([, v]) => v).join('');
  assert(syncRbStr.includes("'rb'"), 'sync encodes showRepostBadge=false as rb:0');
  const loadedRb = await createBrowserEnv({ sync: envRb.syncData, loadShared: true }).storage.load();
  assert.equal(loadedRb.showRepostBadge, false);
  const mergedRb = envRb.storage.mergeBackup({ enabled: true, blockedSellers: [] }, loadedRb);
  assert.equal(mergedRb.settings.showRepostBadge, false);

  for (const dir of [distChrome, distFirefox]) {
    const pHtml = fs.readFileSync(path.join(dir, 'popup', 'popup.html'), 'utf8');
    assert(pHtml.includes('id="showHistoryAndSeller"'), `${path.basename(dir)} popup.html has #showHistoryAndSeller`);
    const msHtml = fs.readFileSync(path.join(dir, 'multisearch', 'multisearch.html'), 'utf8');
    assert(msHtml.includes('repost_detector.js'), `${path.basename(dir)} multisearch.html loads repost_detector.js`);
  }
  const popupJs = fs.readFileSync(path.join(root, 'src', 'popup', 'popup.js'), 'utf8');
  assert(popupJs.includes('showHistoryAndSeller') && popupJs.includes('showRepostBadge') && popupJs.includes('repost_detector.js'), 'popup.js binds showHistoryAndSeller/showRepostBadge and injects repost_detector.js');

  const contentCss = fs.readFileSync(path.join(root, 'src', 'content.css'), 'utf8');
  const msCss = fs.readFileSync(path.join(root, 'src', 'multisearch', 'multisearch.css'), 'utf8');
  assert(contentCss.includes('.kp-repost-badge') && contentCss.includes('#kp-item-repost-banner') && contentCss.includes('[data-kp-theme="dark"]'), 'content.css styles repost badge/banner in light & dark themes');
  assert(msCss.includes('.kp-repost-badge'), 'multisearch.css styles .kp-repost-badge');

  // Passive imageUrl in page_interceptor.js
  const piSb = {
    __KP_TEST_EXPORT__: {},
    URL, Response, WeakMap, WeakSet, Map, Set, Array, Object, JSON, Math, Date, setTimeout, clearTimeout, console,
    XMLHttpRequest: function() {}, fetch: async () => {}, history: { pushState() {}, replaceState() {} },
    document: { readyState: 'loading', getElementById: () => null, querySelector: () => null, addEventListener: () => {} },
    location: { href: 'https://www.kufar.by/l', origin: 'https://www.kufar.by', hostname: 'www.kufar.by' },
    window: null, globalThis: null, addEventListener: () => {}, postMessage: () => {},
  };
  piSb.window = piSb;
  piSb.globalThis = piSb;
  vm.runInNewContext(fs.readFileSync(path.join(root, 'src', 'page_interceptor.js'), 'utf8'), piSb);
  const piImgRecs = piSb.__KP_TEST_EXPORT__.extractRecordsFromPayload({
    ads: [{ ad_id: 950001, account_id: 's_img', subject: 'Товар с фото', price_byn: 5000, images: [{ path: '12/12345678.jpg' }] }],
  });
  assert(piImgRecs[0]?.imageUrl?.includes('12/12345678.jpg'), 'page_interceptor.js passively extracts imageUrl');

  console.log('PASS: Step 5.1 repost_detector.js (fingerprints, shop/parallel guards, snapshots seed, LRU/TTL, rb:0, UI/CSS, imageUrl).');
}

async function verifyAuditV28AndUniqueFeatures() {
  const rdSrc = fs.readFileSync(path.join(root, 'src', 'repost_detector.js'), 'utf8');
  let nowMs = 1_750_000_000_000;
  const sharedStore = createStorageArea({}, { enforceSyncQuota: false });
  const makeRdSb = () => {
    const sb = {
      URL, Map, Set, Array, Object, JSON, Math, Date, setTimeout, clearTimeout, console,
      chrome: { runtime: { id: 'ext', lastError: null }, storage: { local: sharedStore.area } },
      globalThis: null,
    };
    sb.globalThis = sb;
    vm.runInNewContext(rdSrc, sb);
    return sb.KufarPlusRepostDetector;
  };
  const RD = makeRdSb();

  // a) normalizeImagePath strips list_thumbs_2x, gallery_2x, ad_thumbs_2x identically
  const pA = RD.normalizeImagePath('https://rms.kufar.by/v1/list_thumbs_2x/ad_photos/99/abc1234567.jpg');
  const pB = RD.normalizeImagePath('https://rms.kufar.by/v1/gallery_2x/ad_photos/99/abc1234567.jpg');
  const pC = RD.normalizeImagePath('https://rms.kufar.by/v1/ad_thumbs_2x/ad_photos/99/abc1234567.jpg');
  assert(pA && pA === pB && pB === pC, `image variants normalize identically: ${pA}`);

  // b) Cross-tab merge in flush(): 2 independent detector instances do NOT overwrite each other's records or photoOwners
  const tab1 = RD.createDetector({ nowFn: () => nowMs, storage: sharedStore.area });
  const tab2 = RD.createDetector({ nowFn: () => nowMs, storage: sharedStore.area });
  await tab1.load();
  await tab2.load();
  tab1.observeAndDetect({ adId: '5001', sellerId: 'seller_tab1', title: 'Кресло офисное кожаное чёрное', imageUrl: 'https://rms.kufar.by/v1/gallery/11/chair_tab1_999.jpg', priceByn: 250 });
  await tab1.flush();
  tab2.observeAndDetect({ adId: '5002', sellerId: 'seller_tab2', title: 'Стол письменный дубовый массив', imageUrl: 'https://rms.kufar.by/v1/gallery/22/desk_tab2_999.jpg', priceByn: 400 });
  await tab2.flush();

  const tabCheck = RD.createDetector({ nowFn: () => nowMs, storage: sharedStore.area });
  await tabCheck.load();
  assert.equal(tabCheck.getStats().recordCount, 4, 'cross-tab flush preserves records from both tabs (2 title + 2 image)');

  // c) Backfilling firstPriceByn / firstPriceUsd after initial null & in seedFromSnapshots
  const det = RD.createDetector({ nowFn: () => nowMs, storage: sharedStore.area });
  await det.load();
  det.observeAndDetect({ adId: '5101', sellerId: 's_backfill', title: 'Сноуборд Burton Custom 158 см', priceByn: null });
  det.observeAndDetect({ adId: '5101', sellerId: 's_backfill', title: 'Сноуборд Burton Custom 158 см', priceByn: 900 });
  nowMs += 25 * 3600 * 1000;
  const bfRepost = det.observeAndDetect({ adId: '5102', sellerId: 's_backfill', title: 'Сноуборд Burton Custom 158 см', priceByn: 800 });
  assert.equal(bfRepost?.firstPriceByn, 900, 'backfilled firstPriceByn used in repost');
  assert.equal(bfRepost?.priceDiffByn, -100);

  // d) USD delta (priceDiffUsd) on auto/re (12000 $ -> 11200 $)
  det.observeAndDetect({ adId: '5201', sellerId: 's_usd', title: 'Mazda 6 2018 2.5 бензин автомат', priceUsd: 12000 });
  nowMs += 25 * 3600 * 1000;
  const usdRepost = det.observeAndDetect({ adId: '5202', sellerId: 's_usd', title: 'Mazda 6 2018 2.5 бензин автомат', priceUsd: 11200 });
  assert.equal(usdRepost?.isRepost, true);
  assert.equal(usdRepost?.firstPriceUsd, 12000);
  assert.equal(usdRepost?.priceDiffUsd, -800, 'USD delta computed for auto/re');

  // e) Snapshot Resurrection: removed snapshot + new adId of same seller
  det.seedFromSnapshots([
    { adId: '5301', sellerId: 's_resurrect', title: 'Фотоаппарат Sony Alpha A7 III body', priceByn: 3200, status: 'removed', savedAt: nowMs - 7 * 86400000 },
  ]);
  const resInfo = det.observeAndDetect({ adId: '5302', sellerId: 's_resurrect', title: 'Фотоаппарат Sony Alpha A7 III body', priceByn: 3000 });
  assert.equal(resInfo?.snapshotResurrected, true, 'snapshotResurrected === true');
  assert.equal(resInfo?.snapshotWasRemoved, true, 'snapshotWasRemoved === true');
  assert.equal(resInfo?.snapshotId, '5301');
  assert.equal(resInfo?.badgeText, '★ Слепок выложен заново');

  // f) Cross-Seller Photo Radar removed (Option B): no crossSellerPhoto / photoOwners
  const sharedPhoto = 'https://rms.kufar.by/v1/gallery_2x/55/stolen_laptop_photo_777.jpg';
  det.observeAndDetect({ adId: '5401', sellerId: 'sellerA', title: 'Ноутбук Asus ZenBook 14 OLED', imageUrl: sharedPhoto, priceByn: 2100 });
  const crossInfo = det.observeAndDetect({ adId: '5402', sellerId: 'sellerB', title: 'Срочно продам ноутбук', imageUrl: sharedPhoto, priceByn: 1200 });
  assert.equal(crossInfo?.crossSellerPhoto, undefined, 'crossSellerPhoto removed (Option B)');
  assert(!rdSrc.includes('photoOwners'), 'repost_detector.js does not store photoOwners');

  // 2. deal_scorer.js: price drop bonus & computeBargainAdvice
  const scorerSb = { Map, Set, Array, Object, Math, Date, JSON, console, globalThis: null };
  scorerSb.globalThis = scorerSb;
  vm.runInNewContext(fs.readFileSync(path.join(root, 'src', 'deal_scorer.js'), 'utf8'), scorerSb);
  const Scorer = scorerSb.KufarPlusDealScorer;

  const market = Scorer.buildMarketStats(Array.from({ length: 10 }, (_, i) => ({ adId: `m_${i}`, priceByn: 1950 + i * 20 })));

  const dropRepostEval = Scorer.scoreAd(
    { adId: '5403', title: 'Ноутбук оригинал', priceByn: 1850, photosCount: 5 },
    market,
    { repostInfo: { isRepost: true, daysSinceFirst: 10, repostCount: 1, priceDiffByn: -150 } }
  );
  assert(dropRepostEval.reasons.some(r => /снижен/i.test(r)), 'repost price drop adds positive reason');

  const bargainStrong = Scorer.computeBargainAdvice(
    { adId: 'b1', priceByn: 2450 },
    market,
    { repostInfo: { isRepost: true, daysSinceFirst: 24, repostCount: 3, priceDiffByn: -50 } }
  );
  assert.equal(bargainStrong?.power, 'strong');
  assert(bargainStrong.targetLow < bargainStrong.targetHigh && bargainStrong.targetHigh < 2450);
  const jargonRe = /json|oauth|чанк|индекс|gzip|base64|\blru\b|\bindexeddb\b|\bblob\b/i;
  assert(!jargonRe.test(bargainStrong.summary), 'bargain summary free of tech jargon');

  const bargainLow = Scorer.computeBargainAdvice({ adId: 'b2', priceByn: 1500 }, market, {});
  assert.equal(bargainLow?.power, 'low');

  // 3. Integration & UI: snapshots_db, background, content.js, popup/*, content.css
  const snapDbSrc = fs.readFileSync(path.join(root, 'src', 'snapshots_db.js'), 'utf8');
  assert(snapDbSrc.includes('listRepostSeeds') && snapDbSrc.includes('linkResurrectedAd'), 'snapshots_db.js exports listRepostSeeds & linkResurrectedAd');

  const bgSrc = fs.readFileSync(path.join(root, 'src', 'background.js'), 'utf8');
  assert(bgSrc.includes('KP_SNAPSHOT_REPOST_SEEDS') && bgSrc.includes('KP_SNAPSHOT_LINK_RESURRECTED'), 'background.js handles snapshot repost seed & resurrection routes');

  const contentJs = fs.readFileSync(path.join(root, 'src', 'content.js'), 'utf8');
  assert(
    contentJs.includes('indexSSR') &&
      contentJs.includes('cardImageCache') &&
      !contentJs.includes('updateDealBadges'),
    'content.js has indexSSR, cardImageCache, and removed updateDealBadges'
  );
  assert(contentJs.includes('isUtilityAccountPagePath') && contentJs.includes('syncUtilityObserverState'), 'content.js pauses/skips observer on /account/ utility pages');

  const popupJs = fs.readFileSync(path.join(root, 'src', 'popup', 'popup.js'), 'utf8');
  assert(popupJs.includes('openMultisearchBtn') && popupJs.includes('currentPageBar') && popupJs.includes('snapshot-resurrected-link'), 'popup.js handles embedded mode & .snapshot-resurrected-link');

  const contentCss = fs.readFileSync(path.join(root, 'src', 'content.css'), 'utf8');
  for (const sel of ['.kp-imw-bargain', '.kp-resurrected-badge', '[data-kp-theme="dark"]']) {
    assert(contentCss.includes(sel), `content.css includes ${sel}`);
  }

  console.log('PASS: Audit v2.8.0 & Unique Features (cross-tab merge, USD delta, resurrection, bargain advice).');
}

async function verifyStep61AuditDeepFixes() {
  // 1. repost_detector.js: ignores legacy photoOwners on load, LRU order in flush(), clearEpoch guard, strict isResurrected
  const rdSrc = fs.readFileSync(path.join(root, 'src', 'repost_detector.js'), 'utf8');
  let nowMs = 1_750_000_000_000;
  let flushDelayResolve = null;
  const rawLocal = {
    kpRepostIndexV1: {
      records: [['legacy|t|old', 1, 1, 100, null, '1', [], 0]],
      photoOwners: [['img/legacy', 'old_seller']],
    },
  };
  const customArea = {
    get(k, cb) {
      const key = typeof k === 'string' ? k : null;
      const out = key ? { [key]: rawLocal[key] } : { ...rawLocal };
      cb?.(out);
    },
    set(obj, cb) {
      Object.assign(rawLocal, obj);
      if (flushDelayResolve) {
        const fn = flushDelayResolve;
        flushDelayResolve = null;
        setTimeout(() => { fn(); cb?.(); }, 15);
      } else {
        cb?.();
      }
    },
  };
  const rdSb = {
    URL, Map, Set, Array, Object, JSON, Math, Date, setTimeout, clearTimeout, console,
    chrome: { runtime: { id: 'ext', lastError: null }, storage: { local: customArea } },
    globalThis: null,
  };
  rdSb.globalThis = rdSb;
  vm.runInNewContext(rdSrc, rdSb);
  const RD = rdSb.KufarPlusRepostDetector;

  // Legacy photoOwners safely ignored on load & not written back
  const detLeg = RD.createDetector({ nowFn: () => nowMs, storage: customArea, maxRecords: 10 });
  await detLeg.load();
  detLeg.observeAndDetect({ adId: '6001', sellerId: 's_new', title: 'Свежий товар для теста порядка', priceByn: 500 });
  await detLeg.flush();
  assert.equal(rawLocal.kpRepostIndexV1?.photoOwners, undefined, 'flush writes { v: 2, records } without photoOwners');
  assert(Array.isArray(rawLocal.kpRepostIndexV1?.records), 'flush writes records array');

  // LRU order in flush(): newest records survive trimming to maxRecords=10
  const detLru = RD.createDetector({ nowFn: () => nowMs, storage: { get: (k, cb) => cb({}), set: (o, cb) => { Object.assign(rawLocal, o); cb?.(); } }, maxRecords: 10 });
  await detLru.load();
  for (let i = 0; i < 12; i++) {
    nowMs += 1000;
    detLru.observeAndDetect({ adId: String(9000 + i), sellerId: `sl_${i}`, title: `Товар номер ${i} длинный заголовок`, priceByn: 100 + i });
  }
  await detLru.flush();
  const flushedKeys = rawLocal.kpRepostIndexV1.records.map(r => r[0]);
  assert.equal(flushedKeys.length, 10, 'flush trims to maxRecords=10');
  assert(!flushedKeys.some(k => k.includes('товар номер 0 ')), 'oldest record evicted');
  assert(flushedKeys.some(k => k.includes('товар номер 11 ')), 'newest record preserved');

  // clearEpoch guard: clear() during async flush() does not bring back stale data
  const detEpoch = RD.createDetector({ nowFn: () => nowMs, storage: customArea, maxRecords: 10 });
  await detEpoch.load();
  detEpoch.observeAndDetect({ adId: '7001', sellerId: 's_ep', title: 'Товар до очистки базы', priceByn: 300 });
  let doneWrite;
  flushDelayResolve = () => doneWrite?.();
  const pFlush = detEpoch.flush();
  await detEpoch.clear();
  await new Promise(r => { doneWrite = r; setTimeout(r, 30); });
  await pFlush;
  assert.equal(detEpoch.getStats().recordCount, 0, 'clearEpoch prevents stale flush from restoring cleared records');

  // Strict isResurrected: active snapshot by titleKey does NOT falsely resurrect, removed OR image >= 24h DOES
  const detRes = RD.createDetector({ nowFn: () => nowMs, storage: { get: (k, cb) => cb({}), set: (o, cb) => cb?.() } });
  await detRes.load();
  detRes.seedFromSnapshots([
    { adId: '8001', sellerId: 's_act', title: 'Активный лот без снятия с продажи', priceByn: 500, status: 'active', savedAt: nowMs - 48 * 3600 * 1000 },
    { adId: '8002', sellerId: 's_rem', title: 'Снятый лот вернулся в продажу', priceByn: 600, status: 'removed', savedAt: nowMs - 48 * 3600 * 1000 },
    { adId: '8003', sellerId: 's_img_act', title: 'Совсем другое название', imageUrl: 'https://rms.kufar.by/v1/gallery/12/unique_snap_photo_8003.jpg', priceByn: 700, status: 'active', savedAt: nowMs - 30 * 3600 * 1000 },
  ]);
  const rActiveTitle = detRes.observeAndDetect({ adId: '8011', sellerId: 's_act', title: 'Активный лот без снятия с продажи', priceByn: 480 });
  assert.equal(rActiveTitle?.isRepost, true);
  assert.equal(Boolean(rActiveTitle?.snapshotResurrected), false, 'active snapshot by titleKey does NOT falsely resurrect');
  const rRemovedTitle = detRes.observeAndDetect({ adId: '8012', sellerId: 's_rem', title: 'Снятый лот вернулся в продажу', priceByn: 550 });
  assert.equal(rRemovedTitle?.snapshotResurrected, true, 'removed snapshot resurrects');
  const rActiveImg24h = detRes.observeAndDetect({ adId: '8013', sellerId: 's_img_act', title: 'Новое описание', imageUrl: 'https://rms.kufar.by/v1/list_thumbs_2x/12/unique_snap_photo_8003.jpg', priceByn: 680 });
  assert.equal(rActiveImg24h?.snapshotResurrected, true, 'active snapshot matched by image >= 24h resurrects');

  // 2. snapshots_db.js: priceUsd saved & returned in listRepostSeeds()
  const indexedDB = createIndexedDbMock();
  const dbSb = { indexedDB, URL, Date, Math, Map, Set, Array, Object, JSON, console, globalThis: null };
  dbSb.globalThis = dbSb;
  vm.runInNewContext(fs.readFileSync(path.join(root, 'src', 'snapshots_db.js'), 'utf8'), dbSb);
  const DB = dbSb.KufarSnapshotsDB;
  await DB.saveSnapshot({ adId: '99001', sellerId: 's_usd_snap', title: 'Авто USD слепок', priceByn: 30000, priceUsd: 10000, status: 'removed' });
  const seeds = await DB.listRepostSeeds();
  assert.equal(seeds.find(s => s.adId === '99001')?.priceUsd, 10000, 'listRepostSeeds returns priceUsd');

  // 3. deal_scorer.js: computeBargainAdvice strict guards & targetHigh <= median at diffPct === 8
  const scorerSb = { Map, Set, Array, Object, Math, Date, JSON, console, globalThis: null };
  scorerSb.globalThis = scorerSb;
  vm.runInNewContext(fs.readFileSync(path.join(root, 'src', 'deal_scorer.js'), 'utf8'), scorerSb);
  const Scorer = scorerSb.KufarPlusDealScorer;
  const mkt = Scorer.buildMarketStats(Array.from({ length: 10 }, (_, i) => ({ adId: `mk_${i}`, priceByn: 1000 })));

  assert.equal(Scorer.computeBargainAdvice({ adId: 'x1', priceByn: 1000 }, null, {}), null, 'null on !benchmark');
  assert.equal(Scorer.computeBargainAdvice({ adId: 'x2', priceByn: 1000 }, mkt, { evaluation: { suspicious: true } }), null, 'null on evaluation.suspicious');
  assert.equal(Scorer.computeBargainAdvice({ adId: 'x3', title: 'iPhone реплика', priceByn: 1000 }, mkt, {}), null, 'null on stop-word реплика');
  assert.equal(Scorer.computeBargainAdvice({ adId: 'x4', title: 'Плата на запчасти', priceByn: 1000 }, mkt, {}), null, 'null on stop-word на запчасти');
  assert.equal(Scorer.computeBargainAdvice({ adId: 'x5', title: 'Новый от магазина', priceByn: 1000, isCompany: true, condition: 'new' }, mkt, {}), null, 'null on isCompany && new');
  assert.equal(Scorer.computeBargainAdvice({ adId: 'x6', priceByn: 25 }, mkt, {}), null, 'null on < 30 BYN');
  const mktUsd = Scorer.buildMarketStats(Array.from({ length: 10 }, (_, i) => ({ adId: `mu_${i}`, priceUsd: 100 })), { currency: 'USD' });
  assert.equal(Scorer.computeBargainAdvice({ adId: 'x7', priceUsd: 9 }, mktUsd, {}), null, 'null on < 10 USD');

  const advice8 = Scorer.computeBargainAdvice({ adId: 'x8', priceByn: 1080 }, mkt, {});
  assert(advice8 && advice8.targetHigh <= 1000, `at diffPct === 8, targetHigh (${advice8?.targetHigh}) <= median (1000)`);

  // 4. content.js / market_eval_ui.js / storage.js / popup/* checks
  const contentJs = fs.readFileSync(path.join(root, 'src', 'content.js'), 'utf8');
  assert(contentJs.includes('ensureListingEngineStarted') && contentJs.includes('syncUtilityObserverState'), 'content.js has ensureListingEngineStarted & syncUtilityObserverState');
  assert(contentJs.includes('if (found) cardImageCache.set(card, found)'), 'content.js caches only non-empty image URLs');
  assert(contentJs.includes('seedFromSnapshots?.([reply.snapshot])'), 'content.js seeds repost detector right after KP_SNAPSHOT_SAVE');

  const msJs = fs.readFileSync(path.join(root, 'src', 'multisearch', 'multisearch.js'), 'utf8');
  assert(msJs.includes('seedFromSnapshots?.([reply.snapshot])'), 'multisearch.js seeds repost detector right after KP_SNAPSHOT_SAVE');

  const meJs = fs.readFileSync(path.join(root, 'src', 'market_eval_ui.js'), 'utf8');
  assert(meJs.includes('kp-photo-search-btn'), 'market_eval_ui.js renders #kp-photo-search-btn');

  for (const dir of [distChrome, distFirefox]) {
    const html = fs.readFileSync(path.join(dir, 'popup', 'popup.html'), 'utf8');
    for (const oldId of ['showPriceStatsBar', 'showDealScore', 'showSubdomainMetrics', 'showRepostBadge', 'showSellerSignal']) {
      assert(!html.includes(`id="${oldId}"`), `${path.basename(dir)} popup.html removed #${oldId}`);
    }
    for (const newId of ['dimSeenAds', 'showMarketAnalytics', 'showHistoryAndSeller']) {
      assert(html.includes(`id="${newId}"`), `${path.basename(dir)} popup.html has #${newId}`);
    }
  }

  console.log('PASS: Step 6.1 Audit Deep Fixes (LRU flush, clearEpoch, strict resurrection, bargain guards, 3 analytics toggles).');
}

async function verifyStep62UniqueFeaturesV290() {
  const jargonRe = /json|oauth|чанк|индекс|gzip|base64|\blru\b|\bindexeddb\b|\bblob\b/i;

  // 1. shadow_reseller.js: inferCategoryBucket, 4 phones / 6 mixed in 60d, company/trusted immunity, 60d prune, cross-tab merge, clearEpoch, LRU
  const srSrc = fs.readFileSync(path.join(root, 'src', 'shadow_reseller.js'), 'utf8');
  assert(!/\bfetch\s*\(|\bXMLHttpRequest\b|\bsendBeacon\b|\bstorage\.sync\b/.test(srSrc), 'shadow_reseller.js has 0 network and 0 storage.sync');
  let srNow = 1_750_000_000_000;
  let srDelayResolve = null;
  const srRaw = {};
  const srArea = {
    get(k, cb) { cb?.(typeof k === 'string' ? { [k]: srRaw[k] } : { ...srRaw }); },
    set(obj, cb) {
      Object.assign(srRaw, obj);
      if (srDelayResolve) {
        const fn = srDelayResolve;
        srDelayResolve = null;
        setTimeout(() => { fn(); cb?.(); }, 15);
      } else cb?.();
    },
  };
  const srSb = {
    URL, Map, Set, Array, Object, JSON, Math, Date, setTimeout, clearTimeout, console,
    chrome: { runtime: { id: 'ext', lastError: null }, storage: { local: srArea } },
    globalThis: null,
  };
  srSb.globalThis = srSb;
  vm.runInNewContext(srSrc, srSb);
  const SR = srSb.KufarPlusShadowReseller;

  assert.equal(SR.inferCategoryBucket({ title: 'iPhone 15 Pro 256GB' }), 'phones');
  assert.equal(SR.inferCategoryBucket({ title: 'MacBook Pro 14 M3' }), 'laptops');

  const sr1 = SR.createTracker({ nowFn: () => srNow, storage: srArea, maxSellers: 5 });
  await sr1.load();
  for (let i = 0; i < 4; i++) {
    sr1.observe({ adId: String(1001 + i), sellerId: 'p_phones', title: `iPhone 1${i} Pro`, isCompany: false });
  }
  const resPhones = sr1.classify('p_phones', { isCompany: false, isTrustedSeller: false });
  assert.equal(resPhones?.isShadowReseller, true, '4 phones in 60d -> isShadowReseller: true');
  assert(!jargonRe.test(`${resPhones.badgeText} ${resPhones.tooltipText}`), 'shadow reseller text free of tech jargon');

  for (let i = 0; i < 6; i++) {
    sr1.observe({ adId: String(2001 + i), sellerId: 'p_mixed', title: `Разный товар ${i}`, isCompany: false });
  }
  assert.equal(sr1.classify('p_mixed', { isCompany: false, isTrustedSeller: false })?.isShadowReseller, true, '6 mixed ads -> isShadowReseller: true');
  assert.equal(sr1.classify('p_phones', { isCompany: true })?.isShadowReseller, false, 'isCompany: true -> isShadowReseller: false');
  assert.equal(sr1.classify('p_phones', { isTrustedSeller: true })?.isShadowReseller, false, 'isTrustedSeller: true -> isShadowReseller: false');

  // Cross-tab merge in flush()
  const srTab2 = SR.createTracker({ nowFn: () => srNow, storage: srArea, maxSellers: 5 });
  await srTab2.load();
  await sr1.flush();
  srTab2.observe({ adId: '3001', sellerId: 'p_tab2', title: 'iPhone 13', isCompany: false });
  await srTab2.flush();
  const srCheck = SR.createTracker({ nowFn: () => srNow, storage: srArea, maxSellers: 5 });
  await srCheck.load();
  assert(srCheck.classify('p_phones', { isCompany: false })?.isShadowReseller, 'cross-tab flush preserves p_phones');

  // 60d pruning
  srNow += 61 * 86400000;
  const srPruned = SR.createTracker({ nowFn: () => srNow, storage: srArea, maxSellers: 5 });
  await srPruned.load();
  assert.equal(srPruned.classify('p_phones', { isCompany: false })?.isShadowReseller, false, 'ads older than 60d pruned');

  // clearEpoch guard
  const srEp = SR.createTracker({ nowFn: () => srNow, storage: srArea, maxSellers: 5 });
  await srEp.load();
  srEp.observe({ adId: '3999', sellerId: 'p_ep', title: 'iPhone 15', isCompany: false });
  let doneSrWrite;
  srDelayResolve = () => doneSrWrite?.();
  const pSrFlush = srEp.flush();
  await srEp.clear();
  await new Promise(r => { doneSrWrite = r; setTimeout(r, 30); });
  await pSrFlush;
  assert.equal(srEp.getStats().sellerCount, 0, 'shadow_reseller clearEpoch prevents stale flush');

  // 2. interaction_trail.js removed in v2.12.0 (replaced by quick note tags)
  assert(!fs.existsSync(path.join(root, 'src', 'interaction_trail.js')), 'src/interaction_trail.js removed in v2.12.0');

  // 3. missing_info.js: detectCategoryGroup, analyzeMissingInfo (skips company+new, detects missing, null if complete)
  const miSrc = fs.readFileSync(path.join(root, 'src', 'missing_info.js'), 'utf8');
  assert(!/\bfetch\s*\(|\bXMLHttpRequest\b|\bsendBeacon\b|\bstorage\.sync\b|\bdocument\.|\bchrome\.storage\b/.test(miSrc), 'missing_info.js has 0 network, 0 DOM, 0 storage');
  const miSb = { Map, Set, Array, Object, Math, JSON, console, globalThis: null };
  miSb.globalThis = miSb;
  vm.runInNewContext(miSrc, miSb);
  const MI = miSb.KufarPlusMissingInfo;

  assert.equal(MI.detectCategoryGroup({ title: 'iPhone 14 Pro 128GB', subdomain: 'general' }), 'smartphone');
  assert.equal(MI.detectCategoryGroup({ title: 'Ноутбук Asus ZenBook', subdomain: 'general' }), 'laptop');
  assert.equal(MI.detectCategoryGroup({ title: 'Mazda 6', subdomain: 'auto' }), 'auto');
  assert.equal(MI.detectCategoryGroup({ title: 'Сдам 2-комн. квартиру на длительный срок', subdomain: 're' }), 'rent');
  assert.equal(MI.detectCategoryGroup({ title: 'Продам 2-комн. квартиру', subdomain: 're' }), 'real_estate_sale');
  assert.equal(MI.detectCategoryGroup({ title: 'Кружка керамическая белая', subdomain: 'general' }), null);

  assert.equal(MI.analyzeMissingInfo({ title: 'iPhone 15 Pro', isCompany: true, condition: 'new' }), null, 'skips isCompany && new');
  const miIphone = MI.analyzeMissingInfo({ title: 'iPhone 14 Pro', description: 'В хорошем состоянии, без царапин.', condition: 'used', subdomain: 'general' });
  assert(miIphone && miIphone.missing.length > 0 && miIphone.messageText.length > 10 && !jargonRe.test(miIphone.messageText), 'detects missing info on used iPhone');
  const miAuto = MI.analyzeMissingInfo({ title: 'Volkswagen Golf', description: 'Езжу каждый день.', subdomain: 'auto' });
  assert(miAuto && miAuto.missing.length > 0, 'detects missing info on auto');
  const miRent = MI.analyzeMissingInfo({ title: 'Сдам квартиру', description: 'Сдаётся уютная квартира.', subdomain: 're' });
  assert(miRent && miRent.missing.length > 0, 'detects missing info on rent');

  const miComplete = MI.analyzeMissingInfo({
    title: 'iPhone 14 Pro',
    description: 'АКБ 89%, Face ID работает, True Tone есть, не вскрывался, в ремонте не был, комплект коробка и чек, оригинальный дисплей, iCloud чистый, отвязан.',
    condition: 'used',
    subdomain: 'general',
  });
  assert.equal(miComplete, null, 'returns null when all important details are already described');

  // 4. Integration & UI: hideShadowResellers (sr: 1, backup), multisearch, popup/*, CSS
  const envSr = createBrowserEnv({ loadShared: true });
  assert.equal((await envSr.storage.load()).filterProfiles.general.hideShadowResellers, false, 'hideShadowResellers defaults to false');
  await envSr.storage.save({
    enabled: true,
    blockedSellers: [{ id: 'u1', name: 'A', nameSource: 'manual' }],
    filterProfiles: {
      general: { minusWords: [], plusWords: [], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false, hideAds: false, hideVip: false, hideShadowResellers: true },
      auto: { minusWords: [], plusWords: [], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false, hideAds: false, hideVip: false, hideShadowResellers: false },
      re: { minusWords: [], plusWords: [], hideZeroOneByn: false, hideNegotiable: false, hideCompanies: false, hideAds: false, hideVip: false, hideShadowResellers: false },
    },
  });
  const syncSrStr = Object.entries(envSr.syncData).filter(([k]) => k.startsWith('kpSync_')).map(([, v]) => v).join('');
  assert(syncSrStr.includes("'sr'"), 'sync encodes hideShadowResellers=true as sr:1');
  const loadedSr = await createBrowserEnv({ sync: envSr.syncData, loadShared: true }).storage.load();
  assert.equal(loadedSr.filterProfiles.general.hideShadowResellers, true);
  const rawSrBak = envSr.storage.exportBackup(loadedSr);
  const parsedSrBak = envSr.storage.parseBackup(rawSrBak);
  assert.equal(parsedSrBak.settings.filterProfiles.general.hideShadowResellers, true);
  assert.equal(envSr.storage.mergeBackup({ enabled: true, blockedSellers: [] }, parsedSrBak.settings).settings.filterProfiles.general.hideShadowResellers, true);

  const msJs = fs.readFileSync(path.join(root, 'src', 'multisearch', 'multisearch.js'), 'utf8');
  assert(msJs.includes('hideShadowResellers') && msJs.includes('kp-shadow-reseller-badge'), 'multisearch.js filters hideShadowResellers & renders .kp-shadow-reseller-badge');

  for (const dir of [distChrome, distFirefox]) {
    const pHtml = fs.readFileSync(path.join(dir, 'popup', 'popup.html'), 'utf8');
    assert(pHtml.includes('id="hideShadowResellers"'), `${path.basename(dir)} popup.html has #hideShadowResellers`);
    const msHtml = fs.readFileSync(path.join(dir, 'multisearch', 'multisearch.html'), 'utf8');
    assert(msHtml.includes('shadow_reseller.js'), `${path.basename(dir)} multisearch.html loads shadow_reseller.js`);
  }
  const popupJs = fs.readFileSync(path.join(root, 'src', 'popup', 'popup.js'), 'utf8');
  assert(
    popupJs.includes('hideShadowResellers') &&
      popupJs.includes('shadow_reseller.js') &&
      !popupJs.includes('interaction_trail.js') &&
      popupJs.includes('missing_info.js'),
    'popup.js binds hideShadowResellers and injects shadow_reseller.js + missing_info.js'
  );

  const contentCss = fs.readFileSync(path.join(root, 'src', 'content.css'), 'utf8');
  const msCss = fs.readFileSync(path.join(root, 'src', 'multisearch', 'multisearch.css'), 'utf8');
  for (const sel of ['.kp-shadow-reseller-badge', '#kp-missing-info-widget', '[data-kp-theme="dark"]']) {
    assert(contentCss.includes(sel), `content.css styles ${sel}`);
  }
  assert(msCss.includes('.kp-shadow-reseller-badge'), 'multisearch.css styles .kp-shadow-reseller-badge');

  console.log('PASS: Step 6.2 v2.9.0 Unique Features (shadow_reseller, interaction_trail, missing_info, sr:1, UI/CSS).');
}

async function verifyStep71PanelTrailAndSnapshots() {
  // 1. panel.js: click-outside minimize via pointerdown/mousedown + composedPath + drag/resize guard
  const panelJs = fs.readFileSync(path.join(root, 'src', 'panel.js'), 'utf8');
  assert(
    panelJs.includes("typeof PointerEvent === 'function' ? 'pointerdown' : 'mousedown'") &&
      panelJs.includes('composedPath') &&
      panelJs.includes('path.includes(host)') &&
      panelJs.includes('draggingOrResizing') &&
      panelJs.includes('lastInteractionEndAt') &&
      panelJs.includes('toggle(false)'),
    'panel.js implements outside click-to-minimize with composedPath and drag/resize guard'
  );

  // 2. popup.html / popup.css / popup.js: #minimizePanel hidden in embedded, #status hidden by default, no static ready text
  const popupHtml = fs.readFileSync(path.join(root, 'src', 'popup', 'popup.html'), 'utf8');
  const popupCss = fs.readFileSync(path.join(root, 'src', 'popup', 'popup.css'), 'utf8');
  const popupJs = fs.readFileSync(path.join(root, 'src', 'popup', 'popup.js'), 'utf8');
  assert(
    /<button[^>]+id=["']minimizePanel["'][^>]*\bhidden\b/.test(popupHtml),
    'popup.html #minimizePanel has hidden attribute by default'
  );
  assert(
    /<span[^>]+id=["']status["'][^>]*\bhidden\b/.test(popupHtml),
    'popup.html #status has hidden attribute by default'
  );
  assert(
    popupCss.includes('html[data-kp-embedded="1"] #minimizePanel{display:none!important}'),
    'popup.css hides #minimizePanel in embedded mode'
  );
  assert(
    popupJs.includes("setAttribute('data-kp-embedded', '1')") &&
      popupJs.includes("if ($('minimizePanel')) $('minimizePanel').hidden = true;"),
    'popup.js marks data-kp-embedded="1" and hides #minimizePanel when embedded'
  );
  assert(
    !popupHtml.includes('Готово · изменения применяются автоматически') &&
      !popupJs.includes('Готово · изменения применяются автоматически'),
    'popup removes static "Готово · изменения применяются автоматически" status text'
  );

  // 3. (interaction_trail.js removed in v2.12.0)

  // 4. background.js runtime: extractDescriptionFromHtml & KP_SNAPSHOT_SAVE inactive/enrichment guards
  let savedSnapshots = [];
  let fetchResponder = async () => ({ ok: false, status: 404, url: 'https://www.kufar.by/item/404', text: async () => '' });
  const bgCtx = {
    globalThis: null,
    __KP_BG_TEST_EXPORT__: true,
    URL,
    AbortController: globalThis.AbortController,
    setTimeout,
    clearTimeout,
    console,
    fetch: (...args) => fetchResponder(...args),
    chrome: {
      runtime: { id: 'test-ext-id', getURL: p => p, onInstalled: { addListener() {} }, onMessage: { addListener() {} }, sendMessage: async () => ({}) },
      action: { onClicked: { addListener() {} } },
      tabs: { query: async () => [], sendMessage: async () => ({}), create: async () => ({}) },
      scripting: { executeScript: async () => [] },
      storage: {
        local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
        sync: { get: async () => ({}), set: async () => {}, remove: async () => {} }
      }
    },
    KufarSnapshotsDB: {
      async saveSnapshot(raw) {
        savedSnapshots.push(raw);
        return { ...raw, savedAt: 1700000000000 };
      },
      async fetchAndCompressThumbnail() { return ''; }
    }
  };
  bgCtx.globalThis = bgCtx;
  vm.createContext(bgCtx);
  vm.runInContext(fs.readFileSync(path.join(root, 'src', 'background.js'), 'utf8'), bgCtx);
  const bgApi = bgCtx.__KP_BG_TEST_API__;
  assert(bgApi && typeof bgApi.extractDescriptionFromHtml === 'function', 'background.js exposes __KP_BG_TEST_API__');

  const nextHtml = '<html><body><script id="__NEXT_DATA__" type="application/json">' +
    JSON.stringify({ props: { initialState: { adView: { data: { body: 'Отличный ноутбук<br>без дефектов' } } } } }) +
    '</script></body></html>';
  const nextDesc = bgApi.extractDescriptionFromHtml(nextHtml, '104');
  assert(nextDesc.includes('Отличный ноутбук') && nextDesc.includes('без дефектов'), 'extractDescriptionFromHtml parses __NEXT_DATA__ adView.data.body');

  const semHtml = '<html><body><div itemprop="description">Состояние нового, полный комплект и коробка</div></body></html>';
  const semDesc = bgApi.extractDescriptionFromHtml(semHtml, '105');
  assert(semDesc.includes('Состояние нового, полный комплект и коробка'), 'extractDescriptionFromHtml parses semantic HTML fallback');

  savedSnapshots = [];
  const resRemovedFlag = await bgApi.handleSnapshotMessage({
    type: 'KP_SNAPSHOT_SAVE',
    snapshot: { adId: '101', isRemoved: true, url: 'https://www.kufar.by/item/101' }
  });
  assert.equal(resRemovedFlag.ok, false, 'KP_SNAPSHOT_SAVE rejects isRemoved: true');
  assert.equal(resRemovedFlag.inactive, true, 'KP_SNAPSHOT_SAVE marks inactive: true on isRemoved: true');
  assert.equal(savedSnapshots.length, 0, 'KP_SNAPSHOT_SAVE does not save when isRemoved: true');

  fetchResponder = async () => ({ ok: false, status: 404, url: 'https://www.kufar.by/item/102', text: async () => '' });
  const res404 = await bgApi.handleSnapshotMessage({
    type: 'KP_SNAPSHOT_SAVE',
    snapshot: { adId: '102', url: 'https://www.kufar.by/item/102' }
  });
  assert.equal(res404.ok, false, 'KP_SNAPSHOT_SAVE rejects 404 response');
  assert.equal(res404.inactive, true, 'KP_SNAPSHOT_SAVE marks inactive: true on 404');
  assert.equal(savedSnapshots.length, 0, 'KP_SNAPSHOT_SAVE does not save on 404');

  fetchResponder = async () => ({
    ok: true,
    status: 200,
    url: 'https://www.kufar.by/item/103',
    text: async () => '<html><body><h1>Объявление не найдено или снято с публикации</h1></body></html>'
  });
  const resRemovedHtml = await bgApi.handleSnapshotMessage({
    type: 'KP_SNAPSHOT_SAVE',
    snapshot: { adId: '103', url: 'https://www.kufar.by/item/103' }
  });
  assert.equal(resRemovedHtml.ok, false, 'KP_SNAPSHOT_SAVE rejects removed HTML');
  assert.equal(resRemovedHtml.inactive, true, 'KP_SNAPSHOT_SAVE marks inactive: true on removed HTML');
  assert.equal(savedSnapshots.length, 0, 'KP_SNAPSHOT_SAVE does not save on removed HTML');

  fetchResponder = async () => ({
    ok: true,
    status: 200,
    url: 'https://www.kufar.by/item/104',
    text: async () => '<html><body><script id="__NEXT_DATA__" type="application/json">' +
      JSON.stringify({ props: { initialState: { adView: { data: { body: 'Подробное описание товара в отличном состоянии, без сколов и царапин' } } } } }) +
      '</script></body></html>'
  });
  const resActive = await bgApi.handleSnapshotMessage({
    type: 'KP_SNAPSHOT_SAVE',
    snapshot: { adId: '104', title: 'Ноутбук', description: '', url: 'https://www.kufar.by/item/104' }
  });
  assert.equal(resActive.ok, true, 'KP_SNAPSHOT_SAVE succeeds on active listing');
  assert.equal(savedSnapshots.length, 1, 'KP_SNAPSHOT_SAVE calls DB.saveSnapshot on active listing');
  assert(
    resActive.snapshot.description.includes('Подробное описание товара в отличном состоянии'),
    'KP_SNAPSHOT_SAVE enriches empty description from HTML'
  );

  // 5. content.js, CSS contracts
  const contentJs = fs.readFileSync(path.join(root, 'src', 'content.js'), 'utf8');
  assert(
    contentJs.includes('kp-inactive-snapshot-note') &&
      contentJs.includes('extractDetailDescription'),
    'content.js implements Step 7.1 inactive snapshot note and extractDetailDescription'
  );

  const contentCss = fs.readFileSync(path.join(root, 'src', 'content.css'), 'utf8');
  for (const sel of [
    '#kp-inactive-snapshot-note',
    'html[data-kp-theme="dark"] #kp-inactive-snapshot-note'
  ]) {
    assert(contentCss.includes(sel), `content.css styles ${sel}`);
  }

  console.log('PASS: Step 7.1 (panel click-outside, embedded UI, trail outcome badges, snapshot description & inactive guard).');
}

async function verifyStep72MultisearchMinusAndDate() {
  // 1. kufar_api.js: normalizeAd parses publishedAt from ISO, unix sec (num & str), unix ms, and null for invalid
  const apiCtx = { globalThis: null, URL, URLSearchParams, Date, console };
  apiCtx.globalThis = apiCtx;
  vm.createContext(apiCtx);
  vm.runInContext(fs.readFileSync(path.join(root, 'src', 'kufar_api.js'), 'utf8'), apiCtx);
  const api = apiCtx.KufarPlusApi;
  assert(api && typeof api.normalizeAd === 'function', 'kufar_api.js exports normalizeAd');

  const adIso = api.normalizeAd({ ad_id: '7201', subject: 'MacBook', list_time: '2026-12-05T10:15:00Z' });
  assert.equal(adIso.publishedAt, Date.parse('2026-12-05T10:15:00Z'), 'normalizeAd parses ISO list_time');

  const adSecNum = api.normalizeAd({ ad_id: '7202', subject: 'iPhone', list_time: 1700000000 });
  assert.equal(adSecNum.publishedAt, 1700000000 * 1000, 'normalizeAd converts numeric unix seconds to ms');

  const adSecStr = api.normalizeAd({ ad_id: '7203', subject: 'iPad', published_at: '1700000123' });
  assert.equal(adSecStr.publishedAt, 1700000123 * 1000, 'normalizeAd converts string unix seconds to ms');

  const adMs = api.normalizeAd({ ad_id: '7204', subject: 'Watch', created_at: 1700000000456 });
  assert.equal(adMs.publishedAt, 1700000000456, 'normalizeAd preserves unix ms');

  const adBad = api.normalizeAd({ ad_id: '7205', subject: 'BadDate', list_time: 'not-a-date' });
  assert.equal(adBad.publishedAt, null, 'normalizeAd returns null for invalid date');

  // 2. multisearch_store.js: addMinusWordToPreset, removeMinusWordFromPreset, sort: 'oldest', 0 storage.sync
  let syncWrites = 0;
  const storeSrc = fs.readFileSync(path.join(root, 'src', 'multisearch', 'multisearch_store.js'), 'utf8');
  assert(!storeSrc.includes('storage.sync'), 'multisearch_store.js does not reference storage.sync');
  const storeCtx = {
    globalThis: null,
    URL,
    Date,
    chrome: {
      storage: {
        local: { get: async () => ({}), set: async () => {} },
        sync: { get: async () => ({}), set: async () => { syncWrites++; } }
      }
    }
  };
  storeCtx.globalThis = storeCtx;
  vm.createContext(storeCtx);
  vm.runInContext(storeSrc, storeCtx);
  const Store = storeCtx.KufarPlusMultisearchStore;
  assert(Store && typeof Store.addMinusWordToPreset === 'function', 'multisearch_store.js exports addMinusWordToPreset');

  let st = Store.normalizeStore(null);
  const presetId = st.activePresetId;
  const r1 = Store.addMinusWordToPreset(st, presetId, 'Чехол,  СТЕКЛО ; чехол , Запчасти');
  assert.equal(r1.ok, true, 'addMinusWordToPreset succeeds');
  assert.deepStrictEqual([...r1.preset.filters.minusWords], ['чехол', 'стекло', 'запчасти'], 'addMinusWordToPreset splits, lowercases, and deduplicates');
  st = r1.store;

  const bulkWords = Array.from({ length: 60 }, (_, i) => `слово${i}`).join(', ');
  const r2 = Store.addMinusWordToPreset(st, presetId, bulkWords);
  assert.equal(r2.full, true, 'addMinusWordToPreset reports full at 50 words');
  assert.equal(r2.preset.filters.minusWords.length, 50, 'addMinusWordToPreset enforces limit of 50 minus-words');
  st = r2.store;

  st = Store.removeMinusWordFromPreset(st, presetId, 'СТЕКЛО');
  assert(!st.presets[0].filters.minusWords.includes('стекло'), 'removeMinusWordFromPreset removes word case-insensitively');

  st = Store.updatePresetSettings(st, presetId, { sort: 'oldest' });
  assert.equal(st.presets[0].filters.sort, 'oldest', 'multisearch_store.js preserves sort: "oldest"');
  assert.equal(syncWrites, 0, 'multisearch_store.js makes 0 storage.sync writes');

  // 3. multisearch.js: filterAndScoreItems (preset minusWords + stemming + Trusted immunity), sortResultItems, formatPublishedDate
  const msCtx = {
    globalThis: null,
    URL,
    Date,
    Intl,
    document: { addEventListener() {}, getElementById: () => null, querySelectorAll: () => [] },
    window: { addEventListener() {} },
    chrome: { storage: { local: { get: async () => ({}), set: async () => {} } } },
    KufarPlusMultisearchStore: Store
  };
  msCtx.globalThis = msCtx;
  vm.createContext(msCtx);
  vm.runInContext(fs.readFileSync(path.join(root, 'src', 'shared.js'), 'utf8'), msCtx);
  vm.runInContext(fs.readFileSync(path.join(root, 'src', 'deal_scorer.js'), 'utf8'), msCtx);
  vm.runInContext(fs.readFileSync(path.join(root, 'src', 'multisearch', 'multisearch.js'), 'utf8'), msCtx);
  const MS = msCtx.KufarPlusMultisearch;
  assert(MS && typeof MS.formatPublishedDate === 'function', 'multisearch.js exports formatPublishedDate');

  const testSettings = {
    enabled: true,
    unifiedFilters: true,
    filterProfiles: {
      general: { minusWords: ['битый'], plusWords: [] },
      auto: { minusWords: [], plusWords: [] },
      re: { minusWords: [], plusWords: [] }
    },
    trustedSellers: [{ id: 'trusted1', name: 'Надёжный' }],
    blockedSellers: [],
    hiddenAds: []
  };
  const filteredRes = MS.filterAndScoreItems(
    [
      { adId: '1', sellerId: 'u1', title: 'Ноутбук Lenovo на запчастях', description: '', priceByn: 500 },
      { adId: '2', sellerId: 'u2', title: 'Ноутбук Dell битый экран', description: '', priceByn: 600 },
      { adId: '3', sellerId: 'trusted1', title: 'MacBook на запчасти от надёжного', description: '', priceByn: 900 },
      { adId: '4', sellerId: 'u3', title: 'Ноутбук Asus в отличном состоянии', description: '', priceByn: 1200 }
    ],
    testSettings,
    { filters: { minusWords: ['запчасти'] }, showHidden: false }
  );
  assert.deepStrictEqual(
    [...filteredRes.items.map(x => x.ad.adId)],
    ['3', '4'],
    'filterAndScoreItems applies preset minusWords with Russian stemming on top of global minusWords and respects Trusted immunity'
  );

  const sortItems = [
    { ad: { adId: 'no-date', publishedAt: null, priceByn: 100 } },
    { ad: { adId: 'mid', publishedAt: 2000, priceByn: 200 } },
    { ad: { adId: 'old', publishedAt: 1000, priceByn: 300 } },
    { ad: { adId: 'new', publishedAt: 3000, priceByn: 400 } }
  ];
  assert.deepStrictEqual(
    [...MS.sortResultItems(sortItems, 'newest').map(x => x.ad.adId)],
    ['new', 'mid', 'old', 'no-date'],
    'sortResultItems("newest") sorts descending with null at end'
  );
  assert.deepStrictEqual(
    [...MS.sortResultItems(sortItems, 'oldest').map(x => x.ad.adId)],
    ['old', 'mid', 'new', 'no-date'],
    'sortResultItems("oldest") sorts ascending with null at end'
  );

  const nowRef = new Date(2026, 11, 5, 14, 0, 0).getTime(); // 2026-12-05 14:00
  const tsToday = new Date(2026, 11, 5, 9, 5, 0).getTime();
  const tsYesterday = new Date(2026, 11, 4, 18, 40, 0).getTime();
  const tsSameYear = new Date(2026, 11, 1, 12, 30, 0).getTime();
  const tsPrevYear = new Date(2025, 9, 15, 10, 0, 0).getTime();

  assert.equal(MS.formatPublishedDate(tsToday, nowRef), 'Сегодня, 09:05', 'formatPublishedDate formats today');
  assert.equal(MS.formatPublishedDate(tsYesterday, nowRef), 'Вчера, 18:40', 'formatPublishedDate formats yesterday');
  assert.equal(MS.formatPublishedDate(tsSameYear, nowRef), '1 дек., 12:30', 'formatPublishedDate formats current year');
  assert.equal(MS.formatPublishedDate(tsPrevYear, nowRef), '15 окт. 2025', 'formatPublishedDate formats previous year');
  assert.equal(MS.formatPublishedDate(null, nowRef), '', 'formatPublishedDate returns empty string for null');

  // 3b. maxAgeHours in store & filterAndScoreItems, plus extractQuickMinusTokens
  for (const validAge of [0, 24, 72, 168]) {
    st = Store.updatePresetSettings(st, presetId, { maxAgeHours: validAge });
    assert.equal(st.presets[0].filters.maxAgeHours, validAge, `multisearch_store preserves maxAgeHours: ${validAge}`);
  }
  st = Store.updatePresetSettings(st, presetId, { maxAgeHours: 999 });
  assert.equal(st.presets[0].filters.maxAgeHours, 0, 'multisearch_store resets invalid maxAgeHours to 0');

  const ageNow = 1_700_000_000_000;
  const ageRes = MS.filterAndScoreItems(
    [
      { adId: 'fresh12h', sellerId: 'u1', title: 'Свежий MacBook', priceByn: 1000, publishedAt: ageNow - 12 * 3600 * 1000 },
      { adId: 'old30h', sellerId: 'u2', title: 'Старый MacBook', priceByn: 1000, publishedAt: ageNow - 30 * 3600 * 1000 },
      { adId: 'nodate', sellerId: 'u3', title: 'Без даты MacBook', priceByn: 1000, publishedAt: null }
    ],
    { enabled: true },
    { filters: { maxAgeHours: 24 }, showHidden: true, nowMs: ageNow }
  );
  const ageById = new Map(ageRes.items.map(x => [x.ad.adId, x]));
  assert.equal(ageById.get('fresh12h').hideReason, '', 'maxAgeHours=24 keeps 12h ad visible');
  assert.equal(ageById.get('old30h').hideReason, 'Старше выбранного срока', 'maxAgeHours=24 hides 30h ad with reason');
  assert.equal(ageById.get('nodate').hideReason, 'Старше выбранного срока', 'maxAgeHours=24 hides ad without publishedAt');

  const quickTokens = MS.extractQuickMinusTokens(
    'На за чехол iPhone 15 Pro Max чехол срочно бу один два три четыре пять шесть семь',
    ['iphone']
  );
  assert(!quickTokens.includes('на') && !quickTokens.includes('за'), 'extractQuickMinusTokens filters short/stop words');
  assert(!quickTokens.includes('iphone'), 'extractQuickMinusTokens filters already added minus-words');
  assert(quickTokens.includes('чехол'), 'extractQuickMinusTokens includes significant word');
  assert(quickTokens.length <= 6, 'extractQuickMinusTokens caps output at 6 tokens');

  // 4. UI contract & CSS & no tech jargon
  for (const dir of [distChrome, distFirefox]) {
    const msHtml = fs.readFileSync(path.join(dir, 'multisearch', 'multisearch.html'), 'utf8');
    for (const tok of ['id="msMinusInput"', 'id="msAddMinusBtn"', 'id="msMinusList"', '<option value="oldest">', 'id="msAgeSelect"']) {
      assert(msHtml.includes(tok), `${path.basename(dir)} multisearch.html includes ${tok}`);
    }
    assert(!/<script\b(?![^>]*\bsrc=)[^>]*>/i.test(msHtml), `${path.basename(dir)} multisearch.html has 0 inline JS`);
  }
  const msCss = fs.readFileSync(path.join(root, 'src', 'multisearch', 'multisearch.css'), 'utf8');
  for (const sel of [
    '.ms-minus-chip',
    'html[data-kp-theme="dark"] .ms-minus-chip',
    '.ms-card-date',
    '.ms-act-minus',
    '.ms-quick-minus-bar',
    '.ms-quick-minus-word',
    'html[data-kp-theme="dark"] .ms-quick-minus-word'
  ]) {
    assert(msCss.includes(sel), `multisearch.css styles ${sel}`);
  }

  console.log('PASS: Step 7.2 v2.10.0 Multisearch (preset minus-words, oldest sort, publishedAt & formatPublishedDate, UI/CSS).');
}

async function verifyV2101HardeningAndFixes() {
  // 1-3. content.js: no window/globalThis kp:quick-toggle listener (handleQuickToggle kept), MSG_NAV spoof guard, onDetailInteractionClick header/nav/account guard + DOM price fallback
  const contentJs = fs.readFileSync(path.join(root, 'src', 'content.js'), 'utf8');
  assert(
    !/addEventListener\(\s*['"]kp:quick-toggle['"]/.test(contentJs) &&
      contentJs.includes('function handleQuickToggle('),
    'content.js removes window/globalThis kp:quick-toggle listener while keeping handleQuickToggle'
  );
  assert(
    contentJs.includes('parsedNav.origin === curOrigin && parsedNav.pathname === safePathname()'),
    'content.js MSG_NAV guards against spoofed cross-path data.url'
  );

  // 4. storage.js: fromCompact prototype-pollution guard on c.x (__proto__, constructor, prototype)
  const storageCtx = {
    globalThis: null,
    TextEncoder,
    TextDecoder,
    atob: s => Buffer.from(s, 'base64').toString('binary'),
    chrome: {
      runtime: { id: 'test-ext' },
      storage: {
        local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
        sync: { get: async () => ({}), set: async () => {}, remove: async () => {} }
      }
    }
  };
  storageCtx.globalThis = storageCtx;
  vm.createContext(storageCtx);
  vm.runInContext(fs.readFileSync(path.join(root, 'src', 'storage.js'), 'utf8'), storageCtx);
  const stApi = storageCtx.KufarStorage;
  assert(stApi && typeof stApi.decodeTransferCode === 'function', 'storage.js loaded in VM');
  const evilPayload = '{"v":1,"s":[],"x":{"__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"bad":2},"safeExtra":"ok"}}';
  const parsedEvil = await stApi.decodeTransferCode('KUFARPLUS0:' + Buffer.from(evilPayload, 'utf8').toString('base64url'));
  assert.equal(({}).polluted, undefined, 'Object.prototype is not polluted by c.x.__proto__');
  assert.equal(parsedEvil.ok, true, 'decodeTransferCode handles safe fields cleanly');
  if (parsedEvil.settings?.adOwners) {
    assert(!Object.prototype.hasOwnProperty.call(parsedEvil.settings.adOwners, '__proto__'), 'adOwners excludes __proto__');
    assert(!Object.prototype.hasOwnProperty.call(parsedEvil.settings.adOwners, 'constructor'), 'adOwners excludes constructor');
    assert(!Object.prototype.hasOwnProperty.call(parsedEvil.settings.adOwners, 'prototype'), 'adOwners excludes prototype');
  }

  // 5. shared.js: fetchSellerName uses credentials: 'omit' and rejects non-Kufar redirect
  let lastFetchOpts = null;
  let redirectUrl = 'https://evil.example.com/phish';
  const sharedCtx = {
    globalThis: null,
    URL,
    AbortController: globalThis.AbortController,
    setTimeout,
    clearTimeout,
    fetch: async (_url, opts) => {
      lastFetchOpts = opts;
      return {
        ok: true,
        status: 200,
        url: redirectUrl,
        text: async () => '<html><body><h1>Имя Продавца</h1></body></html>'
      };
    },
    chrome: {
      runtime: { id: 'test-ext' },
      storage: {
        local: { get: async () => ({}), set: async () => {} },
        sync: { get: async () => ({}), set: async () => {} }
      }
    }
  };
  sharedCtx.globalThis = sharedCtx;
  vm.createContext(sharedCtx);
  vm.runInContext(fs.readFileSync(path.join(root, 'src', 'shared.js'), 'utf8'), sharedCtx);
  const KP = sharedCtx.KufarPlus;
  const rejectedName = await KP.fetchSellerName('12345');
  assert.equal(lastFetchOpts?.credentials, 'omit', 'fetchSellerName uses credentials: "omit"');
  assert.equal(rejectedName, '', 'fetchSellerName rejects non-Kufar redirect');

  // 6. price_tracker.js: cross-tab merge on flush(), clearEpoch after clearAll(), priceUsd tracking & badge format
  const ptStore = { kpPriceHistoryV1: [['10000', 100, 1000, 100, 1000, null, null]], kpSeenAdsV1: [], kpSellerSignalsV1: [] };
  const createPtCtx = () => {
    const ctx = {
      globalThis: null,
      Date,
      Math,
      setTimeout,
      clearTimeout,
      chrome: {
        runtime: { id: 'test-ext', lastError: null },
        storage: {
          local: {
            get: (keys, cb) => {
              const arr = Array.isArray(keys) ? keys : [keys];
              const res = {};
              for (const k of arr) if (k in ptStore) res[k] = ptStore[k];
              if (typeof cb === 'function') cb(res);
              return Promise.resolve(res);
            },
            set: (obj, cb) => {
              Object.assign(ptStore, obj);
              if (typeof cb === 'function') cb();
              return Promise.resolve();
            },
            remove: (keys, cb) => {
              const arr = Array.isArray(keys) ? keys : [keys];
              for (const k of arr) delete ptStore[k];
              if (typeof cb === 'function') cb();
              return Promise.resolve();
            }
          }
        }
      }
    };
    ctx.globalThis = ctx;
    vm.createContext(ctx);
    vm.runInContext(fs.readFileSync(path.join(root, 'src', 'price_tracker.js'), 'utf8'), ctx);
    return ctx.KufarPriceTracker;
  };
  const ptA = createPtCtx();
  const ptB = createPtCtx();
  await ptA.load();
  await ptB.load();
  ptA.observePrice('10001', 200);
  ptB.observePrice('10002', 300);
  await ptA.flush();
  await ptB.flush();
  const mergedIds = new Set((ptStore.kpPriceHistoryV1 || []).map(r => r[0]));
  assert(mergedIds.has('10001') && mergedIds.has('10002'), 'price_tracker.js merges entries across tabs on flush()');

  await ptA.clearAll();
  const ptAfterClear = createPtCtx();
  await ptAfterClear.load();
  assert.equal(ptAfterClear.getCounts().priceCount, 0, 'price_tracker.js clearAll() clears storage and increments clearEpoch');

  ptAfterClear.observeUsdPrice('10003', 5000, 1000);
  ptAfterClear.observeUsdPrice('10003', 4200, 1000 + 3 * 86400000);
  const usdDelta = ptAfterClear.getPriceDelta('10003', 1000 + 3 * 86400000, { preferUsd: true });
  assert(usdDelta && usdDelta.direction === 'down' && usdDelta.label.includes('−800 $'), 'price_tracker.js tracks priceUsd drop and formats badge with $');

  // 7. background.js: full stack + CSS injection on toolbar click, hideShadowResellers in fallback, storage.session loadSeller cache
  const bgJs = fs.readFileSync(path.join(root, 'src', 'background.js'), 'utf8');
  assert(
    bgJs.includes("files: ['theme.css', 'content.css']") &&
      bgJs.includes("world: 'MAIN', files: ['page_interceptor.js']") &&
      bgJs.includes('hideShadowResellers: false') &&
      bgJs.includes('kpSellerIndexSessionV1'),
    'background.js injects CSS + MAIN world + full stack on toolbar click, sets hideShadowResellers: false in fallback, and caches loadSeller in storage.session'
  );

  // 8. kufar_api.js: storage.session cache persistence across SW restart (0 writes to storage.sync/local)
  const sessionMem = {};
  let syncLocalWrites = 0;
  let apiFetches = 0;
  const makeApiCtx = () => {
    const ctx = {
      globalThis: null,
      URL,
      URLSearchParams,
      Date,
      setTimeout,
      clearTimeout,
      AbortController: globalThis.AbortController,
      fetch: async () => {
        apiFetches++;
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({ ads: [{ ad_id: '9001', subject: 'MacBook Pro', price_byn: '300000', account_id: 'u1' }] })
        };
      },
      chrome: {
        storage: {
          session: {
            get: async k => ({ [k]: sessionMem[k] }),
            set: async obj => { Object.assign(sessionMem, obj); }
          },
          local: { set: async () => { syncLocalWrites++; } },
          sync: { set: async () => { syncLocalWrites++; } }
        }
      }
    };
    ctx.globalThis = ctx;
    vm.createContext(ctx);
    vm.runInContext(fs.readFileSync(path.join(root, 'src', 'kufar_api.js'), 'utf8'), ctx);
    return ctx.KufarPlusApi;
  };
  const api1 = makeApiCtx();
  const clientOpts = {
    sleepFn: async () => {},
    fetchFn: async () => {
      apiFetches++;
      return new Response(
        JSON.stringify({ ads: [{ ad_id: '9001', subject: 'MacBook Pro', price_byn: '300000', account_id: 'u1' }] }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
  };
  const c1 = api1.createClient(clientOpts);
  const rApi1 = await c1.search('https://www.kufar.by/l?query=macbook', { pages: 1 });
  assert.equal(rApi1.ok, true, 'kufar_api.js first fetch succeeds');
  assert.equal(apiFetches, 1, 'kufar_api.js calls fetch once');
  await new Promise(r => setTimeout(r, 200));
  assert(sessionMem.kpApiSessionCacheV1, 'kufar_api.js persists cache to chrome.storage.session');

  const api2 = makeApiCtx();
  const c2 = api2.createClient(clientOpts);
  const rApi2 = await c2.search('https://www.kufar.by/l?query=macbook', { pages: 1 });
  assert.equal(rApi2.ok, true, 'kufar_api.js serves cached response after SW restart');
  assert.equal(apiFetches, 1, 'kufar_api.js does not re-fetch after SW restart when session cache is warm');
  assert.equal(syncLocalWrites, 0, 'kufar_api.js makes 0 writes to storage.sync/storage.local');

  // 9. theme.js: double-load guard, no TreeWalker on attributes mutation, skipPseudoTags (SPAN), popup.html v2.10.1, multisearch.html oldest label
  const themeJs = fs.readFileSync(path.join(root, 'src', 'theme.js'), 'utf8');
  assert(
    themeJs.includes('__kpThemeLoaded') &&
      themeJs.includes('__kufarPlusThemeLoaded') &&
      themeJs.includes('skipPseudoTags') &&
      themeJs.includes('SPAN') &&
      !/mutation\.type\s*===\s*['"]attributes['"][\s\S]{0,120}createTreeWalker/.test(themeJs),
    'theme.js has double-load guard, skips pseudo getComputedStyle on SPAN, and avoids TreeWalker on attributes mutations'
  );
  const msHtmlSrc = fs.readFileSync(path.join(root, 'src', 'multisearch', 'multisearch.html'), 'utf8');
  assert(msHtmlSrc.includes('<option value="oldest">'), 'multisearch.html keeps oldest sort option');

  console.log('PASS: v2.10.1 Hardening & Fixes (WAR, quick-toggle, MSG_NAV, __proto__, fetchSellerName, price_tracker, background, kufar_api session cache, theme.js).');
}

async function verifyV2110Upgrades() {
  // 1. "Оценка рынка 2.0": deal_scorer.js (extractAdConfig, buildComparableMarketStats) + market_eval_ui.js (getLatestBargainAdvice, onBargainAdvice, .kp-imw-config-pill, 0 window events)
  const scCtx = { globalThis: null, Math };
  scCtx.globalThis = scCtx;
  vm.createContext(scCtx);
  vm.runInContext(fs.readFileSync(path.join(root, 'src', 'deal_scorer.js'), 'utf8'), scCtx);
  const Sc = scCtx.KufarPlusDealScorer;
  assert(Sc && typeof Sc.extractAdConfig === 'function' && typeof Sc.buildComparableMarketStats === 'function', 'deal_scorer.js exports extractAdConfig & buildComparableMarketStats');

  assert.deepStrictEqual(
    { kind: Sc.extractAdConfig({ title: 'iPhone 13 128 ГБ' })?.kind, value: Sc.extractAdConfig({ title: 'iPhone 13 128 ГБ' })?.value, label: Sc.extractAdConfig({ title: 'iPhone 13 128 ГБ' })?.label },
    { kind: 'storage', value: 128, label: '128 ГБ' },
    'extractAdConfig parses 128 ГБ'
  );
  assert.deepStrictEqual(
    { kind: Sc.extractAdConfig({ title: 'MacBook Pro 1 ТБ' })?.kind, value: Sc.extractAdConfig({ title: 'MacBook Pro 1 ТБ' })?.value, label: Sc.extractAdConfig({ title: 'MacBook Pro 1 ТБ' })?.label },
    { kind: 'storage', value: 1024, label: '1 ТБ' },
    'extractAdConfig parses 1 ТБ'
  );
  assert.deepStrictEqual(
    { kind: Sc.extractAdConfig({ title: 'Xiaomi 8/256' })?.kind, value: Sc.extractAdConfig({ title: 'Xiaomi 8/256' })?.value, label: Sc.extractAdConfig({ title: 'Xiaomi 8/256' })?.label },
    { kind: 'storage', value: 256, label: '256 ГБ' },
    'extractAdConfig parses slash format 8/256'
  );
  assert.deepStrictEqual(
    { kind: Sc.extractAdConfig({ subdomain: 'auto', title: 'VW Passat 2016 г.' })?.kind, value: Sc.extractAdConfig({ subdomain: 'auto', title: 'VW Passat 2016 г.' })?.value, sliceLabel: Sc.extractAdConfig({ subdomain: 'auto', title: 'VW Passat 2016 г.' })?.sliceLabel },
    { kind: 'auto_year', value: 2016, sliceLabel: '2015–2017 г.' },
    'extractAdConfig parses auto year 2016 г. with ±1 year sliceLabel'
  );
  assert.deepStrictEqual(
    { kind: Sc.extractAdConfig({ subdomain: 're', title: '2-комн. квартира в Минске' })?.kind, value: Sc.extractAdConfig({ subdomain: 're', title: '2-комн. квартира в Минске' })?.value, label: Sc.extractAdConfig({ subdomain: 're', title: '2-комн. квартира в Минске' })?.label },
    { kind: 'rooms', value: 2, label: '2-комн.' },
    'extractAdConfig parses 2-комн.'
  );
  assert.deepStrictEqual(
    { kind: Sc.extractAdConfig({ subdomain: 're', title: 'Квартира-студия' })?.kind, value: Sc.extractAdConfig({ subdomain: 're', title: 'Квартира-студия' })?.value, label: Sc.extractAdConfig({ subdomain: 're', title: 'Квартира-студия' })?.label },
    { kind: 'rooms', value: 0, label: 'Студия' },
    'extractAdConfig parses студия'
  );

  const ads128 = Array.from({ length: 6 }, (_, i) => ({ adId: `a${i}`, title: 'iPhone 13 128 ГБ', priceByn: 1500 + i * 10, condition: 'used' }));
  const ads512 = Array.from({ length: 6 }, (_, i) => ({ adId: `b${i}`, title: 'iPhone 13 512 ГБ', priceByn: 2600 + i * 10, condition: 'used' }));
  const compApplied = Sc.buildComparableMarketStats({ title: 'iPhone 13 128 ГБ', condition: 'used' }, [...ads128, ...ads512]);
  assert.equal(compApplied.configMatch?.applied, true, 'buildComparableMarketStats applies config slice when >= 5 matching ads');
  assert(compApplied.stats.used.median < 1700, 'config slice median is not skewed by 512 ГБ ads');

  const compFallback = Sc.buildComparableMarketStats(
    { title: 'iPhone 13 128 ГБ', condition: 'used' },
    [...ads128.slice(0, 3), ...ads512, ...ads512.map((x, i) => ({ ...x, adId: `c${i}` }))]
  );
  assert.equal(compFallback.configMatch?.applied, false, 'buildComparableMarketStats falls back when < 5 matching ads');

  const meUiSrc = fs.readFileSync(path.join(root, 'src', 'market_eval_ui.js'), 'utf8');
  assert(
    meUiSrc.includes('getLatestBargainAdvice') &&
      meUiSrc.includes('onBargainAdvice') &&
      meUiSrc.includes('kp-imw-config-pill') &&
      !/dispatchEvent\([^)]*bargain/i.test(meUiSrc),
    'market_eval_ui.js implements getLatestBargainAdvice, onBargainAdvice ISOLATED callback, .kp-imw-config-pill, and 0 window events for bargain'
  );

  // 2. "Детектор умолчаний 2.0": missing_info.js + content.js + content.css
  const miCtx = { globalThis: null };
  miCtx.globalThis = miCtx;
  vm.createContext(miCtx);
  vm.runInContext(fs.readFileSync(path.join(root, 'src', 'missing_info.js'), 'utf8'), miCtx);
  const MI = miCtx.KufarPlusMissingInfo;
  assert(MI && typeof MI.buildMissingInfoMessage === 'function', 'missing_info.js exports buildMissingInfoMessage');

  const miRes = MI.analyzeMissingInfo({ subdomain: 'general', title: 'iPhone 13 128 ГБ', description: 'Продам срочно', condition: 'used' });
  assert(miRes && Array.isArray(miRes.missing) && miRes.missing.length >= 2 && miRes.messageText.length > 0, 'analyzeMissingInfo keeps backward-compatible messageText');

  const firstId = miRes.missing[0].id;
  const msgOneByn = MI.buildMissingInfoMessage(miRes.missing, { selectedIds: [firstId], bargainOffer: { include: true, price: 1200, currency: 'BYN' } });
  assert(msgOneByn.includes('1. ') && !msgOneByn.includes('2. ') && /1[\s\u00a0]?200 Б/.test(msgOneByn), 'buildMissingInfoMessage filters by selectedIds and appends BYN bargain offer');

  const msgUsdOnlyBargain = MI.buildMissingInfoMessage(miRes.missing, { selectedIds: [], bargainOffer: { include: true, price: 450, currency: 'USD' } });
  assert(!msgUsdOnlyBargain.includes('1. ') && msgUsdOnlyBargain.includes('450 $'), 'buildMissingInfoMessage supports bargain-only mode with USD');

  const msgEmpty = MI.buildMissingInfoMessage(miRes.missing, { selectedIds: [] });
  assert.equal(msgEmpty, '', 'buildMissingInfoMessage returns empty string when nothing selected and no bargain offer');

  const contentJs = fs.readFileSync(path.join(root, 'src', 'content.js'), 'utf8');
  const contentCss = fs.readFileSync(path.join(root, 'src', 'content.css'), 'utf8');
  assert(
    contentJs.includes('kp-mi-chip') &&
      contentJs.includes('aria-pressed') &&
      contentJs.includes('kp-mi-chip-active') &&
      contentJs.includes('kp-mi-chip-off') &&
      contentJs.includes('kp-mi-bargain-check'),
    'content.js implements interactive missing-info chips with aria-pressed and bargain toggle'
  );
  for (const sel of ['.kp-imw-config-pill', '.kp-mi-chip', '.kp-mi-chip-active', '.kp-mi-chip-off', '.kp-mi-bargain-toggle', '#kp-mi-copy-btn:disabled']) {
    assert(contentCss.includes(sel), `content.css styles ${sel}`);
  }

  // 3. "Мультипоиск 2.0": multisearch_store.js (onlyNew, lastVisitSeenIds <= 500, updatePresetVisitSnapshot, 0 storage.sync) + multisearch.js + UI
  let msSyncWrites = 0;
  const msStoreSrc = fs.readFileSync(path.join(root, 'src', 'multisearch', 'multisearch_store.js'), 'utf8');
  assert(!msStoreSrc.includes('storage.sync'), 'multisearch_store.js has 0 storage.sync references');
  const msStoreCtx = {
    globalThis: null,
    URL,
    Date,
    chrome: {
      storage: {
        local: { get: async () => ({}), set: async () => {} },
        sync: { get: async () => ({}), set: async () => { msSyncWrites++; } }
      }
    }
  };
  msStoreCtx.globalThis = msStoreCtx;
  vm.createContext(msStoreCtx);
  vm.runInContext(msStoreSrc, msStoreCtx);
  const Store = msStoreCtx.KufarPlusMultisearchStore;
  assert.equal(Store.MAX_LAST_VISIT_IDS, 500, 'MAX_LAST_VISIT_IDS === 500');

  let st = Store.normalizeStore(null);
  const pid = st.activePresetId;
  assert.equal(st.presets[0].filters.onlyNew, false, 'filters.onlyNew defaults to false');
  st = Store.updatePresetSettings(st, pid, { onlyNew: true });
  assert.equal(st.presets[0].filters.onlyNew, true, 'updatePresetSettings saves onlyNew: true');

  const idsOver500 = Array.from({ length: 550 }, (_, i) => String(10000 + i));
  idsOver500.push('10000', '10001'); // duplicates
  st = Store.updatePresetVisitSnapshot(st, pid, idsOver500, 1700000000000);
  assert.equal(st.presets[0].lastVisitSeenIds.length, 500, 'updatePresetVisitSnapshot caps lastVisitSeenIds at 500');
  assert.equal(new Set(st.presets[0].lastVisitSeenIds).size, 500, 'updatePresetVisitSnapshot deduplicates lastVisitSeenIds');
  assert.equal(msSyncWrites, 0, 'multisearch_store.js makes 0 storage.sync writes');

  const msCtx = {
    globalThis: null,
    URL,
    Date,
    Intl,
    document: { addEventListener() {}, getElementById: () => null, querySelectorAll: () => [] },
    window: { addEventListener() {} },
    chrome: { storage: { local: { get: async () => ({}), set: async () => {} } } },
    KufarPlusMultisearchStore: Store
  };
  msCtx.globalThis = msCtx;
  vm.createContext(msCtx);
  vm.runInContext(fs.readFileSync(path.join(root, 'src', 'shared.js'), 'utf8'), msCtx);
  vm.runInContext(fs.readFileSync(path.join(root, 'src', 'deal_scorer.js'), 'utf8'), msCtx);
  vm.runInContext(fs.readFileSync(path.join(root, 'src', 'multisearch', 'multisearch.js'), 'utf8'), msCtx);
  const MS = msCtx.KufarPlusMultisearch;

  const onlyNewRes = MS.filterAndScoreItems(
    [
      { adId: 'new1', sellerId: 'u1', title: 'Новый лот', priceByn: 500, isNewSinceLastVisit: true },
      { adId: 'old1', sellerId: 'u2', title: 'Старый лот', priceByn: 500, isNewSinceLastVisit: false }
    ],
    { enabled: true },
    { filters: { onlyNew: true }, hasVisitBaseline: true, showHidden: true }
  );
  const onlyNewById = new Map(onlyNewRes.items.map(x => [x.ad.adId, x]));
  assert.equal(onlyNewById.get('new1').hideReason, '', 'onlyNew keeps isNewSinceLastVisit: true');
  assert.equal(onlyNewById.has('old1'), false, 'onlyNew excludes old ad when hasVisitBaseline: true even with showHidden: true');

  const firstVisitRes = MS.filterAndScoreItems(
    [{ adId: 'first1', sellerId: 'u1', title: 'Первый визит', priceByn: 500 }],
    { enabled: true },
    { filters: { onlyNew: true }, hasVisitBaseline: false, showHidden: false }
  );
  assert.equal(firstVisitRes.items.length, 1, 'onlyNew does not hide all ads on first visit when hasVisitBaseline: false');

  for (const dir of [distChrome, distFirefox]) {
    const msHtml = fs.readFileSync(path.join(dir, 'multisearch', 'multisearch.html'), 'utf8');
    assert(msHtml.includes('id="msOnlyNewToggle"') && msHtml.includes('id="msOnlyNewLabel"'), `${path.basename(dir)} multisearch.html includes #msOnlyNewToggle & #msOnlyNewLabel`);
    assert(!/<script\b(?![^>]*\bsrc=)[^>]*>/i.test(msHtml), `${path.basename(dir)} multisearch.html has 0 inline JS`);
  }
  const msCss = fs.readFileSync(path.join(root, 'src', 'multisearch', 'multisearch.css'), 'utf8');
  assert(
    msCss.includes('.ms-new-badge') && msCss.includes('html[data-kp-theme="dark"] .ms-new-badge'),
    'multisearch.css styles .ms-new-badge in light and dark themes'
  );

  console.log('PASS: v2.11.0 Upgrades (Market Eval 2.0, Missing Info 2.0, Multisearch 2.0).');
}

async function verifyV2111BugfixAndUxPolish() {
  // 1. deal_scorer.js: noBargain / "Без торга" -> computeBargainAdvice null; extractAdConfig SSD vs RAM & bare 128
  const scCtx = { globalThis: null, Math };
  scCtx.globalThis = scCtx;
  vm.createContext(scCtx);
  vm.runInContext(fs.readFileSync(path.join(root, 'src', 'deal_scorer.js'), 'utf8'), scCtx);
  const Sc = scCtx.KufarPlusDealScorer;

  const bench = { valid: true, count: 10, median: 1000, p25: 900, p75: 1100 };
  const sampleAd = { adId: '8101', title: 'iPhone 13 128 ГБ', priceByn: 1150, condition: 'used' };
  const sampleEval = { score: 6.5, diffPct: 15, suspicious: false };
  assert.equal(
    Sc.computeBargainAdvice({ ...sampleAd, noBargain: true }, bench, sampleEval, { ageDays: 5 }),
    null,
    'computeBargainAdvice returns null when noBargain: true'
  );
  assert.equal(
    Sc.computeBargainAdvice({ ...sampleAd, paramsText: 'Состояние отличное. Без торга.' }, bench, sampleEval, { ageDays: 5 }),
    null,
    'computeBargainAdvice returns null when paramsText contains "Без торга"'
  );
  assert.equal(
    Sc.extractAdConfig({ title: 'MacBook Pro 32 ГБ 512 ГБ SSD' })?.value,
    512,
    'extractAdConfig picks 512 ГБ SSD instead of 32 ГБ RAM'
  );
  assert.equal(
    Sc.extractAdConfig({ title: 'iPhone 13 128 black' })?.value,
    128,
    'extractAdConfig recognizes bare 128 in iPhone 13 128 black'
  );

  // 2. content.js: SPA __NEXT_DATA__ ad_id guard, extractDetailParamsText / extractDetailNoBargain, stats bar formatting & rounding, missing info signature check
  const contentJs = fs.readFileSync(path.join(root, 'src', 'content.js'), 'utf8');
  assert(
    contentJs.includes('function extractDetailParamsText(') &&
      contentJs.includes('function extractDetailNoBargain(') &&
      contentJs.includes('lastMissingWidgetSig') &&
      contentJs.includes("s.textContent = ' · '") &&
      contentJs.includes('value >= 50 ? Math.round(value) : value'),
    'content.js has extractDetailParamsText, extractDetailNoBargain, lastMissingWidgetSig, · stats separator, and integer median rounding >= 50'
  );
  // Check __NEXT_DATA__ ad_id mismatch guard in extractDetailDescription
  assert(
    /extractDetailDescription[\s\S]{0,1400}ad_id/.test(contentJs),
    'content.js extractDetailDescription checks ad_id in __NEXT_DATA__ to prevent stale SPA descriptions'
  );

  // 3. market_eval_ui.js: clears bargainAdvice on score === null, expands to all Belarus when configMatch.applied === false, has lastRenderedItemSig
  const meUi = fs.readFileSync(path.join(root, 'src', 'market_eval_ui.js'), 'utf8');
  assert(
    meUi.includes('lastRenderedItemSig') &&
      meUi.includes('recordBargainAdvice(ctx.ad.adId, null, ctx.onBargainAdvice)') &&
      meUi.includes('cm.applied') &&
      meUi.includes('broadened'),
    'market_eval_ui.js resets bargainAdvice when score === null, checks configMatch.applied/broadened for broader search, and deduplicates renders with lastRenderedItemSig'
  );

  // 4. multisearch.js: newCount after other filters, onlyNew excludes old even with showHidden: true, stopSearch on preset change/delete/create, no snapshot on stopRequested, removeSourceFromPreset cleanup
  const msJs = fs.readFileSync(path.join(root, 'src', 'multisearch', 'multisearch.js'), 'utf8');
  assert(
    msJs.includes('stopSearch()') &&
      msJs.includes('!stopRequested') &&
      msJs.includes('removeSourceFromPreset'),
    'multisearch.js calls stopSearch on preset switch/delete/create, skips updatePresetVisitSnapshot on stopRequested, and cleans up batches/cursors on removeSourceFromPreset'
  );
  const msCtx = {
    globalThis: null,
    URL,
    Date,
    Intl,
    document: { addEventListener() {}, getElementById: () => null, querySelectorAll: () => [] },
    window: { addEventListener() {} },
    chrome: { storage: { local: { get: async () => ({}), set: async () => {} } } }
  };
  msCtx.globalThis = msCtx;
  vm.createContext(msCtx);
  vm.runInContext(fs.readFileSync(path.join(root, 'src', 'shared.js'), 'utf8'), msCtx);
  vm.runInContext(fs.readFileSync(path.join(root, 'src', 'deal_scorer.js'), 'utf8'), msCtx);
  vm.runInContext(fs.readFileSync(path.join(root, 'src', 'multisearch', 'multisearch_store.js'), 'utf8'), msCtx);
  vm.runInContext(msJs, msCtx);
  const MS = msCtx.KufarPlusMultisearch;
  const fRes = MS.filterAndScoreItems(
    [
      { adId: 'n1', sellerId: 'u1', title: 'Новый лот', priceByn: 500, isNewSinceLastVisit: true },
      { adId: 'n2_blocked', sellerId: 'blk1', title: 'Новый от ЧС', priceByn: 500, isNewSinceLastVisit: true },
      { adId: 'o1', sellerId: 'u2', title: 'Старый лот', priceByn: 500, isNewSinceLastVisit: false }
    ],
    { enabled: true, blockedSellers: [{ id: 'blk1', name: 'Blk' }] },
    { filters: { onlyNew: true }, hasVisitBaseline: true, showHidden: true }
  );
  assert.equal(fRes.newCount, 1, 'filterAndScoreItems counts newCount after other filters');
  assert.equal(fRes.items.some(x => x.ad.adId === 'o1'), false, 'onlyNew && hasVisitBaseline excludes old ads even when showHidden: true');

  // 5. background.js: checkSnapshotLiveStatus tracks priceUsd / deltaUsd
  const bgJs = fs.readFileSync(path.join(root, 'src', 'background.js'), 'utf8');
  assert(
    bgJs.includes('deltaUsd') && bgJs.includes('priceUsd'),
    'background.js checkSnapshotLiveStatus checks and persists priceUsd / deltaUsd'
  );

  // 6. popup.js + UI/CSS + theme.js
  const popupJs = fs.readFileSync(path.join(root, 'src', 'popup', 'popup.js'), 'utf8');
  const popupCss = fs.readFileSync(path.join(root, 'src', 'popup', 'popup.css'), 'utf8');
  const popupHtml = fs.readFileSync(path.join(root, 'src', 'popup', 'popup.html'), 'utf8');
  const msCss = fs.readFileSync(path.join(root, 'src', 'multisearch', 'multisearch.css'), 'utf8');
  const themeJs = fs.readFileSync(path.join(root, 'src', 'theme.js'), 'utf8');
  assert(
    popupJs.includes('batchCheckRunning = false') &&
      popupJs.includes('finally') &&
      popupJs.includes("'page_interceptor.js'") &&
      popupJs.includes('function formatSnapshotPrice('),
    'popup.js updates list in batchCheck finally, injects page_interceptor.js in connectToOpenTab, and has formatSnapshotPrice'
  );
  assert(
    msCss.includes('.ms-toast-undo') &&
      popupCss.includes('.kp-tab-solo-details') &&
      popupCss.includes('.help-icon') &&
      popupCss.includes('flex-shrink:0') &&
      popupHtml.includes('id="helpPage"'),
    'UI/CSS includes .ms-toast-undo, .kp-tab-solo-details, .help-icon flex-shrink:0, and updated #helpPage'
  );
  assert(
    themeJs.includes('data-kp-icon') && themeJs.includes('html[data-kp-theme="dark"] svg[data-kp-icon="color"]'),
    'theme.js safely lightens small monochrome SVGs in dark mode'
  );

  console.log('PASS: v2.11.1 Bugfix & UX Polish (noBargain, SSD/RAM, SPA __NEXT_DATA__, onlyNew, USD snapshots, popup/CSS, dark SVG).');
}

async function verifyV2120UxAndDescriptionFiltering() {
  // 1. interaction_trail.js removed + quick note tags in content.js / content.css
  assert(!fs.existsSync(path.join(root, 'src', 'interaction_trail.js')), 'src/interaction_trail.js does not exist');
  for (const dir of [distChrome, distFirefox]) {
    assert(!fs.existsSync(path.join(dir, 'interaction_trail.js')), `${path.basename(dir)} excludes interaction_trail.js`);
    const mRaw = fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8');
    assert(!mRaw.includes('interaction_trail.js'), `${path.basename(dir)} manifest.json has no interaction_trail.js`);
  }
  const contentJs = fs.readFileSync(path.join(root, 'src', 'content.js'), 'utf8');
  const contentCss = fs.readFileSync(path.join(root, 'src', 'content.css'), 'utf8');
  assert(
    contentJs.includes('kp-note-quick-tags') && contentJs.includes('kp-note-quick-tag'),
    'content.js renders .kp-note-quick-tags / .kp-note-quick-tag in note modal'
  );
  assert(
    contentCss.includes('.kp-note-quick-tags') && contentCss.includes('.kp-note-quick-tag'),
    'content.css styles .kp-note-quick-tags / .kp-note-quick-tag'
  );

  // 2. panel.js header 'Kufar+' without 'настройки' + .kp-card-top-badges + compact .kp-signal-popover / .kp-trust-tooltip
  const panelJs = fs.readFileSync(path.join(root, 'src', 'panel.js'), 'utf8');
  assert(
    !panelJs.includes('Kufar+ · настройки') && panelJs.includes("'Kufar+'"),
    'panel.js uses clean "Kufar+" header without "настройки"'
  );
  assert(
    contentJs.includes('kp-card-top-badges') && contentJs.includes('ensureCardTopBadgesContainer'),
    'content.js places top card badges inside .kp-card-top-badges'
  );
  assert(
    contentCss.includes('.kp-card-top-badges') &&
      contentCss.includes('.kp-signal-popover') &&
      contentCss.includes('.kp-trust-tooltip') &&
      contentCss.includes('max-width'),
    'content.css styles .kp-card-top-badges and compact .kp-signal-popover / .kp-trust-tooltip'
  );

  // 3. Minus/plus words matching by description & paramsText (kufar_api.js, page_interceptor.js, content.js, multisearch.js)
  const apiCtx = { globalThis: null, URL, URLSearchParams, Date, console };
  apiCtx.globalThis = apiCtx;
  vm.createContext(apiCtx);
  vm.runInContext(fs.readFileSync(path.join(root, 'src', 'kufar_api.js'), 'utf8'), apiCtx);
  const normAd = apiCtx.KufarPlusApi.normalizeAd({
    ad_id: '9501',
    subject: 'VW Golf',
    body_short: 'Отличное состояние, гаражное хранение',
    ad_parameters: [{ pl: 'Коробка передач', vl: 'Механика' }, { pl: 'Метро', vl: 'Немига' }]
  });
  assert(normAd.description.includes('гаражное хранение'), 'kufar_api.js normalizeAd extracts description from body_short');
  assert(normAd.paramsText.includes('Механика') && normAd.paramsText.includes('Немига'), 'kufar_api.js normalizeAd extracts paramsText');

  const piCtx = {
    __KP_TEST_EXPORT__: {},
    URL, URLSearchParams, Response, WeakMap, WeakSet, Map, Set, Array, Object, JSON, Math, Date, setTimeout, clearTimeout, console,
    XMLHttpRequest: function() {}, fetch: async () => {}, history: { pushState() {}, replaceState() {} },
    document: { readyState: 'loading', getElementById: () => null, addEventListener() {} },
    location: { href: 'https://www.kufar.by/l', origin: 'https://www.kufar.by', hostname: 'www.kufar.by' },
    addEventListener() {}, postMessage() {}, globalThis: null
  };
  piCtx.window = piCtx;
  piCtx.globalThis = piCtx;
  vm.createContext(piCtx);
  vm.runInContext(fs.readFileSync(path.join(root, 'src', 'page_interceptor.js'), 'utf8'), piCtx);
  const piRecs = piCtx.__KP_TEST_EXPORT__.extractRecordsFromPayload({
    ads: [{ ad_id: '9502', account_id: 'u1', subject: 'iPhone 13', body_short: 'Не вскрывался', ad_parameters: [{ pl: 'Память', vl: '128 ГБ' }] }]
  });
  assert(piRecs[0].description.includes('Не вскрывался') && piRecs[0].paramsText.includes('128 ГБ'), 'page_interceptor.js extracts description and paramsText');

  assert(
    contentJs.includes('kpSeenDescriptionsV1') &&
      contentJs.includes('kp-detail-word-match') &&
      contentJs.includes('kp-detail-word-minus') &&
      contentJs.includes('kp-detail-word-plus'),
    'content.js caches seenDescByAd in kpSeenDescriptionsV1 (storage.local) and renders #kp-detail-word-match'
  );

  // 4. Simple Multisearch: no #msUrlInput/#msAddUrlBtn, #msCategorySelect (CATEGORY_PRESETS, buildSourceInput), #msGrabOpenTabBtn + KP_GRAB_OPEN_KUFAR_TAB
  for (const dir of [distChrome, distFirefox]) {
    const msHtml = fs.readFileSync(path.join(dir, 'multisearch', 'multisearch.html'), 'utf8');
    assert(!msHtml.includes('msUrlInput') && !msHtml.includes('msAddUrlBtn'), `${path.basename(dir)} multisearch.html removes #msUrlInput & #msAddUrlBtn`);
    assert(
      msHtml.includes('id="msCategorySelect"') && msHtml.includes('id="msGrabOpenTabBtn"'),
      `${path.basename(dir)} multisearch.html includes #msCategorySelect & #msGrabOpenTabBtn`
    );
  }
  const bgJs = fs.readFileSync(path.join(root, 'src', 'background.js'), 'utf8');
  assert(bgJs.includes('KP_GRAB_OPEN_KUFAR_TAB'), 'background.js handles KP_GRAB_OPEN_KUFAR_TAB');

  const msCtx = {
    globalThis: null, URL, Date, Intl,
    document: { addEventListener() {}, getElementById: () => null, querySelectorAll: () => [] },
    window: { addEventListener() {} },
    chrome: { storage: { local: { get: async () => ({}), set: async () => {} } } }
  };
  msCtx.globalThis = msCtx;
  vm.createContext(msCtx);
  vm.runInContext(fs.readFileSync(path.join(root, 'src', 'shared.js'), 'utf8'), msCtx);
  vm.runInContext(fs.readFileSync(path.join(root, 'src', 'deal_scorer.js'), 'utf8'), msCtx);
  vm.runInContext(fs.readFileSync(path.join(root, 'src', 'multisearch', 'multisearch_store.js'), 'utf8'), msCtx);
  vm.runInContext(fs.readFileSync(path.join(root, 'src', 'multisearch', 'multisearch.js'), 'utf8'), msCtx);
  const MS = msCtx.KufarPlusMultisearch;
  assert(MS.CATEGORY_PRESETS && typeof MS.buildSourceInput === 'function', 'multisearch.js exports CATEGORY_PRESETS & buildSourceInput');
  assert.equal(MS.buildSourceInput('iPhone 13', 'all').type, 'keyword', 'buildSourceInput handles keyword');
  assert.equal(MS.buildSourceInput('', 'auto').type, 'url', 'buildSourceInput handles category without keyword');
  assert(MS.buildSourceInput('Golf', 'auto').value.includes('auto.kufar.by'), 'buildSourceInput handles category + keyword');
  assert.equal(MS.buildSourceInput('https://www.kufar.by/l?query=macbook', 'all').type, 'url', 'buildSourceInput auto-detects pasted URL');

  const descFilterRes = MS.filterAndScoreItems(
    [
      { adId: 'd1', sellerId: 'u1', title: 'VW Golf', description: 'Гаражное хранение', paramsText: 'Коробка Механика', priceByn: 10000 },
      { adId: 'd2', sellerId: 'u2', title: 'VW Polo', description: 'Один владелец', paramsText: 'Коробка Автомат', priceByn: 12000 }
    ],
    { enabled: true },
    { filters: { minusWords: ['механика'] }, showHidden: false }
  );
  assert.deepStrictEqual([...descFilterRes.items.map(x => x.ad.adId)], ['d2'], 'multisearch.js filters by paramsText & description');

  // 5. .kp-hint tooltips in popup & multisearch + 0 jargon / 0 unsafe DOM
  const popupHtml = fs.readFileSync(path.join(root, 'src', 'popup', 'popup.html'), 'utf8');
  const popupJs = fs.readFileSync(path.join(root, 'src', 'popup', 'popup.js'), 'utf8');
  const msJs = fs.readFileSync(path.join(root, 'src', 'multisearch', 'multisearch.js'), 'utf8');
  assert(
    popupHtml.includes('data-kp-tip=') &&
      popupJs.includes('mouseover') &&
      msJs.includes('initTooltips'),
    'popup.html, popup.js and multisearch.js support .kp-hint tooltips via mouseover & click'
  );

  console.log('PASS: v2.12.0 UX & Description Filtering (no interaction_trail, quick tags, Kufar+ header, top badges, paramsText/description, simple Multisearch, tooltips).');
}

async function verifyV2121OverlapAndGrabTabFixes() {
  // 1. content.css: .kp-card-top-badges right: 46px & z-index: 48, [data-kp-wide="1"] right: 10px, .kp-trust-tooltip only via :has(.kp-seller-signal:hover) with z-index: 60
  const contentCss = fs.readFileSync(path.join(root, 'src', 'content.css'), 'utf8');
  assert(
    /\.kp-card-top-badges\s*\{[^}]*right:\s*46px/.test(contentCss) &&
      /\.kp-card-top-badges\s*\{[^}]*z-index:\s*48/.test(contentCss) &&
      /\[data-kp-wide="1"\]\s*>\s*\.kp-card-top-badges\s*\{[^}]*right:\s*10px/.test(contentCss),
    'content.css positions .kp-card-top-badges with right: 46px (z-index: 48) and right: 10px on wide cards'
  );
  assert(
    contentCss.includes(':has(.kp-seller-signal:hover)') &&
      !/\[data-kp-card="1"\]:hover\s*>\s*\.kp-trust-tooltip/.test(contentCss) &&
      /\.kp-trust-tooltip[\s\S]{0,400}z-index:\s*60/.test(contentCss),
    'content.css opens .kp-trust-tooltip only on :has(.kp-seller-signal:hover) with z-index: 60'
  );

  // 2. content.js: ensureCardTopBadgesContainer sets data-kp-wide="1" for wide cards (>= 480)
  const contentJs = fs.readFileSync(path.join(root, 'src', 'content.js'), 'utf8');
  assert(
    contentJs.includes('data-kp-wide') && contentJs.includes('480'),
    'content.js sets data-kp-wide="1" on wide cards (>= 480)'
  );

  // 3. background.js (KP_GRAB_OPEN_KUFAR_TAB skips 404, cleans title via cleanKufarTabTitle) + multisearch.js + multisearch.html
  const bgJs = fs.readFileSync(path.join(root, 'src', 'background.js'), 'utf8');
  assert(
    bgJs.includes('cleanKufarTabTitle') && /страница не найдена|404/i.test(bgJs),
    'background.js skips 404 tabs and cleans Kufar tab title via cleanKufarTabTitle'
  );
  const msJs = fs.readFileSync(path.join(root, 'src', 'multisearch', 'multisearch.js'), 'utf8');
  assert(
    msJs.includes('label: reply.title') || msJs.includes("label: reply?.title || ''") || /addSourceToPreset\([^)]*label\s*:/.test(msJs),
    'multisearch.js passes Russian tab title as label to addSourceToPreset'
  );
  for (const dir of [distChrome, distFirefox]) {
    const msHtml = fs.readFileSync(path.join(dir, 'multisearch', 'multisearch.html'), 'utf8');
    assert(
      !msHtml.includes('ссылк') && !msHtml.includes('URL') && msHtml.includes('Например: iPhone 15'),
      `${path.basename(dir)} multisearch.html uses clean placeholder and empty state without raw URL mentions`
    );
  }

  console.log('PASS: v2.12.1 Overlap & Grab-Tab Fixes (top badges 46px/wide, trust tooltip :has, cleanKufarTabTitle, 404 skip, multisearch.html).');
}

(async () => {
  verifyBuilds();
  verifyNoTechJargon();
  await verifyStorageAndBackup();
  await verifyPageInterceptor();
  await verifyHiddenAdsAndModes();
  await verifyContentCardHidingAndUndo();
  await verifyStandaloneNotesAndSubdomains();
  verifyPanelAndDarkTheme();
  await verifyTransferCodeAndCleanPopup();
  await verifyBasicFeedFilters();
  await verifyPriceTrackerSeenAndMedian();
  await verifySnapshotBookmarks();
  await verifyProfilesTrustedContextAndSafeCheck();
  await verifyDealBadgeAndSellerSignal();
  verifyScreenshotBugfixes && await verifyScreenshotBugfixes();
  verifyPopupTabsRedesign();
  await verifySnapshotPriceCheckAndUnifiedFilters();
  verifyRussianStemmingTooltipsAndPanelCleanup();
  await verifyTenScreenshotsFixes();
  await verifyV26Features();
  await verifyAuditV26Fixes();
  await verifyStep41ApiAndScorer();
  await verifyStep42MarketEvalUI();
  await verifyStep43MultisearchAndV270();
  await verifyAuditV27Fixes();
  await verifyStep51RepostDetector();
  await verifyAuditV28AndUniqueFeatures();
  await verifyStep61AuditDeepFixes();
  await verifyStep62UniqueFeaturesV290();
  await verifyStep71PanelTrailAndSnapshots();
  await verifyStep72MultisearchMinusAndDate();
  await verifyV2101HardeningAndFixes();
  await verifyV2110Upgrades();
  await verifyV2111BugfixAndUxPolish();
  await verifyV2120UxAndDescriptionFiltering();
  await verifyV2121OverlapAndGrabTabFixes();
})().catch(e => {
  console.error(e);
  process.exit(1);
});
