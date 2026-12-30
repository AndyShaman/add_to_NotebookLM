// Popup script for Add to NotebookLM

// Initialize theme immediately (before DOMContentLoaded)
(async function initThemeEarly() {
  try {
    const storage = await chrome.storage.sync.get(['theme']);
    const theme = storage.theme || 'light';
    if (theme === 'dark') {
      document.documentElement.setAttribute('data-theme', 'dark');
    }
  } catch (e) {
    // Default to light theme
  }
})();

document.addEventListener('DOMContentLoaded', init);

// DOM elements
let notebookSelect, notebookSearch, notebookSearchClear, notebookSearchCount;
let addBtn, addPdfBtn, newNotebookBtn, bulkBtn, tabsBtn, grabLinksBtn;
let accountSelect, statusDiv, currentUrlDiv, settingsBtn, openNotebookBtn;
let newNotebookModal, newNotebookInput, modalCancel, modalCreate;
let parseCommentsBtn, parseProgress, parseProgressText, cancelParseBtn;

// Current state
let currentTab = null;
let notebooks = [];
let accounts = [];
let selectedAccountIndex = 0;
let notebookPicker = null;
let youtubePageType = null; // 'video', 'playlist', 'playlist_video', 'channel', or null
let youtubeVideoUrls = []; // For playlists/channels
let isOperationBusy = false;
let isParseActive = false;
let activeParseNotebookId = null;
let isReviewPromptInFlight = false;
let isPopupClosing = false;
let pendingReviewConfirm = null;
const REVIEW_PROMPT_MIN_VISIBLE_MS = 2500;

function clearPendingReviewConfirm({ confirm = false } = {}) {
  if (!pendingReviewConfirm) return;
  const entry = pendingReviewConfirm;
  clearTimeout(entry.timerId);
  pendingReviewConfirm = null;
  if (entry.guardPort) {
    try {
      if (confirm) entry.guardPort.postMessage({ type: 'confirmed' });
      entry.guardPort.disconnect();
    } catch (_) {
      // Ignore already-disconnected port
    }
  }
}

function releasePendingReviewConfirm() {
  if (!pendingReviewConfirm) return;
  const { claimedAt, previousState } = pendingReviewConfirm;
  clearPendingReviewConfirm({ confirm: false });
  try {
    chrome.runtime.sendMessage({
      cmd: 'review-prompt-release',
      claimedAt,
      previousState
    });
  } catch (_) {
    // Non-fatal
  }
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('pagehide', () => {
    isPopupClosing = true;
    releasePendingReviewConfirm();
  });
}

// Best-effort optional host permission request for non-www YouTube hosts (m.youtube.com, youtube.com)
// inside the user click gesture so transcript fallback can read the tab without new mandatory permissions
async function ensureNonWwwYouTubePermission(url) {
  if (!url || !chrome.permissions) return;
  try {
    const urlObj = new URL(url);
    const host = urlObj.hostname.toLowerCase();
    if (host === 'm.youtube.com' || host === 'youtube.com') {
      const originPattern = `${urlObj.origin}/*`;
      const hasPermission = await chrome.permissions.contains({ origins: [originPattern] });
      if (!hasPermission) {
        await chrome.permissions.request({ origins: [originPattern] });
      }
    }
  } catch (_) {
    // Non-fatal: public URL add still works without host scripting permission
  }
}

async function init() {
  // Initialize localization first
  if (window.I18n) {
    await I18n.init();
  }

  // Get DOM elements
  notebookSelect = document.getElementById('notebook-select');
  notebookSearch = document.getElementById('notebook-search');
  notebookSearchClear = document.getElementById('notebook-search-clear');
  notebookSearchCount = document.getElementById('notebook-search-count');
  addBtn = document.getElementById('add-btn');
  addPdfBtn = document.getElementById('add-pdf-btn');
  newNotebookBtn = document.getElementById('new-notebook-btn');
  bulkBtn = document.getElementById('bulk-btn');
  tabsBtn = document.getElementById('tabs-btn');
  grabLinksBtn = document.getElementById('grab-links-btn');
  accountSelect = document.getElementById('account-select');
  statusDiv = document.getElementById('status');
  currentUrlDiv = document.getElementById('current-url');
  newNotebookModal = document.getElementById('new-notebook-modal');
  newNotebookInput = document.getElementById('new-notebook-name');
  modalCancel = document.getElementById('modal-cancel');
  modalCreate = document.getElementById('modal-create');
  settingsBtn = document.getElementById('settings-btn');
  openNotebookBtn = document.getElementById('open-notebook-btn');
  parseCommentsBtn = document.getElementById('parse-comments-btn');
  parseProgress = document.getElementById('parse-progress');
  parseProgressText = document.getElementById('parse-progress-text');
  cancelParseBtn = document.getElementById('cancel-parse-btn');

  // Set up event listeners
  addBtn.addEventListener('click', handleAddToNotebook);
  addPdfBtn.addEventListener('click', handleAddAsPdf);
  parseCommentsBtn.addEventListener('click', handleParseComments);
  cancelParseBtn.addEventListener('click', handleCancelParse);
  newNotebookBtn.addEventListener('click', showNewNotebookModal);
  bulkBtn.addEventListener('click', openBulkImport);
  tabsBtn.addEventListener('click', openTabsImport);
  grabLinksBtn.addEventListener('click', handleGrabLinks);
  accountSelect.addEventListener('change', handleAccountChange);
  notebookSelect.addEventListener('change', handleNotebookChange);
  modalCancel.addEventListener('click', hideNewNotebookModal);
  modalCreate.addEventListener('click', handleCreateNotebook);
  settingsBtn.addEventListener('click', openSettings);
  openNotebookBtn.addEventListener('click', handleOpenNotebook);

  // Attach searchable notebook picker
  if (window.NotebookPicker && notebookSearch) {
    notebookPicker = NotebookPicker.attachSearchablePicker({
      searchInput: notebookSearch,
      clearBtn: notebookSearchClear,
      selectEl: notebookSelect,
      countHintEl: notebookSearchCount,
      getNotebooks: () => notebooks,
      formatOption: (nb) => `${nb.emoji} ${nb.name} (${nb.sources} ${t('common_sources', 'sources')})`,
      emptyText: () => t('popup_noMatchingNotebooks', 'No matching notebooks'),
      onSelect: () => {
        syncActionButtons();
      }
    });
  }

  // Load initial data
  await loadCurrentTab();
  await loadAccounts();
  await loadNotebooks();
  await checkActiveParse();
}

// Get localized string
function t(key, fallback) {
  if (window.I18n) {
    return I18n.get(key) || fallback || key;
  }
  return fallback || key;
}

// Load current tab info
async function loadCurrentTab() {
  try {
    const response = await sendMessage({ cmd: 'get-current-tab' });
    if (response.tab) {
      currentTab = response.tab;
      currentUrlDiv.textContent = currentTab.title || currentTab.url;
      currentUrlDiv.title = currentTab.url;

      // Detect YouTube page type
      detectYouTubePageType(currentTab.url);
    }
  } catch (error) {
    currentUrlDiv.textContent = t('popup_error', 'Unable to get current page');
  }
}

// Detect YouTube page type (including YouTube Shorts via NotebookLMRPC)
function detectYouTubePageType(url) {
  youtubePageType = null;
  youtubeVideoUrls = [];

  const detected = window.NotebookLMRPC ? NotebookLMRPC.detectYouTubePage(url) : null;
  if (!detected) {
    return;
  }

  youtubePageType = detected.type;

  if (detected.type === 'playlist') {
    const playlistText = t('popup_addPlaylist', 'Add Playlist to Notebook');
    addBtn.textContent = '';
    addBtn.append('📋 ', playlistText);
    const playlistLabel = t('popup_playlist', 'Playlist');
    currentUrlDiv.textContent = `📋 ${playlistLabel}: ${currentTab.title.replace(' - YouTube', '')}`;
  } else if (detected.type === 'playlist_video') {
    const addAllText = t('popup_addAllPlaylist', 'Add All Playlist Videos');
    addBtn.textContent = '';
    addBtn.append('📋 ', addAllText);
    const videoFromPlaylist = t('popup_videoFromPlaylist', 'Video from Playlist');
    const clickToAdd = t('popup_clickToAddAll', 'Click to add all videos');
    currentUrlDiv.textContent = `📋 ${videoFromPlaylist} - ${clickToAdd}`;
  } else if (detected.type === 'video') {
    const addVideoText = t('popup_addVideo', 'Add Video to Notebook');
    addBtn.textContent = '';
    addBtn.append('➕ ', addVideoText);
  } else if (detected.type === 'channel') {
    const addChannelText = t('popup_addChannelVideos', 'Add Channel Videos to Notebook');
    addBtn.textContent = '';
    addBtn.append('📺 ', addChannelText);
    const channelLabel = t('popup_channel', 'Channel');
    currentUrlDiv.textContent = `📺 ${channelLabel}: ${currentTab.title.replace(' - YouTube', '')}`;
  }

  // Show parse comments button for video & Shorts pages
  if (youtubePageType === 'video' || youtubePageType === 'playlist_video') {
    updateParseButtonState();
  }
}

function syncActionButtons() {
  const hasVal = Boolean(notebookSelect && notebookSelect.value);
  const busy = isOperationBusy || isParseActive;
  if (addBtn) addBtn.disabled = busy || !hasVal;
  if (addPdfBtn) addPdfBtn.disabled = busy || !hasVal;
  if (youtubePageType === 'video' || youtubePageType === 'playlist_video') {
    updateParseButtonState();
  }
}

function resetSearchInput(disabled) {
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

// Reconcile the saved account index with the current account list.
// Indexes saved before the authuser fix came from a filtered list, so they can
// point at a different account now — the email is the source of truth.
async function resolveSelectedAccount(accountList) {
  const storage = await chrome.storage.sync.get([
    'selectedAccount',
    'selected_account',
    'selectedAccountEmail'
  ]);
  const savedIndex = window.NotebookLMRPC
    ? NotebookLMRPC.resolveSelectedAccountIndex(storage)
    : (storage.selectedAccount ?? storage.selected_account ?? 0);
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

// Load Google accounts
async function loadAccounts() {
  try {
    const response = await sendMessage({ cmd: 'list-accounts' });
    accounts = response.accounts || [];

    // Get saved account
    const selectedAccount = await resolveSelectedAccount(accounts);
    selectedAccountIndex = selectedAccount;

    // Populate account selector
    accountSelect.textContent = '';

    if (accounts.length > 0) {
      accounts.forEach((acc, index) => {
        const option = document.createElement('option');
        option.value = acc.index !== undefined ? acc.index : index;
        option.textContent = acc.email || acc.name || `Account ${index + 1}`;
        if ((acc.index !== undefined ? acc.index : index) === selectedAccount) {
          option.selected = true;
        }
        accountSelect.appendChild(option);
      });
    } else {
      // No accounts found - show single default option
      const option = document.createElement('option');
      option.value = 0;
      option.textContent = 'Default';
      accountSelect.appendChild(option);
    }
  } catch (error) {
    console.error('Error loading accounts:', error);
  }
}

// Load notebooks list
async function loadNotebooks() {
  try {
    const loadingText = t('popup_loadingNotebooks', 'Loading notebooks...');
    showStatus('loading', loadingText);

    const response = await sendMessage({ cmd: 'list-notebooks' });

    if (response.error) {
      notebooks = [];
      resetSearchInput(true);
      showStatus('error', response.error);
      const loginText = t('popup_loginRequired', 'Login to NotebookLM first');
      notebookSelect.textContent = '';
      const loginOption = document.createElement('option');
      loginOption.value = '';
      loginOption.textContent = loginText;
      notebookSelect.appendChild(loginOption);
      syncActionButtons();
      return;
    }

    notebooks = response.notebooks || [];
    hideStatus();

    // Get last used notebook
    const storage = await chrome.storage.sync.get(['lastNotebook']);
    const lastNotebook = storage.lastNotebook;

    // Populate notebook selector
    notebookSelect.textContent = '';

    if (notebooks.length === 0) {
      resetSearchInput(true);
      const noNotebooksText = t('popup_noNotebooks', 'No notebooks found');
      const emptyOption = document.createElement('option');
      emptyOption.value = '';
      emptyOption.textContent = noNotebooksText;
      notebookSelect.appendChild(emptyOption);
      syncActionButtons();
    } else if (notebookPicker) {
      if (notebookSearch) notebookSearch.disabled = false;
      notebookPicker.refresh(lastNotebook);
      syncActionButtons();
    } else {
      if (notebookSearch) notebookSearch.disabled = false;
      const sourcesText = t('common_sources', 'sources');
      notebooks.forEach(nb => {
        const option = document.createElement('option');
        option.value = nb.id;
        option.textContent = `${nb.emoji} ${nb.name} (${nb.sources} ${sourcesText})`;
        if (nb.id === lastNotebook) {
          option.selected = true;
        }
        notebookSelect.appendChild(option);
      });
      syncActionButtons();
    }

    // Hide PDF button for restricted pages (including www/bare/mobile YouTube & youtu.be)
    if (currentTab && currentTab.url) {
      const url = currentTab.url;
      let isYouTubeHost = false;
      try {
        const host = new URL(url).hostname.toLowerCase();
        isYouTubeHost =
          host === 'www.youtube.com' ||
          host === 'youtube.com' ||
          host === 'm.youtube.com' ||
          host === 'youtu.be';
      } catch (e) {
        // ignore invalid URL
      }
      if (
        url.startsWith('chrome://') ||
        url.startsWith('chrome-extension://') ||
        url.startsWith('about:') ||
        isYouTubeHost
      ) {
        addPdfBtn.classList.add('hidden');
      }
    }

    // Update parse button after notebooks are loaded
    if (youtubePageType === 'video' || youtubePageType === 'playlist_video') {
      updateParseButtonState();
    }
  } catch (error) {
    console.error('Error loading notebooks:', error);
    notebooks = [];
    resetSearchInput(true);
    const errorText = t('popup_error', 'Failed to load notebooks');
    notebookSelect.textContent = '';
    const errOption = document.createElement('option');
    errOption.value = '';
    errOption.disabled = true;
    errOption.textContent = errorText;
    notebookSelect.appendChild(errOption);
    notebookSelect.value = '';
    showStatus('error', errorText);
    syncActionButtons();
  }
}

// Handle add to notebook
async function handleAddToNotebook() {
  const notebookId = notebookSelect.value;
  if (!notebookId || !currentTab || isOperationBusy || isParseActive) return;

  try {
    isOperationBusy = true;
    syncActionButtons();

    // For YouTube playlists/channels, we need to get video URLs from content script
    if (youtubePageType === 'playlist' || youtubePageType === 'playlist_video' || youtubePageType === 'channel') {
      const typeLabel = youtubePageType === 'channel' ? t('popup_channel', 'channel') : t('popup_playlist', 'playlist');
      const extractingText = t('popup_extractingVideos', 'Extracting videos from');
      showStatus('loading', `${extractingText} ${typeLabel}...`);

      // Request video URLs from content script
      const videoUrls = await getYouTubeVideoUrls();

      if (!videoUrls || videoUrls.length === 0) {
        const noVideosText = t('popup_noVideosFound', 'No videos found. Try scrolling down to load more videos, then try again.');
        showStatus('error', noVideosText);
        return;
      }

      const addingText = t('popup_addingVideos', 'Adding videos to notebook...');
      showStatus('loading', `${addingText} (${videoUrls.length})`);

      // Add all videos to notebook
      const response = await sendMessage({
        cmd: 'add-sources',
        notebookId: notebookId,
        urls: videoUrls
      });

      if (response.error) {
        showStatus('error', response.error);
      } else {
        await chrome.storage.sync.set({ lastNotebook: notebookId });
        await recordImportSuccess();
        const notebook = notebooks.find(n => n.id === notebookId);
        if (notebook) {
          showSuccessWithActions(notebook, videoUrls.length);
        } else {
          const videosAddedText = t('popup_videosAdded', 'videos added!');
          showStatus('success', `✓ ${videoUrls.length} ${videosAddedText}`);
        }
        maybeShowReviewPrompt();
      }
    } else {
      // Single URL (video or regular page)
      if (youtubePageType === 'video') {
        await ensureNonWwwYouTubePermission(currentTab.url);
      }
      const loadingText = t('popup_loading', 'Adding to notebook...');
      showStatus('loading', loadingText);

      const response = await sendMessage({
        cmd: 'add-source',
        notebookId: notebookId,
        url: currentTab.url,
        tabId: currentTab.id
      });

      if (response.error) {
        showStatus('error', response.error);
      } else {
        await chrome.storage.sync.set({ lastNotebook: notebookId });
        await recordImportSuccess();
        const notebook = notebooks.find(n => n.id === notebookId);
        if (notebook) {
          showSuccessWithActions(notebook);
        } else {
          const successText = t('popup_success', 'Added successfully!');
          showStatus('success', `✓ ${successText}`);
        }
        maybeShowReviewPrompt();
      }
    }
  } catch (error) {
    const errorText = t('popup_error', 'Failed to add to notebook');
    showStatus('error', errorText);
  } finally {
    isOperationBusy = false;
    syncActionButtons();
  }
}

// Handle add as PDF
async function handleAddAsPdf() {
  const notebookId = notebookSelect.value;
  if (!notebookId || !currentTab || isOperationBusy || isParseActive) return;

  try {
    isOperationBusy = true;
    syncActionButtons();
    showStatus('loading', t('popup_capturingPdf', 'Capturing page as PDF...'));

    const response = await sendMessage({
      cmd: 'add-as-pdf',
      notebookId: notebookId,
      tabId: currentTab.id,
      title: currentTab.title || 'page'
    });

    if (response.error) {
      showStatus('error', t('popup_pdfError', 'Cannot capture this page as PDF'));
    } else {
      await chrome.storage.sync.set({ lastNotebook: notebookId });
      await recordImportSuccess();
      const notebook = notebooks.find(n => n.id === notebookId);
      if (notebook) {
        showSuccessWithActions(notebook);
      } else {
        showStatus('success', `✓ ${t('popup_pdfSuccess', 'Page added as PDF!')}`);
      }
      maybeShowReviewPrompt();
    }
  } catch (error) {
    showStatus('error', t('popup_pdfError', 'Cannot capture this page as PDF'));
  } finally {
    isOperationBusy = false;
    syncActionButtons();
  }
}

// Get YouTube video URLs from content script
async function getYouTubeVideoUrls() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

    // Use scripting API to extract URLs directly from the page
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: extractYouTubeUrls,
      args: [youtubePageType]
    });

    return results[0]?.result || [];
  } catch (error) {
    console.error('Error getting video URLs:', error);
    return [];
  }
}

// Function to be injected into YouTube page to extract video URLs
function extractYouTubeUrls(pageType) {
  const urls = [];

  if (pageType === 'playlist') {
    // Dedicated playlist page - videos are in the main content
    const videos = document.querySelectorAll('ytd-playlist-video-renderer a#video-title');
    videos.forEach(video => {
      const href = video.getAttribute('href');
      if (href) {
        const url = new URL(href, 'https://www.youtube.com');
        url.searchParams.delete('list');
        url.searchParams.delete('index');
        urls.push(url.toString());
      }
    });
  } else if (pageType === 'playlist_video') {
    // Watching a video from playlist - playlist is in the sidebar panel
    // Try multiple selectors for different YouTube layouts
    const selectors = [
      // New YouTube layout - playlist panel
      'ytd-playlist-panel-renderer ytd-playlist-panel-video-renderer a#wc-endpoint',
      'ytd-playlist-panel-renderer a#video-title',
      // Alternative selectors
      '#playlist-items ytd-playlist-panel-video-renderer a',
      'ytd-watch-flexy ytd-playlist-panel-video-renderer a#wc-endpoint'
    ];

    for (const selector of selectors) {
      const videos = document.querySelectorAll(selector);
      if (videos.length > 0) {
        videos.forEach(video => {
          const href = video.getAttribute('href');
          if (href && href.includes('/watch')) {
            const url = new URL(href, 'https://www.youtube.com');
            url.searchParams.delete('list');
            url.searchParams.delete('index');
            url.searchParams.delete('pp');
            urls.push(url.toString());
          }
        });
        break; // Found videos, stop trying other selectors
      }
    }

    // If no videos found in sidebar, try the mini-playlist
    if (urls.length === 0) {
      const miniPlaylist = document.querySelectorAll('#items ytd-playlist-panel-video-renderer a');
      miniPlaylist.forEach(video => {
        const href = video.getAttribute('href');
        if (href && href.includes('/watch')) {
          const url = new URL(href, 'https://www.youtube.com');
          url.searchParams.delete('list');
          url.searchParams.delete('index');
          urls.push(url.toString());
        }
      });
    }
  } else if (pageType === 'channel') {
    // Get videos from channel page. YouTube DOM evolves — try new layout first,
    // fall back to legacy selectors if present.
    const videos = document.querySelectorAll(
      'ytd-rich-item-renderer h3 a[href*="/watch"], ' +
      'ytd-rich-grid-media a#video-title-link, ' +
      'ytd-grid-video-renderer a#video-title'
    );
    videos.forEach(video => {
      const href = video.getAttribute('href');
      if (href && href.includes('/watch')) {
        const url = new URL(href, 'https://www.youtube.com');
        const videoId = url.searchParams.get('v');
        if (videoId) {
          urls.push(`https://www.youtube.com/watch?v=${videoId}`);
        }
      }
    });
  }

  // Remove duplicates and limit to 50
  return [...new Set(urls)].slice(0, 50);
}

function buildNotebookUrl(notebookId, authuser = null) {
  const base = `https://notebook.google.com/notebook/${notebookId}`;
  const resolvedAuthuser = typeof authuser === 'number' ? authuser : selectedAccountIndex;
  return resolvedAuthuser > 0 ? `${base}?authuser=${resolvedAuthuser}` : base;
}

// Show success message with action buttons
function showSuccessWithActions(
  notebook,
  videoCount = null,
  commentCount = null,
  videoTitle = null,
  totalComments = 0,
  authuser = null
) {
  const notebookUrl = buildNotebookUrl(notebook.id, authuser);
  const addedToText = t('popup_addedTo', 'Added to');
  const openNotebookText = t('popup_openNotebook', 'Open Notebook');

  releasePendingReviewConfirm();
  statusDiv.className = 'status success';
  statusDiv.textContent = '';

  const messageDiv = document.createElement('div');
  if (commentCount) {
    messageDiv.textContent = `✓ ${commentCount} ${t('comments_commentsParsed', 'comments added to')} "${notebook.emoji} ${notebook.name}"`;
  } else {
    messageDiv.textContent = `✓ ${addedToText} "${notebook.emoji} ${notebook.name}"`;
  }

  statusDiv.appendChild(messageDiv);


  const actionsDiv = document.createElement('div');
  actionsDiv.className = 'success-actions';

  const openBtn = document.createElement('button');
  openBtn.className = 'btn btn-secondary';
  openBtn.textContent = openNotebookText;
  openBtn.addEventListener('click', () => {
    chrome.tabs.create({ url: notebookUrl });
  });

  actionsDiv.appendChild(openBtn);
  statusDiv.appendChild(actionsDiv);
}

// Count successful imports for the review prompt (serialized via background controller)
async function recordImportSuccess() {
  try {
    await sendMessage({ cmd: 'review-prompt-record' });
  } catch (_) {
    // Non-fatal: review counter errors must never break an import
  }
}

// Ask for a Chrome Web Store review after 5 successful imports (non-nagging, max 2 shows, 14-day cooldown)
async function maybeShowReviewPrompt() {
  if (typeof ReviewPrompt === 'undefined' || !ReviewPrompt) return;
  if (isReviewPromptInFlight || isPopupClosing) return;
  if (!statusDiv || !statusDiv.classList.contains('success') || statusDiv.querySelector('.review-prompt')) return;

  isReviewPromptInFlight = true;
  let guardPort = null;
  let guardId = null;
  try {
    if (chrome.runtime && typeof chrome.runtime.connect === 'function') {
      guardId = `rp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      try {
        guardPort = chrome.runtime.connect({ name: `review-prompt-guard:${guardId}` });
      } catch (_) {
        guardPort = null;
        guardId = null;
      }
    }

    const claim = await sendMessage({ cmd: 'review-prompt-claim', guardId });
    if (!claim || !claim.show) {
      if (guardPort) {
        try { guardPort.disconnect(); } catch (_) {}
      }
      return;
    }

    // The popup closed or success message was replaced while claiming in background
    if (isPopupClosing || !statusDiv.classList.contains('success') || statusDiv.querySelector('.review-prompt')) {
      if (guardPort) {
        try { guardPort.disconnect(); } catch (_) {}
      }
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
    textDiv.textContent = t('review_prompt', 'Enjoying the extension? A review helps others find it.');

    const actionsDiv = document.createElement('div');
    actionsDiv.className = 'review-prompt-actions';

    const rateBtn = document.createElement('button');
    rateBtn.className = 'btn btn-secondary';
    rateBtn.textContent = t('review_rate', 'Rate it ★');
    rateBtn.addEventListener('click', async () => {
      clearPendingReviewConfirm({ confirm: true });
      promptDiv.remove();
      try {
        await sendMessage({ cmd: 'review-prompt-rate' });
      } catch (_) {
        // Non-fatal
      }
      chrome.tabs.create({ url: ReviewPrompt.REVIEWS_URL });
    });

    const laterBtn = document.createElement('button');
    laterBtn.className = 'review-later';
    laterBtn.textContent = t('review_later', 'Not now');
    laterBtn.addEventListener('click', async () => {
      clearPendingReviewConfirm({ confirm: true });
      promptDiv.remove();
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

    // Only count the show if the user actually keeps the popup open long enough to see it
    clearPendingReviewConfirm({ confirm: true });
    pendingReviewConfirm = {
      claimedAt: claim.claimedAt,
      previousState: claim.previousState,
      guardPort,
      timerId: setTimeout(() => {
        clearPendingReviewConfirm({ confirm: true });
      }, REVIEW_PROMPT_MIN_VISIBLE_MS)
    };
  } catch (_) {
    if (guardPort) {
      try { guardPort.disconnect(); } catch (__) {}
    }
    // Non-fatal: messaging/storage errors must never break the popup
  } finally {
    isReviewPromptInFlight = false;
  }
}

// Show new notebook modal
function showNewNotebookModal() {
  newNotebookModal.classList.remove('hidden');
  newNotebookInput.value = currentTab?.title || '';
  newNotebookInput.focus();
  newNotebookInput.select();
}

// Hide new notebook modal
function hideNewNotebookModal() {
  newNotebookModal.classList.add('hidden');
  newNotebookInput.value = '';
}

// Handle create notebook
async function handleCreateNotebook() {
  const name = newNotebookInput.value.trim();
  if (!name) {
    newNotebookInput.focus();
    return;
  }

  try {
    modalCreate.disabled = true;
    const creatingText = t('popup_loading', 'Creating...');
    modalCreate.textContent = creatingText;

    // Determine emoji based on URL
    const isYouTube =
      Boolean(window.NotebookLMRPC && currentTab?.url && NotebookLMRPC.detectYouTubePage(currentTab.url)) ||
      Boolean(currentTab?.url?.includes('youtube.com'));
    const emoji = isYouTube ? '📺' : '📔';

    // Request non-www YouTube host permission inside the user click gesture BEFORE async RPCs
    if (isYouTube && currentTab?.url) {
      await ensureNonWwwYouTubePermission(currentTab.url);
    }

    // Create notebook
    const createResponse = await sendMessage({
      cmd: 'create-notebook',
      title: name,
      emoji: emoji
    });

    if (createResponse.error) {
      showStatus('error', createResponse.error);
      return;
    }

    const notebook = createResponse.notebook;

    // Add current page to new notebook
    let addFailed = false;
    if (currentTab?.url) {
      const addResponse = await sendMessage({
        cmd: 'add-source',
        notebookId: notebook.id,
        url: currentTab.url,
        tabId: currentTab.id
      });
      addFailed = !!addResponse?.error;
    }

    // Save as last notebook
    await chrome.storage.sync.set({ lastNotebook: notebook.id });

    hideNewNotebookModal();

    // Reload notebooks
    if (notebookPicker) notebookPicker.clear();
    await loadNotebooks();

    // Select new notebook
    notebookSelect.value = notebook.id;

    // Status last: loadNotebooks() starts with its own 'loading' status
    if (addFailed) {
      // The notebook exists, only the source failed — report the partial result
      showStatus('error', t('popup_createdAddFailed', 'Notebook created, but adding the page failed'));
    } else {
      const successText = t('popup_success', 'Created and added!');
      showStatus('success', `✓ ${successText}`);
      await recordImportSuccess();
      maybeShowReviewPrompt();
    }

  } catch (error) {
    const errorText = t('popup_error', 'Failed to create notebook');
    showStatus('error', errorText);
  } finally {
    modalCreate.disabled = false;
    const createAndAddText = t('popup_createAndAdd', 'Create & Add');
    modalCreate.textContent = createAndAddText;
  }
}

// Handle account change
async function handleAccountChange() {
  const account = parseInt(accountSelect.value, 10) || 0;
  selectedAccountIndex = account;
  // Store the email alongside the index so a shifted index can be repaired later
  const selected = accounts.find(acc => acc.index === account);
  await chrome.storage.sync.set({
    selectedAccount: account,
    selectedAccountEmail: selected ? selected.email : null
  });

  // Reload notebooks with new account
  await loadNotebooks();
}

// Handle notebook selection change
async function handleNotebookChange() {
  const notebookId = notebookSelect.value;
  if (notebookId) {
    await chrome.storage.sync.set({ lastNotebook: notebookId });
  }
  syncActionButtons();
}

// Open selected notebook in new tab
function handleOpenNotebook() {
  const notebookId = notebookSelect.value;
  if (notebookId) {
    chrome.tabs.create({ url: buildNotebookUrl(notebookId) });
  }
}

// Open bulk import page
function openBulkImport() {
  chrome.tabs.create({
    url: chrome.runtime.getURL('app/app.html')
  });
}

// Open tabs import page
function openTabsImport() {
  chrome.tabs.create({
    url: chrome.runtime.getURL('app/app.html#tabs')
  });
}

// Grab every link from the active page and hand them to the bulk import page
async function handleGrabLinks() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const url = tab?.url || '';

  if (!url.startsWith('http://') && !url.startsWith('https://')) {
    showStatus('error', t('popup_pageNotSupported', 'This page is not supported'));
    return;
  }

  // Ask only for this site, not for every host
  const origin = new URL(url).origin;
  let granted;
  try {
    granted = await chrome.permissions.request({ origins: [`${origin}/*`] });
  } catch (e) {
    showStatus('error', t('popup_pageNotSupported', 'This page is not supported'));
    return;
  }
  if (!granted) return;

  try {
    grabLinksBtn.disabled = true;

    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: extractPageLinks
    });
    const links = results[0]?.result || [];

    if (links.length === 0) {
      showStatus('error', t('popup_noLinksFound', 'No links found on this page'));
      return;
    }

    await chrome.storage.local.set({ pendingLinks: links });
    chrome.tabs.create({
      url: chrome.runtime.getURL('app/app.html')
    });
  } catch (error) {
    showStatus('error', t('popup_pageNotSupported', 'This page is not supported'));
  } finally {
    grabLinksBtn.disabled = false;
  }
}

// Function to be injected into the page to collect its links
function extractPageLinks() {
  const pageUrl = location.href.split('#')[0];
  const links = new Set();

  document.querySelectorAll('a[href]').forEach(a => {
    const href = a.href;
    if (!href.startsWith('http://') && !href.startsWith('https://')) return;
    // Skip anchors pointing back at this same page
    if (href.split('#')[0] === pageUrl) return;
    links.add(href);
  });

  return [...links];
}

// Show status message
function showStatus(type, message) {
  releasePendingReviewConfirm();
  statusDiv.className = `status ${type}`;

  statusDiv.textContent = '';
  if (type === 'loading') {
    const spinner = document.createElement('div');
    spinner.className = 'spinner';
    statusDiv.appendChild(spinner);
    statusDiv.appendChild(document.createTextNode(message));
  } else {
    statusDiv.textContent = message;
  }
}

// Hide status message
function hideStatus() {
  statusDiv.className = 'status';
  statusDiv.textContent = '';
}

// Open settings page
function openSettings() {
  chrome.tabs.create({
    url: chrome.runtime.getURL('app/app.html#settings')
  });
}

// Update parse comments button state
async function updateParseButtonState() {
  if (!isParseActive) {
    parseCommentsBtn.classList.remove('hidden');
  }
  parseCommentsBtn.disabled = isOperationBusy || isParseActive || !notebookSelect.value;
  parseCommentsBtn.title = '';
}

// Extract video ID from URL (prioritize /shorts/<id> before [?&]v=)
function extractVideoIdFromUrl(url) {
  if (!url) return null;
  if (
    typeof NotebookLMRPC !== 'undefined' &&
    NotebookLMRPC &&
    typeof NotebookLMRPC.detectYouTubePage === 'function'
  ) {
    const detected = NotebookLMRPC.detectYouTubePage(url);
    if (detected && detected.videoId) return detected.videoId;
  }
  const patterns = [
    /\/shorts\/([a-zA-Z0-9_-]{11})/,
    /[?&]v=([a-zA-Z0-9_-]{11})/,
    /youtu\.be\/([a-zA-Z0-9_-]{11})/,
    /\/embed\/([a-zA-Z0-9_-]{11})/
  ];
  for (const p of patterns) {
    const m = url.match(p);
    if (m) return m[1];
  }
  return null;
}

// Handle parse comments button click
async function handleParseComments() {
  const notebookId = notebookSelect.value;
  if (!notebookId || !currentTab || isOperationBusy || isParseActive) return;

  const videoId = extractVideoIdFromUrl(currentTab.url);
  if (!videoId) {
    showStatus('error', t('comments_notYoutubePage', 'Cannot detect video ID'));
    return;
  }

  // Request optional host permission for non-www YouTube hosts (e.g. m.youtube.com, youtube.com) inside user click gesture
  try {
    const urlObj = new URL(currentTab.url);
    if (urlObj.origin !== 'https://www.youtube.com') {
      const originPattern = `${urlObj.origin}/*`;
      const hasPermission = await chrome.permissions.contains({ origins: [originPattern] });
      if (!hasPermission) {
        const granted = await chrome.permissions.request({ origins: [originPattern] });
        if (!granted) {
          showStatus(
            'error',
            t(
              'popup_permissionDenied',
              `Permission for ${urlObj.hostname} is required to parse comments.`
            )
          );
          return;
        }
      }
    }
  } catch (e) {
    showStatus('error', e?.message || 'Permission request failed');
    return;
  }

  // Start parse
  isParseActive = true;
  activeParseNotebookId = notebookId;
  parseCommentsBtn.classList.add('hidden');
  parseProgress.classList.remove('hidden');
  parseProgressText.textContent = t('comments_loadingComments', 'Loading comments...');
  syncActionButtons();

  const response = await sendMessage({
    cmd: 'parse-comments',
    notebookId,
    videoId,
    tabId: currentTab.id
  });

  if (response.error) {
    isParseActive = false;
    activeParseNotebookId = null;
    parseProgress.classList.add('hidden');
    parseCommentsBtn.classList.remove('hidden');
    syncActionButtons();
    showStatus('error', response.error);
    return;
  }

  startProgressPolling();
}

// Poll get-parse-status every 500ms
let pollInterval = null;
function startProgressPolling() {
  if (pollInterval) clearInterval(pollInterval);
  pollInterval = setInterval(async () => {
    const status = await sendMessage({ cmd: 'get-parse-status' });
    updateParseUI(status);
  }, 500);
}

function stopProgressPolling() {
  if (pollInterval) {
    clearInterval(pollInterval);
    pollInterval = null;
  }
}

// Update parse UI based on status
function updateParseUI(status) {
  const phase = status.progress?.phase;

  if (phase === 'fetching') {
    const fetched = status.progress.fetched || 0;
    const total = status.progress.total;
    const totalStr = total ? ` / ~${total}` : '';
    parseProgressText.textContent = `${t('comments_loadingComments', 'Loading comments...')} (${fetched}${totalStr})`;
  } else if (phase === 'fetching_replies') {
    const fetched = status.progress.fetched || 0;
    parseProgressText.textContent = `${t('comments_loadingReplies', 'Loading replies...')} (${fetched} ${t('comments_commentsLoaded', 'comments')})`;
  } else if (phase === 'formatting') {
    parseProgressText.textContent = t('comments_formatting', 'Formatting...');
  } else if (phase === 'sending') {
    parseProgressText.textContent = t('comments_sending', 'Sending to NotebookLM...');
  } else if (phase === 'done') {
    stopProgressPolling();
    isParseActive = false;
    parseProgress.classList.add('hidden');
    parseCommentsBtn.classList.remove('hidden');
    syncActionButtons();
    const count = status.result?.commentCount || 0;
    const totalComments = status.result?.totalComments || 0;
    const videoTitle = status.result?.videoTitle || '';
    const targetNotebookId = status.notebookId || activeParseNotebookId || notebookSelect.value;
    activeParseNotebookId = null;
    const parseAuthuser = status.authuser ?? selectedAccountIndex;
    const notebook =
      notebooks.find(n => n.id === targetNotebookId) ||
      (targetNotebookId ? { id: targetNotebookId, emoji: '📔', name: targetNotebookId } : null);
    if (notebook) {
      showSuccessWithActions(notebook, null, count, videoTitle, totalComments, parseAuthuser);
    } else {
      showStatus('success', `✓ ${count} comments parsed`);
    }
    recordImportSuccess().then(maybeShowReviewPrompt);
  } else if (phase === 'error') {
    stopProgressPolling();
    isParseActive = false;
    activeParseNotebookId = null;
    parseProgress.classList.add('hidden');
    parseCommentsBtn.classList.remove('hidden');
    syncActionButtons();
    showStatus('error', mapParseError(status.error?.code, status.error?.message));
  } else if (phase === 'cancelled') {
    stopProgressPolling();
    isParseActive = false;
    activeParseNotebookId = null;
    parseProgress.classList.add('hidden');
    parseCommentsBtn.classList.remove('hidden');
    syncActionButtons();
    showStatus('error', t('comments_cancelled', 'Parsing cancelled'));
  }
}

// Map error codes to user-friendly messages
function mapParseError(code, message) {
  const map = {
    COMMENTS_DISABLED: t('comments_commentsDisabled', 'Comments are disabled for this video'),
    VIDEO_NOT_FOUND: t('comments_videoNotFound', 'Video not found'),
    INVALID_REQUEST: t('comments_invalidRequest', 'Invalid request'),
    NETWORK_ERROR: t('comments_networkError', 'Network error. Check your connection.'),
    INTERRUPTED: t('comments_interrupted', 'Parsing was interrupted. Please try again.')
  };
  return map[code] || message || t('popup_error', 'Error');
}

// Handle cancel parse
async function handleCancelParse() {
  await sendMessage({ cmd: 'cancel-parse' });
  stopProgressPolling();
  isParseActive = false;
  activeParseNotebookId = null;
  parseProgress.classList.add('hidden');
  parseCommentsBtn.classList.remove('hidden');
  syncActionButtons();
  showStatus('error', t('comments_cancelled', 'Parsing cancelled'));
}

// Check if parse is active (e.g., popup reopened)
async function checkActiveParse() {
  try {
    const status = await sendMessage({ cmd: 'get-parse-status' });
    if (status.active || (status.progress?.phase && !['idle', 'done', 'error', 'cancelled'].includes(status.progress.phase))) {
      isParseActive = true;
      if (status.notebookId) activeParseNotebookId = status.notebookId;
      parseCommentsBtn.classList.add('hidden');
      parseProgress.classList.remove('hidden');
      syncActionButtons();
      startProgressPolling();
      updateParseUI(status);
    } else if (status.error?.code === 'INTERRUPTED') {
      // Job died with the service worker while the popup was closed
      updateParseUI(status);
    }
  } catch (e) {
    // Ignore
  }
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

// Listen for theme changes from settings
chrome.storage.onChanged.addListener((changes, namespace) => {
  if (namespace === 'sync' && changes.theme) {
    const theme = changes.theme.newValue || 'light';
    if (theme === 'dark') {
      document.documentElement.setAttribute('data-theme', 'dark');
    } else {
      document.documentElement.removeAttribute('data-theme');
    }
  }
});
