const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { PassThrough } = require('node:stream');

const NotebookLMRPC = require('../lib/notebooklm-rpc.js');
const NotebookLMExport = require('../lib/notebooklm-export.js');
const McpProtocol = require('../lib/mcp-protocol.js');
const McpBridgeClient = require('../lib/mcp-bridge-client.js');
const ServerProtocol = require('../mcp-server/lib/protocol.js');
const McpStdioServer = require('../mcp-server/lib/mcp-stdio.js');

const ROOT = path.resolve(__dirname, '..');

function readText(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

function loadBackgroundVm({
  focusedWindowIds = [1],
  tabById = {},
  storageSync = { selectedAccount: 0 },
  storageLocal = { mcpEnabled: false, mcpAllowDelete: false },
  storageSession = {}
} = {}) {
  const code = readText('background.js');
  let focusCallIdx = 0;
  const sessionData = { ...storageSession };
  const localData = { ...storageLocal };
  const syncData = { ...storageSync };

  const sandbox = {
    console: { log() {}, error() {}, warn() {}, info() {} },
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
    setInterval: () => 1,
    clearInterval: () => {},
    fetch: async () => {
      throw new Error('Unexpected fetch');
    },
    importScripts: (...relPaths) => {
      for (const rel of relPaths) {
        vm.runInContext(readText(rel), sandbox, { filename: rel });
      }
    },
    chrome: {
      runtime: {
        id: 'test-ext-id',
        getURL: p => `chrome-extension://test-ext-id/${p}`,
        onInstalled: { addListener() {} },
        onStartup: { addListener() {} },
        onMessage: { addListener() {} }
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
      action: {
        setBadgeText() {},
        setBadgeBackgroundColor() {}
      },
      storage: {
        sync: {
          get: async keys => {
            if (!keys) return { ...syncData };
            const arr = Array.isArray(keys) ? keys : [keys];
            return Object.fromEntries(arr.filter(k => k in syncData).map(k => [k, syncData[k]]));
          },
          set: async obj => Object.assign(syncData, obj)
        },
        local: {
          get: async keys => {
            if (!keys) return { ...localData };
            const arr = Array.isArray(keys) ? keys : [keys];
            return Object.fromEntries(arr.filter(k => k in localData).map(k => [k, localData[k]]));
          },
          set: async obj => Object.assign(localData, obj),
          remove: async k => {
            for (const key of Array.isArray(k) ? k : [k]) delete localData[key];
          }
        },
        session: {
          get: async keys => {
            if (keys == null) return { ...sessionData };
            const arr = Array.isArray(keys) ? keys : [keys];
            return Object.fromEntries(arr.filter(k => k in sessionData).map(k => [k, sessionData[k]]));
          },
          set: async obj => Object.assign(sessionData, obj),
          remove: async k => {
            for (const key of Array.isArray(k) ? k : [k]) delete sessionData[key];
          }
        }
      },
      windows: {
        getLastFocused: async () => {
          const id = focusedWindowIds[Math.min(focusCallIdx, focusedWindowIds.length - 1)];
          focusCallIdx++;
          return { id };
        }
      },
      tabs: {
        query: async ({ windowId }) => {
          const t = Object.values(tabById).find(x => x.windowId === windowId && x.active);
          return t ? [t] : [];
        },
        get: async id => tabById[id] || null,
        create: async () => ({ id: 999 }),
        onUpdated: { addListener() {}, removeListener() {} }
      },
      debugger: {
        attach: async () => {},
        detach: async () => {},
        sendCommand: async () => ({ data: Buffer.from('%PDF-1.4').toString('base64') })
      }
    }
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'background.js' });
  return { sandbox, syncData, localData, sessionData };
}

describe('v1.4 Round 2 verification fixes', () => {
  it('R2-1: add_tab_pdf re-checks last-focused normal window before printToPDF and aborts if focus moved', async () => {
    const { sandbox } = loadBackgroundVm({
      focusedWindowIds: [1, 2],
      storageLocal: { mcpEnabled: false, mcpAllowDelete: false, mcpAllowTabPdf: true },
      tabById: {
        10: { id: 10, windowId: 1, active: true, url: 'https://example.com/a', title: 'A' },
        20: { id: 20, windowId: 2, active: true, url: 'https://example.com/b', title: 'B' }
      }
    });

    let uploadCalled = false;
    sandbox.__markUpload = () => {
      uploadCalled = true;
    };
    vm.runInContext(
      `
      NotebookLMAPI.getTokens = async () => ({ at: 'at', bl: 'bl', authuser: 0 });
      NotebookLMAPI.uploadPdf = async () => { __markUpload(); return { sourceId: 's1' }; };
      `,
      sandbox
    );

    await assert.rejects(
      () => sandbox.mcpHandlers.add_tab_pdf({ notebookId: 'nb-1' }),
      err => /TAB_CHANGED|NO_ACTIVE_TAB|WINDOW_FOCUS_CHANGED|TAB_NOT_ALLOWED/.test(err.code || err.message)
    );
    assert.equal(uploadCalled, false, 'Must NOT upload PDF when window focus changed before capture');
  });

  it('R2-2: revoking MCP session while handler awaits Google tokens aborts mutation before Google RPC', async () => {
    const { sandbox } = loadBackgroundVm();
    let releaseTokens;
    let rpcSent = false;
    sandbox.__setRelease = fn => {
      releaseTokens = fn;
    };
    sandbox.__markRpc = () => {
      rpcSent = true;
    };
    vm.runInContext(
      `
      NotebookLMAPI.getTokens = () => new Promise(resolve => {
        __setRelease(() => resolve({ at: 'at', bl: 'bl', authuser: 0 }));
      });
      NotebookLMAPI.addTextSource = async () => { __markRpc(); return 'ok'; };
      `,
      sandbox
    );

    let revoked = false;
    const promise = sandbox.mcpHandlers.add_text_source(
      { notebookId: 'nb-1', title: 'Note', text: 'hello' },
      { isRevoked: () => revoked }
    );
    await new Promise(r => setTimeout(r, 10));
    revoked = true;
    releaseTokens();

    await assert.rejects(
      () => promise,
      err => err.code === 'SESSION_REVOKED' || err.code === 'AUTH_FAILED'
    );
    assert.equal(rpcSent, false, 'Must NOT invoke addTextSource after session revocation');
  });

  it('R2-4: session_closed arriving while e2e_verify awaits WebCrypto prevents stale session from being added', async () => {
    const token = McpProtocol.generateBridgeToken();
    const sent = [];
    const fakeWs = {
      readyState: 1,
      listeners: {},
      addEventListener(ev, fn) {
        this.listeners[ev] = this.listeners[ev] || [];
        this.listeners[ev].push(fn);
      },
      send(str) {
        sent.push(JSON.parse(str));
      },
      close() {}
    };

    const client = new McpBridgeClient({
      token,
      createWebSocket: () => fakeWs,
      pingIntervalMs: 0,
      handlers: { ping: async () => ({ ok: true }) }
    });
    const cp = client.connect();
    fakeWs.listeners.open.forEach(fn => fn());
    fakeWs.listeners.message.forEach(fn => fn({ data: JSON.stringify({ type: 'hub_hello', protocolVersion: 1 }) }));
    await cp;

    const sessionId = 'sess-race';
    const agentNonce = McpProtocol.generateNonceHex();
    await client._handleMessage(fakeWs, {
      type: 'e2e_hello',
      sessionId,
      protocolVersion: 1,
      agentNonce
    });
    const challenge = sent.find(m => m.type === 'e2e_challenge');
    const agentProof = await McpProtocol.makeAgentProof(token, 1, sessionId, agentNonce, challenge.extNonce);

    // Trigger e2e_verify and immediately send session_closed before verify finishes awaiting WebCrypto
    const verifyPromise = client._handleMessage(fakeWs, {
      type: 'e2e_verify',
      sessionId,
      agentProof
    });
    await client._handleMessage(fakeWs, { type: 'session_closed', sessionId });
    await verifyPromise;

    assert.equal(client.getStatus().activeSessions, 0, 'Closed PEER must NOT remain in activeSessions');
  });

  it('R2-7: idempotency hashes payload (does not store raw 2MB text) and pins accountKey into handler', async () => {
    const storedEntries = new Map();
    let seenCtx = null;
    const client = new McpBridgeClient({
      token: McpProtocol.generateBridgeToken(),
      getAccountKey: async () => 2,
      idempotencyStore: {
        get: async k => storedEntries.get(k) || null,
        set: async (k, v) => storedEntries.set(k, v)
      },
      handlers: {
        add_text_source: async (params, ctx) => {
          seenCtx = ctx;
          return { success: true };
        }
      }
    });

    const bigText = 'X'.repeat(50000);
    const fakeWs = { readyState: 1, send() {} };
    const session = { sessionKey: 'k', lastSeq: 1, resSeq: 0, sendChain: Promise.resolve() };
    client._ws = fakeWs;
    client._sessions.set('s1', session);

    await client._executeRpc(
      fakeWs,
      's1',
      'id-1',
      'add_text_source',
      { notebookId: 'nb-1', title: 'Big', text: bigText, requestId: 'req-hash-1' },
      { gen: client._generation, session }
    );

    assert.equal(seenCtx?.accountKey, 2, 'Handler must receive the exact accountKey snapshotted for idempotency');
    const saved = Array.from(storedEntries.values())[0];
    assert.ok(saved, 'Idempotency entry should be stored');
    assert.ok(
      JSON.stringify(saved).length < 2000,
      `Stored idempotency entry must store a short hash, not full raw text (got ${JSON.stringify(saved).length} chars)`
    );
  });

  it('R2-8: McpStdioServer returns -32600 Invalid Request for {"jsonrpc":"2.0"} missing method and id', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const responses = [];
    output.on('data', chunk => {
      for (const line of chunk.toString('utf8').split('\n').filter(Boolean)) {
        responses.push(JSON.parse(line));
      }
    });
    const server = new McpStdioServer({ input, output, bridge: { call: async () => ({}) } });
    server.start();
    input.write('{"jsonrpc":"2.0"}\n');
    await new Promise(r => setTimeout(r, 30));
    await server.stop();

    assert.equal(responses.length, 1);
    assert.equal(responses[0].error?.code, -32600);
  });

  it('R2-9 & R2-10: CLI drains up to >= 55s on stdin EOF and add_url_source waitForSources uses wall-clock deadline', () => {
    const cli = readText('mcp-server/bin/add-to-notebooklm-mcp.js');
    assert.doesNotMatch(cli, /stdio\.drain\(\s*5000\s*\)/, 'CLI EOF drain timeout must cover long RPC calls (>5s)');

    const bg = readText('background.js');
    assert.match(bg, /deadline|Date\.now\(\)\s*\+\s*\(?maxWaitMs|maxWaitSeconds\s*\*\s*1000/, 'waitForSources must bound total elapsed wall-clock time');
  });

  it('R2-11: popup.js requests optional host permission for non-www YouTube hosts (m.youtube.com / youtube.com) before parsing comments', () => {
    const popupJs = readText('popup/popup.js');
    assert.match(
      popupJs,
      /chrome\.permissions\.(contains|request)/,
      'popup.js must request optional host permission for non-www YouTube origins before parse-comments'
    );
  });

  it('R2-15 & R2-17: content/notebooklm.js falls back when RPC assistant text is empty and uses anchored startsWith/endsWith (not loose includes) for Save Answer', () => {
    const contentJs = readText('content/notebooklm.js');
    assert.doesNotMatch(
      contentJs,
      /normTurn\.includes\(prefix\)\s*&&\s*normTurn\.includes\(suffix\)/,
      'Save Answer must NOT match short text anywhere inside a longer turn via loose includes()'
    );
    assert.match(
      contentJs,
      /startsWith\(/,
      'Save Answer prefix/suffix fallback must anchor with startsWith/endsWith'
    );
  });

  it('R2-16: formatChatToPrintableHtml renders Markdown pipe tables as HTML <table> elements', () => {
    const html = NotebookLMExport.formatChatToPrintableHtml({
      title: 'Table Test',
      exportedAt: '2026-12-09',
      sources: [],
      turns: [
        {
          role: 'assistant',
          text: '| Metric | Value |\n| --- | --- |\n| Speed | Fast |\n| Cost | Zero |',
          citations: []
        }
      ],
      lang: 'en'
    });
    assert.match(html, /<table>/i, 'Markdown pipe table must render as HTML <table> in printable PDF export');
    assert.match(html, /<th>Metric<\/th>/i);
    assert.match(html, /<td>Fast<\/td>/i);
  });

  it('R2-19: export-preview.js enforces 15-minute TTL on read and background.js stores pendingSnipe in storage.session', () => {
    const previewJs = readText('app/export-preview.js');
    assert.match(previewJs, /createdAt/, 'export-preview.js must check payload.createdAt TTL on load');

    const bg = readText('background.js');
    assert.doesNotMatch(
      bg,
      /chrome\.storage\.local\.set\(\s*\{\s*\[snipeKey\]/,
      'pendingSnipe should be stored in ephemeral chrome.storage.session, not persistent storage.local'
    );
  });

  it('R2-20: syncDriveSources counts unexpected null freshness on canSync=true Drive source as an error', async () => {
    const { sandbox } = loadBackgroundVm();
    vm.runInContext(
      `
      NotebookLMAPI.getTokens = async () => ({ at: 'at', bl: 'bl', authuser: 0 });
      NotebookLMAPI.getNotebook = async () => ({
        id: 'nb-1',
        sources: [{ id: 'drive-1', type: 'google_docs', canSync: true }]
      });
      NotebookLMAPI.rpc = async () => ")]}'\\n[[\\"ignored\\"]]";
      `,
      sandbox
    );
    const res = await sandbox.syncDriveSources('nb-1');
    assert.equal(res.results.errors, 1, 'Unexpected null freshness for canSync=true Drive source must count as error');
    assert.equal(res.results.skipped, 0);
  });

  it('R2-21 & R2-22: bare notebook.google.com URL resolves to authuser 0 and parse-comments stores authuser for link', () => {
    assert.equal(
      NotebookLMRPC.resolveAuthuserFromUrl('https://notebook.google.com/notebook/abc', 2),
      0,
      'Bare notebook.google.com URL always belongs to Google account 0'
    );
    assert.equal(
      NotebookLMRPC.resolveAuthuserFromUrl('https://example.com/x', 2),
      2
    );

    const bg = readText('background.js');
    assert.match(bg, /authuser:\s*parseState\.authuser/, 'get-parse-status must return captured parseState.authuser');
  });

  it('R2-23: app/app.js pauses/discards MCP polling while user mutation is in flight', () => {
    const appJs = readText('app/app.js');
    assert.match(
      appJs,
      /mcpMutationInFlight|mcpMutationSeq/,
      'app/app.js must guard MCP polling against clobbering in-flight user mutations'
    );
  });

  it('R2-26: README.md uses exact button names (Save to Source / В источники) and scopes Parse Comments to videos & Shorts', () => {
    const readme = readText('README.md');
    assert.equal(readme.includes('*Save as Source*'), false, 'Use exact UI label "Save to Source"');
    assert.equal(readme.includes('*В источник*'), false, 'Use exact UI label "В источники"');
  });

  it('LIVE-1: extractSourceTextFromHizoJc strips internal AST UUID strings from PDF/source text', () => {
    const inner = [
      [['src-1'], 'Sample.pdf'],
      null,
      null,
      [
        [
          '4f24994d-f3da-48c6-b78a-5642065a819d',
          [0, 12, ['Hello World ']],
          '9cac322b-1d86-46c9-b7dd-32be12e9324d',
          [12, 24, ['Clean Text.']]
        ]
      ]
    ];
    const raw = `)]}'\n${JSON.stringify([['wrb.fr', 'hizoJc', JSON.stringify(inner)]])}`;
    const extracted = NotebookLMRPC.extractSourceTextFromHizoJc(raw);
    assert.equal(extracted.text.includes('4f24994d-f3da-48c6-b78a-5642065a819d'), false);
    assert.equal(extracted.text.includes('9cac322b-1d86-46c9-b7dd-32be12e9324d'), false);
    assert.equal(extracted.text, 'Hello World Clean Text.');
  });

  it('LIVE-2: content/notebooklm.js pins #nlm-chat-toolbar outside scrolling .chat-panel-content', () => {
    const contentJs = readText('content/notebooklm.js');
    assert.match(
      contentJs,
      /content\.parentElement\.insertBefore\(toolbar,\s*content\)/,
      'Chat toolbar must be inserted before .chat-panel-content so it stays pinned above scrolled chat history'
    );
    assert.match(contentJs, /#nlm-chat-toolbar\s*\{[^}]*flex-shrink:\s*0/s);
  });
});
