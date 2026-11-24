const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('node:assert/strict');
const { webcrypto } = require('node:crypto');

const root = path.resolve(__dirname, '..');
const distChrome = path.join(root, 'dist', 'chrome');
const distFirefox = path.join(root, 'dist', 'firefox');

const JARGON_RE = /json|oauth|чанк|индекс/i;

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

    const manifestRaw = fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8');
    const manifest = JSON.parse(manifestRaw);
    assert.equal(manifest.manifest_version, 3, `${name} manifest_version === 3`);
    assert.equal(manifest.version, '2.1.6', `${name} version === 2.1.6`);

    for (const perm of manifest.permissions || []) {
      assert(!forbiddenPerms.has(perm), `${name} must NOT have permission: ${perm}`);
    }
    assert(!manifest.oauth2, `${name} must NOT have oauth2`);
    for (const host of manifest.host_permissions || []) {
      for (const bad of forbiddenHosts) {
        assert(!host.includes(bad), `${name} must NOT have Google host_permission: ${host}`);
      }
    }

    if (name === 'chrome') {
      assert.equal(manifest.background?.service_worker, 'background.js', 'chrome service_worker');
      assert(!manifest.browser_specific_settings, 'chrome has no browser_specific_settings');
    } else {
      assert.deepStrictEqual(manifest.background?.scripts, ['background.js'], 'firefox background.scripts');
      assert(manifest.browser_specific_settings?.gecko?.id, 'firefox gecko.id');
    }

    // storage.js before shared.js in content_scripts and in web_accessible_resources
    const coreCs = (manifest.content_scripts || []).find(cs => (cs.js || []).includes('shared.js'));
    assert(coreCs, `${name} content_scripts includes shared.js`);
    const storageIdx = coreCs.js.indexOf('storage.js');
    const sharedIdx = coreCs.js.indexOf('shared.js');
    assert(storageIdx !== -1 && storageIdx < sharedIdx, `${name} storage.js precedes shared.js in content_scripts`);

    const warResources = (manifest.web_accessible_resources || []).flatMap(w => w.resources || []);
    assert(warResources.includes('storage.js'), `${name} web_accessible_resources includes storage.js`);

    for (const rel of collectManifestFiles(manifest)) {
      assert(fs.existsSync(path.join(dir, rel)), `${name} missing manifest file: ${rel}`);
    }

    const bg = fs.readFileSync(path.join(dir, 'background.js'), 'utf8');
    assert(!bg.includes("importScripts('cloud.js')"), `${name} background.js must NOT include importScripts('cloud.js')`);

    const panel = fs.readFileSync(path.join(dir, 'panel.js'), 'utf8');
    assert(panel.includes('runtimeIsAlive'), `${name} panel.js includes runtimeIsAlive`);
    assert(panel.includes("getElementById('kp-floating-panel-host')"), `${name} panel.js includes kp-floating-panel-host cleanup`);

    const popupHtml = fs.readFileSync(path.join(dir, 'popup', 'popup.html'), 'utf8');
    assert(popupHtml.includes('v2.1.6'), `${name} popup.html includes v2.1.6`);
    assert(!popupHtml.includes('v2.1.2') && !popupHtml.includes('v2.1.4'), `${name} popup.html has no stale version`);
    const scriptStorageIdx = popupHtml.indexOf('<script src="../storage.js"');
    const scriptSharedIdx = popupHtml.indexOf('<script src="../shared.js"');
    assert(scriptStorageIdx !== -1 && scriptStorageIdx < scriptSharedIdx, `${name} popup.html loads ../storage.js before ../shared.js`);

    const jsFiles = collectJsFiles(dir);
    assert(jsFiles.length >= 6, `${name} has expected js files`);
    for (const jsFile of jsFiles) {
      new vm.Script(fs.readFileSync(jsFile, 'utf8'), { filename: jsFile });
    }
  }
  console.log('PASS: build manifests, no Google/OAuth leftovers, asset order, panel/popup checks, and JS syntax.');
}

function verifyNoTechJargon() {
  const popupHtml = fs.readFileSync(path.join(distChrome, 'popup', 'popup.html'), 'utf8');
  const visibleText = popupHtml
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ');
  assert(!JARGON_RE.test(visibleText), `popup.html visible text contains tech jargon: ${visibleText.match(JARGON_RE)?.[0]}`);

  const manifest = JSON.parse(fs.readFileSync(path.join(distChrome, 'manifest.json'), 'utf8'));
  assert(!JARGON_RE.test(manifest.name || ''), 'manifest.name must not contain tech jargon');
  assert(!JARGON_RE.test(manifest.description || ''), 'manifest.description must not contain tech jargon');

  const bg = fs.readFileSync(path.join(distChrome, 'background.js'), 'utf8');
  const errorMatches = [...bg.matchAll(/(?:new Error|error\s*:)\s*(['"`])((?:\\.|(?!\1).)*)\1/g)];
  assert(errorMatches.length > 0, 'background.js error strings extracted');
  for (const m of errorMatches) {
    assert(!JARGON_RE.test(m[2]), `background.js error text contains tech jargon: ${m[2]}`);
  }
  console.log('PASS: UI visible text, manifest metadata, and background.js error strings are free of tech jargon.');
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
    tabs: { create() {}, sendMessage() { return Promise.resolve(null); } },
    scripting: { executeScript() { return Promise.resolve(); } },
  };

  const context = vm.createContext({
    chrome,
    crypto: webcrypto,
    TextEncoder,
    URL,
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

(async () => {
  verifyBuilds();
  verifyNoTechJargon();
  await verifyStorageAndBackup();
})().catch(e => {
  console.error(e);
  process.exit(1);
});
