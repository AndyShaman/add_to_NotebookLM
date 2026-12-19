const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const TEST_EXT_ID = 'test-ext-id';

function readText(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

function loadBackgroundHarness({
  storageSync = {},
  storageLocal = {},
  tabs = [
    { id: 1, windowId: 1, active: true, url: 'https://example.com/secret', title: 'Secret Tab' },
    { id: 2, windowId: 1, active: false, url: 'https://bank.example/account', title: 'Bank' }
  ]
} = {}) {
  const code = readText('background.js');
  const syncStore = { selectedAccount: 0, ...storageSync };
  const localStore = {
    mcpEnabled: false,
    mcpAllowDelete: false,
    mcpAllowTabPdf: false,
    mcpToken: 'inert-test-token-12345',
    ...storageLocal
  };
  const sessionStore = {};
  const messageListeners = [];

  const calls = {
    syncGet: 0,
    localGet: 0,
    localSet: 0,
    tabsQuery: 0,
    tabsCreate: 0,
    debuggerAttach: 0,
    getTokens: 0,
    capturedAuthusers: []
  };

  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    ArrayBuffer,
    crypto: globalThis.crypto,
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    fetch: async () => {
      throw new Error('Unexpected fetch in sender-origin-auth test');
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
      action: {
        setBadgeText() {},
        setBadgeBackgroundColor() {}
      },
      storage: {
        sync: {
          get: async keys => {
            calls.syncGet++;
            if (keys == null) return { ...syncStore };
            const arr = Array.isArray(keys) ? keys : [keys];
            return Object.fromEntries(arr.filter(k => k in syncStore).map(k => [k, syncStore[k]]));
          },
          set: async obj => Object.assign(syncStore, obj)
        },
        local: {
          get: async keys => {
            calls.localGet++;
            if (keys == null) return { ...localStore };
            const arr = Array.isArray(keys) ? keys : [keys];
            return Object.fromEntries(arr.filter(k => k in localStore).map(k => [k, localStore[k]]));
          },
          set: async obj => {
            calls.localSet++;
            Object.assign(localStore, obj);
          },
          remove: async keys => {
            for (const k of Array.isArray(keys) ? keys : [keys]) delete localStore[k];
          }
        },
        session: {
          get: async keys => {
            if (keys == null) return { ...sessionStore };
            const arr = Array.isArray(keys) ? keys : [keys];
            return Object.fromEntries(arr.filter(k => k in sessionStore).map(k => [k, sessionStore[k]]));
          },
          set: async obj => Object.assign(sessionStore, obj),
          remove: async keys => {
            for (const k of Array.isArray(keys) ? keys : [keys]) delete sessionStore[k];
          }
        }
      },
      windows: {
        getLastFocused: async () => ({ id: 1 })
      },
      tabs: {
        query: async () => {
          calls.tabsQuery++;
          return tabs;
        },
        get: async id => tabs.find(t => t.id === id) || tabs[0],
        create: async opts => {
          calls.tabsCreate++;
          return { id: 999, url: opts?.url };
        },
        onUpdated: { addListener() {}, removeListener() {} }
      },
      debugger: {
        attach: async () => {
          calls.debuggerAttach++;
        },
        detach: async () => {},
        sendCommand: async () => ({ data: Buffer.from('%PDF-1.4').toString('base64') })
      }
    }
  };

  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;

  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'background.js' });

  sandbox.__calls = calls;
  vm.runInContext(
    `
    NotebookLMAPI.getTokens = async authuser => {
      __calls.getTokens++;
      __calls.capturedAuthusers.push(authuser);
      return { at: 'test-at', bl: 'test-bl', authuser };
    };
    NotebookLMAPI.listNotebooks = async () => [{ id: 'nb-1', title: 'Demo Notebook' }];
    NotebookLMAPI.getChatHistory = async () => [{ role: 'user', text: 'hello' }];
    NotebookLMAPI.deleteSources = async () => ({ success: true, deleted: 1 });
    NotebookLMAPI.addTextSource = async () => ({ success: true, sourceId: 'src-1' });
    NotebookLMAPI.getNotebook = async () => ({ id: 'nb-1', title: 'Demo', sources: [] });
    NotebookLMAPI.getSources = async () => [];
    NotebookLMAPI.checkDriveFreshness = async () => false;
    NotebookLMAPI.syncDriveSource = async () => ({ success: true });
    NotebookLMAPI.copySources = async () => ({ success: true });
    NotebookLMAPI.rpc = async () => null;
    `,
    sandbox
  );

  assert.equal(messageListeners.length, 1, 'Expected background.js to register one chrome.runtime.onMessage listener');
  const listener = messageListeners[0];

  function dispatchMessage(request, sender) {
    return new Promise((resolve, reject) => {
      try {
        listener(request, sender, resolve);
      } catch (err) {
        reject(err);
      }
    });
  }

  return { sandbox, syncStore, localStore, sessionStore, calls, dispatchMessage };
}

const ALLOWLISTED_CONTENT_SCRIPT_COMMANDS = [
  'get-chat-history',
  'list-notebooks',
  'delete-sources',
  'copy-sources',
  'get-copy-plan',
  'sync-drive-sources',
  'open-export-preview',
  'save-chat-as-source'
];

const PRIVILEGED_ONLY_COMMANDS = [
  'ping',
  'list-accounts',
  'list-notebooklm',
  'create-notebook',
  'add-source',
  'add-sources',
  'add-text-source',
  'import-pending-snipe',
  'get-current-tab',
  'get-all-tabs',
  'save-to-notebook',
  'save-to-notebooklm',
  'get-notebook',
  'get-sources',
  'delete-source',
  'get-parse-status',
  'cancel-parse',
  'add-as-pdf',
  'parse-comments',
  'review-prompt-record',
  'review-prompt-claim',
  'review-prompt-release',
  'review-prompt-rate',
  'review-prompt-dismiss',
  'mcp-get-status',
  'mcp-set-enabled',
  'mcp-set-allow-delete',
  'mcp-set-allow-tab-pdf',
  'mcp-rotate-token',
  'mcp-set-port',
  'mcp-reconnect-now'
];

describe('background.js sender origin validation and content-script command allowlist', () => {
  it('allows privileged chrome-extension://<id>/app/app.html and popup senders on privileged commands', async () => {
    const { dispatchMessage, localStore } = loadBackgroundHarness();

    const appPageSender = {
      id: TEST_EXT_ID,
      url: `chrome-extension://${TEST_EXT_ID}/app/app.html`
    };
    const appTabSender = {
      id: TEST_EXT_ID,
      frameId: 0,
      tab: { id: 42, url: `chrome-extension://${TEST_EXT_ID}/app/app.html` },
      url: `chrome-extension://${TEST_EXT_ID}/app/app.html`
    };
    const popupSender = {
      id: TEST_EXT_ID,
      url: `chrome-extension://${TEST_EXT_ID}/popup/popup.html`
    };

    const statusResp = await dispatchMessage({ cmd: 'mcp-get-status' }, appPageSender);
    assert.equal(statusResp.error, undefined);
    assert.equal(statusResp.token, 'inert-test-token-12345');

    const toggleResp = await dispatchMessage({ cmd: 'mcp-set-allow-delete', allowDelete: true }, appTabSender);
    assert.equal(toggleResp.error, undefined);
    assert.equal(toggleResp.allowDelete, true);
    assert.equal(localStore.mcpAllowDelete, true);

    const tabsResp = await dispatchMessage({ cmd: 'get-all-tabs' }, appPageSender);
    assert.equal(tabsResp.error, undefined);
    assert.equal(Array.isArray(tabsResp.tabs), true);
    assert.equal(tabsResp.tabs.length, 2);

    const currentTabResp = await dispatchMessage({ cmd: 'get-current-tab' }, popupSender);
    assert.equal(currentTabResp.error, undefined);
    assert.equal(currentTabResp.tab?.url, 'https://example.com/secret');
  });

  it('blocks content-script sender from leaking MCP token, mutating MCP settings, or reading tabs (proof scenario)', async () => {
    const { dispatchMessage, localStore, calls } = loadBackgroundHarness();

    const contentScriptSender = {
      id: TEST_EXT_ID,
      tab: { id: 99, url: 'https://notebooklm.google.com/notebook/inert-test' },
      url: 'https://notebooklm.google.com/notebook/inert-test'
    };

    const statusResp = await dispatchMessage({ cmd: 'mcp-get-status' }, contentScriptSender);
    const toggleResp = await dispatchMessage({ cmd: 'mcp-set-allow-delete', allowDelete: true }, contentScriptSender);
    const tabsResp = await dispatchMessage({ cmd: 'get-all-tabs' }, contentScriptSender);

    assert.equal(statusResp.error, 'Unauthorized sender for command');
    assert.equal(statusResp.token, undefined);
    assert.equal(toggleResp.error, 'Unauthorized sender for command');
    assert.equal(localStore.mcpAllowDelete, false);
    assert.equal(tabsResp.error, 'Unauthorized sender for command');
    assert.equal(tabsResp.tabs, undefined);

    // No side effects or pre-dispatch storage/token/tab lookups
    assert.equal(calls.syncGet, 0);
    assert.equal(calls.localSet, 0);
    assert.equal(calls.tabsQuery, 0);
    assert.equal(calls.getTokens, 0);
    assert.equal(calls.debuggerAttach, 0);
  });

  it('rejects all 31 extension-page-only commands from a top-level NotebookLM content script with zero side effects', async () => {
    const { dispatchMessage, localStore, calls } = loadBackgroundHarness();
    const initialToken = localStore.mcpToken;

    const topLevelContentSender = {
      id: TEST_EXT_ID,
      frameId: 0,
      tab: { id: 99, url: 'https://notebooklm.google.com/notebook/inert-test' },
      url: 'https://notebooklm.google.com/notebook/inert-test'
    };

    assert.equal(PRIVILEGED_ONLY_COMMANDS.length, 31);

    for (const cmd of PRIVILEGED_ONLY_COMMANDS) {
      const resp = await dispatchMessage(
        {
          cmd,
          allowDelete: true,
          allowTabPdf: true,
          enabled: true,
          port: 19999,
          notebookId: 'nb-1',
          tabId: 1,
          title: 'Test',
          videoId: 'vid-1',
          urls: ['https://example.com']
        },
        topLevelContentSender
      );
      assert.equal(resp.error, 'Unauthorized sender for command', `Expected ${cmd} to be rejected`);
      assert.equal(resp.token, undefined, `Expected ${cmd} not to leak token`);
      assert.equal(resp.tabs, undefined, `Expected ${cmd} not to leak tabs`);
    }

    assert.equal(localStore.mcpAllowDelete, false);
    assert.equal(localStore.mcpAllowTabPdf, false);
    assert.equal(localStore.mcpEnabled, false);
    assert.equal(localStore.mcpToken, initialToken);
    assert.equal(calls.syncGet, 0);
    assert.equal(calls.localSet, 0);
    assert.equal(calls.tabsQuery, 0);
    assert.equal(calls.getTokens, 0);
    assert.equal(calls.debuggerAttach, 0);
  });

  it('allows all 8 content-script commands from top-level notebooklm.google.com and notebook.google.com tabs and preserves authuser binding', async () => {
    const { dispatchMessage, calls } = loadBackgroundHarness({ storageSync: { selectedAccount: 0 } });

    const notebooklmSender = {
      id: TEST_EXT_ID,
      frameId: 0,
      tab: { id: 99, url: 'https://notebooklm.google.com/notebook/inert-test' },
      url: 'https://notebooklm.google.com/notebook/inert-test'
    };

    const notebookGoogleU2Sender = {
      id: TEST_EXT_ID,
      frameId: 0,
      tab: { id: 100, url: 'https://notebook.google.com/u/2/notebook/abc' },
      url: 'https://notebook.google.com/u/2/notebook/abc'
    };

    assert.equal(ALLOWLISTED_CONTENT_SCRIPT_COMMANDS.length, 8);

    const payloads = {
      'get-chat-history': { cmd: 'get-chat-history', notebookId: 'nb-1' },
      'list-notebooks': { cmd: 'list-notebooks' },
      'delete-sources': { cmd: 'delete-sources', notebookId: 'nb-1', sourceIds: ['s1'] },
      'copy-sources': { cmd: 'copy-sources', sourceNotebookId: 'nb-1', targetNotebookId: 'nb-2', sourceIds: ['s1'] },
      'get-copy-plan': { cmd: 'get-copy-plan', sourceNotebookId: 'nb-1', sourceIds: ['s1'] },
      'sync-drive-sources': { cmd: 'sync-drive-sources', notebookId: 'nb-1' },
      'open-export-preview': { cmd: 'open-export-preview', title: 'Chat', content: 'Hello', format: 'md' },
      'save-chat-as-source': { cmd: 'save-chat-as-source', targetNotebookId: 'nb-1', title: 'Chat', text: 'Hello' }
    };

    for (const cmd of ALLOWLISTED_CONTENT_SCRIPT_COMMANDS) {
      const resp = await dispatchMessage(payloads[cmd], notebooklmSender);
      assert.notEqual(resp.error, 'Unauthorized sender for command', `Expected allowlisted command ${cmd} to be authorized`);
    }

    // Verify tabBoundCommands authuser binding on notebook.google.com/u/2/...
    calls.capturedAuthusers.length = 0;
    const u2Resp = await dispatchMessage({ cmd: 'list-notebooks' }, notebookGoogleU2Sender);
    assert.equal(u2Resp.error, undefined);
    assert.deepEqual(calls.capturedAuthusers, [2]);
  });

  it('rejects host confusion, non-HTTPS, non-default port, subframe, wrong extension ID, and spoofed tab senders even for allowlisted commands', async () => {
    const { dispatchMessage, calls } = loadBackgroundHarness();

    const invalidSenders = [
      // Missing or invalid sender
      undefined,
      null,
      {},
      // Wrong extension ID
      {
        id: 'other-extension-id',
        url: `chrome-extension://${TEST_EXT_ID}/app/app.html`
      },
      {
        id: 'other-extension-id',
        frameId: 0,
        tab: { id: 99, url: 'https://notebooklm.google.com/notebook/1' },
        url: 'https://notebooklm.google.com/notebook/1'
      },
      // Missing extension ID
      {
        frameId: 0,
        tab: { id: 99, url: 'https://notebooklm.google.com/notebook/1' },
        url: 'https://notebooklm.google.com/notebook/1'
      },
      // Host confusion attacks
      {
        id: TEST_EXT_ID,
        frameId: 0,
        tab: { id: 99, url: 'https://notebooklm.google.com.evil.example/notebook/1' },
        url: 'https://notebooklm.google.com.evil.example/notebook/1'
      },
      {
        id: TEST_EXT_ID,
        frameId: 0,
        tab: { id: 99, url: 'https://evil.notebooklm.google.com/notebook/1' },
        url: 'https://evil.notebooklm.google.com/notebook/1'
      },
      {
        id: TEST_EXT_ID,
        frameId: 0,
        tab: { id: 99, url: 'https://evil.example/?next=https://notebooklm.google.com/' },
        url: 'https://evil.example/?next=https://notebooklm.google.com/'
      },
      // Insecure protocol
      {
        id: TEST_EXT_ID,
        frameId: 0,
        tab: { id: 99, url: 'http://notebooklm.google.com/notebook/1' },
        url: 'http://notebooklm.google.com/notebook/1'
      },
      // Non-default port
      {
        id: TEST_EXT_ID,
        frameId: 0,
        tab: { id: 99, url: 'https://notebooklm.google.com:8443/notebook/1' },
        url: 'https://notebooklm.google.com:8443/notebook/1'
      },
      // Subframe (frameId !== 0)
      {
        id: TEST_EXT_ID,
        frameId: 1,
        tab: { id: 99, url: 'https://notebooklm.google.com/notebook/1' },
        url: 'https://notebooklm.google.com/notebook/1'
      },
      // Missing frameId on tab sender
      {
        id: TEST_EXT_ID,
        tab: { id: 99, url: 'https://notebooklm.google.com/notebook/1' },
        url: 'https://notebooklm.google.com/notebook/1'
      },
      // Iframed extension page inside a web tab
      {
        id: TEST_EXT_ID,
        frameId: 0,
        tab: { id: 99, url: 'https://evil.example/' },
        url: `chrome-extension://${TEST_EXT_ID}/app/app.html`
      },
      // Non-tab sender with non-extension URL
      {
        id: TEST_EXT_ID,
        url: 'https://notebooklm.google.com/notebook/1'
      },
      // Extension URL with wrong host/id
      {
        id: TEST_EXT_ID,
        url: 'chrome-extension://different-id/app/app.html'
      }
    ];

    for (const sender of invalidSenders) {
      const resp = await dispatchMessage({ cmd: 'list-notebooks' }, sender);
      assert.equal(
        resp.error,
        'Unauthorized sender for command',
        `Expected invalid sender ${JSON.stringify(sender)} to be rejected`
      );
    }

    assert.equal(calls.syncGet, 0);
    assert.equal(calls.getTokens, 0);
  });
});
