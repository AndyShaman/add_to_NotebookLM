const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

function readText(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

function readJson(relPath) {
  return JSON.parse(readText(relPath));
}

describe('v1.4 MCP extension manifest, UI, locales, package, and background checks', () => {
  it('manifest.json is v1.4.x with alarms, minimum_chrome_version 120, no nativeMessaging/downloads, and strict host_permissions', () => {
    const manifest = readJson('manifest.json');

    assert.match(manifest.version, /^1\.4\.\d+$/);
    assert.equal(manifest.minimum_chrome_version, '120');
    assert.ok(Array.isArray(manifest.permissions));
    assert.equal(manifest.permissions.includes('alarms'), true);
    assert.equal(manifest.permissions.includes('nativeMessaging'), false);
    assert.equal(manifest.permissions.includes('downloads'), false);

    assert.ok(Array.isArray(manifest.host_permissions));
    assert.equal(manifest.host_permissions.includes('<all_urls>'), false);
    for (const host of manifest.host_permissions) {
      assert.equal(host.includes('127.0.0.1'), false);
      assert.match(host, /^https:\/\/([a-z0-9-]+\.)?(google\.com|youtube\.com)\/\*$/);
    }
  });

  it('app/app.html contains MCP tab, default-off toggles, status, token/prompt controls, deeplinks, and .mcpb link', () => {
    const html = readText('app/app.html');

    assert.ok(/data-tab=["']mcp["']/.test(html), 'Expected MCP tab button (data-tab="mcp") in app/app.html');
    assert.ok(/id=["']mcp-panel["']/.test(html), 'Expected #mcp-panel in app/app.html');

    for (const toggleId of ['mcp-enabled', 'mcp-allow-delete']) {
      const tagMatch = html.match(new RegExp(`<[^>]*id=["']${toggleId}["'][^>]*>`, 'i'));
      assert.ok(tagMatch, `Expected element #${toggleId} in app/app.html`);
      assert.equal(
        /\bchecked\b|aria-checked=["']true["']|\bactive\b/i.test(tagMatch[0]),
        false,
        `#${toggleId} must NOT be enabled/checked by default`
      );
    }

    for (const requiredId of [
      'mcp-status',
      'mcp-copy-prompt-btn',
      'mcp-copy-token-btn',
      'mcp-rotate-token-btn'
    ]) {
      assert.ok(new RegExp(`id=["']${requiredId}["']`).test(html), `Missing #${requiredId} in app/app.html`);
    }

    assert.ok(html.includes('add-to-notebooklm.mcpb'), 'Expected add-to-notebooklm.mcpb download link');
    assert.ok(html.includes('npx -y add-to-notebooklm-mcp'), 'Expected npx -y add-to-notebooklm-mcp command');
    assert.ok(/cursor/i.test(html), 'Expected Cursor deeplink control in app/app.html');
    assert.ok(/vs\s*code|vscode/i.test(html), 'Expected VS Code deeplink control in app/app.html');
  });

  it('_locales/en and _locales/ru have identical key sets and include non-empty mcp_* keys', () => {
    const en = readJson('_locales/en/messages.json');
    const ru = readJson('_locales/ru/messages.json');

    const enKeys = Object.keys(en).sort();
    const ruKeys = Object.keys(ru).sort();
    assert.deepEqual(enKeys, ruKeys);

    const mcpKeys = enKeys.filter(k => k.startsWith('mcp_'));
    assert.ok(mcpKeys.length > 0, 'Expected mcp_* keys in _locales/*/messages.json');
    for (const key of mcpKeys) {
      assert.ok(typeof en[key]?.message === 'string' && en[key].message.length > 0, `Empty en.${key}`);
      assert.ok(typeof ru[key]?.message === 'string' && ru[key].message.length > 0, `Empty ru.${key}`);
    }
  });

  it('mcp-server/package.json exists with MIT license, v1.4.0, bin entry, and zero runtime dependencies', () => {
    const pkgPath = path.join(ROOT, 'mcp-server/package.json');
    assert.equal(fs.existsSync(pkgPath), true, 'mcp-server/package.json must exist');

    const pkg = readJson('mcp-server/package.json');
    assert.equal(pkg.name, 'add-to-notebooklm-mcp');
    assert.equal(pkg.version, '1.4.0');
    assert.equal(pkg.license, 'MIT');
    assert.ok(
      typeof pkg.bin?.['add-to-notebooklm-mcp'] === 'string' && pkg.bin['add-to-notebooklm-mcp'].length > 0,
      'bin["add-to-notebooklm-mcp"] must exist'
    );
    assert.equal(Object.keys(pkg.dependencies || {}).length, 0, 'Zero runtime dependencies required');
  });

  it('mcp-server/scripts/build-mcpb.mjs exists and privacy-policy.html discloses local-only 127.0.0.1 MCP bridge', () => {
    const buildScriptPath = path.join(ROOT, 'mcp-server/scripts/build-mcpb.mjs');
    assert.equal(fs.existsSync(buildScriptPath), true, 'mcp-server/scripts/build-mcpb.mjs must exist');

    const privacy = readText('privacy-policy.html');
    assert.ok(privacy.includes('127.0.0.1'), 'privacy-policy.html must disclose local-only 127.0.0.1 MCP bridge');
    assert.match(privacy, /\bMCP\b/, 'privacy-policy.html must mention MCP bridge');
  });

  it('background.js imports MCP modules, registers onStartup/onAlarm, and scopes add_tab_pdf to last-focused active tab', () => {
    const bg = readText('background.js');

    assert.ok(bg.includes('lib/mcp-protocol.js'), 'background.js must import lib/mcp-protocol.js');
    assert.ok(bg.includes('lib/mcp-bridge-client.js'), 'background.js must import lib/mcp-bridge-client.js');
    assert.ok(bg.includes('chrome.runtime.onStartup'), 'background.js must listen to chrome.runtime.onStartup');
    assert.ok(bg.includes('chrome.alarms.onAlarm'), 'background.js must listen to chrome.alarms.onAlarm');
    assert.ok(bg.includes('add_tab_pdf'), 'background.js must implement add_tab_pdf handler');
    assert.ok(
      bg.includes('chrome.windows.getLastFocused'),
      'add_tab_pdf must target active tab via chrome.windows.getLastFocused'
    );
  });
});
