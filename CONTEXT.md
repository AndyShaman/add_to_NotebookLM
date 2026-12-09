# CONTEXT — Add to NotebookLM

## Решения

- **Кнопка «Сайт автора» в онбординге** (`app/onboarding.html`): жёлтая кнопка на всю ширину (#F1CC1D, цвет ai-handler.com) под кнопками Telegram и YouTube; GitHub остаётся тихой ссылкой. Решил Андрей 2026-10-25 по странице сравнения из трёх вариантов: «кнопка желтая под рядом». Заменяет тихую ссылку от 2026-10-21.

## Глоссарий

- **Gemini Notebook** — актуальное название Google NotebookLM в продуктах Google (домены `notebook.google.com` и `notebooklm.google.com`). В интерфейсе и текстах расширения используем двойное написание `Gemini Notebook (NotebookLM)` для совместимости с привычным брендом и поиском.
- **MCP-мост** — локальный MCP-сервер (Model Context Protocol), который подключает блокноты и источники Gemini Notebook (NotebookLM) к ИИ-клиентам (Claude Desktop, Claude Code, Cursor и др.) без передачи учетных данных сторонним облакам.
- **Highlight & Snipe** — сохранение выделенного фрагмента текста на любой веб-странице в Gemini Notebook (NotebookLM) через контекстное меню (`contexts: ['selection']`): выделение автоматически оформляется в Markdown вместе с заголовком страницы, URL и датой и отправляется как текстовый источник.
- **.mcpb** — формат пакета MCP Bundle (Desktop Extension для Claude Desktop), позволяющий установить локальный MCP-сервер в один клик без ручного редактирования JSON-конфигов.
