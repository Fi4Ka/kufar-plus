# Kufar+ v2.2.1 — Отчёт о тестировании

Обновлено: 2026-11-27 (UX-фикс `v2.2.1` — перенос списка через буфер обмена в 2 клика и очистка ручных форм ссылок в popup).

## Что проверено (`v2.2.1`)
- Версия `2.2.1` синхронизирована в `package.json`, `dist/{chrome,firefox}/manifest.json` и `popup.html`.
- Компактный код переноса `encodeTransferCode` / `decodeTransferCode` (`KUFARPLUS:` и fallback `KUFARPLUS0:`), защита от переполнения (> 512 КБ и zip-bomb) и очистка разметки `popup.html` (без ручных форм ссылок).
- Прогон `npm run verify` (`node scripts/build.mjs && node tests/test_auto.cjs`) на Node.js v26.13.1 — **PASS** (все 9 наборов проверок).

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
9. **Перенос через буфер обмена и чистый popup (`verifyTransferCodeAndCleanPopup`):**
   - `encodeTransferCode` + `decodeTransferCode` (200 продавцов, `KUFARPLUS:` короче сырого бэкапа, устойчивость к пробелам/переносам строк из мессенджеров, мягкое слияние через `mergeBackup`) — **PASS**.
   - Fallback `KUFARPLUS0:` без `CompressionStream` и поддержка обычного бэкапа; отклонение битого кода (без техжаргона `gzip`/`base64`), > 512 КБ и zip-bomb (2.5 МБ) — **PASS**.
   - Разметка `dist/{chrome,firefox}/popup/popup.html`: отсутствуют ручные формы ссылок, присутствуют `transferCopyBtn`, `transferPasteBtn`, `transferPasteBox`, `currentPageBar`, `backup-file-details` — **PASS**.

## Ограничения
- Автотесты используют локальные модели DOM и `chrome.storage` в Node `vm`; визуальная проверка тёмной темы, язычка и работы на `auto.kufar.by` / `re.kufar.by` выполняется вручную в браузере.
