const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');

function readText(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

function makeHomepageHtml(bl, at) {
  return `<html><script>WIZ_global_data = {"cfb2h":"${bl}","SNlM0e":"${at}"};</script></html>`;
}

function makeRpcResponse(rpcId, payloadObj) {
  const inner = JSON.stringify(payloadObj);
  const frame = JSON.stringify([['wrb.fr', rpcId, inner, null, null, null, 'generic']]);
  return `)]}'\n\n${frame}\n`;
}

function makeResponse({ ok = true, status = 200, url = 'https://notebook.google.com', text = '' } = {}) {
  return {
    ok,
    status,
    url,
    text: async () => text
  };
}

function loadBackground({ fetchImpl, storageSync = {}, storageLocal = {}, nowFn } = {}) {
  const code = readText('background.js');
  const messageListeners = [];
  const storageWrites = { local: [], sync: [], session: [] };

  const CustomDate = nowFn
    ? class extends Date {
        static now() {
          return nowFn();
        }
      }
    : Date;

  const sandbox = {
    console: { log() {}, error() {}, warn() {}, info() {} },
    Date: CustomDate,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    AbortController,
    crypto: globalThis.crypto,
    setTimeout: (fn, ms, ...args) => {
      const t = setTimeout(fn, ms, ...args);
      if (t && typeof t.unref === 'function') t.unref();
      return t;
    },
    clearTimeout,
    setInterval: (fn, ms, ...args) => {
      const t = setInterval(fn, ms, ...args);
      if (t && typeof t.unref === 'function') t.unref();
      return t;
    },
    clearInterval,
    fetch: fetchImpl || (async () => {
      throw new Error('Unexpected fetch');
    }),
    importScripts: (...relPaths) => {
      for (const rel of relPaths) {
        vm.runInContext(readText(rel), sandbox, { filename: rel });
      }
    },
    chrome: {
      runtime: {
        id: 'test-ext-id',
        getURL: rel => `chrome-extension://test-ext-id/${rel || ''}`,
        onInstalled: { addListener() {} },
        onStartup: { addListener() {} },
        onMessage: { addListener: fn => messageListeners.push(fn) }
      },
      alarms: {
        onAlarm: { addListener() {} },
        clear: async () => {},
        create: async () => {}
      },
      contextMenus: {
        onClicked: { addListener() {} },
        create() {},
        removeAll() {}
      },
      storage: {
        sync: {
          get: async () => ({ selectedAccount: 0, ...storageSync }),
          set: async obj => {
            storageWrites.sync.push(obj);
          }
        },
        local: {
          get: async () => ({ mcpEnabled: false, mcpAllowDelete: false, ...storageLocal }),
          set: async obj => {
            storageWrites.local.push(obj);
          },
          remove: async () => {}
        },
        session: {
          get: async () => ({}),
          set: async obj => {
            storageWrites.session.push(obj);
          },
          remove: async () => {}
        }
      },
      windows: { getLastFocused: async () => ({ id: 1 }) },
      tabs: { query: async () => [] },
      debugger: {
        attach: async () => {},
        detach: async () => {},
        sendCommand: async () => ({ data: '' })
      }
    }
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;

  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'background.js' });

  const api = vm.runInContext('NotebookLMAPI', sandbox);
  const handleMessage = vm.runInContext('handleMessage', sandbox);
  const mcpHandlers = vm.runInContext('mcpHandlers', sandbox);

  return { sandbox, api, handleMessage, mcpHandlers, storageWrites };
}

describe('NotebookLMAPI in-memory token caching, deduplication, and single-retry recovery', () => {
  it('caches tokens per authuser within TTL and returns identical tokens with one fetch', async () => {
    let now = 1_000_000;
    let fetchCount = 0;

    const { api, storageWrites } = loadBackground({
      nowFn: () => now,
      fetchImpl: async url => {
        fetchCount++;
        assert.equal(url, 'https://notebook.google.com');
        return makeResponse({ text: makeHomepageHtml('bl-v1', 'at-v1') });
      }
    });

    const first = await api.getTokens(0);
    now += 60_000; // 1 minute later (within 10m TTL)
    const second = await api.getTokens(0);

    assert.equal(fetchCount, 1);
    assert.deepEqual({ ...first }, { bl: 'bl-v1', at: 'at-v1', authuser: 0 });
    assert.deepEqual({ ...second }, { ...first });
    assert.equal(second, first);

    // Ensure tokens are never persisted to any chrome.storage area
    assert.equal(storageWrites.local.length, 0);
    assert.equal(storageWrites.sync.length, 0);
    assert.equal(storageWrites.session.length, 0);
  });

  it('refetches tokens after TTL expires', async () => {
    let now = 1_000_000;
    let fetchCount = 0;

    const { api } = loadBackground({
      nowFn: () => now,
      fetchImpl: async () => {
        fetchCount++;
        return makeResponse({ text: makeHomepageHtml(`bl-v${fetchCount}`, `at-v${fetchCount}`) });
      }
    });

    const first = await api.getTokens(0);
    assert.equal(fetchCount, 1);
    assert.deepEqual({ ...first }, { bl: 'bl-v1', at: 'at-v1', authuser: 0 });

    // Advance past TTL
    now += api.TOKEN_CACHE_TTL_MS + 1;
    const second = await api.getTokens(0);
    assert.equal(fetchCount, 2);
    assert.deepEqual({ ...second }, { bl: 'bl-v2', at: 'at-v2', authuser: 0 });
  });

  it('stores separate cache entries per authuser and never leaks tokens across accounts', async () => {
    const requestedUrls = [];

    const { api } = loadBackground({
      fetchImpl: async url => {
        requestedUrls.push(url);
        if (url.includes('authuser=1')) {
          return makeResponse({ url, text: makeHomepageHtml('bl-acc1', 'at-acc1') });
        }
        return makeResponse({ url, text: makeHomepageHtml('bl-acc0', 'at-acc0') });
      }
    });

    const acc0 = await api.getTokens(0);
    const acc1 = await api.getTokens(1);
    const acc0Again = await api.getTokens(0);
    const acc1Again = await api.getTokens(1);

    assert.equal(requestedUrls.length, 2);
    assert.equal(requestedUrls[0], 'https://notebook.google.com');
    assert.equal(requestedUrls[1], 'https://notebook.google.com/?authuser=1&pageId=none');

    assert.deepEqual({ ...acc0 }, { bl: 'bl-acc0', at: 'at-acc0', authuser: 0 });
    assert.deepEqual({ ...acc1 }, { bl: 'bl-acc1', at: 'at-acc1', authuser: 1 });
    assert.equal(acc0Again, acc0);
    assert.equal(acc1Again, acc1);
  });

  it('deduplicates concurrent getTokens(0) calls into a single underlying fetch', async () => {
    let fetchCount = 0;
    let resolveFetch;

    const { api } = loadBackground({
      fetchImpl: () => {
        fetchCount++;
        return new Promise(resolve => {
          resolveFetch = () => resolve(makeResponse({ text: makeHomepageHtml('bl-shared', 'at-shared') }));
        });
      }
    });

    const p1 = api.getTokens(0);
    const p2 = api.getTokens(0);
    const p3 = api.getTokens(0);

    assert.equal(fetchCount, 1);
    resolveFetch();

    const [t1, t2, t3] = await Promise.all([p1, p2, p3]);
    assert.equal(fetchCount, 1);
    assert.deepEqual({ ...t1 }, { bl: 'bl-shared', at: 'at-shared', authuser: 0 });
    assert.equal(t2, t1);
    assert.equal(t3, t1);
  });

  it('clears in-flight map in finally when fetch fails so subsequent calls are not poisoned', async () => {
    let fetchCount = 0;

    const { api } = loadBackground({
      fetchImpl: async () => {
        fetchCount++;
        if (fetchCount === 1) {
          throw new Error('Network error');
        }
        return makeResponse({ text: makeHomepageHtml('bl-recovered', 'at-recovered') });
      }
    });

    await assert.rejects(() => api.getTokens(0), /Please login to NotebookLM first/);
    assert.equal(api.inFlightTokenFetches.size, 0);

    const recovered = await api.getTokens(0);
    assert.equal(fetchCount, 2);
    assert.deepEqual({ ...recovered }, { bl: 'bl-recovered', at: 'at-recovered', authuser: 0 });
  });

  it('supports forceRefresh and invalidateTokens(authuser) without affecting other accounts', async () => {
    let fetchCount = 0;

    const { api } = loadBackground({
      fetchImpl: async url => {
        fetchCount++;
        const acc = url.includes('authuser=1') ? 1 : 0;
        return makeResponse({
          url,
          text: makeHomepageHtml(`bl-${acc}-${fetchCount}`, `at-${acc}-${fetchCount}`)
        });
      }
    });

    const t0a = await api.getTokens(0);
    const t1a = await api.getTokens(1);
    assert.equal(fetchCount, 2);

    // forceRefresh on authuser=0 bypasses cache
    const t0b = await api.getTokens(0, { forceRefresh: true });
    assert.equal(fetchCount, 3);
    assert.notEqual(t0b.at, t0a.at);

    // authuser=1 should still be cached
    const t1b = await api.getTokens(1);
    assert.equal(fetchCount, 3);
    assert.deepEqual(t1b, t1a);

    // invalidateTokens(0) evicts only authuser=0
    api.invalidateTokens(0);
    const t1c = await api.getTokens(1);
    assert.equal(fetchCount, 3);
    assert.deepEqual(t1c, t1a);

    const t0c = await api.getTokens(0);
    assert.equal(fetchCount, 4);
    assert.notEqual(t0c.at, t0b.at);
  });

  it('performs only 1 homepage fetch across a sequential 3-step popup workflow via handleMessage', async () => {
    let homepageFetches = 0;
    let rpcCalls = 0;
    const notebookId = '11111111-2222-3333-4444-555555555555';

    const { handleMessage } = loadBackground({
      fetchImpl: async url => {
        if (url === 'https://notebook.google.com') {
          homepageFetches++;
          return makeResponse({ text: makeHomepageHtml('bl-popup', 'at-popup') });
        }
        rpcCalls++;
        if (url.includes('rpcids=CCqFvf')) {
          return makeResponse({ url, text: makeRpcResponse('CCqFvf', [notebookId]) });
        }
        if (url.includes('rpcids=izAoDd')) {
          return makeResponse({ url, text: makeRpcResponse('izAoDd', ['ok']) });
        }
        if (url.includes('rpcids=wXbhsf')) {
          return makeResponse({
            url,
            text: makeRpcResponse('wXbhsf', [[['My Notebook', [], notebookId, '📔']]])
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      }
    });

    const popupSender = {
      id: 'test-ext-id',
      url: 'chrome-extension://test-ext-id/popup/popup.html'
    };

    const created = await handleMessage({ cmd: 'create-notebook', title: 'My Notebook' }, popupSender);
    assert.equal(created.notebook.id, notebookId);

    const added = await handleMessage(
      { cmd: 'add-source', notebookId, url: 'https://example.com' },
      popupSender
    );
    assert.equal(added.success, true);

    const listed = await handleMessage({ cmd: 'list-notebooks' }, popupSender);
    assert.equal(listed.notebooks.length, 1);

    assert.equal(homepageFetches, 1);
    assert.equal(rpcCalls, 3);
  });

  it('retries a cached-token rpc once on HTTP 401 after invalidating and refreshing tokens', async () => {
    let homepageFetches = 0;
    const rpcTokensSeen = [];

    const { api } = loadBackground({
      fetchImpl: async (url, options = {}) => {
        if (url === 'https://notebook.google.com') {
          homepageFetches++;
          return makeResponse({
            text: makeHomepageHtml(`bl-v${homepageFetches}`, `at-v${homepageFetches}`)
          });
        }
        const bodyParams = new URLSearchParams(options.body);
        const at = bodyParams.get('at');
        rpcTokensSeen.push(at);
        if (at === 'at-v1') {
          return makeResponse({ ok: false, status: 401, url, text: 'Unauthorized' });
        }
        return makeResponse({ url, text: makeRpcResponse('wXbhsf', [[['Recovered', [], 'nb-1', '📔']]]) });
      }
    });

    const cached = await api.getTokens(0);
    assert.equal(homepageFetches, 1);

    const result = await api.rpc('wXbhsf', [null, 1, null, [2]], '/', cached);
    assert.equal(homepageFetches, 2);
    assert.deepEqual(rpcTokensSeen, ['at-v1', 'at-v2']);
    assert.ok(result.includes('Recovered'));

    // Subsequent getTokens(0) should now serve the refreshed v2 token from cache
    const after = await api.getTokens(0);
    assert.equal(homepageFetches, 2);
    assert.equal(after.at, 'at-v2');
  });

  it('retries a cached-token rpc once on application-level auth er frame', async () => {
    let homepageFetches = 0;
    const rpcTokensSeen = [];

    const { api } = loadBackground({
      fetchImpl: async (url, options = {}) => {
        if (url === 'https://notebook.google.com') {
          homepageFetches++;
          return makeResponse({
            text: makeHomepageHtml(`bl-v${homepageFetches}`, `at-v${homepageFetches}`)
          });
        }
        const at = new URLSearchParams(options.body).get('at');
        rpcTokensSeen.push(at);
        if (at === 'at-v1') {
          return makeResponse({
            url,
            text: `)]}'\n\n[["er",null,null,null,null,401,"UNAUTHENTICATED"]]\n`
          });
        }
        return makeResponse({ url, text: makeRpcResponse('wXbhsf', [[]]) });
      }
    });

    const cached = await api.getTokens(0);
    await api.rpc('wXbhsf', [null, 1, null, [2]], '/', cached);

    assert.equal(homepageFetches, 2);
    assert.deepEqual(rpcTokensSeen, ['at-v1', 'at-v2']);
  });

  it('surfaces the authorization error without looping on a second consecutive auth failure', async () => {
    let homepageFetches = 0;
    let rpcCalls = 0;

    const { api } = loadBackground({
      fetchImpl: async url => {
        if (url === 'https://notebook.google.com') {
          homepageFetches++;
          return makeResponse({
            text: makeHomepageHtml(`bl-v${homepageFetches}`, `at-v${homepageFetches}`)
          });
        }
        rpcCalls++;
        return makeResponse({ ok: false, status: 403, url, text: 'Forbidden' });
      }
    });

    const cached = await api.getTokens(0);
    await assert.rejects(
      () => api.rpc('wXbhsf', [null, 1, null, [2]], '/', cached),
      /RPC call failed: 403/
    );

    assert.equal(homepageFetches, 2);
    assert.equal(rpcCalls, 2); // 1 initial + 1 retry, no loop
  });

  it('does not invalidate cache or retry on non-auth RPC failures (e.g. HTTP 500)', async () => {
    let homepageFetches = 0;
    let rpcCalls = 0;

    const { api } = loadBackground({
      fetchImpl: async url => {
        if (url === 'https://notebook.google.com') {
          homepageFetches++;
          return makeResponse({ text: makeHomepageHtml('bl-v1', 'at-v1') });
        }
        rpcCalls++;
        return makeResponse({ ok: false, status: 500, url, text: 'Internal Server Error' });
      }
    });

    const cached = await api.getTokens(0);
    await assert.rejects(
      () => api.rpc('wXbhsf', [null, 1, null, [2]], '/', cached),
      /RPC call failed: 500/
    );

    assert.equal(homepageFetches, 1);
    assert.equal(rpcCalls, 1);
    // Cache should still be intact
    const stillCached = await api.getTokens(0);
    assert.equal(homepageFetches, 1);
    assert.equal(stillCached.at, 'at-v1');
  });

  it('retries askNotebook once on auth failure and surfaces second consecutive auth failure', async () => {
    let homepageFetches = 0;
    const askTokensSeen = [];
    let alwaysFailAsk = false;

    const { api } = loadBackground({
      fetchImpl: async (url, options = {}) => {
        if (url === 'https://notebook.google.com') {
          homepageFetches++;
          return makeResponse({
            text: makeHomepageHtml(`bl-v${homepageFetches}`, `at-v${homepageFetches}`)
          });
        }
        if (url.includes('rpcids=rLM1Ne')) {
          return makeResponse({
            url,
            text: makeRpcResponse('rLM1Ne', [['NB Title', [[['src-1'], 'Source 1']], 'nb-1']])
          });
        }
        if (url.includes('GenerateFreeFormStreamed')) {
          const at = new URLSearchParams(options.body).get('at');
          askTokensSeen.push(at);
          if (alwaysFailAsk || at === 'at-v1') {
            return makeResponse({ ok: false, status: 401, url, text: 'Unauthorized' });
          }
          const payload = JSON.stringify([['The answer is 42', null, null, null, [1]]]);
          return makeResponse({
            url,
            text: `)]}'\n\n${JSON.stringify([['wrb.fr', null, payload]])}\n`
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      }
    });

    const cached = await api.getTokens(0);
    const answer = await api.askNotebook('nb-1', 'What is the answer?', { tokens: cached });
    assert.equal(homepageFetches, 2);
    assert.deepEqual(askTokensSeen, ['at-v1', 'at-v2']);
    assert.equal(answer.text, 'The answer is 42');

    // Second consecutive failure must not loop
    alwaysFailAsk = true;
    askTokensSeen.length = 0;
    const cachedV2 = await api.getTokens(0);
    await assert.rejects(
      () => api.askNotebook('nb-1', 'Fail twice?', { tokens: cachedV2 }),
      /Ask request failed: 401/
    );
    assert.equal(homepageFetches, 3);
    assert.deepEqual(askTokensSeen, ['at-v2', 'at-v3']);
  });

  it('preserves mcpHandlers.ping hasSession semantics while honoring cache and optional forceRefresh', async () => {
    let homepageFetches = 0;
    let loggedIn = true;

    const { mcpHandlers } = loadBackground({
      fetchImpl: async url => {
        homepageFetches++;
        if (!loggedIn) {
          return makeResponse({
            url: 'https://accounts.google.com/ServiceLogin',
            text: '<html>Sign in</html>'
          });
        }
        return makeResponse({ url, text: makeHomepageHtml('bl-mcp', 'at-mcp') });
      }
    });

    const ping1 = await mcpHandlers.ping({});
    assert.equal(ping1.hasSession, true);
    assert.equal(homepageFetches, 1);

    // Second ping uses cached token
    const ping2 = await mcpHandlers.ping({});
    assert.equal(ping2.hasSession, true);
    assert.equal(homepageFetches, 1);

    // Explicit forceRefresh checks live session and reflects logout
    loggedIn = false;
    const ping3 = await mcpHandlers.ping({ forceRefresh: true });
    assert.equal(ping3.hasSession, false);
    assert.equal(homepageFetches, 2);
  });
});
