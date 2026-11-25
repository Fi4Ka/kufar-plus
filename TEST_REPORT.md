# Kufar+ v2.1.6 — Отчёт о тестировании

Обновлено: 2026-11-24 (Шаг 1.4 — Пассивный перехват данных, скрытие отдельных объявлений, режимы отображения и отмена).

## Что проверено (Шаг 1.4)
- Пассивный перехватчик `src/page_interceptor.js` (`world: "MAIN"`, `run_at: "document_start"`) в `dist/chrome/` и `dist/firefox/`.
- Инкрементальное обновление DOM в `content.js` без `setInterval`, `findCardSlot` для Grid/Flex-сеток без хэшированных классов React/Next.js.
- Быстрые кнопки на карточках, скрытие 1 объявления и продавца, режимы `'remove'` и `'collapse'`, отмена (Undo).
- Прогон `npm run verify` (`node scripts/build.mjs && node tests/test_auto.cjs`) на Node.js v26.13.1 — **PASS** (все 6 наборов проверок).

## Автоматические проверки (`tests/test_auto.cjs`)
1. **Сборка, манифесты и статические политики (`verifyBuilds`):**
   - `page_interceptor.js` подключён первым в `content_scripts` (`run_at: "document_start"`, `world: "MAIN"`); `storage.js` перед `shared.js` — **PASS**.
   - Отсутствие `setInterval` в `content.js` и отсутствие хэшированных CSS-классов React/Next.js в `src/` — **PASS**.
   - Валидность манифестов (`MV3`, `v2.1.6`), отсутствие `cloud.js` / Google OAuth, синтаксис всех `.js` файлов (`new vm.Script`) — **PASS**.
2. **Отсутствие техжаргона в интерфейсе (`verifyNoTechJargon`):**
   - Видимый текст `popup.html`, метаданные `manifest.json`, строки интерфейса `content.js` и ошибки `background.js` не содержат слов `JSON`, `OAuth`, `чанк`, `индекс` — **PASS**.
3. **Хранилище `storage.sync`, миграция и бэкап (`verifyStorageAndBackup`):**
   - 1200 записей в `storage.sync` (`< 8192` Б/ключ), очистка хвостов, переполнение в `local_fallback`, миграция v2.1.6, защита от частичной синхронизации, `O(1)` `buildSellerIndex`, мягкое слияние и регрессионный тест `mergeBackup` с `KufarPlus.sanitize` — **PASS**.
4. **Пассивный перехватчик (`verifyPageInterceptor`):**
   - Фильтрация URL `isKufarUrl`, извлечение записей из поискового ответа / `ad_link` / `__NEXT_DATA__` и защита от циклических ссылок — **PASS**.
   - Пассивный `fetch` (оригинальный `Response` неизменён), `XHR`, кэш-ответ на `KUFAR_PLUS_REQUEST_CACHE_V1` и SPA-навигация `KUFAR_PLUS_NAV_V1` — **PASS**.
5. **Скрытые объявления и режимы (`verifyHiddenAdsAndModes`):**
   - `hiddenDisplayMode: 'collapse'` и 220 записей `hiddenAds` в `storage.sync` (`< 8192` Б/ключ), экспорт/импорт/слияние без дублей и `O(1)` `buildAdIndex` — **PASS**.
6. **Карточки, режимы скрытия и отмена (`verifyContentCardHidingAndUndo`):**
   - `findCardSlot` выбирает прямой слот Grid/Flex-контейнера; режим `'remove'` ставит `.kp-hidden-card`, `'collapse'` ставит `.kp-collapsed-card` и `.kp-collapsed-strip` без удаления узлов; отмена мгновенно возвращает карточку (для лота и для продавца) — **PASS**.

## Ограничения
- Автотесты используют локальные модели DOM и `chrome.storage` в Node `vm`; живой перехват ленты, SPA-переходы и вёрстка на реальных страницах `kufar.by` требуют ручной проверки в браузере.
