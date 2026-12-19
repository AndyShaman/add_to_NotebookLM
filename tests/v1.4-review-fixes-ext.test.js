const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const NotebookLMRPC = require('../lib/notebooklm-rpc.js');
const NotebookPicker = require('../lib/notebook-picker.js');
const NotebookLMExport = require('../lib/notebooklm-export.js');
const McpProtocol = require('../lib/mcp-protocol.js');

const ROOT = path.resolve(__dirname, '..');

function readText(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

function readJson(relPath) {
  return JSON.parse(readText(relPath));
}

function makeTextNode(text) {
  return { nodeType: 3, textContent: String(text) };
}

function makeDomElement(tag, children = [], attrs = {}) {
  const normalizedChildren = children.map(c => (typeof c === 'string' ? makeTextNode(c) : c));
  const el = {
    nodeType: 1,
    nodeName: tag.toUpperCase(),
    tagName: tag.toUpperCase(),
    className: attrs.className || '',
    childNodes: normalizedChildren,
    children: normalizedChildren.filter(c => c.nodeType === 1),
    get textContent() {
      return this.childNodes.map(c => c.textContent || '').join('');
    },
    set textContent(val) {
      this.childNodes = val ? [makeTextNode(val)] : [];
      this.children = [];
    },
    getAttribute(name) {
      return Object.hasOwn(attrs, name) ? attrs[name] : null;
    },
    appendChild(child) {
      this.childNodes.push(child);
      if (child.nodeType === 1) this.children.push(child);
      return child;
    }
  };
  return el;
}

function createInteractiveDomElement(tag = 'div', id = '') {
  const listeners = new Map();
  const classes = new Set();
  const el = {
    nodeType: 1,
    nodeName: tag.toUpperCase(),
    tagName: tag.toUpperCase(),
    id,
    value: '',
    checked: false,
    disabled: false,
    type: '',
    href: '',
    target: '',
    selectedIndex: 0,
    dataset: {},
    style: {},
    childNodes: [],
    children: [],
    options: [],
    _text: '',
    _innerHtml: '',
    content: { childNodes: [] },
    classList: {
      add: (...names) => names.forEach(n => classes.add(n)),
      remove: (...names) => names.forEach(n => classes.delete(n)),
      toggle: (name, force) => {
        if (force === undefined) {
          if (classes.has(name)) classes.delete(name);
          else classes.add(name);
        } else if (force) {
          classes.add(name);
        } else {
          classes.delete(name);
        }
      },
      contains: name => classes.has(name)
    },
    get className() {
      return Array.from(classes).join(' ');
    },
    set className(val) {
      classes.clear();
      String(val || '')
        .split(/\s+/)
        .filter(Boolean)
        .forEach(c => classes.add(c));
    },
    get textContent() {
      if (this.childNodes.length > 0) {
        return this.childNodes.map(c => c.textContent || '').join('');
      }
      return this._text;
    },
    set textContent(val) {
      this._text = String(val ?? '');
      this.childNodes = [];
      this.children = [];
      this.options = [];
    },
    get innerHTML() {
      return this._innerHtml;
    },
    set innerHTML(val) {
      this._innerHtml = String(val ?? '');
      // Simple anchor parser for template.innerHTML simulation in Node
      const nodes = [];
      const linkRe = /<a\s+[^>]*href=["']([^"']*)["'][^>]*>([^<]*)<\/a>/gi;
      let lastIdx = 0;
      let match;
      while ((match = linkRe.exec(this._innerHtml)) !== null) {
        if (match.index > lastIdx) {
          nodes.push(makeTextNode(this._innerHtml.slice(lastIdx, match.index)));
        }
        const aNode = createInteractiveDomElement('a');
        aNode._attrs = { href: match[1] };
        aNode.textContent = match[2];
        nodes.push(aNode);
        lastIdx = match.index + match[0].length;
      }
      if (lastIdx < this._innerHtml.length) {
        nodes.push(makeTextNode(this._innerHtml.slice(lastIdx)));
      }
      this.content = { childNodes: nodes };
    },
    getAttribute(name) {
      return this._attrs?.[name] ?? null;
    },
    setAttribute() {},
    appendChild(child) {
      this.childNodes.push(child);
      if (child.nodeType === 1) {
        this.children.push(child);
        if (child.tagName === 'OPTION') {
          this.options.push(child);
        }
      }
      return child;
    },
    focus() {},
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    async dispatchEvent(type, event = {}) {
      const fns = listeners.get(type) || [];
      for (const fn of fns) {
        await fn(event);
      }
    }
  };
  return el;
}

function loadBackgroundInVm({ storageSync = {}, rpcImpl } = {}) {
  const code = readText('background.js');
  const messageListeners = [];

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
    setInterval,
    clearInterval,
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
          set: async () => {}
        },
        local: {
          get: async () => ({ mcpEnabled: false, mcpAllowDelete: false }),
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
  if (rpcImpl) {
    sandbox.__testRpc = rpcImpl;
    vm.runInContext('NotebookLMAPI.rpc = __testRpc;', sandbox);
  }
  return { sandbox, messageListeners };
}

async function loadAppInVm({ sendMessageImpl } = {}) {
  const code = readText('app/app.js');
  const elements = new Map();
  const createdTags = [];
  let domLoadedHandler = null;

  const getEl = id => {
    if (!elements.has(id)) {
      elements.set(id, createInteractiveDomElement('div', id));
    }
    return elements.get(id);
  };

  const sandbox = {
    console: { log() {}, error() {}, warn() {} },
    URL,
    Node: { TEXT_NODE: 3, ELEMENT_NODE: 1 },
    McpProtocol,
    I18n: {
      init: async () => {},
      get: key => key,
      getLanguage: () => 'en'
    },
    NotebookPicker,
    navigator: { platform: 'MacIntel', clipboard: { writeText: async () => {} } },
    location: { hash: '#mcp' },
    history: { replaceState() {} },
    setTimeout: (fn, ms, ...args) => {
      const t = setTimeout(fn, ms, ...args);
      if (t && typeof t.unref === 'function') t.unref();
      return t;
    },
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    document: {
      documentElement: { setAttribute() {}, removeAttribute() {} },
      addEventListener(ev, fn) {
        if (ev === 'DOMContentLoaded') domLoadedHandler = fn;
      },
      getElementById: getEl,
      querySelectorAll: () => [],
      createElement: tag => {
        createdTags.push(String(tag).toLowerCase());
        return createInteractiveDomElement(tag);
      },
      createTextNode: text => makeTextNode(text)
    },
    chrome: {
      runtime: {
        id: 'test-ext-id',
        sendMessage: (req, cb) => {
          const impl = sendMessageImpl || (async () => ({ notebooks: [] }));
          const p = Promise.resolve(impl(req));
          if (typeof cb === 'function') {
            p.then(res => cb(res));
            return;
          }
          return p;
        }
      },
      storage: {
        sync: { get: async () => ({ theme: 'light' }), set: async () => {} },
        local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
        onChanged: { addListener() {} }
      },
      tabs: { query: async () => [], create: async () => {} }
    },
    addEventListener() {}
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'app/app.js' });
  await domLoadedHandler();

  return { sandbox, elements, createdTags, getEl };
}

describe('v1.4 Round 1 review regression tests — extension', () => {
  it('F25: detectYouTubePage supports m.youtube.com/shorts and youtube.com/shorts while rejecting youtu.be and evil-youtube.com', () => {
    assert.deepEqual(NotebookLMRPC.detectYouTubePage('https://m.youtube.com/shorts/abc12345678'), {
      type: 'video',
      isShorts: true,
      videoId: 'abc12345678'
    });
    assert.deepEqual(NotebookLMRPC.detectYouTubePage('https://youtube.com/shorts/abc12345678'), {
      type: 'video',
      isShorts: true,
      videoId: 'abc12345678'
    });
    assert.equal(NotebookLMRPC.detectYouTubePage('https://youtu.be/abc12345678'), null);
    assert.equal(NotebookLMRPC.detectYouTubePage('https://evil-youtube.com/shorts/abc12345678'), null);
  });

  it('F26: popup extractVideoIdFromUrl extracts /shorts/<id> before [?&]v= query param', () => {
    const popupCode = readText('popup/popup.js');
    const sandbox = {
      console: { log() {}, error() {} },
      URL,
      NotebookLMRPC,
      document: {
        documentElement: { setAttribute() {} },
        addEventListener() {}
      },
      chrome: {
        storage: {
          sync: { get: async () => ({}) },
          onChanged: { addListener() {} }
        }
      }
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(popupCode, sandbox, { filename: 'popup/popup.js' });

    const id = sandbox.extractVideoIdFromUrl('https://www.youtube.com/shorts/REALID12345?v=WRONGID9999');
    assert.equal(id, 'REALID12345');
  });

  it('F27: NotebookPicker.attachSearchablePicker preserves existing placeholder option when getNotebooks returns []', () => {
    const prevDocument = globalThis.document;
    globalThis.document = {
      createElement: tag => createInteractiveDomElement(tag)
    };

    try {
      const searchInput = createInteractiveDomElement('input');
      const selectEl = createInteractiveDomElement('select');
      const placeholder = createInteractiveDomElement('option');
      placeholder.value = '';
      placeholder.textContent = 'Login to NotebookLM first';
      selectEl.appendChild(placeholder);

      const picker = NotebookPicker.attachSearchablePicker({
        searchInput,
        selectEl,
        getNotebooks: () => []
      });
      picker.refresh();

      assert.equal(selectEl.options.length, 1);
      assert.equal(selectEl.options[0].textContent, 'Login to NotebookLM first');
    } finally {
      if (prevDocument === undefined) delete globalThis.document;
      else globalThis.document = prevDocument;
    }
  });

  it('F34: formatChatToPrintableHtml preserves [1] and * inside href URLs without injecting sup/em tags', () => {
    const html = NotebookLMExport.formatChatToPrintableHtml({
      title: 'Link formatting test',
      turns: [
        {
          role: 'assistant',
          text: 'See [Ref](https://example.com/ref/[1]?a=*b*&c=*d*) for details.'
        }
      ]
    });

    assert.ok(
      html.includes('href="https://example.com/ref/[1]?a=*b*&amp;c=*d*"'),
      `Expected intact href attribute in HTML, got:\n${html}`
    );
    const hrefMatches = html.match(/href="([^"]*)"/g) || [];
    for (const attr of hrefMatches) {
      assert.equal(attr.includes('<sup'), false, `Unexpected <sup> inside ${attr}`);
      assert.equal(attr.includes('<em>'), false, `Unexpected <em> inside ${attr}`);
    }
  });

  it('F35: formatChatToMarkdown neutralizes javascript: URLs and escapes ] in titles and ) in URLs', () => {
    const md = NotebookLMExport.formatChatToMarkdown({
      title: 'Security Export',
      sources: [
        { id: 's1', title: 'Evil Source', url: 'javascript:alert(1)' },
        { id: 's2', title: 'Spec [v1.4]', url: 'https://example.com/path_(1)' }
      ],
      turns: [{ role: 'user', text: 'Hi' }]
    });

    assert.equal(md.includes('javascript:'), false);
    assert.ok(md.includes('Evil Source'));
    assert.ok(md.includes('Spec \\[v1.4\\]'), `Expected escaped ] in source title, got:\n${md}`);
    assert.ok(
      md.includes('https://example.com/path_(1\\)') || md.includes('https://example.com/path_%281%29'),
      `Expected escaped ) in source URL, got:\n${md}`
    );
  });

  it('F32 & S2: manifest loads lib/notebooklm-export.js before content/notebooklm.js, no local duplicates, OL numbering & table pipes preserved', () => {
    const manifest = readJson('manifest.json');
    const jsList = manifest.content_scripts?.[0]?.js || [];
    const exportIdx = jsList.indexOf('lib/notebooklm-export.js');
    const contentIdx = jsList.indexOf('content/notebooklm.js');
    assert.ok(exportIdx !== -1, 'manifest content_scripts must include lib/notebooklm-export.js');
    assert.ok(contentIdx !== -1, 'manifest content_scripts must include content/notebooklm.js');
    assert.ok(exportIdx < contentIdx, 'lib/notebooklm-export.js must load before content/notebooklm.js');

    const contentJs = readText('content/notebooklm.js');
    assert.equal(contentJs.includes('function formatChatMarkdownLocal'), false);
    assert.equal(contentJs.includes('function formatAnswerMarkdownLocal'), false);

    // Ordered list numbering
    const olDom = makeDomElement('div', [
      makeDomElement('ol', [
        makeDomElement('li', ['First item']),
        makeDomElement('li', ['Second item'])
      ])
    ]);
    const olMd = NotebookLMExport.convertChatViewerNodeToMarkdown(olDom);
    assert.ok(olMd.includes('1. First item'), `Expected "1. First item", got:\n${olMd}`);
    assert.ok(olMd.includes('2. Second item'), `Expected "2. Second item", got:\n${olMd}`);

    // Table cell separation
    const tableDom = makeDomElement('div', [
      makeDomElement('table', [
        makeDomElement('thead', [
          makeDomElement('tr', [
            makeDomElement('th', ['Col A']),
            makeDomElement('th', ['Col B'])
          ])
        ]),
        makeDomElement('tbody', [
          makeDomElement('tr', [
            makeDomElement('td', ['Val 1']),
            makeDomElement('td', ['Val 2'])
          ])
        ])
      ])
    ]);
    const tableMd = NotebookLMExport.convertChatViewerNodeToMarkdown(tableDom);
    assert.match(tableMd, /Col A\s*\|\s*Col B/);
    assert.match(tableMd, /Val 1\s*\|\s*Val 2/);
  });

  it('F39: buildCopySourcePlan classifies https PDF as strategy "url" and local PDF / uploaded_file as "text_fallback"', () => {
    const plan = NotebookLMRPC.buildCopySourcePlan([
      { id: 'pdf-url', type: 'pdf', title: 'Remote PDF', url: 'https://example.com/report.pdf' },
      { id: 'pdf-local', type: 'pdf', title: 'Local PDF', url: null },
      { id: 'audio-up', type: 'uploaded_file', title: 'Audio.mp3', url: null }
    ]);

    assert.equal(plan.items[0].strategy, 'url');
    assert.equal(plan.items[1].strategy, 'text_fallback');
    assert.equal(plan.items[2].strategy, 'text_fallback');
    assert.equal(plan.textFallbackCount, 2);
  });

  it('F40: content/notebooklm.js getSelectedSources does not scan raw container.outerHTML for arbitrary UUIDs', () => {
    const contentJs = readText('content/notebooklm.js');
    const fnStart = contentJs.indexOf('function getSelectedSources()');
    const fnEnd = contentJs.indexOf('function getNotebookId()', fnStart);
    assert.ok(fnStart !== -1 && fnEnd > fnStart);
    const body = contentJs.slice(fnStart, fnEnd);
    assert.equal(body.includes('outerHTML'), false);
  });

  it('F41: background.js syncDriveSources skips non-syncable sources (canSync=false) and counts freshness errors', async () => {
    const freshnessRpcCalls = [];
    const { sandbox } = loadBackgroundInVm({
      rpcImpl: async (rpcId, params) => {
        if (rpcId === 'rLM1Ne') {
          // Notebook details response unused because we mock getNotebook directly below
          return '';
        }
        if (rpcId === 'yR9Yof') {
          freshnessRpcCalls.push(params?.[1]?.[0]);
          throw new Error('Freshness RPC 500');
        }
        return '';
      }
    });

    vm.runInContext(
      `
      NotebookLMAPI.getTokens = async () => ({ at: 'at', bl: 'bl', authuser: 0 });
      NotebookLMAPI.getNotebook = async () => ({
        id: 'nb-1',
        sources: [
          { id: 'web-1', type: 'web_page', canSync: false },
          { id: 'drive-1', type: 'google_docs', canSync: true }
        ]
      });
      `,
      sandbox
    );

    const res = await sandbox.syncDriveSources('nb-1');
    assert.deepEqual(freshnessRpcCalls, ['drive-1']);
    assert.equal(res.results.errors, 1);
    assert.equal(res.results.skipped, 1);
  });

  it('F42: resolveAuthuserFromUrl parses /u/N and ?authuser=N and background handleMessage uses sender.tab.url', async () => {
    assert.equal(typeof NotebookLMRPC.resolveAuthuserFromUrl, 'function');
    assert.equal(NotebookLMRPC.resolveAuthuserFromUrl('https://notebook.google.com/u/2/notebook/abc', 0), 2);
    assert.equal(NotebookLMRPC.resolveAuthuserFromUrl('https://notebook.google.com/notebook/abc?authuser=1', 0), 1);
    assert.equal(NotebookLMRPC.resolveAuthuserFromUrl('https://notebook.google.com/notebook/abc', 3), 0);
    assert.equal(NotebookLMRPC.resolveAuthuserFromUrl('https://example.com/page', 3), 3);
    assert.equal(NotebookLMRPC.resolveAuthuserFromUrl(null, 0), 0);

    const { sandbox } = loadBackgroundInVm({ storageSync: { selectedAccount: 0 } });
    const capturedAuthusers = [];
    sandbox.__capturedAuthusers = capturedAuthusers;
    vm.runInContext(
      `
      NotebookLMAPI.getTokens = async authuser => {
        __capturedAuthusers.push(authuser);
        return { at: 'at', bl: 'bl', authuser };
      };
      NotebookLMAPI.listNotebooks = async () => [];
      `,
      sandbox
    );

    await sandbox.handleMessage(
      { cmd: 'list-notebooks' },
      {
        id: 'test-ext-id',
        frameId: 0,
        url: 'https://notebook.google.com/u/2/notebook/abc',
        tab: { url: 'https://notebook.google.com/u/2/notebook/abc' }
      }
    );
    assert.deepEqual(capturedAuthusers, [2]);
  });

  it('F45: app/app.js showStatus does NOT parse HTML <a on error messages', async () => {
    const { sandbox, getEl, createdTags } = await loadAppInVm();
    const statusDiv = getEl('status');
    const payload = 'Request failed: <a href="https://evil.example">Click here</a>';

    createdTags.length = 0;
    sandbox.showStatus('error', payload);

    assert.equal(createdTags.includes('template'), false);
    assert.equal(createdTags.includes('a'), false);
    assert.equal(statusDiv.textContent, payload);
  });

  it('F46: app/app.js rejects fractional port "18423.5" and guards loadMcpSettings against stale out-of-order responses', async () => {
    const sentCommands = [];
    let pendingStatusResolvers = [];

    const { sandbox, getEl } = await loadAppInVm({
      sendMessageImpl: req => {
        sentCommands.push(req);
        if (req.cmd === 'mcp-get-status') {
          return new Promise(resolve => {
            pendingStatusResolvers.push(resolve);
          });
        }
        if (req.cmd === 'list-notebooks') {
          return Promise.resolve({ notebooks: [] });
        }
        return Promise.resolve({});
      }
    });

    // Clear initial mcp-get-status spawned by init()'s #mcp hash
    while (pendingStatusResolvers.length > 0) {
      pendingStatusResolvers.shift()({ enabled: false, port: 18423, token: 'INIT', status: {} });
    }
    sentCommands.length = 0;

    // 1. Fractional port validation
    const portInput = getEl('mcp-port-input');
    const savePortBtn = getEl('mcp-save-port-btn');
    portInput.value = '18423.5';
    await savePortBtn.dispatchEvent('click');

    assert.equal(
      sentCommands.some(c => c.cmd === 'mcp-set-port'),
      false,
      'Must NOT send mcp-set-port for fractional port "18423.5"'
    );

    // 2. Out-of-order polling response guard
    const pSlow = sandbox.loadMcpSettings();
    const pFast = sandbox.loadMcpSettings();
    assert.equal(pendingStatusResolvers.length, 2);

    // Newer call resolves first with FRESH token
    pendingStatusResolvers[1]({ enabled: true, port: 18423, token: 'FRESH', status: {} });
    await pFast;
    // Stale call resolves second with STALE token
    pendingStatusResolvers[0]({ enabled: false, port: 18423, token: 'STALE', status: {} });
    await pSlow;

    assert.equal(getEl('mcp-token-input').value, 'FRESH');
    assert.equal(getEl('mcp-enabled').checked, true);
  });

  it('F48 & S3 & S9: README wording, no inline .nlm-new-nb-toggle in content script, .gitignore ignores test/ and __tests__/', () => {
    const readme = readText('README.md');
    assert.equal(readme.includes('delete sources across notebooks'), false);
    assert.equal(readme.includes('deletes sources across notebooks'), false);

    const contentJs = readText('content/notebooklm.js');
    assert.equal(contentJs.includes('.nlm-new-nb-toggle'), false);

    const gitignore = readText('.gitignore');
    assert.match(gitignore, /^\/?test\/$/m);
    assert.match(gitignore, /^\/?__tests__\/$/m);
    assert.equal(/^\/?tests\/$/m.test(gitignore), false);
  });

  it('Donations v1.4 update: Lava.top primary link in SUPPORT.md (above USDT/YooMoney), FUNDING.yml, app.html, and onboarding.html', () => {
    const lavaUrl = 'https://app.lava.top/ai-handler';
    const usdtAddr = '0xBca867Ae608428ac869D4B44C875446C6137b803';
    const yooUrl = 'https://yoomoney.ru/fundraise/1K60HLUIS32.260908';

    const support = readText('SUPPORT.md');
    const lavaIdx = support.indexOf(lavaUrl);
    const usdtIdx = support.indexOf(usdtAddr);
    const yooIdx = support.indexOf(yooUrl);
    assert.ok(lavaIdx >= 0, 'SUPPORT.md must contain Lava.top URL');
    assert.ok(usdtIdx > lavaIdx, 'Lava.top must appear before USDT EVM in SUPPORT.md');
    assert.ok(yooIdx > lavaIdx, 'Lava.top must appear before YooMoney in SUPPORT.md');

    const funding = readText('.github/FUNDING.yml');
    assert.ok(funding.includes(lavaUrl), '.github/FUNDING.yml must include Lava.top URL');
    assert.ok(funding.includes('SUPPORT.md'), '.github/FUNDING.yml must include SUPPORT.md');

    const appHtml = readText('app/app.html');
    assert.ok(appHtml.includes(lavaUrl), 'app/app.html About section must include quiet Lava.top link');

    const onboardingHtml = readText('app/onboarding.html');
    assert.ok(onboardingHtml.includes(lavaUrl), 'app/onboarding.html must include quiet Lava.top link');
  });
});
