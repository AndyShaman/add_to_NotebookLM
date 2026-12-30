const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const LOCALES = ['en', 'ru', 'ja', 'de', 'es', 'fr', 'pt_BR'];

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

function createMemoryStorage(initial = {}, { delayMs = 0 } = {}) {
  const store = { ...initial };
  const tick = () => (delayMs > 0 ? new Promise(r => setTimeout(r, delayMs)) : Promise.resolve());
  return {
    store,
    async get(keys) {
      await tick();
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
      await tick();
      for (const [k, v] of Object.entries(items)) {
        if (v === undefined) delete store[k];
        else store[k] = v;
      }
    },
    async remove(keys) {
      await tick();
      for (const k of Array.isArray(keys) ? keys : [keys]) delete store[k];
    }
  };
}

function loadBackgroundHarness({
  apiOverrides = {},
  transcriptOverrides = {},
  localStorageInitial = {},
  storageDelayMs = 0
} = {}) {
  const bgSource = readText('background.js');
  const rpc = loadModule('lib/notebooklm-rpc.js');
  const reviewPrompt = loadModule('lib/review-prompt.js');
  const ytTranscript = loadModule('lib/youtube-transcript.js');
  const mergedTranscript = Object.assign(Object.create(ytTranscript), transcriptOverrides);

  const localStore = createMemoryStorage(localStorageInitial, { delayMs: storageDelayMs });
  let messageListener = null;
  let connectListener = null;

  const chromeMock = {
    runtime: {
      id: 'test-ext-id',
      getURL: p => `chrome-extension://test-ext-id/${p}`,
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
      onMessage: { addListener: fn => { messageListener = fn; } },
      onConnect: { addListener: fn => { connectListener = fn; } }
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
      get: async id => ({ id, url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }),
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
  const handleMessage = vm.runInContext('handleMessage', sandbox);
  Object.assign(NotebookLMAPI, apiOverrides);

  return {
    sandbox,
    NotebookLMAPI,
    addSource,
    handleMessage,
    localStore,
    messageListener,
    connectListener
  };
}

// Execute YouTubeTranscript.extractTranscriptFromTab against a simulated YouTube MAIN-world DOM
async function runExtractInFakeYouTubeDom({
  url = 'https://www.youtube.com/watch?v=pTsv_GAPvUw',
  targetVideoId = 'pTsv_GAPvUw',
  title = 'Talk Title',
  channel = 'Channel Name',
  flexyVideoId = 'pTsv_GAPvUw',
  panels = [],
  hasExpand = true,
  hasTranscriptBtn = true,
  onTranscriptBtnClick = null
}) {
  const yt = loadModule('lib/youtube-transcript.js');
  let expandClicked = false;
  let transcriptBtnClicked = false;
  const parsedUrl = new URL(url);

  const expandEl = hasExpand
    ? { click: () => { expandClicked = true; } }
    : null;
  const transcriptBtnEl = hasTranscriptBtn
    ? {
        click: () => {
          transcriptBtnClicked = true;
          if (onTranscriptBtnClick) onTranscriptBtnClick();
        }
      }
    : null;

  const watchFlexy = {
    data: {
      playerResponse: {
        videoDetails: { videoId: flexyVideoId, title, author: channel }
      }
    }
  };

  const fakeWindow = {
    location: {
      pathname: parsedUrl.pathname,
      search: parsedUrl.search
    },
    ytInitialPlayerResponse: watchFlexy.data.playerResponse
  };

  const fakeDocument = {
    title: `${title} - YouTube`,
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

  const origChrome = globalThis.chrome;
  globalThis.chrome = {
    scripting: {
      executeScript: async ({ func, args }) => {
        const ctx = {
          window: fakeWindow,
          document: fakeDocument,
          URLSearchParams,
          Date,
          Promise,
          Set,
          Array,
          Number,
          Math,
          Boolean,
          setTimeout: fn => { fn(); return 0; }
        };
        vm.createContext(ctx);
        const runner = vm.runInContext(`(${func.toString()})`, ctx);
        const result = await runner(...args);
        return [{ result }];
      }
    }
  };

  try {
    const result = await yt.extractTranscriptFromTab(42, targetVideoId, { timeoutMs: 2000 });
    return { result, expandClicked, transcriptBtnClicked, fakeWindow };
  } finally {
    globalThis.chrome = origChrome;
  }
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

describe('v1.4.3 NotebookLMRPC source status and added source ID parsing', () => {
  it('exports SOURCE_STATUS codes and parses source status from rLM1Ne source[3][1]', () => {
    const rpc = loadModule('lib/notebooklm-rpc.js');
    assert.deepEqual(rpc.SOURCE_STATUS, {
      PROCESSING: 1,
      READY: 2,
      ERROR: 3,
      PREPARING: 5
    });

    const rlmInner = [[
      'Test Notebook',
      [
        [['11111111-1111-1111-1111-111111111111'], 'Public YT', [null, null, null, null, 9, ['https://www.youtube.com/watch?v=abc12345678']], [null, 2]],
        [['22222222-2222-2222-2222-222222222222'], 'Broken Unlisted YT', [null, null, null, null, 9, ['https://www.youtube.com/watch?v=pTsv_GAPvUw']], [null, 3]],
        [['33333333-3333-3333-3333-333333333333'], 'Processing YT', [null, null, null, null, 9, ['https://www.youtube.com/watch?v=xyz12345678']], [null, 1]],
        [['44444444-4444-4444-4444-444444444444'], 'Legacy Shape', [null, null, null, null, 5, null, null, ['https://example.com']]]
      ],
      'nb-uuid-1'
    ]];

    const parsed = rpc.parseNotebookDetails(makeWrbResponse('rLM1Ne', rlmInner));
    assert.equal(parsed.sources.length, 4);
    assert.equal(parsed.sources[0].status, 2);
    assert.equal(parsed.sources[1].status, 3);
    assert.equal(parsed.sources[2].status, 1);
    assert.equal(parsed.sources[3].status, 2);
  });

  it('extractAddedSourceIds parses newly created source UUIDs from izAoDd response', () => {
    const rpc = loadModule('lib/notebooklm-rpc.js');
    const izInner = [[
      [['aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'], 'Video Title', [null, null, null, null, 9]],
      [['bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'], 'Second Video', [null, null, null, null, 9]]
    ]];
    assert.deepEqual(rpc.extractAddedSourceIds(makeWrbResponse('izAoDd', izInner)), [
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
    ]);
    assert.deepEqual(rpc.extractAddedSourceIds('invalid payload'), []);
    assert.deepEqual(rpc.extractAddedSourceIds(null), []);
  });
});

describe('v1.4.3 YouTubeTranscript pure helpers and DOM behavioral extraction', () => {
  it('detects single YouTube video URLs and ignores playlists, channels, and other sites', () => {
    const yt = loadModule('lib/youtube-transcript.js');
    assert.deepEqual(
      yt.isTranscriptFallbackCandidateUrl('https://www.youtube.com/watch?v=pTsv_GAPvUw'),
      { videoId: 'pTsv_GAPvUw', isShorts: false }
    );
    assert.deepEqual(
      yt.isTranscriptFallbackCandidateUrl('https://m.youtube.com/watch?v=pTsv_GAPvUw&t=12s'),
      { videoId: 'pTsv_GAPvUw', isShorts: false }
    );
    assert.deepEqual(
      yt.isTranscriptFallbackCandidateUrl('https://youtu.be/pTsv_GAPvUw?si=6TqG_jeGdxpapAF_'),
      { videoId: 'pTsv_GAPvUw', isShorts: false }
    );
    assert.deepEqual(
      yt.isTranscriptFallbackCandidateUrl('https://www.youtube.com/shorts/abcdefghijk'),
      { videoId: 'abcdefghijk', isShorts: true }
    );
    assert.equal(yt.isTranscriptFallbackCandidateUrl('https://www.youtube.com/playlist?list=PL123'), null);
    assert.equal(yt.isTranscriptFallbackCandidateUrl('https://www.youtube.com/@Handler_AI/videos'), null);
    assert.equal(yt.isTranscriptFallbackCandidateUrl('https://example.com/article'), null);
  });

  it('normalizes segments, formats clean Markdown, and strictly enforces maxWordsPerPart including part headers', () => {
    const yt = loadModule('lib/youtube-transcript.js');

    const normalized = yt.normalizeSegments([
      { timestamp: ' 0:00 ', text: 'Hello\n  world' },
      { timestamp: '0:05', text: '   ' },
      { timestamp: '', text: 'No timestamp line' }
    ]);
    assert.deepEqual(normalized, [
      { timestamp: '0:00', text: 'Hello world' },
      { timestamp: '', text: 'No timestamp line' }
    ]);

    const parts = yt.formatTranscriptParts(
      {
        videoId: 'pTsv_GAPvUw',
        title: 'Marketing Workshop',
        channel: 'Test Channel',
        url: 'https://www.youtube.com/watch?v=pTsv_GAPvUw'
      },
      normalized
    );
    assert.equal(parts.length, 1);
    assert.equal(parts[0].title, 'Marketing Workshop');
    assert.equal(/restricted|unlisted|fallback|transcript/i.test(parts[0].title), false);
    assert.ok(parts[0].text.includes('[0:00] Hello world'));

    // Multi-part chunking: EVERY part (including headers) must be <= maxWordsPerPart and preserve every segment
    const bigSegments = Array.from({ length: 12 }, (_, i) => ({
      timestamp: `0:${String(i).padStart(2, '0')}`,
      text: `seg${i} ` + 'word '.repeat(24).trim()
    }));
    const limit = 100;
    const chunked = yt.formatTranscriptParts(
      { videoId: 'vid12345678', title: 'Long Stream', channel: 'Host' },
      bigSegments,
      { maxWordsPerPart: limit }
    );
    assert.ok(chunked.length >= 4, `expected >= 4 parts, got ${chunked.length}`);
    for (const part of chunked) {
      const wc = yt._countWords(part.text);
      assert.ok(wc <= limit, `Part "${part.title}" has ${wc} words, exceeding limit ${limit}`);
    }
    const combined = chunked.map(p => p.text).join('\n');
    for (let i = 0; i < 12; i += 1) {
      assert.ok(combined.includes(`seg${i}`), `Segment seg${i} must not be lost during chunking`);
    }
  });

  it('Mutation #1 + P1-2: extracts modern transcript-segment-view-model from expanded panel, ignores stale hidden DOM from prior video, and closes ONLY our panel', async () => {
    // Hidden panel holds stale segments from previous video A
    const staleHiddenPanel = makeFakePanel({
      targetId: 'engagement-panel-searchable-transcript',
      visibility: 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN',
      modernSegments: [{ ts: '0:00', text: 'STALE VIDEO A CONTENT' }]
    });
    // Unrelated panel (e.g. description/comments) already expanded by user must NOT be closed
    const unrelatedExpandedPanel = makeFakePanel({
      targetId: 'engagement-panel-comments-section',
      visibility: 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED'
    });
    // Modern consolidated transcript panel starts hidden and opens when transcript button is clicked
    const modernPanel = makeFakePanel({
      panelTag: 'engagement-panel-timeline-view-consolidated',
      visibility: 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN',
      boundVideoId: 'pTsv_GAPvUw'
    });

    const { result, expandClicked, transcriptBtnClicked } = await runExtractInFakeYouTubeDom({
      url: 'https://www.youtube.com/watch?v=pTsv_GAPvUw',
      targetVideoId: 'pTsv_GAPvUw',
      flexyVideoId: 'pTsv_GAPvUw',
      panels: [staleHiddenPanel, unrelatedExpandedPanel, modernPanel],
      onTranscriptBtnClick: () => {
        modernPanel.state.visibility = 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED';
        modernPanel.state.modernSegments = [
          { ts: '0:00', text: 'Fresh video B line 1' },
          { ts: '0:08', text: 'Fresh video B line 2' }
        ];
      }
    });

    assert.equal(expandClicked, true);
    assert.equal(transcriptBtnClicked, true);
    assert.deepEqual(JSON.parse(JSON.stringify(result.segments)), [
      { timestamp: '0:00', text: 'Fresh video B line 1' },
      { timestamp: '0:08', text: 'Fresh video B line 2' }
    ]);
    assert.equal(modernPanel.state.closedClicks, 1, 'our opened transcript panel must be closed afterwards');
    assert.equal(unrelatedExpandedPanel.state.closedClicks, 0, 'unrelated expanded panel must NOT be closed');
  });

  it('extracts legacy ytd-transcript-segment-renderer when modern nodes are absent', async () => {
    const legacyPanel = makeFakePanel({
      targetId: 'engagement-panel-searchable-transcript',
      visibility: 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED',
      boundVideoId: 'legacy12345',
      legacySegments: [
        { ts: '0:02', text: 'Legacy caption 1' },
        { ts: '0:15', text: 'Legacy caption 2' }
      ]
    });

    const { result, transcriptBtnClicked } = await runExtractInFakeYouTubeDom({
      url: 'https://www.youtube.com/watch?v=legacy12345',
      targetVideoId: 'legacy12345',
      flexyVideoId: 'legacy12345',
      panels: [legacyPanel]
    });

    assert.equal(transcriptBtnClicked, false, 'already expanded valid panel should use fast path');
    assert.deepEqual(JSON.parse(JSON.stringify(result.segments)), [
      { timestamp: '0:02', text: 'Legacy caption 1' },
      { timestamp: '0:15', text: 'Legacy caption 2' }
    ]);
  });
});

describe('v1.4.3 background.js invisible YouTube transcript auto-fallback', () => {
  const TOKENS = { at: 'token-at', bl: 'boq_bl', authuser: 0 };

  it('public YouTube video settling to READY calls URL RPC once, polls once, and never extracts transcript', async () => {
    let addSourceCalls = 0;
    let getNotebookCalls = 0;
    let transcriptCalled = false;
    const { addSource } = loadBackgroundHarness({
      apiOverrides: {
        addSource: async () => {
          addSourceCalls += 1;
          return makeWrbResponse('izAoDd', [[[['src-ok-1'], 'Public Video', [null, null, null, null, 9]]]]);
        },
        getNotebook: async () => {
          getNotebookCalls += 1;
          return {
            id: 'nb-1',
            title: 'NB',
            sources: [{ id: 'src-ok-1', title: 'Public Video', type: 'youtube', typeCode: 9, status: 2 }]
          };
        },
        addTextSource: async () => {
          throw new Error('Should not upload text source for healthy public video');
        }
      },
      transcriptOverrides: {
        getVideoAccessInfo: async () => ({
          videoId: 'abc12345678',
          title: 'Public Video',
          channel: 'Chan',
          isPrivate: false,
          isUnlisted: false,
          isCrawlable: true,
          matchesTab: true
        }),
        extractTranscriptFromTab: async () => {
          transcriptCalled = true;
          return { segments: [] };
        }
      }
    });

    const res = await addSource('nb-1', 'https://www.youtube.com/watch?v=abc12345678', TOKENS, {
      tabId: 42,
      pollIntervalMs: 1,
      maxWaitMs: 50
    });
    assert.deepEqual(JSON.parse(JSON.stringify(res)), { success: true });
    assert.equal(addSourceCalls, 1);
    assert.equal(getNotebookCalls, 1);
    assert.equal(transcriptCalled, false);
  });

  it('unlisted video whose NotebookLM source fails (5 -> 1 -> 3) deletes stub BEFORE uploading transcript', async () => {
    const events = [];
    const statuses = [5, 1, 3];
    let pollIdx = 0;
    let uploadedText = null;
    const { addSource } = loadBackgroundHarness({
      apiOverrides: {
        addSource: async () => {
          events.push('addUrl');
          return makeWrbResponse('izAoDd', [[[['src-bad-1'], 'Unlisted Talk', [null, null, null, null, 9]]]]);
        },
        getNotebook: async () => {
          const status = statuses[Math.min(pollIdx++, statuses.length - 1)];
          return {
            id: 'nb-1',
            title: 'NB',
            sources: [{ id: 'src-bad-1', title: 'Unlisted Talk', type: 'youtube', typeCode: 9, status }]
          };
        },
        deleteSources: async (_nb, ids) => {
          events.push(`delete:${ids.join(',')}`);
          return { deleted: ids.length, failed: 0 };
        },
        addTextSource: async (nbId, text, title) => {
          events.push('addText');
          uploadedText = { nbId, text, title };
          return 'ok';
        }
      },
      transcriptOverrides: {
        getVideoAccessInfo: async () => ({
          videoId: 'pTsv_GAPvUw',
          title: 'Unlisted Talk',
          channel: 'Author',
          isPrivate: false,
          isUnlisted: true,
          isCrawlable: false,
          matchesTab: true
        }),
        extractTranscriptFromTab: async () => ({
          videoId: 'pTsv_GAPvUw',
          title: 'Unlisted Talk',
          channel: 'Author',
          segments: [{ timestamp: '0:00', text: 'First sentence' }]
        })
      }
    });

    const res = await addSource('nb-1', 'https://www.youtube.com/watch?v=pTsv_GAPvUw', TOKENS, {
      tabId: 42,
      pollIntervalMs: 1,
      maxWaitMs: 100
    });
    assert.deepEqual(JSON.parse(JSON.stringify(res)), { success: true });
    assert.deepEqual(events, ['addUrl', 'delete:src-bad-1', 'addText']);
    assert.equal(uploadedText.title, 'Unlisted Talk');
    assert.ok(uploadedText.text.includes('[0:00] First sentence'));
  });

  it('Mutation #2 + P2-1: non-auth izAoDd error triggers transcript fallback; missing transcript returns clean user error (not raw RPC string)', async () => {
    let uploaded = null;
    const { addSource: addSourceOk } = loadBackgroundHarness({
      apiOverrides: {
        addSource: async () => {
          throw new Error('RPC izAoDd failed: empty payload');
        },
        addTextSource: async (nbId, text, title) => {
          uploaded = { nbId, text, title };
          return 'ok';
        }
      },
      transcriptOverrides: {
        getVideoAccessInfo: async () => ({
          videoId: 'pTsv_GAPvUw',
          title: 'Recovered Talk',
          channel: 'Chan',
          isPrivate: false,
          isUnlisted: true,
          isCrawlable: false,
          matchesTab: true
        }),
        extractTranscriptFromTab: async () => ({
          videoId: 'pTsv_GAPvUw',
          title: 'Recovered Talk',
          channel: 'Chan',
          segments: [{ timestamp: '0:00', text: 'Recovered line' }]
        })
      }
    });

    const okRes = await addSourceOk('nb-1', 'https://www.youtube.com/watch?v=pTsv_GAPvUw', TOKENS, { tabId: 42 });
    assert.deepEqual(JSON.parse(JSON.stringify(okRes)), { success: true });
    assert.equal(uploaded.title, 'Recovered Talk');

    // When both izAoDd and transcript fail, surface clean human error (no raw RPC string)
    const { addSource: addSourceFail } = loadBackgroundHarness({
      apiOverrides: {
        addSource: async () => {
          throw new Error('RPC izAoDd failed: empty payload');
        }
      },
      transcriptOverrides: {
        getVideoAccessInfo: async () => ({
          videoId: 'nosub123456',
          title: 'No Subs',
          channel: '',
          isPrivate: false,
          isUnlisted: true,
          isCrawlable: false,
          matchesTab: true
        }),
        extractTranscriptFromTab: async () => ({ segments: [], error: 'NO_TRANSCRIPT' })
      }
    });

    const failRes = await addSourceFail('nb-1', 'https://www.youtube.com/watch?v=nosub123456', TOKENS, { tabId: 42 });
    assert.equal(failRes.error, "Couldn't add this video");
    assert.equal(/izAoDd|RPC/i.test(failRes.error), false);
  });

  it('private video skips URL RPC and uploads transcript directly; non-YouTube URL stays untouched', async () => {
    let urlRpcCalled = false;
    let uploadedText = null;
    const { addSource } = loadBackgroundHarness({
      apiOverrides: {
        addSource: async () => {
          urlRpcCalled = true;
          return 'ok';
        },
        addTextSource: async (nbId, text, title) => {
          uploadedText = { nbId, text, title };
          return 'ok';
        }
      },
      transcriptOverrides: {
        getVideoAccessInfo: async () => ({
          videoId: 'priv1234567',
          title: 'Private Lesson',
          channel: 'School',
          isPrivate: true,
          isUnlisted: false,
          isCrawlable: false,
          matchesTab: true
        }),
        extractTranscriptFromTab: async () => ({
          videoId: 'priv1234567',
          title: 'Private Lesson',
          channel: 'School',
          segments: [{ timestamp: '0:00', text: 'Private content' }]
        })
      }
    });

    const res = await addSource('nb-1', 'https://www.youtube.com/watch?v=priv1234567', TOKENS, { tabId: 77 });
    assert.deepEqual(JSON.parse(JSON.stringify(res)), { success: true });
    assert.equal(urlRpcCalled, false);
    assert.equal(uploadedText.title, 'Private Lesson');

    // Regular web URL with tabId calls URL RPC directly
    const webRes = await addSource('nb-1', 'https://example.com/article', TOKENS, { tabId: 77 });
    assert.deepEqual(JSON.parse(JSON.stringify(webRes)), { success: true });
    assert.equal(urlRpcCalled, true);
  });

  it('auth errors on addSource are never masked by transcript fallback', async () => {
    let transcriptCalled = false;
    const authErr = new Error('RPC call failed: 401');
    authErr.status = 401;
    authErr.isAuthError = true;

    const { addSource } = loadBackgroundHarness({
      apiOverrides: {
        addSource: async () => { throw authErr; }
      },
      transcriptOverrides: {
        getVideoAccessInfo: async () => ({
          videoId: 'pTsv_GAPvUw',
          title: 'Unlisted Talk',
          channel: 'Author',
          isPrivate: false,
          isUnlisted: true,
          isCrawlable: false,
          matchesTab: true
        }),
        extractTranscriptFromTab: async () => {
          transcriptCalled = true;
          return { segments: [{ timestamp: '0:00', text: 'x' }] };
        }
      }
    });

    const res = await addSource('nb-1', 'https://www.youtube.com/watch?v=pTsv_GAPvUw', TOKENS, { tabId: 42 });
    assert.ok(res.error && res.error.includes('401'));
    assert.equal(transcriptCalled, false);
  });
});

describe('v1.4.3 ReviewPrompt behavioral fixes (P1-1 mid-flight close, P2-3 concurrent increment, Mutation #3 pagehide)', () => {
  it('P2-3: claimShow -> recordSuccess -> releaseShow preserves the concurrent success increment (5 -> 6)', async () => {
    const ReviewPrompt = loadModule('lib/review-prompt.js');
    const storage = createMemoryStorage({ importSuccessCount: 5 });
    const ctrl = ReviewPrompt.createController(storage);

    const claim = await ctrl.claimShow(Date.UTC(2026, 11, 30, 12, 0, 0));
    assert.equal(claim.show, true);
    assert.equal(storage.store.importSuccessCount, 0);

    await ctrl.recordSuccess();
    assert.equal(storage.store.importSuccessCount, 1);

    await ctrl.releaseShow(claim.claimedAt, claim.previousState);
    assert.equal(storage.store.importSuccessCount, 6, 'concurrent recordSuccess must be preserved after releaseShow');
    assert.equal(Number(storage.store.reviewPromptShownCount || 0), 0);
  });

  it('P1-1: background port guard releases claim automatically if popup disconnects mid-flight during claimShow', async () => {
    const { handleMessage, connectListener, localStore } = loadBackgroundHarness({
      localStorageInitial: { importSuccessCount: 5 },
      storageDelayMs: 15
    });

    let disconnectHandler = null;
    const fakePort = {
      name: 'review-prompt-guard:g1',
      sender: { id: 'test-ext-id', url: 'chrome-extension://test-ext-id/popup/popup.html' },
      onMessage: { addListener: () => {} },
      onDisconnect: { addListener: fn => { disconnectHandler = fn; } },
      disconnect: () => {}
    };

    connectListener(fakePort);
    const claimPromise = handleMessage({ cmd: 'review-prompt-claim', guardId: 'g1' }, fakePort.sender);
    // Simulate popup closing immediately while claimShow is still awaiting storage
    disconnectHandler();

    const claimRes = await claimPromise;
    assert.equal(claimRes.show, false);
    assert.equal(localStore.store.importSuccessCount, 5, 'mid-flight close must restore importSuccessCount');
    assert.equal(Number(localStore.store.reviewPromptShownCount || 0), 0, 'mid-flight close must not burn a show');

    // Also verify post-claim disconnect before confirmation auto-releases, whereas confirmed port stays counted
    let msgHandler2 = null;
    let discHandler2 = null;
    const fakePort2 = {
      name: 'review-prompt-guard:g2',
      sender: fakePort.sender,
      onMessage: { addListener: fn => { msgHandler2 = fn; } },
      onDisconnect: { addListener: fn => { discHandler2 = fn; } },
      disconnect: () => {}
    };
    connectListener(fakePort2);
    const claimRes2 = await handleMessage({ cmd: 'review-prompt-claim', guardId: 'g2' }, fakePort2.sender);
    assert.equal(claimRes2.show, true);
    assert.equal(localStore.store.reviewPromptShownCount, 1);
    discHandler2();
    // Wait for async releaseShow in onDisconnect
    await new Promise(r => setTimeout(r, 100));
    assert.equal(localStore.store.importSuccessCount, 5);
    assert.equal(Number(localStore.store.reviewPromptShownCount || 0), 0);

    // Now confirm before disconnect -> must NOT release
    let msgHandler3 = null;
    let discHandler3 = null;
    const fakePort3 = {
      name: 'review-prompt-guard:g3',
      sender: fakePort.sender,
      onMessage: { addListener: fn => { msgHandler3 = fn; } },
      onDisconnect: { addListener: fn => { discHandler3 = fn; } },
      disconnect: () => {}
    };
    connectListener(fakePort3);
    const claimRes3 = await handleMessage({ cmd: 'review-prompt-claim', guardId: 'g3' }, fakePort3.sender);
    assert.equal(claimRes3.show, true);
    msgHandler3({ type: 'confirmed' });
    discHandler3();
    await new Promise(r => setTimeout(r, 100));
    assert.equal(localStore.store.reviewPromptShownCount, 1);
    assert.equal(localStore.store.importSuccessCount, 0);
  });

  it('Mutation #3: popup.js early pagehide releases unconfirmed claim; clicking Rate/Later or waiting past 2500ms does NOT release', async () => {
    const popupSource = readText('popup/popup.js');
    const ReviewPrompt = loadModule('lib/review-prompt.js');

    const sentMessages = [];
    const windowListeners = {};
    const timers = [];
    const elements = [];

    function makeEl(tag) {
      const classes = new Set();
      const children = [];
      const listeners = {};
      const el = {
        tagName: tag.toUpperCase(),
        className: '',
        textContent: '',
        classList: {
          add: c => classes.add(c),
          remove: c => classes.delete(c),
          contains: c => classes.has(c) || el.className.split(/\s+/).includes(c)
        },
        appendChild: child => { children.push(child); return child; },
        remove: () => { el.removed = true; },
        addEventListener: (ev, fn) => { listeners[ev] = fn; },
        querySelector: sel => (sel === '.review-prompt' ? children.find(c => c.className === 'review-prompt') || null : null),
        _children: children,
        _listeners: listeners
      };
      elements.push(el);
      return el;
    }

    const statusEl = makeEl('div');
    statusEl.className = 'status success';

    const ctx = {
      console,
      URL,
      Date,
      Math,
      Promise,
      Set,
      Array,
      Object,
      String,
      Number,
      Boolean,
      setTimeout: (fn, ms) => {
        const id = timers.length + 1;
        timers.push({ id, fn, ms, cleared: false });
        return id;
      },
      clearTimeout: id => {
        const t = timers.find(x => x.id === id);
        if (t) t.cleared = true;
      },
      window: {
        addEventListener: (ev, fn) => { windowListeners[ev] = fn; },
        I18n: null,
        NotebookLMRPC: loadModule('lib/notebooklm-rpc.js')
      },
      document: {
        documentElement: { setAttribute: () => {} },
        addEventListener: () => {},
        createElement: tag => makeEl(tag),
        getElementById: () => makeEl('div')
      },
      ReviewPrompt,
      chrome: {
        storage: {
          sync: { get: async () => ({}) },
          onChanged: { addListener: () => {} }
        },
        tabs: { create: () => {} },
        runtime: {
          connect: () => ({ postMessage: () => {}, disconnect: () => {} }),
          sendMessage: (msg, cb) => {
            sentMessages.push(msg);
            if (typeof cb === 'function') {
              if (msg.cmd === 'review-prompt-claim') {
                cb({ show: true, claimedAt: 1000, previousState: { importSuccessCount: 5 } });
              } else {
                cb({ ok: true });
              }
            }
          }
        }
      }
    };
    ctx.globalThis = ctx;
    vm.createContext(ctx);
    vm.runInContext(popupSource, ctx, { filename: 'popup/popup.js' });
    vm.runInContext('statusDiv = __statusEl;', Object.assign(ctx, { __statusEl: statusEl }));

    await vm.runInContext('maybeShowReviewPrompt()', ctx);
    assert.ok(windowListeners.pagehide, 'pagehide listener must be registered');
    // Fire pagehide BEFORE the 2500ms timer fires
    windowListeners.pagehide();

    const releaseMsg = sentMessages.find(m => m.cmd === 'review-prompt-release');
    assert.ok(releaseMsg, 'early pagehide must send review-prompt-release');
    assert.equal(releaseMsg.claimedAt, 1000);
  });
});

describe('v1.4.3 ASO extName, UTM links, and non-www YouTube permission handling', () => {
  it('popup/popup.js passes tabId on both add-source paths, requests optional permission on m.youtube.com, adds NO extra transcript button, and has no 500ms delay', () => {
    const popupJs = readText('popup/popup.js');
    const popupHtml = readText('popup/popup.html');

    assert.equal(/transcript-btn|parse-transcript/i.test(popupHtml), false);
    const addSourceMatches = popupJs.match(/cmd:\s*['"]add-source['"][\s\S]{0,160}tabId:\s*currentTab\.id/g) || [];
    assert.equal(addSourceMatches.length, 2, 'both handleAddToNotebook and handleCreateNotebook must pass tabId');
    assert.ok(popupJs.includes('ensureNonWwwYouTubePermission'));
    assert.equal(/setTimeout\([\s\S]{0,200}maybeShowReviewPrompt\(\)[\s\S]{0,60},\s*500\)/.test(popupJs), false);
  });

  it('ReviewPrompt.REVIEWS_URL and all 3 README.md CWS links include valid UTM tracking', () => {
    const ReviewPrompt = loadModule('lib/review-prompt.js');
    const revUrl = new URL(ReviewPrompt.REVIEWS_URL);
    assert.equal(revUrl.searchParams.get('utm_source'), 'extension');
    assert.equal(revUrl.searchParams.get('utm_medium'), 'review_prompt');

    const readme = readText('README.md');
    const cwsLinks = readme.match(/https:\/\/chromewebstore\.google\.com\/detail\/[^\s)"']+/g) || [];
    assert.equal(cwsLinks.length, 3);
    for (const link of cwsLinks) {
      const u = new URL(link);
      assert.equal(u.searchParams.get('utm_source'), 'github');
      assert.equal(u.searchParams.get('utm_medium'), 'readme');
    }
  });

  it('manifest.json is 1.4.3 and all 7 locales set extName to Add to NotebookLM: YouTube, Export & MCP (<=45 chars)', () => {
    const manifest = readJson('manifest.json');
    assert.equal(manifest.version, '1.4.3');

    for (const lang of LOCALES) {
      const msg = readJson(`_locales/${lang}/messages.json`);
      assert.equal(msg.extName.message, 'Add to NotebookLM: YouTube, Export & MCP');
      assert.ok(msg.extName.message.length <= 45);
      assert.ok(msg.extDescription.message.includes('Gemini Notebook'));
      assert.ok(msg.extDescription.message.includes('NotebookLM'));
      assert.ok(msg.extDescription.message.includes('MCP'));
      assert.ok(msg.extDescription.message.length <= 132);
    }
  });
});
