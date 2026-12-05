# Политика конфиденциальности Kufar+ / Privacy Policy

**Последнее обновление / Last updated:** 2026-12-05  
**Версия расширения / Extension version:** 2.10.0  
**Репозиторий / Repository:** https://github.com/Fi4Ka/kufar-plus

---

## Русский

### 1. Сбор данных
Расширение **Kufar+** **не собирает, не хранит на сторонних серверах, не передаёт и не продаёт** никакие персональные или технические данные пользователей.

В расширении отсутствуют:
- аналитика, телеметрия и трекеры;
- собственные серверы и сторонние облачные базы данных;
- сбор истории просмотров, учётных записей, куки-файлов или платёжной информации.

### 2. Какие данные сохраняются и где они находятся
Все данные, которые вы создаёте в Kufar+, хранятся **исключительно локально в вашем браузере** (и, при включённой синхронизации аккаунта браузера Chrome/Firefox, синхронизируются средствами самого браузера через `storage.sync`):

- списки скрытых и надёжных продавцов (идентификаторы профилей, имена, заметки и опциональный номер телефона, сохранённый вами вручную или со страницы объявления);
- списки скрытых объявлений и локальные заметки к ним;
- ваши настройки фильтров (минус-слова, плюс-слова, цена, скрытие рекламы и поднятых объявлений, тема оформления);
- сохранённые вручную «Слепки» (офлайн-копии интересных вам объявлений, история цены из этих слепков и их превью — только в локальной базе браузера);
- подборки «Мультипоиска» (сохранённые вами ключевые слова и ссылки поиска — только в локальном хранилище браузера `storage.local`, без отправки в облако);
- локальная история просмотренных объявлений и пассивные сигналы профиля продавца (только на вашем устройстве, с автоматическим ограничением объёма).

Вы в любой момент можете создать резервную копию настроек в файл на своём компьютере, восстановить её или полностью очистить все данные внутри окна настроек расширения.

### 3. Сетевые запросы
- Расширение работает **только на доменах `kufar.by` и `*.kufar.by`**.
- **Никакого фонового сбора или автоматической рассылки запросов** на серверы Kufar или третьих лиц не выполняется.
- Дополнительный запрос к `kufar.by` отправляется **только по вашему явному нажатию** (кнопки «Оценить рынок», «Собрать ленту» / «Загрузить ещё» в Мультипоиске, «Проверить доступность» на сохранённых слепках или однократная подгрузка списка объявлений заблокированного продавца).
- Кнопка «Проверить фото» является обычной ссылкой, которая по вашему клику открывает поиск по изображению в новой вкладке Google Lens (`lens.google.com`). Расширение не отправляет запросы в Google самостоятельно.

### 4. Права доступа расширения
- `storage` — хранение настроек, списков продавцов, заметок, подборок Мультипоиска и слепков в браузере.
- `scripting` — подключение интерфейса расширения к уже открытой вкладке `kufar.by` сразу после установки или обновления без перезагрузки страницы.
- `contextMenus` — добавление пунктов в контекстное меню браузера (например, быстро добавить выделенное слово в минус-слова).
- Доступ к сайтам `https://kufar.by/*` и `https://*.kufar.by/*` — фильтрация ленты, оценка рынка, Мультипоиск, кнопки на карточках, панель настроек и тёмная тема на сайте Kufar.

### 5. Контакты
По вопросам конфиденциальности и безопасности вы можете открыть обращение в репозитории проекта:  
https://github.com/Fi4Ka/kufar-plus/issues

---

## English

### 1. Data Collection
**Kufar+** **does not collect, transmit, share, or sell** any personal or usage data to the developer or any third party.

The extension contains:
- no analytics, telemetry, crash reporting, or tracking pixels;
- no developer-operated backend servers or third-party cloud databases;
- no collection of browsing history, account credentials, cookies, or payment details.

### 2. What Data Is Stored and Where
All user-created data is stored **exclusively inside your browser** (using local browser storage and, if browser sync is enabled in Chrome/Firefox, the browser's built-in `storage.sync` mechanism):

- blocked and trusted seller lists (seller identifiers, display names, user notes, and optional phone numbers);
- hidden listing IDs and personal notes;
- filter preferences (minus-words, plus-words, price range, promo/VIP hiding, dark theme preference);
- manually saved offline listing snapshots (title, price history, description, and preview image stored locally in the browser);
- Multisearch presets (user-saved keywords and search links stored strictly in `storage.local`);
- local viewed-item history and passively observed seller indicators (stored locally with strict size caps).

You can export a local backup file, import it, or delete all stored data at any time from the extension's settings panel.

### 3. Network Requests
- The extension operates **only on `https://kufar.by/*` and `https://*.kufar.by/*`**.
- It performs **no background polling or automated scraping**.
- Network requests to `kufar.by` occur only when explicitly triggered by the user (clicking "Evaluate market", "Collect feed" / "Load more" in Multisearch, "Check availability" on saved snapshots, or fetching listings of a blocked seller).
- The "Check photo" button is a standard link that opens Google Lens (`lens.google.com`) in a new tab only when clicked by the user.

### 4. Permissions
- `storage` — saves user lists, notes, filter preferences, Multisearch presets, and offline snapshots locally/via browser sync.
- `scripting` — attaches the extension UI to already-open `kufar.by` tabs right after install/update without requiring a manual page reload.
- `contextMenus` — adds right-click menu shortcuts on `kufar.by` (e.g., adding selected text to minus-words).
- Host permissions (`https://kufar.by/*`, `https://*.kufar.by/*`) — required to apply feed filters, market evaluation, Multisearch, card controls, floating settings panel, and dark theme on Kufar pages.

### 5. Contact
For privacy or security inquiries, please open an issue on GitHub:  
https://github.com/Fi4Ka/kufar-plus/issues
