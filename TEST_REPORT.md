# Kufar+ v2.1.6 — Отчёт о тестировании

Обновлено: 2026-11-24 (Шаг 1.3 — Отказ от Google Drive/OAuth, синхронизация через браузер, бэкап и O(1)-поиск).

## Что проверено (Шаг 1.3)
- Полная пересборка `dist/chrome/` и `dist/firefox/` через `npm run build`.
- Отсутствие `cloud.js`, `manifest.base.json`, разрешений `identity`/`alarms`, `oauth2` и доменов Google в обоих билдах.
- Единое хранилище `storage.js` (синхронизация между устройствами через браузер + локальное зеркало + резервная копия) и O(1)-проверка чёрного списка в `content.js`.
- Повторный прогон `npm run verify` (`node scripts/build.mjs && node tests/test_auto.cjs`) на Node.js v26.13.1 — **PASS**.

## Автоматические проверки (`tests/test_auto.cjs`)
1. **Сборка и манифесты (`verifyBuilds`):**
   - Оба `manifest.json` (`MV3`, `v2.1.6`) валидны; нет `identity`, `alarms`, `oauth2` и Google-доменов; нет `cloud.js` и `manifest.base.json` в `dist/` — **PASS**.
   - Chrome: `service_worker: "background.js"`, без `importScripts('cloud.js')`; Firefox: `scripts: ["background.js"]` + `gecko.id` — **PASS**.
   - Порядок скриптов: `storage.js` перед `shared.js` в `content_scripts`, `web_accessible_resources` и `popup.html`; `panel.js` сохраняет `runtimeIsAlive` и очистку `kp-floating-panel-host`; синтаксис всех `.js` файлов проверен через `new vm.Script(...)` — **PASS**.
2. **Отсутствие техжаргона в интерфейсе (`verifyNoTechJargon`):**
   - Видимый текст `popup.html`, `manifest.json` (`name`, `description`), ошибки `parseBackup('broken')` и тексты ошибок `background.js` не содержат слов `JSON`, `OAuth`, `чанк`, `индекс` — **PASS**.
3. **Хранилище, синхронизация, бэкап и O(1) (`verifyStorageAndBackup`):**
   - 1200 записей (кириллица, заметки, эмодзи) сохраняются в `storage.sync` с соблюдением квот Chrome (`< 8192` байт на ключ, `<= 102400` байт всего) и полностью восстанавливаются во втором браузере — **PASS**.
   - Очистка хвостовых ключей `kpSync_*` при уменьшении списка с 1200 до 5 записей — **PASS**.
   - Переполнение (> 100 КБ, 3000 записей с длинными заметками) корректно переходит в `local_fallback` (`reason: 'quota'`) без потери данных — **PASS**.
   - Миграция локальных `settings` v2.1.6 и очистка устаревших ключей `kpCloud*`, `kpGoogleToken`, `kpFirefoxDesktopClientSecret` в `onInstalled` без затрагивания `settings` — **PASS**.
   - Защита локального зеркала при повреждённой/частичной синхронизации — **PASS**.
   - `buildSellerIndex` на 1500 записей (`Set`/`Map`, `has`/`get`/`size`) и использование `sellerIndex.has` в `isBlocked` в `content.js` — **PASS**.
   - Экспорт, разбор (`v2`, `legacy`, `list`, ошибка на некорректном файле) и мягкое слияние резервной копии (сохранение заметок, приоритет ручного имени, без дублей) — **PASS**.
   - Регрессионный тест `mergeBackup` с `KufarPlus.sanitize`: импорт XSS-строки/плейсхолдера с `nameSource: 'manual'` не стирает валидное имя, невалидный ID не попадает в `blockedSellers` и `stats`, соблюдается `added + updated + kept === total` — **PASS**.

## Ограничения
- Автотесты используют локальную модель `chrome.storage.local` и `chrome.storage.sync` в Node `vm`; живая синхронизация между профилями браузера и работа на страницах `kufar.by` требуют ручной проверки в браузере.
