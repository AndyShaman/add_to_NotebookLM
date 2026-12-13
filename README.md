<p align="center">
  <img src="icons/icon128.png" alt="Add to NotebookLM" width="80">
</p>

<h1 align="center">Add to NotebookLM · Gemini Notebook</h1>

[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-andyshaman-add-to-notebooklm-a8caef6c/badge.svg)](https://www.tensorblock.co/mcp/servers/github-andyshaman-add-to-notebooklm-a8caef6c)

<p align="center">
  Chrome extension for Google Gemini Notebook (NotebookLM).<br>
  Add web pages, YouTube videos, Shorts, playlists, channels, comments &amp; text snippets, export chats to Markdown/PDF, copy sources, and connect desktop AI agents via local MCP.
</p>

<p align="center">
  <a href="https://chromewebstore.google.com/detail/add-to-notebooklm/pdkgjccfmjghjelcogecndopngnjhope"><img src="https://img.shields.io/chrome-web-store/v/pdkgjccfmjghjelcogecndopngnjhope?style=for-the-badge&logo=googlechrome&logoColor=white&label=Chrome%20Web%20Store&color=4285F4" alt="Chrome Web Store"></a>
  &nbsp;
  <a href="https://www.npmjs.com/package/add-to-notebooklm-mcp"><img src="https://img.shields.io/npm/v/add-to-notebooklm-mcp?style=for-the-badge&logo=npm&logoColor=white&label=MCP%20Server&color=CB3837" alt="npm add-to-notebooklm-mcp"></a>
  &nbsp;
  <a href="https://t.me/AI_Handler"><img src="https://img.shields.io/badge/Telegram-Author's_Channel-2CA5E0?style=for-the-badge&logo=telegram&logoColor=white" alt="Telegram"></a>
  &nbsp;
  <a href="https://www.youtube.com/channel/UCLkP6wuW_P2hnagdaZMBtCw"><img src="https://img.shields.io/badge/YouTube-Author's_Channel-FF0000?style=for-the-badge&logo=youtube&logoColor=white" alt="YouTube"></a>
  &nbsp;
  <a href="https://ai-handler.com/add-to-notebooklm/"><img src="https://img.shields.io/badge/Website-ai--handler.com-007AFF?style=for-the-badge" alt="Website"></a>
</p>

Website: https://ai-handler.com/add-to-notebooklm/

Add to NotebookLM · Gemini Notebook is a free Chrome extension for Google Gemini Notebook (NotebookLM). It adds the current page in one click, snipes highlighted text via right-click, bulk-imports YouTube videos, Shorts, playlists, channels, comments, open tabs, page links and RSS feeds, exports chats to Markdown/PDF with citations, copies sources between notebooks and bulk-deletes selected sources, and includes an optional Local MCP Bridge for any desktop AI agent (Claude Desktop, Claude Code, Codex, Antigravity, Cursor, VS Code, Windsurf, Cherry Studio, Qwen/DeepSeek clients, and any standard MCP client). There are no limits, no paid tier, no account and no ads. The extension talks directly from your browser to your own notebook: it uses no servers of its own and collects no analytics or telemetry. Open source under the MIT license.

[Русская версия ниже](#русский)

---

## Features

**Core**
- Add the current page to any of your notebooks in one click with **instant notebook search**
- **Highlight & Snipe**: select text on any web page → right-click → save as a Markdown source with title, URL and timestamp
- **Add a page as PDF**: captures the full rendered page and uploads it to Gemini Notebook (NotebookLM) as a PDF source
- Create new notebooks directly from the extension
- "Send to Gemini Notebook (NotebookLM)" item in the page and link context menu

**YouTube**
- Import videos, **YouTube Shorts**, whole playlists and channels as sources
- **Import comments**: top or newest comments with replies (including Shorts), sent to the notebook as clean, structured Markdown

**Chat & Source Management**
- **Chat Export (Markdown & Printable PDF)** with resolved source citations
- **Save Answer / Save Chat as Source** directly into the current or another notebook
- **Bulk Copy Sources** across notebooks (URLs, YouTube, native Google Drive, text & PDF text fallback)
- **Bulk Delete Sources** inside a notebook
- **Sync Google Drive sources** (Docs, Sheets, Slides)

**Bulk Import**
- Paste a list of links and import them at once
- Load links from an RSS or Atom feed
- Grab every link from the current page
- Import open browser tabs

**Optional Local MCP Bridge (Any Desktop AI Agent)**
- Connect **any MCP-compatible desktop AI agent** (**Claude Desktop**, **Claude Code**, **Codex**, **Antigravity**, **Cursor**, **VS Code**, **Windsurf**, **Cline**, **Cherry Studio**, **Qwen / DeepSeek** MCP clients, etc.) to your Gemini Notebook (NotebookLM) over loopback (`127.0.0.1`) — **disabled by default**
- 10 tools: `ping`, `list_notebooks`, `create_notebook`, `get_sources`, `get_source`, `add_url_source`, `add_text_source`, `ask_notebook`, plus opt-in `add_tab_pdf` and `delete_sources` (separate safety toggles, off by default)
- 1-click setup from the **AI Agents / MCP** tab: `.mcpb` bundle for Claude Desktop, Cursor & VS Code deeplinks, copyable agent prompt, or `npx -y add-to-notebooklm-mcp` (zero runtime dependencies, multi-agent Hub-or-Join port sharing, E2E mutual `HMAC-SHA384` with 384-bit token)
- See [`mcp-server/README.md`](mcp-server/README.md) for full MCP documentation

**Settings**
- Multiple Google accounts
- Dark mode
- English and Russian interface

## Why this one

- Unlimited imports, with no daily quotas.
- YouTube playlists and channels are free.
- Importing all open browser tabs is free.
- Grabbing every link from any page takes one click and is free.
- Importing links from any RSS feed is free.
- YouTube comments can become a source, so you can analyze what thousands of viewers say.
- Page-to-PDF capture works for sites that import poorly as plain links.

## Install

**From the Chrome Web Store (recommended):** [Add to NotebookLM](https://chromewebstore.google.com/detail/add-to-notebooklm/pdkgjccfmjghjelcogecndopngnjhope). It installs in one click and updates automatically.

**Manually (for development):**

1. Download or clone the repository
2. Open `chrome://extensions/`
3. Enable "Developer mode"
4. Click "Load unpacked"
5. Select the extension folder

## Usage

1. Sign in to [NotebookLM](https://notebooklm.google.com)
2. Click the extension icon
3. Select a notebook and click "Add to Notebook"

### YouTube

| Page | Action |
|------|--------|
| Video / Shorts | Adds the current video or Short |
| Playlist | Adds all videos from the playlist |
| Channel | Adds the visible channel videos |
| Video / Shorts (comments) | Parses the comments and sends them to the notebook |

## Optional Local MCP Bridge

1. Open the extension page → **AI Agents / MCP** tab.
2. Enable **Local MCP Bridge** (off by default) and copy your secret token.
3. Install in your desktop AI agent:
   - **Claude Desktop:** download [`add-to-notebooklm.mcpb`](https://github.com/AndyShaman/add_to_NotebookLM/releases/latest/download/add-to-notebooklm.mcpb), double-click to install, and paste the token into **Bridge Token**.
   - **Cursor / VS Code:** click the 1-click install button inside the extension's **AI Agents / MCP** tab.
   - **Any MCP client (CLI):** run `npx -y add-to-notebooklm-mcp` (Node.js ≥ 18, zero dependencies) or use the **Copy prompt for agent** button.

## How it works and privacy

The extension sends requests from your browser directly to your own Google notebook, within the Google account you are signed in to. It has no servers of its own, requires no registration, and collects no analytics or telemetry.

It needs access to notebook.google.com to manage your sources, to www.youtube.com to read video lists and comments when you run an import, and to accounts.google.com to list the Google accounts signed in to the browser. It reads your open tabs only to show them in the tab import list. Access to any other site is requested as an optional permission only at the moment you use "Grab all links from page", "Load from RSS", or parse comments on non-www YouTube domains (`m.youtube.com` / `youtube.com`), and only for that one site. If you optionally enable the Local MCP Bridge, the extension connects strictly over loopback (`127.0.0.1`) to your local MCP server with strict `Origin` checking and mutual `HMAC-SHA384` authentication. Note that `HMAC-SHA384` provides end-to-end mutual authentication and message integrity (anti-tamper / anti-replay) over loopback `127.0.0.1`, but does not encrypt payloads against another local OS user sharing loopback on a multi-user machine.

## "Add as PDF" note

PDF capture uses Chrome's debugger API to print the page you chose. While it captures, Chrome shows a standard notice that the extension started debugging. This is expected: the notice applies only for the moment of capture, and the extension uses only the page-to-PDF command. Use this feature for long articles and dynamic pages where a regular URL import gives incomplete content.

## Requirements

- Chrome 120+ and a Google account signed in to `notebook.google.com`.
- Optional Local MCP Bridge: Node.js ≥ 18 on your computer.

## Common tasks

- **Connect Google NotebookLM (Gemini Notebook) to any desktop AI agent via MCP without extracting browser cookies:** works with Claude Desktop, Claude Code, Codex, Antigravity, Cursor, VS Code, Windsurf, Cherry Studio, Qwen/DeepSeek clients, and any standard MCP client. Enable the optional Local MCP Bridge in the extension's *AI Agents / MCP* tab, copy the 384-bit bridge token, and install the `.mcpb` bundle in Claude Desktop, click the 1-click Cursor / VS Code link, or paste the standard `npx -y add-to-notebooklm-mcp` config/prompt into any MCP agent. The bridge reuses your live signed-in Chrome session strictly over `127.0.0.1` with zero external servers.
- **Export a NotebookLM chat to Markdown or PDF with citations:** open any notebook on `notebook.google.com` and click *Export MD* or *Export PDF* in the chat toolbar to download clean Markdown or print-ready PDF with resolved source citations.
- **Save a NotebookLM answer or full chat as a reusable source:** click *Save to Source* under any assistant answer (or *Save Chat* in the toolbar) and pick the current notebook or another notebook.
- **Copy sources between NotebookLM notebooks:** select sources in the Sources panel and click *Copy* — web links, YouTube videos, and Google Drive files (Docs, Sheets, Slides) copy natively, while local PDFs copy as extracted text with a clear preview warning.
- **Import YouTube Shorts, playlists, channels, or viewer comments into NotebookLM:** open a YouTube video, Short, playlist, or channel, click the extension icon, pick a notebook (with instant search), and click *Add* — or click *Parse Comments* on YouTube videos and Shorts (not playlist or channel pages) to import viewer discussions.
- **Highlight & Snipe text from any webpage:** select text on any site, right-click, and choose *Save selection to Gemini Notebook (NotebookLM)* to import it as a structured Markdown source with page title, URL, and date.

## Support

The extension is 100% free and open source. If you find it useful and want to support development voluntarily: [Lava.top (cards, Apple Pay, PayPal, SBP)](https://app.lava.top/ai-handler) or other options (USDT EVM, YooMoney) in [SUPPORT.md](SUPPORT.md).

## License

MIT: free to use, modify and distribute.

NotebookLM and Gemini are trademarks of Google LLC. This extension is an independent project and is not affiliated with, endorsed or sponsored by Google.

**[@AndyShaman](https://github.com/AndyShaman)** · [add_to_NotebookLM](https://github.com/AndyShaman/add_to_NotebookLM)

---

## Русский

<p align="center">
  <a href="https://t.me/AI_Handler"><img src="https://img.shields.io/badge/Telegram-канал автора-2CA5E0?style=for-the-badge&logo=telegram&logoColor=white" alt="Telegram"></a>
  &nbsp;
  <a href="https://www.youtube.com/channel/UCLkP6wuW_P2hnagdaZMBtCw"><img src="https://img.shields.io/badge/YouTube-канал автора-FF0000?style=for-the-badge&logo=youtube&logoColor=white" alt="YouTube"></a>
  &nbsp;
  <a href="https://ai-handler.com/add-to-notebooklm/"><img src="https://img.shields.io/badge/Сайт-ai--handler.com-007AFF?style=for-the-badge" alt="Сайт"></a>
</p>

Сайт: https://ai-handler.com/add-to-notebooklm/

Add to NotebookLM · Gemini Notebook — бесплатное Chrome-расширение для Google Gemini Notebook (NotebookLM). Добавляйте веб-страницы, видео и Shorts YouTube, комментарии, выделенный текст и целые плейлисты в блокноты в один клик, экспортируйте чаты в Markdown/PDF с цитатами, копируйте источники между блокнотами и массово удаляйте выбранные, и подключайте любых десктопных AI-агентов с поддержкой MCP (Claude Desktop, Claude Code, Codex, Antigravity, Cursor, VS Code, Windsurf, Cherry Studio, клиенты Qwen/DeepSeek и другие) через локальный MCP-мост. Без лимитов, без платного тарифа, без регистрации и рекламы. Расширение работает напрямую из вашего браузера с вашим же блокнотом: без собственных серверов, без аналитики и телеметрии. Открытый код, лицензия MIT.

### Возможности

**Основное**
- Добавление текущей страницы в блокнот одним кликом и **мгновенный поиск по списку блокнотов**
- **Highlight & Snipe** — выделите текст на любой странице → ПКМ → сохранить как Markdown-источник с заголовком, ссылкой и датой
- **Захват страницы как PDF** — полный снимок отрендеренной страницы, загрузка в Gemini Notebook (NotebookLM) как PDF-источник
- Создание новых блокнотов прямо из расширения
- Пункт «Отправить в Gemini Notebook (NotebookLM)» в контекстном меню страницы и ссылки

**YouTube**
- Добавление видео, **YouTube Shorts**, плейлистов и каналов целиком
- **Парсинг комментариев** — загрузка топ/новых комментариев с ответами (включая Shorts) в виде чистого Markdown

**Чат и управление источниками**
- **Экспорт чата (Markdown и печатный PDF)** с цитатами и ссылками на источники
- **Сохранить ответ / весь чат как источник** в текущий или другой блокнот
- **Массовое копирование источников** между блокнотами (URL, YouTube, нативный Google Drive, текст и PDF как текст)
- **Массовое удаление источников** из блокнота
- **Синхронизация Google Drive-источников** (Docs, Sheets, Slides)

**Массовый импорт**
- Массовый импорт списка ссылок
- Загрузка ссылок из RSS/Atom-фида
- Сбор всех ссылок с текущей страницы
- Импорт открытых вкладок браузера

**Опциональный локальный MCP-мост (любой десктопный AI-агент)**
- Подключает **любого десктопного AI-агента с поддержкой MCP** (**Claude Desktop**, **Claude Code**, **Codex**, **Antigravity**, **Cursor**, **VS Code**, **Windsurf**, **Cline**, **Cherry Studio**, клиенты **Qwen / DeepSeek** и др.) к вашим блокнотам Gemini Notebook (NotebookLM) по локальному `127.0.0.1` — **выключен по умолчанию**
- 10 инструментов: `ping`, `list_notebooks`, `create_notebook`, `get_sources`, `get_source`, `add_url_source`, `add_text_source`, `ask_notebook`, а также опциональные `add_tab_pdf` и `delete_sources` (под отдельными тумблерами безопасности, выключенными по умолчанию)
- Установка в 1 клик со вкладки **AI-агенты / MCP**: пакет `.mcpb` для Claude Desktop, deeplinks для Cursor и VS Code, кнопка «Скопировать промпт для агента» или `npx -y add-to-notebooklm-mcp` (ноль внешних зависимостей, режим Hub-or-Join для одновременной работы нескольких агентов, взаимная аутентификация `HMAC-SHA384` с 384-битным токеном)
- Подробная документация MCP: [`mcp-server/README.md`](mcp-server/README.md)

**Настройки**
- Поддержка нескольких Google-аккаунтов
- Тёмная тема
- Русский и английский интерфейс

### Почему именно это расширение

- Безлимитный импорт, никаких дневных квот.
- Плейлисты и каналы YouTube — бесплатно.
- Импорт всех открытых вкладок — бесплатно.
- Сбор всех ссылок с любой страницы в один клик — бесплатно.
- Импорт ссылок из любого RSS-фида — бесплатно.
- Комментарии YouTube как источник — анализ мнений тысяч зрителей.
- Снимок страницы в PDF для сайтов, которые плохо импортируются по ссылке.

### Установка

**Из Chrome Web Store (рекомендуется):** [Add to NotebookLM](https://chromewebstore.google.com/detail/add-to-notebooklm/pdkgjccfmjghjelcogecndopngnjhope) — установка в один клик, обновления автоматически.

**Вручную (для разработки):**

1. Скачайте или клонируйте репозиторий
2. Откройте `chrome://extensions/`
3. Включите «Режим разработчика»
4. Нажмите «Загрузить распакованное расширение»
5. Выберите папку с расширением

### Использование

1. Войдите в [NotebookLM](https://notebooklm.google.com)
2. Нажмите на иконку расширения
3. Выберите нотбук и нажмите «Добавить в нотбук»

#### YouTube

| Страница | Действие |
|----------|----------|
| Видео / Shorts | Добавляет текущее видео или Short |
| Плейлист | Добавляет все видео из плейлиста |
| Канал | Добавляет видимые видео с канала |
| Видео / Shorts (комментарии) | Парсит и отправляет комментарии в блокнот |

### Локальный MCP-мост (опционально)

1. Откройте страницу расширения → вкладка **AI-агенты / MCP**.
2. Включите тумблер **Включить локальный MCP-мост** (по умолчанию выключен) и скопируйте секретный токен.
3. Подключите десктопного агента:
   - **Claude Desktop:** скачайте [`add-to-notebooklm.mcpb`](https://github.com/AndyShaman/add_to_NotebookLM/releases/latest/download/add-to-notebooklm.mcpb), откройте двойным кликом и вставьте токен в поле **Bridge Token**.
   - **Cursor / VS Code:** нажмите кнопку установки в 1 клик прямо на вкладке **AI-агенты / MCP**.
   - **Любой MCP-клиент (CLI):** используйте `npx -y add-to-notebooklm-mcp` (Node.js ≥ 18, без зависимостей) или кнопку **Скопировать промпт для агента**.

### Как работает и приватность

Расширение отправляет запросы из вашего браузера напрямую в ваш же Google-блокнот, в рамках Google-аккаунта, под которым вы вошли. У него нет собственных серверов, оно не требует регистрации и не собирает аналитику и телеметрию.

Ему нужен доступ к notebook.google.com, чтобы управлять вашими источниками, к www.youtube.com, чтобы читать списки видео и комментарии при импорте, и к accounts.google.com, чтобы показать Google-аккаунты, вошедшие в браузер. Открытые вкладки расширение читает только для списка импорта вкладок. Доступ к любому другому сайту запрашивается как опциональное разрешение только в момент использования «Собрать все ссылки со страницы», «Загрузить из RSS» или парсинга комментариев на не-www доменах YouTube (`m.youtube.com` / `youtube.com`) — и только для этого одного сайта. При явном включении локального MCP-моста расширение подключается строго по `127.0.0.1` к локальному серверу со строгой проверкой `Origin` и взаимной аутентификацией `HMAC-SHA384`. Обратите внимание: `HMAC-SHA384` обеспечивает взаимную аутентификацию и целостность сообщений (защиту от подделки и повтора) на `127.0.0.1`, но не шифрует передаваемые данные от другого локального пользователя ОС на многопользовательской машине.

### О функции «Добавить как PDF»

Кнопка «Добавить как PDF» делает полный снимок страницы через debugger API Chrome и загружает его в Gemini Notebook (NotebookLM) как PDF-источник. Во время захвата Chrome показывает стандартное уведомление о том, что расширение запустило отладку. Это ожидаемо: уведомление действует только в момент захвата, а расширение использует единственную команду «страница в PDF». Используйте эту функцию для длинных статей и страниц с динамическим контентом, где обычное добавление по URL даёт неполный результат.

### Требования

- Chrome 120+ и Google-аккаунт со входом на `notebook.google.com`.
- Для опционального локального MCP-моста: Node.js ≥ 18.

### Типовые задачи

- **Подключить Google NotebookLM (Gemini Notebook) к любому десктопному AI-агенту по MCP без выгрузки cookies:** работает с Claude Desktop, Claude Code, Codex, Antigravity, Cursor, VS Code, Windsurf, Cherry Studio, клиентами Qwen/DeepSeek и любым другим стандартным MCP-клиентом. Включите локальный MCP-мост на вкладке *AI-агенты / MCP*, скопируйте 384-битный токен и установите `.mcpb` в Claude Desktop, нажмите 1-клик кнопку для Cursor/VS Code или вставьте стандартный JSON-конфиг / промпт с `npx -y add-to-notebooklm-mcp` в вашего агента. Мост использует вашу живую сессию Chrome строго по `127.0.0.1` без сторонних серверов.
- **Экспортировать чат NotebookLM в Markdown или PDF с цитатами:** откройте любой блокнот на `notebook.google.com` и нажмите *Экспорт MD* или *Экспорт PDF* в панели чата.
- **Сохранить ответ или весь чат как источник:** нажмите *В источники* под нужным ответом (или *Чат → источник* в панели чата) и выберите текущий или другой блокнот.
- **Перенести источники между блокнотами NotebookLM:** отметьте нужные источники в панели «Источники» и нажмите *Копировать* — веб-ссылки, YouTube и файлы Google Drive (Docs, Sheets, Slides) копируются нативно, локальные PDF — как извлечённый текст с предупреждением.
- **Импортировать YouTube Shorts, плейлисты, каналы и комментарии зрителей в NotebookLM:** откройте видео, Short, плейлист или канал, нажмите иконку расширения, найдите нужный блокнот через поиск и нажмите *Добавить* — либо нажмите *Парсить комментарии* на странице отдельного видео или Short (не на странице плейлиста или канала), чтобы импортировать обсуждения зрителей.
- **Быстро сохранить фрагмент текста с любого сайта (Highlight & Snipe):** выделите текст на странице, нажмите ПКМ и выберите отправку в Gemini Notebook (NotebookLM) как Markdown-источник с заголовком, ссылкой и датой.

### Поддержать проект

Расширение полностью бесплатно и с открытым кодом. Добровольно поддержать разработку можно через [Lava.top (карты мира и РФ, СБП, Apple Pay, PayPal)](https://app.lava.top/ai-handler) или другими способами (USDT EVM, ЮMoney) в [SUPPORT.md](SUPPORT.md).

### Лицензия

MIT — свободно используйте, модифицируйте и распространяйте.

NotebookLM и Gemini — товарные знаки Google LLC. Расширение — независимый проект, не аффилировано с Google и не спонсируется Google.

**[@AndyShaman](https://github.com/AndyShaman)** · [add_to_NotebookLM](https://github.com/AndyShaman/add_to_NotebookLM)
