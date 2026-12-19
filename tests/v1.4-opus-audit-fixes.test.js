const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const net = require('node:net');
const { spawn } = require('node:child_process');

const NotebookLMRPC = require('../lib/notebooklm-rpc.js');
const McpProtocol = require('../lib/mcp-protocol.js');
const McpBridgeClient = require('../lib/mcp-bridge-client.js');
const BridgeNode = require('../mcp-server/lib/bridge-node.js');
const ServerProtocol = require('../mcp-server/lib/protocol.js');
const McpStdioServer = require('../mcp-server/lib/mcp-stdio.js');

const ROOT = path.resolve(__dirname, '..');
const TEST_EXT_ID = ServerProtocol.DEFAULT_EXTENSION_ID;

function readText(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

function readJson(relPath) {
  return JSON.parse(readText(relPath));
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(err => (err ? reject(err) : resolve(port)));
    });
  });
}

function waitForCondition(fn, { timeoutMs = 4000, intervalMs = 20, label = 'condition' } = {}) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      try {
        const val = fn();
        if (val) {
          resolve(val);
          return;
        }
      } catch (err) {
        reject(err);
        return;
      }
      if (Date.now() - start >= timeoutMs) {
        reject(new Error(`Timed out waiting for ${label}`));
        return;
      }
      const t = setTimeout(tick, intervalMs);
      if (typeof t.unref === 'function') t.unref();
    };
    tick();
  });
}

function loadBackgroundVm({
  storageSync = { selectedAccount: 0 },
  storageLocal = { mcpEnabled: false, mcpAllowDelete: false },
  storageSession = {},
  tabsQueryImpl = null,
  tabsGetImpl = null,
  debuggerAttachImpl = null,
  debuggerSendCommandImpl = null,
  rpcImpl = null
} = {}) {
  const code = readText('background.js');
  const syncData = { ...storageSync };
  const localData = { ...storageLocal };
  const sessionData = { ...storageSession };

  const sandbox = {
    console: { log() {}, error() {}, warn() {}, info() {} },
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    AbortController,
    atob: globalThis.atob,
    btoa: globalThis.btoa,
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
      throw new Error('Unexpected fetch in test');
    },
    importScripts: (...relPaths) => {
      for (const rel of relPaths) {
        vm.runInContext(readText(rel), sandbox, { filename: rel });
      }
    },
    chrome: {
      runtime: {
        id: TEST_EXT_ID,
        getURL: p => `chrome-extension://${TEST_EXT_ID}/${p}`,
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
            if (keys == null) return { ...syncData };
            const arr = Array.isArray(keys) ? keys : [keys];
            return Object.fromEntries(arr.filter(k => k in syncData).map(k => [k, syncData[k]]));
          },
          set: async obj => Object.assign(syncData, obj)
        },
        local: {
          get: async keys => {
            if (keys == null) return { ...localData };
            const arr = Array.isArray(keys) ? keys : [keys];
            return Object.fromEntries(arr.filter(k => k in localData).map(k => [k, localData[k]]));
          },
          set: async obj => Object.assign(localData, obj),
          remove: async keys => {
            for (const k of Array.isArray(keys) ? keys : [keys]) delete localData[k];
          }
        },
        session: {
          get: async keys => {
            if (keys == null) return { ...sessionData };
            const arr = Array.isArray(keys) ? keys : [keys];
            return Object.fromEntries(arr.filter(k => k in sessionData).map(k => [k, sessionData[k]]));
          },
          set: async obj => Object.assign(sessionData, obj),
          remove: async keys => {
            for (const k of Array.isArray(keys) ? keys : [keys]) delete sessionData[k];
          }
        }
      },
      windows: {
        getLastFocused: async () => ({ id: 1 })
      },
      tabs: {
        query:
          tabsQueryImpl ||
          (async () => [{ id: 10, windowId: 1, active: true, url: 'https://example.com/page', title: 'Page' }]),
        get:
          tabsGetImpl ||
          (async id => ({ id, windowId: 1, active: true, url: 'https://example.com/page', title: 'Page' })),
        create: async () => ({ id: 999 }),
        onUpdated: { addListener() {}, removeListener() {} }
      },
      debugger: {
        attach: debuggerAttachImpl || (async () => {}),
        detach: async () => {},
        sendCommand:
          debuggerSendCommandImpl || (async () => ({ data: Buffer.from('%PDF-1.4').toString('base64') }))
      }
    }
  };

  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'background.js' });

  vm.runInContext(
    `NotebookLMAPI.getTokens = async () => ({ at: 'test-at', bl: 'test-bl', authuser: 0 });`,
    sandbox
  );
  if (rpcImpl) {
    sandbox.__testRpcImpl = rpcImpl;
    vm.runInContext(`NotebookLMAPI.rpc = __testRpcImpl;`, sandbox);
  }

  return { sandbox, syncData, localData, sessionData };
}

function createMockWsFactory() {
  const sent = [];
  const instances = [];
  const createWebSocket = () => {
    const ws = {
      readyState: 0,
      listeners: {},
      addEventListener(ev, fn) {
        this.listeners[ev] = this.listeners[ev] || [];
        this.listeners[ev].push(fn);
      },
      send(str) {
        sent.push(JSON.parse(str));
      },
      close(code = 1000, reason = '') {
        this.readyState = 3;
        this.dispatch('close', { code, reason });
      },
      dispatch(ev, payload) {
        if (ev === 'open') this.readyState = 1;
        for (const fn of this.listeners[ev] || []) {
          fn(payload);
        }
      }
    };
    instances.push(ws);
    return ws;
  };
  return { createWebSocket, sent, instances };
}

describe('v1.4 Opus 5.5 pre-release audit regression suite', () => {
  describe('A2: Two Chrome profiles superseded loop prevention', () => {
    it('BridgeNode closes superseded extension socket with 4001 (not 1000)', async t => {
      const port = await getFreePort();
      const token = McpProtocol.generateBridgeToken();
      const hub = new BridgeNode({
        token,
        extensionId: TEST_EXT_ID,
        host: '127.0.0.1',
        port
      });
      await hub.start();
      const sockets = [];
      t.after(async () => {
        for (const ws of sockets) {
          try {
            ws.close();
          } catch (e) {
            // ignore
          }
        }
        await hub.stop();
      });

      const connectAuthenticatedExt = () =>
        new Promise((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${port}/extension`, {
            headers: { Origin: `chrome-extension://${TEST_EXT_ID}` }
          });
          sockets.push(ws);
          ws.addEventListener('error', () => reject(new Error('ext ws error')), { once: true });
          ws.addEventListener('message', async ev => {
            const msg = JSON.parse(String(ev.data));
            if (msg.type === 'hub_hello' && msg.hubNonce) {
              const extNonce = McpProtocol.generateNonceHex();
              const extProof = await McpProtocol.makeHubExtProof(token, 1, msg.hubNonce, extNonce);
              ws.send(JSON.stringify({ type: 'ext_auth', protocolVersion: 1, extNonce, extProof }));
            } else if (msg.type === 'hub_ready') {
              resolve(ws);
            }
          });
        });

      const ws1 = await connectAuthenticatedExt();

      const ws1Closed = new Promise(resolve => {
        ws1.addEventListener('close', ev => resolve({ code: ev.code, reason: ev.reason }), { once: true });
      });

      await connectAuthenticatedExt();

      const closeEv = await ws1Closed;
      assert.equal(closeEv.code, 4001, `Expected superseded close code 4001, got ${closeEv.code}`);
    });

    it('McpBridgeClient stops reconnecting on close code 4001 and restores on explicit connect()', async t => {
      const { createWebSocket, instances } = createMockWsFactory();
      const client = new McpBridgeClient({
        token: McpProtocol.generateBridgeToken(),
        createWebSocket,
        pingIntervalMs: 0,
        reconnectDelayMs: 50
      });
      t.after(() => client.disconnect());

      const connectPromise = client.connect();
      const ws1 = instances[0];
      ws1.dispatch('open');
      ws1.dispatch('message', { data: JSON.stringify({ type: 'hub_hello', protocolVersion: 1 }) });
      await connectPromise;

      ws1.readyState = 3;
      ws1.dispatch('close', { code: 4001, reason: 'Superseded by newer extension connection' });

      assert.equal(client.shouldReconnect, false, 'Close code 4001 must disable auto-reconnect');
      assert.equal(client._reconnectTimer, null, 'Close code 4001 must not schedule reconnect timer');
      assert.equal(client.connected, false);
      assert.equal(client.state, 'superseded');

      // Explicit user/alarm connect() must restore reconnect capability
      const reconnectPromise = client.connect();
      assert.equal(client.shouldReconnect, true, 'Explicit connect() must restore shouldReconnect = true');
      const ws2 = instances[1];
      ws2.dispatch('open');
      ws2.dispatch('message', { data: JSON.stringify({ type: 'hub_hello', protocolVersion: 1 }) });
      await reconnectPromise;

      // background.js MCP_RECONNECT_ALARM must NOT auto-reconnect a superseded client every 30s
      const bgSrc = readText('background.js');
      assert.match(
        bgSrc,
        /ensureMcpBridge\(\s*\{\s*fromAlarm:\s*true\s*\}\s*\)/,
        'MCP_RECONNECT_ALARM must pass { fromAlarm: true } to ensureMcpBridge'
      );
      assert.match(
        bgSrc,
        /fromAlarm[\s\S]{0,120}state\s*===\s*['"]superseded['"]/,
        '_ensureMcpBridgeUnlocked must not reconnect when fromAlarm is true and client state is superseded'
      );
    });
  });

  describe('A3: privacy-policy.html & UI mcp_dataFlowNotice accuracy', () => {
    it('privacy-policy.html discloses cached tool result metadata, add_tab_pdf opt-in toggle, and Highlight & Snipe text', () => {
      const html = readText('privacy-policy.html');

      // 5-minute idempotency description mentions cached tool result metadata (not "only SHA-256 fingerprint")
      assert.match(
        html,
        /idempotency[\s\S]{0,250}(?:cached\s+(?:tool\s+)?(?:result|response)|result\s+metadata)/i,
        'privacy-policy.html must disclose cached tool result metadata in storage.session idempotency description'
      );
      assert.doesNotMatch(
        html,
        /storing\s+(?:only\s+)?a\s+SHA-256\s+fingerprint,\s*never\s+raw\s+source\s+text/i,
        'privacy-policy.html must not falsely claim idempotency entries store only a SHA-256 fingerprint'
      );

      // Optional Local MCP Bridge discloses add_tab_pdf / active tab PDF capture behind separate default-off toggle
      const mcpSectionMatch = html.match(/<h2>Optional Local MCP Bridge<\/h2>([\s\S]*?)<h2>/);
      assert.ok(mcpSectionMatch, 'Expected Optional Local MCP Bridge section in privacy-policy.html');
      assert.match(
        mcpSectionMatch[1],
        /(?:add_tab_pdf|active[- ]tab\s+PDF|PDF\s+capture)[\s\S]{0,240}(?:disabled\s+by\s+default|default-off|separate[\s\w-]*toggle|opt-in\s+toggle)/i,
        'Optional Local MCP Bridge section must disclose add_tab_pdf behind its separate default-off toggle'
      );

      // "What data the Extension processes" includes highlighted text (Highlight & Snipe)
      const dataSectionMatch = html.match(/<h2>What data the Extension processes[^<]*<\/h2>([\s\S]*?)<h2>/);
      assert.ok(dataSectionMatch, 'Expected What data the Extension processes section');
      assert.match(
        dataSectionMatch[1],
        /(?:highlighted|selected)\s+text/i,
        'What data the Extension processes must explicitly cover highlighted text (Highlight & Snipe)'
      );
    });

    it('mcp_dataFlowNotice in EN, RU, and app/app.html discloses agent AI provider privacy policy', () => {
      const en = readJson('_locales/en/messages.json');
      const ru = readJson('_locales/ru/messages.json');
      const appHtml = readText('app/app.html');

      const uiNoticeMatch = appHtml.match(/data-i18n="mcp_dataFlowNotice"[^>]*>([\s\S]*?)<\/div>/);
      assert.ok(uiNoticeMatch, 'Expected mcp_dataFlowNotice element in app/app.html');

      for (const [label, text] of [
        ['EN locale', en.mcp_dataFlowNotice?.message || ''],
        ['app/app.html', uiNoticeMatch[1]]
      ]) {
        assert.match(text, /provider/i, `${label} mcp_dataFlowNotice must mention the agent's AI provider`);
        assert.match(text, /privacy\s+policy/i, `${label} mcp_dataFlowNotice must mention the provider's/agent's privacy policy`);
      }

      const ruNotice = ru.mcp_dataFlowNotice?.message || '';
      assert.match(ruNotice, /провайдер/i, 'RU mcp_dataFlowNotice must mention the AI provider');
      assert.match(ruNotice, /конфиденциальност/i, 'RU mcp_dataFlowNotice must mention privacy policy');
    });
  });

  describe('A4: add_tab_pdf gated behind default-off mcpAllowTabPdf toggle', () => {
    it('app/app.html has unchecked #mcp-allow-tab-pdf and EN/RU locales define mcp_allowTabPdf keys', () => {
      const appHtml = readText('app/app.html');
      const en = readJson('_locales/en/messages.json');
      const ru = readJson('_locales/ru/messages.json');

      const checkboxMatch = appHtml.match(/<input[^>]*id=["']mcp-allow-tab-pdf["'][^>]*>/i);
      assert.ok(checkboxMatch, 'app/app.html must contain #mcp-allow-tab-pdf checkbox');
      assert.match(checkboxMatch[0], /type=["']checkbox["']/i);
      assert.equal(/\bchecked\b/i.test(checkboxMatch[0]), false, '#mcp-allow-tab-pdf must NOT be checked by default');

      for (const key of ['mcp_allowTabPdf', 'mcp_allowTabPdfWarning']) {
        assert.equal(typeof en[key]?.message, 'string', `EN missing ${key}`);
        assert.ok(en[key].message.trim().length > 0, `EN ${key} must be non-empty`);
        assert.equal(typeof ru[key]?.message, 'string', `RU missing ${key}`);
        assert.ok(ru[key].message.trim().length > 0, `RU ${key} must be non-empty`);
      }
    });

    it('McpBridgeClient gates add_tab_pdf behind allowTabPdf / isTabPdfAllowed and rejects with TAB_PDF_DISABLED', async () => {
      let handlerCalls = 0;

      // 1. Default omitted allowTabPdf
      const { createWebSocket, sent } = createMockWsFactory();
      const defaultClient = new McpBridgeClient({
        token: McpProtocol.generateBridgeToken(),
        createWebSocket,
        pingIntervalMs: 0,
        handlers: {
          add_tab_pdf: async () => {
            handlerCalls++;
            return { sourceId: 'pdf-1' };
          }
        }
      });
      const fakeWs = createWebSocket();
      defaultClient._ws = fakeWs;
      fakeWs.readyState = 1;
      const session = {
        sessionKey: 'a'.repeat(96),
        lastSeq: 0,
        resSeq: 0,
        verifyChain: Promise.resolve(),
        sendChain: Promise.resolve()
      };
      defaultClient._sessions.set('s1', session);

      await defaultClient._executeRpc(fakeWs, 's1', 'req-1', 'add_tab_pdf', { notebookId: 'nb-1' }, { session });
      assert.equal(handlerCalls, 0, 'Handler must NOT be called when allowTabPdf is omitted');
      assert.equal(sent.at(-1)?.ok, false);
      assert.equal(sent.at(-1)?.error?.code, 'TAB_PDF_DISABLED');

      // 2. isTabPdfAllowed returns false
      let allowed = false;
      const gatedClient = new McpBridgeClient({
        token: McpProtocol.generateBridgeToken(),
        createWebSocket,
        pingIntervalMs: 0,
        isTabPdfAllowed: async () => allowed,
        handlers: {
          add_tab_pdf: async () => {
            handlerCalls++;
            return { sourceId: 'pdf-2' };
          }
        }
      });
      const fakeWs2 = createWebSocket();
      gatedClient._ws = fakeWs2;
      fakeWs2.readyState = 1;
      const session2 = {
        sessionKey: 'b'.repeat(96),
        lastSeq: 0,
        resSeq: 0,
        verifyChain: Promise.resolve(),
        sendChain: Promise.resolve()
      };
      gatedClient._sessions.set('s2', session2);

      await gatedClient._executeRpc(fakeWs2, 's2', 'req-2', 'add_tab_pdf', { notebookId: 'nb-1' }, { session: session2 });
      assert.equal(handlerCalls, 0, 'Handler must NOT be called when isTabPdfAllowed() returns false');
      assert.equal(sent.at(-1)?.ok, false);
      assert.equal(sent.at(-1)?.error?.code, 'TAB_PDF_DISABLED');

      // 3. isTabPdfAllowed returns true
      allowed = true;
      await gatedClient._executeRpc(fakeWs2, 's2', 'req-3', 'add_tab_pdf', { notebookId: 'nb-1' }, { session: session2 });
      assert.equal(handlerCalls, 1, 'Handler MUST be called when isTabPdfAllowed() returns true');
      assert.equal(sent.at(-1)?.ok, true);
      assert.equal(sent.at(-1)?.result?.sourceId, 'pdf-2');
    });

    it('background.js add_tab_pdf checks mcpAllowTabPdf at entry and before printToPDF, and handles mcp-set-allow-tab-pdf', async () => {
      // Case 1: default / mcpAllowTabPdf: false -> TAB_PDF_DISABLED, never attaches debugger
      let debuggerAttached = false;
      const vm1 = loadBackgroundVm({
        storageLocal: { mcpEnabled: false, mcpAllowDelete: false },
        debuggerAttachImpl: async () => {
          debuggerAttached = true;
        }
      });
      vm.runInContext(
        `NotebookLMAPI.addPdfSource = async () => ({ sourceId: 'pdf-1' });`,
        vm1.sandbox
      );

      await assert.rejects(
        () => vm1.sandbox.mcpHandlers.add_tab_pdf({ notebookId: 'nb-1' }),
        err => err.code === 'TAB_PDF_DISABLED'
      );
      assert.equal(debuggerAttached, false, 'Must NOT attach chrome.debugger when mcpAllowTabPdf is disabled');

      // Case 2: mcpAllowTabPdf starts true, flipped to false right before Page.printToPDF
      let addPdfCalled = false;
      const vm2 = loadBackgroundVm({
        storageLocal: { mcpEnabled: false, mcpAllowDelete: false, mcpAllowTabPdf: true },
        debuggerAttachImpl: async () => {
          // Toggle disabled right before beforePrintCheck / Page.printToPDF
          vm2.localData.mcpAllowTabPdf = false;
        }
      });
      vm2.sandbox.__markAddPdf = () => {
        addPdfCalled = true;
      };
      vm.runInContext(
        `NotebookLMAPI.addPdfSource = async () => { __markAddPdf(); return { sourceId: 'pdf-x' }; };`,
        vm2.sandbox
      );

      await assert.rejects(
        () => vm2.sandbox.mcpHandlers.add_tab_pdf({ notebookId: 'nb-1' }),
        err => err.code === 'TAB_PDF_DISABLED'
      );
      assert.equal(addPdfCalled, false, 'Must NOT upload PDF when mcpAllowTabPdf is flipped off before Page.printToPDF');

      // Case 3: mcp-set-allow-tab-pdf command, readMcpConfig, ping, and getMcpUiStatus
      const cfgBefore = await vm1.sandbox.readMcpConfig({ ensureToken: false });
      assert.equal(cfgBefore.allowTabPdf, false, 'readMcpConfig must default allowTabPdf to false');

      const uiBefore = await vm1.sandbox.getMcpUiStatus();
      assert.equal(uiBefore.allowTabPdf, false, 'getMcpUiStatus must report allowTabPdf: false');

      const pingBefore = await vm1.sandbox.mcpHandlers.ping({});
      assert.equal(pingBefore.allowTabPdf, false, 'ping must report allowTabPdf: false');

      const uiAfter = await vm1.sandbox.handleMessage({ cmd: 'mcp-set-allow-tab-pdf', allowTabPdf: true }, {});
      assert.equal(uiAfter.error, undefined, `Expected mcp-set-allow-tab-pdf to succeed, got ${uiAfter.error}`);
      assert.equal(uiAfter.allowTabPdf, true);
      assert.equal(vm1.localData.mcpAllowTabPdf, true);

      const cfgAfter = await vm1.sandbox.readMcpConfig({ ensureToken: false });
      assert.equal(cfgAfter.allowTabPdf, true);

      const pingAfter = await vm1.sandbox.mcpHandlers.ping({});
      assert.equal(pingAfter.allowTabPdf, true);
    });

    it('protocol.js add_tab_pdf description discloses disabled-by-default opt-in', () => {
      const tool = ServerProtocol.TOOL_DEFINITIONS.find(t => t.name === 'add_tab_pdf');
      assert.ok(tool, 'add_tab_pdf tool definition must exist');
      assert.match(
        tool.description,
        /disabled by default|requires enabling/i,
        'add_tab_pdf tool description must note it is disabled by default / requires enabling in settings'
      );
    });
  });

  describe('A5: HUB relay plaintext disclosure', () => {
    it('mcp-server/README.md and README.md disclose HMAC-SHA384 does not encrypt payloads on loopback', () => {
      for (const file of ['mcp-server/README.md', 'README.md']) {
        const text = readText(file);
        assert.match(text, /HMAC-SHA384/, `${file} must mention HMAC-SHA384`);
        assert.match(
          text,
          /(?:does not encrypt|not encrypt(?:ed)?|unencrypted|without encrypt(?:ing|ion)?|plaintext)/i,
          `${file} must disclose that HMAC-SHA384 authenticates/protects integrity without encrypting payloads`
        );
        assert.match(
          text,
          /(?:OS user|another user|local user|other user|shared.*machine)/i,
          `${file} must mention the threat model of another OS user sharing loopback`
        );
      }
    });
  });

  describe('A6: m.youtube.com / youtube.com playlist & channel regression fix', () => {
    it('returns null for non-www playlist and channel pages while keeping watch?v=&list= as single video', () => {
      assert.equal(NotebookLMRPC.detectYouTubePage('https://m.youtube.com/playlist?list=PL123'), null);
      assert.equal(NotebookLMRPC.detectYouTubePage('https://youtube.com/playlist?list=PL123'), null);
      assert.equal(NotebookLMRPC.detectYouTubePage('https://m.youtube.com/@chan/videos'), null);
      assert.deepEqual(NotebookLMRPC.detectYouTubePage('https://m.youtube.com/watch?v=abc12345678&list=PL123'), {
        type: 'video',
        isShorts: false,
        videoId: 'abc12345678'
      });
      assert.deepEqual(NotebookLMRPC.detectYouTubePage('https://www.youtube.com/playlist?list=PL123'), {
        type: 'playlist',
        isShorts: false,
        videoId: null
      });
      assert.deepEqual(NotebookLMRPC.detectYouTubePage('https://m.youtube.com/shorts/abc12345678'), {
        type: 'video',
        isShorts: true,
        videoId: 'abc12345678'
      });
    });
  });

  describe('A7: Cold-start wait subtracted from RPC timeout budget', () => {
    it('AgentSession.call captures callStart before waitForExtensionOnline and subtracts total elapsed time', async () => {
      const bridgeSrc = readText('mcp-server/lib/bridge-node.js');
      assert.match(
        bridgeSrc,
        /callStart\s*=\s*Date\.now\(\)[\s\S]{0,200}waitForExtensionOnline/,
        'bridge-node.js must capture callStart BEFORE waitForExtensionOnline'
      );

      const node = new BridgeNode({ token: 't', coldStartWaitMs: 35000 });
      const session = node.localSession;
      const capturedTimeouts = [];

      const origDateNow = Date.now;
      const origSetTimeout = globalThis.setTimeout;
      let fakeNow = 1_000_000;

      try {
        Date.now = () => fakeNow;
        globalThis.setTimeout = (fn, ms, ...args) => {
          capturedTimeouts.push(ms);
          return origSetTimeout(fn, ms, ...args);
        };

        session.ensureAuthenticated = async () => {
          session.authState = 'ready';
          session.sessionId = 'sess-a7';
          session.sessionKey = 'c'.repeat(96);
        };
        session.sendRaw = frame => {
          const entry = session._pendingRpcs.get(frame.id);
          if (entry) {
            origSetTimeout(() => {
              clearTimeout(entry.timer);
              session._pendingRpcs.delete(frame.id);
              entry.resolve({ ok: true });
            }, 0);
          }
          return true;
        };

        // Case 1: cold-start wait consumes 15,000 ms of 30,000 ms budget
        session.waitForExtensionOnline = async () => {
          fakeNow += 15000;
        };
        await session.call('ping', {});
        const timeoutAfter15s = capturedTimeouts.at(-1);
        assert.ok(
          timeoutAfter15s <= ServerProtocol.DEFAULT_RPC_TIMEOUT_MS - 15000,
          `Expected RPC timeout <= ${ServerProtocol.DEFAULT_RPC_TIMEOUT_MS - 15000}ms after 15s cold start, got ${timeoutAfter15s}ms`
        );

        // Case 2: cold-start wait consumes 29,000 ms -> clamped at floor (5s–10s)
        session.waitForExtensionOnline = async () => {
          fakeNow += 29000;
        };
        await session.call('ping', {});
        const timeoutAfter29s = capturedTimeouts.at(-1);
        assert.ok(
          timeoutAfter29s >= 5000 && timeoutAfter29s <= 10000,
          `Expected RPC timeout clamped to minimum floor (5000..10000ms), got ${timeoutAfter29s}ms`
        );
      } finally {
        Date.now = origDateNow;
        globalThis.setTimeout = origSetTimeout;
        await node.stop();
      }
    });
  });

  describe('A8: CLI stdin EOF without trailing newline', () => {
    it('registers stdin end/close shutdown listeners after stdio.start() and drains async tools/call without trailing newline', async t => {
      const cliPath = path.join(ROOT, 'mcp-server', 'bin', 'add-to-notebooklm-mcp.js');
      const cliSrc = readText('mcp-server/bin/add-to-notebooklm-mcp.js');

      const startIdx = cliSrc.indexOf('stdio.start()');
      const endIdx = cliSrc.indexOf("process.stdin.on('end'");
      const closeIdx = cliSrc.indexOf("process.stdin.on('close'");
      assert.ok(startIdx !== -1 && endIdx !== -1 && closeIdx !== -1, 'Expected stdio.start() and stdin end/close listeners');
      assert.ok(
        startIdx < endIdx && startIdx < closeIdx,
        'stdio.start() must be called BEFORE registering stdin end/close shutdown listeners so trailing lines flush before drain()'
      );

      // Live end-to-end test: async tools/call without trailing newline against a connected HUB + extension
      const port = await getFreePort();
      const token = McpProtocol.generateBridgeToken();
      const hub = new BridgeNode({ token, extensionId: TEST_EXT_ID, host: '127.0.0.1', port });
      await hub.start();
      const extClient = new McpBridgeClient({
        port,
        token,
        pingIntervalMs: 0,
        createWebSocket: url =>
          new WebSocket(url, { headers: { Origin: `chrome-extension://${TEST_EXT_ID}` } }),
        handlers: { ping: async () => ({ connected: true, ok: 'eof-no-nl' }) }
      });
      t.after(async () => {
        await extClient.disconnect();
        await hub.stop();
      });
      await extClient.connect();
      await waitForCondition(() => extClient.connected && hub.activeExtensionWs, {
        label: 'extension connected to HUB for A8'
      });

      const result = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [cliPath], {
          env: {
            ...process.env,
            NLM_BRIDGE_TOKEN: token,
            NLM_EXTENSION_ID: TEST_EXT_ID,
            NLM_BRIDGE_PORT: String(port)
          },
          stdio: ['pipe', 'pipe', 'pipe']
        });

        let stdout = '';
        let stderr = '';
        const killTimer = setTimeout(() => {
          child.kill('SIGKILL');
          reject(new Error(`CLI timed out after 5s. stdout=${stdout} stderr=${stderr}`));
        }, 5000);
        if (typeof killTimer.unref === 'function') killTimer.unref();

        child.stdout.on('data', chunk => {
          stdout += chunk.toString('utf8');
        });
        child.stderr.on('data', chunk => {
          stderr += chunk.toString('utf8');
        });
        child.on('error', err => {
          clearTimeout(killTimer);
          reject(err);
        });
        child.on('close', code => {
          clearTimeout(killTimer);
          resolve({ code, stdout, stderr });
        });

        // Write async tools/call WITHOUT trailing newline and immediately close stdin
        child.stdin.write('{"jsonrpc":"2.0","id":8,"method":"tools/call","params":{"name":"ping","arguments":{}}}');
        child.stdin.end();
      });

      assert.equal(result.code, 0, `Expected exit code 0, got ${result.code}. stderr=${result.stderr}`);
      const lines = result.stdout.trim().split('\n').filter(Boolean);
      assert.ok(lines.length >= 1, `Expected JSON-RPC response on stdout, got empty stdout (stderr=${result.stderr})`);
      const msg = JSON.parse(lines[0]);
      assert.equal(msg.id, 8);
      assert.equal(msg.result?.isError, undefined, `Expected ping tool call to succeed without BRIDGE_STOPPED, got: ${JSON.stringify(msg)}`);
      assert.match(msg.result?.content?.[0]?.text || '', /eof-no-nl/);
    });
  });

  describe('A9: Peer failed auth frees HUB ownedSessions and extension _pendingHandshakes', () => {
    it('20 consecutive failed peer.call attempts all reject with AUTH_FAILED and leak 0 sessions', async t => {
      const port = await getFreePort();
      const tokenA = McpProtocol.generateBridgeToken();
      const tokenB = McpProtocol.generateBridgeToken();

      const hub = new BridgeNode({
        token: tokenA,
        extensionId: TEST_EXT_ID,
        host: '127.0.0.1',
        port
      });
      await hub.start();

      const extClient = new McpBridgeClient({
        port,
        token: tokenA,
        pingIntervalMs: 0,
        createWebSocket: url =>
          new WebSocket(url, {
            headers: { Origin: `chrome-extension://${TEST_EXT_ID}` }
          }),
        handlers: { ping: async () => ({ ok: true }) }
      });

      const peer = new BridgeNode({
        token: tokenB,
        extensionId: TEST_EXT_ID,
        host: '127.0.0.1',
        port
      });

      t.after(async () => {
        await peer.stop();
        await extClient.disconnect();
        await hub.stop();
      });

      await extClient.connect();
      await waitForCondition(() => extClient.connected && hub.activeExtensionWs, {
        label: 'extension connected to HUB'
      });

      await peer.start();
      assert.equal(peer.role, 'peer');
      await waitForCondition(() => peer.localSession.extensionOnline, {
        label: 'peer notified extension online'
      });

      for (let i = 0; i < 20; i++) {
        await assert.rejects(
          () => peer.call('ping', {}),
          err => {
            assert.equal(err.code, 'AUTH_FAILED', `Call #${i + 1} expected AUTH_FAILED, got ${err.code}`);
            return true;
          }
        );
      }

      await waitForCondition(
        () => hub.sessionToPeer.size === 0 && extClient._pendingHandshakes.size === 0,
        { timeoutMs: 1000, label: 'HUB sessionToPeer and extension _pendingHandshakes cleanup' }
      ).catch(() => {});

      assert.equal(hub.sessionToPeer.size, 0, 'HUB sessionToPeer must be empty after failed peer auth');
      assert.equal(
        extClient._pendingHandshakes.size,
        0,
        'Extension _pendingHandshakes must be empty after failed peer auth'
      );
    });
  });

  describe('A12: create_notebook removes unused emoji schema and response lie', () => {
    it('ServerProtocol create_notebook schema omits emoji and handler returns { id, name } only', async () => {
      const tool = ServerProtocol.TOOL_DEFINITIONS.find(t => t.name === 'create_notebook');
      assert.ok(tool);
      assert.equal(
        Object.hasOwn(tool.inputSchema.properties, 'emoji'),
        false,
        'create_notebook inputSchema must NOT declare unused emoji property'
      );

      const { sandbox } = loadBackgroundVm({
        rpcImpl: async method => {
          assert.equal(method, 'CCqFvf');
          return `)]}'\n[["nb","11111111-1111-1111-1111-111111111111"]]`;
        }
      });

      const res = await sandbox.mcpHandlers.create_notebook({ title: 'Test Notebook', emoji: '🚀' });
      assert.deepEqual({ ...res }, {
        id: '11111111-1111-1111-1111-111111111111',
        name: 'Test Notebook'
      });
      assert.equal(Object.hasOwn(res, 'emoji'), false, 'Response must not fabricate unused emoji');
    });
  });

  describe('A13: popup_permissionDenied exists in EN & RU locales', () => {
    it('defines non-empty popup_permissionDenied.message in both locales', () => {
      const en = readJson('_locales/en/messages.json');
      const ru = readJson('_locales/ru/messages.json');

      assert.equal(typeof en.popup_permissionDenied?.message, 'string');
      assert.ok(en.popup_permissionDenied.message.trim().length > 0);
      assert.equal(typeof ru.popup_permissionDenied?.message, 'string');
      assert.ok(ru.popup_permissionDenied.message.trim().length > 0);
    });
  });

  describe('A14: Copy URL batch error count reports every failed source', () => {
    it('reports 3 error entries when a batch of 3 URL sources fails with RPC 500', async () => {
      const { sandbox } = loadBackgroundVm();
      vm.runInContext(
        `
        NotebookLMAPI.getNotebook = async () => ({
          id: 'src-nb',
          sources: [
            { id: 's1', type: 'web_page', url: 'https://example.com/1', title: 'One' },
            { id: 's2', type: 'web_page', url: 'https://example.com/2', title: 'Two' },
            { id: 's3', type: 'web_page', url: 'https://example.com/3', title: 'Three' }
          ]
        });
        NotebookLMAPI.addSources = async () => {
          throw new Error('RPC 500');
        };
        `,
        sandbox
      );

      const result = await vm.runInContext(
        `NotebookLMAPI.copySources('src-nb', 'dst-nb', ['s1', 's2', 's3'], { at: 'at', bl: 'bl', authuser: 0 })`,
        sandbox
      );

      assert.equal(result.copied, 0);
      assert.equal(result.errors.length, 3, `Expected 3 error entries for 3 failed URLs, got ${result.errors.length}`);
    });
  });

  describe('A15: Cursor/VS Code deeplinks do not expose raw secret token in static DOM href', () => {
    it('renderMcpArtifacts does not assign real deeplinks to href and binds click handlers instead', () => {
      const appJs = readText('app/app.js');

      assert.doesNotMatch(
        appJs,
        /mcpCursorDeeplink\.href\s*=\s*realArtifacts\.cursorDeeplink/,
        'Must not write raw secret token into static mcpCursorDeeplink.href'
      );
      assert.doesNotMatch(
        appJs,
        /mcpVscodeDeeplink\.href\s*=\s*realArtifacts\.vscodeDeeplink/,
        'Must not write raw secret token into static mcpVscodeDeeplink.href'
      );
      assert.match(
        appJs,
        /mcpCursorDeeplink[\s\S]{0,120}addEventListener\s*\(\s*['"]click['"]/,
        'Must bind a click handler for mcpCursorDeeplink'
      );
      assert.match(
        appJs,
        /mcpVscodeDeeplink[\s\S]{0,120}addEventListener\s*\(\s*['"]click['"]/,
        'Must bind a click handler for mcpVscodeDeeplink'
      );
    });
  });

  describe('A16, A19, S2 & Optional', () => {
    it('A16: settings_youtubeHint scopes comments to videos & Shorts without claiming playlist/channel comment import', () => {
      const en = readJson('_locales/en/messages.json');
      const ru = readJson('_locales/ru/messages.json');

      const enHint = en.settings_youtubeHint?.message || '';
      const ruHint = ru.settings_youtubeHint?.message || '';

      assert.doesNotMatch(enHint, /to import videos or comments/i);
      assert.match(
        enHint,
        /comments\s+(?:from|on|for)\s+(?:individual\s+|YouTube\s+)?videos/i,
        'EN settings_youtubeHint must explicitly scope comments to videos/Shorts'
      );

      assert.doesNotMatch(ruHint, /импортировать видео или комментарии/i);
      assert.match(
        ruHint,
        /комментари[ияей]+[\s\S]{0,30}(?:видео|Shorts)/i,
        'RU settings_youtubeHint must explicitly scope comments to videos/Shorts'
      );
    });

    it('A19: README.md mentions optional site permission for non-www YouTube comments (m.youtube.com / youtube.com)', () => {
      const readme = readText('README.md');
      assert.match(readme, /m\.youtube\.com/i);
      assert.match(
        readme,
        /m\.youtube\.com[\s\S]{0,140}(?:permission|разрешен)|(?:permission|разрешен)[\s\S]{0,140}m\.youtube\.com/i,
        'README.md must mention optional permission for non-www YouTube comments'
      );
    });

    it('S2: background.js and app/app.js remove dead legacy pendingSnipe reads/writes in chrome.storage.local', () => {
      const bg = readText('background.js');
      const appJs = readText('app/app.js');

      assert.doesNotMatch(
        bg,
        /key\s*===\s*['"]pendingSnipe['"][\s\S]{0,200}chrome\.storage\.local/,
        'background.js must not fall back to chrome.storage.local for legacy pendingSnipe'
      );
      assert.doesNotMatch(
        bg,
        /sourceStorage\s*===\s*['"]local['"]|chrome\.storage\.local\.set\(\s*\{\s*\[(?:key|snipeKey)\]/,
        'background.js must not restore or write pendingSnipe into chrome.storage.local'
      );

      assert.doesNotMatch(
        appJs,
        /localKeys[\s\S]{0,120}['"]pendingSnipe['"]|storage\.pendingSnipe/,
        'app/app.js must not read legacy pendingSnipe from chrome.storage.local'
      );
      assert.doesNotMatch(
        appJs,
        /chrome\.storage\.local\.remove\s*\(\s*keyToRemove\s*\)/,
        'app/app.js must not remove legacy pendingSnipe from chrome.storage.local'
      );
    });

    it('Optional: build-mcpb.mjs manifest description, package version derivation, and package.json keywords', () => {
      const buildMcpb = readText('mcp-server/scripts/build-mcpb.mjs');
      const manifestMatch = buildMcpb.match(/function buildMcpbManifest\(\)\s*\{([\s\S]*?)\n\}/);
      assert.ok(manifestMatch, 'Expected buildMcpbManifest() in build-mcpb.mjs');
      assert.match(
        manifestMatch[1],
        /description:\s*\n?\s*['"][^'"]*(?:\bany\b|Codex|Antigravity|Windsurf)[^'"]*['"]/i,
        'MCPB manifest description must reflect universal MCP desktop agents'
      );

      const cliSrc = readText('mcp-server/bin/add-to-notebooklm-mcp.js');
      const stdioSrc = readText('mcp-server/lib/mcp-stdio.js');
      const pkg = readJson('mcp-server/package.json');

      assert.equal(cliSrc.includes("'1.4.0'") || cliSrc.includes('"1.4.0"'), false, 'CLI must not hardcode 1.4.0');
      assert.equal(stdioSrc.includes("'1.4.0'") || stdioSrc.includes('"1.4.0"'), false, 'mcp-stdio must not hardcode 1.4.0');
      assert.equal(new McpStdioServer({ bridge: {} }).serverInfo.version, pkg.version);

      for (const kw of ['codex', 'antigravity', 'windsurf', 'cherry-studio']) {
        assert.ok(pkg.keywords.includes(kw), `mcp-server/package.json keywords must include "${kw}"`);
      }

      // Ensure build-mcpb.mjs self-contained bundle also embeds ../package.json so standalone server/index.cjs works without package.json on disk
      assert.match(
        buildMcpb,
        /\.\.\/package\.json/,
        'build-mcpb.mjs must bundle ../package.json into __modules so standalone server/index.cjs resolves package version'
      );
    });
  });
});
