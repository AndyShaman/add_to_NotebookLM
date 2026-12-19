const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');

function readText(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

/**
 * Lightweight instrumented DOM + MutationObserver + fake-timer harness
 * for running content/notebooklm.js deterministically in Node's vm.
 */
function createNotebookLmHarness({
  initialPath = '/notebook/11111111-1111-1111-1111-111111111111',
  withSourcePanel = true,
  withChatPanel = true,
  sourceIds = [
    'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
  ],
  checkedSourceIds = [],
  sourceScript = null
} = {}) {
  const checkedSet = new Set(checkedSourceIds);
  const metrics = {
    documentQuerySelectorAllCalls: [],
    panelQuerySelectorAllCalls: [],
    observerInstances: [],
    observerCallbacks: 0,
    sourceObserverCallbacks: 0,
    chatObserverCallbacks: 0,
    bodyObserverCallbacks: 0,
    textContentWrites: [],
    displayWrites: []
  };

  // Fake timers
  let now = 0;
  let nextTimerId = 1;
  const timers = new Map();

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

  // MutationObserver registry
  const activeObservers = new Set();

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

      metrics.observerCallbacks += 1;
      obs.callbackCount += 1;
      if (obs.target === doc.body) {
        metrics.bodyObserverCallbacks += 1;
      } else if (obs.target.classList && obs.target.classList.contains('source-panel')) {
        metrics.sourceObserverCallbacks += 1;
      } else if (
        (obs.target.classList && obs.target.classList.contains('chat-panel')) ||
        obs.target.tagName === 'CHAT-PANEL'
      ) {
        metrics.chatObserverCallbacks += 1;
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
      this.callbackCount = 0;
      metrics.observerInstances.push(this);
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

  function isAncestor(ancestor, node) {
    let cur = node;
    while (cur) {
      if (cur === ancestor) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  // Minimal CSS selector matcher supporting the selectors used by content/notebooklm.js
  function matchesSimpleSelector(el, sel) {
    const s = sel.trim();
    if (!s) return false;

    // Handle descendant combinator (space)
    if (s.includes(' ')) {
      const parts = s.split(/\s+/).filter(Boolean);
      const last = parts[parts.length - 1];
      if (!matchesCompoundSelector(el, last)) return false;
      let cur = el.parentElement;
      let idx = parts.length - 2;
      while (cur && idx >= 0) {
        if (matchesCompoundSelector(cur, parts[idx])) {
          idx -= 1;
        }
        cur = cur.parentElement;
      }
      return idx < 0;
    }

    return matchesCompoundSelector(el, s);
  }

  function matchesCompoundSelector(el, compound) {
    if (!el || el.nodeType !== 1) return false;
    let rest = compound;

    // Pseudo-class :checked
    if (rest.includes(':checked')) {
      if (!el.checked) return false;
      rest = rest.replace(':checked', '');
    }

    // Attribute selectors: [attr], [attr="val"], [attr^="val"], [attr*="val"]
    const attrRe = /\[([^\]=^$*]+)(?:([*^$]?=)"([^"]*)")?\]/g;
    let m;
    while ((m = attrRe.exec(rest)) !== null) {
      const [, attrName, op, val] = m;
      const actual = el.getAttribute(attrName);
      if (!op) {
        if (actual === null) return false;
      } else if (op === '=') {
        if (actual !== val) return false;
      } else if (op === '^=') {
        if (actual === null || !actual.startsWith(val)) return false;
      } else if (op === '*=') {
        if (actual === null || !actual.includes(val)) return false;
      }
    }
    rest = rest.replace(attrRe, '');

    // Extract classes and id and tag
    const tokens = rest.match(/([#.][^#.]+|[^#.]+)/g) || [];
    for (const tok of tokens) {
      if (tok.startsWith('#')) {
        if (el.id !== tok.slice(1)) return false;
      } else if (tok.startsWith('.')) {
        if (!el.classList.contains(tok.slice(1))) return false;
      } else {
        if (el.tagName !== tok.toUpperCase()) return false;
      }
    }
    return true;
  }

  function matchesSelector(el, selector) {
    return selector.split(',').some(part => matchesSimpleSelector(el, part));
  }

  function collectAllDescendants(root, out = []) {
    for (const child of root.children) {
      out.push(child);
      collectAllDescendants(child, out);
    }
    return out;
  }

  function createElement(tag) {
    const attrs = new Map();
    const listeners = new Map();
    const styleStore = {};
    let textVal = '';
    let innerHtmlVal = '';

    const el = {
      nodeType: 1,
      tagName: String(tag).toUpperCase(),
      children: [],
      parentElement: null,
      disabled: false,
      checked: false,
      title: '',
      type: '',
      dataset: {},
      get isConnected() {
        return isAncestor(doc.documentElement, el);
      },
      get id() {
        return attrs.get('id') || '';
      },
      set id(v) {
        attrs.set('id', String(v));
      },
      get className() {
        return attrs.get('class') || '';
      },
      set className(v) {
        attrs.set('class', String(v));
        notifyObservers(el, 'attributes', 'class');
      },
      classList: {
        contains(cls) {
          return (attrs.get('class') || '').split(/\s+/).filter(Boolean).includes(cls);
        },
        add(...classes) {
          const set = new Set((attrs.get('class') || '').split(/\s+/).filter(Boolean));
          classes.forEach(c => set.add(c));
          attrs.set('class', Array.from(set).join(' '));
          notifyObservers(el, 'attributes', 'class');
        },
        remove(...classes) {
          const set = new Set((attrs.get('class') || '').split(/\s+/).filter(Boolean));
          classes.forEach(c => set.delete(c));
          attrs.set('class', Array.from(set).join(' '));
          notifyObservers(el, 'attributes', 'class');
        }
      },
      style: new Proxy(styleStore, {
        set(target, prop, value) {
          if (prop === 'display') {
            metrics.displayWrites.push({
              id: el.id || el.className || el.tagName,
              prev: target.display,
              next: value
            });
          }
          target[prop] = value;
          notifyObservers(el, 'attributes', 'style');
          return true;
        },
        get(target, prop) {
          return target[prop] ?? '';
        }
      }),
      get textContent() {
        if (el.children.length === 0) return textVal;
        return textVal + el.children.map(c => c.textContent).join('');
      },
      set textContent(v) {
        const next = String(v);
        metrics.textContentWrites.push({
          id: el.id || el.className || el.tagName,
          prev: textVal,
          next
        });
        textVal = next;
        el.children.forEach(c => { c.parentElement = null; });
        el.children.length = 0;
        notifyObservers(el, 'childList');
      },
      get innerHTML() {
        return innerHtmlVal;
      },
      set innerHTML(v) {
        innerHtmlVal = String(v);
        notifyObservers(el, 'childList');
      },
      get firstChild() {
        return el.children[0] || null;
      },
      get lastElementChild() {
        return el.children[el.children.length - 1] || null;
      },
      get nextSibling() {
        if (!el.parentElement) return null;
        const idx = el.parentElement.children.indexOf(el);
        return idx >= 0 ? el.parentElement.children[idx + 1] || null : null;
      },
      getAttribute(name) {
        if (name === 'type' && el.type) return el.type;
        return attrs.has(name) ? attrs.get(name) : null;
      },
      setAttribute(name, value) {
        attrs.set(name, String(value));
        if (name === 'type') el.type = String(value);
        notifyObservers(el, 'attributes', name);
      },
      hasAttribute(name) {
        return attrs.has(name) || (name === 'type' && Boolean(el.type));
      },
      appendChild(child) {
        if (child.parentElement) {
          child.remove();
        }
        child.parentElement = el;
        el.children.push(child);
        notifyObservers(el, 'childList');
        return child;
      },
      insertBefore(newNode, refNode) {
        if (newNode.parentElement) {
          newNode.remove();
        }
        newNode.parentElement = el;
        const idx = refNode ? el.children.indexOf(refNode) : -1;
        if (idx === -1) {
          el.children.push(newNode);
        } else {
          el.children.splice(idx, 0, newNode);
        }
        notifyObservers(el, 'childList');
        return newNode;
      },
      insertAdjacentElement(pos, newNode) {
        if (pos === 'afterend' && el.parentElement) {
          el.parentElement.insertBefore(newNode, el.nextSibling);
        }
        return newNode;
      },
      remove() {
        if (!el.parentElement) return;
        const parent = el.parentElement;
        const idx = parent.children.indexOf(el);
        if (idx !== -1) parent.children.splice(idx, 1);
        el.parentElement = null;
        notifyObservers(parent, 'childList');
      },
      contains(node) {
        return isAncestor(el, node);
      },
      matches(selector) {
        return matchesSelector(el, selector);
      },
      closest(selector) {
        let cur = el;
        while (cur) {
          if (matchesSelector(cur, selector)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      querySelector(selector) {
        const all = collectAllDescendants(el);
        return all.find(node => matchesSelector(node, selector)) || null;
      },
      querySelectorAll(selector) {
        metrics.panelQuerySelectorAllCalls.push({
          root: el.className || el.tagName,
          selector
        });
        const all = collectAllDescendants(el);
        return all.filter(node => matchesSelector(node, selector));
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatchEvent(event) {
        const ev = { target: el, stopPropagation() {}, preventDefault() {}, ...event };
        let cur = el;
        while (cur) {
          const fns = cur._listeners?.get(ev.type) || [];
          fns.forEach(fn => fn(ev));
          cur = cur.parentElement;
        }
        const docFns = docListeners.get(ev.type) || [];
        docFns.forEach(fn => fn(ev));
      },
      _listeners: listeners
    };

    return el;
  }

  const docListeners = new Map();
  const winListeners = new Map();

  const documentElement = createElement('html');
  const head = createElement('head');
  const body = createElement('body');
  documentElement.appendChild(head);
  documentElement.appendChild(body);

  const doc = {
    readyState: 'complete',
    documentElement,
    head,
    body,
    createElement,
    getElementById(id) {
      return collectAllDescendants(documentElement).find(n => n.id === id) || null;
    },
    querySelector(selector) {
      return collectAllDescendants(documentElement).find(n => matchesSelector(n, selector)) || null;
    },
    querySelectorAll(selector) {
      metrics.documentQuerySelectorAllCalls.push(selector);
      return collectAllDescendants(documentElement).filter(n => matchesSelector(n, selector));
    },
    contains(node) {
      return isAncestor(documentElement, node);
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    dispatchClick(target) {
      const ev = { type: 'click', target, stopPropagation() {}, preventDefault() {} };
      const fns = docListeners.get('click') || [];
      fns.forEach(fn => fn(ev));
    }
  };

  // Build NotebookLM-like DOM structure
  const header = createElement('div');
  header.className = 'notebook-header';
  header.style.display = 'flex';
  const h1 = createElement('h1');
  h1.textContent = 'Test Notebook';
  header.appendChild(h1);
  body.appendChild(header);

  function buildSourceItem(id, checked) {
    const container = createElement('div');
    container.className = 'single-source-container';
    const cb = createElement('mat-checkbox');
    if (checked) cb.classList.add('mat-mdc-checkbox-checked');
    const input = createElement('input');
    input.setAttribute('type', 'checkbox');
    input.checked = Boolean(checked);
    cb.appendChild(input);
    const menuBtn = createElement('button');
    menuBtn.id = `source-item-more-button-${id}`;
    container.appendChild(cb);
    container.appendChild(menuBtn);
    return { container, cb, input };
  }

  let sourcePanel = null;
  const sourceItems = [];
  if (withSourcePanel) {
    sourcePanel = createElement('div');
    sourcePanel.className = 'source-panel';
    const headingRow = createElement('div');
    headingRow.style.display = 'flex';
    const h2 = createElement('h2');
    h2.textContent = 'Sources';
    const collapseBtn = createElement('button');
    headingRow.appendChild(h2);
    headingRow.appendChild(collapseBtn);
    sourcePanel.appendChild(headingRow);
    for (const sid of sourceIds) {
      const item = buildSourceItem(sid, checkedSet.has(sid));
      sourceItems.push(item);
      sourcePanel.appendChild(item.container);
    }
    body.appendChild(sourcePanel);
  } else {
    for (const sid of sourceIds) {
      const item = buildSourceItem(sid, checkedSet.has(sid));
      sourceItems.push(item);
      body.appendChild(item.container);
    }
  }

  let chatPanel = null;
  let chatContent = null;
  if (withChatPanel) {
    chatPanel = createElement('div');
    chatPanel.className = 'chat-panel';
    const chatHeader = createElement('div');
    chatHeader.className = 'chat-panel-header';
    chatContent = createElement('div');
    chatContent.className = 'chat-panel-content';
    chatPanel.appendChild(chatHeader);
    chatPanel.appendChild(chatContent);
    body.appendChild(chatPanel);
  }

  const locationObj = {
    origin: 'https://notebooklm.google.com',
    pathname: initialPath,
    get href() {
      return `${this.origin}${this.pathname}`;
    }
  };

  const historyObj = {
    pushState(_state, _title, url) {
      if (typeof url === 'string') {
        locationObj.pathname = url.startsWith('http') ? new URL(url).pathname : url;
      }
    },
    replaceState(_state, _title, url) {
      if (typeof url === 'string') {
        locationObj.pathname = url.startsWith('http') ? new URL(url).pathname : url;
      }
    }
  };

  const windowObj = {
    location: locationObj,
    history: historyObj,
    navigator: { language: 'en-US' },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    dispatchEvent(event) {
      const fns = winListeners.get(event.type) || [];
      fns.forEach(fn => fn(event));
    }
  };

  const chromeObj = {
    storage: {
      sync: {
        async get() {
          return { enableBulkDelete: true, enableSyncDrive: true, language: 'en' };
        }
      },
      onChanged: {
        addListener() {}
      }
    },
    runtime: {
      sendMessage(_msg, cb) {
        if (cb) cb({});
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
    getComputedStyle(el) {
      return { display: el?.style?.display || 'block' };
    },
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

  const code = sourceScript ?? readText('content/notebooklm.js');
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'content/notebooklm.js' });

  return {
    sandbox,
    document: doc,
    window: windowObj,
    location: locationObj,
    history: historyObj,
    body,
    header,
    get sourcePanel() { return sourcePanel; },
    set sourcePanel(v) { sourcePanel = v; },
    get chatPanel() { return chatPanel; },
    set chatPanel(v) { chatPanel = v; },
    get chatContent() { return chatContent; },
    set chatContent(v) { chatContent = v; },
    sourceItems,
    createElement,
    activeObservers,
    metrics,
    advanceTime,
    resetMetrics() {
      metrics.documentQuerySelectorAllCalls.length = 0;
      metrics.panelQuerySelectorAllCalls.length = 0;
      metrics.observerCallbacks = 0;
      metrics.sourceObserverCallbacks = 0;
      metrics.chatObserverCallbacks = 0;
      metrics.bodyObserverCallbacks = 0;
      metrics.textContentWrites.length = 0;
      metrics.displayWrites.length = 0;
    },
    async flushMicrotasks() {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    }
  };
}

describe('content/notebooklm.js — scoped panel observers and idempotent DOM updates', () => {
  it('attaches scoped observers to .source-panel and .chat-panel and leaves zero persistent MutationObserver on document.body', async () => {
    const h = createNotebookLmHarness({ withSourcePanel: false, withChatPanel: false });
    await h.flushMicrotasks();
    h.advanceTime(1000);

    // While panels are missing, only the short-lived bootstrapObserver watches document.body
    const bodyObserversBefore = Array.from(h.activeObservers).filter(o => o.target === h.body);
    assert.equal(bodyObserversBefore.length, 1, 'Expected 1 short-lived bootstrapObserver on document.body while waiting for panels');

    // Mount .source-panel first
    const sourcePanel = h.createElement('div');
    sourcePanel.className = 'source-panel';
    const headingRow = h.createElement('div');
    headingRow.style.display = 'flex';
    const h2 = h.createElement('h2');
    h2.textContent = 'Sources';
    headingRow.appendChild(h2);
    sourcePanel.appendChild(headingRow);
    h.body.appendChild(sourcePanel);
    h.advanceTime(200);

    // Source observer attached, bootstrapObserver still waiting for chat panel
    assert.equal(
      Array.from(h.activeObservers).some(o => o.target === sourcePanel),
      true,
      'Source panel observer must attach once .source-panel mounts'
    );

    // Mount .chat-panel next
    const chatPanel = h.createElement('div');
    chatPanel.className = 'chat-panel';
    const chatContent = h.createElement('div');
    chatContent.className = 'chat-panel-content';
    chatPanel.appendChild(chatContent);
    h.body.appendChild(chatPanel);
    h.advanceTime(200);

    const activeTargets = Array.from(h.activeObservers).map(o => o.target);
    assert.equal(activeTargets.includes(sourcePanel), true, 'Scoped observer must be attached to .source-panel');
    assert.equal(activeTargets.includes(chatPanel), true, 'Scoped observer must be attached to .chat-panel');
    assert.equal(activeTargets.includes(h.body), false, 'Zero persistent MutationObserver instances may remain on document.body');
    assert.equal(h.activeObservers.size, 2, 'Exactly two scoped panel observers should remain active');
  });

  it('disconnects all observers and hides injected controls when navigating from a notebook to the home view', async () => {
    const h = createNotebookLmHarness({
      checkedSourceIds: ['aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa']
    });
    await h.flushMicrotasks();
    h.advanceTime(1000);

    assert.equal(h.activeObservers.size, 2);
    assert.ok(h.document.getElementById('nlm-chat-toolbar'), 'Chat toolbar should be injected on notebook route');
    assert.equal(h.document.getElementById('nlm-action-cluster').style.display, 'flex');

    // Navigate back to NotebookLM home via history.pushState
    h.history.pushState({}, '', '/');
    h.advanceTime(600);

    assert.equal(h.activeObservers.size, 0, 'All observers must disconnect when leaving a notebook');
    assert.equal(h.document.getElementById('nlm-action-cluster').style.display, 'none', 'Action cluster must hide on home view');
    assert.equal(h.document.getElementById('nlm-sync-drive-btn').style.display, 'none', 'Sync button must hide on home view');
    assert.equal(h.document.getElementById('nlm-chat-toolbar'), null, 'Chat toolbar must be removed on home view');

    // Navigate into another notebook via popstate
    h.location.pathname = '/notebook/22222222-2222-2222-2222-222222222222';
    h.window.dispatchEvent({ type: 'popstate' });
    h.advanceTime(1000);
    assert.equal(h.activeObservers.size, 2, 'Scoped observers should re-attach when returning to a notebook route');
  });

  it('does not trigger repeated updateButtonVisibility() calls or redundant textContent mutations when .source-panel is absent', async () => {
    const h = createNotebookLmHarness({
      withSourcePanel: false,
      withChatPanel: true,
      checkedSourceIds: ['aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa']
    });
    await h.flushMicrotasks();
    h.advanceTime(1000);

    const deleteBtn = h.document.getElementById('nlm-bulk-delete-btn');
    const copyBtn = h.document.getElementById('nlm-bulk-copy-btn');
    assert.equal(deleteBtn.textContent, '🗑️ Delete (1)');
    assert.equal(copyBtn.textContent, '📋 Copy (1)');

    // Reset metrics and simulate idle time (3 seconds = 20x 150ms ticks)
    h.resetMetrics();
    h.advanceTime(3000);

    assert.equal(h.metrics.textContentWrites.length, 0, 'Idle state with selected source must cause zero textContent writes');
    assert.equal(h.metrics.displayWrites.length, 0, 'Idle state with selected source must cause zero style.display writes');
    assert.equal(h.metrics.documentQuerySelectorAllCalls.length, 0, 'Idle state must not repeatedly scan the document');

    // Clicking the checked source again without changing selection must also not overwrite identical textContent/display
    h.document.dispatchClick(h.sourceItems[0].cb);
    h.advanceTime(500);
    assert.equal(
      h.metrics.textContentWrites.filter(w => w.id === 'nlm-bulk-delete-btn' || w.id === 'nlm-bulk-copy-btn').length,
      0,
      'updateButtonVisibility() must not overwrite identical textContent values'
    );
    assert.equal(
      h.metrics.displayWrites.filter(w => w.id === 'nlm-action-cluster' || w.id === 'nlm-bulk-delete-btn' || w.id === 'nlm-bulk-copy-btn').length,
      0,
      'updateButtonVisibility() must not overwrite identical style.display values'
    );
  });

  it('ignores clicks outside .source-panel and debounces rapid clicks inside .source-panel', async () => {
    const h = createNotebookLmHarness();
    await h.flushMicrotasks();
    h.advanceTime(1000);
    h.resetMetrics();

    // Click outside .source-panel (on chat panel, header, and body)
    h.document.dispatchClick(h.chatContent);
    h.document.dispatchClick(h.header);
    h.document.dispatchClick(h.body);
    h.advanceTime(500);

    const sourceScansAfterOutsideClicks = [
      ...h.metrics.documentQuerySelectorAllCalls,
      ...h.metrics.panelQuerySelectorAllCalls.map(c => c.selector)
    ].filter(s => s.includes('.single-source-container'));
    assert.equal(sourceScansAfterOutsideClicks.length, 0, 'Clicking outside .source-panel must not invoke getSelectedSources()');

    // Rapid clicks inside .source-panel should debounce to a single getSelectedSources() scan
    for (let i = 0; i < 5; i++) {
      h.document.dispatchClick(h.sourceItems[0].cb);
      h.advanceTime(20);
    }
    h.advanceTime(200);

    const sourceScansAfterRapidClicks = h.metrics.panelQuerySelectorAllCalls
      .filter(c => c.selector === '.single-source-container');
    assert.equal(sourceScansAfterRapidClicks.length, 1, 'Rapid clicks inside .source-panel should debounce to 1 scan');
    assert.equal(
      h.metrics.documentQuerySelectorAllCalls.filter(s => s === '.single-source-container').length,
      0,
      'getSelectedSources() must query within .source-panel instead of document'
    );
  });

  it('does not wake source-panel observer or invoke getSelectedSources() during AI streaming inside .chat-panel', async () => {
    const h = createNotebookLmHarness();
    await h.flushMicrotasks();
    h.advanceTime(1000);
    h.resetMetrics();

    // Simulate streaming 20 chunks into .chat-panel, followed by an assistant <chat-actions> bar
    const msg = h.createElement('div');
    msg.className = 'to-user-container';
    h.chatContent.appendChild(msg);
    for (let i = 0; i < 20; i++) {
      const chunk = h.createElement('span');
      chunk.textContent = `token-${i} `;
      msg.appendChild(chunk);
      h.advanceTime(30);
    }
    const actionBar = h.createElement('div');
    actionBar.className = 'actions-container';
    msg.appendChild(actionBar);
    h.advanceTime(400);

    assert.equal(h.metrics.sourceObserverCallbacks, 0, 'Chat streaming must not wake the source-panel observer');
    assert.equal(h.metrics.bodyObserverCallbacks, 0, 'Chat streaming must not wake any document.body observer');
    assert.equal(
      h.metrics.panelQuerySelectorAllCalls.filter(c => c.selector === '.single-source-container').length,
      0,
      'Chat streaming must not invoke getSelectedSources()'
    );
    assert.equal(
      h.metrics.documentQuerySelectorAllCalls.length,
      0,
      'Chat streaming must not run document-wide querySelectorAll scans'
    );
    assert.ok(
      actionBar.querySelector('.nlm-save-answer-action'),
      'Save to Source button must still be injected on completed assistant messages'
    );
  });

  it('re-attaches scoped observer cleanly when Angular replaces a panel container without leaking prior observers', async () => {
    const h = createNotebookLmHarness();
    await h.flushMicrotasks();
    h.advanceTime(1000);

    const oldSourcePanel = h.sourcePanel;
    const oldObserver = Array.from(h.activeObservers).find(o => o.target === oldSourcePanel);
    assert.ok(oldObserver);

    // Simulate Angular replacing .source-panel with a fresh DOM node
    oldSourcePanel.remove();
    const newSourcePanel = h.createElement('div');
    newSourcePanel.className = 'source-panel';
    const newItem = h.createElement('div');
    newItem.className = 'single-source-container';
    const newCb = h.createElement('mat-checkbox');
    newCb.classList.add('mat-mdc-checkbox-checked');
    const newBtn = h.createElement('button');
    newBtn.id = 'source-item-more-button-cccccccc-cccc-cccc-cccc-cccccccccccc';
    newItem.appendChild(newCb);
    newItem.appendChild(newBtn);
    newSourcePanel.appendChild(newItem);
    h.body.appendChild(newSourcePanel);

    // Trigger click inside the replaced panel
    h.document.dispatchClick(newCb);
    h.advanceTime(250);

    assert.equal(oldObserver.connected, false, 'Old source-panel observer must be disconnected');
    assert.equal(
      Array.from(h.activeObservers).some(o => o.target === newSourcePanel),
      true,
      'New source-panel observer must attach to the replacement panel'
    );
    assert.equal(h.activeObservers.size, 2, 'No leaked observers should remain after panel replacement');
    assert.equal(h.document.getElementById('nlm-bulk-delete-btn').textContent, '🗑️ Delete (1)');
  });

  it('benchmark: sharply reduces observer callbacks and document querySelectorAll scans during simulated streaming and clicks', async () => {
    // Baseline legacy simulation matching pre-fix document.body observers + un-debounced click listener
    const legacySource = `
      (function() {
        let observer = null;
        let chatObserver = null;
        let lastUrl = location.href;
        function scanSources() {
          document.querySelectorAll('.single-source-container');
          document.querySelectorAll('h2, h3, [class*="heading"], [class*="title"]');
        }
        function scanChat() {
          document.querySelectorAll('chat-actions.actions-container, chat-actions .actions-container, .to-user-container .actions-container');
          document.querySelectorAll('h2, h3, [class*="heading"], [class*="title"]');
        }
        observer = new MutationObserver(() => {
          clearTimeout(observer._timeout);
          observer._timeout = setTimeout(scanSources, 150);
        });
        observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'aria-checked'] });
        chatObserver = new MutationObserver(() => {
          clearTimeout(chatObserver._timeout);
          chatObserver._timeout = setTimeout(scanChat, 250);
        });
        chatObserver.observe(document.body, { childList: true, subtree: true });
        const urlObserver = new MutationObserver(() => {
          if (location.href !== lastUrl) lastUrl = location.href;
        });
        urlObserver.observe(document.body, { childList: true, subtree: true });
        document.addEventListener('click', () => {
          setTimeout(scanSources, 100);
        });
      })();
    `;

    async function runWorkload(harness) {
      await harness.flushMicrotasks();
      harness.advanceTime(1000);
      harness.resetMetrics();

      // 30 streaming chunks inside .chat-panel + 10 unrelated clicks outside .source-panel
      const msg = harness.createElement('div');
      msg.className = 'to-user-container';
      harness.chatContent.appendChild(msg);
      for (let i = 0; i < 30; i++) {
        const span = harness.createElement('span');
        span.textContent = `chunk-${i}`;
        msg.appendChild(span);
        harness.advanceTime(25);
      }
      for (let i = 0; i < 10; i++) {
        harness.document.dispatchClick(harness.header);
        harness.advanceTime(30);
      }
      harness.advanceTime(400);

      return {
        observerCallbacks: harness.metrics.observerCallbacks,
        documentQuerySelectorAll: harness.metrics.documentQuerySelectorAllCalls.length,
        bodyObservers: Array.from(harness.activeObservers).filter(o => o.target === harness.body).length
      };
    }

    const before = await runWorkload(createNotebookLmHarness({ sourceScript: legacySource }));
    const after = await runWorkload(createNotebookLmHarness());

    assert.equal(before.bodyObservers, 3);
    assert.equal(after.bodyObservers, 0);
    assert.ok(
      after.observerCallbacks < before.observerCallbacks * 0.5,
      `Expected >50% drop in observer callbacks (before=${before.observerCallbacks}, after=${after.observerCallbacks})`
    );
    assert.ok(
      before.documentQuerySelectorAll >= 20 && after.documentQuerySelectorAll === 0,
      `Expected document.querySelectorAll scans to drop to 0 (before=${before.documentQuerySelectorAll}, after=${after.documentQuerySelectorAll})`
    );
  });

  it('regression: content/notebooklm.js has no urlObserver on document.body and guards textContent writes in updateButtonVisibility()', () => {
    const contentJs = readText('content/notebooklm.js');
    assert.equal(
      /\burlObserver\b/.test(contentJs),
      false,
      'urlObserver must not be re-added to content/notebooklm.js'
    );

    const fnStart = contentJs.indexOf('function updateButtonVisibility()');
    const fnEnd = contentJs.indexOf('const SYNC_ICON_SVG', fnStart);
    assert.ok(fnStart !== -1 && fnEnd > fnStart);
    const fnBody = contentJs.slice(fnStart, fnEnd);

    assert.match(
      fnBody,
      /if\s*\(\s*deleteButton\.textContent\s*!==\s*\w+\s*\)\s*\{\s*deleteButton\.textContent\s*=/s,
      'deleteButton.textContent write must be guarded by inequality check'
    );
    assert.match(
      fnBody,
      /if\s*\(\s*copyButton\.textContent\s*!==\s*\w+\s*\)\s*\{\s*copyButton\.textContent\s*=/s,
      'copyButton.textContent write must be guarded by inequality check'
    );
  });
});
