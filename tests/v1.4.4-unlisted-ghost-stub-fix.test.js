const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');

function readText(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

function readJson(relPath) {
  return JSON.parse(readText(relPath));
}

function loadModule(relPath) {
  const fullPath = path.join(ROOT, relPath);
  delete require.cache[require.resolve(fullPath)];
  return require(fullPath);
}

function makeWrbResponse(rpcId, innerObj) {
  const frame = [['wrb.fr', rpcId, JSON.stringify(innerObj), null, null, null, 'generic']];
  return `)]}'\n\n123\n${JSON.stringify(frame)}\n`;
}

function createMemoryStorage(initial = {}) {
  const store = { ...initial };
  return {
    store,
    async get(keys) {
      if (keys == null) return { ...store };
      if (typeof keys === 'string') return keys in store ? { [keys]: store[keys] } : {};
      if (Array.isArray(keys)) {
        const res = {};
        for (const k of keys) if (k in store) res[k] = store[k];
        return res;
      }
      return { ...keys, ...store };
    },
    async set(items) {
      for (const [k, v] of Object.entries(items)) {
        if (v === undefined) delete store[k];
        else store[k] = v;
      }
    },
    async remove(keys) {
      for (const k of Array.isArray(keys) ? keys : [keys]) delete store[k];
    }
  };
}

function loadBackgroundHarness({ apiOverrides = {}, transcriptOverrides = {} } = {}) {
  const bgSource = readText('background.js');
  const rpc = loadModule('lib/notebooklm-rpc.js');
  const reviewPrompt = loadModule('lib/review-prompt.js');
  const ytTranscript = loadModule('lib/youtube-transcript.js');
  const mergedTranscript = Object.assign(Object.create(ytTranscript), transcriptOverrides);

  const localStore = createMemoryStorage();
  const chromeMock = {
    runtime: {
      id: 'test-ext-id',
      getURL: p => `chrome-extension://test-ext-id/${p}`,
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
      onMessage: { addListener: () => {} },
      onConnect: { addListener: () => {} }
    },
    storage: {
      local: localStore,
      sync: { get: async () => ({ selectedAccount: 0 }), set: async () => {} },
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      onChanged: { addListener: () => {} }
    },
    contextMenus: {
      removeAll: cb => cb && cb(),
      create: () => {},
      onClicked: { addListener: () => {} }
    },
    alarms: {
      create: () => {},
      clear: async () => {},
      onAlarm: { addListener: () => {} }
    },
    tabs: {
      onUpdated: { addListener: () => {} },
      query: async () => [],
      get: async id => ({ id, url: 'https://www.youtube.com/watch?v=pTsv_GAPvUw' }),
      sendMessage: async () => {}
    },
    action: {
      setBadgeText: () => {},
      setBadgeBackgroundColor: () => {}
    },
    scripting: {
      executeScript: async () => [{ result: null }]
    }
  };

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    URL,
    URLSearchParams,
    Date,
    Math,
    Promise,
    Map,
    Set,
    WeakSet,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    JSON,
    chrome: chromeMock,
    importScripts: () => {},
    NotebookLMRPC: rpc,
    NotebookLMExport: { formatSnipeToMarkdown: () => null },
    YouTubeCommentsAPI: {},
    CommentsToMd: { format: () => [] },
    YouTubeTranscript: mergedTranscript,
    McpProtocol: {},
    McpBridgeClient: { create: () => ({ connect: () => {}, disconnect: () => {}, getStatus: () => ({}) }) },
    ReviewPrompt: reviewPrompt,
    fetch: async () => {
      throw new Error('Unexpected real fetch in unit test');
    }
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;

  vm.createContext(sandbox);
  vm.runInContext(bgSource, sandbox, { filename: 'background.js' });

  const NotebookLMAPI = vm.runInContext('NotebookLMAPI', sandbox);
  const addSource = vm.runInContext('addSource', sandbox);
  Object.assign(NotebookLMAPI, apiOverrides);

  return { sandbox, NotebookLMAPI, addSource };
}

function makeFakePanel({
  targetId = '',
  panelTag = '',
  visibility = 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN',
  boundVideoId = null,
  modernSegments = [],
  legacySegments = []
} = {}) {
  const state = {
    visibility,
    closedClicks: 0,
    modernSegments,
    legacySegments
  };
  const closeBtn = {
    click: () => {
      state.closedClicks += 1;
      state.visibility = 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN';
    }
  };
  const wrapModern = s => ({
    querySelector: sel => {
      if (sel === '.ytwTranscriptSegmentViewModelTimestamp') return { textContent: s.ts };
      if (sel === 'span.ytAttributedStringHost' || sel === '[role="text"]') return { textContent: s.text };
      return null;
    }
  });
  const wrapLegacy = s => ({
    querySelector: sel => {
      if (sel === '.segment-timestamp') return { textContent: s.ts };
      if (sel === '.segment-text') return { textContent: s.text };
      return null;
    }
  });
  return {
    state,
    data: {
      panelIdentifier: panelTag ? { tag: panelTag } : undefined,
      videoId: boundVideoId || undefined
    },
    hidden: false,
    getAttribute: name => {
      if (name === 'target-id') return targetId;
      if (name === 'visibility') return state.visibility;
      if (name === 'aria-hidden') return null;
      return null;
    },
    querySelector: sel => {
      if (sel.includes('transcript-segment-view-model') && state.modernSegments.length > 0) {
        return wrapModern(state.modernSegments[0]);
      }
      if (sel.includes('ytd-transcript-segment-renderer') && state.legacySegments.length > 0) {
        return wrapLegacy(state.legacySegments[0]);
      }
      if (sel.includes('#visibility-button') || sel.includes('yt-icon-button')) return closeBtn;
      return null;
    },
    querySelectorAll: sel => {
      if (sel === 'transcript-segment-view-model') return state.modernSegments.map(wrapModern);
      if (sel === 'ytd-transcript-segment-renderer') return state.legacySegments.map(wrapLegacy);
      return [];
    }
  };
}

function createFakeYouTubeEnv({
  url = 'https://www.youtube.com/watch?v=newUnlist11',
  docTitle = 'Stale Page - YouTube',
  flexyPlayerResponse = null,
  initialPlayerResponse = null,
  moviePlayerResponse = null,
  shortsPlayerResponse = null,
  panels = [],
  hasExpand = true,
  hasTranscriptBtn = true,
  onTranscriptBtnClick = null
} = {}) {
  const parsedUrl = new URL(url);
  let expandClicked = false;
  let transcriptBtnClicked = false;

  const fakeWindow = {
    location: {
      pathname: parsedUrl.pathname,
      search: parsedUrl.search
    },
    ytInitialPlayerResponse: initialPlayerResponse
  };

  const expandEl = hasExpand ? { click: () => { expandClicked = true; } } : null;
  const transcriptBtnEl = hasTranscriptBtn
    ? {
        click: () => {
          transcriptBtnClicked = true;
          if (onTranscriptBtnClick) onTranscriptBtnClick(fakeWindow);
        }
      }
    : null;

  const watchFlexy = {
    data: {
      playerResponse: flexyPlayerResponse
    }
  };

  const moviePlayer = moviePlayerResponse
    ? { getPlayerResponse: () => moviePlayerResponse }
    : null;

  const shortsPlayer = shortsPlayerResponse
    ? { getPlayerResponse: () => shortsPlayerResponse }
    : null;

  const fakeDocument = {
    title: docTitle,
    getElementById: id => {
      if (id === 'movie_player') return moviePlayer;
      if (id === 'shorts-player') return shortsPlayer;
      return null;
    },
    querySelector: sel => {
      if (sel === 'ytd-watch-flexy') return watchFlexy;
      if (sel.includes('#expand')) return expandEl;
      if (sel.includes('ytd-video-description-transcript-section-renderer')) return transcriptBtnEl;
      return null;
    },
    querySelectorAll: sel => {
      if (sel === 'ytd-engagement-panel-section-list-renderer') return panels;
      return [];
    }
  };

  return {
    fakeWindow,
    fakeDocument,
    getStats: () => ({ expandClicked, transcriptBtnClicked })
  };
}

async function runWithFakeChromeScripting(env, fn) {
  const origChrome = globalThis.chrome;
  globalThis.chrome = {
    scripting: {
      executeScript: async ({ func, args }) => {
        const ctx = {
          window: env.fakeWindow,
          document: env.fakeDocument,
          URLSearchParams,
          Date,
          Promise,
          Set,
          Map,
          Array,
          Number,
          Math,
          Boolean,
          setTimeout: cb => { cb(); return 0; }
        };
        vm.createContext(ctx);
        const runner = vm.runInContext(`(${func.toString()})`, ctx);
        const result = await runner(...args);
        return [{ result }];
      }
    }
  };
  try {
    return await fn();
  } finally {
    globalThis.chrome = origChrome;
  }
}

describe('v1.4.4 direct transcript fast-path (no ghost stub created)', () => {
  const TOKENS = { at: 'token-at', bl: 'boq_bl', authuser: 0 };

  it('unlisted video uploads transcript directly without calling NotebookLMAPI.addSource or deleteSources', async () => {
    let addSourceCalls = 0;
    let deleteCalls = 0;
    let uploadedText = null;

    const { addSource } = loadBackgroundHarness({
      apiOverrides: {
        addSource: async () => {
          addSourceCalls += 1;
          throw new Error('Must NOT call addSource for unlisted video');
        },
        deleteSources: async () => {
          deleteCalls += 1;
          return { success: true, deletedCount: 1, failedCount: 0 };
        },
        addTextSource: async (nbId, text, title) => {
          uploadedText = { nbId, text, title };
          return 'ok';
        }
      },
      transcriptOverrides: {
        getVideoAccessInfo: async () => ({
          videoId: 'pTsv_GAPvUw',
          title: 'Unlisted Webinar',
          channel: 'Host',
          isPrivate: false,
          isUnlisted: true,
          isCrawlable: false,
          matchesTab: true
        }),
        extractTranscriptFromTab: async () => ({
          videoId: 'pTsv_GAPvUw',
          title: 'Unlisted Webinar',
          channel: 'Host',
          segments: [{ timestamp: '0:00', text: 'Direct transcript line' }]
        })
      }
    });

    const res = await addSource('nb-1', 'https://www.youtube.com/watch?v=pTsv_GAPvUw', TOKENS, {
      tabId: 42,
      pollIntervalMs: 1,
      maxWaitMs: 50
    });

    assert.deepEqual(JSON.parse(JSON.stringify(res)), { success: true });
    assert.equal(addSourceCalls, 0, 'unlisted video must NEVER call NotebookLMAPI.addSource');
    assert.equal(deleteCalls, 0, 'unlisted video must NEVER call deleteSources');
    assert.equal(uploadedText.title, 'Unlisted Webinar');
    assert.ok(uploadedText.text.includes('[0:00] Direct transcript line'));
  });

  it('non-crawlable video uploads transcript directly without calling NotebookLMAPI.addSource or deleteSources', async () => {
    let addSourceCalls = 0;
    let deleteCalls = 0;
    let uploadedText = null;

    const { addSource } = loadBackgroundHarness({
      apiOverrides: {
        addSource: async () => {
          addSourceCalls += 1;
          throw new Error('Must NOT call addSource for non-crawlable video');
        },
        deleteSources: async () => {
          deleteCalls += 1;
          return { success: true, deletedCount: 1, failedCount: 0 };
        },
        addTextSource: async (nbId, text, title) => {
          uploadedText = { nbId, text, title };
          return 'ok';
        }
      },
      transcriptOverrides: {
        getVideoAccessInfo: async () => ({
          videoId: 'nocrawl1234',
          title: 'Non-Crawlable Talk',
          channel: 'Channel',
          isPrivate: false,
          isUnlisted: false,
          isCrawlable: false,
          matchesTab: true
        }),
        extractTranscriptFromTab: async () => ({
          videoId: 'nocrawl1234',
          title: 'Non-Crawlable Talk',
          channel: 'Channel',
          segments: [{ timestamp: '0:01', text: 'Restricted line' }]
        })
      }
    });

    const res = await addSource('nb-1', 'https://www.youtube.com/watch?v=nocrawl1234', TOKENS, {
      tabId: 42,
      pollIntervalMs: 1,
      maxWaitMs: 50
    });

    assert.deepEqual(JSON.parse(JSON.stringify(res)), { success: true });
    assert.equal(addSourceCalls, 0, 'non-crawlable video must NEVER call NotebookLMAPI.addSource');
    assert.equal(deleteCalls, 0, 'non-crawlable video must NEVER call deleteSources');
    assert.equal(uploadedText.title, 'Non-Crawlable Talk');
    assert.ok(uploadedText.text.includes('[0:01] Restricted line'));
  });

  it('unlisted video without transcript never calls NotebookLMAPI.addSource and returns clean error', async () => {
    let addSourceCalls = 0;
    let deleteCalls = 0;

    const { addSource } = loadBackgroundHarness({
      apiOverrides: {
        addSource: async () => {
          addSourceCalls += 1;
          throw new Error('Must NOT call addSource for unlisted video');
        },
        deleteSources: async () => {
          deleteCalls += 1;
          return { success: true, deletedCount: 1, failedCount: 0 };
        }
      },
      transcriptOverrides: {
        getVideoAccessInfo: async () => ({
          videoId: 'nosubunlst1',
          title: 'Unlisted Without Subs',
          channel: 'Channel',
          isPrivate: false,
          isUnlisted: true,
          isCrawlable: false,
          matchesTab: true
        }),
        extractTranscriptFromTab: async () => ({
          segments: [],
          error: 'NO_TRANSCRIPT'
        })
      }
    });

    const res = await addSource('nb-1', 'https://www.youtube.com/watch?v=nosubunlst1', TOKENS, {
      tabId: 42,
      pollIntervalMs: 1,
      maxWaitMs: 50
    });

    assert.equal(res.error, "Couldn't add this video");
    assert.equal(addSourceCalls, 0, 'must leave zero broken stubs in NotebookLM');
    assert.equal(deleteCalls, 0);
  });
});

describe('v1.4.4 ghost-stub cleanup when NotebookLMAPI.addSource IS called', () => {
  const TOKENS = { at: 'token-at', bl: 'boq_bl', authuser: 0 };
  const PUBLIC_ACCESS = {
    videoId: 'abc12345678',
    title: 'Public Video',
    channel: 'Channel',
    isPrivate: false,
    isUnlisted: false,
    isCrawlable: true,
    matchesTab: true
  };

  function makeLiveFailureNotebook(ghostStatus = 3) {
    return {
      id: 'nb-1',
      title: 'NB',
      sources: [
        {
          id: 'ghost-1',
          title: 'https://www.youtube.com/watch?v=abc12345678',
          type: 'youtube',
          typeCode: 9,
          url: null,
          videoId: 'abc12345678',
          status: ghostStatus
        },
        {
          id: 'healthy-same',
          title: 'Healthy Copy',
          type: 'youtube',
          typeCode: 9,
          url: 'https://www.youtube.com/watch?v=abc12345678',
          videoId: 'abc12345678',
          status: 2
        },
        {
          id: 'broken-other',
          title: 'https://www.youtube.com/watch?v=other999999',
          type: 'youtube',
          typeCode: 9,
          url: null,
          videoId: 'other999999',
          status: 3
        },
        {
          id: 'text-same',
          title: 'https://www.youtube.com/watch?v=abc12345678',
          type: 'pasted_text',
          typeCode: 4,
          url: null,
          status: 3
        }
      ]
    };
  }

  it('exact live empty-payload failure deletes ONLY ghost-1 BEFORE uploading transcript', async () => {
    const events = [];
    const deletedBatches = [];

    const { addSource } = loadBackgroundHarness({
      apiOverrides: {
        addSource: async () => {
          events.push('addUrl');
          throw new Error('RPC izAoDd failed: empty payload');
        },
        getNotebook: async () => makeLiveFailureNotebook(3),
        deleteSources: async (_nb, ids) => {
          deletedBatches.push([...ids]);
          events.push(`delete:${ids.join(',')}`);
          return { success: true, deletedCount: ids.length, failedCount: 0 };
        },
        addTextSource: async () => {
          events.push('addText');
          return 'ok';
        }
      },
      transcriptOverrides: {
        getVideoAccessInfo: async () => PUBLIC_ACCESS,
        extractTranscriptFromTab: async () => ({
          videoId: 'abc12345678',
          title: 'Public Video',
          channel: 'Channel',
          segments: [{ timestamp: '0:00', text: 'Rescued transcript' }]
        })
      }
    });

    const res = await addSource('nb-1', 'https://www.youtube.com/watch?v=abc12345678', TOKENS, {
      tabId: 42,
      pollIntervalMs: 1,
      maxWaitMs: 50,
      deleteRetryDelayMs: 1
    });

    assert.deepEqual(JSON.parse(JSON.stringify(res)), { success: true });
    assert.deepEqual(events, ['addUrl', 'delete:ghost-1', 'addText']);
    assert.deepEqual(deletedBatches, [['ghost-1']]);
  });

  it('still deletes ghost-1 when izAoDd throws empty payload AND transcript extraction fails', async () => {
    const deletedBatches = [];

    const { addSource } = loadBackgroundHarness({
      apiOverrides: {
        addSource: async () => {
          throw new Error('RPC izAoDd failed: empty payload');
        },
        getNotebook: async () => makeLiveFailureNotebook(3),
        deleteSources: async (_nb, ids) => {
          deletedBatches.push([...ids]);
          return { success: true, deletedCount: ids.length, failedCount: 0 };
        }
      },
      transcriptOverrides: {
        getVideoAccessInfo: async () => PUBLIC_ACCESS,
        extractTranscriptFromTab: async () => ({ segments: [], error: 'NO_TRANSCRIPT' })
      }
    });

    const res = await addSource('nb-1', 'https://www.youtube.com/watch?v=abc12345678', TOKENS, {
      tabId: 42,
      pollIntervalMs: 1,
      maxWaitMs: 50,
      deleteRetryDelayMs: 1
    });

    assert.equal(res.error, "Couldn't add this video");
    assert.deepEqual(deletedBatches, [['ghost-1']]);
  });

  it('waits when ghost stub starts in PROCESSING (1): deletes & rescues on ERROR (3), skips delete & transcript on READY (2)', async () => {
    // Case A: PROCESSING (1) -> ERROR (3)
    const errStatuses = [1, 3];
    let errIdx = 0;
    const errEvents = [];
    const { addSource: addErr } = loadBackgroundHarness({
      apiOverrides: {
        addSource: async () => {
          errEvents.push('addUrl');
          throw new Error('RPC izAoDd failed: empty payload');
        },
        getNotebook: async () => makeLiveFailureNotebook(errStatuses[Math.min(errIdx++, errStatuses.length - 1)]),
        deleteSources: async (_nb, ids) => {
          errEvents.push(`delete:${ids.join(',')}`);
          return { success: true, deletedCount: ids.length, failedCount: 0 };
        },
        addTextSource: async () => {
          errEvents.push('addText');
          return 'ok';
        }
      },
      transcriptOverrides: {
        getVideoAccessInfo: async () => PUBLIC_ACCESS,
        extractTranscriptFromTab: async () => ({
          videoId: 'abc12345678',
          title: 'Public Video',
          channel: 'Channel',
          segments: [{ timestamp: '0:00', text: 'Recovered after wait' }]
        })
      }
    });

    const errRes = await addErr('nb-1', 'https://www.youtube.com/watch?v=abc12345678', TOKENS, {
      tabId: 42,
      pollIntervalMs: 1,
      maxWaitMs: 50,
      deleteRetryDelayMs: 1
    });
    assert.deepEqual(JSON.parse(JSON.stringify(errRes)), { success: true });
    assert.deepEqual(errEvents, ['addUrl', 'delete:ghost-1', 'addText']);

    // Case B: PROCESSING (1) -> READY (2)
    const okStatuses = [1, 2];
    let okIdx = 0;
    let deleteCalls = 0;
    let textCalls = 0;
    const { addSource: addOk } = loadBackgroundHarness({
      apiOverrides: {
        addSource: async () => {
          throw new Error('RPC izAoDd failed: empty payload');
        },
        getNotebook: async () => ({
          id: 'nb-1',
          title: 'NB',
          sources: [
            {
              id: 'settling-1',
              title: 'https://www.youtube.com/watch?v=abc12345678',
              type: 'youtube',
              typeCode: 9,
              url: null,
              videoId: 'abc12345678',
              status: okStatuses[Math.min(okIdx++, okStatuses.length - 1)]
            }
          ]
        }),
        deleteSources: async () => {
          deleteCalls += 1;
          return { success: true, deletedCount: 1, failedCount: 0 };
        },
        addTextSource: async () => {
          textCalls += 1;
          return 'ok';
        }
      },
      transcriptOverrides: {
        getVideoAccessInfo: async () => PUBLIC_ACCESS,
        extractTranscriptFromTab: async () => {
          throw new Error('Must NOT extract transcript when stub settles to READY');
        }
      }
    });

    const okRes = await addOk('nb-1', 'https://www.youtube.com/watch?v=abc12345678', TOKENS, {
      tabId: 42,
      pollIntervalMs: 1,
      maxWaitMs: 50,
      deleteRetryDelayMs: 1
    });
    assert.deepEqual(JSON.parse(JSON.stringify(okRes)), { success: true });
    assert.equal(deleteCalls, 0);
    assert.equal(textCalls, 0);
  });

  it('empty extractAddedSourceIds with matching status:3 YouTube stub (by videoId or title) deletes ONLY that stub and runs fallback', async () => {
    // Subcase A: match via videoId
    const eventsById = [];
    const { addSource: addById } = loadBackgroundHarness({
      apiOverrides: {
        addSource: async () => {
          eventsById.push('addUrl');
          return makeWrbResponse('izAoDd', [[]]);
        },
        getNotebook: async () => makeLiveFailureNotebook(3),
        deleteSources: async (_nb, ids) => {
          eventsById.push(`delete:${ids.join(',')}`);
          return { success: true, deletedCount: ids.length, failedCount: 0 };
        },
        addTextSource: async () => {
          eventsById.push('addText');
          return 'ok';
        }
      },
      transcriptOverrides: {
        getVideoAccessInfo: async () => PUBLIC_ACCESS,
        extractTranscriptFromTab: async () => ({
          videoId: 'abc12345678',
          title: 'Public Video',
          channel: 'Channel',
          segments: [{ timestamp: '0:00', text: 'Fallback by videoId' }]
        })
      }
    });

    const resById = await addById('nb-1', 'https://www.youtube.com/watch?v=abc12345678', TOKENS, {
      tabId: 42,
      pollIntervalMs: 1,
      maxWaitMs: 50,
      deleteRetryDelayMs: 1
    });
    assert.deepEqual(JSON.parse(JSON.stringify(resById)), { success: true });
    assert.deepEqual(eventsById, ['addUrl', 'delete:ghost-1', 'addText']);

    // Subcase B: match via title when both url and videoId are null
    const eventsByTitle = [];
    const { addSource: addByTitle } = loadBackgroundHarness({
      apiOverrides: {
        addSource: async () => {
          eventsByTitle.push('addUrl');
          return makeWrbResponse('izAoDd', [[]]);
        },
        getNotebook: async () => ({
          id: 'nb-1',
          title: 'NB',
          sources: [
            {
              id: 'ghost-title',
              title: 'https://www.youtube.com/watch?v=abc12345678',
              type: 'youtube',
              typeCode: 9,
              url: null,
              videoId: null,
              status: 3
            },
            {
              id: 'text-same',
              title: 'https://www.youtube.com/watch?v=abc12345678',
              type: 'pasted_text',
              typeCode: 4,
              url: null,
              status: 3
            }
          ]
        }),
        deleteSources: async (_nb, ids) => {
          eventsByTitle.push(`delete:${ids.join(',')}`);
          return { success: true, deletedCount: ids.length, failedCount: 0 };
        },
        addTextSource: async () => {
          eventsByTitle.push('addText');
          return 'ok';
        }
      },
      transcriptOverrides: {
        getVideoAccessInfo: async () => PUBLIC_ACCESS,
        extractTranscriptFromTab: async () => ({
          videoId: 'abc12345678',
          title: 'Public Video',
          channel: 'Channel',
          segments: [{ timestamp: '0:00', text: 'Fallback by title' }]
        })
      }
    });

    const resByTitle = await addByTitle('nb-1', 'https://www.youtube.com/watch?v=abc12345678', TOKENS, {
      tabId: 42,
      pollIntervalMs: 1,
      maxWaitMs: 50,
      deleteRetryDelayMs: 1
    });
    assert.deepEqual(JSON.parse(JSON.stringify(resByTitle)), { success: true });
    assert.deepEqual(eventsByTitle, ['addUrl', 'delete:ghost-title', 'addText']);
  });

  it('retries deleteSources once on partial-failure result before uploading transcript', async () => {
    let deleteAttempts = 0;
    const events = [];

    const { addSource } = loadBackgroundHarness({
      apiOverrides: {
        addSource: async () => {
          events.push('addUrl');
          throw new Error('RPC izAoDd failed: empty payload');
        },
        getNotebook: async () => makeLiveFailureNotebook(3),
        deleteSources: async (_nb, ids) => {
          deleteAttempts += 1;
          events.push(`deleteAttempt${deleteAttempts}:${ids.join(',')}`);
          if (deleteAttempts === 1) {
            return { success: false, deletedCount: 0, failedCount: 1 };
          }
          return { success: true, deletedCount: 1, failedCount: 0 };
        },
        addTextSource: async () => {
          events.push('addText');
          return 'ok';
        }
      },
      transcriptOverrides: {
        getVideoAccessInfo: async () => PUBLIC_ACCESS,
        extractTranscriptFromTab: async () => ({
          videoId: 'abc12345678',
          title: 'Public Video',
          channel: 'Channel',
          segments: [{ timestamp: '0:00', text: 'Uploaded after retry' }]
        })
      }
    });

    const res = await addSource('nb-1', 'https://www.youtube.com/watch?v=abc12345678', TOKENS, {
      tabId: 42,
      pollIntervalMs: 1,
      maxWaitMs: 50,
      deleteRetryDelayMs: 1
    });

    assert.deepEqual(JSON.parse(JSON.stringify(res)), { success: true });
    assert.equal(deleteAttempts, 2);
    assert.deepEqual(events, [
      'addUrl',
      'deleteAttempt1:ghost-1',
      'deleteAttempt2:ghost-1',
      'addText'
    ]);
  });

  it('propagates auth error (401 / isAuthError) thrown by getNotebook during ghost-stub lookup', async () => {
    const authErr = new Error('RPC call failed: 401');
    authErr.status = 401;
    authErr.isAuthError = true;
    let transcriptCalled = false;

    const { addSource } = loadBackgroundHarness({
      apiOverrides: {
        addSource: async () => {
          throw new Error('RPC izAoDd failed: empty payload');
        },
        getNotebook: async () => {
          throw authErr;
        }
      },
      transcriptOverrides: {
        getVideoAccessInfo: async () => PUBLIC_ACCESS,
        extractTranscriptFromTab: async () => {
          transcriptCalled = true;
          return { segments: [{ timestamp: '0:00', text: 'Should not run' }] };
        }
      }
    });

    const res = await addSource('nb-1', 'https://www.youtube.com/watch?v=abc12345678', TOKENS, {
      tabId: 42,
      pollIntervalMs: 1,
      maxWaitMs: 50,
      deleteRetryDelayMs: 1
    });

    assert.ok(res.error && res.error.includes('401'), `expected 401 auth error, got ${JSON.stringify(res)}`);
    assert.equal(transcriptCalled, false);
  });
});

describe('v1.4.4 NotebookLMRPC live broken-stub & /live/ URL parsing', () => {
  it('parseNotebookDetails extracts videoId from metadata[5][1] when url (metadata[5][0]) is null', () => {
    const rpc = loadModule('lib/notebooklm-rpc.js');
    const rlmInner = [[
      'Test Notebook',
      [
        [
          ['stub-uuid-1'],
          'https://www.youtube.com/watch?v=pTsv_GAPvUw',
          [null, null, null, null, 9, [null, 'pTsv_GAPvUw']],
          [null, 3]
        ],
        [
          ['healthy-uuid-2'],
          'Healthy YT',
          [null, null, null, null, 9, ['https://www.youtube.com/watch?v=abc12345678', 'abc12345678']],
          [null, 2]
        ]
      ],
      'nb-uuid-1'
    ]];

    const parsed = rpc.parseNotebookDetails(makeWrbResponse('rLM1Ne', rlmInner));
    assert.equal(parsed.sources.length, 2);

    assert.equal(parsed.sources[0].id, 'stub-uuid-1');
    assert.equal(parsed.sources[0].type, 'youtube');
    assert.equal(parsed.sources[0].typeCode, 9);
    assert.equal(parsed.sources[0].url, null);
    assert.equal(parsed.sources[0].videoId, 'pTsv_GAPvUw');
    assert.equal(parsed.sources[0].status, 3);

    assert.equal(parsed.sources[1].url, 'https://www.youtube.com/watch?v=abc12345678');
    assert.equal(parsed.sources[1].videoId, 'abc12345678');
    assert.equal(parsed.sources[1].status, 2);
  });

  it('detectYouTubePage recognizes desktop and mobile /live/<id> URLs', () => {
    const rpc = loadModule('lib/notebooklm-rpc.js');
    assert.deepEqual(
      rpc.detectYouTubePage('https://www.youtube.com/live/pTsv_GAPvUw'),
      { type: 'video', isShorts: false, videoId: 'pTsv_GAPvUw' }
    );
    assert.deepEqual(
      rpc.detectYouTubePage('https://m.youtube.com/live/pTsv_GAPvUw?si=abc'),
      { type: 'video', isShorts: false, videoId: 'pTsv_GAPvUw' }
    );
  });
});

describe('v1.4.4 YouTubeTranscript live DOM, SPA navigation, and /live/ fixes', () => {
  it('isTranscriptFallbackCandidateUrl recognizes desktop and mobile /live/<id> URLs', () => {
    const yt = loadModule('lib/youtube-transcript.js');
    assert.deepEqual(
      yt.isTranscriptFallbackCandidateUrl('https://www.youtube.com/live/pTsv_GAPvUw'),
      { videoId: 'pTsv_GAPvUw', isShorts: false }
    );
    assert.deepEqual(
      yt.isTranscriptFallbackCandidateUrl('https://m.youtube.com/live/pTsv_GAPvUw'),
      { videoId: 'pTsv_GAPvUw', isShorts: false }
    );
  });

  it('getVideoAccessInfo reads #movie_player.getPlayerResponse() after SPA navigation over stale ytInitialPlayerResponse and null flexy playerResponse', async () => {
    const yt = loadModule('lib/youtube-transcript.js');
    const env = createFakeYouTubeEnv({
      url: 'https://www.youtube.com/watch?v=newUnlist11',
      docTitle: 'New Unlisted Talk - YouTube',
      flexyPlayerResponse: null,
      initialPlayerResponse: {
        videoDetails: {
          videoId: 'oldPublic11',
          title: 'Stale Public Video',
          author: 'Old Channel',
          isPrivate: false,
          isCrawlable: true
        },
        microformat: {
          playerMicroformatRenderer: { isUnlisted: false }
        }
      },
      moviePlayerResponse: {
        videoDetails: {
          videoId: 'newUnlist11',
          title: 'New Unlisted Talk',
          author: 'Live Channel',
          isPrivate: false,
          isCrawlable: false
        },
        microformat: {
          playerMicroformatRenderer: { isUnlisted: true }
        }
      }
    });

    const info = await runWithFakeChromeScripting(env, () =>
      yt.getVideoAccessInfo(42, 'newUnlist11')
    );

    assert.equal(info.videoId, 'newUnlist11');
    assert.equal(info.matchesTab, true);
    assert.equal(info.isPrivate, false);
    assert.equal(info.isUnlisted, true);
    assert.equal(info.isCrawlable, false);
    assert.equal(info.title, 'New Unlisted Talk');
    assert.equal(info.channel, 'Live Channel');
  });

  it('getVideoAccessInfo works on /live/<id> via #movie_player and /shorts/<id> via #shorts-player', async () => {
    const yt = loadModule('lib/youtube-transcript.js');

    const liveEnv = createFakeYouTubeEnv({
      url: 'https://www.youtube.com/live/pTsv_GAPvUw',
      docTitle: 'Live Replay - YouTube',
      flexyPlayerResponse: null,
      moviePlayerResponse: {
        videoDetails: {
          videoId: 'pTsv_GAPvUw',
          title: 'Live Replay',
          author: 'Webinar Host',
          isPrivate: false,
          isCrawlable: false
        },
        microformat: {
          playerMicroformatRenderer: { isUnlisted: true }
        }
      }
    });

    const liveInfo = await runWithFakeChromeScripting(liveEnv, () =>
      yt.getVideoAccessInfo(42, 'pTsv_GAPvUw')
    );
    assert.equal(liveInfo.videoId, 'pTsv_GAPvUw');
    assert.equal(liveInfo.matchesTab, true);
    assert.equal(liveInfo.isPrivate, false);
    assert.equal(liveInfo.isUnlisted, true);
    assert.equal(liveInfo.isCrawlable, false);

    const shortsEnv = createFakeYouTubeEnv({
      url: 'https://www.youtube.com/shorts/shortVid123',
      docTitle: 'Unlisted Short - YouTube',
      flexyPlayerResponse: null,
      shortsPlayerResponse: {
        videoDetails: {
          videoId: 'shortVid123',
          title: 'Unlisted Short',
          author: 'Short Author',
          isPrivate: false,
          isCrawlable: false
        },
        microformat: {
          playerMicroformatRenderer: { isUnlisted: true }
        }
      }
    });

    const shortsInfo = await runWithFakeChromeScripting(shortsEnv, () =>
      yt.getVideoAccessInfo(42, 'shortVid123')
    );
    assert.equal(shortsInfo.videoId, 'shortVid123');
    assert.equal(shortsInfo.matchesTab, true);
    assert.equal(shortsInfo.isPrivate, false);
    assert.equal(shortsInfo.isUnlisted, true);
    assert.equal(shortsInfo.isCrawlable, false);
  });

  it('extractTranscriptFromTab supports target-id="PAmodern_transcript_view" before load, /live/<id>, and #movie_player metadata after SPA navigation', async () => {
    const yt = loadModule('lib/youtube-transcript.js');
    // Pre-existing expanded empty panel with target-id="PAmodern_transcript_view"
    const modernPanel = makeFakePanel({
      targetId: 'PAmodern_transcript_view',
      panelTag: '',
      visibility: 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED',
      boundVideoId: null,
      modernSegments: []
    });

    const env = createFakeYouTubeEnv({
      url: 'https://www.youtube.com/live/pTsv_GAPvUw',
      docTitle: 'Stale Doc Title - YouTube',
      flexyPlayerResponse: null,
      initialPlayerResponse: {
        videoDetails: {
          videoId: 'oldVideo111',
          title: 'Stale Previous Video',
          author: 'Stale Author'
        }
      },
      moviePlayerResponse: {
        videoDetails: {
          videoId: 'pTsv_GAPvUw',
          title: 'Fresh Live Webinar',
          author: 'Fresh Host'
        }
      },
      panels: [modernPanel],
      onTranscriptBtnClick: () => {
        modernPanel.state.modernSegments = [
          { ts: '0:00', text: 'Modern live transcript line' }
        ];
      }
    });

    const result = await runWithFakeChromeScripting(env, () =>
      yt.extractTranscriptFromTab(42, 'pTsv_GAPvUw', { timeoutMs: 2000 })
    );

    assert.equal(result.error, undefined);
    assert.equal(result.videoId, 'pTsv_GAPvUw');
    assert.equal(result.title, 'Fresh Live Webinar');
    assert.equal(result.channel, 'Fresh Host');
    assert.deepEqual(JSON.parse(JSON.stringify(result.segments)), [
      { timestamp: '0:00', text: 'Modern live transcript line' }
    ]);
    assert.equal(
      modernPanel.state.closedClicks,
      0,
      'pre-existing expanded empty PAmodern_transcript_view panel must be recognized before load and NOT closed by finally'
    );
  });
});

describe('v1.4.4 version bump', () => {
  it('manifest.json version is 1.4.4', () => {
    const manifest = readJson('manifest.json');
    assert.equal(manifest.version, '1.4.4');
  });
});

describe('v1.4.4 Round 2 review regression & mutation-killer tests', () => {
  const TOKENS = { at: 'token-at', bl: 'boq_bl', authuser: 0 };
  const VIDEO_ID = 'abc12345678';
  const VIDEO_URL = `https://www.youtube.com/watch?v=${VIDEO_ID}`;
  const OTHER_URL = 'https://www.youtube.com/watch?v=other999999';
  const OPTS = { tabId: 42, pollIntervalMs: 1, maxWaitMs: 50, deleteRetryDelayMs: 1 };
  const ACCESS = {
    videoId: VIDEO_ID,
    title: 'Public Video',
    channel: 'Channel',
    isPrivate: false,
    isUnlisted: false,
    isCrawlable: true,
    matchesTab: true
  };

  const ytSource = (id, status, extra = {}) => ({
    id,
    title: 'Plain Video Title',
    type: 'youtube',
    typeCode: 9,
    url: null,
    videoId: VIDEO_ID,
    status,
    ...extra
  });
  const notebook = sources => ({ id: 'nb-1', title: 'NB', sources });
  const plain = value => JSON.parse(JSON.stringify(value));

  function makeAuthError() {
    const err = new Error('RPC call failed: 401');
    err.status = 401;
    err.isAuthError = true;
    return err;
  }

  // Harness with recording mocks; `api` overrides the defaults (izAoDd throws empty payload)
  function setup({ api = {}, access = ACCESS } = {}) {
    const log = { addUrl: 0, addText: 0, deleted: [], events: [] };
    const harness = loadBackgroundHarness({
      apiOverrides: {
        addSource: async () => {
          log.addUrl += 1;
          throw new Error('RPC izAoDd failed: empty payload');
        },
        getNotebook: async () => notebook([]),
        deleteSources: async (_nb, ids) => {
          log.deleted.push(...ids);
          log.events.push(...ids.map(id => `delete:${id}`));
          return { success: true, deletedCount: ids.length, failedCount: 0 };
        },
        addTextSource: async () => {
          log.addText += 1;
          log.events.push('addText');
          return 'ok';
        },
        ...api
      },
      transcriptOverrides: {
        getVideoAccessInfo: async () => access,
        extractTranscriptFromTab: async () => ({
          videoId: VIDEO_ID,
          title: 'Public Video',
          channel: 'Channel',
          segments: [{ timestamp: '0:00', text: 'Round 2 transcript' }]
        })
      }
    });
    const run = () => harness.addSource('nb-1', VIDEO_URL, TOKENS, OPTS);
    return { ...harness, log, run };
  }

  // getNotebook mock: returns the first snapshot once, then the second one forever
  const settling = (first, then) => {
    let calls = 0;
    return async () => notebook(calls++ === 0 ? first : then);
  };

  it('P1-1: title URL never overrides a conflicting videoId', async () => {
    const { log, run } = setup({
      api: {
        getNotebook: async () =>
          notebook([
            ytSource('other-vid-conflict', 3, { videoId: 'other999999', title: VIDEO_URL }),
            ytSource('ghost-1', 3)
          ])
      }
    });
    await run();
    assert.deepEqual(log.deleted, ['ghost-1']);
  });

  it('P1-1: title URL never overrides a conflicting url', async () => {
    const { log, run } = setup({
      api: {
        getNotebook: async () =>
          notebook([
            ytSource('other-url-conflict', 3, { videoId: null, url: OTHER_URL, title: VIDEO_URL }),
            ytSource('ghost-1', 3)
          ])
      }
    });
    await run();
    assert.deepEqual(log.deleted, ['ghost-1']);
  });

  it('P1-1: a source matching only by url is deleted', async () => {
    const { log, run } = setup({
      api: {
        getNotebook: async () =>
          notebook([ytSource('url-only', 3, { videoId: null, url: VIDEO_URL, title: 'Plain Title' })])
      }
    });
    await run();
    assert.deepEqual(log.deleted, ['url-only']);
  });

  it('P1-2: 401 on a later poll in the ghost-stub recovery path is returned as an error', async () => {
    let calls = 0;
    const { log, run } = setup({
      api: {
        getNotebook: async () => {
          if (calls++ === 0) return notebook([ytSource('ghost-1', 5)]);
          throw makeAuthError();
        }
      }
    });
    const res = await run();
    assert.ok(res.error && res.error.includes('401'), `expected 401 auth error, got ${JSON.stringify(res)}`);
    assert.equal(res.success, undefined);
    assert.equal(log.addText, 0);
  });

  it('P1-2: 401 on a later poll in the addedIds polling path is returned as an error', async () => {
    let calls = 0;
    const { run } = setup({
      api: {
        addSource: async () => makeWrbResponse('izAoDd', [[[['src-1']]]]),
        getNotebook: async () => {
          if (calls++ === 0) return notebook([ytSource('src-1', 1)]);
          throw makeAuthError();
        }
      }
    });
    const res = await run();
    assert.ok(res.error && res.error.includes('401'), `expected 401 auth error, got ${JSON.stringify(res)}`);
    assert.equal(res.success, undefined);
  });

  it('P1-3: pend-a READY, pend-b ERROR deletes only pend-b and uploads no duplicate', async () => {
    const { log, run } = setup({
      api: {
        getNotebook: settling(
          [ytSource('pend-a', 1), ytSource('pend-b', 5)],
          [ytSource('pend-a', 2), ytSource('pend-b', 3)]
        )
      }
    });
    const res = await run();
    assert.deepEqual(log.deleted, ['pend-b']);
    assert.equal(log.addText, 0);
    assert.deepEqual(plain(res), { success: true });
  });

  it('P1-3: pend-a ERROR, pend-b READY deletes only pend-a and uploads no duplicate', async () => {
    const { log, run } = setup({
      api: {
        getNotebook: settling(
          [ytSource('pend-a', 1), ytSource('pend-b', 5)],
          [ytSource('pend-a', 3), ytSource('pend-b', 2)]
        )
      }
    });
    const res = await run();
    assert.deepEqual(log.deleted, ['pend-a']);
    assert.equal(log.addText, 0);
    assert.deepEqual(plain(res), { success: true });
  });

  it('P1-3: both pending sources ERROR are deleted before the transcript upload', async () => {
    const { log, run } = setup({
      api: {
        getNotebook: settling(
          [ytSource('pend-a', 1), ytSource('pend-b', 5)],
          [ytSource('pend-a', 3), ytSource('pend-b', 3)]
        )
      }
    });
    const res = await run();
    assert.deepEqual([...log.deleted].sort(), ['pend-a', 'pend-b']);
    assert.deepEqual(log.events.slice(0, 2).sort(), ['delete:pend-a', 'delete:pend-b']);
    assert.deepEqual(log.events.slice(2), ['addText']);
    assert.deepEqual(plain(res), { success: true });
  });

  it('P2-1: empty added ids and no matching source runs the transcript fallback', async () => {
    const { log, run } = setup({
      api: { addSource: async () => makeWrbResponse('izAoDd', [[]]) }
    });
    const res = await run();
    assert.equal(log.addText, 1, 'must not report success without any content');
    assert.deepEqual(plain(res), { success: true });
  });

  it('P2-1: empty added ids and a non-auth getNotebook failure stays success without duplicate upload', async () => {
    const { log, run } = setup({
      api: {
        addSource: async () => makeWrbResponse('izAoDd', [[]]),
        getNotebook: async () => {
          throw new Error('Failed to fetch');
        }
      }
    });
    const res = await run();
    assert.deepEqual(plain(res), { success: true });
    assert.equal(log.addText, 0);
  });

  it('mutation #1: isUnlisted alone (isCrawlable: true) skips addSource and uploads the transcript', async () => {
    const { log, run } = setup({ access: { ...ACCESS, isUnlisted: true, isCrawlable: true } });
    const res = await run();
    assert.equal(log.addUrl, 0);
    assert.equal(log.addText, 1);
    assert.deepEqual(plain(res), { success: true });
  });

  it('mutation #2: a stub identified only by videoId is deleted', async () => {
    const { log, run } = setup({
      api: { getNotebook: async () => notebook([ytSource('ghost-1', 3)]) }
    });
    await run();
    assert.deepEqual(log.deleted, ['ghost-1']);
  });

  it('mutation #3: PREPARING (5) -> ERROR (3) deletes the stub and uploads the transcript', async () => {
    const { log, run } = setup({
      api: { getNotebook: settling([ytSource('ghost-1', 5)], [ytSource('ghost-1', 3)]) }
    });
    const res = await run();
    assert.deepEqual(log.events, ['delete:ghost-1', 'addText']);
    assert.deepEqual(plain(res), { success: true });
  });

  it('mutation #3: PREPARING (5) -> READY (2) skips delete and transcript', async () => {
    const { log, run } = setup({
      api: { getNotebook: settling([ytSource('ghost-1', 5)], [ytSource('ghost-1', 2)]) }
    });
    const res = await run();
    assert.deepEqual(log.events, []);
    assert.deepEqual(plain(res), { success: true });
  });

  it('retries deleteSources once when the first attempt throws, then uploads the transcript', async () => {
    let attempts = 0;
    const { log, run } = setup({
      api: {
        getNotebook: async () => notebook([ytSource('ghost-1', 3)]),
        deleteSources: async () => {
          attempts += 1;
          if (attempts === 1) throw new Error('Failed to fetch');
          return { success: true, deletedCount: 1, failedCount: 0 };
        }
      }
    });
    const res = await run();
    assert.equal(attempts, 2);
    assert.equal(log.addText, 1);
    assert.deepEqual(plain(res), { success: true });
  });

  it('raw izAoDd wrb.fr error frame through the real RPC path cleans up the stub and uploads the transcript', async () => {
    const { sandbox, NotebookLMAPI, log, run } = setup({
      api: { getNotebook: async () => notebook([ytSource('ghost-1', 3)]) }
    });
    // Drop the addSource mock: restore the real method from a fresh background.js
    NotebookLMAPI.addSource = loadBackgroundHarness().NotebookLMAPI.addSource;
    const rpcIds = [];
    sandbox.AbortController = AbortController;
    sandbox.fetch = async url => {
      rpcIds.push(new URL(url).searchParams.get('rpcids'));
      return {
        ok: true,
        status: 200,
        url,
        text: async () => ')]}\'\n\n107\n[["wrb.fr","izAoDd",null,null,null,[9],"generic"]]\n'
      };
    };
    const res = await run();
    assert.deepEqual(rpcIds, ['izAoDd']);
    assert.deepEqual(log.events, ['delete:ghost-1', 'addText']);
    assert.deepEqual(plain(res), { success: true });
  });

  it('getVideoAccessInfo prefers #movie_player over ytInitialPlayerResponse for the same videoId', async () => {
    const yt = loadModule('lib/youtube-transcript.js');
    const response = (isUnlisted, isCrawlable) => ({
      videoDetails: { videoId: VIDEO_ID, title: 'Same Video', isCrawlable },
      microformat: { playerMicroformatRenderer: { isUnlisted } }
    });
    const env = createFakeYouTubeEnv({
      url: VIDEO_URL,
      moviePlayerResponse: response(true, false),
      initialPlayerResponse: response(false, true)
    });
    const info = await runWithFakeChromeScripting(env, () => yt.getVideoAccessInfo(42, VIDEO_ID));
    assert.equal(info.isUnlisted, true);
    assert.equal(info.isCrawlable, false);
  });

  it('extractTranscriptFromTab recognizes the timeline-view target-id and #shorts-player metadata', async () => {
    const yt = loadModule('lib/youtube-transcript.js');
    const panel = makeFakePanel({
      targetId: 'engagement-panel-timeline-view-consolidated',
      panelTag: '',
      visibility: 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED'
    });
    const env = createFakeYouTubeEnv({
      url: 'https://www.youtube.com/shorts/shortVid123',
      shortsPlayerResponse: {
        videoDetails: { videoId: 'shortVid123', title: 'Short Title', author: 'Short Author' }
      },
      panels: [panel],
      onTranscriptBtnClick: () => {
        panel.state.modernSegments = [{ ts: '0:00', text: 'Short line' }];
      }
    });
    const result = await runWithFakeChromeScripting(env, () =>
      yt.extractTranscriptFromTab(42, 'shortVid123', { timeoutMs: 2000 })
    );
    assert.equal(result.title, 'Short Title');
    assert.equal(result.channel, 'Short Author');
    assert.deepEqual(plain(result.segments), [{ timestamp: '0:00', text: 'Short line' }]);
    assert.equal(panel.state.closedClicks, 0, 'pre-existing expanded panel must be recognized and left open');
  });
});

describe('v1.4.4 Round 3 review regression & mutation-killer tests', () => {
  const TOKENS = { at: 'token-at', bl: 'boq_bl', authuser: 0 };
  const VIDEO_ID = 'abc12345678';
  const VIDEO_URL = `https://www.youtube.com/watch?v=${VIDEO_ID}`;
  const OPTS = { tabId: 42, pollIntervalMs: 1, maxWaitMs: 50, deleteRetryDelayMs: 1 };
  const ACCESS = {
    videoId: VIDEO_ID,
    title: 'Public Video',
    channel: 'Channel',
    isPrivate: false,
    isUnlisted: false,
    isCrawlable: true,
    matchesTab: true
  };

  const ytSource = (id, status, extra = {}) => ({
    id,
    title: 'Plain Title',
    type: 'youtube',
    typeCode: 9,
    url: null,
    videoId: VIDEO_ID,
    status,
    ...extra
  });
  const notebook = sources => ({ id: 'nb-1', title: 'NB', sources });
  const plain = value => JSON.parse(JSON.stringify(value));

  function setup({ api = {}, opts = OPTS } = {}) {
    const log = { addUrl: 0, addText: 0, deleted: [], deleteCalls: 0 };
    const harness = loadBackgroundHarness({
      apiOverrides: {
        addSource: async () => {
          log.addUrl += 1;
          throw new Error('RPC izAoDd failed: empty payload');
        },
        getNotebook: async () => notebook([]),
        deleteSources: async (_nb, ids) => {
          log.deleteCalls += 1;
          log.deleted.push(...ids);
          return { success: true, deletedCount: ids.length, failedCount: 0 };
        },
        addTextSource: async () => {
          log.addText += 1;
          return 'ok';
        },
        ...api
      },
      transcriptOverrides: {
        getVideoAccessInfo: async () => ACCESS,
        extractTranscriptFromTab: async () => ({
          videoId: VIDEO_ID,
          title: 'Public Video',
          channel: 'Channel',
          segments: [{ timestamp: '0:00', text: 'Round 3 transcript' }]
        })
      }
    });
    const run = () => harness.addSource('nb-1', VIDEO_URL, TOKENS, opts);
    return { ...harness, log, run };
  }

  it('R2-P1: non-empty unparsed url stops fallthrough to title', async () => {
    const { log, run } = setup({
      api: {
        getNotebook: async () =>
          notebook([
            ytSource('embed-other', 3, {
              videoId: null,
              url: 'https://www.youtube.com/embed/other999999',
              title: VIDEO_URL
            }),
            ytSource('ghost-1', 3)
          ])
      }
    });
    await run();
    assert.deepEqual(log.deleted, ['ghost-1']);
  });

  it('R2-P2: malformed rLM1Ne ({ id: null, title: "", sources: [] }) is treated as unknown, not missing', async () => {
    const { log, run } = setup({
      api: {
        addSource: async () => makeWrbResponse('izAoDd', [[]]),
        getNotebook: async () => ({ id: null, title: '', sources: [] })
      }
    });
    const res = await run();
    assert.equal(log.addText, 0, 'malformed notebook response must not trigger duplicate transcript upload');
    assert.deepEqual(plain(res), { success: true });
  });

  it('R2-Mutation #1: explicit conflicting videoId beats matching url', async () => {
    const { log, run } = setup({
      api: {
        getNotebook: async () =>
          notebook([
            ytSource('vid-beats-url', 3, {
              videoId: 'other999999',
              url: VIDEO_URL,
              title: 'Plain Title'
            }),
            ytSource('ghost-1', 3)
          ])
      }
    });
    await run();
    assert.deepEqual(log.deleted, ['ghost-1']);
  });

  it('R2-Mutation #2: timeout while source stays PROCESSING (1) does not upload duplicate transcript', async () => {
    const { log, run } = setup({
      api: {
        getNotebook: async () => notebook([ytSource('slow-1', 1)])
      },
      opts: { tabId: 42, pollIntervalMs: 1, maxWaitMs: 15, deleteRetryDelayMs: 1 }
    });
    const res = await run();
    assert.deepEqual(plain(res), { success: true });
    assert.equal(log.deleteCalls, 0);
    assert.equal(log.addText, 0);
  });

  it('R2-Mutation #3: empty addedIds with single matching READY (2) source does not upload duplicate transcript', async () => {
    const { log, run } = setup({
      api: {
        addSource: async () => makeWrbResponse('izAoDd', [[]]),
        getNotebook: async () => notebook([ytSource('ready-1', 2, { url: VIDEO_URL })])
      }
    });
    const res = await run();
    assert.deepEqual(plain(res), { success: true });
    assert.equal(log.deleteCalls, 0);
    assert.equal(log.addText, 0);
  });
});
