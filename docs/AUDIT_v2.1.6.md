# Аудит кодовой базы KufarPlus `v2.1.6` (Шаг 1.1)

> Дата аудита: 2026-11-24  
> База: `KufarPlus_v2.1.6_FullSource.zip` (распакована в корне репозитория `d:\kufar-plus`)  
> Статус: read-only аудит завершён, исходный код расширения не изменялся.

---

## 1. Целостность базы и Baseline автотестов

### Состав репозитория `v2.1.6`
- `chrome/kufar-plus/` — **17 файлов** (полный комплект, уникальных файлов относительно Firefox нет).
- `firefox/kufar-plus/` — **17 файлов** (полный комплект, уникальных файлов относительно Chrome нет).
- `tests/test_auto.cjs` — 6 643 B (74 строки).
- `TEST_REPORT.md` — 3 396 B (отчёт от 2026-11-04).
- Оба `manifest.json` валидны как JSON (подтверждено через Python 3.12).

### Baseline `tests/test_auto.cjs`
- **Статус:** `BLOCKED` (0 тестов выполнено).
- **Причина 1 (окружение):** в системе отсутствуют `node`, `bun` и `deno` (доступен только `Python 3.12`). Для запуска `scripts/build.mjs` и JS-тестов на Шаге 1.2 необходимо установить Node.js LTS (либо согласовать альтернативный раннер).
- **Причина 2 (код теста):** в `tests/test_auto.cjs:2` захардкожен Linux-путь `const root='/mnt/data/kufar_v216_work/';` — тест упадёт с `ENOENT` на Windows/локальной машине даже после установки Node.js.
- **Область покрытия текущего теста:** `tests/test_auto.cjs` проверяет **исключительно `cloud.js`** (синк с Google Drive). На Шаге 1.2 нужно заменить захардкоженный путь на `path.resolve(__dirname, '..')`, а на Шаге 1.3 — перевести тесты с удаляемого `cloud.js` на чанкованный `storage.sync`, файловый бэкап и `Set`/`Map`-поиск.

---

## 2. Diff `chrome/kufar-plus/` vs `firefox/kufar-plus/`

### Идентичны побайтно (9 из 17 файлов, SHA256 совпадает)
- `shared.js` (10 684 B), `content.js` (16 483 B), `content.css` (2 954 B)
- `theme.js` (8 573 B), `theme.css` (1 338 B)
- `icons/icon16.png`, `icon32.png`, `icon48.png`, `icon128.png`

*(В коде везде используется `chrome.*`; Firefox MV3 поддерживает этот alias, обращений к `browser.*` нет.)*

### Различаются (8 из 17 файлов)

| Файл | Chrome | Firefox | Суть расхождений | Решение для слияния в `src/` (Шаг 1.2) |
| --- | ---: | ---: | --- | --- |
| `manifest.json` | 2 424 B | 2 346 B | Chrome: `background.service_worker: "background.js"`, блок `oauth2`. Firefox: `background.scripts: ["cloud.js", "background.js"]`, `browser_specific_settings.gecko` (`id: kufar-plus@example.org`, `strict_min_version: 128.0`). Остальное идентично (`MV3`, `v2.1.6`, `permissions`, `host_permissions`, `content_scripts`, `web_accessible_resources`). | Общий шаблон `src/manifest.base.json` + генерация отличий в `scripts/build.mjs` для `dist/chrome` и `dist/firefox`. |
| `background.js` | 9 963 B | 9 936 B | Единственное отличие: строка 1 в Chrome — `importScripts('cloud.js');`. В Firefox `cloud.js` подключается через `manifest.json`. | Единый `src/background.js` (на Шаге 1.2 префикс `importScripts` инжектируется сборщиком только в Chrome; на Шаге 1.3 `cloud.js` удаляется полностью). |
| `panel.js` | 16 220 B | 15 273 B | **Критичная находка (не облачная!):** в Chrome есть 2 фикса живучести при перезагрузке расширения, которых нет в Firefox: `runtimeIsAlive()` (`:67-79`, перезагрузка вкладки вместо падения мёртвого контекста) и очистка осиротевшего `#kp-floating-panel-host` перед монтированием (`:98-103`). | Взять **Chrome-версию** в `src/panel.js` — оба фикса совместимы с Firefox MV3 и убирают баг наложения оверлея. |
| `popup/popup.html` | 14 317 B | 15 339 B | В Firefox добавлен блок `<details id="firefoxOAuthSettings">` (`:59-66`, изначально скрыт `hidden`). Также выявлен рассинхрон версии в футере: Chrome `:86` пишет `v2.1.2`, Firefox `:94` пишет `v2.1.4` при `2.1.6` в манифестах. | Взять **Firefox-версию** в `src/popup/popup.html` (надмножество: OAuth-блок показывается только при наличии `gecko`), синхронизировав футер с `manifest.json` (`v2.1.6`). В Шаге 1.3 весь блок облака удалится единым диффом. |
| `popup/popup.css` | 16 301 B | 16 989 B | Строки `1-183` идентичны; в Firefox `:185-191` добавлены стили `.firefox-oauth-settings`. | Взять **Firefox-версию** в `src/popup/popup.css` (на Шаге 1.3 удалить `.cloud-*` и `.firefox-oauth-settings`). |
| `popup/popup.js` | 27 825 B | 29 523 B | Идентичны, кроме Firefox-блока `:448-475` (хранение `kpFirefoxDesktopClientSecret`). Детект `browser_specific_settings?.gecko` (`chrome:566` / `ff:594`) уже общий. | Взять **Firefox-версию** в `src/popup/popup.js` на Шаг 1.2 (безопасно для Chrome); на Шаге 1.3 удалить всю облачную логику (`:448-621`). |
| `cloud.js` | 32 006 B | 32 923 B | Firefox добавляет `DESKTOP_SECRET_KEY` / `firefoxDesktopClientSecret()` и передачу `client_secret` при обмене/обновлении токена. | На Шаге 1.2 взять **Firefox-версию** (ветвится по `gecko`, работает в обоих браузерах) для нулевых потерь; на Шаге 1.3 **удалить полностью**. |
| `README.md` | 2 969 B | 2 378 B | Разные инструкции установки и настройки Google OAuth под Chrome и Firefox. | Объединить в корневой `README.md` (обновить на Шаге 1.2 и переписать без Google Drive на Шаге 1.3). |

---

## 3. Карта селекторов, источников данных и производительности (`content.js`, 332 строки)

### Карта селекторов и парсинга

| Назначение | Файл и строки | Селектор / Источник | Статус | Комментарий |
| --- | --- | --- | --- | --- |
| Поиск ссылок на объявления | `content.js:8, 26-33, 98, 111, 179` | `a[href*="/item/"]`, `^\/item\/(\d+)`, проверка хоста | **Устойчивый** | Не зависит от CSS-классов Куфара. |
| Поиск контейнера карточки (`findCard`) | `content.js:93-117` | Подъём вверх по DOM до 13 уровней, стоп на `BODY/MAIN/...`, `article, li` (`:106`), лимит текста `3500` | **Полухрупкий** | Нет хэш-классов, но при изменении вложенности может вернуть внутренний узел вместо Grid/Flex-слота (риск дыр в сетке) и тратит `O(depth · links)` на карточку. |
| Определение ID продавца (основной источник) | `content.js:48-76` (`indexSSR`) | `__NEXT_DATA__` (обход стеком до 35 000 узлов, поля `account_id`/`seller_id`/..., `ad_id`/`ad_link`) → `ownerByAd` | **Устойчивый** | Работает на первом рендере SSR, но **пассивного перехвата `fetch`/`XHR` нет** — при клиентской догрузке/бесконечной прокрутке данных из `__NEXT_DATA__` может не хватить. |
| Определение ID продавца (фоллбэки DOM) | `content.js:79-90`, `shared.js:17` | `?atid=` на `/l/`, `[data-seller-id\|data-user-id\|data-account-id]`, `a[href]` (`/user/<id>` или `atid`) | **Устойчивый** | Семантические атрибуты и URL. |
| Страница объявления и профиль | `content.js:250-264, 282`, `shared.js:81` | `a[href*="/user/"], a[href*="atid="]`, regex `/user/<id>`, `K.findProfileName` | **Устойчивый** | Хэшированных CSS-классов Куфара в проекте нет (только собственные `kp-*` и `[data-kp-ui]`). |

### Производительность и сеть (важные находки для Шагов 1.3–1.4)
- **Нарушение `O(1)` в ЧС:** `content.js:118` — `isBlocked` использует `blockedSellers.some(...)`, что даёт **`O(n)`** на каждую карточку. Необходимо перевести на `Set`/`Map` с пересборкой при изменении `settings` (`content.js:314`). (`indexedAds` уже `Set`.)
- **Тяжёлый `MutationObserver`:** `content.js:322-325` (`childList + subtree` на `body`, debounce 125 мс на `:119`, фильтр своих мутаций `isOwnMutation` на `:303-309`) + `setInterval(1200)` (`:329`) для SPA-навигации. На каждый тик запускается полный перепроход `renderCards` по всем ссылкам без инкрементальной обработки добавленных узлов.
- **Сетевые вызовы:** `K.fetchSellerName` (`shared.js:157-164` — разовый `fetch` профиля при блокировке) и `KP_FETCH_BLOCKED_ADS` (`content.js:220` → `background.js:48, 83, 155-156` — запросы к API Куфара по заблокированным продавцам). Пассивного перехвата `fetch`/`XHR` нет — это целевая задача Шага 1.4.

---

## 4. Реестр точек привязки Google Drive OAuth и `identity` (к удалению в Шаге 1.3)

1. **`manifest.json` (оба браузера):**
   - `permissions`: `"identity"` и `"alarms"` *(предварительно подтвердить, что `alarms` не используется нигде, кроме `cloud.js` — в `background.js` алармов нет)*.
   - `host_permissions`: `https://www.googleapis.com/*`, `https://oauth2.googleapis.com/*`, `https://accounts.google.com/*`, `https://openidconnect.googleapis.com/*`.
   - `description`: упоминание «Google Drive синхронизацией» → заменить на «синхронизацией и резервной копией».
   - Только Chrome: блок `"oauth2"` (`client_id` + 4 scope: `drive.appdata`, `openid`, `email`, `profile`).
   - Только Firefox: `"cloud.js"` в `background.scripts`.
2. **`background.js`:**
   - Chrome `:1` — `importScripts('cloud.js')`.
3. **`cloud.js` (удаляется полностью, ~600 строк, 32 КБ):**
   - Авторизация: `getChromeToken` (`:161-170`, `chrome.identity.getAuthToken`), `launchFirefoxOAuth` (`:183-191`, `launchWebAuthFlow`), `firefoxSignIn` (`:193`), `firefoxToken` (`:219`), `identifyAccount` (`:252`), `connect` (`:480`), `disconnect` (`:499-503`).
   - Алармы и слушатели: `AUTO_SYNC_ALARM`/`PERIODIC_SYNC_ALARM` (`:451-465, 582-599`), `localBlacklistChanged` (`:510`), `onMessage` (`:544-555`: `KP_CLOUD_STATUS/CONNECT/SYNC/DISCONNECT/IDENTIFY`).
   - **Миграция хранилища:** `cloud.js` хранит служебные ключи в `storage.local` (`kpCloudState`, `kpFirefoxDesktopClientSecret`, `kpGoogleToken`, device id `:131`, tombstones/stamp `:139`). На Шаге 1.3 предусмотреть аккуратную очистку устаревших облачных ключей в `onInstalled` без затрагивания `settings.blockedSellers`.
4. **`popup/popup.html`, `popup.css`, `popup.js`:**
   - `popup.html`: секция `.backup.cloud` (`chrome:42-59`, `ff:42-74`, включая `firefoxOAuthSettings`), а также облачные хинты/подписи (`chrome:74-79, 82, 85`).
   - `popup.css`: `.cloud-*` и `.firefox-oauth-settings`.
   - `popup.js`: обработчики и рендер облака (`chrome:448-591`, `ff:448-621`, включая `ensureChromeOAuth`, `chrome.identity.getAuthToken`, `kpCloudState`, `kpFirefoxDesktopClientSecret`).
5. **`shared.js`, `content.js`, `panel.js`, `theme.js`:**
   - Прямых привязок к Google Drive OAuth нет (упоминания `token` в `shared.js:44` и `background.js:33` относятся к пагинации Куфара).

---

## 5. UX-узкие места и реестр технического жаргона в UI

### UX-узкие места

1. **Плавающая панель (`panel.js`):**
   - Крупный квадрат `.kp-launcher` `48×48px` висит с отступом `8px` (`:33-36, 115-118`, `edge = 'right'` на `:17` не используется) — на ноутбуках 1280–1366px перекрывает фильтры, сортировку или кнопку телефона.
   - Раскрытая панель `520×660px` (`:16, 121`) занимает почти всю высоту экрана 768px.
   - На кнопке нет живого счётчика скрытого и быстрых тумблеров (`:141-144, 186-194`), при этом отдельно висят `#kp-blacklist-status` (`content.css:18-27`) и `#kp-profile-action` (`content.css:17`) — 3 независимых оверлея поверх сайта.
   - Прыжок значка при загрузке страницы (`:290-298`): `mount()` вызывается до ответа `chrome.storage.local.get`.
2. **Всплывающее окно и заметки (`popup/*`):**
   - Заметки жёстко привязаны к чёрному списку (`popup.html:25-31`, `popup.js:189-236, 413-429`): нельзя добавить заметку обычному продавцу или конкретному объявлению, а при разблокировке заметка удаляется навсегда (`popup.html:92`).
   - Список скрыт в `<details id="sellerDetails">` (`popup.html:33-41`) с тесным скроллом `max-height: min(45vh, 410px)` (`popup.css:87`); нет открытия на полную вкладку; нативный `confirm()` внутри iframe (`popup.js:461`).
   - Отсутствует файловый экспорт/импорт («Сохранить список в файл» / «Загрузить список из файла»); `popup.js:285` проверяет только `kufar.by` / `www.kufar.by`, игнорируя поддомены.
   - Рассинхрон версии в футере `popup.html` (`v2.1.2` в Chrome, `v2.1.4` в Firefox при `v2.1.6` в манифестах).
3. **Тёмная тема (`theme.js`, `theme.css`, `manifest.json`):**
   - **Белая вспышка (FOUC):** в `theme.js:18` по умолчанию `preference = 'light'`, синхронный `apply()` (`:208`) не красит первый кадр до асинхронного ответа `chrome.storage.local.get` (`:195-202`), а `MAX_NODES_PER_FRAME = 220` (`:17, 131-133`) растягивает перекраску на 7–10 кадров.
   - **Поддомены не охвачены:** `manifest.json` содержит только `www.kufar.by` и `kufar.by` (нет `*.kufar.by`), поэтому на `auto.kufar.by` и `re.kufar.by` тема и скрипты не работают.
   - **Контраст в чатах и модалках:** `isNeutralLight` (`theme.js:39-41`, `a >= 0.85, lum >= 0.76, chroma <= 12`) пропускает полупрозрачные шапки/модалки и цветные пузыри чата; `backgroundKind` (`:46-58, 91-99`) на полупрозрачном светлом родителе считает фон тёмным и ставит белый текст `#f0f3f8`; проверяется только `borderTopColor` (`:101-106`); нет `color-scheme: dark` (`theme.css:4`); двойной `getComputedStyle` в `recolor()` (`:74, :86`).
4. **Карточки (`content.css`):**
   - `.kp-hidden-card { display: none !important }` (`:2`) может оставлять пустую ячейку в Grid/Flex-сетке, если `findCard` вернул внутренний узел.
   - `.kp-card-actions` (`right: 8px; top: 8px`, `:4-16`) перекрывает сердечко «В избранное» и VIP-бейджи; `.kp-blocked-marker` (`left: 8px; top: 8px`, `:39-47`) перекрывает метки доставки/рассрочки. Нет кнопки скрытия одного объявления, режима «тонкой полоски» и тоста «Отменить».

### Реестр технического жаргона в UI (к замене на человеческий язык в Шагах 1.3–1.5)
- **Облачный блок (`firefox/popup.html:60-65`, `firefox/popup.js:455, 461, 472`, `chrome/popup.js:525, 534`, `cloud.js:164, 169, 194, 214, 233`):** `OAuth`, `Desktop app`, `Client secret`, `JSON`, `installed.client_secret`, `токен`, `Client ID`, `ID расширения`, `manifest.json`, `cloud.js`, `HTTP` — **исчезнет полностью при удалении `cloud.js` в Шаге 1.3**.
- **Постоянный UI (`popup.js` / `background.js`):**
  - `popup.js:166` — `'Укажи имя (не ID)'` → переформулировать без «ID» (например, *«Укажи имя продавца, а не номер профиля»*).
  - `popup.js:416` — `'Нужна ссылка на профиль /user/… или ссылка с ?atid=…'` → объяснить простым языком (*«Вставь ссылку на страницу продавца или на его объявление на Куфаре»*).
  - `popup.js:547, 555, 588` — `'Фоновый процесс не ответил...'` → заменить на *«Не удалось выполнить действие — обнови страницу Куфара»*.
  - `background.js:84, 94` (пробрасывается в UI через `popup.js:332` и `content.js:243`) — `'API не подтверждает фильтр продавца'` / `'API вернул чужие объявления...'` → заменить на понятные сообщения без слова «API».

---

## 6. Утверждённый план слияния в `src/` (для Шага 1.2)

1. **Структура `src/`:**
   - 1-в-1 копируются: `shared.js`, `content.js`, `content.css`, `theme.js`, `theme.css`, `icons/*`.
   - `src/panel.js`: берётся **Chrome-версия** (с фиксами `runtimeIsAlive()` и очистки осиротевшего `#kp-floating-panel-host`).
   - `src/popup/{popup.html,popup.css,popup.js}`: берётся **Firefox-версия** (строгое надмножество; FF-блок скрыт в Chrome по флагу `gecko`) + выравнивается версия в футере с `manifest.json` (`v2.1.6`).
   - `src/background.js`: берётся чистый код без строки `importScripts('cloud.js')` (до Шага 1.3 сборщик добавляет `importScripts` только в `dist/chrome/background.js`).
   - `src/cloud.js`: временно сохраняется **Firefox-версия** (работает в обоих браузерах) для нулевых регрессий на Шаге 1.2, после чего полностью удаляется на Шаге 1.3.
   - `src/manifest.base.json`: общая база манифеста + таргет-патчи в `scripts/build.mjs`:
     - `dist/chrome`: `background.service_worker: "background.js"`, блок `oauth2` (до Шага 1.3).
     - `dist/firefox`: `background.scripts: ["cloud.js", "background.js"]` (на Шаге 1.3 → `["background.js"]`), `browser_specific_settings.gecko`.
2. **Автотесты и сборка:**
   - В `tests/test_auto.cjs` заменить захардкоженный путь `/mnt/data/kufar_v216_work/` на относительный путь от корня проекта и добавить проверку сборки `dist/chrome` и `dist/firefox` (валидность манифестов, наличие всех файлов из `content_scripts`/`web_accessible_resources`, отсутствие потерянных фиксов `panel.js`).
   - **Пререквизит среды:** установить Node.js LTS для запуска `scripts/build.mjs` и `tests/test_auto.cjs` (либо на старте Шага 1.2 подтвердить альтернативу).
