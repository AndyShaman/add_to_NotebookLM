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

function loadBackgroundHarness({ fetchImpl } = {}) {
  const code = readText('background.js');
  const tabUpdatedListeners = [];
  const sentTabMessages = [];

  const sandbox = {
    console: { log() {}, error() {}, warn() {}, info() {} },
    Date,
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
      storage: {
        sync: {
          get: async () => ({ selectedAccount: 0 }),
          set: async () => {}
        },
        local: {
          get: async () => ({ mcpEnabled: false, mcpAllowDelete: false, mcpAllowTabPdf: false }),
          set: async () => {},
          remove: async () => {}
        },
        session: {
          get: async () => ({}),
          set: async () => {},
          remove: async () => {}
        }
      },
      windows: { getLastFocused: async () => ({ id: 1 }) },
      tabs: {
        query: async () => [],
        onUpdated: {
          addListener: fn => tabUpdatedListeners.push(fn)
        },
        sendMessage: async (tabId, message) => {
          sentTabMessages.push({ tabId, message });
          return { ok: true };
        }
      },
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

  return {
    api: vm.runInContext('NotebookLMAPI', sandbox),
    tabUpdatedListeners,
    sentTabMessages
  };
}

function createRealisticNotebookLmHarness({
  initialPath = '/',
  withPanelsInContainer = false,
  withNavigationApi = true,
  wrapInAppRoot = false
} = {}) {
  let now = 0;
  let nextTimerId = 1;
  const timers = new Map();
  const activeObservers = new Set();
  const runtimeMessageListeners = [];
  const navigationListeners = new Map();
  const winListeners = new Map();
  const docListeners = new Map();

  const metrics = {
    sourceObserverCallbacks: 0,
    chatObserverCallbacks: 0,
    containerObserverCallbacks: 0,
    appRootObserverCallbacks: 0,
    bodyObserverCallbacks: 0
  };

  function fakeSetTimeout(fn, delay = 0) {
    const id = nextTimerId++;
    timers.set(id, { id, fn, runAt: now + Math.max(0, Number(delay) || 0) });
    return id;
  }

  function fakeClearTimeout(id) {
    timers.delete(id);
  }

  function advanceTime(ms) {
    const target = now + ms;
    while (true) {
      let earliest = null;
      for (const t of timers.values()) {
        if (t.runAt <= target && (!earliest || t.runAt < earliest.runAt || (t.runAt === earliest.runAt && t.id < earliest.id))) {
          earliest = t;
        }
      }
      if (!earliest) break;
      timers.delete(earliest.id);
      now = earliest.runAt;
      earliest.fn();
    }
    now = target;
  }

  function isAncestor(ancestor, node) {
    let cur = node;
    while (cur) {
      if (cur === ancestor) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  function matchesCompound(el, sel) {
    const s = sel.trim();
    if (!s) return false;
    if (s.startsWith('.')) return el.classList.contains(s.slice(1));
    if (s.startsWith('#')) return el.id === s.slice(1);
    const attrContains = s.match(/^\[([a-zA-Z0-9_-]+)\*="([^"]+)"\]$/);
    if (attrContains) {
      const val = attrContains[1] === 'class' ? el.className : (el.getAttribute(attrContains[1]) || '');
      return val.includes(attrContains[2]);
    }
    const attrEq = s.match(/^([a-zA-Z0-9_-]+)\[([a-zA-Z0-9_-]+)="([^"]+)"\]$/);
    if (attrEq) {
      return el.tagName === attrEq[1].toUpperCase() && el.getAttribute(attrEq[2]) === attrEq[3];
    }
    const tagClass = s.match(/^([a-zA-Z0-9_-]+)\.([a-zA-Z0-9_-]+)$/);
    if (tagClass) {
      return el.tagName === tagClass[1].toUpperCase() && el.classList.contains(tagClass[2]);
    }
    return el.tagName === s.toUpperCase();
  }

  function matchesSimple(el, sel) {
    const s = sel.trim();
    if (s.includes(' ')) {
      const parts = s.split(/\s+/).filter(Boolean);
      if (!matchesCompound(el, parts[parts.length - 1])) return false;
      let cur = el.parentElement;
      let idx = parts.length - 2;
      while (cur && idx >= 0) {
        if (matchesCompound(cur, parts[idx])) idx -= 1;
        cur = cur.parentElement;
      }
      return idx < 0;
    }
    return matchesCompound(el, s);
  }

  function matchesSelectorList(el, selectorList) {
    return selectorList.split(',').some(part => matchesSimple(el, part));
  }

  function notifyObservers(target, type, attributeName = null) {
    for (const obs of Array.from(activeObservers)) {
      if (!obs.target) continue;
      if (type === 'childList' && !obs.options.childList) continue;
      if (type === 'attributes') {
        if (!obs.options.attributes) continue;
        if (obs.options.attributeFilter && !obs.options.attributeFilter.includes(attributeName)) continue;
      }
      const isSelf = obs.target === target;
      const isDescendant = obs.options.subtree && isAncestor(obs.target, target);
      if (!isSelf && !isDescendant) continue;

      if (obs.target === doc.body) {
        metrics.bodyObserverCallbacks += 1;
      } else if (obs.target.classList.contains('source-panel')) {
        metrics.sourceObserverCallbacks += 1;
      } else if (obs.target.classList.contains('chat-panel') || obs.target.tagName === 'CHAT-PANEL') {
        metrics.chatObserverCallbacks += 1;
      } else if (obs.target.classList.contains('panel-container')) {
        metrics.containerObserverCallbacks += 1;
      } else if (obs.target.tagName === 'APP-ROOT') {
        metrics.appRootObserverCallbacks += 1;
      }

      obs.callback([{ type, target, attributeName }], obs);
    }
  }

  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback;
      this.target = null;
      this.options = null;
      this.connected = false;
    }
    observe(target, options = {}) {
      this.target = target;
      this.options = options;
      this.connected = true;
      activeObservers.add(this);
    }
    disconnect() {
      this.connected = false;
      activeObservers.delete(this);
    }
  }

  function createElement(tag) {
    const attrs = new Map();
    const classes = new Set();
    const listeners = new Map();
    let textValue = '';
    const el = {
      tagName: String(tag).toUpperCase(),
      parentElement: null,
      children: [],
      dataset: {},
      disabled: false,
      title: '',
      type: '',
      checked: false,
      style: { display: '', cssText: '' },
      classList: {
        add(...names) {
          names.forEach(n => classes.add(n));
          notifyObservers(el, 'attributes', 'class');
        },
        remove(...names) {
          names.forEach(n => classes.delete(n));
          notifyObservers(el, 'attributes', 'class');
        },
        contains: n => classes.has(n)
      },
      get id() { return attrs.get('id') || ''; },
      set id(val) { attrs.set('id', String(val)); },
      get className() { return Array.from(classes).join(' '); },
      set className(val) {
        classes.clear();
        String(val || '').split(/\s+/).filter(Boolean).forEach(c => classes.add(c));
        notifyObservers(el, 'attributes', 'class');
      },
      get textContent() { return textValue; },
      set textContent(val) {
        textValue = String(val ?? '');
        notifyObservers(el, 'childList');
      },
      get innerHTML() { return textValue; },
      set innerHTML(val) {
        textValue = String(val ?? '');
        notifyObservers(el, 'childList');
      },
      get isConnected() {
        let cur = el;
        while (cur) {
          if (cur === doc.documentElement) return true;
          cur = cur.parentElement;
        }
        return false;
      },
      get firstChild() { return el.children[0] || null; },
      get lastElementChild() { return el.children[el.children.length - 1] || null; },
      get nextSibling() {
        if (!el.parentElement) return null;
        const idx = el.parentElement.children.indexOf(el);
        return idx >= 0 ? el.parentElement.children[idx + 1] || null : null;
      },
      setAttribute(name, val) {
        if (name === 'class') { el.className = val; return; }
        attrs.set(name, String(val));
        notifyObservers(el, 'attributes', name);
      },
      getAttribute(name) {
        if (name === 'class') return el.className;
        return attrs.has(name) ? attrs.get(name) : null;
      },
      hasAttribute: name => attrs.has(name),
      appendChild(child) {
        if (child.parentElement) child.remove();
        child.parentElement = el;
        el.children.push(child);
        notifyObservers(el, 'childList');
        return child;
      },
      insertBefore(child, ref) {
        if (child.parentElement) child.remove();
        child.parentElement = el;
        const idx = ref ? el.children.indexOf(ref) : -1;
        if (idx === -1) el.children.push(child);
        else el.children.splice(idx, 0, child);
        notifyObservers(el, 'childList');
        return child;
      },
      insertAdjacentElement(pos, child) {
        if (pos === 'afterend' && el.parentElement) {
          el.parentElement.insertBefore(child, el.nextSibling);
        }
        return child;
      },
      remove() {
        if (!el.parentElement) return;
        const parent = el.parentElement;
        const idx = parent.children.indexOf(el);
        if (idx !== -1) parent.children.splice(idx, 1);
        el.parentElement = null;
        notifyObservers(parent, 'childList');
      },
      contains: node => isAncestor(el, node),
      closest(sel) {
        let cur = el;
        while (cur) {
          if (matchesSelectorList(cur, sel)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      querySelectorAll(sel) {
        const res = [];
        function walk(node) {
          for (const child of node.children) {
            if (matchesSelectorList(child, sel)) res.push(child);
            walk(child);
          }
        }
        walk(el);
        return res;
      },
      querySelector(sel) {
        return el.querySelectorAll(sel)[0] || null;
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      }
    };
    return el;
  }

  const documentElement = createElement('html');
  const head = createElement('head');
  const body = createElement('body');
  documentElement.appendChild(head);
  documentElement.appendChild(body);

  const header = createElement('div');
  header.className = 'notebook-header';
  header.style.display = 'flex';
  const h1 = createElement('h1');
  h1.textContent = 'Test Notebook';
  header.appendChild(h1);
  body.appendChild(header);

  const doc = {
    documentElement,
    head,
    body,
    readyState: 'complete',
    createElement,
    getElementById(id) {
      let found = null;
      function walk(node) {
        if (found) return;
        if (node.id === id) { found = node; return; }
        for (const child of node.children) walk(child);
      }
      walk(documentElement);
      return found;
    },
    querySelector: sel => documentElement.querySelector(sel),
    querySelectorAll: sel => documentElement.querySelectorAll(sel),
    contains: node => isAncestor(documentElement, node),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    }
  };

  function buildSourcePanel() {
    const sp = createElement('div');
    sp.className = 'source-panel';
    const row = createElement('div');
    row.style.display = 'flex';
    const h2 = createElement('h2');
    h2.textContent = 'Sources';
    const collapseBtn = createElement('button');
    row.appendChild(h2);
    row.appendChild(collapseBtn);
    sp.appendChild(row);
    return sp;
  }

  function buildChatPanel() {
    const cp = createElement('div');
    cp.className = 'chat-panel';
    const chatHeader = createElement('div');
    chatHeader.className = 'chat-panel-header';
    const chatContent = createElement('div');
    chatContent.className = 'chat-panel-content';
    cp.appendChild(chatHeader);
    cp.appendChild(chatContent);
    return { cp, chatContent };
  }

  let appRoot = null;
  let panelContainer = null;
  let sourcePanel = null;
  let chatPanel = null;
  let chatContent = null;

  if (withPanelsInContainer) {
    panelContainer = createElement('div');
    panelContainer.className = 'panel-container';
    sourcePanel = buildSourcePanel();
    const builtChat = buildChatPanel();
    chatPanel = builtChat.cp;
    chatContent = builtChat.chatContent;
    panelContainer.appendChild(sourcePanel);
    panelContainer.appendChild(chatPanel);
    if (wrapInAppRoot) {
      appRoot = createElement('app-root');
      appRoot.appendChild(panelContainer);
      body.appendChild(appRoot);
    } else {
      body.appendChild(panelContainer);
    }
  }

  const locationObj = {
    origin: 'https://notebook.google.com',
    pathname: initialPath,
    get href() { return `${this.origin}${this.pathname}`; }
  };

  const historyObj = {
    pushState(_s, _t, url) {
      if (typeof url === 'string') {
        locationObj.pathname = url.startsWith('http') ? new URL(url).pathname : url;
      }
    },
    replaceState(_s, _t, url) {
      if (typeof url === 'string') {
        locationObj.pathname = url.startsWith('http') ? new URL(url).pathname : url;
      }
    }
  };

  const navigationObj = withNavigationApi
    ? {
        addEventListener(type, fn) {
          if (!navigationListeners.has(type)) navigationListeners.set(type, []);
          navigationListeners.get(type).push(fn);
        },
        dispatch(type) {
          for (const fn of navigationListeners.get(type) || []) fn({ type });
        }
      }
    : undefined;

  const windowObj = {
    location: locationObj,
    history: historyObj,
    navigation: navigationObj,
    navigator: { language: 'en-US' },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    }
  };

  const chromeObj = {
    storage: {
      sync: {
        async get() { return { enableBulkDelete: true, enableSyncDrive: true, language: 'en' }; }
      },
      onChanged: { addListener() {} }
    },
    runtime: {
      sendMessage(_msg, cb) { if (cb) cb({}); },
      onMessage: {
        addListener(fn) { runtimeMessageListeners.push(fn); }
      },
      lastError: null
    }
  };

  const sandbox = {
    window: windowObj,
    document: doc,
    location: locationObj,
    history: historyObj,
    navigator: windowObj.navigator,
    chrome: chromeObj,
    MutationObserver: FakeMutationObserver,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    getComputedStyle: el => ({ display: el?.style?.display || 'block' }),
    confirm: () => true,
    console,
    URL,
    Blob,
    NotebookLMExport: {
      formatChatToMarkdown: () => '',
      formatAnswerToMarkdown: () => ({ title: 'Answer', text: '' }),
      convertChatViewerNodeToMarkdown: () => ''
    }
  };
  sandbox.globalThis = sandbox;

  vm.createContext(sandbox);
  vm.runInContext(readText('content/notebooklm.js'), sandbox, { filename: 'content/notebooklm.js' });

  return {
    document: doc,
    body,
    appRoot,
    location: locationObj,
    navigation: navigationObj,
    panelContainer,
    sourcePanel,
    chatPanel,
    chatContent,
    buildSourcePanel,
    buildChatPanel,
    createElement,
    activeObservers,
    metrics,
    advanceTime,
    deliverRuntimeMessage(msg) {
      for (const fn of runtimeMessageListeners) fn(msg, { id: 'test-ext-id' }, () => {});
    },
    resetMetrics() {
      metrics.sourceObserverCallbacks = 0;
      metrics.chatObserverCallbacks = 0;
      metrics.containerObserverCallbacks = 0;
      metrics.appRootObserverCallbacks = 0;
      metrics.bodyObserverCallbacks = 0;
    },
    async flushMicrotasks() {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    }
  };
}

describe('v1.4.2 release fixes — isolated-world SPA navigation, panel replacement, and batch token refresh', () => {
  it('background.js notifies NotebookLM tabs via chrome.tabs.onUpdated only for valid NotebookLM URLs', async () => {
    const { tabUpdatedListeners, sentTabMessages } = loadBackgroundHarness();
    assert.equal(tabUpdatedListeners.length, 1, 'background.js must register chrome.tabs.onUpdated listener');

    const onUpdated = tabUpdatedListeners[0];
    onUpdated(10, { status: 'loading' });
    onUpdated(11, { url: 'https://example.com/notebook/123' });
    onUpdated(12, { url: 'http://notebook.google.com/notebook/123' });
    onUpdated(13, { url: 'https://notebook.google.com/notebook/11111111-1111-1111-1111-111111111111' });
    onUpdated(14, { url: 'https://notebooklm.google.com/' });

    assert.deepEqual(JSON.parse(JSON.stringify(sentTabMessages)), [
      {
        tabId: 13,
        message: {
          cmd: 'nlm-url-changed',
          url: 'https://notebook.google.com/notebook/11111111-1111-1111-1111-111111111111'
        }
      },
      {
        tabId: 14,
        message: {
          cmd: 'nlm-url-changed',
          url: 'https://notebooklm.google.com/'
        }
      }
    ]);
  });

  it('content/notebooklm.js detects MAIN-world SPA navigation from home "/" to "/notebook/<id>" and back via nlm-url-changed', async () => {
    const h = createRealisticNotebookLmHarness({
      initialPath: '/',
      withPanelsInContainer: false,
      withNavigationApi: false
    });
    await h.flushMicrotasks();
    h.advanceTime(1000);

    // Home view: no observers, no toolbar
    assert.equal(h.activeObservers.size, 0);
    assert.equal(h.document.getElementById('nlm-chat-toolbar'), null);

    // Simulate Angular MAIN-world history.pushState (isolated-world history.pushState is NOT called!)
    h.location.pathname = '/notebook/11111111-1111-1111-1111-111111111111';
    const panelContainer = h.createElement('div');
    panelContainer.className = 'panel-container';
    const sp = h.buildSourcePanel();
    const { cp } = h.buildChatPanel();
    panelContainer.appendChild(sp);
    panelContainer.appendChild(cp);
    h.body.appendChild(panelContainer);

    h.deliverRuntimeMessage({
      cmd: 'nlm-url-changed',
      url: h.location.href
    });
    h.advanceTime(1500);

    assert.ok(h.document.getElementById('nlm-chat-toolbar'), 'Chat toolbar must inject after MAIN-world SPA navigation to notebook');
    assert.ok(h.document.getElementById('nlm-sync-drive-btn'), 'Drive sync button must inject after MAIN-world SPA navigation');
    assert.equal(
      Array.from(h.activeObservers).some(o => o.target === sp),
      true,
      'Source panel observer must attach after SPA navigation'
    );
    assert.equal(
      Array.from(h.activeObservers).some(o => o.target === cp),
      true,
      'Chat panel observer must attach after SPA navigation'
    );

    // Navigate back to "/" in MAIN world
    h.location.pathname = '/';
    h.deliverRuntimeMessage({ cmd: 'nlm-url-changed', url: h.location.href });
    h.advanceTime(700);

    assert.equal(h.activeObservers.size, 0, 'All observers must disconnect when navigating back to home view');
    assert.equal(h.document.getElementById('nlm-chat-toolbar'), null, 'Chat toolbar must be removed on home view');
  });

  it('content/notebooklm.js automatically re-attaches observers and re-injects UI when Angular replaces .chat-panel or .source-panel inside .panel-container without any click', async () => {
    const h = createRealisticNotebookLmHarness({
      initialPath: '/notebook/11111111-1111-1111-1111-111111111111',
      withPanelsInContainer: true
    });
    await h.flushMicrotasks();
    h.advanceTime(1000);

    assert.ok(h.document.getElementById('nlm-chat-toolbar'));
    assert.ok(h.document.getElementById('nlm-sync-drive-btn'));
    assert.equal(
      Array.from(h.activeObservers).some(o => o.target === h.body),
      false,
      'Zero persistent observers on document.body'
    );

    // AI streaming inside .chat-panel must NOT wake parent container or source observers
    h.resetMetrics();
    const msg = h.createElement('div');
    msg.className = 'to-user-container';
    h.chatContent.appendChild(msg);
    for (let i = 0; i < 15; i++) {
      const span = h.createElement('span');
      span.textContent = `chunk-${i}`;
      msg.appendChild(span);
    }
    h.advanceTime(300);
    assert.equal(h.metrics.sourceObserverCallbacks, 0);
    assert.equal(h.metrics.containerObserverCallbacks, 0, 'Shallow panel-container observer must not fire during chat streaming');
    assert.equal(h.metrics.bodyObserverCallbacks, 0);

    // Replace .chat-panel inside .panel-container without any click
    const oldChatObserver = Array.from(h.activeObservers).find(o => o.target === h.chatPanel);
    assert.ok(oldChatObserver);
    h.chatPanel.remove();
    const { cp: newChatPanel, chatContent: newChatContent } = h.buildChatPanel();
    const actionBar = h.createElement('div');
    actionBar.className = 'actions-container';
    const pair = h.createElement('div');
    pair.className = 'to-user-container';
    pair.appendChild(actionBar);
    newChatContent.appendChild(pair);
    h.panelContainer.appendChild(newChatPanel);
    h.advanceTime(400);

    assert.equal(oldChatObserver.connected, false, 'Old chat observer must be disconnected');
    assert.equal(
      Array.from(h.activeObservers).some(o => o.target === newChatPanel),
      true,
      'New chat observer must attach automatically without a click'
    );
    assert.ok(newChatPanel.querySelector('#nlm-chat-toolbar'), 'Chat toolbar must re-inject into replaced .chat-panel');
    assert.ok(actionBar.querySelector('.nlm-save-answer-action'), 'Save to Source must inject in replaced .chat-panel');

    // Replace .source-panel inside .panel-container without any click
    const oldSourceObserver = Array.from(h.activeObservers).find(o => o.target === h.sourcePanel);
    assert.ok(oldSourceObserver);
    h.sourcePanel.remove();
    const newSourcePanel = h.buildSourcePanel();
    h.panelContainer.appendChild(newSourcePanel);
    h.advanceTime(400);

    assert.equal(oldSourceObserver.connected, false, 'Old source observer must be disconnected');
    assert.equal(
      Array.from(h.activeObservers).some(o => o.target === newSourcePanel),
      true,
      'New source observer must attach automatically without a click'
    );
    assert.ok(newSourcePanel.querySelector('#nlm-sync-drive-btn'), 'Drive sync button must re-inject into replaced .source-panel');
  });

  it('NotebookLMAPI.resolveTokens reuses refreshed cached token across a multi-RPC batch instead of re-failing with stale passed token', async () => {
    let homepageFetches = 0;
    const rpcTokensSeen = [];

    const { api } = loadBackgroundHarness({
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
          return makeResponse({ ok: false, status: 401, url, text: 'Unauthorized' });
        }
        return makeResponse({ url, text: makeRpcResponse('izAoDd', ['ok']) });
      }
    });

    // Caller obtains v1 once, then runs a 3-item batch passing that same stale token object
    const initialTokens = await api.getTokens(0);
    assert.equal(homepageFetches, 1);

    await api.rpc('izAoDd', ['item-1'], '/notebook/nb-1', initialTokens);
    await api.rpc('izAoDd', ['item-2'], '/notebook/nb-1', initialTokens);
    await api.rpc('izAoDd', ['item-3'], '/notebook/nb-1', initialTokens);

    assert.equal(homepageFetches, 2, 'Should refresh homepage token once, not once per item in batch');
    assert.deepEqual(rpcTokensSeen, ['at-v1', 'at-v2', 'at-v2', 'at-v2']);
  });

  it('release version is bumped to 1.4.2+ in manifest.json while mcp-server stays untouched at 1.4.0', () => {
    const manifest = readJson('manifest.json');
    const pkg = readJson('mcp-server/package.json');

    assert.match(manifest.version, /^1\.4\.[2-9]\d*$/);
    assert.equal(pkg.version, '1.4.0');
  });
});

describe('v1.4.2 Round 1 review regression tests', () => {
  function loadBackgroundR1Harness({ fetchImpl } = {}) {
    const code = readText('background.js');
    const calls = {
      storageLocalGet: 0,
      fetch: 0
    };

    const sandbox = {
      console: { log() {}, error() {}, warn() {}, info() {} },
      Date,
      URL,
      URLSearchParams,
      TextEncoder,
      TextDecoder,
      AbortController,
      btoa: globalThis.btoa,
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
      fetch: async (...args) => {
        calls.fetch += 1;
        if (!fetchImpl) throw new Error('Unexpected fetch');
        return fetchImpl(...args);
      },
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
        storage: {
          sync: {
            get: async () => ({ selectedAccount: 0 }),
            set: async () => {}
          },
          local: {
            get: async () => {
              calls.storageLocalGet += 1;
              return {
                mcpEnabled: false,
                mcpAllowDelete: false,
                mcpAllowTabPdf: false,
                mcpToken: 'inert-test-token-12345'
              };
            },
            set: async () => {},
            remove: async () => {}
          },
          session: {
            get: async () => ({}),
            set: async () => {},
            remove: async () => {}
          }
        },
        windows: { getLastFocused: async () => ({ id: 1 }) },
        tabs: {
          query: async () => [],
          onUpdated: { addListener() {} },
          sendMessage: async () => ({ ok: true })
        },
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

    return {
      api: vm.runInContext('NotebookLMAPI', sandbox),
      handleMessage: vm.runInContext('handleMessage', sandbox),
      calls
    };
  }

  function createDeferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  it('R1-2: background.js enforces strict sender validation for non-zero frameId without tab and missing tab.url', async () => {
    const { handleMessage, calls } = loadBackgroundR1Harness({
      fetchImpl: async url => {
        if (url.startsWith('https://notebook.google.com')) {
          return makeResponse({ url, text: makeHomepageHtml('bl-r1', 'at-r1') });
        }
        return makeResponse({ url, text: makeRpcResponse('wXbhsf', [[]]) });
      }
    });

    // Wait for background.js startup ensureMcpBridge() microtask before measuring handler side effects
    await new Promise(r => setTimeout(r, 0));
    calls.storageLocalGet = 0;
    calls.fetch = 0;

    // Case A: non-zero frameId without tab
    const respA = await handleMessage(
      { cmd: 'mcp-get-status' },
      { id: 'test-ext-id', frameId: 1, url: 'chrome-extension://test-ext-id/popup/popup.html' }
    );
    assert.deepEqual(JSON.parse(JSON.stringify(respA)), { error: 'Unauthorized sender for command' });
    assert.equal(calls.storageLocalGet, 0, 'Rejected subframe sender must perform 0 storage.local.get calls');

    // Case B: tab sender with missing tab.url
    const respB = await handleMessage(
      { cmd: 'list-notebooks' },
      { id: 'test-ext-id', frameId: 0, tab: { id: 1 }, url: 'https://notebook.google.com/u/2/notebook/abc' }
    );
    assert.deepEqual(JSON.parse(JSON.stringify(respB)), { error: 'Unauthorized sender for command' });
    assert.equal(calls.fetch, 0, 'Rejected tab sender without tab.url must perform 0 fetch calls');

    // Case C (control): valid popup succeeds
    const respC = await handleMessage(
      { cmd: 'mcp-get-status' },
      { id: 'test-ext-id', url: 'chrome-extension://test-ext-id/popup/popup.html' }
    );
    assert.notEqual(respC.error, 'Unauthorized sender for command', 'Valid popup sender must remain authorized');
  });

  it('R1-3: stale in-flight getTokens() must not overwrite fresher forceRefresh or survive invalidateTokens()', async () => {
    // Scenario A: out-of-order completion (forceRefresh finishes before older in-flight fetch)
    {
      const deferredOld = createDeferred();
      const deferredFresh = createDeferred();
      let fetchCount = 0;

      const { api } = loadBackgroundR1Harness({
        fetchImpl: () => {
          fetchCount += 1;
          if (fetchCount === 1) return deferredOld.promise;
          if (fetchCount === 2) return deferredFresh.promise;
          throw new Error(`Unexpected extra fetch #${fetchCount}`);
        }
      });

      const pOld = api.getTokens(0);
      const pFresh = api.getTokens(0, { forceRefresh: true });
      assert.equal(fetchCount, 2);

      deferredFresh.resolve(makeResponse({ text: makeHomepageHtml('bl-fresh', 'at-fresh') }));
      const fresh = await pFresh;
      assert.equal(fresh.at, 'at-fresh');

      deferredOld.resolve(makeResponse({ text: makeHomepageHtml('bl-old', 'at-old') }));
      await pOld;

      const after = await api.getTokens(0);
      assert.equal(after.at, 'at-fresh', 'Stale in-flight fetch must not overwrite fresher forceRefresh token');
      assert.equal(fetchCount, 2, 'No 3rd fetch should occur when fresh token is cached');
    }

    // Scenario B: invalidateTokens during in-flight fetch
    {
      const deferredStale = createDeferred();
      let fetchCount = 0;

      const { api } = loadBackgroundR1Harness({
        fetchImpl: async () => {
          fetchCount += 1;
          if (fetchCount === 1) return deferredStale.promise;
          return makeResponse({ text: makeHomepageHtml('bl-new', 'at-new') });
        }
      });

      const pStale = api.getTokens(0);
      api.invalidateTokens(0);
      const pNew = api.getTokens(0);

      deferredStale.resolve(makeResponse({ text: makeHomepageHtml('bl-stale', 'at-stale') }));
      const [, newTokens] = await Promise.all([pStale, pNew]);

      assert.equal(newTokens.at, 'at-new', 'getTokens() after invalidateTokens() must not join invalidated in-flight fetch');
      const after = await api.getTokens(0);
      assert.equal(after.at, 'at-new', 'Cache must hold at-new and never revert to invalidated at-stale');
    }
  });

  it('R1-4: askNotebook detects HTTP 200 auth error frame, retries once, and rejects on double failure', async () => {
    // Sub-check 1: HTTP 200 er 401 UNAUTHENTICATED followed by valid v2 stream response
    {
      let homepageFetches = 0;
      const askTokensSeen = [];

      const { api } = loadBackgroundR1Harness({
        fetchImpl: async (url, options = {}) => {
          if (url === 'https://notebook.google.com') {
            homepageFetches += 1;
            return makeResponse({
              url,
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
            if (at === 'at-v1') {
              return makeResponse({
                ok: true,
                status: 200,
                url,
                text: `)]}'\n\n[["er",null,null,null,null,401,"UNAUTHENTICATED"]]\n`
              });
            }
            const payload = JSON.stringify([['Recovered from HTTP 200 er frame', null, null, null, [1]]]);
            return makeResponse({
              ok: true,
              status: 200,
              url,
              text: `)]}'\n\n${JSON.stringify([['wrb.fr', null, payload]])}\n`
            });
          }
          throw new Error(`Unexpected URL: ${url}`);
        }
      });

      const cached = await api.getTokens(0);
      assert.equal(cached.at, 'at-v1');

      const result = await api.askNotebook('nb-1', 'Test question', { tokens: cached });
      assert.equal(result.text, 'Recovered from HTTP 200 er frame');
      assert.equal(homepageFetches, 2);
      assert.deepEqual(askTokensSeen, ['at-v1', 'at-v2']);
    }

    // Sub-check 2: both attempts return HTTP 200 er 401 UNAUTHENTICATED -> must reject after single retry
    {
      let homepageFetches = 0;
      const askTokensSeen = [];

      const { api } = loadBackgroundR1Harness({
        fetchImpl: async (url, options = {}) => {
          if (url === 'https://notebook.google.com') {
            homepageFetches += 1;
            return makeResponse({
              url,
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
            return makeResponse({
              ok: true,
              status: 200,
              url,
              text: `)]}'\n\n[["er",null,null,null,null,401,"UNAUTHENTICATED"]]\n`
            });
          }
          throw new Error(`Unexpected URL: ${url}`);
        }
      });

      const cached = await api.getTokens(0);
      await assert.rejects(
        () => api.askNotebook('nb-1', 'Still failing', { tokens: cached })
      );
      assert.equal(askTokensSeen.length, 2, 'askNotebook must retry exactly once on repeated HTTP 200 auth error frames');
    }
  });

  it('R1-5: content/notebooklm.js recovers when Angular replaces entire .panel-container inside <app-root> without clicks or URL change', async () => {
    const h = createRealisticNotebookLmHarness({
      initialPath: '/notebook/11111111-1111-1111-1111-111111111111',
      withPanelsInContainer: true,
      wrapInAppRoot: true
    });
    await h.flushMicrotasks();
    h.advanceTime(1000);

    assert.ok(h.document.getElementById('nlm-chat-toolbar'), 'Chat toolbar must exist after initial setup');
    assert.ok(h.document.getElementById('nlm-sync-drive-btn'), 'Drive sync button must exist after initial setup');
    assert.equal(
      Array.from(h.activeObservers).some(o => o.target === h.body),
      false,
      'Zero persistent observers on document.body'
    );

    // Streaming 10 chunks inside .chat-panel must not wake app-root, panel-container, source-panel, or body observers
    h.resetMetrics();
    const msg = h.createElement('div');
    msg.className = 'to-user-container';
    h.chatContent.appendChild(msg);
    for (let i = 0; i < 10; i++) {
      const chunk = h.createElement('span');
      chunk.textContent = `chunk-${i}`;
      msg.appendChild(chunk);
    }
    h.advanceTime(300);

    assert.equal(h.metrics.appRootObserverCallbacks, 0, 'app-root observer must not fire during chat streaming');
    assert.equal(h.metrics.containerObserverCallbacks, 0, 'panel-container observer must not fire during chat streaming');
    assert.equal(h.metrics.sourceObserverCallbacks, 0, 'source-panel observer must not fire during chat streaming');
    assert.equal(h.metrics.bodyObserverCallbacks, 0, 'body observer must not fire during chat streaming');

    const oldSourceObserver = Array.from(h.activeObservers).find(o => o.target === h.sourcePanel);
    const oldChatObserver = Array.from(h.activeObservers).find(o => o.target === h.chatPanel);
    const oldContainerObserver = Array.from(h.activeObservers).find(o => o.target === h.panelContainer);
    assert.ok(oldSourceObserver, 'Expected source observer before container replacement');
    assert.ok(oldChatObserver, 'Expected chat observer before container replacement');
    assert.ok(oldContainerObserver, 'Expected container observer before container replacement');

    // Replace the entire .panel-container inside <app-root> with NO URL change and NO clicks
    h.panelContainer.remove();
    const newPanelContainer = h.createElement('div');
    newPanelContainer.className = 'panel-container';
    const newSourcePanel = h.buildSourcePanel();
    const { cp: newChatPanel } = h.buildChatPanel();
    newPanelContainer.appendChild(newSourcePanel);
    newPanelContainer.appendChild(newChatPanel);
    h.appRoot.appendChild(newPanelContainer);
    h.advanceTime(600);

    assert.equal(oldSourceObserver.connected, false, 'Old source observer must be disconnected after panel-container replacement');
    assert.equal(oldChatObserver.connected, false, 'Old chat observer must be disconnected after panel-container replacement');
    assert.equal(oldContainerObserver.connected, false, 'Old container observer must be disconnected after panel-container replacement');
    assert.equal(
      Array.from(h.activeObservers).some(o => o.target === newSourcePanel),
      true,
      'New scoped observer must attach to replaced .source-panel'
    );
    assert.equal(
      Array.from(h.activeObservers).some(o => o.target === newChatPanel),
      true,
      'New scoped observer must attach to replaced .chat-panel'
    );
    assert.ok(newChatPanel.querySelector('#nlm-chat-toolbar'), '#nlm-chat-toolbar must be re-injected in replaced .chat-panel');
    assert.ok(newSourcePanel.querySelector('#nlm-sync-drive-btn'), '#nlm-sync-drive-btn must be re-injected in replaced .source-panel');
    assert.equal(
      Array.from(h.activeObservers).some(o => o.target === h.body),
      false,
      'Zero persistent observers on document.body after recovery'
    );
  });

  it('R2-1: concurrent 401 RPCs share a single forceRefresh fetch instead of invalidating each other\'s in-flight refresh', async () => {
    let homepageFetches = 0;
    let initialRpcCount = 0;
    const bothInitialRpcsSent = createDeferred();
    const rpcA401 = createDeferred();
    const rpcB401 = createDeferred();
    const refreshStarted = createDeferred();
    const refreshDeferred1 = createDeferred();

    const { api } = loadBackgroundR1Harness({
      fetchImpl: async (url, options = {}) => {
        if (url === 'https://notebook.google.com') {
          homepageFetches += 1;
          if (homepageFetches === 1) {
            return makeResponse({ text: makeHomepageHtml('bl-v1', 'at-v1') });
          }
          if (homepageFetches === 2) {
            refreshStarted.resolve();
            return refreshDeferred1.promise;
          }
          return makeResponse({
            text: makeHomepageHtml(`bl-v${homepageFetches}`, `at-v${homepageFetches}`)
          });
        }

        const at = new URLSearchParams(options.body).get('at');
        if (at === 'at-v1') {
          initialRpcCount += 1;
          const slot = initialRpcCount;
          if (initialRpcCount === 2) {
            bothInitialRpcsSent.resolve();
          }
          return slot === 1 ? rpcA401.promise : rpcB401.promise;
        }
        return makeResponse({ url, text: makeRpcResponse('wXbhsf', [['ok', at]]) });
      }
    });

    const stale = await api.getTokens(0);
    assert.equal(stale.at, 'at-v1');
    assert.equal(homepageFetches, 1);

    const rpcA = api.rpc('wXbhsf', [null, 1, null, [2]], '/', stale);
    const rpcB = api.rpc('wXbhsf', [null, 1, null, [2]], '/', stale);
    await bothInitialRpcsSent.promise;

    // Resolve rpcA's 401 first so it enters forceRefresh and holds refreshDeferred1 pending
    rpcA401.resolve(makeResponse({ ok: false, status: 401, url: 'https://notebook.google.com/_/LabsTailwindUi/data/batchexecute', text: 'Unauthorized' }));
    await refreshStarted.promise;
    assert.equal(homepageFetches, 2);

    // While refreshDeferred1 is still pending, rpcB also gets 401 and a 3rd caller calls getTokens(0)
    const pJoin = api.getTokens(0);
    rpcB401.resolve(makeResponse({ ok: false, status: 401, url: 'https://notebook.google.com/_/LabsTailwindUi/data/batchexecute', text: 'Unauthorized' }));
    await new Promise(r => setTimeout(r, 0));

    refreshDeferred1.resolve(makeResponse({ text: makeHomepageHtml('bl-v2', 'at-v2') }));
    const [resA, resB, joined] = await Promise.all([rpcA, rpcB, pJoin]);

    assert.equal(homepageFetches, 2, 'Concurrent 401 RPCs must share 1 forceRefresh fetch instead of triggering a 3rd fetch');
    assert.equal(resA, makeRpcResponse('wXbhsf', [['ok', 'at-v2']]));
    assert.equal(resB, makeRpcResponse('wXbhsf', [['ok', 'at-v2']]));
    assert.equal(joined.at, 'at-v2');
  });

  it('R2-2: stale getTokens() result completing after forceRefresh or invalidateTokens() still works when passed to rpc()', async () => {
    // Sub-case A: stale getTokens(0) finishes AFTER forceRefresh
    {
      const deferredOld = createDeferred();
      const deferredFresh = createDeferred();
      let homepageFetches = 0;
      const rpcTokensSeen = [];

      const { api } = loadBackgroundR1Harness({
        fetchImpl: async (url, options = {}) => {
          if (url === 'https://notebook.google.com') {
            homepageFetches += 1;
            if (homepageFetches === 1) return deferredOld.promise;
            if (homepageFetches === 2) return deferredFresh.promise;
            return makeResponse({
              text: makeHomepageHtml(`bl-extra-${homepageFetches}`, `at-extra-${homepageFetches}`)
            });
          }

          const at = new URLSearchParams(options.body).get('at');
          rpcTokensSeen.push(at);
          if (at === 'at-old') {
            return makeResponse({ ok: false, status: 401, url, text: 'Unauthorized' });
          }
          if (at === 'at-fresh') {
            return makeResponse({ url, text: makeRpcResponse('wXbhsf', [['ok']]) });
          }
          return makeResponse({ ok: false, status: 500, url, text: `Unexpected token ${at}` });
        }
      });

      const pOld = api.getTokens(0);
      const pFresh = api.getTokens(0, { forceRefresh: true });
      assert.equal(homepageFetches, 2);

      deferredFresh.resolve(makeResponse({ text: makeHomepageHtml('bl-fresh', 'at-fresh') }));
      const fresh = await pFresh;
      assert.equal(fresh.at, 'at-fresh');

      deferredOld.resolve(makeResponse({ text: makeHomepageHtml('bl-old', 'at-old') }));
      const oldResult = await pOld;

      const rpcRes = await api.rpc('wXbhsf', [null, 1, null, [2]], '/', oldResult);
      assert.equal(rpcRes, makeRpcResponse('wXbhsf', [['ok']]));
      assert.deepEqual(rpcTokensSeen, ['at-fresh']);
      assert.equal(homepageFetches, 2, 'Should reuse cached at-fresh without another homepage fetch');
    }

    // Sub-case B: stale getTokens(0) finishes AFTER invalidateTokens(0) with no newer cached token yet
    {
      const deferredStale = createDeferred();
      let homepageFetches = 0;
      const rpcTokensSeen = [];

      const { api } = loadBackgroundR1Harness({
        fetchImpl: async (url, options = {}) => {
          if (url === 'https://notebook.google.com') {
            homepageFetches += 1;
            if (homepageFetches === 1) return deferredStale.promise;
            return makeResponse({ text: makeHomepageHtml('bl-recovered', 'at-recovered') });
          }

          const at = new URLSearchParams(options.body).get('at');
          rpcTokensSeen.push(at);
          if (at === 'at-stale') {
            return makeResponse({ ok: false, status: 401, url, text: 'Unauthorized' });
          }
          if (at === 'at-recovered') {
            return makeResponse({ url, text: makeRpcResponse('wXbhsf', [['recovered']]) });
          }
          return makeResponse({ ok: false, status: 500, url, text: `Unexpected token ${at}` });
        }
      });

      const pStale = api.getTokens(0);
      api.invalidateTokens(0);

      deferredStale.resolve(makeResponse({ text: makeHomepageHtml('bl-stale', 'at-stale') }));
      const staleResult = await pStale;

      const rpcRes = await api.rpc('wXbhsf', [null, 1, null, [2]], '/', staleResult);
      assert.equal(rpcRes, makeRpcResponse('wXbhsf', [['recovered']]));
      assert.ok(rpcTokensSeen.includes('at-recovered'), 'rpc() must recover using at-recovered');
      assert.equal(homepageFetches, 2, 'Should perform exactly 1 recovery homepage fetch');
    }
  });
});
