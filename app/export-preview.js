// Standalone Chat Export Preview & Print-to-PDF page

document.addEventListener('DOMContentLoaded', init);

let currentPayload = null;
let currentMarkdown = '';

async function init() {
  // Apply saved theme to toolbar
  try {
    const sync = await chrome.storage.sync.get(['theme']);
    if (sync.theme === 'dark') {
      document.documentElement.setAttribute('data-theme', 'dark');
    }
  } catch (e) {
    // default light
  }

  if (window.I18n) {
    await I18n.init();
  }

  const params = new URLSearchParams(window.location.search);
  const id = params.get('id');
  const mode = params.get('mode') || 'preview';

  const previewEl = document.getElementById('preview-content');
  const printBtn = document.getElementById('print-btn');
  const downloadMdBtn = document.getElementById('download-md-btn');
  const copyMdBtn = document.getElementById('copy-md-btn');

  if (!id) {
    renderEmpty(previewEl, t('export_notFound', 'Export session not found or expired.'));
    return;
  }

  try {
    const stored = await chrome.storage.session.get(id);
    currentPayload = stored?.[id] || null;
  } catch (e) {
    currentPayload = null;
  }

  const EXPORT_PREVIEW_TTL_MS = 15 * 60 * 1000;
  if (!currentPayload) {
    renderEmpty(previewEl, t('export_notFound', 'Export session not found or expired.'));
    return;
  }

  if (
    typeof currentPayload.createdAt === 'number' &&
    Date.now() - currentPayload.createdAt > EXPORT_PREVIEW_TTL_MS
  ) {
    await chrome.storage.session.remove(id).catch(() => {});
    currentPayload = null;
    renderEmpty(previewEl, t('export_notFound', 'Export session not found or expired.'));
    return;
  }

  if (!currentPayload.lang && window.I18n) {
    currentPayload.lang = I18n.getLanguage();
  }

  currentMarkdown = NotebookLMExport.formatChatToMarkdown(currentPayload);
  const printableHtml = NotebookLMExport.formatChatToPrintableHtml(currentPayload);

  // Parse the strictly escaped HTML document and safely mount its <main class="doc">
  const parser = new DOMParser();
  const parsedDoc = parser.parseFromString(printableHtml, 'text/html');
  const mainDoc = parsedDoc.querySelector('main.doc');

  previewEl.textContent = '';
  if (mainDoc) {
    // Defensive scrub: ensure no script/iframe/object elements exist
    mainDoc.querySelectorAll('script, iframe, object, embed').forEach(el => el.remove());
    previewEl.appendChild(document.importNode(mainDoc, true));
  } else {
    renderEmpty(previewEl, t('export_emptyChat', 'No chat messages to export.'));
    return;
  }

  if (currentPayload.title) {
    document.title = `${currentPayload.title} — Gemini Notebook (NotebookLM)`;
  }

  printBtn.disabled = false;
  downloadMdBtn.disabled = false;
  copyMdBtn.disabled = false;

  printBtn.addEventListener('click', () => {
    window.print();
  });

  downloadMdBtn.addEventListener('click', () => {
    const safeName = sanitizeFilename(currentPayload.title || 'notebook-chat');
    const blob = new Blob([currentMarkdown], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${safeName}.md`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  copyMdBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(currentMarkdown);
      const labelSpan = copyMdBtn.querySelector('[data-i18n]');
      const original = labelSpan ? labelSpan.textContent : copyMdBtn.textContent;
      if (labelSpan) {
        labelSpan.textContent = t('export_copied', 'Copied!');
      }
      setTimeout(() => {
        if (labelSpan) labelSpan.textContent = original;
      }, 2000);
    } catch (e) {
      console.error('Copy failed:', e);
    }
  });

  if (mode === 'pdf') {
    setTimeout(() => {
      window.print();
    }, 300);
  }
}

function renderEmpty(container, message) {
  container.textContent = '';
  const div = document.createElement('div');
  div.className = 'empty-state';
  div.textContent = message;
  container.appendChild(div);
}

function sanitizeFilename(name) {
  return String(name || 'notebook-chat')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
    .replace(/\s+/g, '_')
    .slice(0, 80) || 'notebook-chat';
}

function t(key, fallback) {
  if (window.I18n) {
    const val = I18n.get(key);
    if (val && val !== key) return val;
  }
  return fallback;
}
