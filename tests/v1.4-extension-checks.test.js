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

describe('v1.4 extension static, i18n, and hygiene checks', () => {
  it('_locales/en and _locales/ru are valid JSON with identical key sets', () => {
    const en = readJson('_locales/en/messages.json');
    const ru = readJson('_locales/ru/messages.json');

    const enKeys = Object.keys(en).sort();
    const ruKeys = Object.keys(ru).sort();
    assert.deepEqual(enKeys, ruKeys);
  });

  it('extName and extDescription include core keywords within CWS length limits', () => {
    for (const locale of ['en', 'ru']) {
      const messages = readJson(`_locales/${locale}/messages.json`);
      const extName = messages.extName.message;
      const extDesc = messages.extDescription.message;

      assert.match(extName, /NotebookLM/, `${locale} extName must include NotebookLM`);
      assert.match(extName, /YouTube/, `${locale} extName must include YouTube`);
      assert.match(extName, /MCP/, `${locale} extName must include MCP`);
      assert.ok(extName.length <= 45, `${locale} extName length (${extName.length}) must be <= 45`);

      assert.match(extDesc, /NotebookLM/, `${locale} extDescription must include NotebookLM`);
      assert.match(extDesc, /Gemini Notebook/, `${locale} extDescription must include Gemini Notebook`);
      assert.ok(extDesc.length <= 132, `${locale} extDescription length (${extDesc.length}) must be <= 132`);
    }
  });

  it('settings_youtubeHint does not falsely claim buttons appear directly on YouTube pages', () => {
    const en = readJson('_locales/en/messages.json');
    const ru = readJson('_locales/ru/messages.json');

    assert.equal(en.settings_youtubeHint.message.includes('buttons that appear directly on YouTube'), false);
    assert.equal(
      ru.settings_youtubeHint.message.includes('кнопки, которые появляются непосредственно на страницах YouTube'),
      false
    );
  });

  it('manifest.json is MV3 with safe permissions and restricted host_permissions', () => {
    const manifest = readJson('manifest.json');
    assert.equal(manifest.manifest_version, 3);
    assert.equal(manifest.permissions.includes('nativeMessaging'), false);
    assert.equal(manifest.host_permissions.includes('<all_urls>'), false);

    for (const host of manifest.host_permissions) {
      assert.match(host, /^https:\/\/([a-z0-9-]+\.)?(google\.com|youtube\.com)\/\*$/);
    }
  });

  it('SUPPORT.md and .github/FUNDING.yml exist with exact donation addresses', () => {
    const supportPath = path.join(ROOT, 'SUPPORT.md');
    const fundingPath = path.join(ROOT, '.github/FUNDING.yml');

    assert.equal(fs.existsSync(supportPath), true, 'SUPPORT.md must exist');
    assert.equal(fs.existsSync(fundingPath), true, '.github/FUNDING.yml must exist');

    const support = readText('SUPPORT.md');
    assert.ok(support.includes('0xBca867Ae608428ac869D4B44C875446C6137b803'));
    assert.ok(support.includes('https://yoomoney.ru/fundraise/1K60HLUIS32.260908'));

    const funding = readText('.github/FUNDING.yml');
    assert.ok(funding.includes('SUPPORT.md') || funding.includes('yoomoney.ru'));
  });

  it('CONTEXT.md contains required v1.4 glossary terms', () => {
    const context = readText('CONTEXT.md');
    for (const term of ['Gemini Notebook', 'MCP-мост', 'Highlight & Snipe', '.mcpb']) {
      assert.ok(context.includes(term), `CONTEXT.md must contain glossary term: ${term}`);
    }
  });

  it('app/app.html has Drive Sync toggle and SUPPORT.md link; onboarding preserves channel-btn-site', () => {
    const appHtml = readText('app/app.html');
    assert.ok(appHtml.includes('id="enable-sync-drive"'));
    assert.ok(appHtml.includes('SUPPORT.md'));

    const onboardingHtml = readText('app/onboarding.html');
    assert.ok(onboardingHtml.includes('SUPPORT.md'));
    assert.ok(onboardingHtml.includes('channel-btn-site'));
  });

  it('background.js fixes selectedAccount=0 bug and registers selection context menu', () => {
    const bg = readText('background.js');
    assert.equal(bg.includes('storage.selectedAccount || storage.selected_account'), false);
    assert.match(bg, /resolveSelectedAccountIndex|\?\?/);
    assert.match(bg, /contexts:\s*\[[^\]]*['"]selection['"]/);
  });
});
