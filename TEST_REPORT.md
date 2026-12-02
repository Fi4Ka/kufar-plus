# Kufar+ v2.6.0 — Отчёт о тестировании

Обновлено: 2026-12-02 (`v2.6.0` — аудит безопасности, производительности и качества P0–P3).

## Что проверено (`v2.6.0`)
- Версия `2.6.0` синхронизирована в `package.json`, `dist/{chrome,firefox}/manifest.json` и `popup.html`.
- Прогон `npm run verify` (`node scripts/build.mjs && node tests/test_auto.cjs`) — **PASS** (все 21 набор проверок).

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
   - Синхронная анти-вспышка в `theme.js` (`data-kp-theme="dark"`, `colorScheme="dark"` до ответа `chrome.storage.local.get`), контрастная логика для полупрозрачных плашек (`rgba(255,255,255,0.75)`) и пастельных пузырей чата, пропуск лишнего `apply()` при `storage.onChanged` без смены `siteTheme`, `data-kp-recheck` при `recolor()`, `isLightOnlyLinearGradient` (`data-kp-fade="1"`), тёмный стиль чекбоксов в `popup.css`, проверки `panel.js` (`runtimeIsAlive`, `kp-floating-panel-host`, `kp:stats-updated`, `kp:quick-toggle`) — **PASS**.
9. **Перенос через буфер обмена и чистый popup (`verifyTransferCodeAndCleanPopup`):**
   - `encodeTransferCode` + `decodeTransferCode` (200 продавцов, `KUFARPLUS:` короче сырого бэкапа, устойчивость к пробелам/переносам строк из мессенджеров, мягкое слияние через `mergeBackup`) — **PASS**.
   - Fallback `KUFARPLUS0:` без `CompressionStream` и поддержка обычного бэкапа; отклонение битого кода (без техжаргона `gzip`/`base64`), > 512 КБ и zip-bomb (2.5 МБ) — **PASS**.
   - Разметка `dist/{chrome,firefox}/popup/popup.html`: отсутствуют ручные формы ссылок, присутствуют `transferCopyBtn`, `transferPasteBtn`, `transferPasteBox`, `currentPageBar`, `backup-file-details` — **PASS**.
10. **Базовые фильтры ленты (`verifyBasicFeedFilters`):**
   - `page_interceptor.js`: извлечение `priceByn` (`"100"` → `1`, `"15000"` → `150`, `"0"` → `0`), `isNegotiable` и `companyAd: true` — **PASS**.
   - `shared.js` + `storage.js`: нормализация `minusWords` (до 100 слов, до 60 симв., без HTML), отсутствие `fl` в `storage.sync` при дефолтах, 80 минус-слов + 3 тумблера в `< 8192` Б/ключ, перенос и слияние `minusWords` без дублей — **PASS**.
   - `content.js`: `evaluateCardFilters` (минус-слова, `0 / 1 BYN` без ложного срабатывания на «Договорная», `10 р.`, `1,50 р.`, USD-объявления `$500` и `1 500 BYN · Доставка 0 р.`, «Договорная», «Магазин / компания»), режимы `'remove'` / `'collapse'` / `showHiddenCards: true` / `enabled: false`, `dispatchStats` без двойного подсчёта, сохранение всех 3 тумблеров при переносе в чистый браузер (`mergeBackup(K.sanitize(K.defaults), ...)`) и UI-элементы фильтров в `popup.html` / `panel.js` — **PASS**.
11. **Память ленты, трекер цен и строка Мин/Медиана (`verifyPriceTrackerSeenAndMedian`):**
   - `KufarPriceTracker`: ёмкость 10 000 записей (вытеснение самой старой нетронутой записи и сохранение MRU) для цен и просмотренных, `flush()` + `load()`, игнорирование `0` и `1` BYN — **PASS**.
   - Дельта цен (`500 → 400` за 12 дней → `↓ -100 BYN • 12 дн.`, без изменения → `null`) и `computePriceStats` (нечётный/чётный наборы, фильтрация `0`/`1`/`NaN`/отрицательных, `median: null` при `< 2`) — **PASS**.
   - Интеграция в `content.js`: `.kp-seen-card` по `dimSeenAds`, `.kp-price-delta.kp-price-down` при снижении цены, `#kp-price-stats-bar` с динамическим пересчётом при включении фильтра — **PASS**.
   - Настройки `dimSeenAds`, `trackPriceChanges`, `showPriceStatsBar` в `storage.sync` (`ds`/`tp`/`ps: 0` только при `false`), перенос через `encodeTransferCode`/`decodeTransferCode` и наличие `#analyticsSection`, `#dimSeenAds`, `#trackPriceChanges`, `#showPriceStatsBar` в `popup.html` — **PASS**.
12. **Закладки-слепки объявлений (`verifySnapshotBookmarks`):**
   - `snapshots_db.js` (мок локальной базы): сохранение слепка (заголовок, цена, история цен, описание, JPEG-миниатюра, заметка, папка, теги), отклонение `image/svg+xml` и сторонних URL, проверка `isAllowedKufarImageUrl`, soft-upsert с сохранением метаданных и слиянием истории цен, фильтрация (`folder`/`unfiledOnly`/`tag`/`query` с `ё → е`/`status`) и `updateSnapshotMeta` — **PASS**.
   - `background.js`: проверка статуса `404` переводит слепок в `'removed'` с полным сохранением всех сохранённых полей; чужой `sender.id` отклоняется — **PASS**.
   - `content.js`: `extractDetailSnapshotData()`, `saveAdSnapshot({ fromDetailPage: true })` и `detectRemovedAdPage()` («Объявление не найдено» → `KP_SNAPSHOT_MARK_REMOVED`) — **PASS**.
   - Разметка `dist/{chrome,firefox}/popup/popup.html`: присутствуют `#snapshotsDetails`, `#snapshotsCount`, `#snapshotFolderFilter`, `#snapshotTagFilter`, `#snapshotSearch`, `#snapshotsList`, `#snapshotViewerDialog`, `#currentPageSnapshotBtn` — **PASS**.
13. **Профили фильтров, надёжные продавцы, ПКМ и Сейф-чек (`verifyProfilesTrustedContextAndSafeCheck`):**
   - Профили фильтров (`general`/`auto`/`re`): `K.profileForHost`, миграция legacy `filters`, `storage.sync` (`< 8192` Б/ключ), `mergeBackup` с инвариантом `stats`, изоляция профиля `auto` на `auto.kufar.by` — **PASS**.
   - Надёжные продавцы (`trustedSellers`): `O(1)` `buildTrustedIndex`, взаимоисключение с `blockedSellers` с сохранением `sellerNotes`, иммунитет к фильтрам и бейдж `.kp-trusted-badge` — **PASS**.
   - Авто-предложение в ЧС на 3-м скрытом лоте одного продавца (`.kp-toast-action`) — **PASS**.
   - Шеринг без личных заметок (`encodeTransferCode(settings, { stripNotes: true })`) очищает `sellerNotes`, `adNotes` и `blockedSellers[].note`, сохраняя списки и профили — **PASS**.
   - ПКМ `contextMenus` (`kp-add-minus-word` на `kufar.by`/`*.kufar.by`, отправка `KP_ADD_MINUS_WORD` и fallback на `storage.local`, `handleAddMinusWord`) и UI-элементы профилей, надёжных и Сейф-чека в `popup.html` — **PASS**.
14. **Метка выгодной цены и пассивный индикатор продавца (`verifyDealBadgeAndSellerSignal`):**
   - `computeDealDiscount`: отсекает `< 10` карточек, `0`/`1` BYN, скидку `< 25%` и `>= 99%`, возвращает `{ pct: 30, label: 'Выгодно: -30% от медианы' }` при `700` vs медиана `1000` (`count: 10`) — **PASS**.
   - `content.js` + `price_tracker.js`: `isComparableListingPage` (`false` на главной `/`, `/l`, `/l/r~belarus`, `/user/*`, `/item/*` и при «Все объявления в Беларуси», `true` в поиске и категориях), `.kp-deal-badge` и `#kp-price-stats-bar` не рендерятся на главной и при `< 10` карточках, появляются в поиске при `>= 10` и снимаются при фильтрации `< 10` или `showDealBadge: false`; пассивный 3-уровневый индикатор доверия (`0` фоновых `fetch()`, `rating`/`reviewsCount` в `page_interceptor.js` и `kpSellerSignalsV1` LRU 10 000, `classifySellerSignal` `'green'`/`'amber'`/`'red'` с `reasons`, обводки `kp-trust-card-*`, `.kp-seller-signal`, `.kp-trust-tooltip`, `#kp-detail-seller-signal` + `.kp-detail-trust-tooltip`) — **PASS**.
   - Настройки `showDealBadge`/`showSellerSignal` (`db`/`ss: 0` только при `false`), перенос, `#showDealBadge`/`#showSellerSignal` в `popup.html` и сохранение таймера Сейф-чека при `stripNotes` — **PASS**.
15. **Регрессионные фиксы по ручному тестированию (`verifyScreenshotBugfixes`):**
   - Ссылки `/vi/<slug>/<id>` (`auto.kufar.by`, `re.kufar.by`) и валюта `Б` / `Br` без ложного срабатывания на `Б/у`, медиана на `/shiny-diski?query=шины` и `/cars?bra=dodge` — **PASS**.
   - Минус-слова по полному тексту карточки + нормализация `ё → е` (`dodge`, `колеса` → `Колёса`) — **PASS**.
   - Кнопки `.kp-btn-unblock`, «Вернуть лот», `.kp-btn-trust`, скрытие накладок по `:hover`, `#kp-profile-trust-btn` и `#kp-detail-seller-signal` внутри `#kp-profile-action`, `KP_GET_PAGE_CONTEXT` и защита `findCardSlot` от сайдбара на `/user/<id>` — **PASS**.
   - Тёмная тема: белый `linear-gradient(..., transparent, ...)` + белый фон (`data-kp-fade="1"` + `data-kp-bg="surface"`), `::before`/`::after` фэйды и `[role="listbox"] [role="option"]` в `theme.css` — **PASS**.
   - `kpSnapshotsUpdatedAt` в `background.js`/`popup.js`, закрытие `#snapshotViewerDialog` при сохранении и `#filterProfileHint` в `popup.html` — **PASS**.
16. **5-вкладочный редизайн окна настроек (`verifyPopupTabsRedesign`):**
   - Наличие `#kpMainTabs` (`role="tablist"`), 5 вкладок (`ЧС`, `Фильтры`, `Заметки`, `Слепки`, `Копия`), 5 панелей, счётчиков и `#tabBackupDot`, а также всех прежних DOM ID в `dist/{chrome,firefox}/popup/popup.html` (`v2.5.0`) — **PASS**.
   - Стили `.kp-main-tabs`, `.kp-tab-btn.is-active`, `.kp-tab-solo-details` и `prefers-reduced-motion` в `popup.css`; в `popup.js` — `kpPopupActiveTab`, клавиши `ArrowLeft`/`ArrowRight`/`Home`/`End`, автооткрытие `#notesDetails` и `#snapshotsDetails` (`refreshSnapshots()`), скрытие `#kpMainTabs` в `#helpPage`, отсутствие `innerHTML` и техжаргона — **PASS**.
17. **Проверка цены в слепках и общие фильтры (`verifySnapshotPriceCheckAndUnifiedFilters`):**
   - `extractBynPriceFromHtml` (`#__NEXT_DATA__` `42000 → 420`, `350 Б`, `2 500 Br`, `199 BYN`, защита от `Б/у`/доставки/«Договорная») и `KP_SNAPSHOT_CHECK_STATUS` (`500 → 420 BYN` за `1` `fetch`, `deltaByn: -80`, обновление `priceHistory` без дублей); `.snapshot-price-delta` (`.is-down`/`.is-up`), пакетная проверка «Проверить все слепки» (`#snapshotCheckAllBtn`, `#snapshotBatchStatus`, `BATCH_CHECK_DELAY_MS = 1500`, `MAX_BATCH_SNAPSHOT_CHECKS = 25`, отмена, автопауза при `>= 2` ошибках подряд) и сортировка слепков (`#snapshotSortSelect`: `newest`/`price_drop`/`price_asc`/`price_desc`, `sortSnapshots`, `getSnapshotDeltaByn`, `kpSnapshotSort`) в `popup/*` — **PASS**.
   - `unifiedFilters`: `K.getActiveFilters` возвращает `'general'` для `auto.kufar.by`/`re.kufar.by`, `uf: 1` в `storage.sync` только при `true`, сохранение в переносе и `mergeBackup`, запись минус-слов из `content.js` и ПКМ `background.js` в `'general'`, `#unifiedFilters` в `popup.html` — **PASS**.
18. **Морфология минус-слов, тултипы и очистка панели (`verifyRussianStemmingTooltipsAndPanelCleanup`):**
   - `K.russianStem` / `K.matchesMinusWord` + `evaluateCardFilters`: `ламповый` → `Ламповые часы`, `четырех ламповая`, `для лампового усилителя` (но не `лампа настольная`); `битый` → `битая`/`битое`/`битые` (но не `кабинет`/`орбита`); фраза `ламповый усилитель`, латиница `dodge` и `б/у` — **PASS**.
   - Отсутствие нативного `title` (используется `aria-label`) на `.kp-seller-signal` и `#kp-detail-seller-signal`; в `content.css` стили `#kp-profile-action .kp-btn-note` и `.kp-seen-card:hover { opacity: 1 }`; в `panel.js` удалена `.kp-quick` при сохранении `.kp-topbar`, счётчика `Скрыто:` и язычка `K+` — **PASS**.
19. **Доработки по 10 скриншотам (`verifyTenScreenshotsFixes`):**
   - `KP_FETCH_BLOCKED_ADS` возвращает `adOwners`; `resolveBlockedSellerId` разблокирует продавца на `/user/<uuid>`, на заблокированной карточке нет дублей «Скрыть продавца» / «✓ В надёжные» — **PASS**.
   - Подсветка ЧС при `enabled: false` (`.kp-blocked-revealed`, `.kp-blocked-marker`, «Разблокировать» без скрытия) — **PASS**.
   - Телефон и заметки у «Надёжных продавцов» (`K.cleanPhone`, компактный синк + `mergeBackup`, пассивный `tel:` захват с `0` `fetch()`, строка `Телефон:` в тултипе, редактирование в `popup.js`) — **PASS**.
   - Перетаскивание `#kp-blacklist-status` (`.kp-status-grip`, `kpStatusBadgePos`), язычок `K+` (`TAB_W = 44`, `clientWidth`, `.kp-window.kp-dark`, без `color-scheme:light!important`), счётчики `totalOnPage`/`visibleOnPage` (`KP_PING`), `#filtersMatchSummary` в `popup.html` и свободное сворачивание `#notesDetails`/`#snapshotsDetails` — **PASS**.
20. **Честная аналитика (`v2.5.0` — `price_tracker.js`, `content.js`, `popup.html`):**
   - `computePriceStats` вычисляет `p25`, `p75`, `spreadRatio`; `computeDealDiscount` отсекает разнородные выборки (`p75 / p25 > 4`, `DEAL_MAX_SPREAD_RATIO = 4`) и аномальные скидки `> 75%` (`DEAL_MAX_DISCOUNT_PCT = 75`), сохраняя валидный диапазон `25–75%` на однородной выборке — **PASS**.
   - `updatePriceStatsBar` выводит `(по N ценам на странице)`; `applySeenAndPrice` продолжает записывать цену в `observePrice` для слепков, но не рендерит `.kp-price-delta` в ленте; `#trackPriceChanges` удалён из `dist/{chrome,firefox}/popup/popup.html` — **PASS**.
   - `classifySellerSignal({ companyAd: true })` без стажа/отзывов/лотов и вне списка надёжных возвращает `level: 'shop'` (на карточке `.kp-shop-card` и `.kp-seller-signal.kp-signal-shop`), а при наличии реальных данных или статуса «Надёжный» работает 3-уровневая оценка `'green'`/`'amber'`/`'red'` — **PASS**.
21. **Новые возможности `v2.6.0` (`verifyV26Features`):**
   - `hideVip` скрывает VIP (`meta.isVip` и DOM `VIP`/`ТОП`, игнорирует `Халва`, уважает иммунитет «Надёжных»); `hideAds` скрывает рекламные слоты сетки (без `/item/`/`/vi/` + «Реклама»/`adfox_`) через `.kp-hidden-promo-ad` и снимает при выключении — **PASS**.
   - Поиск по фото на `/item/`: прямая ссылка `<a id="kp-photo-search-btn" target="_blank" rel="noopener noreferrer">` в `#kp-profile-action` на Google Lens (без `#kp-photo-search-wrap` и `.kp-photo-search-menu`); `#snapshotLensLink` в `dist/{chrome,firefox}/popup/popup.html` — **PASS**.
   - Метрики `re.kufar.by` (`computeSqmPrice` → `.kp-stats-sqm` «Медиана за м²» в `#kp-price-stats-bar` без дублирующего `.kp-metric-badge` на карточке) и `auto.kufar.by` (`page_interceptor.js` не извлекает `areaSqm` на `auto.*`, `computeSubdomainMetric` возвращает только `km_per_year`, `position: static !important` у `.kp-metric-badge` в `content.css`), отключение при `showSubdomainMetrics: false` — **PASS**.
   - Плюс-слова (`evaluateCardPlusWords` с русским стеммингом, `.kp-plus-card`, `.kp-plus-badge`), компактный синк (`da`, `vp`, `pw`, `sm`) + `mergeBackup`, все 7 новых ID в `popup.html`, `0` `innerHTML` и `0` техжаргона — **PASS**.
22. **Исправления аудита `v2.6.0` (Раунд 1 и Раунд 2, `verifyAuditV26Fixes` и `.github/workflows/ci.yml`):**
   - **P0 манифесты:** `dist/firefox/manifest.json` (`kufar-plus@kufarplus.addon`, без `@example.org`, `data_collection_permissions.required: ['none']`, `background.scripts` с `storage.js`/`shared.js`/`snapshots_db.js`/`background.js`), `dist/chrome/manifest.json` (`use_dynamic_url: true`, `resources: ['popup/popup.html', 'popup/popup.css', 'popup/popup.js', 'storage.js', 'shared.js']` без `price_tracker.js`, `host_permissions` без дублей, обновлённый `name`) — **PASS**.
   - **P1/P2 (`snapshots_db.js`, `background.js`, `theme.js`, `price_tracker.js`, `content.js`):** валидация `imageUrl` в `saveSnapshot`, `listSnapshotsAndSummary`, `mergePriceHistory`, `fallbackSaveMinusWordToLocal` с сохранением `plusWords`/`hideAds`/`hideVip` и инкрементом `kpSyncRev`, отсутствие мутации `style.colorScheme` и `applyIfThemeChanged()` в `theme.js`, раздельные dirty-флаги (`markSeen` + `flush` пишет только `kpSeenAdsV1`), `data-kp-hide-reason`, `characterData: true` + `invalidateCardCaches(mutatedCard)` + `pendingRoots.add(mutatedCard)` — **PASS**.
   - **P1/P2/P3 (`shared.js`, `storage.js`, `panel.js`, `popup.js`, `content.js`):** `K.withSettingsLock` (Web Locks на `chrome-extension:`/`moz-extension:`, без `navigator.locks` на `https:`), `setIframeSrc` + `parentOrigin=` + `trustedPanelOrigin` в `panel.js`, fallback `parentOrigin` в `trustedParentOrigin()` и `'panel.js'` в `connectToOpenTab()`, отсутствие `postMessage(..., '*')`, `confirmSnapshotRemoval`, `safeAdUrl(item)`, сохранение `url` у `hiddenAds` в `storage.sync` и `mergeBackup`, `aria-labelledby="kp-note-modal-title"`; в `.github/workflows/ci.yml` убран двойной `verify`, добавлена проверка на `innerHTML`/`eval`/`new Function` и манифесты — **PASS**.

## Ограничения
- Автотесты используют локальные модели DOM и `chrome.storage` в Node `vm`; визуальная проверка тёмной темы, язычка и работы на `auto.kufar.by` / `re.kufar.by` выполняется вручную в браузере.
