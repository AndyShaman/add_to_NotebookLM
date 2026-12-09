// Pure export & formatting utilities for Gemini Notebook (NotebookLM)
// Dual-environment UMD-style export (MV3 Service Worker, Browser, Node.js)

const NotebookLMExport = {
  _getLabels(lang) {
    const isRu = typeof lang === 'string' && lang.toLowerCase().startsWith('ru');
    if (isRu) {
      return {
        sources: 'Источники',
        chat: 'Чат',
        user: 'Пользователь',
        assistant: 'Gemini Notebook',
        citations: 'Цитаты',
        exported: 'Экспортировано',
        question: 'Вопрос',
        answer: 'Ответ',
        source: 'Источник',
        saved: 'Сохранено',
        snippetPrefix: 'Фрагмент',
        defaultAnswerTitle: 'Ответ Gemini Notebook',
        untitled: 'Без названия'
      };
    }
    return {
      sources: 'Sources',
      chat: 'Chat',
      user: 'User',
      assistant: 'Gemini Notebook',
      citations: 'Citations',
      exported: 'Exported',
      question: 'Question',
      answer: 'Answer',
      source: 'Source',
      saved: 'Saved',
      snippetPrefix: 'Snippet',
      defaultAnswerTitle: 'Gemini Notebook Answer',
      untitled: 'Untitled'
    };
  },

  _formatDate(dateInput) {
    if (typeof dateInput === 'string' && dateInput.trim()) {
      const m = dateInput.match(/^\d{4}-\d{2}-\d{2}/);
      if (m) return m[0];
      return dateInput.trim();
    }
    return new Date().toISOString().slice(0, 10);
  },

  _capTitle(rawTitle, maxLen = 100) {
    const cleaned = String(rawTitle || '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned) return '';
    if (cleaned.length <= maxLen) return cleaned;
    return cleaned.slice(0, maxLen - 3).trimEnd() + '...';
  },

  _escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  },

  _isSafeHttpUrl(url) {
    return typeof url === 'string' && /^https?:\/\//i.test(url.trim());
  },

  _escapeAngleBrackets(text) {
    return String(text ?? '')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  },

  _escapeMarkdownLinkText(text) {
    return String(text ?? '')
      .replace(/\r?\n/g, ' ')
      .replace(/([\[\]])/g, '\\$1');
  },

  _sanitizeMarkdownUrl(url) {
    if (!this._isSafeHttpUrl(url)) return null;
    return String(url)
      .trim()
      .replace(/[\r\n\s]+/g, '')
      .replace(/\(/g, '%28')
      .replace(/\)/g, '%29');
  },

  _buildSourcesMap(sources) {
    const map = {};
    for (const s of Array.isArray(sources) ? sources : []) {
      if (s && s.id) map[s.id] = s;
    }
    return map;
  },

  _resolveCitation(cit, sourcesMap, fallbackSourceTitle) {
    const src = cit?.sourceId && sourcesMap ? sourcesMap[cit.sourceId] : null;
    const sourceTitle = cit?.sourceTitle || src?.title || fallbackSourceTitle;
    const sourceUrl = cit?.sourceUrl || src?.url || null;
    const excerpt = typeof cit?.excerpt === 'string' ? cit.excerpt.trim() : '';
    const index = cit?.index ?? 1;
    return { index, sourceTitle, sourceUrl, excerpt };
  },

  // Format full chat history to Markdown
  formatChatToMarkdown({
    title,
    notebookId,
    exportedAt,
    sources = [],
    turns = [],
    lang = 'en'
  } = {}) {
    const L = this._getLabels(lang);
    const safeTitle = this._escapeAngleBrackets(String(title || '').trim() || L.untitled).replace(/\r?\n/g, ' ');
    const dateStr = this._formatDate(exportedAt);
    const sourcesMap = this._buildSourcesMap(sources);

    const lines = [];
    lines.push(`# ${safeTitle}`);
    lines.push('');
    lines.push(`_${L.exported}: ${dateStr}_`);

    if (Array.isArray(sources) && sources.length > 0) {
      lines.push('');
      lines.push(`## ${L.sources}`);
      lines.push('');
      for (const src of sources) {
        const sTitle = this._escapeAngleBrackets(String(src?.title || '').trim() || L.untitled);
        const safeUrl = this._sanitizeMarkdownUrl(src?.url);
        if (safeUrl) {
          const escapedTitle = this._escapeMarkdownLinkText(sTitle);
          lines.push(`- [${escapedTitle}](${safeUrl})`);
        } else {
          lines.push(`- ${sTitle.replace(/\r?\n/g, ' ')}`);
        }
      }
    }

    lines.push('');
    lines.push(`## ${L.chat}`);

    for (const turn of Array.isArray(turns) ? turns : []) {
      if (!turn) continue;
      const roleLabel = turn.role === 'user' ? L.user : L.assistant;
      const body = String(turn.text || '').trim();
      lines.push('');
      lines.push(`### ${roleLabel}`);
      lines.push('');
      lines.push(body);

      if (turn.role === 'assistant' && Array.isArray(turn.citations) && turn.citations.length > 0) {
        lines.push('');
        lines.push(`**${L.citations}:**`);
        for (const rawCit of turn.citations) {
          const cit = this._resolveCitation(rawCit, sourcesMap, L.source);
          const safeSourceTitle = this._escapeAngleBrackets(cit.sourceTitle).replace(/\r?\n/g, ' ');
          const quotePart = cit.excerpt ? ` — "${cit.excerpt}"` : '';
          lines.push(`- [${cit.index}] **${safeSourceTitle}**${quotePart}`);
        }
      }
    }

    return lines.join('\n').trim() + '\n';
  },

  // Format a single Q&A answer as Markdown source ({ title, text })
  formatAnswerToMarkdown({
    title,
    question,
    answer,
    citations = [],
    sources = [],
    exportedAt,
    lang = 'en'
  } = {}) {
    const L = this._getLabels(lang);
    const sourcesMap = this._buildSourcesMap(sources);
    const cleanQuestion = typeof question === 'string' ? question.trim() : '';
    const cleanAnswer = typeof answer === 'string' ? answer.trim() : '';

    let rawTitle = typeof title === 'string' ? title.trim() : '';
    if (!rawTitle) {
      rawTitle = cleanQuestion || L.defaultAnswerTitle;
    }
    const finalTitle = this._capTitle(rawTitle, 100) || L.defaultAnswerTitle;

    const lines = [];
    lines.push(`# ${finalTitle}`);
    if (exportedAt) {
      lines.push('');
      lines.push(`_${L.exported}: ${this._formatDate(exportedAt)}_`);
    }

    if (cleanQuestion) {
      lines.push('');
      lines.push(`## ${L.question}`);
      lines.push('');
      lines.push(cleanQuestion);
    }

    lines.push('');
    lines.push(`## ${L.answer}`);
    lines.push('');
    lines.push(cleanAnswer);

    if (Array.isArray(citations) && citations.length > 0) {
      lines.push('');
      lines.push(`### ${L.citations}`);
      lines.push('');
      for (const rawCit of citations) {
        const cit = this._resolveCitation(rawCit, sourcesMap, L.source);
        const quotePart = cit.excerpt ? ` — "${cit.excerpt}"` : '';
        lines.push(`- [${cit.index}] **${cit.sourceTitle}**${quotePart}`);
      }
    }

    return {
      title: finalTitle,
      text: lines.join('\n').trim() + '\n'
    };
  },

  // Format bold, italic, and citation markers on HTML-escaped plain text (never URLs/attributes)
  _formatInlineText(text) {
    let out = text;
    out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    out = out.replace(/(^|[^*])\*([^*]+)\*(?!\*)/g, '$1<em>$2</em>');
    out = out.replace(/\[(\d+)\]/g, '<sup class="citation-badge">[$1]</sup>');
    return out;
  },

  // Render inline Markdown on ALREADY HTML-escaped text
  _renderInlineMarkdown(escapedLine) {
    const codeTokens = [];
    // Protect inline code spans first
    let out = escapedLine.replace(/`([^`]+)`/g, (_, code) => {
      const idx = codeTokens.length;
      codeTokens.push(`<code>${code}</code>`);
      return `\u0000CODE${idx}\u0000`;
    });

    // Safe Markdown links: [text](url) — strictly allow only http(s)://
    // Format ONLY the label, protect finished <a> tags in placeholders so href is never touched
    const linkTokens = [];
    out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, label, rawHref) => {
      const unescapedHref = rawHref.replace(/&amp;/g, '&').trim();
      if (this._isSafeHttpUrl(unescapedHref)) {
        const safeHref = this._escapeHtml(unescapedHref);
        const formattedLabel = this._formatInlineText(label);
        const idx = linkTokens.length;
        linkTokens.push(
          `<a href="${safeHref}" target="_blank" rel="noopener noreferrer">${formattedLabel}</a>`
        );
        return `\u0000LINK${idx}\u0000`;
      }
      return label;
    });

    // Bold, italic, and citation markers on non-link surrounding text
    out = this._formatInlineText(out);

    // Restore link tokens first, then inline code spans (so code inside link labels restores cleanly)
    out = out.replace(/\u0000LINK(\d+)\u0000/g, (_, idx) => linkTokens[Number(idx)] || '');
    out = out.replace(/\u0000CODE(\d+)\u0000/g, (_, idx) => codeTokens[Number(idx)] || '');

    return out;
  },

  _splitMarkdownTableRow(line) {
    let trimmed = String(line || '').trim();
    if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
    if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1);
    const cells = [];
    let current = '';
    for (let idx = 0; idx < trimmed.length; idx++) {
      const ch = trimmed[idx];
      if (ch === '\\' && idx + 1 < trimmed.length && trimmed[idx + 1] === '|') {
        current += '|';
        idx++;
      } else if (ch === '|') {
        cells.push(current.trim());
        current = '';
      } else {
        current += ch;
      }
    }
    cells.push(current.trim());
    return cells;
  },

  _isMarkdownTableSeparator(line) {
    const trimmed = String(line || '').trim();
    if (!trimmed.includes('|')) return false;
    const cells = this._splitMarkdownTableRow(trimmed);
    if (cells.length === 0) return false;
    return cells.every(cell => /^:?-{1,}:?$/.test(cell));
  },

  // Convert Markdown string to XSS-safe HTML
  _renderMarkdownToSafeHtml(rawText) {
    const normalized = String(rawText ?? '').replace(/\r\n/g, '\n');
    const lines = normalized.split('\n');
    const html = [];

    let inCodeBlock = false;
    let codeLines = [];
    let codeLang = '';
    let listType = null; // 'ul' | 'ol' | null
    let inBlockquote = false;
    let quoteLines = [];
    let paraLines = [];

    const flushPara = () => {
      if (paraLines.length === 0) return;
      const content = paraLines.map(l => this._renderInlineMarkdown(this._escapeHtml(l))).join('<br>');
      html.push(`<p>${content}</p>`);
      paraLines = [];
    };

    const flushList = () => {
      if (!listType) return;
      html.push(`</${listType}>`);
      listType = null;
    };

    const flushQuote = () => {
      if (!inBlockquote) return;
      const content = quoteLines.map(l => this._renderInlineMarkdown(this._escapeHtml(l))).join('<br>');
      html.push(`<blockquote>${content}</blockquote>`);
      inBlockquote = false;
      quoteLines = [];
    };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const fenceMatch = line.match(/^```([\w-]*)\s*$/);
      if (fenceMatch) {
        if (inCodeBlock) {
          const langAttr = codeLang ? ` class="language-${this._escapeHtml(codeLang)}"` : '';
          html.push(`<pre><code${langAttr}>${this._escapeHtml(codeLines.join('\n'))}</code></pre>`);
          inCodeBlock = false;
          codeLines = [];
          codeLang = '';
        } else {
          flushPara();
          flushList();
          flushQuote();
          inCodeBlock = true;
          codeLang = fenceMatch[1] || '';
          codeLines = [];
        }
        continue;
      }

      if (inCodeBlock) {
        codeLines.push(line);
        continue;
      }

      if (line.trim() === '') {
        flushPara();
        flushList();
        flushQuote();
        continue;
      }

      const headingMatch = line.match(/^(#{1,4})\s+(.*)$/);
      if (headingMatch) {
        flushPara();
        flushList();
        flushQuote();
        const level = headingMatch[1].length;
        html.push(`<h${level}>${this._renderInlineMarkdown(this._escapeHtml(headingMatch[2]))}</h${level}>`);
        continue;
      }

      const quoteMatch = line.match(/^>\s?(.*)$/);
      if (quoteMatch) {
        flushPara();
        flushList();
        inBlockquote = true;
        quoteLines.push(quoteMatch[1]);
        continue;
      } else {
        flushQuote();
      }

      const ulMatch = line.match(/^[-*]\s+(.*)$/);
      if (ulMatch) {
        flushPara();
        if (listType !== 'ul') {
          flushList();
          html.push('<ul>');
          listType = 'ul';
        }
        html.push(`<li>${this._renderInlineMarkdown(this._escapeHtml(ulMatch[1]))}</li>`);
        continue;
      }

      const olMatch = line.match(/^\d+\.\s+(.*)$/);
      if (olMatch) {
        flushPara();
        if (listType !== 'ol') {
          flushList();
          html.push('<ol>');
          listType = 'ol';
        }
        html.push(`<li>${this._renderInlineMarkdown(this._escapeHtml(olMatch[1]))}</li>`);
        continue;
      }

      // Markdown pipe tables (header row + separator row + body rows)
      if (
        line.includes('|') &&
        i + 1 < lines.length &&
        this._isMarkdownTableSeparator(lines[i + 1])
      ) {
        flushPara();
        flushList();
        flushQuote();
        const headerCells = this._splitMarkdownTableRow(line);
        i += 2;
        const bodyRows = [];
        while (i < lines.length) {
          const rowLine = lines[i].trim();
          if (
            !rowLine ||
            !rowLine.includes('|') ||
            /^```/.test(rowLine) ||
            /^#{1,4}\s+/.test(rowLine) ||
            /^>\s?/.test(rowLine)
          ) {
            break;
          }
          bodyRows.push(this._splitMarkdownTableRow(lines[i]));
          i++;
        }
        i--;
        const thHtml = headerCells
          .map(cell => `<th>${this._renderInlineMarkdown(this._escapeHtml(cell))}</th>`)
          .join('');
        let tableHtml = `<table><thead><tr>${thHtml}</tr></thead>`;
        if (bodyRows.length > 0) {
          const tbodyHtml = bodyRows
            .map(row => {
              const tdHtml = row
                .map(cell => `<td>${this._renderInlineMarkdown(this._escapeHtml(cell))}</td>`)
                .join('');
              return `<tr>${tdHtml}</tr>`;
            })
            .join('');
          tableHtml += `<tbody>${tbodyHtml}</tbody>`;
        }
        tableHtml += '</table>';
        html.push(tableHtml);
        continue;
      }

      flushList();
      paraLines.push(line);
    }

    if (inCodeBlock) {
      const langAttr = codeLang ? ` class="language-${this._escapeHtml(codeLang)}"` : '';
      html.push(`<pre><code${langAttr}>${this._escapeHtml(codeLines.join('\n'))}</code></pre>`);
    }
    flushPara();
    flushList();
    flushQuote();

    return html.join('\n');
  },

  // Render full chat to a complete printable HTML document (XSS-safe)
  formatChatToPrintableHtml({
    title,
    notebookId,
    exportedAt,
    sources = [],
    turns = [],
    lang = 'en'
  } = {}) {
    const L = this._getLabels(lang);
    const htmlLang = typeof lang === 'string' && lang.toLowerCase().startsWith('ru') ? 'ru' : 'en';
    const safeTitle = this._escapeHtml(String(title || '').trim() || L.untitled);
    const dateStr = this._escapeHtml(this._formatDate(exportedAt));
    const sourcesMap = this._buildSourcesMap(sources);

    let sourcesHtml = '';
    if (Array.isArray(sources) && sources.length > 0) {
      const items = sources
        .map(src => {
          const sTitle = this._escapeHtml(String(src?.title || '').trim() || L.untitled);
          if (this._isSafeHttpUrl(src?.url)) {
            const safeUrl = this._escapeHtml(src.url.trim());
            return `<li><a href="${safeUrl}" target="_blank" rel="noopener noreferrer">${sTitle}</a></li>`;
          }
          return `<li>${sTitle}</li>`;
        })
        .join('\n');
      sourcesHtml = `
        <section class="sources-section">
          <h2>${this._escapeHtml(L.sources)}</h2>
          <ul>${items}</ul>
        </section>`;
    }

    const turnsHtml = (Array.isArray(turns) ? turns : [])
      .filter(Boolean)
      .map(turn => {
        const isUser = turn.role === 'user';
        const roleLabel = this._escapeHtml(isUser ? L.user : L.assistant);
        const bodyHtml = this._renderMarkdownToSafeHtml(turn.text || '');

        let citationsHtml = '';
        if (!isUser && Array.isArray(turn.citations) && turn.citations.length > 0) {
          const citItems = turn.citations
            .map(rawCit => {
              const cit = this._resolveCitation(rawCit, sourcesMap, L.source);
              const sTitle = this._escapeHtml(cit.sourceTitle);
              const titleHtml = this._isSafeHttpUrl(cit.sourceUrl)
                ? `<a href="${this._escapeHtml(cit.sourceUrl.trim())}" target="_blank" rel="noopener noreferrer"><strong>${sTitle}</strong></a>`
                : `<strong>${sTitle}</strong>`;
              const excerptHtml = cit.excerpt
                ? ` — <span class="citation-excerpt">&ldquo;${this._escapeHtml(cit.excerpt)}&rdquo;</span>`
                : '';
              return `<li><span class="citation-index">[${this._escapeHtml(cit.index)}]</span> ${titleHtml}${excerptHtml}</li>`;
            })
            .join('\n');
          citationsHtml = `
            <div class="citations-block">
              <div class="citations-title">${this._escapeHtml(L.citations)}</div>
              <ul class="citations-list">${citItems}</ul>
            </div>`;
        }

        return `
          <article class="turn ${isUser ? 'turn-user' : 'turn-assistant'}">
            <div class="turn-role">${roleLabel}</div>
            <div class="turn-body">${bodyHtml}</div>
            ${citationsHtml}
          </article>`;
      })
      .join('\n');

    return `<!DOCTYPE html>
<html lang="${htmlLang}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${safeTitle}</title>
  <style>
    * { box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
      color: #1d1d1f;
      background: #ffffff;
      line-height: 1.6;
      margin: 0;
      padding: 32px 24px;
    }
    .doc {
      max-width: 820px;
      margin: 0 auto;
    }
    header {
      border-bottom: 1px solid #e5e7eb;
      padding-bottom: 16px;
      margin-bottom: 24px;
    }
    header h1 {
      margin: 0 0 6px 0;
      font-size: 26px;
      line-height: 1.25;
    }
    .meta {
      font-size: 13px;
      color: #6b7280;
    }
    .sources-section {
      background: #f8fafc;
      border: 1px solid #e5e7eb;
      border-radius: 10px;
      padding: 14px 18px;
      margin-bottom: 24px;
    }
    .sources-section h2 {
      margin: 0 0 8px 0;
      font-size: 15px;
      color: #374151;
    }
    .sources-section ul {
      margin: 0;
      padding-left: 20px;
    }
    .turn {
      margin-bottom: 22px;
      padding: 16px 18px;
      border-radius: 10px;
      border: 1px solid #e5e7eb;
      page-break-inside: avoid;
    }
    .turn-user {
      background: #f3f6fb;
      border-color: #dbeafe;
    }
    .turn-assistant {
      background: #ffffff;
    }
    .turn-role {
      font-size: 12px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: #4b5563;
      margin-bottom: 8px;
    }
    .turn-body h1, .turn-body h2, .turn-body h3, .turn-body h4 {
      margin: 14px 0 8px 0;
      line-height: 1.3;
    }
    .turn-body p {
      margin: 0 0 10px 0;
    }
    .turn-body p:last-child {
      margin-bottom: 0;
    }
    .turn-body ul, .turn-body ol {
      margin: 8px 0 12px 0;
      padding-left: 22px;
    }
    .turn-body blockquote {
      margin: 10px 0;
      padding: 8px 14px;
      border-left: 3px solid #93c5fd;
      background: #f8fafc;
      color: #374151;
    }
    .turn-body table {
      border-collapse: collapse;
      width: 100%;
      margin: 12px 0;
      font-size: 0.94em;
    }
    .turn-body th, .turn-body td {
      border: 1px solid #d1d5db;
      padding: 8px 10px;
      text-align: left;
      vertical-align: top;
    }
    .turn-body th {
      background: #f3f4f6;
      font-weight: 600;
    }
    .turn-body code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 0.9em;
      background: #f3f4f6;
      padding: 2px 5px;
      border-radius: 4px;
    }
    .turn-body pre {
      background: #f3f4f6;
      padding: 12px 14px;
      border-radius: 8px;
      overflow-x: auto;
      margin: 10px 0;
    }
    .turn-body pre code {
      background: transparent;
      padding: 0;
    }
    .citation-badge {
      font-size: 0.78em;
      color: #1d4ed8;
      font-weight: 600;
    }
    .citations-block {
      margin-top: 14px;
      padding-top: 10px;
      border-top: 1px dashed #d1d5db;
      font-size: 13px;
      color: #374151;
    }
    .citations-title {
      font-weight: 600;
      margin-bottom: 6px;
    }
    .citations-list {
      margin: 0;
      padding-left: 18px;
    }
    .citations-list li {
      margin-bottom: 4px;
    }
    a {
      color: #1d4ed8;
      text-decoration: underline;
    }
    @media print {
      body { padding: 0; }
      .no-print { display: none !important; }
      .turn { break-inside: avoid; }
      a { color: #1d1d1f; text-decoration: none; }
    }
  </style>
</head>
<body>
  <main class="doc">
    <header>
      <h1>${safeTitle}</h1>
      <div class="meta">${this._escapeHtml(L.exported)}: ${dateStr}</div>
    </header>
    ${sourcesHtml}
    <section class="chat-section">
      ${turnsHtml}
    </section>
  </main>
</body>
</html>`;
  },

  // Format Highlight & Snipe selection as Markdown source
  formatSnipeToMarkdown({
    selectionText,
    pageTitle,
    pageUrl,
    savedAt,
    lang = 'en'
  } = {}) {
    if (!selectionText || !String(selectionText).trim()) {
      return null;
    }

    const L = this._getLabels(lang);
    const trimmed = String(selectionText).trim().replace(/\r\n/g, '\n');
    const cleanPageTitle = String(pageTitle || '').trim() || String(pageUrl || '').trim() || L.untitled;
    const title = this._capTitle(`${L.snippetPrefix}: ${cleanPageTitle}`, 100);
    const dateStr = this._formatDate(savedAt);
    const quoted = trimmed
      .split('\n')
      .map(line => `> ${line}`)
      .join('\n');

    const lines = [
      `# ${cleanPageTitle}`,
      '',
      `- **${L.source}:** ${pageUrl || ''}`,
      `- **${L.saved}:** ${dateStr}`,
      '',
      quoted
    ];

    return {
      title,
      text: lines.join('\n') + '\n'
    };
  },

  // Check if a DOM/mock node is a Material icon (e.g. <mat-icon>lock</mat-icon>)
  _isMatIcon(node) {
    if (!node || node.nodeType !== 1) return false;
    const tag = String(node.tagName || '').toUpperCase();
    const cls = typeof node.className === 'string' ? node.className : '';
    return tag === 'MAT-ICON' || /\bmat-icon\b/.test(cls);
  },

  // Recursively collect text while skipping <mat-icon> nodes
  _collectCleanText(node, out) {
    if (!node) return;
    if (node.nodeType === 3) {
      if (node.textContent) out.push(node.textContent);
      return;
    }
    if (node.nodeType !== 1 || this._isMatIcon(node)) return;

    const children = node.childNodes;
    if (children && children.length > 0) {
      for (let i = 0; i < children.length; i++) {
        this._collectCleanText(children[i], out);
      }
    } else if (node.textContent) {
      out.push(node.textContent);
    }
  },

  // Strip <mat-icon> ("lock" etc.) from a node or list of nodes and return clean text
  cleanDomTextStripLockIcons(nodes) {
    const list = Array.isArray(nodes)
      ? nodes
      : nodes && typeof nodes.length === 'number' && !nodes.nodeType
        ? Array.from(nodes)
        : nodes
          ? [nodes]
          : [];

    const parts = [];
    for (const node of list) {
      const buf = [];
      this._collectCleanText(node, buf);
      const chunk = buf.join('').replace(/\s+/g, ' ').trim();
      if (chunk) parts.push(chunk);
    }
    return parts.join('\n');
  },

  // Inline walk for chat viewer DOM -> Markdown
  _walkInline(node) {
    if (!node) return '';
    if (node.nodeType === 3) return node.textContent || '';
    if (node.nodeType !== 1 || this._isMatIcon(node)) return '';

    const tag = String(node.tagName || '').toUpperCase();
    const testId = typeof node.getAttribute === 'function' ? node.getAttribute('data-testid') : null;

    if (testId === 'citation-marker') {
      const markerText = String(node.textContent || '').trim();
      return markerText ? `[${markerText}]` : '';
    }

    if (tag === 'BR') return '\n';

    const children = node.childNodes ? Array.from(node.childNodes) : [];
    const inner = children.length > 0
      ? children.map(ch => this._walkInline(ch)).join('')
      : node.textContent || '';

    if (tag === 'B' || tag === 'STRONG') {
      const trimmed = inner.trim();
      return trimmed ? `**${trimmed}**` : '';
    }
    if (tag === 'I' || tag === 'EM') {
      const trimmed = inner.trim();
      return trimmed ? `*${trimmed}*` : '';
    }
    if (tag === 'CODE') {
      return inner ? `\`${inner}\`` : '';
    }
    if (tag === 'A') {
      const href = typeof node.getAttribute === 'function' ? node.getAttribute('href') : null;
      const trimmed = inner.trim();
      const safeUrl = this._sanitizeMarkdownUrl(href);
      if (safeUrl && trimmed) {
        return `[${this._escapeMarkdownLinkText(trimmed)}](${safeUrl})`;
      }
      return inner;
    }

    return inner;
  },

  _normalizeInlineBlock(str) {
    return String(str || '')
      .replace(/[ \t]*\n[ \t]*/g, '\n')
      .replace(/[ \t]+/g, ' ')
      .trim();
  },

  _hasBlockDescendants(node) {
    const children = node?.childNodes ? Array.from(node.childNodes) : [];
    for (const ch of children) {
      if (ch.nodeType !== 1 || this._isMatIcon(ch)) continue;
      const tag = String(ch.tagName || '').toUpperCase();
      const cls = typeof ch.className === 'string' ? ch.className : '';
      if (
        [
          'DIV',
          'P',
          'H1',
          'H2',
          'H3',
          'H4',
          'UL',
          'OL',
          'LI',
          'PRE',
          'BLOCKQUOTE',
          'TABLE',
          'THEAD',
          'TBODY',
          'TFOOT',
          'TR',
          'PARAGRAPH-ELEMENT-VIEW'
        ].includes(tag) ||
        /\b(paragraph|heading[1-4]|list-item)\b/.test(cls)
      ) {
        return true;
      }
      if (this._hasBlockDescendants(ch)) return true;
    }
    return false;
  },

  _collectTableRows(node, rows) {
    const children = node?.childNodes ? Array.from(node.childNodes) : [];
    for (const ch of children) {
      if (ch.nodeType !== 1 || this._isMatIcon(ch)) continue;
      const tag = String(ch.tagName || '').toUpperCase();
      if (tag === 'TR') {
        rows.push(ch);
      } else if (tag === 'THEAD' || tag === 'TBODY' || tag === 'TFOOT') {
        this._collectTableRows(ch, rows);
      }
    }
  },

  _convertTableToMarkdown(tableNode) {
    const rows = [];
    this._collectTableRows(tableNode, rows);
    if (rows.length === 0) return '';

    const mdLines = [];
    let colCount = 0;

    for (let rIdx = 0; rIdx < rows.length; rIdx++) {
      const row = rows[rIdx];
      const cellNodes = (row.childNodes ? Array.from(row.childNodes) : []).filter(ch => {
        if (ch.nodeType !== 1 || this._isMatIcon(ch)) return false;
        const t = String(ch.tagName || '').toUpperCase();
        return t === 'TH' || t === 'TD';
      });
      if (cellNodes.length === 0) continue;

      const cells = cellNodes.map(cell =>
        this._walkInline(cell)
          .replace(/\s+/g, ' ')
          .trim()
          .replace(/\|/g, '\\|')
      );
      colCount = Math.max(colCount, cells.length);
      mdLines.push(`| ${cells.join(' | ')} |`);

      if (mdLines.length === 1) {
        const isHeaderRow = cellNodes.some(c => String(c.tagName || '').toUpperCase() === 'TH');
        if (isHeaderRow || rows.length > 1) {
          mdLines.push(`| ${cells.map(() => '---').join(' | ')} |`);
        }
      }
    }

    return mdLines.join('\n');
  },

  _walkBlocks(node, blocks) {
    if (!node) return;
    if (node.nodeType === 3) {
      const txt = String(node.textContent || '').trim();
      if (txt) blocks.push(txt);
      return;
    }
    if (node.nodeType !== 1 || this._isMatIcon(node)) return;

    const tag = String(node.tagName || '').toUpperCase();
    const cls = typeof node.className === 'string' ? node.className : '';

    if (tag === 'PRE') {
      const buf = [];
      this._collectCleanText(node, buf);
      const code = buf.join('').trim();
      if (code) blocks.push(`\`\`\`\n${code}\n\`\`\``);
      return;
    }

    if (tag === 'TABLE') {
      const tableMd = this._convertTableToMarkdown(node);
      if (tableMd) blocks.push(tableMd);
      return;
    }

    if (tag === 'OL') {
      const children = node.childNodes ? Array.from(node.childNodes) : [];
      let itemIndex = 1;
      for (const ch of children) {
        if (ch.nodeType !== 1 || this._isMatIcon(ch)) continue;
        const chTag = String(ch.tagName || '').toUpperCase();
        const chCls = typeof ch.className === 'string' ? ch.className : '';
        if (chTag === 'LI' || /\blist-item\b/.test(chCls)) {
          const inner = this._normalizeInlineBlock(this._walkInline(ch));
          if (inner) {
            blocks.push(`${itemIndex}. ${inner}`);
            itemIndex++;
          }
        } else {
          this._walkBlocks(ch, blocks);
        }
      }
      return;
    }

    if (tag === 'UL') {
      const children = node.childNodes ? Array.from(node.childNodes) : [];
      for (const ch of children) {
        if (ch.nodeType !== 1 || this._isMatIcon(ch)) continue;
        const chTag = String(ch.tagName || '').toUpperCase();
        const chCls = typeof ch.className === 'string' ? ch.className : '';
        if (chTag === 'LI' || /\blist-item\b/.test(chCls)) {
          const inner = this._normalizeInlineBlock(this._walkInline(ch));
          if (inner) blocks.push(`- ${inner}`);
        } else {
          this._walkBlocks(ch, blocks);
        }
      }
      return;
    }

    const headingTagMatch = tag.match(/^H([1-4])$/);
    const headingClassMatch = cls.match(/\bheading([1-4])\b/);
    const headingLevel = headingTagMatch?.[1] || headingClassMatch?.[1];
    if (headingLevel) {
      const inner = this._normalizeInlineBlock(this._walkInline(node));
      if (inner) blocks.push(`${'#'.repeat(Number(headingLevel))} ${inner}`);
      return;
    }

    if (tag === 'LI' || /\blist-item\b/.test(cls)) {
      const inner = this._normalizeInlineBlock(this._walkInline(node));
      if (inner) blocks.push(`- ${inner}`);
      return;
    }

    if (tag === 'BLOCKQUOTE') {
      const inner = this._normalizeInlineBlock(this._walkInline(node));
      if (inner) {
        blocks.push(
          inner
            .split('\n')
            .map(l => `> ${l}`)
            .join('\n')
        );
      }
      return;
    }

    if ((tag === 'P' || /\bparagraph\b/.test(cls)) && !this._hasBlockDescendants(node)) {
      const inner = this._normalizeInlineBlock(this._walkInline(node));
      if (inner) blocks.push(inner);
      return;
    }

    if (this._hasBlockDescendants(node)) {
      const children = node.childNodes ? Array.from(node.childNodes) : [];
      for (const ch of children) {
        this._walkBlocks(ch, blocks);
      }
      return;
    }

    const inner = this._normalizeInlineBlock(this._walkInline(node));
    if (inner) blocks.push(inner);
  },

  // Convert a NotebookLM chat-viewer DOM node into clean Markdown
  convertChatViewerNodeToMarkdown(rootNode) {
    if (!rootNode) return '';
    const blocks = [];
    this._walkBlocks(rootNode, blocks);

    const isListLine = line => line.startsWith('- ') || /^\d+\.\s/.test(line);
    const out = [];
    for (let i = 0; i < blocks.length; i++) {
      const curr = blocks[i];
      const prev = i > 0 ? blocks[i - 1] : null;
      if (prev !== null) {
        const bothList = isListLine(prev) && isListLine(curr);
        out.push(bothList ? '\n' : '\n\n');
      }
      out.push(curr);
    }

    return out.join('').trim();
  }
};

if (typeof globalThis !== 'undefined') globalThis.NotebookLMExport = NotebookLMExport;
if (typeof module !== 'undefined' && module.exports) module.exports = NotebookLMExport;
