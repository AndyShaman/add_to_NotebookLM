// Bulk Import App for Add to NotebookLM

document.addEventListener('DOMContentLoaded', init);

// DOM elements
let notebookSelect, notebookSearch, notebookSearchClear, notebookSearchCount, newNotebookBtn;
let pendingSnipeCard, pendingSnipeTitle, pendingSnipePreview, importSnipeBtn, dismissSnipeBtn;
let linksPanel, tabsPanel, settingsPanel, mcpPanel;
let mcpStatusBanner, mcpStatusLabel, mcpSessionsLabel, mcpReconnectBtn;
let mcpEnabledCheckbox, mcpAllowDeleteCheckbox, mcpAllowTabPdfCheckbox;
let mcpTokenInput, mcpToggleTokenBtn, mcpCopyTokenBtn, mcpRotateTokenBtn;
let mcpPortInput, mcpSavePortBtn;
let mcpCopyPromptBtn, mcpCopyPromptSafeBtn, mcpCopyConfigBtn;
let mcpDownloadMcpbLink, mcpCursorDeeplink, mcpVscodeDeeplink;
let mcpCliCommand, mcpCopyCliBtn, mcpConfigPreview;
let linksInput, linkCount, importLinksBtn;
let rssUrlInput, rssFetchBtn;
let tabsContainer, tabsCount, importTabsBtn, selectAllTabs;
let progressContainer, progressFill, progressText;
let statusDiv;
let settingsAccountSelect, settingsLanguageSelect, autoOpenNotebook, enableBulkDelete, enableSyncDrive;
let commentsModeSelect, commentsLimitSelect, commentsLimitGroup, commentsIncludeReplies;
let themeToggle;

// State
let notebooks = [];
let accounts = [];
let selectedAccountIndex = 0;
let allTabs = [];
let selectedTabs = new Set();
let currentTab = 'links';
let notebookPicker = null;
let pendingSnipe = null;
let pendingSnipeStorageKey = null;
let isOperationBusy = false;
let isReviewPromptInFlight = false;
let mcpState = null;
let mcpPlatformOs = 'mac';
let mcpTokenVisible = false;
let mcpPollTimer = null;

async function init() {
  // Initialize theme first (before any rendering)
  await initTheme();

  // Initialize localization first
  if (window.I18n) {
    await I18n.init();
  }

  // Get DOM elements
  notebookSelect = document.getElementById('notebook-select');
  notebookSearch = document.getElementById('notebook-search');
  notebookSearchClear = document.getElementById('notebook-search-clear');
  notebookSearchCount = document.getElementById('notebook-search-count');
  newNotebookBtn = document.getElementById('new-notebook-btn');
  pendingSnipeCard = document.getElementById('pending-snipe-card');
  pendingSnipeTitle = document.getElementById('pending-snipe-title');
  pendingSnipePreview = document.getElementById('pending-snipe-preview');
  importSnipeBtn = document.getElementById('import-snipe-btn');
  dismissSnipeBtn = document.getElementById('dismiss-snipe-btn');
  linksPanel = document.getElementById('links-panel');
  tabsPanel = document.getElementById('tabs-panel');
  settingsPanel = document.getElementById('settings-panel');
  mcpPanel = document.getElementById('mcp-panel');
  mcpStatusBanner = document.getElementById('mcp-status');
  mcpStatusLabel = document.getElementById('mcp-status-label');
  mcpSessionsLabel = document.getElementById('mcp-sessions-label');
  mcpReconnectBtn = document.getElementById('mcp-reconnect-btn');
  mcpEnabledCheckbox = document.getElementById('mcp-enabled');
  mcpAllowDeleteCheckbox = document.getElementById('mcp-allow-delete');
  mcpAllowTabPdfCheckbox = document.getElementById('mcp-allow-tab-pdf');
  mcpTokenInput = document.getElementById('mcp-token-input');
  mcpToggleTokenBtn = document.getElementById('mcp-toggle-token-btn');
  mcpCopyTokenBtn = document.getElementById('mcp-copy-token-btn');
  mcpRotateTokenBtn = document.getElementById('mcp-rotate-token-btn');
  mcpPortInput = document.getElementById('mcp-port-input');
  mcpSavePortBtn = document.getElementById('mcp-save-port-btn');
  mcpCopyPromptBtn = document.getElementById('mcp-copy-prompt-btn');
  mcpCopyPromptSafeBtn = document.getElementById('mcp-copy-prompt-safe-btn');
  mcpCopyConfigBtn = document.getElementById('mcp-copy-config-btn');
  mcpDownloadMcpbLink = document.getElementById('mcp-download-mcpb');
  mcpCursorDeeplink = document.getElementById('mcp-cursor-deeplink');
  mcpVscodeDeeplink = document.getElementById('mcp-vscode-deeplink');
  mcpCliCommand = document.getElementById('mcp-cli-command');
  mcpCopyCliBtn = document.getElementById('mcp-copy-cli-btn');
  mcpConfigPreview = document.getElementById('mcp-config-preview');
  linksInput = document.getElementById('links-input');
  linkCount = document.getElementById('link-count');
  importLinksBtn = document.getElementById('import-links-btn');
  rssUrlInput = document.getElementById('rss-url-input');
  rssFetchBtn = document.getElementById('rss-fetch-btn');
  tabsContainer = document.getElementById('tabs-container');
  tabsCount = document.getElementById('tabs-count');
  importTabsBtn = document.getElementById('import-tabs-btn');
  selectAllTabs = document.getElementById('select-all-tabs');
  progressContainer = document.getElementById('progress-container');
  progressFill = document.getElementById('progress-fill');
  progressText = document.getElementById('progress-text');
  statusDiv = document.getElementById('status');
  settingsAccountSelect = document.getElementById('settings-account-select');
  settingsLanguageSelect = document.getElementById('settings-language-select');
  autoOpenNotebook = document.getElementById('auto-open-notebook');
  enableBulkDelete = document.getElementById('enable-bulk-delete');
  enableSyncDrive = document.getElementById('enable-sync-drive');
  commentsModeSelect = document.getElementById('comments-mode');
  commentsLimitSelect = document.getElementById('comments-limit');
  commentsLimitGroup = document.getElementById('comments-limit-group');
  commentsIncludeReplies = document.getElementById('comments-include-replies');
  themeToggle = document.getElementById('theme-toggle');

  // Set up event listeners
  document.querySelectorAll('.tab').forEach(tab => {
    tab.addEventListener('click', () => switchTab(tab.dataset.tab));
  });

  newNotebookBtn.addEventListener('click', handleNewNotebook);
  linksInput.addEventListener('input', updateLinkCount);
  importLinksBtn.addEventListener('click', handleImportLinks);
  rssFetchBtn.addEventListener('click', handleRssFetch);
  importTabsBtn.addEventListener('click', handleImportTabs);
  selectAllTabs.addEventListener('change', handleSelectAllTabs);
  notebookSelect.addEventListener('change', updateImportButtons);

  // Settings event listeners
  if (settingsAccountSelect) {
    settingsAccountSelect.addEventListener('change', handleSettingsAccountChange);
  }
  if (settingsLanguageSelect) {
    settingsLanguageSelect.addEventListener('change', handleLanguageChange);
  }
  if (autoOpenNotebook) {
    autoOpenNotebook.addEventListener('change', handleAutoOpenChange);
  }
  if (enableBulkDelete) {
    enableBulkDelete.addEventListener('change', handleBulkDeleteChange);
  }
  if (enableSyncDrive) {
    enableSyncDrive.addEventListener('change', handleSyncDriveChange);
  }
  if (importSnipeBtn) {
    importSnipeBtn.addEventListener('click', handleImportPendingSnipe);
  }
  if (dismissSnipeBtn) {
    dismissSnipeBtn.addEventListener('click', handleDismissPendingSnipe);
  }
  const openBtn = document.getElementById('open-notebooklm-btn');
  if (openBtn) {
    openBtn.addEventListener('click', () => {
      chrome.tabs.create({ url: 'https://notebook.google.com' });
    });
  }

  // Attach searchable notebook picker
  if (window.NotebookPicker && notebookSearch) {
    notebookPicker = NotebookPicker.attachSearchablePicker({
      searchInput: notebookSearch,
      clearBtn: notebookSearchClear,
      selectEl: notebookSelect,
      countHintEl: notebookSearchCount,
      getNotebooks: () => notebooks,
      formatOption: (nb) => {
        const sourcesText = I18n ? I18n.get('common_sources') : 'sources';
        return `${nb.emoji} ${nb.name} (${nb.sources} ${sourcesText})`;
      },
      emptyText: () => (I18n ? I18n.get('popup_noMatchingNotebooks') : 'No matching notebooks'),
      onSelect: () => {
        updateImportButtons();
      }
    });
  }
  if (commentsModeSelect) {
    commentsModeSelect.addEventListener('change', handleCommentsModeChange);
  }
  if (commentsLimitSelect) {
    commentsLimitSelect.addEventListener('change', handleCommentsLimitChange);
  }
  if (commentsIncludeReplies) {
    commentsIncludeReplies.addEventListener('change', handleCommentsRepliesChange);
  }
  if (themeToggle) {
    themeToggle.addEventListener('click', handleThemeToggle);
    themeToggle.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        handleThemeToggle();
      }
    });
  }

  // MCP panel event listeners
  initMcpListeners();

  // Check URL hash for initial tab and keep synced on hashchange
  const applyHashTab = () => {
    if (location.hash === '#tabs') {
      switchTab('tabs');
    } else if (location.hash === '#settings') {
      switchTab('settings');
    } else if (location.hash === '#mcp') {
      switchTab('mcp');
    } else if (location.hash === '#' || location.hash === '') {
      switchTab('links');
    }
  };
  applyHashTab();
  window.addEventListener('hashchange', applyHashTab);

  // Resolve per-snipe storage key from ?snipeId=
  let snipeId = null;
  if (typeof location !== 'undefined' && location.search) {
    try {
      snipeId = new URL(location.search, 'https://localhost').searchParams.get('snipeId');
    } catch (e) {
      snipeId = null;
    }
  }
  const snipeKey = snipeId ? `pendingSnipe_${snipeId}` : 'pendingSnipe';

  // Check for pending URL / links from context menu or popup
  const localKeys = ['pendingUrl', 'pendingTitle', 'pendingLinks'];
  const storage = await chrome.storage.local.get(localKeys);
  if (storage.pendingUrl) {
    linksInput.value = storage.pendingUrl;
    updateLinkCount();
    chrome.storage.local.remove(['pendingUrl', 'pendingTitle']);
  }

  // Check for links grabbed from a page via the popup
  if (storage.pendingLinks && storage.pendingLinks.length > 0) {
    const grabbed = storage.pendingLinks.join('\n');
    linksInput.value = linksInput.value ? `${linksInput.value}\n${grabbed}` : grabbed;
    updateLinkCount();
    chrome.storage.local.remove(['pendingLinks']);
  }

  // Check for pending Highlight & Snipe text snippet (stored ephemerally in chrome.storage.session)
  let loadedSnipe = null;
  if (chrome.storage.session && typeof chrome.storage.session.get === 'function') {
    try {
      const sessionStorage = await chrome.storage.session.get([snipeKey]);
      loadedSnipe = sessionStorage?.[snipeKey] || null;
    } catch (e) {
      loadedSnipe = null;
    }
  }
  if (loadedSnipe && loadedSnipe.text) {
    pendingSnipe = loadedSnipe;
    pendingSnipeStorageKey = snipeKey;
    if (pendingSnipeCard) {
      pendingSnipeTitle.textContent = pendingSnipe.title || '';
      pendingSnipePreview.textContent = pendingSnipe.text;
      pendingSnipeCard.classList.remove('hidden');
    }
  }

  // Load saved account index for fallback notebook URLs
  try {
    const acctSync = await chrome.storage.sync.get(['selectedAccount', 'selected_account']);
    selectedAccountIndex = acctSync.selectedAccount ?? acctSync.selected_account ?? 0;
  } catch (e) {
    selectedAccountIndex = 0;
  }

  // Load data
  await loadNotebooks();
  await loadTabs();
}

// Switch between tabs
function switchTab(tabName) {
  currentTab = tabName;

  // Update tab buttons
  document.querySelectorAll('.tab').forEach(tab => {
    tab.classList.toggle('active', tab.dataset.tab === tabName);
  });

  // Update panels
  linksPanel.classList.toggle('hidden', tabName !== 'links');
  tabsPanel.classList.toggle('hidden', tabName !== 'tabs');
  if (settingsPanel) {
    settingsPanel.classList.toggle('hidden', tabName !== 'settings');
  }
  if (mcpPanel) {
    mcpPanel.classList.toggle('hidden', tabName !== 'mcp');
  }

  // Update URL hash
  if (tabName === 'tabs') {
    history.replaceState(null, '', '#tabs');
  } else if (tabName === 'settings') {
    history.replaceState(null, '', '#settings');
  } else if (tabName === 'mcp') {
    history.replaceState(null, '', '#mcp');
  } else {
    history.replaceState(null, '', '#');
  }

  // Load settings data when switching to settings tab
  if (tabName === 'settings') {
    loadSettings();
  }

  // Load & poll MCP bridge status while viewing MCP tab
  if (tabName === 'mcp') {
    loadMcpSettings();
    startMcpStatusPolling();
  } else {
    stopMcpStatusPolling();
  }
}

function resetNotebookSearch(disabled) {
  if (notebookSearch) {
    notebookSearch.value = '';
    notebookSearch.disabled = Boolean(disabled);
  }
  if (notebookSearchClear) {
    notebookSearchClear.classList.add('hidden');
  }
  if (notebookSearchCount) {
    notebookSearchCount.textContent = '';
    notebookSearchCount.classList.add('hidden');
  }
}

function buildAppNotebookUrl(notebookId) {
  const base = `https://notebook.google.com/notebook/${notebookId}`;
  return selectedAccountIndex > 0 ? `${base}?authuser=${selectedAccountIndex}` : base;
}

// Load notebooks
async function loadNotebooks() {
  try {
    const response = await sendMessage({ cmd: 'list-notebooks' });

    if (response.error) {
      notebooks = [];
      resetNotebookSearch(true);
      const loginText = I18n ? I18n.get('popup_loginRequired') : 'Login to NotebookLM first';
      notebookSelect.textContent = '';
      const loginOption = document.createElement('option');
      loginOption.value = '';
      loginOption.textContent = loginText;
      notebookSelect.appendChild(loginOption);
      updateImportButtons();
      showStatus('error', response.error);
      return;
    }

    notebooks = response.notebooks || [];

    // Get last used notebook
    const storage = await chrome.storage.sync.get(['lastNotebook']);
    const lastNotebook = storage.lastNotebook;

    // Populate select
    notebookSelect.textContent = '';
    if (notebooks.length === 0) {
      resetNotebookSearch(true);
      const noNotebooksText = I18n ? I18n.get('popup_noNotebooks') : 'No notebooks found';
      const emptyOption = document.createElement('option');
      emptyOption.value = '';
      emptyOption.textContent = noNotebooksText;
      notebookSelect.appendChild(emptyOption);
    } else if (notebookPicker) {
      if (notebookSearch) notebookSearch.disabled = false;
      notebookPicker.refresh(lastNotebook);
    } else {
      if (notebookSearch) notebookSearch.disabled = false;
      const sourcesText = I18n ? I18n.get('common_sources') : 'sources';
      notebooks.forEach(nb => {
        const option = document.createElement('option');
        option.value = nb.id;
        option.textContent = `${nb.emoji} ${nb.name} (${nb.sources} ${sourcesText})`;
        if (nb.id === lastNotebook) option.selected = true;
        notebookSelect.appendChild(option);
      });
    }

    updateImportButtons();

  } catch (error) {
    notebooks = [];
    resetNotebookSearch(true);
    const errorText = I18n ? I18n.get('popup_error') : 'Failed to load notebooks';
    notebookSelect.textContent = '';
    const errOption = document.createElement('option');
    errOption.value = '';
    errOption.disabled = true;
    errOption.textContent = errorText;
    notebookSelect.appendChild(errOption);
    notebookSelect.value = '';
    updateImportButtons();
    showStatus('error', errorText);
  }
}

// Load browser tabs
async function loadTabs() {
  try {
    const response = await sendMessage({ cmd: 'get-all-tabs' });
    allTabs = response.tabs || [];

    renderTabs();

  } catch (error) {
    const failedText = I18n ? I18n.get('bulk_failedToLoad') : 'Failed to load tabs';
    tabsContainer.textContent = '';
    const failedDiv = document.createElement('div');
    failedDiv.style.cssText = 'padding: 24px; text-align: center; color: #5f6368;';
    failedDiv.textContent = failedText;
    tabsContainer.appendChild(failedDiv);
  }
}

// Render tabs list
function renderTabs() {
  tabsContainer.textContent = '';

  if (allTabs.length === 0) {
    const noTabsText = I18n ? I18n.get('bulk_noTabs') : 'No tabs found';
    const emptyDiv = document.createElement('div');
    emptyDiv.style.cssText = 'padding: 24px; text-align: center; color: #5f6368;';
    emptyDiv.textContent = noTabsText;
    tabsContainer.appendChild(emptyDiv);
    return;
  }

  allTabs.forEach(tab => {
    const item = document.createElement('div');
    item.className = `tab-item ${selectedTabs.has(tab.id) ? 'selected' : ''}`;
    item.dataset.id = tab.id;

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = selectedTabs.has(tab.id);

    const favicon = document.createElement('img');
    favicon.className = 'tab-item-favicon';
    favicon.src = tab.favIconUrl || 'data:image/svg+xml,<svg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 100 100%22><text y=%22.9em%22 font-size=%2290%22>🌐</text></svg>';
    favicon.alt = '';

    const info = document.createElement('div');
    info.className = 'tab-item-info';

    const title = document.createElement('div');
    title.className = 'tab-item-title';
    title.textContent = tab.title || 'Untitled';

    const url = document.createElement('div');
    url.className = 'tab-item-url';
    url.textContent = tab.url;

    info.appendChild(title);
    info.appendChild(url);
    item.appendChild(checkbox);
    item.appendChild(favicon);
    item.appendChild(info);
    tabsContainer.appendChild(item);
  });

  // Add click listeners
  tabsContainer.querySelectorAll('.tab-item').forEach(item => {
    item.addEventListener('click', (e) => {
      if (e.target.type !== 'checkbox') {
        const checkbox = item.querySelector('input[type="checkbox"]');
        checkbox.checked = !checkbox.checked;
      }
      toggleTab(parseInt(item.dataset.id));
    });
  });

  updateTabsCount();
}

// Toggle tab selection
function toggleTab(tabId) {
  if (selectedTabs.has(tabId)) {
    selectedTabs.delete(tabId);
  } else {
    selectedTabs.add(tabId);
  }

  const item = tabsContainer.querySelector(`[data-id="${tabId}"]`);
  if (item) {
    item.classList.toggle('selected', selectedTabs.has(tabId));
  }

  updateTabsCount();
  updateSelectAllState();
}

// Handle select all tabs
function handleSelectAllTabs() {
  if (selectAllTabs.checked) {
    allTabs.forEach(tab => selectedTabs.add(tab.id));
  } else {
    selectedTabs.clear();
  }
  renderTabs();
}

// Update select all checkbox state
function updateSelectAllState() {
  selectAllTabs.checked = selectedTabs.size === allTabs.length && allTabs.length > 0;
  selectAllTabs.indeterminate = selectedTabs.size > 0 && selectedTabs.size < allTabs.length;
}

// Update tabs count
function updateTabsCount() {
  const tabsText = I18n ? I18n.get('common_tabs') : 'tabs';
  tabsCount.textContent = `${selectedTabs.size} ${tabsText}`;
  updateImportButtons();
}

// Update link count
function updateLinkCount() {
  const links = parseLinks(linksInput.value);
  const linksText = I18n ? I18n.get('common_links') : 'links';
  linkCount.textContent = `${links.length} ${linksText}`;
  updateImportButtons();
}

// Parse links from text
function parseLinks(text) {
  const lines = text.split('\n');
  const links = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed && (trimmed.startsWith('http://') || trimmed.startsWith('https://'))) {
      try {
        new URL(trimmed); // Validate URL
        links.push(trimmed);
      } catch (e) {
        // Invalid URL, skip
      }
    }
  }

  return [...new Set(links)]; // Remove duplicates
}

// Load links from an RSS/Atom feed into the links textarea
async function handleRssFetch() {
  const feedUrl = rssUrlInput.value.trim();
  const invalidUrlText = I18n ? I18n.get('bulk_rssInvalidUrl') : 'Enter a URL starting with http:// or https://';

  if (!feedUrl.startsWith('http://') && !feedUrl.startsWith('https://')) {
    showStatus('error', invalidUrlText);
    return;
  }

  let host;
  try {
    host = new URL(feedUrl).hostname;
  } catch (e) {
    showStatus('error', invalidUrlText);
    return;
  }

  // Ask only for the feed's own host, but for both schemes — feeds routinely
  // redirect http -> https, and the redirect needs its own permission
  let granted;
  try {
    granted = await chrome.permissions.request({ origins: [`http://${host}/*`, `https://${host}/*`] });
  } catch (e) {
    showStatus('error', I18n ? I18n.get('bulk_rssLoadError') : 'Could not load the feed');
    return;
  }
  if (!granted) return;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15000);

  try {
    rssFetchBtn.disabled = true;

    const response = await fetch(feedUrl, { signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);

    const links = parseFeedLinks(await response.text(), feedUrl);

    if (links.length === 0) {
      const noLinksText = I18n ? I18n.get('bulk_rssNoLinks') : 'No links found in the feed';
      showStatus('error', noLinksText);
      return;
    }

    const feedLinks = links.join('\n');
    linksInput.value = linksInput.value ? `${linksInput.value}\n${feedLinks}` : feedLinks;
    updateLinkCount();
    rssUrlInput.value = '';

    const addedText = I18n ? I18n.get('bulk_rssLinksAdded', { count: links.length }) : `Links added: ${links.length}`;
    showStatus('success', `✓ ${addedText}`);

  } catch (error) {
    const errorText = I18n ? I18n.get('bulk_rssLoadError') : 'Could not load the feed';
    showStatus('error', errorText);
  } finally {
    clearTimeout(timeoutId);
    rssFetchBtn.disabled = false;
  }
}

// Extract entry links from an RSS 2.0 or Atom feed
function parseFeedLinks(xmlText, feedUrl) {
  const doc = new DOMParser().parseFromString(xmlText, 'text/xml');
  if (doc.documentElement.nodeName === 'parsererror') return [];

  const found = [];

  // RSS 2.0: <item><link>https://...</link></item>
  doc.querySelectorAll('item > link').forEach(link => found.push(link.textContent));

  // Atom: <entry><link href="https://..."/></entry>, several links per entry are possible
  doc.querySelectorAll('entry').forEach(entry => {
    const candidates = [...entry.querySelectorAll('link[href]')];
    const chosen = candidates.find(link => {
      const rel = link.getAttribute('rel');
      return !rel || rel === 'alternate';
    }) || candidates[0];
    if (chosen) found.push(chosen.getAttribute('href'));
  });

  // Feeds may use relative hrefs, so resolve everything against the feed URL first
  const links = [];
  for (const href of found) {
    const trimmed = (href || '').trim();
    if (!trimmed) continue;

    let resolved;
    try {
      resolved = new URL(trimmed, feedUrl).href;
    } catch (e) {
      continue;
    }

    if (resolved.startsWith('http://') || resolved.startsWith('https://')) {
      links.push(resolved);
    }
  }

  return [...new Set(links)];
}

// Update import buttons state
function updateImportButtons() {
  const hasNotebook = notebookSelect.value !== '';
  const links = parseLinks(linksInput.value);

  const importLinksText = I18n ? I18n.get('bulk_importLinks') : 'Import Links';
  const importTabsText = I18n ? I18n.get('bulk_importTabs') : 'Import Selected Tabs';

  importLinksBtn.disabled = isOperationBusy || !hasNotebook || links.length === 0;
  importLinksBtn.textContent = `📦 ${importLinksText} (${links.length})`;

  importTabsBtn.disabled = isOperationBusy || !hasNotebook || selectedTabs.size === 0;
  importTabsBtn.textContent = `📦 ${importTabsText} (${selectedTabs.size})`;

  if (importSnipeBtn) {
    importSnipeBtn.disabled = isOperationBusy || !hasNotebook || !pendingSnipe;
  }
}

// Import pending Highlight & Snipe snippet into selected notebook (atomic claim via background)
async function handleImportPendingSnipe() {
  const notebookId = notebookSelect.value;
  if (!notebookId || !pendingSnipe || isOperationBusy) return;

  const keyToImport = pendingSnipeStorageKey || 'pendingSnipe';
  try {
    isOperationBusy = true;
    updateImportButtons();
    const response = await sendMessage({
      cmd: 'import-pending-snipe',
      snipeKey: keyToImport,
      notebookId
    });

    if (response.error) {
      if (response.alreadyImported) {
        pendingSnipe = null;
        pendingSnipeStorageKey = null;
        if (pendingSnipeCard) pendingSnipeCard.classList.add('hidden');
      }
      showStatus('error', response.error);
      return;
    }

    await chrome.storage.sync.set({ lastNotebook: notebookId });
    pendingSnipe = null;
    pendingSnipeStorageKey = null;
    if (pendingSnipeCard) pendingSnipeCard.classList.add('hidden');

    const notebookUrl = response.notebookUrl || buildAppNotebookUrl(notebookId);
    const successText = I18n ? I18n.get('popup_success') : 'Added successfully!';
    const openText = I18n ? I18n.get('bulk_openNotebook') : 'Open notebook';
    showStatus('success', `✓ ${successText}`, { url: notebookUrl, text: `${openText} →` });
    await recordImportSuccess();
    await maybeShowReviewPrompt();
    await loadNotebooks();
  } catch (error) {
    showStatus('error', error.message);
  } finally {
    isOperationBusy = false;
    updateImportButtons();
  }
}

// Dismiss pending Highlight & Snipe snippet
async function handleDismissPendingSnipe() {
  const keyToRemove = pendingSnipeStorageKey || 'pendingSnipe';
  pendingSnipe = null;
  pendingSnipeStorageKey = null;
  if (chrome.storage.session && typeof chrome.storage.session.remove === 'function') {
    await chrome.storage.session.remove(keyToRemove).catch(() => {});
  }
  if (pendingSnipeCard) pendingSnipeCard.classList.add('hidden');
  updateImportButtons();
}

// Handle new notebook creation
async function handleNewNotebook() {
  const promptText = I18n ? I18n.get('popup_notebookName') : 'Notebook name';
  const name = prompt(promptText + ':');
  if (!name) return;

  try {
    newNotebookBtn.disabled = true;
    const creatingText = I18n ? I18n.get('popup_loading') : 'Creating...';
    newNotebookBtn.textContent = `⏳ ${creatingText}`;

    const response = await sendMessage({
      cmd: 'create-notebook',
      title: name,
      emoji: '📔'
    });

    if (response.error) {
      showStatus('error', response.error);
    } else {
      showStatus('success', `✓ ${name}`);
      if (notebookPicker) notebookPicker.clear();
      await loadNotebooks();
      notebookSelect.value = response.notebook.id;
      updateImportButtons();
    }

  } catch (error) {
    const errorText = I18n ? I18n.get('popup_error') : 'Failed to create notebook';
    showStatus('error', errorText);
  } finally {
    newNotebookBtn.disabled = false;
    const createText = I18n ? I18n.get('bulk_createNewNotebook') : 'Create New Notebook';
    newNotebookBtn.textContent = `➕ ${createText}`;
  }
}

// Handle import links
async function handleImportLinks() {
  const notebookId = notebookSelect.value;
  const links = parseLinks(linksInput.value);

  if (!notebookId || links.length === 0) return;

  await importUrls(notebookId, links);
}

// Handle import tabs
async function handleImportTabs() {
  const notebookId = notebookSelect.value;
  const urls = allTabs
    .filter(tab => selectedTabs.has(tab.id))
    .map(tab => tab.url);

  if (!notebookId || urls.length === 0) return;

  await importUrls(notebookId, urls);
}

// Import URLs to notebook
async function importUrls(notebookId, urls) {
  if (isOperationBusy) return;
  try {
    // Disable buttons
    isOperationBusy = true;
    updateImportButtons();

    // Show progress
    showProgress(0, urls.length);
    hideStatus();

    // Import in batches of 10
    const batchSize = 10;
    let imported = 0;
    let failed = 0;
    let resolvedNotebookUrl = null;

    for (let i = 0; i < urls.length; i += batchSize) {
      const batch = urls.slice(i, i + batchSize);

      try {
        const response = await sendMessage({
          cmd: 'add-sources',
          notebookId: notebookId,
          urls: batch
        });

        if (response.error) {
          failed += batch.length;
        } else {
          imported += batch.length;
          if (response.notebookUrl) {
            resolvedNotebookUrl = response.notebookUrl;
          }
        }
      } catch (error) {
        failed += batch.length;
      }

      showProgress(Math.min(i + batchSize, urls.length), urls.length);
    }

    // Save last notebook
    await chrome.storage.sync.set({ lastNotebook: notebookId });

    // Show result
    hideProgress();

    const notebookUrl = resolvedNotebookUrl || buildAppNotebookUrl(notebookId);
    const openText = I18n ? I18n.get('bulk_openNotebook') : 'Open notebook';

    if (failed === 0) {
      const successText = I18n ? I18n.get('popup_success') : 'Successfully imported!';
      showStatus('success', `✓ ${successText} (${imported})`, {
        url: notebookUrl,
        text: `${openText} →`
      });
      await recordImportSuccess();
      await maybeShowReviewPrompt();

      // Clear inputs
      if (currentTab === 'links') {
        linksInput.value = '';
        updateLinkCount();
      } else {
        selectedTabs.clear();
        renderTabs();
      }
    } else if (imported > 0) {
      showStatus('info', `${imported} OK, ${failed} failed.`, {
        url: notebookUrl,
        text: `${openText} →`
      });
    } else {
      const errorText = I18n ? I18n.get('popup_error') : 'Failed to import items. Please try again.';
      showStatus('error', errorText);
    }

    // Reload notebooks to update source counts
    await loadNotebooks();

  } catch (error) {
    hideProgress();
    const errorText = I18n ? I18n.get('popup_error') : 'Import failed';
    showStatus('error', errorText + ': ' + error.message);
  } finally {
    isOperationBusy = false;
    updateImportButtons();
  }
}

// Count successful imports for the review prompt (serialized via background controller)
async function recordImportSuccess() {
  try {
    await sendMessage({ cmd: 'review-prompt-record' });
  } catch (_) {
    // Non-fatal: review counter errors must never break an import
  }
}

// Ask for a Chrome Web Store review inline inside #status (non-nagging, max 2 shows, 14-day cooldown)
async function maybeShowReviewPrompt() {
  if (typeof ReviewPrompt === 'undefined' || !ReviewPrompt) return;
  if (isReviewPromptInFlight) return;
  if (!statusDiv || !statusDiv.classList.contains('success') || statusDiv.querySelector('.review-prompt')) return;

  isReviewPromptInFlight = true;
  let shouldRestoreAutoHide = false;
  if (statusTimeout) {
    clearTimeout(statusTimeout);
    statusTimeout = null;
    shouldRestoreAutoHide = true;
  }

  try {
    const claim = await sendMessage({ cmd: 'review-prompt-claim' });
    if (!claim || !claim.show) return;

    if (!statusDiv.classList.contains('success') || statusDiv.querySelector('.review-prompt')) {
      try {
        await sendMessage({
          cmd: 'review-prompt-release',
          claimedAt: claim.claimedAt,
          previousState: claim.previousState
        });
      } catch (_) {
        // Non-fatal
      }
      return;
    }

    const promptDiv = document.createElement('div');
    promptDiv.className = 'review-prompt';

    const textDiv = document.createElement('div');
    textDiv.textContent = I18n
      ? I18n.get('review_prompt')
      : 'Enjoying the extension? A review helps others find it.';

    const actionsDiv = document.createElement('div');
    actionsDiv.className = 'review-prompt-actions';

    const rateBtn = document.createElement('button');
    rateBtn.className = 'btn btn-secondary';
    rateBtn.textContent = I18n ? I18n.get('review_rate') : 'Rate it ★';
    rateBtn.addEventListener('click', async () => {
      promptDiv.remove();
      hideStatus();
      try {
        await sendMessage({ cmd: 'review-prompt-rate' });
      } catch (_) {
        // Non-fatal
      }
      chrome.tabs.create({ url: ReviewPrompt.REVIEWS_URL });
    });

    const laterBtn = document.createElement('button');
    laterBtn.className = 'review-later';
    laterBtn.textContent = I18n ? I18n.get('review_later') : 'Not now';
    laterBtn.addEventListener('click', async () => {
      promptDiv.remove();
      hideStatus();
      try {
        await sendMessage({ cmd: 'review-prompt-dismiss' });
      } catch (_) {
        // Non-fatal
      }
    });

    actionsDiv.appendChild(rateBtn);
    actionsDiv.appendChild(laterBtn);
    promptDiv.appendChild(textDiv);
    promptDiv.appendChild(actionsDiv);
    statusDiv.appendChild(promptDiv);

    // Give the user 15s to notice the inline review prompt, then auto-hide cleanly
    if (statusTimeout) {
      clearTimeout(statusTimeout);
    }
    statusTimeout = setTimeout(() => {
      hideStatus();
    }, 15000);
    shouldRestoreAutoHide = false;
  } catch (_) {
    // Non-fatal: messaging/storage errors must never break the app page
  } finally {
    if (
      shouldRestoreAutoHide &&
      statusTimeout === null &&
      statusDiv &&
      statusDiv.classList.contains('success') &&
      !statusDiv.querySelector('.review-prompt')
    ) {
      statusTimeout = setTimeout(() => {
        hideStatus();
      }, 5000);
    }
    isReviewPromptInFlight = false;
  }
}

// Show progress bar
function showProgress(current, total) {
  progressContainer.classList.add('visible');
  const percent = Math.round((current / total) * 100);
  progressFill.style.width = `${percent}%`;
  progressText.textContent = `${current} / ${total}...`;
}

// Hide progress bar
function hideProgress() {
  progressContainer.classList.remove('visible');
  progressFill.style.width = '0%';
}

// Show status message (never parses HTML; optional explicit http(s) link via DOM APIs only)
let statusTimeout = null;
function showStatus(type, message, link = null) {
  // Clear any existing timeout
  if (statusTimeout) {
    clearTimeout(statusTimeout);
    statusTimeout = null;
  }

  statusDiv.className = `status visible ${type}`;
  statusDiv.textContent = '';

  const text = String(message ?? '');
  if (
    type !== 'error' &&
    link &&
    typeof link.url === 'string' &&
    /^https?:\/\//i.test(link.url.trim())
  ) {
    statusDiv.appendChild(document.createTextNode(text));
    statusDiv.appendChild(document.createElement('br'));
    const a = document.createElement('a');
    a.href = link.url.trim();
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = String(link.text || link.url);
    statusDiv.appendChild(a);
  } else {
    statusDiv.textContent = text;
  }

  // Auto-hide after 5 seconds for success/info messages
  if (type === 'success' || type === 'info') {
    statusTimeout = setTimeout(() => {
      hideStatus();
    }, 5000);
  }
}

// Hide status message
function hideStatus() {
  if (statusTimeout) {
    clearTimeout(statusTimeout);
    statusTimeout = null;
  }
  statusDiv.className = 'status';
}

// Send message to background script
function sendMessage(message) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(message, response => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
      } else {
        resolve(response || {});
      }
    });
  });
}

// Load settings
async function loadSettings() {
  try {
    // Show extension version in the About section
    const versionEl = document.getElementById('about-version');
    if (versionEl) {
      versionEl.textContent = `v${chrome.runtime.getManifest().version}`;
    }

    // Load saved settings
    const storage = await chrome.storage.sync.get(['autoOpenNotebook', 'enableBulkDelete', 'enableSyncDrive', 'language', 'theme']);

    // Initialize theme toggle state
    if (themeToggle) {
      const isDark = storage.theme === 'dark';
      themeToggle.classList.toggle('active', isDark);
      themeToggle.setAttribute('aria-checked', isDark ? 'true' : 'false');
    }

    // Set current language in selector
    if (settingsLanguageSelect && I18n) {
      settingsLanguageSelect.value = I18n.getLanguage();
    }

    // Load accounts
    const response = await sendMessage({ cmd: 'list-accounts' });
    accounts = response.accounts || [];
    const selectedAccount = await resolveSelectedAccount(accounts);
    selectedAccountIndex = selectedAccount;

    // Populate account selector
    if (settingsAccountSelect) {
      settingsAccountSelect.textContent = '';

      if (accounts.length > 0) {
        accounts.forEach((acc, index) => {
          const option = document.createElement('option');
          option.value = acc.index !== undefined ? acc.index : index;
          option.textContent = acc.email || acc.name || `Account ${index + 1}`;
          if ((acc.index !== undefined ? acc.index : index) === selectedAccount) {
            option.selected = true;
          }
          settingsAccountSelect.appendChild(option);
        });
      } else {
        // No accounts found - show single default option
        const option = document.createElement('option');
        option.value = 0;
        option.textContent = 'Default';
        settingsAccountSelect.appendChild(option);
      }
    }

    // Set auto-open checkbox
    if (autoOpenNotebook) {
      autoOpenNotebook.checked = storage.autoOpenNotebook || false;
    }

    // Set bulk delete checkbox (default to true)
    if (enableBulkDelete) {
      enableBulkDelete.checked = storage.enableBulkDelete !== false;
    }

    // Set Drive sync checkbox (default to true)
    if (enableSyncDrive) {
      enableSyncDrive.checked = storage.enableSyncDrive !== false;
    }

    // Load comments settings
    const localSettings = await chrome.storage.local.get(['commentsMode', 'commentsLimit', 'commentsIncludeReplies']);
    if (commentsModeSelect) {
      commentsModeSelect.value = localSettings.commentsMode || 'top';
    }
    if (commentsLimitSelect) {
      commentsLimitSelect.value = String(localSettings.commentsLimit ?? 1000);
    }
    // Show/hide limit group based on mode
    if (commentsLimitGroup) {
      commentsLimitGroup.style.display = (localSettings.commentsMode === 'newest') ? 'block' : 'none';
    }
    if (commentsIncludeReplies) {
      const mode = localSettings.commentsMode || 'top';
      commentsIncludeReplies.checked = localSettings.commentsIncludeReplies !== undefined
        ? localSettings.commentsIncludeReplies
        : (mode === 'top');
    }

  } catch (error) {
    console.error('Error loading settings:', error);
  }
}

// Handle language change
async function handleLanguageChange() {
  const lang = settingsLanguageSelect.value;
  if (I18n) {
    await I18n.setLanguage(lang);
    // Update dynamic content that wasn't set via data-i18n
    updateLinkCount();
    updateTabsCount();
    updateImportButtons();
    if (mcpState) {
      renderMcpState();
    }
    await loadNotebooks();

    const successText = I18n.get('settings_accountChanged').replace('Account changed', 'Language changed');
    showStatus('success', '✓ ' + (lang === 'ru' ? 'Язык изменён' : 'Language changed'));
  }
}

// Reconcile the saved account index with the current account list.
// Indexes saved before the authuser fix came from a filtered list, so they can
// point at a different account now — the email is the source of truth.
async function resolveSelectedAccount(accountList) {
  const storage = await chrome.storage.sync.get([
    'selectedAccount',
    'selected_account',
    'selectedAccountEmail'
  ]);
  const savedIndex = storage.selectedAccount ?? storage.selected_account ?? 0;
  const savedEmail = storage.selectedAccountEmail;

  if (accountList.length === 0) return savedIndex;

  if (savedEmail) {
    const byEmail = accountList.find(acc => acc.email === savedEmail);
    if (byEmail) {
      if (byEmail.index !== savedIndex || storage.selectedAccount === undefined) {
        await chrome.storage.sync.set({ selectedAccount: byEmail.index });
      }
      return byEmail.index;
    }
  } else {
    // Legacy value with no email recorded: trust it only if that index exists
    const byIndex = accountList.find(acc => acc.index === savedIndex);
    if (byIndex) {
      await chrome.storage.sync.set({
        selectedAccount: byIndex.index,
        selectedAccountEmail: byIndex.email
      });
      return byIndex.index;
    }
  }

  // Saved account is gone (or the index never existed) — fall back to the default one
  const fallback = accountList.find(acc => acc.index === 0) || accountList[0];
  await chrome.storage.sync.set({ selectedAccount: fallback.index, selectedAccountEmail: fallback.email });
  return fallback.index;
}

// Handle settings account change
async function handleSettingsAccountChange() {
  const account = parseInt(settingsAccountSelect.value, 10) || 0;
  selectedAccountIndex = account;
  // Store the email alongside the index so a shifted index can be repaired later
  const selected = accounts.find(acc => acc.index === account);
  await chrome.storage.sync.set({
    selectedAccount: account,
    selectedAccountEmail: selected ? selected.email : null
  });

  // Reload notebooks with new account
  await loadNotebooks();

  const successText = I18n ? I18n.get('settings_accountChanged') : 'Account changed. Notebooks reloaded.';
  showStatus('success', successText);
}

// Handle auto-open checkbox change
async function handleAutoOpenChange() {
  await chrome.storage.sync.set({ autoOpenNotebook: autoOpenNotebook.checked });
}

// Handle bulk delete checkbox change
async function handleBulkDeleteChange() {
  await chrome.storage.sync.set({ enableBulkDelete: enableBulkDelete.checked });
}

// Handle Drive sync checkbox change
async function handleSyncDriveChange() {
  await chrome.storage.sync.set({ enableSyncDrive: enableSyncDrive.checked });
}

// Handle comments mode change
async function handleCommentsModeChange() {
  const mode = commentsModeSelect.value;
  await chrome.storage.local.set({ commentsMode: mode });

  // Show/hide limit group
  if (commentsLimitGroup) {
    commentsLimitGroup.style.display = (mode === 'newest') ? 'block' : 'none';
  }

  // Set default replies based on mode
  const defaultReplies = mode === 'top';
  commentsIncludeReplies.checked = defaultReplies;
  await chrome.storage.local.set({ commentsIncludeReplies: defaultReplies });
}

// Handle comments limit change
async function handleCommentsLimitChange() {
  const limit = parseInt(commentsLimitSelect.value, 10);
  await chrome.storage.local.set({ commentsLimit: limit });
}

// Handle comments replies toggle change
async function handleCommentsRepliesChange() {
  await chrome.storage.local.set({ commentsIncludeReplies: commentsIncludeReplies.checked });
}

// ===== Theme Management =====

// Initialize theme from storage
async function initTheme() {
  try {
    const storage = await chrome.storage.sync.get(['theme']);
    const theme = storage.theme || 'light';
    applyTheme(theme);
  } catch (e) {
    // Default to light theme
    applyTheme('light');
  }
}

// Apply theme to document
function applyTheme(theme) {
  if (theme === 'dark') {
    document.documentElement.setAttribute('data-theme', 'dark');
  } else {
    document.documentElement.removeAttribute('data-theme');
  }

  // Update toggle state if it exists
  const toggle = document.getElementById('theme-toggle');
  if (toggle) {
    const isDark = theme === 'dark';
    toggle.classList.toggle('active', isDark);
    toggle.setAttribute('aria-checked', isDark ? 'true' : 'false');
  }
}

// Handle theme toggle click
async function handleThemeToggle() {
  const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
  const newTheme = isDark ? 'light' : 'dark';

  applyTheme(newTheme);
  await chrome.storage.sync.set({ theme: newTheme });
}

// Listen for theme changes from other contexts (popup, other tabs)
chrome.storage.onChanged.addListener((changes, namespace) => {
  if (namespace === 'sync' && changes.theme) {
    applyTheme(changes.theme.newValue || 'light');
  }
});

// ===== Local MCP Bridge Management =====

let mcpRequestSeq = 0;
let mcpMutationInFlight = 0;
let mcpMutationEpoch = 0;

function initMcpListeners() {
  if (chrome.runtime && typeof chrome.runtime.getPlatformInfo === 'function') {
    chrome.runtime.getPlatformInfo(info => {
      if (info && info.os) {
        mcpPlatformOs = info.os === 'win' ? 'win' : info.os === 'mac' ? 'mac' : 'linux';
        if (mcpState) renderMcpArtifacts();
      }
    });
  }

  if (mcpEnabledCheckbox) {
    mcpEnabledCheckbox.addEventListener('change', async () => {
      const prevChecked = !mcpEnabledCheckbox.checked;
      mcpMutationInFlight++;
      const myMutationEpoch = ++mcpMutationEpoch;
      mcpRequestSeq++;
      try {
        const res = await sendMessage({
          cmd: 'mcp-set-enabled',
          enabled: mcpEnabledCheckbox.checked
        });
        if (!res || res.error) {
          mcpEnabledCheckbox.checked = prevChecked;
          if (mcpState) renderMcpState();
          showStatus('error', res?.error || 'Failed to update MCP bridge state');
          return;
        }
        if (myMutationEpoch === mcpMutationEpoch) {
          mcpState = res;
          renderMcpState();
        }
      } catch (e) {
        mcpEnabledCheckbox.checked = prevChecked;
        if (mcpState) renderMcpState();
        showStatus('error', e.message);
      } finally {
        mcpMutationInFlight--;
      }
    });
  }

  if (mcpAllowDeleteCheckbox) {
    mcpAllowDeleteCheckbox.addEventListener('change', async () => {
      const prevChecked = !mcpAllowDeleteCheckbox.checked;
      mcpMutationInFlight++;
      const myMutationEpoch = ++mcpMutationEpoch;
      mcpRequestSeq++;
      try {
        const res = await sendMessage({
          cmd: 'mcp-set-allow-delete',
          allowDelete: mcpAllowDeleteCheckbox.checked
        });
        if (!res || res.error) {
          mcpAllowDeleteCheckbox.checked = prevChecked;
          if (mcpState) renderMcpState();
          showStatus('error', res?.error || 'Failed to update source deletion permission');
          return;
        }
        if (myMutationEpoch === mcpMutationEpoch) {
          mcpState = res;
          renderMcpState();
        }
      } catch (e) {
        mcpAllowDeleteCheckbox.checked = prevChecked;
        if (mcpState) renderMcpState();
        showStatus('error', e.message);
      } finally {
        mcpMutationInFlight--;
      }
    });
  }

  if (mcpAllowTabPdfCheckbox) {
    mcpAllowTabPdfCheckbox.addEventListener('change', async () => {
      const prevChecked = !mcpAllowTabPdfCheckbox.checked;
      mcpMutationInFlight++;
      const myMutationEpoch = ++mcpMutationEpoch;
      mcpRequestSeq++;
      try {
        const res = await sendMessage({
          cmd: 'mcp-set-allow-tab-pdf',
          allowTabPdf: mcpAllowTabPdfCheckbox.checked
        });
        if (!res || res.error) {
          mcpAllowTabPdfCheckbox.checked = prevChecked;
          if (mcpState) renderMcpState();
          showStatus('error', res?.error || 'Failed to update active tab PDF capture permission');
          return;
        }
        if (myMutationEpoch === mcpMutationEpoch) {
          mcpState = res;
          renderMcpState();
        }
      } catch (e) {
        mcpAllowTabPdfCheckbox.checked = prevChecked;
        if (mcpState) renderMcpState();
        showStatus('error', e.message);
      } finally {
        mcpMutationInFlight--;
      }
    });
  }

  if (mcpReconnectBtn) {
    mcpReconnectBtn.addEventListener('click', async () => {
      mcpMutationInFlight++;
      const myMutationEpoch = ++mcpMutationEpoch;
      mcpRequestSeq++;
      try {
        const res = await sendMessage({ cmd: 'mcp-reconnect-now' });
        if (!res || res.error) {
          showStatus('error', res?.error || 'Reconnect failed');
          return;
        }
        if (myMutationEpoch === mcpMutationEpoch) {
          mcpState = res;
          renderMcpState();
        }
      } catch (e) {
        showStatus('error', e.message);
      } finally {
        mcpMutationInFlight--;
      }
    });
  }

  if (mcpToggleTokenBtn) {
    mcpToggleTokenBtn.addEventListener('click', () => {
      mcpTokenVisible = !mcpTokenVisible;
      renderMcpTokenVisibility();
    });
  }

  if (mcpCopyTokenBtn) {
    mcpCopyTokenBtn.addEventListener('click', async () => {
      if (!mcpState || !mcpState.token) return;
      await copyTextToClipboard(
        mcpState.token,
        I18n ? I18n.get('mcp_tokenCopied') : 'Bridge token copied!'
      );
    });
  }

  if (mcpRotateTokenBtn) {
    mcpRotateTokenBtn.addEventListener('click', async () => {
      mcpMutationInFlight++;
      const myMutationEpoch = ++mcpMutationEpoch;
      mcpRequestSeq++;
      try {
        const res = await sendMessage({ cmd: 'mcp-rotate-token' });
        if (!res || res.error) {
          showStatus('error', res?.error || 'Token rotation failed');
          return;
        }
        if (myMutationEpoch === mcpMutationEpoch) {
          mcpState = res;
          renderMcpState();
        }
        showStatus(
          'success',
          `✓ ${I18n ? I18n.get('mcp_tokenRotated') : 'Token rotated. Previous agent sessions were disconnected.'}`
        );
      } catch (e) {
        showStatus('error', e.message);
      } finally {
        mcpMutationInFlight--;
      }
    });
  }

  if (mcpSavePortBtn) {
    mcpSavePortBtn.addEventListener('click', async () => {
      const rawPort = String(mcpPortInput ? mcpPortInput.value : '').trim();
      if (!/^\d+$/.test(rawPort)) {
        showStatus('error', 'Port must be an integer between 1024 and 65535');
        return;
      }
      const portVal = Number(rawPort);
      if (!Number.isInteger(portVal) || portVal < 1024 || portVal > 65535) {
        showStatus('error', 'Port must be an integer between 1024 and 65535');
        return;
      }
      mcpMutationInFlight++;
      const myMutationEpoch = ++mcpMutationEpoch;
      mcpRequestSeq++;
      try {
        const res = await sendMessage({ cmd: 'mcp-set-port', port: portVal });
        if (!res || res.error) {
          showStatus('error', res?.error || 'Failed to update port');
          return;
        }
        if (myMutationEpoch === mcpMutationEpoch) {
          mcpState = res;
          renderMcpState();
        }
        showStatus('success', `✓ ${I18n ? I18n.get('mcp_portSaved') : 'Port updated!'}`);
      } catch (e) {
        showStatus('error', e.message);
      } finally {
        mcpMutationInFlight--;
      }
    });
  }

  if (mcpCopyPromptBtn) {
    mcpCopyPromptBtn.addEventListener('click', async () => {
      const artifacts = buildCurrentMcpArtifacts();
      if (!artifacts) return;
      await copyTextToClipboard(
        artifacts.agentPrompt,
        I18n ? I18n.get('mcp_promptCopied') : 'Agent setup prompt copied!'
      );
    });
  }

  if (mcpCopyPromptSafeBtn) {
    mcpCopyPromptSafeBtn.addEventListener('click', async () => {
      const artifacts = buildCurrentMcpArtifacts();
      if (!artifacts) return;
      await copyTextToClipboard(
        artifacts.agentPromptWithoutToken,
        I18n ? I18n.get('mcp_promptCopied') : 'Agent setup prompt copied!'
      );
    });
  }

  if (mcpCopyConfigBtn) {
    mcpCopyConfigBtn.addEventListener('click', async () => {
      const artifacts = buildCurrentMcpArtifacts();
      if (!artifacts) return;
      await copyTextToClipboard(
        artifacts.configJson,
        I18n ? I18n.get('mcp_configCopied') : 'JSON config copied!'
      );
    });
  }

  if (mcpCopyCliBtn) {
    mcpCopyCliBtn.addEventListener('click', async () => {
      const cmd = mcpCliCommand ? mcpCliCommand.textContent : 'npx -y add-to-notebooklm-mcp';
      await copyTextToClipboard(
        cmd,
        I18n ? I18n.get('mcp_cliCopied') : 'Command copied!'
      );
    });
  }

  if (mcpCursorDeeplink) {
    mcpCursorDeeplink.addEventListener('click', (e) => {
      e.preventDefault();
      const artifacts = buildCurrentMcpArtifacts({ redactToken: false });
      if (!artifacts || !artifacts.cursorDeeplink) return;
      window.location.href = artifacts.cursorDeeplink;
    });
  }

  if (mcpVscodeDeeplink) {
    mcpVscodeDeeplink.addEventListener('click', (e) => {
      e.preventDefault();
      const artifacts = buildCurrentMcpArtifacts({ redactToken: false });
      if (!artifacts || !artifacts.vscodeDeeplink) return;
      window.location.href = artifacts.vscodeDeeplink;
    });
  }
}

async function copyTextToClipboard(text, successMsg) {
  try {
    await navigator.clipboard.writeText(text);
    showStatus('success', `✓ ${successMsg}`);
  } catch (e) {
    showStatus('error', e.message);
  }
}

async function loadMcpSettings() {
  if (mcpMutationInFlight > 0) return;
  const epochAtStart = mcpMutationEpoch;
  const reqSeq = ++mcpRequestSeq;
  try {
    const res = await sendMessage({ cmd: 'mcp-get-status' });
    if (mcpMutationEpoch !== epochAtStart || mcpMutationInFlight > 0 || reqSeq !== mcpRequestSeq) {
      return;
    }
    if (res && !res.error) {
      mcpState = res;
      renderMcpState();
    }
  } catch (e) {
    console.error('Failed to load MCP bridge status:', e);
  }
}

function startMcpStatusPolling() {
  stopMcpStatusPolling();
  mcpPollTimer = setInterval(() => {
    if (currentTab === 'mcp') {
      loadMcpSettings();
    }
  }, 3000);
}

function stopMcpStatusPolling() {
  if (mcpPollTimer) {
    clearInterval(mcpPollTimer);
    mcpPollTimer = null;
  }
}

function buildCurrentMcpArtifacts({ redactToken = false } = {}) {
  if (!mcpState || !window.McpProtocol) return null;
  const lang = I18n ? I18n.getLanguage() : 'en';
  return McpProtocol.buildMcpSetupArtifacts({
    token: redactToken ? '<PASTE_TOKEN_FROM_EXTENSION>' : mcpState.token,
    extensionId: mcpState.extensionId || chrome.runtime.id,
    port: mcpState.port || McpProtocol.DEFAULT_PORT,
    os: mcpPlatformOs,
    lang
  });
}

function renderMcpTokenVisibility() {
  if (!mcpTokenInput || !mcpToggleTokenBtn) return;
  mcpTokenInput.type = mcpTokenVisible ? 'text' : 'password';
  const labelKey = mcpTokenVisible ? 'mcp_hideToken' : 'mcp_showToken';
  const fallback = mcpTokenVisible ? 'Hide' : 'Show';
  mcpToggleTokenBtn.textContent = I18n ? I18n.get(labelKey) : fallback;
}

function renderMcpArtifacts() {
  const previewArtifacts = buildCurrentMcpArtifacts({ redactToken: true });
  if (!previewArtifacts) return;

  if (mcpDownloadMcpbLink) {
    mcpDownloadMcpbLink.href = previewArtifacts.mcpbDownloadUrl;
  }
  if (mcpCursorDeeplink) {
    mcpCursorDeeplink.href = '#';
  }
  if (mcpVscodeDeeplink) {
    mcpVscodeDeeplink.href = '#';
  }
  if (mcpCliCommand) {
    mcpCliCommand.textContent =
      mcpPlatformOs === 'win' ? 'cmd /c npx -y add-to-notebooklm-mcp' : 'npx -y add-to-notebooklm-mcp';
  }
  if (mcpConfigPreview) {
    mcpConfigPreview.textContent = previewArtifacts.configJson;
  }
}

function renderMcpState() {
  if (!mcpState) return;

  if (mcpEnabledCheckbox) {
    mcpEnabledCheckbox.checked = Boolean(mcpState.enabled);
  }
  if (mcpAllowDeleteCheckbox) {
    mcpAllowDeleteCheckbox.checked = Boolean(mcpState.allowDelete);
  }
  if (mcpAllowTabPdfCheckbox) {
    mcpAllowTabPdfCheckbox.checked = Boolean(mcpState.allowTabPdf);
  }
  if (mcpTokenInput) {
    mcpTokenInput.value = mcpState.token || '';
  }
  if (mcpPortInput && document.activeElement !== mcpPortInput) {
    mcpPortInput.value = String(mcpState.port || 18423);
  }

  const st = mcpState.status || { state: 'disabled', connected: false, activeSessions: 0 };
  if (mcpStatusBanner) {
    mcpStatusBanner.classList.remove('is-connected', 'is-waiting', 'is-connecting');
    if (mcpState.enabled) {
      if (st.connected || st.state === 'connected') {
        mcpStatusBanner.classList.add('is-connected');
      } else if (st.state === 'connecting') {
        mcpStatusBanner.classList.add('is-connecting');
      } else {
        mcpStatusBanner.classList.add('is-waiting');
      }
    }
  }

  if (mcpStatusLabel) {
    let key = 'mcp_statusDisabled';
    let fallback = 'Bridge disabled';
    if (mcpState.enabled) {
      if (st.connected || st.state === 'connected') {
        key = 'mcp_statusConnected';
        fallback = 'Connected to local MCP bridge';
      } else if (st.state === 'connecting') {
        key = 'mcp_statusConnecting';
        fallback = 'Connecting to local MCP server...';
      } else if (st.state === 'superseded') {
        key = 'mcp_statusSuperseded';
        fallback = 'Connected in another Chrome profile — click Reconnect to take over';
      } else {
        key = 'mcp_statusWaiting';
        fallback = 'Waiting for desktop AI agent on 127.0.0.1...';
      }
    }
    mcpStatusLabel.textContent = I18n ? I18n.get(key) : fallback;
  }

  if (mcpSessionsLabel) {
    if (mcpState.enabled) {
      const count = st.activeSessions || 0;
      mcpSessionsLabel.textContent = I18n
        ? I18n.get('mcp_sessionsCount', { count })
        : `Active agent sessions: ${count}`;
    } else {
      mcpSessionsLabel.textContent = '';
    }
  }

  if (mcpReconnectBtn) {
    mcpReconnectBtn.disabled = !mcpState.enabled;
  }

  renderMcpTokenVisibility();
  renderMcpArtifacts();
}
