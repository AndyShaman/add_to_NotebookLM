// Shared MCP Bridge Protocol, HMAC-SHA384 Crypto, and Setup Artifact Builders
// Dual-environment UMD-style export (MV3 Service Worker, Browser, Node.js)

(function (root) {
  'use strict';

  const PROTOCOL_VERSION = 1;
  const DEFAULT_PORT = 18423;
  const DEFAULT_EXTENSION_ID = 'pdkgjccfmjghjelcogecndopngnjhope';
  const MAX_TEXT_SOURCE_BYTES = 2000000;
  const MAX_URL_BATCH = 50;
  const DEFAULT_GET_SOURCE_MAX_CHARS = 100000;
  const MAX_GET_SOURCE_MAX_CHARS = 1000000;
  const MCPB_DOWNLOAD_URL =
    'https://github.com/AndyShaman/add_to_NotebookLM/releases/latest/download/add-to-notebooklm.mcpb';

  function getNodeCrypto() {
    if (typeof require === 'function') {
      try {
        return require('node:crypto');
      } catch (e) {
        return null;
      }
    }
    return null;
  }

  function randomBytes(length) {
    if (root.crypto && typeof root.crypto.getRandomValues === 'function') {
      const arr = new Uint8Array(length);
      root.crypto.getRandomValues(arr);
      return arr;
    }
    const nodeCrypto = getNodeCrypto();
    if (nodeCrypto) {
      return new Uint8Array(nodeCrypto.randomBytes(length));
    }
    throw new Error('No cryptographically secure random generator available');
  }

  function bytesToBase64(bytes) {
    if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') {
      return Buffer.from(bytes).toString('base64');
    }
    let binary = '';
    for (let i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary);
  }

  function bytesToBase64Url(bytes) {
    return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function toBase64Utf8(str) {
    const text = String(str);
    if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') {
      return Buffer.from(text, 'utf8').toString('base64');
    }
    const bytes = new TextEncoder().encode(text);
    return bytesToBase64(bytes);
  }

  function bytesToHex(bytes) {
    let hex = '';
    for (let i = 0; i < bytes.length; i++) {
      hex += bytes[i].toString(16).padStart(2, '0');
    }
    return hex;
  }

  // Generate a 384-bit (48-byte) secret token encoded as 64 base64url chars
  function generateBridgeToken() {
    return bytesToBase64Url(randomBytes(48));
  }

  // Generate a 256-bit (32-byte) random hex nonce
  function generateNonceHex() {
    return bytesToHex(randomBytes(32));
  }

  function normalizeForCanonicalJson(value) {
    if (value === null || typeof value !== 'object') {
      return value;
    }
    if (typeof value.toJSON === 'function') {
      return normalizeForCanonicalJson(value.toJSON());
    }
    if (Array.isArray(value)) {
      return value.map(item => normalizeForCanonicalJson(item));
    }
    const sorted = Object.create(null);
    const keys = Object.keys(value).sort();
    for (const key of keys) {
      if (value[key] !== undefined) {
        sorted[key] = normalizeForCanonicalJson(value[key]);
      }
    }
    return sorted;
  }

  function canonicalJson(value) {
    return JSON.stringify(normalizeForCanonicalJson(value));
  }

  async function sha256Hex(str) {
    const messageStr = String(str);
    if (root.crypto && root.crypto.subtle && typeof root.crypto.subtle.digest === 'function') {
      const msgBytes = new TextEncoder().encode(messageStr);
      const digest = await root.crypto.subtle.digest('SHA-256', msgBytes);
      return bytesToHex(new Uint8Array(digest));
    }
    const nodeCrypto = getNodeCrypto();
    if (nodeCrypto) {
      return nodeCrypto.createHash('sha256').update(messageStr, 'utf8').digest('hex');
    }
    throw new Error('No SHA-256 implementation available');
  }

  async function computeHmacSha384Hex(secret, message) {
    const secretStr = String(secret);
    const messageStr = String(message);

    if (root.crypto && root.crypto.subtle && typeof root.crypto.subtle.importKey === 'function') {
      const encoder = new TextEncoder();
      const rawKey = encoder.encode(secretStr);
      // WebCrypto rejects 0-length raw HMAC keys; RFC 2104 pads short/empty keys with 0x00 to block size (128 bytes for SHA-384)
      const keyBytes = rawKey.byteLength > 0 ? rawKey : new Uint8Array(128);
      const msgBytes = encoder.encode(messageStr);
      const cryptoKey = await root.crypto.subtle.importKey(
        'raw',
        keyBytes,
        { name: 'HMAC', hash: 'SHA-384' },
        false,
        ['sign']
      );
      const sig = await root.crypto.subtle.sign('HMAC', cryptoKey, msgBytes);
      return bytesToHex(new Uint8Array(sig));
    }

    const nodeCrypto = getNodeCrypto();
    if (nodeCrypto) {
      return nodeCrypto.createHmac('sha384', secretStr).update(messageStr, 'utf8').digest('hex');
    }

    throw new Error('No HMAC-SHA384 implementation available');
  }

  function timingSafeEqualHex(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    if (a.length === 0 || a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) {
      diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    }
    return diff === 0;
  }

  async function makeHubExtProof(token, protocolVersion, hubNonce, extNonce) {
    return computeHmacSha384Hex(
      token,
      canonicalJson(['hub_ext', protocolVersion, hubNonce, extNonce])
    );
  }

  async function makeHubProof(token, protocolVersion, hubNonce, extNonce) {
    return computeHmacSha384Hex(
      token,
      canonicalJson(['hub', protocolVersion, hubNonce, extNonce])
    );
  }

  async function makeExtProof(token, protocolVersion, sessionId, agentNonce, extNonce) {
    return computeHmacSha384Hex(
      token,
      canonicalJson(['ext', protocolVersion, sessionId, agentNonce, extNonce])
    );
  }

  async function makeAgentProof(token, protocolVersion, sessionId, agentNonce, extNonce) {
    return computeHmacSha384Hex(
      token,
      canonicalJson(['agent', protocolVersion, sessionId, agentNonce, extNonce])
    );
  }

  async function deriveSessionKey(token, sessionId, agentNonce, extNonce) {
    return computeHmacSha384Hex(
      token,
      canonicalJson(['session', sessionId, agentNonce, extNonce])
    );
  }

  async function makeReadyProof(sessionKey, sessionId, protocolVersion, allowDelete) {
    return computeHmacSha384Hex(
      sessionKey,
      canonicalJson(['ready', sessionId, protocolVersion, Boolean(allowDelete)])
    );
  }

  async function makeRpcMac(sessionKey, sessionId, seq, id, method, params) {
    return computeHmacSha384Hex(
      sessionKey,
      canonicalJson(['rpc_req', sessionId, seq, id, method, params ?? {}])
    );
  }

  async function makeRpcResponseMac(sessionKey, sessionId, resSeq, id, ok, payload) {
    return computeHmacSha384Hex(
      sessionKey,
      canonicalJson(['rpc_res', sessionId, resSeq, id, Boolean(ok), payload ?? null])
    );
  }

  function buildMcpSetupArtifacts({
    token,
    extensionId = DEFAULT_EXTENSION_ID,
    port = DEFAULT_PORT,
    os = 'mac',
    lang = 'en'
  } = {}) {
    const resolvedExtId = extensionId || DEFAULT_EXTENSION_ID;
    const numericPort = Number(port) || DEFAULT_PORT;
    const isWin = String(os || '').toLowerCase().startsWith('win');
    const isRu = String(lang || '').toLowerCase().startsWith('ru');

    const env = {
      NLM_BRIDGE_TOKEN: token || '',
      NLM_EXTENSION_ID: resolvedExtId
    };
    if (numericPort !== DEFAULT_PORT) {
      env.NLM_BRIDGE_PORT = String(numericPort);
    }

    const serverConfig = isWin
      ? { command: 'cmd', args: ['/c', 'npx', '-y', 'add-to-notebooklm-mcp'], env }
      : { command: 'npx', args: ['-y', 'add-to-notebooklm-mcp'], env };

    const configJson = JSON.stringify(
      { mcpServers: { 'add-to-notebooklm': serverConfig } },
      null,
      2
    );

    const cursorDeeplink =
      'cursor://anysphere.cursor-deeplink/mcp/install?name=add-to-notebooklm&config=' +
      encodeURIComponent(toBase64Utf8(JSON.stringify(serverConfig)));

    const vscodeDeeplink =
      'vscode:mcp/install?' +
      encodeURIComponent(JSON.stringify({ name: 'add-to-notebooklm', ...serverConfig }));

    const cmdLine = isWin
      ? 'cmd /c npx -y add-to-notebooklm-mcp'
      : 'npx -y add-to-notebooklm-mcp';
    const portSuffix = numericPort !== DEFAULT_PORT ? `, NLM_BRIDGE_PORT=${numericPort}` : '';

    const buildPrompt = secretPlaceholder => {
      if (isRu) {
        return [
          `Добавь локальный MCP-сервер "add-to-notebooklm" с командой: ${cmdLine}`,
          `Переменные окружения: NLM_BRIDGE_TOKEN=${secretPlaceholder}, NLM_EXTENSION_ID=${resolvedExtId}${portSuffix}`,
          'После сохранения вызови инструмент ping, чтобы проверить подключение к расширению Chrome.'
        ].join('\n');
      }
      return [
        `Configure a local MCP server named "add-to-notebooklm" with command: ${cmdLine}`,
        `Set environment variables: NLM_BRIDGE_TOKEN=${secretPlaceholder}, NLM_EXTENSION_ID=${resolvedExtId}${portSuffix}`,
        'After saving the config, call the ping tool to verify the connection to the Chrome extension.'
      ].join('\n');
    };

    return {
      configJson,
      cursorDeeplink,
      vscodeDeeplink,
      agentPrompt: buildPrompt(token || ''),
      agentPromptWithoutToken: buildPrompt('<PASTE_TOKEN_FROM_EXTENSION>'),
      mcpbDownloadUrl: MCPB_DOWNLOAD_URL
    };
  }

  const McpProtocol = {
    PROTOCOL_VERSION,
    DEFAULT_PORT,
    DEFAULT_EXTENSION_ID,
    MAX_TEXT_SOURCE_BYTES,
    MAX_URL_BATCH,
    DEFAULT_GET_SOURCE_MAX_CHARS,
    MAX_GET_SOURCE_MAX_CHARS,
    MCPB_DOWNLOAD_URL,
    generateBridgeToken,
    generateNonceHex,
    canonicalJson,
    sha256Hex,
    computeHmacSha384Hex,
    timingSafeEqualHex,
    makeHubExtProof,
    makeHubProof,
    makeExtProof,
    makeAgentProof,
    deriveSessionKey,
    makeReadyProof,
    makeRpcMac,
    makeRpcResponseMac,
    buildMcpSetupArtifacts
  };

  if (typeof root !== 'undefined') root.McpProtocol = McpProtocol;
  if (typeof module !== 'undefined' && module.exports) module.exports = McpProtocol;
})(typeof globalThis !== 'undefined' ? globalThis : self);
