# Kufar+ `v2.12.2`

[![CI/CD](https://github.com/Fi4Ka/kufar-plus/actions/workflows/ci.yml/badge.svg)](https://github.com/Fi4Ka/kufar-plus/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/Fi4Ka/kufar-plus?color=00ad64)](https://github.com/Fi4Ka/kufar-plus/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-00ad64.svg)](./LICENSE)
[![Manifest V3](https://img.shields.io/badge/Chrome_%26_Firefox-MV3-00ad64)](#installation-english)
[![Privacy](https://img.shields.io/badge/Telemetry-Zero_Data_Collection-0f766e)](./PRIVACY_POLICY.md)

**Kufar+** — кроссбраузерное расширение (Chrome / Chromium & Firefox 128+ MV3) для **Kufar.by**, **auto.kufar.by** и **re.kufar.by**: оценка рынка по конфигурации и «Советник по торгу», простой Мультипоиск до 5 источников, локальный детектор перевыложений и серийных продавцов, чеклист умолчаний с вопросами в чат, офлайн-слепки с воскрешением и USD-контролем цен, умные фильтры по заголовку, характеристикам и описанию, чёрный список, заметки с быстрыми тегами и тёмная тема.

> **100% локально и приватно:** никаких сторонних серверов, аналитики, трекеров и фонового спама запросами. Все списки, заметки, подборки и слепки хранятся только в вашем браузере ([Политика конфиденциальности / Privacy Policy](./PRIVACY_POLICY.md)).

---

## Installation (English)

### Option 1 — Prebuilt Release Archives (Recommended)
Download the latest release archive from **[GitHub Releases](https://github.com/Fi4Ka/kufar-plus/releases/latest)**:

#### Chrome / Edge / Brave / Opera / Yandex (Manifest V3)
1. Download **`kufar-plus-chrome-v2.12.2.zip`** and extract it to a permanent folder on your computer.
2. Open `chrome://extensions/` (or `edge://extensions/`, `brave://extensions/`).
3. Enable **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select the extracted folder (containing `manifest.json`).
5. Open any page on `https://www.kufar.by`, `https://auto.kufar.by`, or `https://re.kufar.by` — the green **`K+`** tab will appear on the edge of the screen.

#### Firefox 128+ (Manifest V3)
1. Download **`kufar-plus-firefox-v2.12.2.zip`** (or install the signed listing once published on Firefox Add-ons / AMO).
2. For temporary local testing, open `about:debugging#/runtime/this-firefox`.
3. Click **Load Temporary Add-on…** and select `manifest.json` inside the extracted archive (or the `.zip` file).
4. Open `https://www.kufar.by` to start using Kufar+.

### Option 2 — Build from Source
Requires **Node.js 20+** (zero third-party `npm` dependencies).

```bash
git clone https://github.com/Fi4Ka/kufar-plus.git
cd kufar-plus

# Build both Chrome and Firefox targets (dist/chrome & dist/firefox)
npm run build

# Build a single browser target
npm run build:chrome
npm run build:firefox

# Full verification: clean build + all 36 automated test suites
npm run verify
```

Then load `dist/chrome` in Chromium browsers (`Load unpacked`) or `dist/firefox/manifest.json` in Firefox (`Load Temporary Add-on…`).

---

## Установка в браузер (Русский)

Скачайте свежий архив из **[GitHub Releases](https://github.com/Fi4Ka/kufar-plus/releases/latest)**:
- **Chrome / Edge / Brave / Яндекс / Opera:** `kufar-plus-chrome-v2.12.2.zip` → распакуйте → `chrome://extensions/` → включите *Режим разработчика* → *Загрузить распакованное* → выберите распакованную папку.
- **Firefox (128+):** `kufar-plus-firefox-v2.12.2.zip` → `about:debugging#/runtime/this-firefox` → *Загрузить временное дополнение…* (или установите подписанную сборку из Firefox AMO).

---

## Ключевые возможности

### Оценка рынка 2.0, «Советник по торгу» и аналитика
- **Рейтинг выгодности `★ 1.0–10.0` (`deal_scorer.js`):** пассивный расчёт в ленте (0 лишних запросов, усечённая медиана без 10% выбросов, защита `IQR > 4.0`, ловушка `< −50%`, маркеры доверия/риска, фото, продавец) + понятный тултип с факторами.
- **Сопоставимость по конфигурации (`v2.11–v2.12`):** автоматическое распознавание объёма памяти (`32–512 ГБ`, `1–2 ТБ`, `8/256`, `iPhone 13 128`, приоритет SSD над ОЗУ), года выпуска авто (`±1 год`) и комнатности жилья (`студия`, `1–5-комн.`) со срезом от 5 аналогов, авторасширением на всю Беларусь для редких конфигураций и честным откатом на общую выборку.
- **Точная кнопка «Оценить рынок» и «Советник по торгу»:** шкала позиции цены `[Дёшево —●— Медиана — Дорого]` и переговорный ориентир на основе перевыложений, прошлых уступок и медианы (автоматически скрывается на лотах с бейджем Куфара **«Без торга»**).
- **Метрики разделов и поиск по фото:** медиана цены за м² на `re.kufar.by`, годовой пробег `~N тыс. км/год` на `auto.kufar.by` и проверка фото в 1 клик в Google Lens.

### Простой Мультипоиск (сборная лента до 5 источников)
- **Удобное добавление без копирования ссылок:** одно понятное поле «Что искать» + выбор популярного раздела (`Весь Куфар`, `Телефоны`, `Ноутбуки и ПК`, `Авто`, `Аренда квартир`, `Продажа квартир`, `Мебель`, `Велосипеды`) + кнопка **«Взять с открытого Куфара»** в 1 клик (подхватывает уже открытый поиск со всеми фильтрами и русским названием; вставленную ссылку единое поле тоже поймёт автоматически).
- **Кнопка «+ В мультипоиск»** прямо в плашке над обычной лентой Куфара.
- **Подборки, минус-слова и свежесть:** сохранение/переименование/удаление (с Undo) в `storage.local`; минус-слова подборки + быстрое исключение слова кнопкой `−` с карточки; фильтр по сроку публикации (`24 ч / 3 дня / 7 дней`); маркер **«Новое»** с прошлого визита и 1-кликовый фильтр **«Только новые (N)»**; сортировка по дате, цене или **«Сначала выгодные ★»**; ручная догрузка «Загрузить ещё» и «Стоп».

### Уникальные локальные инструменты (0 серверов)
- **Детектор опасных умолчаний 2.0 + вопросы в чат в 1 клик (`missing_info.js`):** сверяет характеристики и описание с чеклистом категории (смартфоны, ноутбуки, авто, аренда и продажа жилья в РБ). Чипсы кликабельны (можно убрать лишний вопрос), а при наличии ориентира торга можно одним чекбоксом добавить в сообщение вежливое предложение цены.
- **Пассивный детектор псевдо-частников (`shadow_reseller.js`):** без сетевых запросов отслеживает локально количество уникальных лотов у «частных» аккаунтов за 60 дней (`Серийный продавец (N)`) + фильтр автоскрытия (с иммунитетом для «Надёжных»).
- **Детектор перевыложений и «Воскрешение слепка» (`repost_detector.js`):** распознаёт удалённые и заново выложенные объявления продавца (с исходной ценой в BYN/`$` и реальным возрастом), а снятые слепки автоматически связывает с новой живой ссылкой.
- **Офлайн-слепки (`snapshots_db.js`):** сохраняют фото, полное описание, цену и историю цены (BYN и `$` для `auto`/`re`) локально в браузере, с проверкой доступности и падения цены по нажатию.

### Чёрный список, фильтры по описанию, заметки и тёмная тема
- **Минус- и плюс-слова по заголовку, характеристикам и описанию:** русский стемминг, проверка `ad_parameters` и коротких описаний прямо в ленте/Мультипоиске, мгновенная плашка `#kp-detail-word-match` при совпадении в полном описании на `/item/` + локальная память открытых описаний (`kpSeenDescriptionsV1`, до 500 записей).
- **ЧС, «Надёжные» и заметки с быстрыми тегами:** скрытие продавцов и отдельных лотов в 1 клик (с «Отменить»), независимые заметки с быстрыми тегами в 1 клик (`Не отвечает`, `Перекуп`, `Скрытый дефект`, `Торгуется`, `Хороший продавец`) и сохранением телефона.
- **Тёмная тема без белой вспышки и панель `K+`:** светлая, тёмная или системная тема; перетаскиваемая боковая панель `K+` (сворачивается кликом вне панели), понятные всплывающие подсказки `(i)` при наведении/клике, синхронизация базовых списков и перенос в 2 клика.

---

## Архитектура проекта

```text
src/
├── manifest.base.json      # Единый манифест MV3 (лимиты CWS ≤ 132 / AMO ≤ 45, 1-file WAR)
├── background.js           # Service Worker / Background: API-роутер, слепки (BYN/USD), grab-tab, ЧС, меню
├── kufar_api.js            # Безопасный клиент поиска (очередь 300–450 мс, session-кэш 10 мин, 429/капча)
├── deal_scorer.js          # Чистый движок рейтинга ★ 1–10, среза конфигурации и «Советника по торгу»
├── repost_detector.js      # Локальный детектор перевыложений и воскрешение слепков
├── shadow_reseller.js      # Пассивный детектор псевдо-частников (серийных продавцов)
├── missing_info.js         # Чистый детектор умолчаний и генератор выборочных вопросов в чат
├── market_eval_ui.js       # Изолированный UI оценки рынка, тултипа и виджета со шкалой цены
├── snapshots_db.js         # Локальная база офлайн-слепков (IndexedDB)
├── price_tracker.js        # Межвкладочная история цен (BYN + USD), просмотренных лотов и сигналов
├── page_interceptor.js     # Пассивный перехватчик JSON / __NEXT_DATA__ (0 лишних запросов)
├── storage.js / shared.js  # Чанкованный storage.sync, бэкап/слияние, стемминг и утилиты
├── content.js / content.css# Интеграция на страницах Куфара (единый flex-стек бейджей, заметки, фильтры)
├── panel.js                # Плавающая выдвижная панель K+
├── theme.js / theme.css    # Тёмная тема без FOUC с оптимизированным observer и осветлением SVG-иконок
├── popup/                  # 5-вкладочное окно управления (ЧС, Фильтры, Заметки, Слепки, Копия)
└── multisearch/            # Отдельная страница сборной ленты «Мультипоиск»
scripts/build.mjs           # Сборщик без зависимостей (dist/chrome + dist/firefox)
tests/test_auto.cjs         # 36 наборов автотестов
```

---

## Лицензии и правовая информация / Licenses

- **Исходный код Kufar+:** распространяется под лицензией **[MIT License](./LICENSE)** (Copyright © 2025–2026 Fi4Ka). Разрешено свободное использование, копирование, изменение и распространение при сохранении уведомления об авторских правах и текста лицензии.
- **Сторонние библиотеки (Third-Party Dependencies):** расширение написано на чистом JavaScript/HTML/CSS (Vanilla JS, Manifest V3) и **не включает сторонних runtime-зависимостей или npm-пакетов**. Сборка (`scripts/build.mjs`) и автотесты (`tests/test_auto.cjs`) используют только встроенные модули Node.js.
- **Товарные знаки (Trademarks & Disclaimer):** Kufar+ — независимый неофициальный проект с открытым исходным кодом. Расширение **не аффилировано** с ООО «Куфар Тех» (`kufar.by`), Google (`Chrome`, `Google Lens`) или Mozilla (`Firefox`). Все упомянутые названия и товарные знаки принадлежат их законным правообладателям.

---

## Документация, связь и ссылки
- **Обратная связь / Support (Telegram):** [@killmmrs](https://t.me/killmmrs)
- **Сообщить об ошибке / Issues:** [GitHub Issues](https://github.com/Fi4Ka/kufar-plus/issues)
- [Лицензия MIT (LICENSE)](./LICENSE)
- [Политика конфиденциальности (RU / EN)](./PRIVACY_POLICY.md)
- [Готовые сборки (GitHub Releases)](https://github.com/Fi4Ka/kufar-plus/releases/latest)
- [Автотесты и сборки (GitHub Actions CI)](https://github.com/Fi4Ka/kufar-plus/actions/workflows/ci.yml)
