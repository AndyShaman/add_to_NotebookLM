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

function loadBackgroundHarness({
  apiOverrides = {},
  transcriptOverrides = {}
} = {}) {
  const bgSource = readText('background.js');
  const rpc = loadModule('lib/notebooklm-rpc.js');
  const reviewPrompt = loadModule('lib/review-prompt.js');
  const ytTranscript = loadModule('lib/youtube-transcript.js');

  const mergedTranscript = Object.assign(Object.create(ytTranscript), transcriptOverrides);

  let messageListener = null;
  const chromeMock = {
    runtime: {
      id: 'test-ext-id',
      getURL: p => `chrome-extension://test-ext-id/${p}`,
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
      onMessage: {
        addListener: fn => {
          messageListener = fn;
        }
      }
    },
    storage: {
      local: {
        get: async () => ({}),
        set: async () => {},
        remove: async () => {}
      },
      sync: {
        get: async () => ({ selectedAccount: 0 }),
        set: async () => {}
      },
      session: {
        get: async () => ({}),
        set: async () => {},
        remove: async () => {}
      },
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
  Object.assign(NotebookLMAPI, apiOverrides);

  return {
    sandbox,
    NotebookLMAPI,
    addSource,
    messageListener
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
    assert.equal(parsed.sources[3].status, 2, 'missing source[3][1] must default to READY (2)');
  });

  it('extractAddedSourceIds parses newly created source UUIDs from izAoDd response', () => {
    const rpc = loadModule('lib/notebooklm-rpc.js');
    assert.equal(typeof rpc.extractAddedSourceIds, 'function');

    const izInner = [[
      [['aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'], 'Video Title', [null, null, null, null, 9]],
      [['bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'], 'Second Video', [null, null, null, null, 9]]
    ]];
    const ids = rpc.extractAddedSourceIds(makeWrbResponse('izAoDd', izInner));
    assert.deepEqual(ids, [
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
    ]);

    assert.deepEqual(rpc.extractAddedSourceIds('invalid payload'), []);
    assert.deepEqual(rpc.extractAddedSourceIds(null), []);
  });
});

describe('v1.4.3 YouTubeTranscript pure helpers', () => {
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

  it('normalizes segments and formats clean Markdown without technical jargon, chunking over maxWordsPerPart', () => {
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
    assert.ok(parts[0].text.includes('# Marketing Workshop'));
    assert.ok(parts[0].text.includes('https://www.youtube.com/watch?v=pTsv_GAPvUw'));
    assert.ok(parts[0].text.includes('[0:00] Hello world'));
    assert.ok(parts[0].text.includes('No timestamp line'));

    // Chunking when word count exceeds maxWordsPerPart
    const bigSegments = Array.from({ length: 12 }, (_, i) => ({
      timestamp: `0:${String(i).padStart(2, '0')}`,
      text: 'word '.repeat(25).trim()
    }));
    const chunked = yt.formatTranscriptParts(
      { videoId: 'vid12345678', title: 'Long Stream', channel: '' },
      bigSegments,
      { maxWordsPerPart: 100 }
    );
    assert.ok(chunked.length >= 3, `expected >= 3 parts, got ${chunked.length}`);
    assert.equal(chunked[0].title, 'Long Stream (Part 1)');
    assert.equal(chunked[1].title, 'Long Stream (Part 2)');
  });
});

describe('v1.4.3 background.js invisible YouTube transcript auto-fallback', () => {
  const TOKENS = { at: 'token-at', bl: 'boq_bl', authuser: 0 };

  it('public YouTube video that settles to READY keeps native source and never extracts transcript', async () => {
    let transcriptCalled = false;
    let deletedIds = null;
    const { addSource } = loadBackgroundHarness({
      apiOverrides: {
        addSource: async () =>
          makeWrbResponse('izAoDd', [[[['src-ok-1'], 'Public Video', [null, null, null, null, 9]]]]),
        getNotebook: async () => ({
          id: 'nb-1',
          title: 'NB',
          sources: [{ id: 'src-ok-1', title: 'Public Video', type: 'youtube', typeCode: 9, status: 2 }]
        }),
        deleteSources: async (_nb, ids) => {
          deletedIds = ids;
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
    assert.equal(transcriptCalled, false);
    assert.equal(deletedIds, null);
  });

  it('unlisted video whose NotebookLM source fails with status=3 silently deletes stub and imports transcript', async () => {
    let pollCount = 0;
    let deletedIds = null;
    let uploadedText = null;
    const { addSource } = loadBackgroundHarness({
      apiOverrides: {
        addSource: async () =>
          makeWrbResponse('izAoDd', [[[['src-bad-1'], 'Unlisted Talk', [null, null, null, null, 9]]]]),
        getNotebook: async () => {
          pollCount += 1;
          const status = pollCount === 1 ? 1 : 3;
          return {
            id: 'nb-1',
            title: 'NB',
            sources: [{ id: 'src-bad-1', title: 'Unlisted Talk', type: 'youtube', typeCode: 9, status }]
          };
        },
        deleteSources: async (_nb, ids) => {
          deletedIds = ids;
          return { deleted: ids.length, failed: 0 };
        },
        addTextSource: async (nbId, text, title) => {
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
          segments: [
            { timestamp: '0:00', text: 'First sentence' },
            { timestamp: '0:10', text: 'Second sentence' }
          ]
        })
      }
    });

    const res = await addSource('nb-1', 'https://www.youtube.com/watch?v=pTsv_GAPvUw', TOKENS, {
      tabId: 42,
      pollIntervalMs: 1,
      maxWaitMs: 100
    });
    assert.deepEqual(JSON.parse(JSON.stringify(res)), { success: true });
    assert.deepEqual(Array.from(deletedIds), ['src-bad-1']);
    assert.equal(uploadedText.nbId, 'nb-1');
    assert.equal(uploadedText.title, 'Unlisted Talk');
    assert.ok(uploadedText.text.includes('[0:00] First sentence'));
  });

  it('private video skips URL RPC and uploads transcript directly', async () => {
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

    const res = await addSource('nb-1', 'https://www.youtube.com/watch?v=priv1234567', TOKENS, {
      tabId: 77
    });
    assert.deepEqual(JSON.parse(JSON.stringify(res)), { success: true });
    assert.equal(urlRpcCalled, false);
    assert.equal(uploadedText.title, 'Private Lesson');
    assert.ok(uploadedText.text.includes('[0:00] Private content'));
  });

  it('auth errors on addSource are never masked by transcript fallback', async () => {
    let transcriptCalled = false;
    const authErr = new Error('RPC call failed: 401');
    authErr.status = 401;
    authErr.isAuthError = true;

    const { addSource } = loadBackgroundHarness({
      apiOverrides: {
        addSource: async () => {
          throw authErr;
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
        extractTranscriptFromTab: async () => {
          transcriptCalled = true;
          return { segments: [{ timestamp: '0:00', text: 'x' }] };
        }
      }
    });

    const res = await addSource('nb-1', 'https://www.youtube.com/watch?v=pTsv_GAPvUw', TOKENS, {
      tabId: 42
    });
    assert.ok(res.error && res.error.includes('401'));
    assert.equal(transcriptCalled, false);
  });

  it('returns clean error and deletes broken stub when restricted video has no transcript', async () => {
    let deletedIds = null;
    const { addSource } = loadBackgroundHarness({
      apiOverrides: {
        addSource: async () =>
          makeWrbResponse('izAoDd', [[[['src-bad-2'], 'No Subs', [null, null, null, null, 9]]]]),
        getNotebook: async () => ({
          id: 'nb-1',
          title: 'NB',
          sources: [{ id: 'src-bad-2', title: 'No Subs', type: 'youtube', typeCode: 9, status: 3 }]
        }),
        deleteSources: async (_nb, ids) => {
          deletedIds = ids;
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
        extractTranscriptFromTab: async () => ({
          videoId: 'nosub123456',
          title: 'No Subs',
          channel: '',
          segments: [],
          error: 'NO_TRANSCRIPT'
        })
      }
    });

    const res = await addSource('nb-1', 'https://www.youtube.com/watch?v=nosub123456', TOKENS, {
      tabId: 42,
      pollIntervalMs: 1,
      maxWaitMs: 50
    });
    assert.deepEqual(Array.from(deletedIds), ['src-bad-2']);
    assert.ok(typeof res.error === 'string' && res.error.length > 0);
  });
});

describe('v1.4.3 UX, ReviewPrompt conversion fix, ASO extName, and UTM links', () => {
  it('popup/popup.js passes tabId on add-source, adds NO extra transcript button, and removes 500ms delay before review prompt', () => {
    const popupJs = readText('popup/popup.js');
    const popupHtml = readText('popup/popup.html');

    assert.equal(/transcript-btn|parse-transcript/i.test(popupHtml), false, 'popup must NOT add an extra transcript button');
    assert.match(popupJs, /cmd:\s*['"]add-source['"][\s\S]{0,200}tabId:\s*currentTab\.id/);
    assert.equal(
      /setTimeout\([\s\S]{0,200}maybeShowReviewPrompt\(\)[\s\S]{0,60},\s*500\)/.test(popupJs),
      false,
      'popup.js must not delay showSuccessWithActions / maybeShowReviewPrompt by 500ms'
    );
    assert.match(
      popupJs,
      /pagehide/,
      'popup.js must release unconfirmed review-prompt claim on early pagehide'
    );
  });

  it('ReviewPrompt.REVIEWS_URL and README.md CWS links include UTM tracking', () => {
    const ReviewPrompt = loadModule('lib/review-prompt.js');
    assert.ok(ReviewPrompt.REVIEWS_URL.includes('utm_source=extension'));

    const readme = readText('README.md');
    const cwsLinks = readme.match(/https:\/\/chromewebstore\.google\.com\/detail\/[^\s)"']+/g) || [];
    assert.ok(cwsLinks.length >= 2);
    for (const link of cwsLinks) {
      assert.ok(link.includes('utm_source=github'), `README CWS link missing utm_source=github: ${link}`);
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
