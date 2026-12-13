const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const DAY_MS = 24 * 60 * 60 * 1000;
const COOLDOWN_MS = 14 * DAY_MS;
const BASE_NOW = Date.UTC(2026, 0, 15, 12, 0, 0);

function readText(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

function readJson(relPath) {
  return JSON.parse(readText(relPath));
}

function loadReviewPrompt() {
  const modPath = path.join(ROOT, 'lib/review-prompt.js');
  delete require.cache[require.resolve(modPath)];
  return require(modPath);
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function createDelayedMockStorageLocal(initial = {}, { delayMs = 5 } = {}) {
  const store = { ...initial };
  let failGetError = null;
  let failSetError = null;
  let failRemoveError = null;
  let getCalls = 0;
  let setCalls = 0;
  let removeCalls = 0;

  return {
    store,
    get getCalls() {
      return getCalls;
    },
    get setCalls() {
      return setCalls;
    },
    get removeCalls() {
      return removeCalls;
    },
    setFailures({ get = null, set = null, remove = null } = {}) {
      failGetError = get;
      failSetError = set;
      failRemoveError = remove;
    },
    clearFailures() {
      failGetError = null;
      failSetError = null;
      failRemoveError = null;
    },
    async get(keys) {
      getCalls += 1;
      await delay(delayMs);
      if (failGetError) throw failGetError;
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
      await delay(delayMs);
      if (failSetError) throw failSetError;
      for (const [k, v] of Object.entries(items)) {
        if (v === undefined) {
          delete store[k];
        } else {
          store[k] = v;
        }
      }
    },
    async remove(keys) {
      removeCalls += 1;
      await delay(delayMs);
      if (failRemoveError) throw failRemoveError;
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) {
        delete store[k];
      }
    }
  };
}

function extractFunctionBody(source, fnSignatureRegex) {
  const match = source.match(fnSignatureRegex);
  assert.ok(match, `Expected to find function matching ${fnSignatureRegex}`);
  const openBraceIdx = source.indexOf('{', match.index + match[0].length - 1);
  assert.notEqual(openBraceIdx, -1, 'Expected opening brace for function');

  let depth = 0;
  let quote = null;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = openBraceIdx; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];

    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (quote) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }

    if (ch === '/' && next === '/') {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(match.index, i + 1);
      }
    }
  }

  assert.fail(`Unclosed function body for ${fnSignatureRegex}`);
}

describe('v1.4.1 ReviewPrompt.createController serialized state machine', () => {
  it('exports ReviewPrompt.createController(storageLocal) with all required methods', () => {
    const ReviewPrompt = loadReviewPrompt();
    assert.equal(
      typeof ReviewPrompt.createController,
      'function',
      'ReviewPrompt.createController must be exported as a function'
    );
    const storage = createDelayedMockStorageLocal();
    const ctrl = ReviewPrompt.createController(storage);
    for (const method of ['recordSuccess', 'claimShow', 'releaseShow', 'markRated', 'markDismissed']) {
      assert.equal(typeof ctrl[method], 'function', `controller.${method} must be a function`);
    }
  });

  it('P1: two-window race on claimShow grants only 1 show per cooldown window and never allows a 3rd show', async () => {
    const ReviewPrompt = loadReviewPrompt();
    assert.equal(typeof ReviewPrompt.createController, 'function', 'ReviewPrompt.createController must exist');

    const storage = createDelayedMockStorageLocal({ importSuccessCount: 5 }, { delayMs: 5 });
    const ctrl = ReviewPrompt.createController(storage);
    const t1 = BASE_NOW;

    // 1st show race across two concurrent windows/contexts
    const firstRace = await Promise.all([ctrl.claimShow(t1), ctrl.claimShow(t1)]);
    const firstWinners = firstRace.filter(r => r && r.show === true);
    const firstLosers = firstRace.filter(r => r && r.show === false);

    assert.equal(firstWinners.length, 1, 'exactly one concurrent claimShow(t1) must win');
    assert.equal(firstLosers.length, 1, 'exactly one concurrent claimShow(t1) must lose');
    assert.deepEqual(firstLosers[0], { show: false });

    const firstClaim = firstWinners[0];
    assert.equal(firstClaim.claimedAt, t1);
    assert.ok(firstClaim.previousState && typeof firstClaim.previousState === 'object');
    assert.equal(firstClaim.previousState.importSuccessCount, 5);
    assert.ok(firstClaim.postShowState && typeof firstClaim.postShowState === 'object');
    assert.equal(firstClaim.postShowState.reviewPromptShownCount, 1);
    assert.equal(firstClaim.postShowState.importSuccessCount, 0);

    assert.equal(storage.store.reviewPromptShownCount, 1);
    assert.equal(storage.store.importSuccessCount, 0);

    // 5 more successes + 14-day cooldown -> 2nd show race
    for (let i = 0; i < 5; i += 1) {
      await ctrl.recordSuccess();
    }
    assert.equal(storage.store.importSuccessCount, 5);

    const t2 = t1 + COOLDOWN_MS;
    const secondRace = await Promise.all([ctrl.claimShow(t2), ctrl.claimShow(t2)]);
    const secondWinners = secondRace.filter(r => r && r.show === true);
    const secondLosers = secondRace.filter(r => r && r.show === false);

    assert.equal(secondWinners.length, 1, 'exactly one concurrent claimShow(t2) must win');
    assert.equal(secondLosers.length, 1, 'exactly one concurrent claimShow(t2) must lose');
    assert.deepEqual(secondLosers[0], { show: false });

    assert.equal(storage.store.reviewPromptShownCount, 2);
    assert.equal(storage.store.reviewPromptState, 'done');
    assert.equal(storage.store.importSuccessCount, 0);

    // Another 14 days + 5 more recordSuccess() calls -> NEVER a 3rd show
    const t3 = t2 + COOLDOWN_MS;
    for (let i = 0; i < 5; i += 1) {
      await ctrl.recordSuccess();
    }
    const thirdClaim = await ctrl.claimShow(t3);
    assert.deepEqual(thirdClaim, { show: false });
    assert.equal(storage.store.reviewPromptShownCount, 2);
    assert.equal(storage.store.reviewPromptState, 'done');
  });

  it('P2: concurrent recordSuccess() calls do not lose increments and claimShow + recordSuccess preserve both updates', async () => {
    const ReviewPrompt = loadReviewPrompt();
    assert.equal(typeof ReviewPrompt.createController, 'function', 'ReviewPrompt.createController must exist');

    const storage1 = createDelayedMockStorageLocal({ importSuccessCount: 3 }, { delayMs: 5 });
    const ctrl1 = ReviewPrompt.createController(storage1);
    await Promise.all([ctrl1.recordSuccess(), ctrl1.recordSuccess()]);
    assert.equal(
      storage1.store.importSuccessCount,
      5,
      'concurrent recordSuccess() calls must serialize without losing increments'
    );

    const storage2 = createDelayedMockStorageLocal({ importSuccessCount: 5 }, { delayMs: 5 });
    const ctrl2 = ReviewPrompt.createController(storage2);
    const [claim] = await Promise.all([ctrl2.claimShow(BASE_NOW), ctrl2.recordSuccess()]);
    assert.equal(claim.show, true);
    assert.equal(storage2.store.reviewPromptShownCount, 1);
    assert.equal(
      storage2.store.importSuccessCount,
      1,
      'claimShow followed by concurrent recordSuccess must result in shownCount=1 and importSuccessCount=1'
    );
  });

  it('P2: releaseShow restores state when unrendered (including removing done on 2nd show) and no-ops on mismatch or after markRated', async () => {
    const ReviewPrompt = loadReviewPrompt();
    assert.equal(typeof ReviewPrompt.createController, 'function', 'ReviewPrompt.createController must exist');

    // 1st show rollback restores importSuccessCount=5 and reviewPromptShownCount=0
    const storage1 = createDelayedMockStorageLocal({ importSuccessCount: 5 }, { delayMs: 5 });
    const ctrl1 = ReviewPrompt.createController(storage1);
    const claim1 = await ctrl1.claimShow(BASE_NOW);
    assert.equal(claim1.show, true);
    assert.equal(storage1.store.reviewPromptShownCount, 1);
    assert.equal(storage1.store.importSuccessCount, 0);

    await ctrl1.releaseShow(claim1.claimedAt, claim1.previousState);
    assert.equal(storage1.store.importSuccessCount, 5);
    assert.equal(Number(storage1.store.reviewPromptShownCount || 0), 0);
    assert.notEqual(storage1.store.reviewPromptState, 'done');

    const retry1 = await ctrl1.claimShow(BASE_NOW + 1000);
    assert.equal(retry1.show, true, 'must be able to claim again after releasing unrendered 1st show');

    // 2nd show rollback removes reviewPromptState='done' and restores shownCount=1, importSuccessCount=5
    const t2 = BASE_NOW + COOLDOWN_MS;
    const storage2 = createDelayedMockStorageLocal(
      {
        importSuccessCount: 5,
        reviewPromptShownCount: 1,
        reviewPromptLastShownAt: BASE_NOW,
        reviewPromptAsks: 1,
        reviewPromptLastAskAt: BASE_NOW
      },
      { delayMs: 5 }
    );
    const ctrl2 = ReviewPrompt.createController(storage2);
    const claim2 = await ctrl2.claimShow(t2);
    assert.equal(claim2.show, true);
    assert.equal(storage2.store.reviewPromptShownCount, 2);
    assert.equal(storage2.store.reviewPromptState, 'done');

    await ctrl2.releaseShow(claim2.claimedAt, claim2.previousState);
    assert.equal(storage2.store.importSuccessCount, 5);
    assert.equal(storage2.store.reviewPromptShownCount, 1);
    assert.notEqual(storage2.store.reviewPromptState, 'done');

    const retry2 = await ctrl2.claimShow(t2 + 1000);
    assert.equal(retry2.show, true, 'must be able to claim again after releasing unrendered 2nd show');

    // Mismatched claimedAt is a safe no-op
    const storage3 = createDelayedMockStorageLocal({ importSuccessCount: 5 }, { delayMs: 5 });
    const ctrl3 = ReviewPrompt.createController(storage3);
    const claim3 = await ctrl3.claimShow(BASE_NOW);
    await ctrl3.releaseShow(BASE_NOW + 999, claim3.previousState);
    assert.equal(storage3.store.reviewPromptShownCount, 1);
    assert.equal(storage3.store.importSuccessCount, 0);

    // releaseShow after markRated() is a safe no-op
    const storage4 = createDelayedMockStorageLocal({ importSuccessCount: 5 }, { delayMs: 5 });
    const ctrl4 = ReviewPrompt.createController(storage4);
    const claim4 = await ctrl4.claimShow(BASE_NOW);
    await ctrl4.markRated(BASE_NOW + 10);
    await ctrl4.releaseShow(claim4.claimedAt, claim4.previousState);
    assert.equal(storage4.store.reviewPromptState, 'done');
    assert.equal(storage4.store.reviewPromptShownCount, 1);
    assert.equal(storage4.store.importSuccessCount, 0);
  });

  it('markRated(now) and markDismissed(now) run atomically through the serialized queue and never overwrite done', async () => {
    const ReviewPrompt = loadReviewPrompt();
    assert.equal(typeof ReviewPrompt.createController, 'function', 'ReviewPrompt.createController must exist');

    // markDismissed increments asks from persisted state and sets done on 2nd ask
    const storage1 = createDelayedMockStorageLocal(
      {
        importSuccessCount: 2,
        reviewPromptShownCount: 1,
        reviewPromptAsks: 0
      },
      { delayMs: 5 }
    );
    const ctrl1 = ReviewPrompt.createController(storage1);
    await ctrl1.markDismissed(BASE_NOW);
    assert.equal(storage1.store.reviewPromptAsks, 1);
    assert.equal(storage1.store.reviewPromptLastAskAt, BASE_NOW);
    assert.equal(storage1.store.importSuccessCount, 0);
    assert.notEqual(storage1.store.reviewPromptState, 'done');

    await ctrl1.markDismissed(BASE_NOW + COOLDOWN_MS);
    assert.equal(storage1.store.reviewPromptAsks, 2);
    assert.equal(storage1.store.reviewPromptState, 'done');

    // Concurrent markRated + markDismissed must never revert done back to active
    const storage2 = createDelayedMockStorageLocal(
      {
        importSuccessCount: 0,
        reviewPromptShownCount: 1,
        reviewPromptAsks: 0
      },
      { delayMs: 5 }
    );
    const ctrl2 = ReviewPrompt.createController(storage2);
    await Promise.all([ctrl2.markRated(BASE_NOW), ctrl2.markDismissed(BASE_NOW + 5)]);
    assert.equal(storage2.store.reviewPromptState, 'done');
    assert.equal(storage2.store.importSuccessCount, 0);

    // markDismissed when already done must leave reviewPromptState === 'done'
    const storage3 = createDelayedMockStorageLocal(
      {
        reviewPromptState: 'done',
        reviewPromptShownCount: 1,
        reviewPromptAsks: 0,
        reviewPromptLastAskAt: BASE_NOW
      },
      { delayMs: 5 }
    );
    const ctrl3 = ReviewPrompt.createController(storage3);
    await ctrl3.markDismissed(BASE_NOW + 1000);
    assert.equal(storage3.store.reviewPromptState, 'done');
  });

  it('P2: storage failures (QuotaExceeded) never poison the controller queue for subsequent calls', async () => {
    const ReviewPrompt = loadReviewPrompt();
    assert.equal(typeof ReviewPrompt.createController, 'function', 'ReviewPrompt.createController must exist');

    const quotaErr = new Error('QuotaExceeded');

    // recordSuccess recovers after get/set failures
    const storageRecord = createDelayedMockStorageLocal({ importSuccessCount: 1 }, { delayMs: 5 });
    const ctrlRecord = ReviewPrompt.createController(storageRecord);
    storageRecord.setFailures({ set: quotaErr });
    try { await ctrlRecord.recordSuccess(); } catch (_) {}
    storageRecord.setFailures({ get: quotaErr });
    try { await ctrlRecord.recordSuccess(); } catch (_) {}
    storageRecord.clearFailures();
    await ctrlRecord.recordSuccess();
    assert.equal(storageRecord.store.importSuccessCount, 2);

    // claimShow recovers after set failure
    const storageClaim = createDelayedMockStorageLocal({ importSuccessCount: 5 }, { delayMs: 5 });
    const ctrlClaim = ReviewPrompt.createController(storageClaim);
    storageClaim.setFailures({ set: quotaErr });
    try { await ctrlClaim.claimShow(BASE_NOW); } catch (_) {}
    storageClaim.clearFailures();
    const claim = await ctrlClaim.claimShow(BASE_NOW + 10);
    assert.equal(claim.show, true);
    assert.equal(storageClaim.store.reviewPromptShownCount, 1);

    // releaseShow recovers after set failure
    storageClaim.setFailures({ set: quotaErr });
    try { await ctrlClaim.releaseShow(claim.claimedAt, claim.previousState); } catch (_) {}
    storageClaim.clearFailures();
    await ctrlClaim.releaseShow(claim.claimedAt, claim.previousState);
    assert.equal(storageClaim.store.importSuccessCount, 5);
    assert.equal(Number(storageClaim.store.reviewPromptShownCount || 0), 0);

    // markDismissed recovers after get/set failure
    const storageDismiss = createDelayedMockStorageLocal(
      { importSuccessCount: 0, reviewPromptShownCount: 1, reviewPromptAsks: 0 },
      { delayMs: 5 }
    );
    const ctrlDismiss = ReviewPrompt.createController(storageDismiss);
    storageDismiss.setFailures({ set: quotaErr });
    try { await ctrlDismiss.markDismissed(BASE_NOW); } catch (_) {}
    storageDismiss.clearFailures();
    await ctrlDismiss.markDismissed(BASE_NOW + 10);
    assert.equal(storageDismiss.store.reviewPromptAsks, 1);

    // markRated recovers after set failure
    const storageRate = createDelayedMockStorageLocal(
      { importSuccessCount: 0, reviewPromptShownCount: 1, reviewPromptAsks: 0 },
      { delayMs: 5 }
    );
    const ctrlRate = ReviewPrompt.createController(storageRate);
    storageRate.setFailures({ set: quotaErr });
    try { await ctrlRate.markRated(BASE_NOW); } catch (_) {}
    storageRate.clearFailures();
    await ctrlRate.markRated(BASE_NOW + 20);
    assert.equal(storageRate.store.reviewPromptState, 'done');
  });
});

describe('v1.4.1 centralized background.js review-prompt routing & error isolation', () => {
  const REVIEW_COMMANDS = [
    'review-prompt-record',
    'review-prompt-claim',
    'review-prompt-release',
    'review-prompt-rate',
    'review-prompt-dismiss'
  ];

  it('background.js uses ReviewPrompt.createController and routes all 5 review-prompt-* commands without auth tokens', () => {
    const bg = readText('background.js');

    assert.match(
      bg,
      /ReviewPrompt\.createController\s*\(/,
      'background.js must instantiate/use ReviewPrompt.createController(chrome.storage.local)'
    );
    assert.equal(
      /ReviewPrompt\.recordSuccess\s*\(/.test(bg),
      false,
      'background.js must route recordSuccess through the serialized controller, not unserialized ReviewPrompt.recordSuccess'
    );

    const noTokenMatch = bg.match(/const\s+noTokenCommands\s*=\s*\[([\s\S]*?)\];/);
    assert.ok(noTokenMatch, 'background.js must define noTokenCommands array');
    const noTokenBlock = noTokenMatch[1];

    for (const cmd of REVIEW_COMMANDS) {
      assert.ok(
        bg.includes(`'${cmd}'`) || bg.includes(`"${cmd}"`),
        `background.js must handle command ${cmd}`
      );
      assert.ok(
        noTokenBlock.includes(`'${cmd}'`) || noTokenBlock.includes(`"${cmd}"`),
        `background.js noTokenCommands must include ${cmd}`
      );
    }
  });

  it('popup/popup.js and app/app.js route review-prompt operations via sendMessage, release unrendered claims, and isolate errors', () => {
    for (const relPath of ['popup/popup.js', 'app/app.js']) {
      const src = readText(relPath);

      assert.equal(
        /ReviewPrompt\.recordSuccess\s*\(/.test(src),
        false,
        `${relPath} must not call unserialized ReviewPrompt.recordSuccess directly`
      );

      for (const cmd of REVIEW_COMMANDS) {
        assert.match(
          src,
          new RegExp(`sendMessage\\(\\s*\\{[^}]*cmd:\\s*['"]${cmd}['"]`),
          `${relPath} must send '${cmd}' via sendMessage`
        );
      }

      const recordFn = extractFunctionBody(src, /async function recordImportSuccess\s*\([^)]*\)\s*\{/);
      assert.equal(
        /chrome\.storage\.local\.(?:get|set|remove)/.test(recordFn),
        false,
        `${relPath} recordImportSuccess must not touch chrome.storage.local directly`
      );
      assert.match(
        recordFn,
        /\btry\s*\{[\s\S]*?\}\s*catch\b/,
        `${relPath} recordImportSuccess must wrap sendMessage in try/catch`
      );

      const maybeShowFn = extractFunctionBody(src, /async function maybeShowReviewPrompt\s*\([^)]*\)\s*\{/);
      assert.equal(
        /chrome\.storage\.local\.(?:get|set|remove)/.test(maybeShowFn),
        false,
        `${relPath} maybeShowReviewPrompt must not touch chrome.storage.local directly`
      );
      assert.match(
        maybeShowFn,
        /\btry\s*\{[\s\S]*?\}\s*catch\b/,
        `${relPath} maybeShowReviewPrompt must wrap review-prompt flow in try/catch`
      );
      assert.match(
        maybeShowFn,
        /review-prompt-claim[\s\S]*?statusDiv\.classList\.contains\(['"]success['"]\)[\s\S]*?review-prompt-release/,
        `${relPath} maybeShowReviewPrompt must release claim if statusDiv is no longer .success after claim resolves`
      );

      const rateHandler = extractFunctionBody(
        src,
        /rateBtn\.addEventListener\(\s*['"]click['"]\s*,\s*async\s*\(\)\s*=>\s*\{/
      );
      assert.match(
        rateHandler,
        /\btry\s*\{[\s\S]*?\}\s*catch\b/,
        `${relPath} rateBtn click handler must wrap sendMessage in try/catch`
      );

      const laterHandler = extractFunctionBody(
        src,
        /laterBtn\.addEventListener\(\s*['"]click['"]\s*,\s*async\s*\(\)\s*=>\s*\{/
      );
      assert.match(
        laterHandler,
        /\btry\s*\{[\s\S]*?\}\s*catch\b/,
        `${relPath} laterBtn click handler must wrap sendMessage in try/catch`
      );
    }
  });
});

describe('v1.4.1 CLI documentation safety and FR/DE locale accuracy', () => {
  it('P2: mcp-server/README.md claude/codex commands avoid unquoted < > placeholders and warn about shell history', () => {
    const readme = readText('mcp-server/README.md');

    const claudeCmdMatch = readme.match(/claude mcp add[^\n`]*/);
    assert.ok(claudeCmdMatch, 'mcp-server/README.md must include claude mcp add command');
    const claudeCmd = claudeCmdMatch[0];
    assert.equal(
      /[<>]/.test(claudeCmd),
      false,
      `claude mcp add command must not contain < or > shell redirection placeholders: ${claudeCmd}`
    );
    assert.match(
      claudeCmd,
      /NLM_BRIDGE_TOKEN=(?:"\$NLM_BRIDGE_TOKEN"|"\$\{NLM_BRIDGE_TOKEN\}"|\$NLM_BRIDGE_TOKEN)/,
      'claude mcp add command must pass NLM_BRIDGE_TOKEN via shell env var (e.g., "$NLM_BRIDGE_TOKEN")'
    );

    const codexCmdMatch = readme.match(/codex mcp add[^\n`]*/);
    assert.ok(codexCmdMatch, 'mcp-server/README.md must include codex mcp add command');
    const codexCmd = codexCmdMatch[0];
    assert.equal(
      /[<>]/.test(codexCmd),
      false,
      `codex mcp add command must not contain < or > shell redirection placeholders: ${codexCmd}`
    );
    assert.match(
      codexCmd,
      /NLM_BRIDGE_TOKEN=(?:"\$NLM_BRIDGE_TOKEN"|"\$\{NLM_BRIDGE_TOKEN\}"|\$NLM_BRIDGE_TOKEN)/,
      'codex mcp add command must pass NLM_BRIDGE_TOKEN via shell env var (e.g., "$NLM_BRIDGE_TOKEN")'
    );

    assert.match(
      readme,
      /shell history/i,
      'mcp-server/README.md must include a note warning not to paste the raw token directly in shell history'
    );
  });

  it('P3: _locales/fr/messages.json extDescription is natural FR <= 132 chars with required keywords', () => {
    const fr = readJson('_locales/fr/messages.json');
    const desc = fr.extDescription?.message || '';

    assert.ok(desc.length <= 132, `fr extDescription length (${desc.length}) must be <= 132`);
    assert.ok(desc.includes('NotebookLM'), 'fr extDescription must include NotebookLM');
    assert.ok(desc.includes('Gemini Notebook'), 'fr extDescription must include Gemini Notebook');
    assert.ok(desc.includes('MCP'), 'fr extDescription must include MCP');
    assert.equal(
      desc.includes('copiez sources et pont MCP'),
      false,
      'fr extDescription must fix awkward phrasing "copiez sources et pont MCP"'
    );
  });

  it('P3: _locales/de/messages.json mcp_dataFlowNotice mentions both agent and provider in the privacy policy clause', () => {
    const de = readJson('_locales/de/messages.json');
    const notice = de.mcp_dataFlowNotice?.message || '';

    assert.equal(
      /seiner Datenschutzrichtlinie/i.test(notice),
      false,
      'de mcp_dataFlowNotice must not say "seiner Datenschutzrichtlinie" (singular agent-only policy)'
    );
    assert.match(
      notice,
      /(?:Datenschutzrichtlinie\w*[^.!?]*Agent[^.!?]*Anbieter|Agent\w*[^.!?]*Anbieter\w*[^.!?]*Datenschutzrichtlinie)/i,
      'de mcp_dataFlowNotice policy clause must mention both Agent and Anbieter'
    );
  });
});
