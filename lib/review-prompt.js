// Non-nagging Chrome Web Store review prompt state machine
// Dual-environment UMD-style export (Browser, MV3 Service Worker, Node.js)

const ReviewPrompt = (() => {
  const MIN_SUCCESS_COUNT = 5;
  const COOLDOWN_MS = 14 * 24 * 60 * 60 * 1000;
  const MAX_SHOWS = 2;
  const REVIEWS_URL = 'https://chromewebstore.google.com/detail/pdkgjccfmjghjelcogecndopngnjhope/reviews?utm_source=extension&utm_medium=review_prompt';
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

  function createController(storageLocal) {
    let queue = Promise.resolve();

    function enqueue(task) {
      const run = queue.then(task, task);
      queue = run.catch(() => {});
      return run;
    }

    return {
      recordSuccess() {
        return enqueue(() => recordSuccess(storageLocal));
      },

      claimShow(now = Date.now()) {
        return enqueue(async () => {
          if (!storageLocal || typeof storageLocal.get !== 'function' || typeof storageLocal.set !== 'function') {
            return { show: false };
          }
          const state = (await storageLocal.get(STORAGE_KEYS)) || {};
          if (!shouldShow(state, now)) {
            return { show: false };
          }
          const previousState = { ...state };
          const shownUpdate = nextStateOnShow(state, now);
          await storageLocal.set(shownUpdate);
          return {
            show: true,
            claimedAt: now,
            previousState,
            postShowState: { ...state, ...shownUpdate }
          };
        });
      },

      releaseShow(claimedAt, previousState) {
        return enqueue(async () => {
          if (
            !storageLocal ||
            typeof storageLocal.get !== 'function' ||
            typeof storageLocal.set !== 'function' ||
            typeof claimedAt !== 'number' ||
            !Number.isFinite(claimedAt) ||
            !previousState ||
            typeof previousState !== 'object'
          ) {
            return { released: false };
          }

          const current = (await storageLocal.get(STORAGE_KEYS)) || {};
          if (current.reviewPromptLastShownAt !== claimedAt) {
            return { released: false };
          }
          // Do not roll back if user already rated or dismissed after claim
          if (
            Number(current.reviewPromptLastAskAt || 0) >= claimedAt ||
            current.reviewPromptLastAskAt !== previousState.reviewPromptLastAskAt ||
            current.reviewPromptAsks !== previousState.reviewPromptAsks ||
            (current.reviewPromptState === 'done' && Number(current.reviewPromptShownCount || 0) < MAX_SHOWS)
          ) {
            return { released: false };
          }

          const toSet = {};
          const keysToRemove = [];
          for (const key of STORAGE_KEYS) {
            if (Object.prototype.hasOwnProperty.call(previousState, key) && previousState[key] !== undefined) {
              toSet[key] = previousState[key];
            } else {
              keysToRemove.push(key);
            }
          }
          // Preserve any concurrent recordSuccess() increments recorded after claimShow()
          const extraSuccesses = Math.max(0, Number(current.importSuccessCount || 0));
          if (extraSuccesses > 0) {
            toSet.importSuccessCount = Math.max(0, Number(previousState.importSuccessCount || 0)) + extraSuccesses;
            const idx = keysToRemove.indexOf('importSuccessCount');
            if (idx !== -1) keysToRemove.splice(idx, 1);
          }

          if (typeof storageLocal.remove === 'function') {
            if (Object.keys(toSet).length > 0) {
              await storageLocal.set(toSet);
            }
            if (keysToRemove.length > 0) {
              await storageLocal.remove(keysToRemove);
            }
          } else {
            const combined = { ...toSet };
            for (const key of keysToRemove) {
              combined[key] = undefined;
            }
            if (Object.keys(combined).length > 0) {
              await storageLocal.set(combined);
            }
          }

          return { released: true };
        });
      },

      markRated(now = Date.now()) {
        return enqueue(async () => {
          if (!storageLocal || typeof storageLocal.set !== 'function') {
            return { ok: false };
          }
          await storageLocal.set(nextStateOnRate(now));
          return { ok: true };
        });
      },

      markDismissed(now = Date.now()) {
        return enqueue(async () => {
          if (!storageLocal || typeof storageLocal.get !== 'function' || typeof storageLocal.set !== 'function') {
            return { ok: false };
          }
          const state = (await storageLocal.get(STORAGE_KEYS)) || {};
          if (state.reviewPromptState === 'done') {
            return { ok: true, alreadyDone: true };
          }
          await storageLocal.set(nextStateOnDismiss(state, now));
          return { ok: true };
        });
      }
    };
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
    recordSuccess,
    createController
  };
})();

if (typeof globalThis !== 'undefined') globalThis.ReviewPrompt = ReviewPrompt;
if (typeof window !== 'undefined') window.ReviewPrompt = ReviewPrompt;
if (typeof module !== 'undefined' && module.exports) module.exports = ReviewPrompt;
