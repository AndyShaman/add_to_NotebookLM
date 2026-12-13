// Non-nagging Chrome Web Store review prompt state machine
// Dual-environment UMD-style export (Browser, MV3 Service Worker, Node.js)

const ReviewPrompt = (() => {
  const MIN_SUCCESS_COUNT = 5;
  const COOLDOWN_MS = 14 * 24 * 60 * 60 * 1000;
  const MAX_SHOWS = 2;
  const REVIEWS_URL = 'https://chromewebstore.google.com/detail/pdkgjccfmjghjelcogecndopngnjhope/reviews';
  const STORAGE_KEYS = [
    'importSuccessCount',
    'reviewPromptState',
    'reviewPromptAsks',
    'reviewPromptLastAskAt',
    'reviewPromptShownCount',
    'reviewPromptLastShownAt'
  ];

  function shouldShow(state, now = Date.now()) {
    if (!state || typeof state !== 'object') return false;
    if (state.reviewPromptState === 'done') return false;

    const shows = Math.max(
      Number(state.reviewPromptShownCount) || 0,
      Number(state.reviewPromptAsks) || 0
    );
    if (shows >= MAX_SHOWS) return false;

    if ((Number(state.importSuccessCount) || 0) < MIN_SUCCESS_COUNT) return false;

    const lastAt = Math.max(
      Number(state.reviewPromptLastShownAt) || 0,
      Number(state.reviewPromptLastAskAt) || 0
    );
    if (lastAt > 0 && now - lastAt < COOLDOWN_MS) return false;

    return true;
  }

  function nextStateOnShow(state, now = Date.now()) {
    const prevShows = Math.max(
      Number(state?.reviewPromptShownCount) || 0,
      Number(state?.reviewPromptAsks) || 0
    );
    const shownCount = prevShows + 1;
    const next = {
      importSuccessCount: 0,
      reviewPromptShownCount: shownCount,
      reviewPromptLastShownAt: now
    };
    if (shownCount >= MAX_SHOWS) {
      next.reviewPromptState = 'done';
    }
    return next;
  }

  function nextStateOnRate(now = Date.now()) {
    return {
      reviewPromptState: 'done',
      reviewPromptLastAskAt: now,
      importSuccessCount: 0
    };
  }

  function nextStateOnDismiss(state, now = Date.now()) {
    const prevAsks = Number(state?.reviewPromptAsks) || 0;
    const prevShows = Number(state?.reviewPromptShownCount) || 0;
    const asks = Math.max(prevAsks + 1, prevShows);
    const next = {
      importSuccessCount: 0,
      reviewPromptAsks: asks,
      reviewPromptLastAskAt: now
    };
    if (asks >= MAX_SHOWS) {
      next.reviewPromptState = 'done';
    }
    return next;
  }

  async function recordSuccess(storageLocal) {
    if (!storageLocal || typeof storageLocal.get !== 'function' || typeof storageLocal.set !== 'function') {
      return;
    }
    const state = await storageLocal.get([
      'importSuccessCount',
      'reviewPromptState',
      'reviewPromptShownCount',
      'reviewPromptAsks'
    ]);
    if (state?.reviewPromptState === 'done') return;

    const shows = Math.max(
      Number(state?.reviewPromptShownCount) || 0,
      Number(state?.reviewPromptAsks) || 0
    );
    if (shows >= MAX_SHOWS) return;

    await storageLocal.set({
      importSuccessCount: (Number(state?.importSuccessCount) || 0) + 1
    });
  }

  return {
    MIN_SUCCESS_COUNT,
    COOLDOWN_MS,
    MAX_SHOWS,
    REVIEWS_URL,
    STORAGE_KEYS,
    shouldShow,
    nextStateOnShow,
    nextStateOnRate,
    nextStateOnDismiss,
    recordSuccess
  };
})();

if (typeof globalThis !== 'undefined') globalThis.ReviewPrompt = ReviewPrompt;
if (typeof window !== 'undefined') window.ReviewPrompt = ReviewPrompt;
if (typeof module !== 'undefined' && module.exports) module.exports = ReviewPrompt;
