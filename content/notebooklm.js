// Content script for Gemini Notebook (NotebookLM)
// Features: Bulk Delete Sources, Bulk Copy Sources, Drive Sync,
// Chat Export (MD/PDF), Save Chat / Save Answer as Source

(function() {
  'use strict';

  // Feature flags & language
  let isBulkDeleteEnabled = true;
  let isSyncEnabled = true;
  let isSyncing = false;
  let storedLanguage = null;

  // Injected UI references
  let actionCluster = null;
  let deleteButton = null;
  let copyButton = null;
  let syncButton = null;
  let observer = null;
  let observedSourcePanel = null;
  let chatObserver = null;
  let observedChatPanel = null;
  let bootstrapObserver = null;
  const panelParentObservers = new Map();
  let clickUpdateTimer = null;
  let setupTimer500 = null;
  let setupTimer800 = null;
  let activeModalClose = null;
  let currentNotebookId = null;

  // ============================================
  // Localization (EN / RU)
  // ============================================

  const STRINGS = {
    en: {
      deleteSelected: (n) => `Delete (${n})`,
      copySelected: (n) => `Copy (${n})`,
      confirmDelete: (n) => `Delete ${n} source(s)? This cannot be undone.`,
      deleting: 'Deleting...',
      deleted: (ok, fail) => fail > 0 ? `✓ Deleted: ${ok}, failed: ${fail}` : `✓ Deleted: ${ok}`,
      reloadRequired: 'Extension was updated. Please reload the page (F5).',
      noResponse: 'No response from extension. Please reload the page (F5).',
      syncTitle: 'Sync Google Drive sources',
      syncing: 'Syncing...',
      noDriveSources: 'No Google Drive sources found',
      syncedResult: (synced, fresh) => `Synced: ${synced}, up-to-date: ${fresh}`,
      allDriveFresh: (fresh) => `All ${fresh} Drive source(s) up-to-date`,
      syncPartialError: (synced, fresh, errors) =>
        `Drive sync errors: ${errors}` +
        (synced > 0 || fresh > 0 ? ` (synced: ${synced}, up-to-date: ${fresh})` : ''),
      copyModalTitle: (n) => `Copy ${n} source(s) to notebook`,
      searchNotebooks: 'Search notebooks...',
      noMatchingNotebooks: 'No matching notebooks',
      loadingNotebooks: 'Loading notebooks...',
      checkingSources: 'Checking sources...',
      copyPlanFailedWarning: 'Could not inspect source types in advance; local PDFs/files will be copied as extracted text.',
      missingSourcesWarning: (n) => `${n} selected source(s) are no longer in this notebook and will be skipped`,
      pdfFallbackWarning: (n) => `${n} PDF/file source(s) will be copied as extracted text`,
      unsupportedWarning: (n) => `${n} unsupported source(s) (e.g. images) will be skipped`,
      copyAction: 'Copy',
      copying: 'Copying...',
      cancel: 'Cancel',
      copyDone: (copied, asText, skipped, errors = 0) => {
        let msg = `✓ Copied: ${copied}`;
        if (asText > 0) msg += ` (${asText} as text)`;
        if (skipped > 0) msg += `, skipped: ${skipped}`;
        if (errors > 0) msg += `, errors: ${errors}`;
        return msg;
      },
      exportMd: 'Export MD',
      exportPdf: 'Export PDF',
      saveChat: 'Save Chat',
      saveAnswerTitle: 'Save answer as source',
      saveAnswerBtn: 'Save to Source',
      saveChatModalTitle: 'Save chat as source',
      saveAnswerModalTitle: 'Save answer as source',
      sourceTitleLabel: 'Source title',
      targetNotebookLabel: 'Target notebook',
      currentNotebookSuffix: '(current)',
      saveAction: 'Save',
      saving: 'Saving...',
      savedAsSource: '✓ Saved as source!',
      noChatMessages: 'No chat messages found to export',
      exporting: 'Exporting...',
      exportedMd: '✓ Markdown exported!',
      exportedMdPartial: '✓ Markdown exported (visible/partial chat history)',
      partialExportNotice: 'Note: exported visible/partial chat history',
      chatDefaultTitle: 'Chat export',
      answerDefaultTitle: 'Gemini Notebook Answer',
      sourcesHeading: 'Sources',
      chatHeading: 'Chat',
      userLabel: 'User',
      assistantLabel: 'Gemini Notebook',
      citationsLabel: 'Citations',
      exportedLabel: 'Exported',
      questionLabel: 'Question',
      answerLabel: 'Answer',
      sourceFallback: 'Source',
      untitled: 'Untitled'
    },
    ru: {
      deleteSelected: (n) => `Удалить (${n})`,
      copySelected: (n) => `Копировать (${n})`,
      confirmDelete: (n) => `Удалить ${n} источник(ов)? Это действие нельзя отменить.`,
      deleting: 'Удаление...',
      deleted: (ok, fail) => fail > 0 ? `✓ Удалено: ${ok}, не удалось: ${fail}` : `✓ Удалено: ${ok}`,
      reloadRequired: 'Расширение было обновлено. Перезагрузите страницу (F5).',
      noResponse: 'Нет ответа от расширения. Перезагрузите страницу (F5).',
      syncTitle: 'Синхронизировать Google Drive источники',
      syncing: 'Синхронизация...',
      noDriveSources: 'Нет источников Google Drive',
      syncedResult: (synced, fresh) => `Синхронизировано: ${synced}, актуальны: ${fresh}`,
      allDriveFresh: (fresh) => `Все ${fresh} Drive-источник(ов) актуальны`,
      syncPartialError: (synced, fresh, errors) =>
        `Ошибки синхронизации Drive: ${errors}` +
        (synced > 0 || fresh > 0 ? ` (обновлено: ${synced}, актуальны: ${fresh})` : ''),
      copyModalTitle: (n) => `Копировать ${n} источник(ов) в блокнот`,
      searchNotebooks: 'Поиск блокнотов...',
      noMatchingNotebooks: 'Подходящих блокнотов нет',
      loadingNotebooks: 'Загрузка блокнотов...',
      checkingSources: 'Проверка источников...',
      copyPlanFailedWarning: 'Не удалось заранее проверить типы источников; локальные PDF/файлы будут скопированы как текст.',
      missingSourcesWarning: (n) => `${n} выбранных источник(ов) уже отсутствуют в блокноте и будут пропущены`,
      pdfFallbackWarning: (n) => `${n} PDF/файл(ов) будут скопированы как извлечённый текст`,
      unsupportedWarning: (n) => `${n} неподдерживаемых источник(ов) (например, изображения) будут пропущены`,
      copyAction: 'Копировать',
      copying: 'Копирование...',
      cancel: 'Отмена',
      copyDone: (copied, asText, skipped, errors = 0) => {
        let msg = `✓ Скопировано: ${copied}`;
        if (asText > 0) msg += ` (${asText} как текст)`;
        if (skipped > 0) msg += `, пропущено: ${skipped}`;
        if (errors > 0) msg += `, ошибок: ${errors}`;
        return msg;
      },
      exportMd: 'Экспорт MD',
      exportPdf: 'Экспорт PDF',
      saveChat: 'Чат → источник',
      saveAnswerTitle: 'Сохранить ответ как источник',
      saveAnswerBtn: 'В источники',
      saveChatModalTitle: 'Сохранить чат как источник',
      saveAnswerModalTitle: 'Сохранить ответ как источник',
      sourceTitleLabel: 'Название источника',
      targetNotebookLabel: 'Целевой блокнот',
      currentNotebookSuffix: '(текущий)',
      saveAction: 'Сохранить',
      saving: 'Сохранение...',
      savedAsSource: '✓ Сохранено как источник!',
      noChatMessages: 'В чате нет сообщений для экспорта',
      exporting: 'Экспорт...',
      exportedMd: '✓ Markdown сохранён!',
      exportedMdPartial: '✓ Markdown сохранён (видимая/неполная история чата)',
      partialExportNotice: 'Примечание: экспортирована видимая/неполная история чата',
      chatDefaultTitle: 'Экспорт чата',
      answerDefaultTitle: 'Ответ Gemini Notebook',
      sourcesHeading: 'Источники',
      chatHeading: 'Чат',
      userLabel: 'Пользователь',
      assistantLabel: 'Gemini Notebook',
      citationsLabel: 'Цитаты',
      exportedLabel: 'Экспортировано',
      questionLabel: 'Вопрос',
      answerLabel: 'Ответ',
      sourceFallback: 'Источник',
      untitled: 'Без названия'
    }
  };

  function getLang() {
    const raw = storedLanguage || document.documentElement.lang || navigator.language || 'en';
    return String(raw).toLowerCase().startsWith('ru') ? 'ru' : 'en';
  }

  function L() {
    return STRINGS[getLang()] || STRINGS.en;
  }

  // Detect whether NotebookLM page is currently in dark mode
  function isDarkPage() {
    try {
      const bg = getComputedStyle(document.body).backgroundColor || '';
      const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      if (m) {
        const lum = 0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3]);
        return lum < 128;
      }
    } catch (e) {
      // ignore
    }
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  }

  // Filter notebooks by multi-word query (case-insensitive, matches emoji + name)
  function filterNotebooksList(notebooks, query) {
    const list = Array.isArray(notebooks) ? notebooks : [];
    const trimmed = String(query || '').trim().toLowerCase();
    if (!trimmed) return list.slice();
    const tokens = trimmed.split(/\s+/).filter(Boolean);
    return list.filter(nb => {
      const hay = `${nb.emoji || ''} ${nb.name || ''}`.toLowerCase();
      return tokens.every(tok => hay.includes(tok));
    });
  }

  // Send message safely to background service worker
  async function sendBgMessage(payload) {
    if (!chrome.runtime || !chrome.runtime.sendMessage) {
      throw new Error(L().reloadRequired);
    }
    const response = await chrome.runtime.sendMessage(payload);
    if (!response) {
      throw new Error(L().noResponse);
    }
    if (response.error) {
      throw new Error(response.error);
    }
    return response;
  }

  // ============================================
  // DOM Chat Extraction & RPC Fallback (uses shared NotebookLMExport)
  // ============================================

  // Extract chat turns from visible DOM as fallback when RPC history is unavailable/empty
  function extractChatTurnsFromDOM() {
    const turns = [];
    const panel = document.querySelector('.chat-panel, chat-panel');
    if (!panel) return turns;

    const messageNodes = panel.querySelectorAll(
      'chat-message, .chat-message-pair, .from-user-container, .to-user-container'
    );
    const seen = new Set();

    messageNodes.forEach(node => {
      // Avoid double-counting nested containers
      if (seen.has(node)) return;
      const userEl = node.matches('.from-user-container')
        ? node
        : node.querySelector('.from-user-container, .from-user-message-card-content');
      const modelEl = node.matches('.to-user-container')
        ? node
        : node.querySelector('.to-user-container, .to-user-message-card-content, .model-response-text');

      if (userEl && !seen.has(userEl)) {
        seen.add(userEl);
        const textRoot = userEl.querySelector('[data-testid="chat-message-text"], .message-text-content') || userEl;
        const text = NotebookLMExport.convertChatViewerNodeToMarkdown(textRoot);
        if (text) turns.push({ role: 'user', text });
      }

      if (modelEl && !seen.has(modelEl)) {
        seen.add(modelEl);
        const textRoot =
          modelEl.querySelector('labs-tailwind-doc-viewer, [data-testid="chat-message-text"], .message-text-content, .model-response-text') ||
          modelEl;
        const md = NotebookLMExport.convertChatViewerNodeToMarkdown(textRoot);
        if (md) turns.push({ role: 'assistant', text: md, citations: [] });
      }
    });

    return turns;
  }

  function getCurrentNotebookTitle() {
    const titleInput = document.querySelector('input.title-input, .notebook-title-input');
    if (titleInput && titleInput.value && titleInput.value.trim()) {
      return titleInput.value.trim();
    }
    const h1 = document.querySelector('h1, .notebook-title, [class*="notebook-title"]');
    if (h1 && h1.textContent && h1.textContent.trim()) {
      return h1.textContent.trim();
    }
    return document.title.replace(/\s*[-–—]\s*(NotebookLM|Gemini Notebook).*$/i, '').trim() || L().chatDefaultTitle;
  }

  // Fetch chat history via RPC with automatic DOM fallback
  async function loadChatDataWithFallback(notebookId) {
    let title = getCurrentNotebookTitle();
    let sources = [];
    let turns = [];
    let partialNotice = false;
    let rpcHasIncompleteAssistant = false;

    try {
      const rpcData = await sendBgMessage({ cmd: 'get-chat-history', notebookId });
      if (rpcData.title) title = rpcData.title;
      if (Array.isArray(rpcData.sources)) sources = rpcData.sources;
      const rpcTurns = Array.isArray(rpcData.turns) ? rpcData.turns : [];
      const hasNonEmptyTurn = rpcTurns.some(
        t => t && typeof t.text === 'string' && t.text.trim().length > 0
      );
      if (hasNonEmptyTurn) {
        const hasEmptyAssistant = rpcTurns.some(
          t => t && t.role === 'assistant' && (!t.text || !String(t.text).trim())
        );
        const hasNonEmptyAssistant = rpcTurns.some(
          t => t && t.role === 'assistant' && typeof t.text === 'string' && t.text.trim().length > 0
        );
        rpcHasIncompleteAssistant = hasEmptyAssistant || !hasNonEmptyAssistant;
        turns = rpcTurns;
        if (rpcData.truncated) {
          partialNotice = true;
        }
      }
    } catch (e) {
      console.warn('[Add to NotebookLM] RPC get-chat-history failed, falling back to DOM:', e);
    }

    if (turns.length === 0) {
      turns = extractChatTurnsFromDOM();
      if (turns.length > 0) {
        partialNotice = true;
      }
    } else if (rpcHasIncompleteAssistant) {
      const domTurns = extractChatTurnsFromDOM();
      const domAssistants = domTurns.filter(
        t => t && t.role === 'assistant' && typeof t.text === 'string' && t.text.trim().length > 0
      );
      if (domAssistants.length > 0) {
        const rpcAssistants = turns.filter(t => t && t.role === 'assistant');
        if (rpcAssistants.length === domAssistants.length) {
          let aIdx = 0;
          turns = turns.map(t => {
            if (t && t.role === 'assistant') {
              const domA = domAssistants[aIdx++];
              if (!t.text || !String(t.text).trim()) {
                return { ...t, text: domA.text };
              }
            }
            return t;
          });
        } else {
          turns = domTurns;
        }
        partialNotice = true;
      }
    }

    return {
      title,
      notebookId,
      exportedAt: new Date().toISOString(),
      sources,
      turns,
      lang: getLang(),
      partialNotice
    };
  }

  // ============================================
  // Toast Notifications
  // ============================================

  function showToast(message, type = 'info') {
    const existing = document.getElementById('nlm-sync-toast');
    if (existing) existing.remove();

    const toast = document.createElement('div');
    toast.id = 'nlm-sync-toast';

    const colors = {
      success: { bg: 'rgba(52, 168, 83, 0.94)', border: 'rgba(52, 168, 83, 0.5)' },
      error: { bg: 'rgba(234, 67, 53, 0.94)', border: 'rgba(234, 67, 53, 0.5)' },
      info: { bg: 'rgba(66, 133, 244, 0.94)', border: 'rgba(66, 133, 244, 0.5)' }
    };
    const c = colors[type] || colors.info;

    toast.textContent = message;
    toast.style.cssText = `
      position: fixed;
      bottom: 24px;
      left: 50%;
      transform: translateX(-50%);
      background: ${c.bg};
      color: #fff;
      border: 1px solid ${c.border};
      border-radius: 10px;
      padding: 10px 20px;
      font-size: 13px;
      font-weight: 500;
      font-family: 'Google Sans Text', 'Google Sans', Roboto, -apple-system, sans-serif;
      z-index: 999999;
      backdrop-filter: blur(10px);
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.3);
      transition: opacity 0.3s ease;
    `;
    document.body.appendChild(toast);

    setTimeout(() => {
      toast.style.opacity = '0';
      setTimeout(() => toast.remove(), 300);
    }, 3500);
  }

  // ============================================
  // Shared Styles for Injected Components
  // ============================================

  function ensureStyles() {
    if (document.getElementById('nlm-ext-v14-styles')) return;
    const style = document.createElement('style');
    style.id = 'nlm-ext-v14-styles';
    style.textContent = `
      @keyframes nlm-spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }

      #nlm-action-cluster {
        display: none;
        align-items: center;
        gap: 8px;
        margin-left: 12px;
      }

      .nlm-pill-btn {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        height: 32px;
        padding: 0 14px;
        border-radius: 96px;
        font-size: 13px;
        font-weight: 500;
        cursor: pointer;
        white-space: nowrap;
        font-family: 'Google Sans Text', -apple-system, BlinkMacSystemFont, Roboto, sans-serif;
        transition: all 0.18s ease;
        box-sizing: border-box;
      }

      .nlm-pill-btn:disabled {
        opacity: 0.55;
        cursor: wait;
      }

      #nlm-bulk-delete-btn {
        background: rgba(255, 59, 48, 0.14);
        color: #FF3B30;
        border: 1px solid rgba(255, 59, 48, 0.32);
      }

      #nlm-bulk-delete-btn:hover:not(:disabled) {
        background: rgba(255, 59, 48, 0.24);
        border-color: rgba(255, 59, 48, 0.5);
        transform: translateY(-1px);
      }

      #nlm-bulk-copy-btn {
        background: rgba(0, 122, 255, 0.14);
        color: #1a73e8;
        border: 1px solid rgba(26, 115, 232, 0.32);
      }

      #nlm-bulk-copy-btn:hover:not(:disabled) {
        background: rgba(0, 122, 255, 0.24);
        border-color: rgba(26, 115, 232, 0.55);
        transform: translateY(-1px);
      }

      #nlm-chat-toolbar {
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 8px 16px;
        flex-wrap: wrap;
        flex-shrink: 0;
        z-index: 2;
        border-bottom: 1px solid rgba(128, 128, 128, 0.16);
        font-family: 'Google Sans Text', -apple-system, BlinkMacSystemFont, Roboto, sans-serif;
      }

      .nlm-chat-btn {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        height: 28px;
        padding: 0 11px;
        border-radius: 999px;
        font-size: 12px;
        font-weight: 500;
        cursor: pointer;
        border: 1px solid rgba(128, 134, 139, 0.35);
        background: rgba(128, 134, 139, 0.1);
        color: inherit;
        transition: background 0.15s ease, border-color 0.15s ease;
        white-space: nowrap;
      }

      .nlm-chat-btn:hover:not(:disabled) {
        background: rgba(26, 115, 232, 0.16);
        border-color: rgba(26, 115, 232, 0.5);
      }

      .nlm-chat-btn:disabled {
        opacity: 0.55;
        cursor: wait;
      }

      .nlm-save-answer-action {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        height: 28px;
        padding: 0 10px;
        margin-left: 4px;
        border-radius: 999px;
        font-size: 12px;
        font-weight: 500;
        cursor: pointer;
        border: 1px solid rgba(128, 134, 139, 0.32);
        background: transparent;
        color: inherit;
        font-family: 'Google Sans Text', -apple-system, BlinkMacSystemFont, Roboto, sans-serif;
        transition: background 0.15s ease, border-color 0.15s ease;
        white-space: nowrap;
      }

      .nlm-save-answer-action:hover:not(:disabled) {
        background: rgba(26, 115, 232, 0.14);
        border-color: rgba(26, 115, 232, 0.45);
      }

      /* Inline modal overlay */
      .nlm-modal-backdrop {
        position: fixed;
        inset: 0;
        background: rgba(0, 0, 0, 0.55);
        backdrop-filter: blur(4px);
        display: flex;
        align-items: center;
        justify-content: center;
        z-index: 999990;
        padding: 16px;
        font-family: 'Google Sans Text', -apple-system, BlinkMacSystemFont, Roboto, sans-serif;
      }

      .nlm-modal-card {
        width: 420px;
        max-width: 100%;
        border-radius: 16px;
        padding: 20px;
        box-shadow: 0 16px 48px rgba(0, 0, 0, 0.35);
      }

      .nlm-modal-card.nlm-light {
        background: #ffffff;
        color: #1f1f1f;
        border: 1px solid #e0e3e7;
      }

      .nlm-modal-card.nlm-dark {
        background: #22262b;
        color: #e8eaed;
        border: 1px solid rgba(255, 255, 255, 0.14);
      }

      .nlm-modal-title {
        font-size: 16px;
        font-weight: 600;
        margin: 0 0 14px 0;
      }

      .nlm-modal-label {
        display: block;
        font-size: 12px;
        font-weight: 600;
        opacity: 0.78;
        margin: 10px 0 6px 0;
      }

      .nlm-modal-input {
        width: 100%;
        padding: 9px 12px;
        font-size: 13px;
        border-radius: 10px;
        border: 1px solid rgba(128, 134, 139, 0.4);
        background: transparent;
        color: inherit;
        box-sizing: border-box;
        outline: none;
      }

      .nlm-modal-input:focus {
        border-color: #1a73e8;
      }

      .nlm-modal-warning {
        margin: 10px 0;
        padding: 9px 12px;
        border-radius: 10px;
        font-size: 12px;
        line-height: 1.45;
        background: rgba(255, 149, 0, 0.14);
        border: 1px solid rgba(255, 149, 0, 0.4);
        color: inherit;
      }

      .nlm-nb-list {
        max-height: 220px;
        overflow-y: auto;
        margin-top: 8px;
        border: 1px solid rgba(128, 134, 139, 0.3);
        border-radius: 10px;
      }

      .nlm-nb-item {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 9px 12px;
        font-size: 13px;
        cursor: pointer;
        border-bottom: 1px solid rgba(128, 134, 139, 0.16);
      }

      .nlm-nb-item:last-child {
        border-bottom: none;
      }

      .nlm-nb-item:hover {
        background: rgba(26, 115, 232, 0.1);
      }

      .nlm-nb-item.selected {
        background: rgba(26, 115, 232, 0.2);
        font-weight: 600;
      }

      .nlm-nb-empty {
        padding: 16px;
        text-align: center;
        font-size: 13px;
        opacity: 0.7;
      }

      .nlm-modal-notice {
        margin: 10px 0;
        padding: 8px 12px;
        border-radius: 10px;
        font-size: 12px;
        line-height: 1.4;
        background: rgba(26, 115, 232, 0.1);
        border: 1px solid rgba(26, 115, 232, 0.28);
        color: inherit;
      }

      .nlm-modal-actions {
        display: flex;
        justify-content: flex-end;
        gap: 8px;
        margin-top: 16px;
      }

      .nlm-modal-btn {
        padding: 8px 16px;
        border-radius: 999px;
        font-size: 13px;
        font-weight: 600;
        cursor: pointer;
        border: 1px solid rgba(128, 134, 139, 0.35);
        background: transparent;
        color: inherit;
      }

      .nlm-modal-btn-primary {
        background: #1a73e8;
        border-color: #1a73e8;
        color: #fff;
      }

      .nlm-modal-btn-primary:disabled {
        opacity: 0.55;
        cursor: not-allowed;
      }
    `;
    document.head.appendChild(style);
  }

  // ============================================
  // Reusable Notebook Picker Modal (Copy & Save)
  // ============================================

  function openNotebookModal({
    modalTitle,
    actionLabel,
    actionBusyLabel,
    excludeCurrent = false,
    includeCurrentFirst = false,
    showTitleInput = false,
    defaultTitle = '',
    warningMessages = [],
    requireReady = false,
    checkingNotice = '',
    onConfirm
  }) {
    ensureStyles();

    if (typeof activeModalClose === 'function') {
      activeModalClose();
    }
    const existing = document.querySelector('.nlm-modal-backdrop');
    if (existing) existing.remove();

    const s = L();
    const dark = isDarkPage();
    const curId = getNotebookId();

    const backdrop = document.createElement('div');
    backdrop.className = 'nlm-modal-backdrop';

    const card = document.createElement('div');
    card.className = `nlm-modal-card ${dark ? 'nlm-dark' : 'nlm-light'}`;

    const titleEl = document.createElement('h3');
    titleEl.className = 'nlm-modal-title';
    titleEl.textContent = modalTitle;
    card.appendChild(titleEl);

    let titleInput = null;
    if (showTitleInput) {
      const lbl = document.createElement('label');
      lbl.className = 'nlm-modal-label';
      lbl.textContent = s.sourceTitleLabel;
      card.appendChild(lbl);

      titleInput = document.createElement('input');
      titleInput.type = 'text';
      titleInput.className = 'nlm-modal-input';
      titleInput.value = defaultTitle;
      titleInput.maxLength = 120;
      card.appendChild(titleInput);
    }

    const readyNoticeEl = document.createElement('div');
    readyNoticeEl.className = 'nlm-modal-notice';
    if (requireReady && checkingNotice) {
      readyNoticeEl.textContent = checkingNotice;
    } else {
      readyNoticeEl.style.display = 'none';
    }
    card.appendChild(readyNoticeEl);

    const warningContainer = document.createElement('div');
    card.appendChild(warningContainer);

    const renderWarnings = (msgs) => {
      warningContainer.textContent = '';
      for (const msg of msgs) {
        if (!msg) continue;
        const warn = document.createElement('div');
        warn.className = 'nlm-modal-warning';
        warn.textContent = `⚠️ ${msg}`;
        warningContainer.appendChild(warn);
      }
    };
    renderWarnings(warningMessages);

    const targetLabel = document.createElement('label');
    targetLabel.className = 'nlm-modal-label';
    targetLabel.textContent = s.targetNotebookLabel;
    card.appendChild(targetLabel);

    const searchInput = document.createElement('input');
    searchInput.type = 'text';
    searchInput.className = 'nlm-modal-input';
    searchInput.placeholder = s.searchNotebooks;
    card.appendChild(searchInput);

    const listEl = document.createElement('div');
    listEl.className = 'nlm-nb-list';
    const loadingDiv = document.createElement('div');
    loadingDiv.className = 'nlm-nb-empty';
    loadingDiv.textContent = s.loadingNotebooks;
    listEl.appendChild(loadingDiv);
    card.appendChild(listEl);

    let allNotebooks = [];
    let selectedNotebookId = includeCurrentFirst && curId ? curId : null;
    let isSubmitting = false;
    let isClosed = false;
    let isReady = !requireReady;

    const actions = document.createElement('div');
    actions.className = 'nlm-modal-actions';

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'nlm-modal-btn';
    cancelBtn.textContent = s.cancel;

    const confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = 'nlm-modal-btn nlm-modal-btn-primary';
    confirmBtn.textContent = actionLabel;
    confirmBtn.disabled = !isReady || !selectedNotebookId;

    actions.appendChild(cancelBtn);
    actions.appendChild(confirmBtn);
    card.appendChild(actions);

    backdrop.appendChild(card);
    document.body.appendChild(backdrop);

    const onKeyDown = (e) => {
      if (e.key === 'Escape' && !isSubmitting) {
        closeModal();
      }
    };

    const closeModal = () => {
      if (isClosed) return;
      isClosed = true;
      document.removeEventListener('keydown', onKeyDown);
      if (activeModalClose === closeModal) {
        activeModalClose = null;
      }
      backdrop.remove();
    };
    activeModalClose = closeModal;
    document.addEventListener('keydown', onKeyDown);

    const updateConfirmState = () => {
      confirmBtn.disabled = isSubmitting || !isReady || !selectedNotebookId;
    };

    const setReady = (ready, noticeText = null) => {
      if (isClosed) return;
      isReady = Boolean(ready);
      if (noticeText) {
        readyNoticeEl.textContent = noticeText;
        readyNoticeEl.style.display = 'block';
      } else {
        readyNoticeEl.textContent = '';
        readyNoticeEl.style.display = 'none';
      }
      updateConfirmState();
    };

    const renderList = () => {
      if (isClosed || isSubmitting) return;
      const filtered = filterNotebooksList(allNotebooks, searchInput.value);
      listEl.textContent = '';

      if (filtered.length === 0) {
        selectedNotebookId = null;
        const empty = document.createElement('div');
        empty.className = 'nlm-nb-empty';
        empty.textContent = s.noMatchingNotebooks;
        listEl.appendChild(empty);
        updateConfirmState();
        return;
      }

      if (!filtered.some(n => n.id === selectedNotebookId)) {
        selectedNotebookId = filtered[0].id;
      }

      for (const nb of filtered) {
        const item = document.createElement('div');
        item.className = `nlm-nb-item ${nb.id === selectedNotebookId ? 'selected' : ''}`;
        const emojiSpan = document.createElement('span');
        emojiSpan.textContent = nb.emoji || '📔';
        const nameSpan = document.createElement('span');
        nameSpan.textContent =
          nb.id === curId ? `${nb.name} ${s.currentNotebookSuffix}` : nb.name;
        item.appendChild(emojiSpan);
        item.appendChild(nameSpan);

        item.addEventListener('click', () => {
          if (isSubmitting) return;
          selectedNotebookId = nb.id;
          renderList();
          updateConfirmState();
        });
        listEl.appendChild(item);
      }

      updateConfirmState();
    };

    searchInput.addEventListener('input', renderList);

    cancelBtn.addEventListener('click', () => {
      if (!isSubmitting) closeModal();
    });
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop && !isSubmitting) closeModal();
    });

    confirmBtn.addEventListener('click', async () => {
      if (isSubmitting || !isReady || !selectedNotebookId) return;
      isSubmitting = true;
      confirmBtn.disabled = true;
      cancelBtn.disabled = true;
      searchInput.disabled = true;
      confirmBtn.textContent = actionBusyLabel;
      try {
        const targetId = selectedNotebookId;
        const customTitle = titleInput ? titleInput.value.trim() : undefined;
        await onConfirm({ targetNotebookId: targetId, title: customTitle });
        isSubmitting = false;
        closeModal();
      } catch (err) {
        isSubmitting = false;
        cancelBtn.disabled = false;
        searchInput.disabled = false;
        showToast(`Error: ${err.message}`, 'error');
        confirmBtn.textContent = actionLabel;
        updateConfirmState();
      }
    });

    // Load notebooks list asynchronously
    sendBgMessage({ cmd: 'list-notebooks' })
      .then(res => {
        if (isClosed || isSubmitting) return;
        let nbs = Array.isArray(res.notebooks) ? res.notebooks : [];
        if (excludeCurrent && curId) {
          nbs = nbs.filter(nb => nb.id !== curId);
        } else if (includeCurrentFirst && curId) {
          const curIdx = nbs.findIndex(nb => nb.id === curId);
          if (curIdx > 0) {
            const [cur] = nbs.splice(curIdx, 1);
            nbs.unshift(cur);
          } else if (curIdx === -1) {
            nbs.unshift({ id: curId, emoji: '📔', name: getCurrentNotebookTitle() });
          }
          selectedNotebookId = curId;
        }
        allNotebooks = nbs;
        if (!selectedNotebookId && allNotebooks.length > 0) {
          selectedNotebookId = allNotebooks[0].id;
        }
        renderList();
      })
      .catch(err => {
        if (isClosed || isSubmitting) return;
        listEl.textContent = '';
        const errDiv = document.createElement('div');
        errDiv.className = 'nlm-nb-empty';
        errDiv.textContent = err.message;
        listEl.appendChild(errDiv);
      });

    return { setWarnings: renderWarnings, setReady, close: closeModal };
  }

  // ============================================
  // Source Selection, Bulk Delete & Bulk Copy
  // ============================================

  // Get selected source IDs from the page (explicit source-ID attributes only, no outerHTML scan)
  function getSelectedSources() {
    const selected = [];
    const root =
      (observedSourcePanel && observedSourcePanel.isConnected)
        ? observedSourcePanel
        : (document.querySelector('.source-panel') || document);
    const containers = root.querySelectorAll('.single-source-container');
    const uuidExactRe = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

    containers.forEach(container => {
      const checkbox = container.querySelector('mat-checkbox');
      const isChecked =
        checkbox?.classList?.contains('mat-mdc-checkbox-checked') ||
        container.querySelector('input[type="checkbox"]:checked') !== null;

      if (!isChecked) return;

      let foundId = null;

      // 1. Primary: menu button ID attribute
      const menuButton = container.querySelector('[id^="source-item-more-button-"]');
      if (menuButton) {
        const buttonId = menuButton.getAttribute('id') || '';
        const sourceId = buttonId.slice('source-item-more-button-'.length);
        if (uuidExactRe.test(sourceId)) {
          foundId = sourceId;
        }
      }

      // 2. Explicit data-source-id attribute
      if (!foundId) {
        const dataHost = container.hasAttribute('data-source-id')
          ? container
          : container.querySelector('[data-source-id]');
        const attrVal = dataHost?.getAttribute('data-source-id')?.trim() || '';
        if (uuidExactRe.test(attrVal)) {
          foundId = attrVal;
        }
      }

      // 3. Explicit source element ID attribute ending in a single unambiguous UUID
      if (!foundId) {
        const idEls = container.querySelectorAll('[id*="source"]');
        const candidates = new Set();
        for (const el of idEls) {
          const elId = el.getAttribute('id') || '';
          const m = elId.match(/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/i);
          if (m && uuidExactRe.test(m[1])) {
            candidates.add(m[1]);
          }
        }
        if (candidates.size === 1) {
          foundId = Array.from(candidates)[0];
        }
      }

      if (foundId) {
        selected.push(foundId);
      }
    });

    return [...new Set(selected)];
  }

  // Get notebook ID from URL
  function getNotebookId() {
    const match = window.location.pathname.match(/\/notebook\/([a-f0-9-]+)/i);
    return match ? match[1] : null;
  }

  function createActionButtons() {
    if (actionCluster) return actionCluster;
    ensureStyles();

    actionCluster = document.createElement('div');
    actionCluster.id = 'nlm-action-cluster';

    deleteButton = document.createElement('button');
    deleteButton.id = 'nlm-bulk-delete-btn';
    deleteButton.className = 'nlm-pill-btn';
    deleteButton.textContent = '🗑️ Delete';
    deleteButton.addEventListener('click', handleDeleteClick);

    copyButton = document.createElement('button');
    copyButton.id = 'nlm-bulk-copy-btn';
    copyButton.className = 'nlm-pill-btn';
    copyButton.textContent = '📋 Copy';
    copyButton.addEventListener('click', handleCopyClick);

    actionCluster.appendChild(deleteButton);
    actionCluster.appendChild(copyButton);

    insertActionClusterIntoHeader();
    return actionCluster;
  }

  function insertActionClusterIntoHeader() {
    if (!actionCluster) return;

    const notebookTitle = document.querySelector('h1, [class*="title"]');
    let targetContainer = null;

    if (notebookTitle) {
      let parent = notebookTitle.parentElement;
      for (let i = 0; i < 5 && parent; i++) {
        if (
          parent.style.display === 'flex' ||
          getComputedStyle(parent).display === 'flex' ||
          parent.className?.includes('header') ||
          parent.className?.includes('toolbar')
        ) {
          targetContainer = parent;
          break;
        }
        parent = parent.parentElement;
      }
    }

    if (targetContainer && !targetContainer.contains(actionCluster)) {
      actionCluster.style.position = '';
      actionCluster.style.top = '';
      actionCluster.style.left = '';
      actionCluster.style.zIndex = '';
      // Walk up from notebookTitle to find a direct child of targetContainer so insertBefore never throws
      let directChild = notebookTitle;
      while (directChild && directChild.parentElement && directChild.parentElement !== targetContainer) {
        directChild = directChild.parentElement;
      }
      if (directChild && directChild.parentElement === targetContainer && directChild.nextSibling) {
        targetContainer.insertBefore(actionCluster, directChild.nextSibling);
      } else {
        targetContainer.appendChild(actionCluster);
      }
    } else if (!document.body.contains(actionCluster)) {
      actionCluster.style.position = 'fixed';
      actionCluster.style.top = '130px';
      actionCluster.style.left = '180px';
      actionCluster.style.zIndex = '10000';
      document.body.appendChild(actionCluster);
    }
  }

  async function handleDeleteClick() {
    const selectedSources = getSelectedSources();
    const notebookId = getNotebookId();
    if (selectedSources.length === 0 || !notebookId) return;

    const s = L();
    if (!confirm(s.confirmDelete(selectedSources.length))) return;

    deleteButton.disabled = true;
    deleteButton.textContent = `⏳ ${s.deleting}`;

    try {
      const response = await sendBgMessage({
        cmd: 'delete-sources',
        notebookId,
        sourceIds: selectedSources
      });

      const successCount = response.successCount ?? 0;
      const failCount = response.failCount || 0;
      deleteButton.textContent = s.deleted(successCount, failCount);
      setTimeout(() => window.location.reload(), 1000);
    } catch (error) {
      showToast(error.message, 'error');
      deleteButton.disabled = false;
      updateButtonVisibility();
    }
  }

  function handleCopyClick() {
    const selectedSources = getSelectedSources();
    const sourceNotebookId = getNotebookId();
    if (selectedSources.length === 0 || !sourceNotebookId) return;

    const s = L();
    const modal = openNotebookModal({
      modalTitle: s.copyModalTitle(selectedSources.length),
      actionLabel: s.copyAction,
      actionBusyLabel: s.copying,
      excludeCurrent: true,
      requireReady: true,
      checkingNotice: s.checkingSources,
      onConfirm: async ({ targetNotebookId }) => {
        const res = await sendBgMessage({
          cmd: 'copy-sources',
          sourceNotebookId,
          targetNotebookId,
          sourceIds: selectedSources
        });
        const errorCount = Array.isArray(res.errors) ? res.errors.length : 0;
        const toastType = errorCount > 0 ? ((res.copied || 0) > 0 ? 'info' : 'error') : 'success';
        showToast(
          s.copyDone(res.copied || 0, res.copiedAsText || 0, (res.skipped || []).length, errorCount),
          toastType
        );
      }
    });

    // Fetch copy plan preview before unlocking confirmation so warnings are always visible first
    sendBgMessage({
      cmd: 'get-copy-plan',
      sourceNotebookId,
      sourceIds: selectedSources
    })
      .then(plan => {
        const warnings = [];
        if (plan.textFallbackCount > 0) {
          warnings.push(s.pdfFallbackWarning(plan.textFallbackCount));
        }
        if (plan.unsupportedCount > 0) {
          warnings.push(s.unsupportedWarning(plan.unsupportedCount));
        }
        if (plan.missingCount > 0) {
          warnings.push(s.missingSourcesWarning(plan.missingCount));
        }
        modal.setWarnings(warnings);
        modal.setReady(true);
      })
      .catch(() => {
        modal.setWarnings([s.copyPlanFailedWarning]);
        modal.setReady(true);
      });
  }

  function updateButtonVisibility() {
    const notebookId = getNotebookId();
    if (!notebookId) {
      if (actionCluster && actionCluster.style.display !== 'none') {
        actionCluster.style.display = 'none';
      }
      return;
    }

    const selectedSources = getSelectedSources();
    if (!actionCluster) {
      createActionButtons();
    } else if (!document.body.contains(actionCluster)) {
      insertActionClusterIntoHeader();
    }

    const s = L();
    if (selectedSources.length > 0) {
      if (actionCluster.style.display !== 'flex') {
        actionCluster.style.display = 'flex';
      }
      if (deleteButton) {
        const targetDeleteDisplay = isBulkDeleteEnabled ? 'inline-flex' : 'none';
        if (deleteButton.style.display !== targetDeleteDisplay) {
          deleteButton.style.display = targetDeleteDisplay;
        }
        if (!deleteButton.disabled) {
          const targetDeleteText = `🗑️ ${s.deleteSelected(selectedSources.length)}`;
          if (deleteButton.textContent !== targetDeleteText) {
            deleteButton.textContent = targetDeleteText;
          }
        }
      }
      if (copyButton) {
        if (copyButton.style.display !== 'inline-flex') {
          copyButton.style.display = 'inline-flex';
        }
        const targetCopyText = `📋 ${s.copySelected(selectedSources.length)}`;
        if (copyButton.textContent !== targetCopyText) {
          copyButton.textContent = targetCopyText;
        }
      }
    } else {
      if (actionCluster.style.display !== 'none') {
        actionCluster.style.display = 'none';
      }
    }
  }

  // ============================================
  // Drive Sync Button
  // ============================================

  const SYNC_ICON_SVG = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21.5 2v6h-6"/><path d="M2.5 22v-6h6"/><path d="M2.5 11.5a10 10 0 0 1 18.4-4.3L21.5 8"/><path d="M21.5 12.5a10 10 0 0 1-18.4 4.3L2.5 16"/></svg>`;

  function createSyncButton() {
    if (syncButton) return syncButton;
    ensureStyles();

    syncButton = document.createElement('button');
    syncButton.id = 'nlm-sync-drive-btn';
    syncButton.innerHTML = SYNC_ICON_SVG;
    syncButton.title = L().syncTitle;
    syncButton.style.cssText = `
      display: flex;
      align-items: center;
      justify-content: center;
      width: 28px;
      height: 28px;
      background: transparent;
      color: #9aa0a6;
      border: none;
      border-radius: 50%;
      cursor: pointer;
      padding: 0;
      transition: all 0.2s ease;
      flex-shrink: 0;
      margin-left: auto;
    `;

    syncButton.addEventListener('mouseenter', () => {
      if (!isSyncing) {
        syncButton.style.background = 'rgba(138, 180, 248, 0.12)';
        syncButton.style.color = '#8ab4f8';
      }
    });

    syncButton.addEventListener('mouseleave', () => {
      if (!isSyncing) {
        syncButton.style.background = 'transparent';
        syncButton.style.color = '#9aa0a6';
      }
    });

    syncButton.addEventListener('click', handleSyncClick);
    return syncButton;
  }

  function insertSyncButton() {
    if (!syncButton) return;
    if (syncButton.parentElement && document.contains(syncButton)) return;

    const root =
      (observedSourcePanel && observedSourcePanel.isConnected)
        ? observedSourcePanel
        : (document.querySelector('.source-panel') || document);
    const headings = root.querySelectorAll('h2, h3, [class*="heading"], [class*="title"]');
    let sourcesHeading = null;
    for (const h of headings) {
      const text = (h.textContent || '').trim().toLowerCase();
      if (text === 'источники' || text === 'sources') {
        sourcesHeading = h;
        break;
      }
    }
    if (!sourcesHeading) return;

    let container = null;
    let node = sourcesHeading.parentElement;
    for (let i = 0; i < 5 && node; i++) {
      if (getComputedStyle(node).display === 'flex') {
        container = node;
        break;
      }
      node = node.parentElement;
    }

    if (container) {
      const lastChild = container.lastElementChild;
      if (lastChild && lastChild !== syncButton && !lastChild.contains(sourcesHeading)) {
        container.insertBefore(syncButton, lastChild);
      } else {
        container.appendChild(syncButton);
      }
      return;
    }

    sourcesHeading.appendChild(syncButton);
  }

  async function handleSyncClick() {
    if (isSyncing) return;
    const notebookId = getNotebookId();
    if (!notebookId) return;

    const s = L();
    isSyncing = true;
    syncButton.style.color = '#8ab4f8';
    syncButton.style.animation = 'nlm-spin 1s linear infinite';
    syncButton.disabled = true;
    syncButton.style.cursor = 'wait';
    syncButton.title = s.syncing;

    try {
      const response = await sendBgMessage({
        cmd: 'sync-drive-sources',
        notebookId
      });
      if (response.success && response.results) {
        const r = response.results;
        const driveTotal = r.synced + r.fresh + r.errors;
        if (driveTotal === 0) {
          showToast(s.noDriveSources, 'info');
        } else if (r.errors > 0) {
          showToast(s.syncPartialError(r.synced, r.fresh, r.errors), r.synced > 0 ? 'info' : 'error');
          if (r.synced > 0) {
            setTimeout(() => window.location.reload(), 1500);
          }
        } else if (r.synced > 0) {
          showToast(s.syncedResult(r.synced, r.fresh), 'success');
          setTimeout(() => window.location.reload(), 1500);
        } else {
          showToast(s.allDriveFresh(r.fresh), 'success');
        }
      }
    } catch (error) {
      showToast(error.message, 'error');
    } finally {
      isSyncing = false;
      if (syncButton) {
        syncButton.disabled = false;
        syncButton.style.cursor = 'pointer';
        syncButton.style.animation = 'none';
        syncButton.style.color = '#9aa0a6';
        syncButton.style.background = 'transparent';
        syncButton.title = L().syncTitle;
      }
    }
  }

  function setupSyncButton() {
    if (!isSyncEnabled) {
      if (syncButton && syncButton.style.display !== 'none') {
        syncButton.style.display = 'none';
      }
      return;
    }
    const notebookId = getNotebookId();
    if (!notebookId) {
      if (syncButton && syncButton.style.display !== 'none') {
        syncButton.style.display = 'none';
      }
      return;
    }
    if (!syncButton) createSyncButton();
    if (syncButton.style.display !== 'flex') {
      syncButton.style.display = 'flex';
    }
    insertSyncButton();
  }

  // ============================================
  // Chat Export & Save Toolbar + Per-Answer Save
  // ============================================

  function injectChatToolbar() {
    const notebookId = getNotebookId();
    if (!notebookId) return;
    ensureStyles();

    const chatPanel = document.querySelector('.chat-panel, chat-panel');
    if (!chatPanel) return;

    if (document.getElementById('nlm-chat-toolbar')) return;

    const s = L();
    const toolbar = document.createElement('div');
    toolbar.id = 'nlm-chat-toolbar';

    const mdBtn = document.createElement('button');
    mdBtn.type = 'button';
    mdBtn.className = 'nlm-chat-btn';
    mdBtn.dataset.role = 'export-md';
    mdBtn.textContent = `📝 ${s.exportMd}`;
    mdBtn.addEventListener('click', () => handleExportMd(mdBtn));

    const pdfBtn = document.createElement('button');
    pdfBtn.type = 'button';
    pdfBtn.className = 'nlm-chat-btn';
    pdfBtn.dataset.role = 'export-pdf';
    pdfBtn.textContent = `📄 ${s.exportPdf}`;
    pdfBtn.addEventListener('click', () => handleExportPdf(pdfBtn));

    const saveChatBtn = document.createElement('button');
    saveChatBtn.type = 'button';
    saveChatBtn.className = 'nlm-chat-btn';
    saveChatBtn.dataset.role = 'save-chat';
    saveChatBtn.textContent = `💾 ${s.saveChat}`;
    saveChatBtn.addEventListener('click', () => handleSaveChatAsSource(saveChatBtn));

    toolbar.appendChild(mdBtn);
    toolbar.appendChild(pdfBtn);
    toolbar.appendChild(saveChatBtn);

    const content = chatPanel.querySelector('.chat-panel-content');
    const header = chatPanel.querySelector('chat-panel-header, .chat-panel-header, .panel-header');
    if (content && content.parentElement) {
      content.parentElement.insertBefore(toolbar, content);
    } else if (header && header.parentElement) {
      header.insertAdjacentElement('afterend', toolbar);
    } else {
      chatPanel.insertBefore(toolbar, chatPanel.firstChild);
    }
  }

  function refreshToolbarLabels() {
    const toolbar = document.getElementById('nlm-chat-toolbar');
    if (!toolbar) return;
    const s = L();
    const mdBtn = toolbar.querySelector('[data-role="export-md"]');
    const pdfBtn = toolbar.querySelector('[data-role="export-pdf"]');
    const saveChatBtn = toolbar.querySelector('[data-role="save-chat"]');
    if (mdBtn) mdBtn.textContent = `📝 ${s.exportMd}`;
    if (pdfBtn) pdfBtn.textContent = `📄 ${s.exportPdf}`;
    if (saveChatBtn) saveChatBtn.textContent = `💾 ${s.saveChat}`;

    document.querySelectorAll('.nlm-save-answer-action').forEach(btn => {
      btn.textContent = `💾 ${s.saveAnswerBtn}`;
      btn.title = s.saveAnswerTitle;
    });
  }

  async function handleExportMd(btn) {
    const notebookId = getNotebookId();
    if (!notebookId) return;
    const s = L();
    btn.disabled = true;
    try {
      const data = await loadChatDataWithFallback(notebookId);
      if (!data.turns || data.turns.length === 0) {
        showToast(s.noChatMessages, 'info');
        return;
      }
      const md = NotebookLMExport.formatChatToMarkdown(data);
      const safeName = String(data.title || 'notebook-chat')
        .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
        .replace(/\s+/g, '_')
        .slice(0, 80) || 'notebook-chat';
      const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${safeName}.md`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast(data.partialNotice ? s.exportedMdPartial : s.exportedMd, data.partialNotice ? 'info' : 'success');
    } catch (err) {
      showToast(`Error: ${err.message}`, 'error');
    } finally {
      btn.disabled = false;
    }
  }

  async function handleExportPdf(btn) {
    const notebookId = getNotebookId();
    if (!notebookId) return;
    const s = L();
    btn.disabled = true;
    try {
      const data = await loadChatDataWithFallback(notebookId);
      if (!data.turns || data.turns.length === 0) {
        showToast(s.noChatMessages, 'info');
        return;
      }
      await sendBgMessage({
        cmd: 'open-export-preview',
        ...data,
        mode: 'pdf'
      });
      if (data.partialNotice) {
        showToast(s.partialExportNotice, 'info');
      }
    } catch (err) {
      showToast(`Error: ${err.message}`, 'error');
    } finally {
      btn.disabled = false;
    }
  }

  async function handleSaveChatAsSource(btn) {
    const notebookId = getNotebookId();
    if (!notebookId) return;
    const s = L();
    btn.disabled = true;
    try {
      const data = await loadChatDataWithFallback(notebookId);
      if (!data.turns || data.turns.length === 0) {
        showToast(s.noChatMessages, 'info');
        return;
      }
      const md = NotebookLMExport.formatChatToMarkdown(data);
      const defaultTitle = `${s.chatDefaultTitle}: ${data.title}`.slice(0, 100);

      openNotebookModal({
        modalTitle: s.saveChatModalTitle,
        actionLabel: s.saveAction,
        actionBusyLabel: s.saving,
        includeCurrentFirst: true,
        showTitleInput: true,
        defaultTitle,
        warningMessages: data.partialNotice ? [s.partialExportNotice] : [],
        onConfirm: async ({ targetNotebookId, title }) => {
          await sendBgMessage({
            cmd: 'save-chat-as-source',
            targetNotebookId,
            text: md,
            title: title || defaultTitle
          });
          showToast(s.savedAsSource, 'success');
        }
      });
    } catch (err) {
      showToast(`Error: ${err.message}`, 'error');
    } finally {
      btn.disabled = false;
    }
  }

  // Inject "Save to Source" button into every assistant message's <chat-actions>
  function injectAnswerSaveButtons() {
    if (!getNotebookId()) return;
    ensureStyles();

    const s = L();
    const root =
      (observedChatPanel && observedChatPanel.isConnected)
        ? observedChatPanel
        : (document.querySelector('.chat-panel, chat-panel') || document);
    const actionBars = root.querySelectorAll(
      'chat-actions.actions-container, chat-actions .actions-container, .to-user-container .actions-container'
    );

    actionBars.forEach(bar => {
      if (bar.querySelector('.nlm-save-answer-action')) return;
      // Avoid injecting twice if chat-actions itself matches both selectors
      if (bar.closest('.nlm-has-save-action')) return;

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'nlm-save-answer-action';
      btn.textContent = `💾 ${s.saveAnswerBtn}`;
      btn.title = s.saveAnswerTitle;
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        handleSaveAnswerClick(bar, btn);
      });

      bar.classList.add('nlm-has-save-action');
      bar.appendChild(btn);
    });
  }

  function normalizeMatchText(str) {
    return String(str || '')
      .replace(/\[\d+\]/g, '')
      .replace(/[\s#*`_~>\[\]()]+/g, '')
      .toLowerCase();
  }

  async function handleSaveAnswerClick(actionBar, btn) {
    const notebookId = getNotebookId();
    if (!notebookId) return;

    const s = L();
    btn.disabled = true;

    try {
      // Find the assistant message container and optional local DOM user question from the same pair
      const card =
        actionBar.closest('.to-user-container, chat-message, .chat-message-pair') ||
        actionBar.parentElement;

      const pairEl = actionBar.closest('.chat-message-pair');
      const localUserEl = pairEl?.querySelector('.from-user-container, .from-user-message-card-content');
      const localUserRoot =
        localUserEl?.querySelector('[data-testid="chat-message-text"], .message-text-content') ||
        localUserEl;
      const domQuestionText = localUserRoot
        ? NotebookLMExport.convertChatViewerNodeToMarkdown(localUserRoot)
        : '';

      // Extract clean DOM markdown (strips mat-icon lock)
      const domTextRoot =
        card?.querySelector('labs-tailwind-doc-viewer, [data-testid="chat-message-text"], .message-text-content, .model-response-text') ||
        card;
      const domMarkdown = NotebookLMExport.convertChatViewerNodeToMarkdown(domTextRoot);

      // Attempt to enrich with RPC citations & exact question ONLY when match is unambiguous
      let answerText = domMarkdown;
      let questionText = domQuestionText;
      let citations = [];
      let sources = [];

      try {
        const rpcData = await sendBgMessage({ cmd: 'get-chat-history', notebookId });
        sources = rpcData.sources || [];
        const turns = rpcData.turns || [];
        const assistantTurns = turns
          .map((t, idx) => ({ turn: t, idx }))
          .filter(x => x.turn.role === 'assistant');

        let matched = null;
        const normDom = normalizeMatchText(domMarkdown);
        if (normDom.length >= 10) {
          const exactMatches = assistantTurns.filter(
            x => normalizeMatchText(x.turn.text) === normDom
          );
          if (exactMatches.length === 1) {
            matched = exactMatches[0];
          } else if (exactMatches.length === 0) {
            const prefix = normDom.slice(0, 120);
            const suffix = normDom.length > 80 ? normDom.slice(-80) : normDom;
            const psMatches = assistantTurns.filter(x => {
              const normTurn = normalizeMatchText(x.turn.text);
              if (normTurn.length < normDom.length * 0.7 || normTurn.length > normDom.length * 1.4) {
                return false;
              }
              return normTurn.startsWith(prefix) && normTurn.endsWith(suffix);
            });
            if (psMatches.length === 1) {
              matched = psMatches[0];
            }
          }
        }

        if (matched) {
          answerText = matched.turn.text || domMarkdown;
          citations = matched.turn.citations || [];
          if (matched.idx > 0 && turns[matched.idx - 1]?.role === 'user') {
            questionText = turns[matched.idx - 1].text || domQuestionText;
          }
        }
      } catch (e) {
        // Fallback purely to DOM markdown
      }

      if (!answerText) {
        showToast(s.noChatMessages, 'info');
        return;
      }

      const exportedAt = new Date().toISOString();
      const lang = getLang();
      const formatted = NotebookLMExport.formatAnswerToMarkdown({
        question: questionText,
        answer: answerText,
        citations,
        sources,
        exportedAt,
        lang
      });

      openNotebookModal({
        modalTitle: s.saveAnswerModalTitle,
        actionLabel: s.saveAction,
        actionBusyLabel: s.saving,
        includeCurrentFirst: true,
        showTitleInput: true,
        defaultTitle: formatted.title,
        onConfirm: async ({ targetNotebookId, title }) => {
          const finalFormatted = NotebookLMExport.formatAnswerToMarkdown({
            title: title || formatted.title,
            question: questionText,
            answer: answerText,
            citations,
            sources,
            exportedAt,
            lang
          });
          await sendBgMessage({
            cmd: 'save-chat-as-source',
            targetNotebookId,
            text: finalFormatted.text,
            title: finalFormatted.title
          });
          showToast(s.savedAsSource, 'success');
        }
      });
    } catch (err) {
      showToast(`Error: ${err.message}`, 'error');
    } finally {
      btn.disabled = false;
    }
  }

  // ============================================
  // Observers & SPA Lifecycle
  // ============================================

  function stopBootstrapObserver() {
    if (bootstrapObserver) {
      clearTimeout(bootstrapObserver._timeout);
      bootstrapObserver.disconnect();
      bootstrapObserver = null;
    }
  }

  function stopPanelParentObservers() {
    for (const parentObs of panelParentObservers.values()) {
      clearTimeout(parentObs._timeout);
      parentObs.disconnect();
    }
    panelParentObservers.clear();
  }

  function syncPanelParentObservers() {
    const desiredParents = new Set();
    // Watch every ancestor below <body> so replacing any wrapper (e.g. .panel-container) is noticed
    for (const panel of [observedSourcePanel, observedChatPanel]) {
      let ancestor = panel?.parentElement;
      while (
        ancestor &&
        ancestor !== document.body &&
        ancestor !== document.documentElement
      ) {
        if (ancestor.isConnected) {
          desiredParents.add(ancestor);
        }
        ancestor = ancestor.parentElement;
      }
    }

    for (const [parent, parentObs] of Array.from(panelParentObservers.entries())) {
      if (!desiredParents.has(parent) || !parent.isConnected) {
        clearTimeout(parentObs._timeout);
        parentObs.disconnect();
        panelParentObservers.delete(parent);
      }
    }

    for (const parent of desiredParents) {
      if (panelParentObservers.has(parent)) continue;
      const parentObs = new MutationObserver(() => {
        clearTimeout(parentObs._timeout);
        parentObs._timeout = setTimeout(() => {
          const sourceDetached = observedSourcePanel && !observedSourcePanel.isConnected;
          const chatDetached = observedChatPanel && !observedChatPanel.isConnected;
          if (sourceDetached || chatDetached || !observedSourcePanel || !observedChatPanel) {
            ensurePanelObservers();
          }
        }, 150);
      });
      // Shallow childList only (no subtree) so streaming/clicks inside panels cause zero callbacks
      parentObs.observe(parent, { childList: true });
      panelParentObservers.set(parent, parentObs);
    }
  }

  function disconnectObservers() {
    if (observer) {
      clearTimeout(observer._timeout);
      observer.disconnect();
      observer = null;
    }
    observedSourcePanel = null;

    if (chatObserver) {
      clearTimeout(chatObserver._timeout);
      chatObserver.disconnect();
      chatObserver = null;
    }
    observedChatPanel = null;

    stopPanelParentObservers();
    stopBootstrapObserver();
  }

  function ensureSourcePanelObserver() {
    const currentPanel = document.querySelector('.source-panel');
    if (!currentPanel) {
      if (observer) {
        clearTimeout(observer._timeout);
        observer.disconnect();
        observer = null;
      }
      observedSourcePanel = null;
      return false;
    }
    if (
      observer &&
      observedSourcePanel &&
      observedSourcePanel.isConnected &&
      observedSourcePanel === currentPanel
    ) {
      return true;
    }
    if (observer) {
      clearTimeout(observer._timeout);
      observer.disconnect();
    }
    observer = new MutationObserver(() => {
      clearTimeout(observer._timeout);
      observer._timeout = setTimeout(() => {
        if (!observedSourcePanel || !observedSourcePanel.isConnected) {
          ensurePanelObservers();
          return;
        }
        updateButtonVisibility();
        setupSyncButton();
      }, 150);
    });
    observedSourcePanel = currentPanel;
    observer.observe(observedSourcePanel, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'aria-checked']
    });
    updateButtonVisibility();
    setupSyncButton();
    return true;
  }

  function ensureChatPanelObserver() {
    const currentPanel = document.querySelector('.chat-panel, chat-panel');
    if (!currentPanel) {
      if (chatObserver) {
        clearTimeout(chatObserver._timeout);
        chatObserver.disconnect();
        chatObserver = null;
      }
      observedChatPanel = null;
      return false;
    }
    if (
      chatObserver &&
      observedChatPanel &&
      observedChatPanel.isConnected &&
      observedChatPanel === currentPanel
    ) {
      return true;
    }
    if (chatObserver) {
      clearTimeout(chatObserver._timeout);
      chatObserver.disconnect();
    }
    chatObserver = new MutationObserver(() => {
      clearTimeout(chatObserver._timeout);
      chatObserver._timeout = setTimeout(() => {
        if (!observedChatPanel || !observedChatPanel.isConnected) {
          ensurePanelObservers();
          return;
        }
        injectChatToolbar();
        injectAnswerSaveButtons();
      }, 250);
    });
    observedChatPanel = currentPanel;
    chatObserver.observe(observedChatPanel, {
      childList: true,
      subtree: true
    });
    injectChatToolbar();
    injectAnswerSaveButtons();
    return true;
  }

  function ensurePanelObservers() {
    if (!getNotebookId()) {
      disconnectObservers();
      return;
    }
    const hasSourcePanel = ensureSourcePanelObserver();
    const hasChatPanel = ensureChatPanelObserver();
    syncPanelParentObservers();

    if (hasSourcePanel && hasChatPanel) {
      stopBootstrapObserver();
      return;
    }

    if (!bootstrapObserver && document.body) {
      bootstrapObserver = new MutationObserver(() => {
        clearTimeout(bootstrapObserver._timeout);
        bootstrapObserver._timeout = setTimeout(() => {
          ensurePanelObservers();
        }, 150);
      });
      bootstrapObserver.observe(document.body, {
        childList: true,
        subtree: true
      });
    }
  }

  function startObservers() {
    disconnectObservers();
    ensurePanelObservers();
  }

  function setup() {
    const notebookId = getNotebookId();

    if (!notebookId) {
      disconnectObservers();
      clearTimeout(clickUpdateTimer);
      clickUpdateTimer = null;
      clearTimeout(setupTimer500);
      setupTimer500 = null;
      clearTimeout(setupTimer800);
      setupTimer800 = null;
      if (actionCluster && actionCluster.style.display !== 'none') {
        actionCluster.style.display = 'none';
      }
      if (syncButton && syncButton.style.display !== 'none') {
        syncButton.style.display = 'none';
      }
      const toolbar = document.getElementById('nlm-chat-toolbar');
      if (toolbar) toolbar.remove();
      currentNotebookId = null;
      return;
    }

    if (notebookId === currentNotebookId && actionCluster) {
      if (!document.body.contains(actionCluster)) {
        insertActionClusterIntoHeader();
      }
      ensurePanelObservers();
      injectChatToolbar();
      injectAnswerSaveButtons();
      setupSyncButton();
      return;
    }

    currentNotebookId = notebookId;
    clearTimeout(setupTimer500);
    setupTimer500 = null;
    clearTimeout(setupTimer800);
    setupTimer800 = null;

    if (actionCluster) {
      actionCluster.remove();
      actionCluster = null;
      deleteButton = null;
      copyButton = null;
    }
    if (syncButton) {
      syncButton.remove();
      syncButton = null;
    }
    const oldToolbar = document.getElementById('nlm-chat-toolbar');
    if (oldToolbar) oldToolbar.remove();

    createActionButtons();
    startObservers();

    setupTimer500 = setTimeout(() => {
      setupTimer500 = null;
      updateButtonVisibility();
      injectChatToolbar();
      injectAnswerSaveButtons();
    }, 500);

    setupTimer800 = setTimeout(() => {
      setupTimer800 = null;
      document.documentElement.setAttribute('data-nlm-sync-setup', 'fired');
      setupSyncButton();
      document.documentElement.setAttribute(
        'data-nlm-sync-result',
        syncButton ? 'created-' + (syncButton.parentElement?.tagName || 'orphan') : 'null'
      );
    }, 800);
  }

  function isSourcePanelOrCheckboxTarget(target) {
    const el = target && typeof target.closest === 'function' ? target : target?.parentElement;
    if (!el || typeof el.closest !== 'function') return false;
    return Boolean(el.closest('.source-panel, .single-source-container, mat-checkbox, input[type="checkbox"]'));
  }

  async function init() {
    document.documentElement.setAttribute('data-nlm-ext', 'v1.4');

    try {
      const settings = await chrome.storage.sync.get(['enableBulkDelete', 'enableSyncDrive', 'language']);
      isBulkDeleteEnabled = settings.enableBulkDelete !== false;
      isSyncEnabled = settings.enableSyncDrive !== false;
      storedLanguage = settings.language || null;
    } catch (e) {
      // Keep defaults
    }

    document.documentElement.setAttribute('data-nlm-sync-enabled', String(isSyncEnabled));

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', setup);
    } else {
      setup();
    }

    // Watch for SPA navigation via History API & popstate (debounced)
    let lastUrl = location.href;
    let urlCheckTimer = null;
    function scheduleUrlCheck() {
      clearTimeout(urlCheckTimer);
      urlCheckTimer = setTimeout(() => {
        urlCheckTimer = null;
        if (location.href !== lastUrl) {
          lastUrl = location.href;
          setup();
        }
      }, 500);
    }

    const originalPushState = history.pushState;
    history.pushState = function() {
      const result = originalPushState.apply(this, arguments);
      scheduleUrlCheck();
      return result;
    };

    const originalReplaceState = history.replaceState;
    history.replaceState = function() {
      const result = originalReplaceState.apply(this, arguments);
      scheduleUrlCheck();
      return result;
    };

    window.addEventListener('popstate', scheduleUrlCheck);

    if (window.navigation && typeof window.navigation.addEventListener === 'function') {
      window.navigation.addEventListener('currententrychange', scheduleUrlCheck);
    }

    if (chrome?.runtime?.onMessage?.addListener) {
      chrome.runtime.onMessage.addListener((msg) => {
        if (msg && msg.cmd === 'nlm-url-changed') {
          scheduleUrlCheck();
        }
      });
    }

    chrome.storage.onChanged.addListener((changes, namespace) => {
      if (namespace !== 'sync') return;
      if (changes.enableBulkDelete) {
        isBulkDeleteEnabled = changes.enableBulkDelete.newValue !== false;
        updateButtonVisibility();
      }
      if (changes.enableSyncDrive) {
        isSyncEnabled = changes.enableSyncDrive.newValue !== false;
        setupSyncButton();
      }
      if (changes.language) {
        storedLanguage = changes.language.newValue || null;
        updateButtonVisibility();
        refreshToolbarLabels();
        if (syncButton) syncButton.title = L().syncTitle;
      }
    });

    document.addEventListener('click', (event) => {
      if (!getNotebookId()) return;
      if (!isSourcePanelOrCheckboxTarget(event.target)) return;
      clearTimeout(clickUpdateTimer);
      clickUpdateTimer = setTimeout(() => {
        clickUpdateTimer = null;
        const sourcePanel = document.querySelector('.source-panel');
        if (sourcePanel && observedSourcePanel !== sourcePanel) {
          ensurePanelObservers();
          return;
        }
        updateButtonVisibility();
      }, 100);
    });
  }

  init();
})();
