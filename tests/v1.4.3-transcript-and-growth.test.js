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

function createMemoryStorage(initial = {}, { delayMs = 0, onGet = null, onSet = null } = {}) {
  const store = { ...initial };
  const tick = () => (delayMs > 0 ? new Promise(r => setTimeout(r, delayMs)) : Promise.resolve());
  return {
    store,
    async get(keys) {
      if (onGet) await onGet(keys);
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
      if (onSet) await onSet(items);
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
  storageDelayMs = 0,
  onStorageGet = null,
  onStorageSet = null
} = {}) {
  const bgSource = readText('background.js');
  const rpc = loadModule('lib/notebooklm-rpc.js');
  const reviewPrompt = loadModule('lib/review-prompt.js');
  const ytTranscript = loadModule('lib/youtube-transcript.js');
  const mergedTranscript = Object.assign(Object.create(ytTranscript), transcriptOverrides);

  const localStore = createMemoryStorage(localStorageInitial, {
    delayMs: storageDelayMs,
    onGet: onStorageGet,
    onSet: onStorageSet
  });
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
  const activeReviewGuards = vm.runInContext('activeReviewGuards', sandbox);
  Object.assign(NotebookLMAPI, apiOverrides);

  return {
    sandbox,
    NotebookLMAPI,
    addSource,
    handleMessage,
    activeReviewGuards,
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
          if (onTranscriptBtnClick) onTranscriptBtnClick(fakeWindow);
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
          Map,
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

  it('P1-2 (R2): already-expanded panel without boundVideoId is NEVER trusted on fast path; stale text is rejected while refreshed text is accepted', async () => {
    // Case A: expanded panel with missing videoId holds stale Video A text and never updates -> must fail safe (NO_TRANSCRIPT)
    const staleExpandedPanel = makeFakePanel({
      targetId: 'engagement-panel-searchable-transcript',
      visibility: 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED',
      boundVideoId: null,
      modernSegments: [{ ts: '0:00', text: 'STALE VIDEO A CONTENT' }]
    });

    const staleRun = await runExtractInFakeYouTubeDom({
      url: 'https://www.youtube.com/watch?v=videoB12345',
      targetVideoId: 'videoB12345',
      flexyVideoId: 'videoB12345',
      panels: [staleExpandedPanel]
    });
    assert.equal(staleRun.transcriptBtnClicked, true, 'must NOT take fast path when boundVideoId is absent');
    assert.equal(staleRun.result.error, 'NO_TRANSCRIPT', 'unchanged stale expanded panel without videoId must be rejected');
    assert.equal(staleRun.result.segments.length, 0);

    // Case B: clicking transcriptBtn refreshes the expanded panel in-place with Video B text -> must succeed
    const refreshingPanel = makeFakePanel({
      targetId: 'engagement-panel-searchable-transcript',
      visibility: 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED',
      boundVideoId: null,
      modernSegments: [{ ts: '0:00', text: 'STALE VIDEO A CONTENT' }]
    });
    const refreshedRun = await runExtractInFakeYouTubeDom({
      url: 'https://www.youtube.com/watch?v=videoB12345',
      targetVideoId: 'videoB12345',
      flexyVideoId: 'videoB12345',
      panels: [refreshingPanel],
      onTranscriptBtnClick: () => {
        refreshingPanel.state.modernSegments = [{ ts: '0:00', text: 'FRESH VIDEO B TRANSCRIPT' }];
      }
    });
    assert.equal(refreshedRun.transcriptBtnClicked, true);
    assert.deepEqual(JSON.parse(JSON.stringify(refreshedRun.result.segments)), [
      { timestamp: '0:00', text: 'FRESH VIDEO B TRANSCRIPT' }
    ]);
  });

  it('P1-2 (R2): VIDEO_MISMATCH after SPA navigation does NOT close user-opened transcript panel on the new video', async () => {
    const newVideoPanel = makeFakePanel({
      targetId: 'engagement-panel-searchable-transcript',
      visibility: 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN',
      boundVideoId: 'videoC99999'
    });

    const run = await runExtractInFakeYouTubeDom({
      url: 'https://www.youtube.com/watch?v=videoB12345',
      targetVideoId: 'videoB12345',
      flexyVideoId: 'videoB12345',
      panels: [newVideoPanel],
      onTranscriptBtnClick: fakeWindow => {
        // User navigates away to video C and opens transcript panel there
        fakeWindow.location.search = '?v=videoC99999';
        newVideoPanel.state.visibility = 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED';
        newVideoPanel.state.modernSegments = [{ ts: '0:00', text: 'Video C line' }];
      }
    });

    assert.equal(run.result.error, 'VIDEO_MISMATCH');
    assert.equal(newVideoPanel.state.closedClicks, 0, 'finally must NOT close a panel opened on another video');
  });

  it('P1 (R3): hidden panel with stale Video A text reopened without boundVideoId is rejected until text actually changes', async () => {
    // Reopening hidden panel with unchanged OLD VIDEO A must be rejected
    const reopenedStalePanel = makeFakePanel({
      targetId: 'engagement-panel-searchable-transcript',
      visibility: 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN',
      boundVideoId: null,
      modernSegments: [{ ts: '0:00', text: 'OLD VIDEO A' }]
    });

    const staleReopen = await runExtractInFakeYouTubeDom({
      url: 'https://www.youtube.com/watch?v=videoB12345',
      targetVideoId: 'videoB12345',
      flexyVideoId: 'videoB12345',
      panels: [reopenedStalePanel],
      onTranscriptBtnClick: () => {
        reopenedStalePanel.state.visibility = 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED';
        // Still holds OLD VIDEO A (not yet refreshed for video B)
      }
    });
    assert.equal(staleReopen.result.error, 'NO_TRANSCRIPT', 'reopened hidden panel with unchanged old text must be rejected');
    assert.equal(staleReopen.result.segments.length, 0);
    assert.equal(reopenedStalePanel.state.closedClicks, 1, 'panel opened by us must still be closed in finally');

    // Reopening hidden panel that replaces OLD VIDEO A with FRESH VIDEO B must succeed
    const refreshedHiddenPanel = makeFakePanel({
      targetId: 'engagement-panel-searchable-transcript',
      visibility: 'ENGAGEMENT_PANEL_VISIBILITY_HIDDEN',
      boundVideoId: null,
      modernSegments: [{ ts: '0:00', text: 'OLD VIDEO A' }]
    });
    const freshReopen = await runExtractInFakeYouTubeDom({
      url: 'https://www.youtube.com/watch?v=videoB12345',
      targetVideoId: 'videoB12345',
      flexyVideoId: 'videoB12345',
      panels: [refreshedHiddenPanel],
      onTranscriptBtnClick: () => {
        refreshedHiddenPanel.state.visibility = 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED';
        refreshedHiddenPanel.state.modernSegments = [{ ts: '0:00', text: 'FRESH VIDEO B' }];
      }
    });
    assert.deepEqual(JSON.parse(JSON.stringify(freshReopen.result.segments)), [
      { timestamp: '0:00', text: 'FRESH VIDEO B' }
    ]);
  });

  it('P2 (R3): pre-existing expanded empty panel without boundVideoId accepts fresh transcript once populated', async () => {
    const emptyExpandedPanel = makeFakePanel({
      targetId: 'engagement-panel-searchable-transcript',
      visibility: 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED',
      boundVideoId: null,
      modernSegments: []
    });

    const run = await runExtractInFakeYouTubeDom({
      url: 'https://www.youtube.com/watch?v=videoB12345',
      targetVideoId: 'videoB12345',
      flexyVideoId: 'videoB12345',
      panels: [emptyExpandedPanel],
      onTranscriptBtnClick: () => {
        emptyExpandedPanel.state.modernSegments = [{ ts: '0:00', text: 'LOADED VIDEO B' }];
      }
    });

    assert.equal(run.transcriptBtnClicked, true);
    assert.deepEqual(JSON.parse(JSON.stringify(run.result.segments)), [
      { timestamp: '0:00', text: 'LOADED VIDEO B' }
    ]);
    assert.equal(emptyExpandedPanel.state.closedClicks, 0, 'pre-existing expanded panel must not be closed by finally');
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
          isUnlisted: false,
          isCrawlable: true,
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
          isUnlisted: false,
          isCrawlable: true,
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
          isUnlisted: false,
          isCrawlable: true,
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
          isUnlisted: false,
          isCrawlable: true,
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

  it('P2 (R2): non-auth addTextSource exceptions are sanitized in both isPrivate and pollResult ERROR branches while auth errors remain intact', async () => {
    const rawRpcErr = new Error('RPC call failed: 500 Internal izAoDd');
    const authErr = new Error('RPC call failed: 401');
    authErr.status = 401;
    authErr.isAuthError = true;

    // 1. Private branch: non-auth error -> sanitized
    const { addSource: addPrivateFail } = loadBackgroundHarness({
      apiOverrides: {
        addTextSource: async () => { throw rawRpcErr; }
      },
      transcriptOverrides: {
        getVideoAccessInfo: async () => ({
          videoId: 'priv1234567',
          title: 'Private Lesson',
          channel: 'School',
          isPrivate: true,
          matchesTab: true
        }),
        extractTranscriptFromTab: async () => ({
          videoId: 'priv1234567',
          title: 'Private Lesson',
          channel: 'School',
          segments: [{ timestamp: '0:00', text: 'Private line' }]
        })
      }
    });
    const privFailRes = await addPrivateFail('nb-1', 'https://www.youtube.com/watch?v=priv1234567', TOKENS, { tabId: 77 });
    assert.equal(privFailRes.error, "Couldn't add this video");

    // 2. Private branch: auth error -> preserved
    const { addSource: addPrivateAuth } = loadBackgroundHarness({
      apiOverrides: {
        addTextSource: async () => { throw authErr; }
      },
      transcriptOverrides: {
        getVideoAccessInfo: async () => ({
          videoId: 'priv1234567',
          title: 'Private Lesson',
          channel: 'School',
          isPrivate: true,
          matchesTab: true
        }),
        extractTranscriptFromTab: async () => ({
          videoId: 'priv1234567',
          title: 'Private Lesson',
          channel: 'School',
          segments: [{ timestamp: '0:00', text: 'Private line' }]
        })
      }
    });
    const privAuthRes = await addPrivateAuth('nb-1', 'https://www.youtube.com/watch?v=priv1234567', TOKENS, { tabId: 77 });
    assert.ok(privAuthRes.error.includes('401'));

    // 3. Poll ERROR fallback branch: non-auth error -> sanitized
    const sourceUuid = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
    const { addSource: addPollFail } = loadBackgroundHarness({
      apiOverrides: {
        addSource: async () => makeWrbResponse('izAoDd', [[[[sourceUuid], 'Unlisted', [null, null, null, null, 9]]]]),
        getNotebook: async () => ({
          id: 'nb-1',
          title: 'NB',
          sources: [{ id: sourceUuid, title: 'Unlisted', type: 'youtube', typeCode: 9, status: 3 }]
        }),
        deleteSources: async () => 'ok',
        addTextSource: async () => { throw rawRpcErr; }
      },
      transcriptOverrides: {
        getVideoAccessInfo: async () => ({
          videoId: 'unli1234567',
          title: 'Unlisted Talk',
          channel: 'Author',
          isPrivate: false,
          isUnlisted: false,
          isCrawlable: true,
          matchesTab: true
        }),
        extractTranscriptFromTab: async () => ({
          videoId: 'unli1234567',
          title: 'Unlisted Talk',
          channel: 'Author',
          segments: [{ timestamp: '0:00', text: 'Line 1' }]
        })
      }
    });
    const pollFailRes = await addPollFail('nb-1', 'https://www.youtube.com/watch?v=unli1234567', TOKENS, {
      tabId: 42,
      pollIntervalMs: 1,
      maxWaitMs: 50
    });
    assert.equal(pollFailRes.error, "Couldn't add this video");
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

  it('P1-1 (R2): background port guard releases claim if popup disconnects mid-flight INSIDE claimShow storage await, and cleans map on show:false', async () => {
    let disconnectDuringClaim = null;
    let getHookFired = false;
    const { handleMessage, connectListener, localStore, activeReviewGuards } = loadBackgroundHarness({
      localStorageInitial: { importSuccessCount: 5 },
      storageDelayMs: 5,
      onStorageGet: async () => {
        if (disconnectDuringClaim && !getHookFired) {
          getHookFired = true;
          // Fires AFTER handleMessage entered reviewPromptController.claimShow() and awaited storage.local.get
          disconnectDuringClaim();
        }
      }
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
    disconnectDuringClaim = disconnectHandler;
    const claimRes = await handleMessage({ cmd: 'review-prompt-claim', guardId: 'g1' }, fakePort.sender);
    assert.equal(getHookFired, true, 'disconnect must actually fire inside claimShow storage.local.get');
    assert.equal(claimRes.show, false);
    assert.equal(localStore.store.importSuccessCount, 5, 'mid-flight close must restore importSuccessCount');
    assert.equal(Number(localStore.store.reviewPromptShownCount || 0), 0, 'mid-flight close must not burn a show');
    assert.equal(activeReviewGuards.has('g1'), false, 'guard entry must be cleaned up');

    // Verify show:false cleans up activeReviewGuards immediately (no memory leak)
    localStore.store.importSuccessCount = 1;
    const fakePortNoShow = {
      name: 'review-prompt-guard:g-noshow',
      sender: fakePort.sender,
      onMessage: { addListener: () => {} },
      onDisconnect: { addListener: () => {} },
      disconnect: () => {}
    };
    connectListener(fakePortNoShow);
    const noShowRes = await handleMessage({ cmd: 'review-prompt-claim', guardId: 'g-noshow' }, fakePort.sender);
    assert.equal(noShowRes.show, false);
    assert.equal(activeReviewGuards.has('g-noshow'), false, 'guard entry must be deleted when claim.show is false');
    localStore.store.importSuccessCount = 5;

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
    await new Promise(r => setTimeout(r, 80));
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
    await new Promise(r => setTimeout(r, 80));
    assert.equal(localStore.store.reviewPromptShownCount, 1);
    assert.equal(localStore.store.importSuccessCount, 0);
  });

  function createPopupTestHarness({ currentTab = null, permissionsGranted = false } = {}) {
    const popupSource = readText('popup/popup.js');
    const ReviewPrompt = loadModule('lib/review-prompt.js');

    const sentMessages = [];
    const callOrder = [];
    const windowListeners = {};
    const timers = [];
    const tabsCreated = [];
    const portEvents = [];

    function makeEl(tag) {
      const classes = new Set();
      const children = [];
      const listeners = {};
      const el = {
        tagName: tag.toUpperCase(),
        className: '',
        textContent: '',
        value: '',
        disabled: false,
        classList: {
          add: c => classes.add(c),
          remove: c => classes.delete(c),
          contains: c => classes.has(c) || el.className.split(/\s+/).includes(c)
        },
        appendChild: child => { children.push(child); return child; },
        remove: () => {
          el.removed = true;
          const idx = children.indexOf(el);
          if (idx >= 0) children.splice(idx, 1);
        },
        focus: () => {},
        select: () => {},
        addEventListener: (ev, fn) => { listeners[ev] = fn; },
        querySelector: sel => {
          if (sel === '.review-prompt') return children.find(c => c.className === 'review-prompt' && !c.removed) || null;
          return null;
        },
        _children: children,
        _listeners: listeners
      };
      return el;
    }

    const statusEl = makeEl('div');
    statusEl.className = 'status success';

    const rpcModule = loadModule('lib/notebooklm-rpc.js');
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
      NotebookLMRPC: rpcModule,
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
        NotebookLMRPC: rpcModule
      },
      document: {
        documentElement: { setAttribute: () => {}, removeAttribute: () => {} },
        addEventListener: () => {},
        createElement: tag => makeEl(tag),
        createTextNode: text => ({ textContent: text }),
        getElementById: () => makeEl('div')
      },
      ReviewPrompt,
      chrome: {
        permissions: {
          contains: async opts => {
            callOrder.push({ op: 'permissions.contains', origins: opts.origins });
            return permissionsGranted;
          },
          request: async opts => {
            callOrder.push({ op: 'permissions.request', origins: opts.origins });
            return true;
          }
        },
        storage: {
          sync: { get: async () => ({}), set: async () => {} },
          onChanged: { addListener: () => {} }
        },
        tabs: {
          create: opts => { tabsCreated.push(opts); }
        },
        runtime: {
          connect: opts => {
            const p = {
              name: opts?.name,
              postMessage: msg => portEvents.push({ type: 'post', msg }),
              disconnect: () => portEvents.push({ type: 'disconnect' })
            };
            return p;
          },
          sendMessage: (msg, cb) => {
            sentMessages.push(msg);
            callOrder.push({ op: `sendMessage:${msg.cmd}`, msg });
            if (typeof cb === 'function') {
              if (msg.cmd === 'review-prompt-claim') {
                cb({ show: true, claimedAt: 1000, previousState: { importSuccessCount: 5 } });
              } else if (msg.cmd === 'create-notebook') {
                cb({ notebook: { id: 'nb-new', name: msg.title, emoji: msg.emoji } });
              } else if (msg.cmd === 'list-notebooks') {
                cb({ notebooks: [{ id: 'nb-new', name: 'New NB', emoji: '📺' }] });
              } else {
                cb({ ok: true, success: true });
              }
            }
          }
        }
      }
    };
    ctx.globalThis = ctx;
    vm.createContext(ctx);
    vm.runInContext(popupSource, ctx, { filename: 'popup/popup.js' });
    vm.runInContext(
      `statusDiv = __statusEl;
       notebookSelect = __nbSelect;
       addBtn = __addBtn;
       addPdfBtn = __addPdfBtn;
       parseCommentsBtn = __parseBtn;
       newNotebookBtn = __newNbBtn;
       openNotebookBtn = __openNbBtn;
       newNotebookModal = __modal;
       newNotebookInput = __modalInput;
       modalCreate = __modalCreate;
       currentTab = __currentTab;`,
      Object.assign(ctx, {
        __statusEl: statusEl,
        __nbSelect: Object.assign(makeEl('select'), { value: 'nb-1' }),
        __addBtn: makeEl('button'),
        __addPdfBtn: makeEl('button'),
        __parseBtn: makeEl('button'),
        __newNbBtn: makeEl('button'),
        __openNbBtn: makeEl('button'),
        __modal: makeEl('div'),
        __modalInput: Object.assign(makeEl('input'), { value: 'My Notebook' }),
        __modalCreate: makeEl('button'),
        __currentTab: currentTab
      })
    );
    return { ctx, statusEl, sentMessages, callOrder, windowListeners, timers, tabsCreated, portEvents };
  }

  it('Mutation #3 + P2 (R2): popup.js tests early pagehide, Rate click, Later click, 2500ms timer, and showStatus() clearing prompt mid-timer', async () => {
    // 1. Early pagehide BEFORE 2500ms -> releases
    const h1 = createPopupTestHarness();
    await vm.runInContext('maybeShowReviewPrompt()', h1.ctx);
    h1.windowListeners.pagehide();
    assert.ok(h1.sentMessages.some(m => m.cmd === 'review-prompt-release' && m.claimedAt === 1000));

    // 2. Clicking Rate -> confirms, sends review-prompt-rate, opens REVIEWS_URL, subsequent pagehide does NOT release
    const h2 = createPopupTestHarness();
    await vm.runInContext('maybeShowReviewPrompt()', h2.ctx);
    const prompt2 = h2.statusEl.querySelector('.review-prompt');
    const rateBtn = prompt2._children[1]._children[0];
    await rateBtn._listeners.click();
    assert.ok(h2.portEvents.some(e => e.type === 'post' && e.msg.type === 'confirmed'));
    assert.ok(h2.sentMessages.some(m => m.cmd === 'review-prompt-rate'));
    assert.ok(h2.tabsCreated.some(t => t.url.includes('utm_medium=review_prompt')));
    h2.windowListeners.pagehide();
    assert.equal(h2.sentMessages.some(m => m.cmd === 'review-prompt-release'), false, 'Rate click must prevent release on pagehide');

    // 3. Clicking Not now -> confirms, sends review-prompt-dismiss, subsequent pagehide does NOT release
    const h3 = createPopupTestHarness();
    await vm.runInContext('maybeShowReviewPrompt()', h3.ctx);
    const prompt3 = h3.statusEl.querySelector('.review-prompt');
    const laterBtn = prompt3._children[1]._children[1];
    await laterBtn._listeners.click();
    assert.ok(h3.portEvents.some(e => e.type === 'post' && e.msg.type === 'confirmed'));
    assert.ok(h3.sentMessages.some(m => m.cmd === 'review-prompt-dismiss'));
    h3.windowListeners.pagehide();
    assert.equal(h3.sentMessages.some(m => m.cmd === 'review-prompt-release'), false, 'Later click must prevent release on pagehide');

    // 4. Waiting past 2500ms timer -> confirms, subsequent pagehide does NOT release
    const h4 = createPopupTestHarness();
    await vm.runInContext('maybeShowReviewPrompt()', h4.ctx);
    const confirmTimer = h4.timers.find(t => t.ms === 2500);
    assert.ok(confirmTimer, '2500ms confirmation timer must be scheduled');
    confirmTimer.fn();
    assert.ok(h4.portEvents.some(e => e.type === 'post' && e.msg.type === 'confirmed'));
    h4.windowListeners.pagehide();
    assert.equal(h4.sentMessages.some(m => m.cmd === 'review-prompt-release'), false, '2500ms timer must prevent release on pagehide');

    // 5. P2 (R2): showStatus() replacing statusDiv within 2500ms cancels timer and releases unconfirmed show immediately
    const h5 = createPopupTestHarness();
    await vm.runInContext('maybeShowReviewPrompt()', h5.ctx);
    const timer5 = h5.timers.find(t => t.ms === 2500);
    vm.runInContext('showStatus("loading", "Adding to notebook...")', h5.ctx);
    assert.equal(timer5.cleared, true, 'showStatus must cancel pending 2500ms confirmation timer');
    assert.ok(h5.sentMessages.some(m => m.cmd === 'review-prompt-release' && m.claimedAt === 1000), 'showStatus must release unconfirmed claim');
    assert.equal(h5.portEvents.some(e => e.type === 'post' && e.msg.type === 'confirmed'), false, 'disappeared prompt must NOT be confirmed');
  });

  it('P1-3 + P2 (R2): both handleAddToNotebook and handleCreateNotebook request m.youtube.com permission BEFORE sending RPCs', async () => {
    const mobileTab = { id: 99, url: 'https://m.youtube.com/watch?v=pTsv_GAPvUw', title: 'Mobile Video' };

    // 1. handleAddToNotebook requests permission BEFORE add-source
    const hAdd = createPopupTestHarness({ currentTab: mobileTab, permissionsGranted: false });
    vm.runInContext('youtubePageType = "video"; notebooks = [{ id: "nb-1", name: "NB", emoji: "📓" }];', hAdd.ctx);
    await vm.runInContext('handleAddToNotebook()', hAdd.ctx);
    const addOps = hAdd.callOrder.map(x => x.op);
    const reqIdxAdd = addOps.indexOf('permissions.request');
    const srcIdxAdd = addOps.indexOf('sendMessage:add-source');
    assert.ok(reqIdxAdd >= 0, 'handleAddToNotebook must request optional m.youtube.com permission');
    assert.ok(srcIdxAdd > reqIdxAdd, `permissions.request must run BEFORE add-source, got ${JSON.stringify(addOps)}`);

    // 2. handleCreateNotebook requests permission BEFORE create-notebook AND BEFORE add-source
    const hCreate = createPopupTestHarness({ currentTab: mobileTab, permissionsGranted: false });
    vm.runInContext('loadNotebooks = async () => {};', hCreate.ctx);
    await vm.runInContext('handleCreateNotebook()', hCreate.ctx);
    const createOps = hCreate.callOrder.map(x => x.op);
    const reqIdxCreate = createOps.indexOf('permissions.request');
    const nbIdxCreate = createOps.indexOf('sendMessage:create-notebook');
    const srcIdxCreate = createOps.indexOf('sendMessage:add-source');
    assert.ok(reqIdxCreate >= 0, 'handleCreateNotebook must request optional m.youtube.com permission');
    assert.ok(nbIdxCreate > reqIdxCreate, `permissions.request must run BEFORE create-notebook, got ${JSON.stringify(createOps)}`);
    assert.ok(srcIdxCreate > nbIdxCreate, `add-source must run after create-notebook, got ${JSON.stringify(createOps)}`);
  });
});

describe('v1.4.3 ASO extName, UTM links, and non-www YouTube permission handling', () => {
  it('popup/popup.js passes tabId on both add-source paths, adds NO extra transcript button, and has no 500ms delay', () => {
    const popupJs = readText('popup/popup.js');
    const popupHtml = readText('popup/popup.html');

    assert.equal(/transcript-btn|parse-transcript/i.test(popupHtml), false);
    const addSourceMatches = popupJs.match(/cmd:\s*['"]add-source['"][\s\S]{0,160}tabId:\s*currentTab\.id/g) || [];
    assert.equal(addSourceMatches.length, 2, 'both handleAddToNotebook and handleCreateNotebook must pass tabId');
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
    assert.equal(manifest.version, '1.4.4');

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
