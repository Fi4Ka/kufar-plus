# Kufar+ v2.2.0 — Отчёт о тестировании

Обновлено: 2026-11-25 (Шаг 1.5 — Независимые заметки, магнитный язычок, тёмная тема без вспышки и поддомены Kufar).

## Что проверено (Шаг 1.5)
- Версия `2.2.0` синхронизирована в `package.json`, `dist/{chrome,firefox}/manifest.json` и `popup.html`.
- Поддержка поддоменов (`https://kufar.by/*`, `https://*.kufar.by/*`, включая `auto.kufar.by` и `re.kufar.by`) и ссылок `/vi/<digits>`.
- Независимые заметки к продавцам и объявлениям (`sellerNotes`, `adNotes`), магнитный язычок с быстрыми переключателями и счётчиком, тёмная тема без белой вспышки.
- Прогон `npm run verify` (`node scripts/build.mjs && node tests/test_auto.cjs`) на Node.js v26.13.1 — **PASS** (все 8 наборов проверок).

## Автоматические проверки (`tests/test_auto.cjs`)
1. **Сборка, манифесты и статические политики (`verifyBuilds`):**
   - `v2.2.0`, 4 блока `content_scripts` и `web_accessible_resources` с `kufar.by/*` и `*.kufar.by/*`, `page_interceptor.js` первым (`document_start`, `MAIN`), `storage.js` перед `shared.js`, без `setInterval` и хэшированных CSS-классов — **PASS**.
2. **Отсутствие техжаргона в интерфейсе (`verifyNoTechJargon`):**
   - Видимый текст `popup.html`, метаданные `manifest.json`, строки интерфейса `content.js`, `panel.js`, `popup.js` и ошибки `background.js` не содержат слов `JSON`, `OAuth`, `чанк`, `индекс` — **PASS**.
3. **Хранилище `storage.sync`, миграция и бэкап (`verifyStorageAndBackup`):**
   - 1200 записей в `storage.sync` (`< 8192` Б/ключ), очистка хвостов, переполнение в `local_fallback`, миграция, защита от частичной синхронизации, `O(1)` `buildSellerIndex`, мягкое слияние и регрессионный тест `mergeBackup` — **PASS**.
4. **Пассивный перехватчик (`verifyPageInterceptor`):**
   - `isKufarUrl`, `extractRecordsFromPayload`, пассивный `fetch`/`XHR`, кэш-ответ и SPA-навигация — **PASS**.
5. **Скрытые объявления и режимы (`verifyHiddenAdsAndModes`):**
   - `hiddenDisplayMode: 'collapse'`, 220 `hiddenAds` в `storage.sync`, бэкап и `O(1)` `buildAdIndex` — **PASS**.
6. **Карточки, режимы скрытия и отмена (`verifyContentCardHidingAndUndo`):**
   - `findCardSlot`, `'remove'`/`.kp-hidden-card`, `'collapse'`/`.kp-collapsed-strip`, строгие проверки `postMessage`, Undo/Restore — **PASS**.
7. **Независимые заметки и поддомены (`verifyStandaloneNotesAndSubdomains`):**
   - `K.isKufarHost` (`auto.kufar.by`, `re.kufar.by`, отклонение `evil-kufar.by`), `/vi/<digits>` в `shared.js` и `page_interceptor.js`, миграция заметок из ЧС, `buildNoteIndexes`, `storage.sync` (`< 8192` Б/ключ), слияние в бэкапе, превью `.kp-card-note-badge`, сохранение заметки при разблокировке, `kp:stats-updated` и белый список `kp:quick-toggle` — **PASS**.
   - Регрессионные тесты #57: двусторонняя синхронизация `blockedSellers[].note` ↔ `sellerNotes[].note` в `mergeBackup` (legacy `v2.1.6` и `v2.2`) и поддержка поддоменов `auto.kufar.by`/`re.kufar.by` в `background.js` (`KP_FETCH_BLOCKED_ADS` и `action.onClicked`) — **PASS**.
8. **Тёмная тема и магнитный язычок (`verifyPanelAndDarkTheme`):**
   - Синхронная анти-вспышка в `theme.js` (`data-kp-theme="dark"`, `colorScheme="dark"` до ответа `chrome.storage.local.get`), контрастная логика для полупрозрачных плашек (`rgba(255,255,255,0.75)`) и пастельных пузырей чата, проверки `panel.js` (`runtimeIsAlive`, `kp-floating-panel-host`, `kp:stats-updated`, `kp:quick-toggle`) — **PASS**.

## Ограничения
- Автотесты используют локальные модели DOM и `chrome.storage` в Node `vm`; визуальная проверка тёмной темы, язычка и работы на `auto.kufar.by` / `re.kufar.by` выполняется вручную в браузере.
