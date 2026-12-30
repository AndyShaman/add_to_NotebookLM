const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const LOCALES = ['en', 'ru', 'ja', 'de', 'es', 'fr', 'pt_BR'];
const NON_EN_LOCALES = LOCALES.filter(lang => lang !== 'en');

const DAY_MS = 24 * 60 * 60 * 1000;
const COOLDOWN_MS = 14 * DAY_MS;
const BASE_NOW = Date.UTC(2026, 0, 15, 12, 0, 0);

function readText(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

function readJson(relPath) {
  return JSON.parse(readText(relPath));
}

function loadLocale(lang) {
  const relPath = `_locales/${lang}/messages.json`;
  const fullPath = path.join(ROOT, relPath);
  assert.equal(fs.existsSync(fullPath), true, `${relPath} must exist`);
  return readJson(relPath);
}

function loadI18n() {
  const modPath = path.join(ROOT, 'lib/i18n.js');
  delete require.cache[require.resolve(modPath)];
  return require(modPath);
}

function loadReviewPrompt() {
  const modPath = path.join(ROOT, 'lib/review-prompt.js');
  assert.equal(fs.existsSync(modPath), true, 'lib/review-prompt.js must exist');
  delete require.cache[require.resolve(modPath)];
  return require(modPath);
}

function createMockStorageLocal(initial = {}) {
  const store = { ...initial };
  let setCalls = 0;
  let lastSet = null;

  return {
    store,
    get setCalls() {
      return setCalls;
    },
    get lastSet() {
      return lastSet;
    },
    async get(keys) {
      if (keys == null) {
        return { ...store };
      }
      if (typeof keys === 'string') {
        return keys in store ? { [keys]: store[keys] } : {};
      }
      if (Array.isArray(keys)) {
        const result = {};
        for (const k of keys) {
          if (k in store) result[k] = store[k];
        }
        return result;
      }
      if (typeof keys === 'object') {
        const result = { ...keys };
        for (const k of Object.keys(keys)) {
          if (k in store) result[k] = store[k];
        }
        return result;
      }
      return {};
    },
    async set(items) {
      setCalls += 1;
      lastSet = { ...items };
      Object.assign(store, items);
    }
  };
}

function extractSwitchCaseBlock(source, caseName) {
  const marker = `case '${caseName}':`;
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, `background.js must contain ${marker}`);
  const rest = source.slice(start + marker.length);
  const nextCaseMatch = rest.match(/\n\s*(?:case\s+['"]|default:)/);
  return nextCaseMatch ? rest.slice(0, nextCaseMatch.index) : rest;
}

describe('v1.4.1 locales and i18n checks', () => {
  it('all 7 locales exist, parse as valid JSON, and have exact key parity with en (including mcp_windowsNodeHint)', () => {
    const en = loadLocale('en');
    assert.ok(Object.hasOwn(en, 'mcp_windowsNodeHint'), 'en messages must include mcp_windowsNodeHint');
    const enKeys = Object.keys(en).sort();

    for (const lang of LOCALES) {
      const messages = loadLocale(lang);
      const keys = Object.keys(messages).sort();
      assert.deepEqual(keys, enKeys, `${lang} keys must match en keys`);
    }
  });

  it('every key in all 7 locales has a non-empty string .message and preserves $NAME$ placeholders', () => {
    const en = loadLocale('en');
    const enKeys = Object.keys(en);

    for (const lang of LOCALES) {
      const messages = loadLocale(lang);
      for (const key of enKeys) {
        const entry = messages[key];
        assert.equal(typeof entry?.message, 'string', `${lang}.${key}.message must be a string`);
        assert.ok(entry.message.trim().length > 0, `${lang}.${key}.message must be non-empty`);

        const placeholders = [...new Set(en[key].message.match(/\$[A-Z0-9_]+\$/g) || [])];
        for (const token of placeholders) {
          assert.ok(
            entry.message.includes(token),
            `${lang}.${key}.message must preserve placeholder ${token}`
          );
        }
      }
    }
  });

  it('extName and extDescription meet CWS keywords (including MCP) and length limits in all 7 locales', () => {
    for (const lang of LOCALES) {
      const messages = loadLocale(lang);
      const extName = messages.extName.message;
      const extDesc = messages.extDescription.message;

      assert.ok(extName.includes('NotebookLM'), `${lang} extName must include NotebookLM`);
      assert.ok(extName.includes('YouTube'), `${lang} extName must include YouTube`);
      assert.ok(extName.includes('MCP'), `${lang} extName must include MCP`);
      assert.ok(extName.length <= 45, `${lang} extName length (${extName.length}) must be <= 45`);

      assert.ok(extDesc.includes('NotebookLM'), `${lang} extDescription must include NotebookLM`);
      assert.ok(extDesc.includes('Gemini Notebook'), `${lang} extDescription must include Gemini Notebook`);
      assert.ok(extDesc.includes('MCP'), `${lang} extDescription must include MCP`);
      assert.ok(extDesc.length <= 132, `${lang} extDescription length (${extDesc.length}) must be <= 132`);
    }
  });

  it('mcp_windowsNodeHint includes winget install OpenJS.NodeJS.LTS in all 7 locales', () => {
    for (const lang of LOCALES) {
      const messages = loadLocale(lang);
      const hint = messages.mcp_windowsNodeHint?.message || '';
      assert.ok(
        hint.includes('winget install OpenJS.NodeJS.LTS'),
        `${lang}.mcp_windowsNodeHint must include winget install OpenJS.NodeJS.LTS`
      );
    }
  });

  it('each non-English locale translates at least 75% of keys compared to en', () => {
    const en = loadLocale('en');
    const enKeys = Object.keys(en);

    for (const lang of NON_EN_LOCALES) {
      const messages = loadLocale(lang);
      const translatedCount = enKeys.filter(key => messages[key].message !== en[key].message).length;
      const ratio = translatedCount / enKeys.length;
      assert.ok(
        ratio >= 0.75,
        `${lang} translation ratio (${(ratio * 100).toFixed(1)}%) must be >= 75%`
      );
    }
  });

  it('lib/i18n.js exports I18n with all 7 languages and accurate detectBrowserLanguage()', () => {
    const I18n = loadI18n();
    assert.ok(I18n && typeof I18n === 'object', 'lib/i18n.js must export I18n');
    assert.ok(I18n.languages && typeof I18n.languages === 'object', 'I18n.languages must exist');

    const registered = Object.keys(I18n.languages);
    for (const lang of LOCALES) {
      assert.ok(registered.includes(lang), `I18n.languages must include ${lang}`);
    }

    assert.equal(I18n.detectBrowserLanguage('ru-RU'), 'ru');
    assert.equal(I18n.detectBrowserLanguage('ja-JP'), 'ja');
    assert.equal(I18n.detectBrowserLanguage('ja'), 'ja');
    assert.equal(I18n.detectBrowserLanguage('de-DE'), 'de');
    assert.equal(I18n.detectBrowserLanguage('de-AT'), 'de');
    assert.equal(I18n.detectBrowserLanguage('es-ES'), 'es');
    assert.equal(I18n.detectBrowserLanguage('es-419'), 'es');
    assert.equal(I18n.detectBrowserLanguage('fr-FR'), 'fr');
    assert.equal(I18n.detectBrowserLanguage('fr-CA'), 'fr');
    assert.equal(I18n.detectBrowserLanguage('pt-BR'), 'pt_BR');
    assert.equal(I18n.detectBrowserLanguage('pt-PT'), 'pt_BR');
    assert.equal(I18n.detectBrowserLanguage('pt'), 'pt_BR');
    assert.equal(I18n.detectBrowserLanguage('en-US'), 'en');
    assert.equal(I18n.detectBrowserLanguage('ko-KR'), 'en');
    assert.equal(I18n.detectBrowserLanguage(''), 'en');
  });

  it('app/app.html language selector includes options for all 7 locales', () => {
    const appHtml = readText('app/app.html');
    const match = appHtml.match(/<select[^>]*id="settings-language-select"[^>]*>([\s\S]*?)<\/select>/);
    assert.ok(match, 'app/app.html must contain <select id="settings-language-select">');
    const selectInner = match[1];

    for (const lang of LOCALES) {
      assert.match(
        selectInner,
        new RegExp(`<option[^>]*value=["']${lang}["']`),
        `settings-language-select must contain <option value="${lang}">`
      );
    }
  });
});

describe('v1.4.1 Windows Node.js setup hint', () => {
  it('app/app.html and mcp-server/README.md include the Windows winget Node.js LTS hint', () => {
    const appHtml = readText('app/app.html');
    assert.ok(
      appHtml.includes('data-i18n="mcp_windowsNodeHint"'),
      'app/app.html must contain data-i18n="mcp_windowsNodeHint"'
    );
    assert.ok(
      appHtml.includes('winget install OpenJS.NodeJS.LTS'),
      'app/app.html must contain winget install OpenJS.NodeJS.LTS'
    );

    const mcpReadme = readText('mcp-server/README.md');
    assert.ok(
      mcpReadme.includes('winget install OpenJS.NodeJS.LTS'),
      'mcp-server/README.md must contain winget install OpenJS.NodeJS.LTS'
    );
  });
});

describe('v1.4.1 ReviewPrompt non-nagging state machine', () => {
  it('exports required constants, STORAGE_KEYS, REVIEWS_URL, and state functions', () => {
    const ReviewPrompt = loadReviewPrompt();

    assert.equal(ReviewPrompt.MIN_SUCCESS_COUNT, 5);
    assert.equal(ReviewPrompt.COOLDOWN_MS, COOLDOWN_MS);
    assert.equal(ReviewPrompt.MAX_SHOWS, 2);
    assert.equal(typeof ReviewPrompt.REVIEWS_URL, 'string');
    assert.ok(
      ReviewPrompt.REVIEWS_URL.includes('pdkgjccfmjghjelcogecndopngnjhope/reviews'),
      'REVIEWS_URL must point to extension CWS reviews page'
    );
    assert.ok(
      ReviewPrompt.STORAGE_KEYS &&
        (Array.isArray(ReviewPrompt.STORAGE_KEYS)
          ? ReviewPrompt.STORAGE_KEYS.length > 0
          : Object.keys(ReviewPrompt.STORAGE_KEYS).length > 0),
      'STORAGE_KEYS must be exported and non-empty'
    );

    for (const fn of ['shouldShow', 'nextStateOnShow', 'nextStateOnRate', 'nextStateOnDismiss', 'recordSuccess']) {
      assert.equal(typeof ReviewPrompt[fn], 'function', `ReviewPrompt.${fn} must be a function`);
    }
  });

  it('shouldShow gates on count >= 5, done state, 14-day cooldown, backward clock skew, and max 2 shows', () => {
    const { shouldShow } = loadReviewPrompt();

    assert.equal(shouldShow({}, BASE_NOW), false);
    assert.equal(shouldShow({ importSuccessCount: 0 }, BASE_NOW), false);
    assert.equal(shouldShow({ importSuccessCount: 4 }, BASE_NOW), false);
    assert.equal(shouldShow({ importSuccessCount: 5 }, BASE_NOW), true);

    assert.equal(
      shouldShow({ importSuccessCount: 50, reviewPromptState: 'done' }, BASE_NOW),
      false
    );

    const justUnderCooldown = COOLDOWN_MS - 60 * 60 * 1000; // 13 days 23 hours
    assert.equal(
      shouldShow(
        {
          importSuccessCount: 10,
          reviewPromptShownCount: 1,
          reviewPromptLastShownAt: BASE_NOW - justUnderCooldown
        },
        BASE_NOW
      ),
      false
    );
    assert.equal(
      shouldShow(
        {
          importSuccessCount: 10,
          reviewPromptAsks: 1,
          reviewPromptLastAskAt: BASE_NOW - justUnderCooldown
        },
        BASE_NOW
      ),
      false
    );

    // Backward clock skew (now < reviewPromptLastShownAt)
    assert.equal(
      shouldShow(
        {
          importSuccessCount: 10,
          reviewPromptShownCount: 1,
          reviewPromptLastShownAt: BASE_NOW + 60 * 1000
        },
        BASE_NOW
      ),
      false
    );

    // Eligible for 2nd show after 14-day cooldown
    assert.equal(
      shouldShow(
        {
          importSuccessCount: 5,
          reviewPromptShownCount: 1,
          reviewPromptAsks: 1,
          reviewPromptLastShownAt: BASE_NOW - COOLDOWN_MS,
          reviewPromptLastAskAt: BASE_NOW - COOLDOWN_MS
        },
        BASE_NOW
      ),
      true
    );

    // Never show a 3rd time (even without reviewPromptState and after 30 days)
    assert.equal(
      shouldShow(
        {
          importSuccessCount: 20,
          reviewPromptShownCount: 2,
          reviewPromptLastShownAt: BASE_NOW - 30 * DAY_MS
        },
        BASE_NOW
      ),
      false
    );
    assert.equal(
      shouldShow(
        {
          importSuccessCount: 20,
          reviewPromptAsks: 2,
          reviewPromptLastAskAt: BASE_NOW - 30 * DAY_MS
        },
        BASE_NOW
      ),
      false
    );
  });

  it('nextStateOnShow marks 1st show active and 2nd show permanently done', () => {
    const { nextStateOnShow } = loadReviewPrompt();

    const first = nextStateOnShow({ importSuccessCount: 5, reviewPromptShownCount: 0 }, BASE_NOW);
    assert.equal(first.importSuccessCount, 0);
    assert.equal(first.reviewPromptShownCount, 1);
    assert.equal(first.reviewPromptLastShownAt, BASE_NOW);
    assert.notEqual(first.reviewPromptState, 'done');

    const second = nextStateOnShow({ importSuccessCount: 6, reviewPromptShownCount: 1 }, BASE_NOW);
    assert.equal(second.importSuccessCount, 0);
    assert.equal(second.reviewPromptShownCount, 2);
    assert.equal(second.reviewPromptLastShownAt, BASE_NOW);
    assert.equal(second.reviewPromptState, 'done');
  });

  it('nextStateOnRate marks reviewPromptState done, records timestamp, and resets counter', () => {
    const { nextStateOnRate } = loadReviewPrompt();

    const rated = nextStateOnRate(BASE_NOW);
    assert.equal(rated.reviewPromptState, 'done');
    assert.equal(rated.reviewPromptLastAskAt, BASE_NOW);
    assert.equal(rated.importSuccessCount, 0);
  });

  it('nextStateOnDismiss handles 1st show, 2nd show, and legacy asks === 1 without shownCount', () => {
    const { nextStateOnDismiss } = loadReviewPrompt();

    const firstDismiss = nextStateOnDismiss(
      { reviewPromptShownCount: 1, reviewPromptAsks: 0 },
      BASE_NOW
    );
    assert.equal(firstDismiss.importSuccessCount, 0);
    assert.equal(firstDismiss.reviewPromptAsks, 1);
    assert.equal(firstDismiss.reviewPromptLastAskAt, BASE_NOW);
    assert.notEqual(firstDismiss.reviewPromptState, 'done');

    const secondDismiss = nextStateOnDismiss(
      { reviewPromptShownCount: 2, reviewPromptAsks: 1 },
      BASE_NOW
    );
    assert.equal(secondDismiss.reviewPromptAsks, 2);
    assert.equal(secondDismiss.reviewPromptState, 'done');
    assert.equal(secondDismiss.reviewPromptLastAskAt, BASE_NOW);
    assert.equal(secondDismiss.importSuccessCount, 0);

    const legacyDismiss = nextStateOnDismiss({ reviewPromptAsks: 1 }, BASE_NOW);
    assert.equal(legacyDismiss.reviewPromptAsks, 2);
    assert.equal(legacyDismiss.reviewPromptState, 'done');
    assert.equal(legacyDismiss.reviewPromptLastAskAt, BASE_NOW);
    assert.equal(legacyDismiss.importSuccessCount, 0);
  });

  it('recordSuccess increments when active and no-ops when done or capped', async () => {
    const { recordSuccess } = loadReviewPrompt();

    const freshStorage = createMockStorageLocal({});
    await recordSuccess(freshStorage);
    assert.equal(freshStorage.store.importSuccessCount, 1);
    assert.equal(freshStorage.setCalls, 1);

    const activeStorage = createMockStorageLocal({ importSuccessCount: 4 });
    await recordSuccess(activeStorage);
    assert.equal(activeStorage.store.importSuccessCount, 5);
    assert.equal(activeStorage.setCalls, 1);

    const doneStorage = createMockStorageLocal({
      importSuccessCount: 3,
      reviewPromptState: 'done'
    });
    await recordSuccess(doneStorage);
    assert.equal(doneStorage.setCalls, 0);
    assert.equal(doneStorage.store.importSuccessCount, 3);

    const maxShownStorage = createMockStorageLocal({
      importSuccessCount: 3,
      reviewPromptShownCount: 2
    });
    await recordSuccess(maxShownStorage);
    assert.equal(maxShownStorage.setCalls, 0);
    assert.equal(maxShownStorage.store.importSuccessCount, 3);

    const maxAsksStorage = createMockStorageLocal({
      importSuccessCount: 3,
      reviewPromptAsks: 2
    });
    await recordSuccess(maxAsksStorage);
    assert.equal(maxAsksStorage.setCalls, 0);
    assert.equal(maxAsksStorage.store.importSuccessCount, 3);
  });
});

describe('v1.4.1 wiring, zero-nag guarantees, and version bump', () => {
  it('popup/popup.html and app/app.html load ../lib/review-prompt.js and app/app.html styles .review-prompt', () => {
    const popupHtml = readText('popup/popup.html');
    const appHtml = readText('app/app.html');

    assert.ok(
      popupHtml.includes('<script src="../lib/review-prompt.js">'),
      'popup/popup.html must load ../lib/review-prompt.js'
    );
    assert.ok(
      appHtml.includes('<script src="../lib/review-prompt.js">'),
      'app/app.html must load ../lib/review-prompt.js'
    );
    assert.match(appHtml, /\.review-prompt\s*\{/, 'app/app.html must include .review-prompt CSS rules');
  });

  it('popup/popup.js and app/app.js both reference ReviewPrompt and maybeShowReviewPrompt', () => {
    for (const relPath of ['popup/popup.js', 'app/app.js']) {
      const src = readText(relPath);
      assert.ok(src.includes('ReviewPrompt'), `${relPath} must reference ReviewPrompt`);
      assert.ok(src.includes('maybeShowReviewPrompt'), `${relPath} must reference maybeShowReviewPrompt`);
    }
  });

  it('background.js imports lib/review-prompt.js and records success on save-chat-as-source, copy-sources, open-export-preview, and direct snipe', () => {
    const bg = readText('background.js');

    assert.match(
      bg,
      /importScripts\([\s\S]*?['"]lib\/review-prompt\.js['"][\s\S]*?\)/,
      'background.js importScripts must load lib/review-prompt.js'
    );

    const recordCallRe = /(?:recordReviewSuccess|ReviewPrompt\.recordSuccess)\s*\(/;

    const saveChatBlock = extractSwitchCaseBlock(bg, 'save-chat-as-source');
    assert.match(
      saveChatBlock,
      recordCallRe,
      'save-chat-as-source handler must record review success'
    );

    const copyBlock = extractSwitchCaseBlock(bg, 'copy-sources');
    const copyFnMatch = bg.match(/async function copySources\([^)]*\)\s*\{[\s\S]*?\n\}/);
    assert.ok(
      recordCallRe.test(copyBlock) || (copyFnMatch && recordCallRe.test(copyFnMatch[0])),
      'copy-sources handler must record review success'
    );

    const exportBlock = extractSwitchCaseBlock(bg, 'open-export-preview');
    const exportFnMatch = bg.match(/async function openExportPreview\([^)]*\)\s*\{[\s\S]*?\n\}/);
    assert.ok(
      recordCallRe.test(exportBlock) || (exportFnMatch && recordCallRe.test(exportFnMatch[0])),
      'open-export-preview handler must record review success'
    );

    const snipeStart = bg.indexOf("if (info.menuItemId === 'snipe-selection-to-notebooklm')");
    assert.notEqual(snipeStart, -1, 'background.js must handle snipe-selection-to-notebooklm');
    const snipeFallback = bg.indexOf('// Fallback:', snipeStart);
    assert.notEqual(snipeFallback, -1, 'snipe-selection-to-notebooklm must have direct and fallback blocks');
    const directSnipeBlock = bg.slice(snipeStart, snipeFallback);
    assert.match(
      directSnipeBlock,
      recordCallRe,
      'direct snipe-selection-to-notebooklm path must record review success'
    );
  });

  it('content/notebooklm.js contains zero review-prompt or reviewPrompt references', () => {
    const contentJs = readText('content/notebooklm.js');
    assert.equal(/review-prompt|reviewPrompt/.test(contentJs), false);
  });

  it('manifest.json version is 1.4.1+', () => {
    const manifest = readJson('manifest.json');
    assert.match(manifest.version, /^1\.4\.[1-9]\d*$/);
  });
});
