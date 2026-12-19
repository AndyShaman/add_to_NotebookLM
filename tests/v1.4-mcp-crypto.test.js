const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const McpProtocol = require('../lib/mcp-protocol.js');
const ServerProtocol = require('../mcp-server/lib/protocol.js');

describe('v1.4 MCP crypto, validation, and setup artifacts', () => {
  it('generateBridgeToken returns distinct 64-char base64url strings (384-bit entropy)', () => {
    const t1 = McpProtocol.generateBridgeToken();
    const t2 = McpProtocol.generateBridgeToken();

    assert.match(t1, /^[A-Za-z0-9_-]{64}$/);
    assert.match(t2, /^[A-Za-z0-9_-]{64}$/);
    assert.notEqual(t1, t2);
  });

  it('HMAC-SHA384 primitives produce identical 96-hex-char outputs across browser and server', async () => {
    const token = McpProtocol.generateBridgeToken();

    const extHmac = await McpProtocol.computeHmacSha384Hex(token, 'hello');
    const srvHmac = await ServerProtocol.computeHmacSha384Hex(token, 'hello');
    assert.equal(extHmac, srvHmac);
    assert.match(extHmac, /^[0-9a-f]{96}$/);

    const hubExtProofClient = await McpProtocol.makeHubExtProof(token, 1, 'hubNonce-1', 'extNonce-1');
    const hubExtProofServer = ServerProtocol.makeHubExtProof(token, 1, 'hubNonce-1', 'extNonce-1');
    assert.equal(hubExtProofClient, hubExtProofServer);
    assert.match(hubExtProofClient, /^[0-9a-f]{96}$/);

    const hubProofClient = await McpProtocol.makeHubProof(token, 1, 'hubNonce-1', 'extNonce-1');
    const hubProofServer = ServerProtocol.makeHubProof(token, 1, 'hubNonce-1', 'extNonce-1');
    assert.equal(hubProofClient, hubProofServer);
    assert.match(hubProofClient, /^[0-9a-f]{96}$/);
    assert.notEqual(hubExtProofClient, hubProofClient);

    const extProofClient = await McpProtocol.makeExtProof(token, 1, 'sess-1', 'agentNonce-1', 'extNonce-1');
    const extProofServer = await ServerProtocol.makeExtProof(token, 1, 'sess-1', 'agentNonce-1', 'extNonce-1');
    assert.equal(extProofClient, extProofServer);
    assert.match(extProofClient, /^[0-9a-f]{96}$/);

    const agentProofClient = await McpProtocol.makeAgentProof(token, 1, 'sess-1', 'agentNonce-1', 'extNonce-1');
    const agentProofServer = await ServerProtocol.makeAgentProof(token, 1, 'sess-1', 'agentNonce-1', 'extNonce-1');
    assert.equal(agentProofClient, agentProofServer);
    assert.match(agentProofClient, /^[0-9a-f]{96}$/);
    assert.notEqual(extProofClient, agentProofClient);

    const sessionKeyClient = await McpProtocol.deriveSessionKey(token, 'sess-1', 'agentNonce-1', 'extNonce-1');
    const sessionKeyServer = await ServerProtocol.deriveSessionKey(token, 'sess-1', 'agentNonce-1', 'extNonce-1');
    assert.equal(sessionKeyClient, sessionKeyServer);
    assert.match(sessionKeyClient, /^[0-9a-f]{96}$/);
    assert.notEqual(sessionKeyClient, extProofClient);

    const macClient = await McpProtocol.makeRpcMac(sessionKeyClient, 'sess-1', 1, 'req-1', 'ask_notebook', {
      b: 2,
      a: 1
    });
    const macServer = await ServerProtocol.makeRpcMac(sessionKeyServer, 'sess-1', 1, 'req-1', 'ask_notebook', {
      a: 1,
      b: 2
    });
    assert.equal(macClient, macServer);
    assert.match(macClient, /^[0-9a-f]{96}$/);
  });

  it('canonicalJson sorts object keys deterministically while preserving array order', () => {
    const input = { b: 2, a: 1, nested: { y: true, x: [3, 1] } };
    const expected = '{"a":1,"b":2,"nested":{"x":[3,1],"y":true}}';

    assert.equal(McpProtocol.canonicalJson(input), expected);
    assert.equal(ServerProtocol.canonicalJson(input), expected);
  });

  it('timingSafeEqualHex checks equality in constant time and rejects mismatched lengths or chars', () => {
    const a = 'a'.repeat(96);
    const b = `${'a'.repeat(95)}b`;

    for (const impl of [McpProtocol, ServerProtocol]) {
      assert.equal(impl.timingSafeEqualHex(a, a), true);
      assert.equal(impl.timingSafeEqualHex(a, b), false);
      assert.equal(impl.timingSafeEqualHex(a, a.slice(0, -2)), false);
      assert.equal(impl.timingSafeEqualHex('', ''), false);
    }
  });

  describe('ServerProtocol.validateToolParams', () => {
    it('rejects add_text_source payloads larger than 2 MB with PAYLOAD_TOO_LARGE', () => {
      const err = ServerProtocol.validateToolParams('add_text_source', {
        notebookId: 'nb-1',
        title: 'Big note',
        text: 'a'.repeat(2 * 1024 * 1024 + 1)
      });

      assert.ok(err);
      assert.equal(err.code, 'PAYLOAD_TOO_LARGE');
    });

    it('rejects add_url_source with > 50 URLs or non-http(s) URLs with INVALID_PARAMS', () => {
      const tooMany = Array.from({ length: 51 }, (_, i) => `https://example.com/page-${i}`);
      const errCount = ServerProtocol.validateToolParams('add_url_source', {
        notebookId: 'nb-1',
        urls: tooMany
      });
      assert.ok(errCount);
      assert.equal(errCount.code, 'INVALID_PARAMS');

      for (const badUrl of ['file:///etc/passwd', 'javascript:alert(1)']) {
        const errScheme = ServerProtocol.validateToolParams('add_url_source', {
          notebookId: 'nb-1',
          urls: [badUrl]
        });
        assert.ok(errScheme, `Expected ${badUrl} to be rejected`);
        assert.equal(errScheme.code, 'INVALID_PARAMS');
      }
    });

    it('forbids tabId in add_tab_pdf schema and rejects or strips tabId param', () => {
      const defs = ServerProtocol.TOOL_DEFINITIONS;
      const addTabPdfDef = Array.isArray(defs)
        ? defs.find(tool => tool.name === 'add_tab_pdf')
        : defs.add_tab_pdf;

      assert.ok(addTabPdfDef, 'TOOL_DEFINITIONS must include add_tab_pdf');
      assert.equal(Object.hasOwn(addTabPdfDef.inputSchema?.properties || {}, 'tabId'), false);

      const params = { notebookId: 'nb-1', tabId: 42 };
      const err = ServerProtocol.validateToolParams('add_tab_pdf', params);
      if (err) {
        assert.equal(err.code, 'INVALID_PARAMS');
      } else {
        assert.equal(params.tabId, undefined);
      }
    });

    it('accepts valid get_sources, ask_notebook, and delete_sources params', () => {
      assert.equal(ServerProtocol.validateToolParams('get_sources', { notebookId: 'nb-1' }), null);
      assert.equal(
        ServerProtocol.validateToolParams('ask_notebook', {
          notebookId: 'nb-1',
          question: 'What are the key takeaways?'
        }),
        null
      );
      assert.equal(
        ServerProtocol.validateToolParams('delete_sources', {
          notebookId: 'nb-1',
          sourceIds: ['src-1', 'src-2']
        }),
        null
      );
    });
  });

  describe('McpProtocol.buildMcpSetupArtifacts', () => {
    function parseServerConfig(configJson) {
      const parsed = typeof configJson === 'string' ? JSON.parse(configJson) : configJson;
      return parsed.mcpServers?.['add-to-notebooklm'] || parsed;
    }

    it('builds OS-aware configJson, Cursor deeplink, and VS Code deeplink on mac/linux and win', () => {
      const token = McpProtocol.generateBridgeToken();
      const extensionId = 'pdkgjccfmjghjelcogecndopngnjhope';

      for (const os of ['mac', 'linux']) {
        const artifacts = McpProtocol.buildMcpSetupArtifacts({
          token,
          extensionId,
          port: 18423,
          os,
          lang: 'en'
        });
        const cfg = parseServerConfig(artifacts.configJson);

        assert.equal(cfg.command, 'npx');
        assert.deepEqual(cfg.args, ['-y', 'add-to-notebooklm-mcp']);
        assert.equal(cfg.env.NLM_BRIDGE_TOKEN, token);
        assert.equal(cfg.env.NLM_EXTENSION_ID, extensionId);
        assert.equal(Object.hasOwn(cfg.env, 'NLM_BRIDGE_PORT'), false);

        const cursorPrefix = 'cursor://anysphere.cursor-deeplink/mcp/install?name=add-to-notebooklm&config=';
        assert.ok(artifacts.cursorDeeplink.startsWith(cursorPrefix));
        const cursorB64 = decodeURIComponent(artifacts.cursorDeeplink.slice(cursorPrefix.length));
        const cursorDecoded = JSON.parse(Buffer.from(cursorB64, 'base64').toString('utf8'));
        assert.deepEqual(cursorDecoded, cfg);

        const vscodePrefix = 'vscode:mcp/install?';
        assert.ok(artifacts.vscodeDeeplink.startsWith(vscodePrefix));
        const vscodeDecoded = JSON.parse(decodeURIComponent(artifacts.vscodeDeeplink.slice(vscodePrefix.length)));
        assert.equal(vscodeDecoded.name, 'add-to-notebooklm');
        assert.equal(vscodeDecoded.command, cfg.command);
        assert.deepEqual(vscodeDecoded.args, cfg.args);
        assert.deepEqual(vscodeDecoded.env, cfg.env);
      }

      const winArtifacts = McpProtocol.buildMcpSetupArtifacts({
        token,
        extensionId,
        port: 19000,
        os: 'win',
        lang: 'en'
      });
      const winCfg = parseServerConfig(winArtifacts.configJson);
      assert.equal(winCfg.command, 'cmd');
      assert.deepEqual(winCfg.args, ['/c', 'npx', '-y', 'add-to-notebooklm-mcp']);
      assert.equal(winCfg.env.NLM_BRIDGE_TOKEN, token);
      assert.equal(winCfg.env.NLM_EXTENSION_ID, extensionId);
      assert.equal(winCfg.env.NLM_BRIDGE_PORT, '19000');
    });

    it('builds EN/RU agent prompts, token-redacted prompt, and GitHub Releases .mcpb URL', () => {
      const token = McpProtocol.generateBridgeToken();
      const extensionId = 'pdkgjccfmjghjelcogecndopngnjhope';

      for (const lang of ['en', 'ru']) {
        const artifacts = McpProtocol.buildMcpSetupArtifacts({
          token,
          extensionId,
          port: 18423,
          os: 'mac',
          lang
        });

        assert.ok(artifacts.agentPrompt.includes('npx -y add-to-notebooklm-mcp'));
        assert.ok(artifacts.agentPrompt.includes('ping'));
        assert.ok(artifacts.agentPrompt.includes(token));
        assert.ok(artifacts.agentPrompt.includes(extensionId));

        assert.ok(artifacts.agentPromptWithoutToken.includes('npx -y add-to-notebooklm-mcp'));
        assert.equal(artifacts.agentPromptWithoutToken.includes(token), false);
        assert.equal(
          artifacts.mcpbDownloadUrl,
          'https://github.com/AndyShaman/add_to_NotebookLM/releases/latest/download/add-to-notebooklm.mcpb'
        );
      }
    });
  });
});
