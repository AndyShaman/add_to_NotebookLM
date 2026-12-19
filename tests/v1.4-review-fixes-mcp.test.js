const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { EventEmitter } = require('node:events');
const vm = require('node:vm');

const McpProtocol = require('../lib/mcp-protocol.js');
const McpBridgeClient = require('../lib/mcp-bridge-client.js');
const ServerProtocol = require('../mcp-server/lib/protocol.js');
const WsFraming = require('../mcp-server/lib/ws-framing.js');
const BridgeNode = require('../mcp-server/lib/bridge-node.js');
const McpStdioServer = require('../mcp-server/lib/mcp-stdio.js');

const ROOT = path.resolve(__dirname, '..');
const TEST_EXT_ID = 'testextid123';

function readText(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

function readJson(relPath) {
  return JSON.parse(readText(relPath));
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(err => (err ? reject(err) : resolve(port)));
    });
  });
}

function waitForCondition(fn, { timeoutMs = 3000, intervalMs = 15, label = 'condition' } = {}) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      try {
        const val = fn();
        if (val) {
          resolve(val);
          return;
        }
      } catch (err) {
        reject(err);
        return;
      }
      if (Date.now() - start >= timeoutMs) {
        reject(new Error(`Timed out waiting for ${label}`));
        return;
      }
      const timer = setTimeout(tick, intervalMs);
      if (typeof timer.unref === 'function') timer.unref();
    };
    tick();
  });
}

function withTimeout(promise, ms, label = 'operation') {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms waiting for ${label}`)), ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

function createMockWebSocketFactory({ autoOpen = true, emitCloseOnClose = true } = {}) {
  const sent = [];
  const instances = [];

  function createWs(url) {
    const target = new EventTarget();
    const ws = {
      url,
      readyState: 0,
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
      dispatchEvent: target.dispatchEvent.bind(target),
      send(data) {
        sent.push(JSON.parse(String(data)));
      },
      close(code = 1000, reason = '') {
        if (ws.readyState >= 2) return;
        ws.readyState = 3;
        if (emitCloseOnClose) {
          const ev = new Event('close');
          ev.code = code;
          ev.reason = reason;
          target.dispatchEvent(ev);
        }
      },
      _open() {
        ws.readyState = 1;
        target.dispatchEvent(new Event('open'));
      },
      _receive(obj) {
        const ev = new MessageEvent('message', { data: JSON.stringify(obj) });
        target.dispatchEvent(ev);
      }
    };
    instances.push(ws);
    if (autoOpen) {
      queueMicrotask(() => ws._open());
    }
    return ws;
  }

  return { createWs, sent, instances };
}

async function authenticateMockClient(client, ws, sent, token, sessionId = 'sess-1') {
  const agentNonce = ServerProtocol.generateNonceHex();
  const baseIdx = sent.length;
  ws._receive({
    type: 'e2e_hello',
    sessionId,
    protocolVersion: ServerProtocol.PROTOCOL_VERSION,
    agentNonce
  });

  const challenge = await waitForCondition(
    () => sent.slice(baseIdx).find(m => m.type === 'e2e_challenge' && m.sessionId === sessionId),
    { label: 'e2e_challenge' }
  );

  const agentProof = ServerProtocol.makeAgentProof(
    token,
    ServerProtocol.PROTOCOL_VERSION,
    sessionId,
    agentNonce,
    challenge.extNonce
  );
  const sessionKey = ServerProtocol.deriveSessionKey(
    token,
    sessionId,
    agentNonce,
    challenge.extNonce
  );

  const readyIdx = sent.length;
  ws._receive({ type: 'e2e_verify', sessionId, agentProof });
  const ready = await waitForCondition(
    () => sent.slice(readyIdx).find(m => m.type === 'e2e_ready' && m.sessionId === sessionId),
    { label: 'e2e_ready' }
  );

  return { sessionId, agentNonce, extNonce: challenge.extNonce, sessionKey, ready };
}

function loadBackgroundInVm({ storageLocal = {}, tabsGetImpl, printToPdfImpl, addPdfSourceImpl, rpcImpl } = {}) {
  const code = readText('background.js');
  const localData = { mcpEnabled: false, mcpAllowDelete: false, ...storageLocal };

  const sandbox = {
    console: { log() {}, error() {}, warn() {}, info() {} },
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    AbortController,
    crypto: globalThis.crypto,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    fetch: async () => {
      throw new Error('Unexpected fetch in test');
    },
    importScripts: (...relPaths) => {
      for (const rel of relPaths) {
        const modCode = readText(rel);
        vm.runInContext(modCode, sandbox, { filename: rel });
      }
    },
    chrome: {
      runtime: {
        id: TEST_EXT_ID,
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
          get: async keys => {
            if (typeof storageLocal._onGet === 'function') {
              return await storageLocal._onGet(keys);
            }
            if (Array.isArray(keys)) {
              const out = {};
              for (const k of keys) {
                if (Object.hasOwn(localData, k)) out[k] = localData[k];
              }
              return out;
            }
            return { ...localData };
          },
          set: async obj => Object.assign(localData, obj),
          remove: async () => {}
        },
        session: {
          get: async () => ({}),
          set: async () => {},
          remove: async () => {}
        }
      },
      windows: {
        getLastFocused: async () => ({ id: 10 })
      },
      tabs: {
        query: async () => [{ id: 42, url: 'https://example.com/article', title: 'Article' }],
        get: tabsGetImpl || (async tabId => ({ id: tabId, url: 'https://example.com/article', title: 'Article' }))
      },
      debugger: {
        attach: async () => {},
        detach: async () => {},
        sendCommand: printToPdfImpl || (async () => ({ data: 'JVBERi0xLjQK' }))
      }
    }
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;

  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'background.js' });
  sandbox.mcpHandlers = vm.runInContext('mcpHandlers', sandbox);

  // Override network/API dependencies deterministically inside the VM
  vm.runInContext(
    `
    NotebookLMAPI.getTokens = async () => ({ at: 'test-at', bl: 'test-bl', authuser: 0 });
    `,
    sandbox
  );
  if (addPdfSourceImpl) {
    sandbox.__testAddPdfSource = addPdfSourceImpl;
    vm.runInContext('NotebookLMAPI.addPdfSource = __testAddPdfSource;', sandbox);
  }
  if (rpcImpl) {
    sandbox.__testRpc = rpcImpl;
    vm.runInContext('NotebookLMAPI.rpc = __testRpc;', sandbox);
  }

  return sandbox;
}

describe('v1.4 Round 1 review regression tests — MCP bridge', () => {
  describe('F1: Signed rpc_response + monotonic resSeq', () => {
    it('makeRpcResponseMac exists on McpProtocol and ServerProtocol with identical 96-hex-char outputs', async () => {
      assert.equal(typeof McpProtocol.makeRpcResponseMac, 'function');
      assert.equal(typeof ServerProtocol.makeRpcResponseMac, 'function');

      const key = 'a'.repeat(96);
      const browserOk = await McpProtocol.makeRpcResponseMac(key, 'sess-1', 1, 'id-1', true, { pong: true });
      const serverOk = ServerProtocol.makeRpcResponseMac(key, 'sess-1', 1, 'id-1', true, { pong: true });
      assert.match(browserOk, /^[0-9a-f]{96}$/);
      assert.equal(browserOk, serverOk);

      const browserErr = await McpProtocol.makeRpcResponseMac(key, 'sess-1', 2, 'id-2', false, {
        code: 'ERR',
        message: 'fail'
      });
      const serverErr = ServerProtocol.makeRpcResponseMac(key, 'sess-1', 2, 'id-2', false, {
        code: 'ERR',
        message: 'fail'
      });
      assert.match(browserErr, /^[0-9a-f]{96}$/);
      assert.equal(browserErr, serverErr);
      assert.notEqual(browserOk, browserErr);
    });

    it('AgentSession rejects forged rpc_response without valid mac and rejects replayed resSeq', async t => {
      const token = 'test-secret-token';
      const sent = [];
      const bridge = new BridgeNode({ token, coldStartWaitMs: 1000 });
      const session = bridge.localSession;
      t.after(() => session.onShutdown());

      session.sendRaw = msg => {
        sent.push(msg);
        return true;
      };
      session.onExtensionOnline();

      // Call 1: forged rpc_response without mac/resSeq
      const call1 = session.call('ping', {});
      const hello1 = await waitForCondition(() => sent.find(m => m.type === 'e2e_hello'), {
        label: 'e2e_hello'
      });

      const extNonce = ServerProtocol.generateNonceHex();
      const extProof = ServerProtocol.makeExtProof(
        token,
        ServerProtocol.PROTOCOL_VERSION,
        hello1.sessionId,
        hello1.agentNonce,
        extNonce
      );
      session.handleMessage({
        type: 'e2e_challenge',
        sessionId: hello1.sessionId,
        protocolVersion: ServerProtocol.PROTOCOL_VERSION,
        extNonce,
        extProof
      });

      await waitForCondition(() => sent.find(m => m.type === 'e2e_verify'), { label: 'e2e_verify' });
      const readyMsg = {
        type: 'e2e_ready',
        sessionId: hello1.sessionId,
        protocolVersion: ServerProtocol.PROTOCOL_VERSION,
        allowDelete: false
      };
      if (typeof ServerProtocol.makeReadyProof === 'function') {
        readyMsg.readyProof = ServerProtocol.makeReadyProof(
          session.sessionKey,
          hello1.sessionId,
          ServerProtocol.PROTOCOL_VERSION,
          false
        );
      }
      session.handleMessage(readyMsg);

      const req1 = await waitForCondition(() => sent.find(m => m.type === 'rpc_request'), {
        label: 'rpc_request 1'
      });

      // Inject unsigned/forged rpc_response
      session.handleMessage({
        type: 'rpc_response',
        sessionId: hello1.sessionId,
        id: req1.id,
        ok: true,
        result: { forged: true }
      });

      await assert.rejects(
        withTimeout(call1, 1000, 'forged rpc_response rejection'),
        err => err.code === 'AUTH_FAILED' || err.code === 'REPLAY_REJECTED'
      );

      // Call 2 & 3: test replayed resSeq (requires authenticated session and makeRpcResponseMac)
      assert.equal(typeof ServerProtocol.makeRpcResponseMac, 'function');

      // Re-authenticate if AUTH_FAILED reset the session
      if (session.authState !== 'ready') {
        const sentOffset = sent.length;
        const call2 = session.call('ping', {});
        const hello2 = await waitForCondition(
          () => sent.slice(sentOffset).find(m => m.type === 'e2e_hello'),
          { label: 'e2e_hello 2' }
        );
        const extNonce2 = ServerProtocol.generateNonceHex();
        session.handleMessage({
          type: 'e2e_challenge',
          sessionId: hello2.sessionId,
          protocolVersion: ServerProtocol.PROTOCOL_VERSION,
          extNonce: extNonce2,
          extProof: ServerProtocol.makeExtProof(
            token,
            ServerProtocol.PROTOCOL_VERSION,
            hello2.sessionId,
            hello2.agentNonce,
            extNonce2
          )
        });
        await waitForCondition(() => sent.slice(sentOffset).find(m => m.type === 'e2e_verify'), {
          label: 'e2e_verify 2'
        });
        session.handleMessage({
          type: 'e2e_ready',
          sessionId: hello2.sessionId,
          protocolVersion: ServerProtocol.PROTOCOL_VERSION,
          allowDelete: false,
          readyProof: ServerProtocol.makeReadyProof(
            session.sessionKey,
            hello2.sessionId,
            ServerProtocol.PROTOCOL_VERSION,
            false
          )
        });
        const req2 = await waitForCondition(
          () => sent.slice(sentOffset).find(m => m.type === 'rpc_request'),
          { label: 'rpc_request 2' }
        );
        const resPayload2 = { ok: true };
        session.handleMessage({
          type: 'rpc_response',
          sessionId: hello2.sessionId,
          id: req2.id,
          resSeq: 1,
          ok: true,
          result: resPayload2,
          mac: ServerProtocol.makeRpcResponseMac(
            session.sessionKey,
            hello2.sessionId,
            1,
            req2.id,
            true,
            resPayload2
          )
        });
        assert.deepEqual(await call2, resPayload2);

        const sentOffset3 = sent.length;
        const call3 = session.call('ping', {});
        const req3 = await waitForCondition(
          () => sent.slice(sentOffset3).find(m => m.type === 'rpc_request'),
          { label: 'rpc_request 3' }
        );
        // Replay resSeq: 1
        session.handleMessage({
          type: 'rpc_response',
          sessionId: hello2.sessionId,
          id: req3.id,
          resSeq: 1,
          ok: true,
          result: { replayed: true },
          mac: ServerProtocol.makeRpcResponseMac(
            session.sessionKey,
            hello2.sessionId,
            1,
            req3.id,
            true,
            { replayed: true }
          )
        });
        await assert.rejects(
          withTimeout(call3, 1000, 'replayed resSeq rejection'),
          err => err.code === 'REPLAY_REJECTED' || err.code === 'AUTH_FAILED'
        );
      }
    });

    it('McpBridgeClient signs every rpc_response with strictly increasing resSeq and valid MAC', async t => {
      const token = 'bridge-secret-token';
      const { createWs, sent, instances } = createMockWebSocketFactory();
      const client = new McpBridgeClient({
        token,
        createWebSocket: createWs,
        pingIntervalMs: 0,
        handlers: {
          ping: async () => ({ pong: true })
        }
      });
      t.after(() => client.disconnect());

      await client.connect();
      const ws = instances[0];
      const { sessionId, sessionKey } = await authenticateMockClient(client, ws, sent, token, 'sess-mac');

      for (const seq of [1, 2]) {
        const id = `req-${seq}`;
        const mac = await McpProtocol.makeRpcMac(sessionKey, sessionId, seq, id, 'ping', {});
        const baseIdx = sent.length;
        ws._receive({ type: 'rpc_request', sessionId, id, seq, method: 'ping', params: {}, mac });
        const resp = await waitForCondition(
          () => sent.slice(baseIdx).find(m => m.type === 'rpc_response' && m.id === id),
          { label: `rpc_response ${seq}` }
        );

        assert.equal(resp.resSeq, seq);
        assert.equal(typeof McpProtocol.makeRpcResponseMac, 'function');
        const expectedMac = await McpProtocol.makeRpcResponseMac(
          sessionKey,
          sessionId,
          seq,
          id,
          true,
          resp.result ?? null
        );
        assert.equal(resp.mac, expectedMac);
      }
    });
  });

  describe('F5: e2e_ready authentication + HUB sessionId ownership lock', () => {
    it('makeReadyProof exists on McpProtocol and ServerProtocol and produces identical outputs', async () => {
      assert.equal(typeof McpProtocol.makeReadyProof, 'function');
      assert.equal(typeof ServerProtocol.makeReadyProof, 'function');

      const key = 'b'.repeat(96);
      const browserProof = await McpProtocol.makeReadyProof(key, 'sess-ready', 1, false);
      const serverProof = ServerProtocol.makeReadyProof(key, 'sess-ready', 1, false);
      assert.match(browserProof, /^[0-9a-f]{96}$/);
      assert.equal(browserProof, serverProof);

      const allowTrueProof = ServerProtocol.makeReadyProof(key, 'sess-ready', 1, true);
      assert.notEqual(serverProof, allowTrueProof);
    });

    it('AgentSession rejects forged e2e_ready when sessionKey is empty or readyProof is missing/wrong', async t => {
      const token = 'secret-f5';
      const sent = [];
      const bridge = new BridgeNode({ token, coldStartWaitMs: 1000 });
      const session = bridge.localSession;
      t.after(() => session.onShutdown());

      session.sendRaw = msg => {
        sent.push(msg);
        return true;
      };
      session.onExtensionOnline();

      // Case 1: e2e_ready before e2e_challenge (empty sessionKey)
      const p1 = session.ensureAuthenticated();
      const hello1 = await waitForCondition(() => sent.find(m => m.type === 'e2e_hello'), {
        label: 'e2e_hello empty key'
      });
      session.handleMessage({
        type: 'e2e_ready',
        sessionId: hello1.sessionId,
        protocolVersion: ServerProtocol.PROTOCOL_VERSION,
        allowDelete: false
      });
      await assert.rejects(withTimeout(p1, 1000, 'forged e2e_ready with empty sessionKey'), err => {
        assert.equal(err.code, 'AUTH_FAILED');
        return true;
      });

      // Case 2: e2e_ready after valid challenge, but wrong readyProof
      const sentIdx = sent.length;
      const p2 = session.ensureAuthenticated();
      const hello2 = await waitForCondition(
        () => sent.slice(sentIdx).find(m => m.type === 'e2e_hello'),
        { label: 'e2e_hello wrong proof' }
      );
      const extNonce = ServerProtocol.generateNonceHex();
      session.handleMessage({
        type: 'e2e_challenge',
        sessionId: hello2.sessionId,
        protocolVersion: ServerProtocol.PROTOCOL_VERSION,
        extNonce,
        extProof: ServerProtocol.makeExtProof(
          token,
          ServerProtocol.PROTOCOL_VERSION,
          hello2.sessionId,
          hello2.agentNonce,
          extNonce
        )
      });
      await waitForCondition(() => sent.slice(sentIdx).find(m => m.type === 'e2e_verify'), {
        label: 'e2e_verify wrong proof'
      });
      session.handleMessage({
        type: 'e2e_ready',
        sessionId: hello2.sessionId,
        protocolVersion: ServerProtocol.PROTOCOL_VERSION,
        allowDelete: false,
        readyProof: '0'.repeat(96)
      });
      await assert.rejects(withTimeout(p2, 1000, 'forged e2e_ready with wrong readyProof'), err => {
        assert.equal(err.code, 'AUTH_FAILED');
        return true;
      });
    });

    it('HUB prevents a PEER from hijacking another PEER or HUB sessionId', async t => {
      const port = await getFreePort();
      const hub = new BridgeNode({
        token: 'hub-lock-token',
        extensionId: TEST_EXT_ID,
        port,
        coldStartWaitMs: 1000
      });
      const extReceived = [];
      let extWs;
      let peer1Ws;
      let peer2Ws;

      t.after(async () => {
        if (peer1Ws) peer1Ws.terminate();
        if (peer2Ws) peer2Ws.terminate();
        if (extWs) extWs.terminate();
        await hub.stop();
      });

      await hub.start();

      extWs = await WsFraming.connectWsClient({
        port,
        path: '/extension',
        headers: { Origin: `chrome-extension://${TEST_EXT_ID}` }
      });
      extWs.on('message', raw => {
        const msg = JSON.parse(String(raw));
        extReceived.push(msg);
        if (msg.type === 'hub_hello' && msg.hubNonce) {
          const extNonce = ServerProtocol.generateNonceHex();
          const extProof = ServerProtocol.makeHubExtProof('hub-lock-token', 1, msg.hubNonce, extNonce);
          extWs.sendJson({ type: 'ext_auth', protocolVersion: 1, extNonce, extProof });
        }
      });

      await waitForCondition(() => hub.activeExtensionWs, { label: 'extension connected to hub' });

      peer1Ws = await WsFraming.connectWsClient({
        port,
        path: '/peer',
        headers: { 'x-nlm-bridge-proto': String(ServerProtocol.PROTOCOL_VERSION) }
      });
      peer2Ws = await WsFraming.connectWsClient({
        port,
        path: '/peer',
        headers: { 'x-nlm-bridge-proto': String(ServerProtocol.PROTOCOL_VERSION) }
      });

      peer1Ws.sendJson({
        type: 'e2e_hello',
        sessionId: 'peer1-owned-sid',
        protocolVersion: 1,
        agentNonce: 'nonce1'
      });
      await waitForCondition(
        () => extReceived.find(m => m.sessionId === 'peer1-owned-sid' && m.type === 'e2e_hello'),
        { label: 'peer1 e2e_hello forwarded' }
      );
      const originalOwner = hub.sessionToPeer.get('peer1-owned-sid');
      assert.ok(originalOwner);

      // PEER2 attempts to hijack peer1-owned-sid
      peer2Ws.sendJson({
        type: 'rpc_request',
        sessionId: 'peer1-owned-sid',
        id: 'hijack-peer1',
        seq: 1,
        method: 'ping',
        params: {},
        mac: '0'.repeat(96)
      });

      // HUB starts its own local session
      const hubCall = hub.call('ping', {}).catch(() => {});
      const hubHello = await waitForCondition(
        () => extReceived.find(m => m.type === 'e2e_hello' && m.sessionId !== 'peer1-owned-sid'),
        { label: 'hub local e2e_hello' }
      );
      const hubSid = hubHello.sessionId;

      // PEER2 attempts to hijack HUB's sessionId
      peer2Ws.sendJson({
        type: 'rpc_request',
        sessionId: hubSid,
        id: 'hijack-hub',
        seq: 1,
        method: 'ping',
        params: {},
        mac: '0'.repeat(96)
      });

      await new Promise(r => setTimeout(r, 80));

      assert.equal(hub.sessionToPeer.get('peer1-owned-sid'), originalOwner);
      assert.equal(hub.sessionToPeer.has(hubSid), false);
      assert.equal(extReceived.some(m => m.id === 'hijack-peer1'), false);
      assert.equal(extReceived.some(m => m.id === 'hijack-hub'), false);

      hub.localSession.onShutdown();
      await hubCall;
    });
  });

  describe('F6: canonicalJson __proto__, unambiguous MAC framing, own-property handler dispatch', () => {
    it('canonicalJson preserves __proto__ on both McpProtocol and ServerProtocol', () => {
      const parsed = JSON.parse('{"__proto__":{"admin":true},"a":1}');
      assert.equal(McpProtocol.canonicalJson(parsed), '{"__proto__":{"admin":true},"a":1}');
      assert.equal(ServerProtocol.canonicalJson(parsed), '{"__proto__":{"admin":true},"a":1}');
    });

    it('makeRpcMac avoids delimiter collision across sessionId/id/method', async () => {
      const key = 'c'.repeat(96);
      const mac1 = await McpProtocol.makeRpcMac(key, 's', 1, 'a:b', 'c', {});
      const mac2 = await McpProtocol.makeRpcMac(key, 's', 1, 'a', 'b:c', {});
      assert.notEqual(mac1, mac2);

      const sMac1 = ServerProtocol.makeRpcMac(key, 's', 1, 'a:b', 'c', {});
      const sMac2 = ServerProtocol.makeRpcMac(key, 's', 1, 'a', 'b:c', {});
      assert.notEqual(sMac1, sMac2);
      assert.equal(mac1, sMac1);
    });

    it('McpBridgeClient rejects inherited Object.prototype methods with METHOD_NOT_FOUND', async t => {
      const token = 'proto-dispatch-token';
      const { createWs, sent, instances } = createMockWebSocketFactory();
      const client = new McpBridgeClient({
        token,
        createWebSocket: createWs,
        pingIntervalMs: 0,
        handlers: { ping: async () => ({ pong: true }) }
      });
      t.after(() => client.disconnect());

      await client.connect();
      const ws = instances[0];
      const { sessionId, sessionKey } = await authenticateMockClient(client, ws, sent, token, 'sess-proto');

      let seq = 1;
      for (const method of ['toString', 'constructor']) {
        const id = `inh-${seq}`;
        const mac = await McpProtocol.makeRpcMac(sessionKey, sessionId, seq, id, method, {});
        const baseIdx = sent.length;
        ws._receive({ type: 'rpc_request', sessionId, id, seq, method, params: {}, mac });
        const resp = await waitForCondition(
          () => sent.slice(baseIdx).find(m => m.type === 'rpc_response' && m.id === id),
          { label: `inherited method ${method}` }
        );
        assert.equal(resp.ok, false);
        assert.equal(resp.error?.code, 'METHOD_NOT_FOUND');
        seq++;
      }
    });
  });

  describe('F4: Revocation generation fence', () => {
    it('does not invoke handler after disconnect() runs while rpc_request MAC verification awaits WebCrypto', async t => {
      const token = 'fence-token';
      const { createWs, sent, instances } = createMockWebSocketFactory();
      let handlerCalled = false;

      const client = new McpBridgeClient({
        token,
        createWebSocket: createWs,
        pingIntervalMs: 0,
        handlers: {
          ping: async () => {
            handlerCalled = true;
            return { pong: true };
          }
        }
      });
      t.after(() => client.disconnect());

      await client.connect();
      const ws = instances[0];
      const { sessionId, sessionKey } = await authenticateMockClient(client, ws, sent, token, 'sess-fence');

      const mac = await McpProtocol.makeRpcMac(sessionKey, sessionId, 1, 'req-fence', 'ping', {});

      const origMakeRpcMac = McpProtocol.makeRpcMac;
      let enteredResolve;
      const enteredPromise = new Promise(r => {
        enteredResolve = r;
      });
      let releaseMac;
      const gatePromise = new Promise(r => {
        releaseMac = r;
      });

      McpProtocol.makeRpcMac = async (...args) => {
        enteredResolve();
        await gatePromise;
        return origMakeRpcMac.apply(McpProtocol, args);
      };

      try {
        ws._receive({
          type: 'rpc_request',
          sessionId,
          id: 'req-fence',
          seq: 1,
          method: 'ping',
          params: {},
          mac
        });

        await enteredPromise;
        await client.disconnect();
        releaseMac();
        await new Promise(r => setTimeout(r, 30));

        assert.equal(handlerCalled, false);
      } finally {
        McpProtocol.makeRpcMac = origMakeRpcMac;
      }
    });

    it('does not invoke handler after rotateToken() runs while rpc_request MAC verification awaits WebCrypto', async t => {
      const token = 'fence-token-1';
      const { createWs, sent, instances } = createMockWebSocketFactory();
      let handlerCalled = false;

      const client = new McpBridgeClient({
        token,
        createWebSocket: createWs,
        pingIntervalMs: 0,
        handlers: {
          ping: async () => {
            handlerCalled = true;
            return { pong: true };
          }
        }
      });
      t.after(() => client.disconnect());

      await client.connect();
      const ws = instances[0];
      const { sessionId, sessionKey } = await authenticateMockClient(client, ws, sent, token, 'sess-rot');

      const mac = await McpProtocol.makeRpcMac(sessionKey, sessionId, 1, 'req-rot', 'ping', {});

      const origMakeRpcMac = McpProtocol.makeRpcMac;
      let enteredResolve;
      const enteredPromise = new Promise(r => {
        enteredResolve = r;
      });
      let releaseMac;
      const gatePromise = new Promise(r => {
        releaseMac = r;
      });

      McpProtocol.makeRpcMac = async (...args) => {
        enteredResolve();
        await gatePromise;
        return origMakeRpcMac.apply(McpProtocol, args);
      };

      try {
        ws._receive({
          type: 'rpc_request',
          sessionId,
          id: 'req-rot',
          seq: 1,
          method: 'ping',
          params: {},
          mac
        });

        await enteredPromise;
        await client.rotateToken('fence-token-2');
        releaseMac();
        await new Promise(r => setTimeout(r, 30));

        assert.equal(handlerCalled, false);
      } finally {
        McpProtocol.makeRpcMac = origMakeRpcMac;
      }
    });
  });

  describe('F7: Pending slot reservation, handshake TTL in e2e_verify, PEER disconnect cleanup', () => {
    it('immediately rejects 33rd concurrent session.call before extensionOnline with TOO_MANY_PENDING', async t => {
      const bridge = new BridgeNode({ token: 't', coldStartWaitMs: 2000 });
      const session = bridge.localSession;
      t.after(() => session.onShutdown());

      const calls = [];
      for (let i = 0; i < 32; i++) {
        calls.push(session.call('ping', {}).catch(err => err));
      }

      await assert.rejects(
        withTimeout(session.call('ping', {}), 500, '33rd concurrent call'),
        err => err.code === 'TOO_MANY_PENDING'
      );

      session.onShutdown();
      await Promise.all(calls);
    });

    it('McpBridgeClient rejects expired e2e_verify when createdAt exceeds 60s HANDSHAKE_TTL_MS', async t => {
      const token = 'ttl-token';
      const { createWs, sent, instances } = createMockWebSocketFactory();
      const client = new McpBridgeClient({
        token,
        createWebSocket: createWs,
        pingIntervalMs: 0,
        handlers: { ping: async () => ({}) }
      });
      t.after(() => client.disconnect());

      await client.connect();
      const ws = instances[0];

      const realNow = Date.now;
      let fakeNow = realNow();
      Date.now = () => fakeNow;

      try {
        const agentNonce = ServerProtocol.generateNonceHex();
        ws._receive({
          type: 'e2e_hello',
          sessionId: 'sess-ttl',
          protocolVersion: ServerProtocol.PROTOCOL_VERSION,
          agentNonce
        });

        const challenge = await waitForCondition(
          () => sent.find(m => m.type === 'e2e_challenge' && m.sessionId === 'sess-ttl'),
          { label: 'e2e_challenge ttl' }
        );

        const agentProof = ServerProtocol.makeAgentProof(
          token,
          ServerProtocol.PROTOCOL_VERSION,
          'sess-ttl',
          agentNonce,
          challenge.extNonce
        );

        // Advance clock past 60s HANDSHAKE_TTL_MS
        fakeNow += 61_000;
        const baseIdx = sent.length;
        ws._receive({ type: 'e2e_verify', sessionId: 'sess-ttl', agentProof });

        const reply = await waitForCondition(
          () => sent.slice(baseIdx).find(m => m.sessionId === 'sess-ttl' && (m.type === 'e2e_error' || m.type === 'e2e_ready')),
          { label: 'e2e_error on expired handshake' }
        );

        assert.equal(reply.type, 'e2e_error');
        assert.equal(reply.code, 'AUTH_FAILED');
        assert.equal(client.getStatus().activeSessions, 0);
      } finally {
        Date.now = realNow;
      }
    });

    it('PEER disconnect notifies extension via session_closed and decrements activeSessions to 0', async t => {
      const port = await getFreePort();
      const token = 'peer-cleanup-token';
      const hub = new BridgeNode({ token, extensionId: TEST_EXT_ID, port, coldStartWaitMs: 3000 });
      const peer = new BridgeNode({ token, extensionId: TEST_EXT_ID, port, coldStartWaitMs: 3000 });
      const receivedByExt = [];

      const client = new McpBridgeClient({
        port,
        token,
        pingIntervalMs: 0,
        handlers: { ping: async () => ({ pong: true }) },
        createWebSocket: url => {
          const ws = new WebSocket(url, { headers: { Origin: `chrome-extension://${TEST_EXT_ID}` } });
          ws.addEventListener('message', ev => receivedByExt.push(JSON.parse(String(ev.data))));
          return ws;
        }
      });

      t.after(async () => {
        await client.disconnect();
        await peer.stop();
        await hub.stop();
      });

      await hub.start();
      await peer.start();
      assert.equal(peer.role, 'peer');

      await client.connect();
      const res = await peer.call('ping', {});
      assert.deepEqual(res, { pong: true });
      assert.equal(client.getStatus().activeSessions, 1);

      await peer.stop();

      await waitForCondition(
        () => receivedByExt.some(m => m.type === 'session_closed'),
        { timeoutMs: 800, label: 'session_closed notification to extension' }
      );
      await waitForCondition(
        () => client.getStatus().activeSessions === 0,
        { timeoutMs: 800, label: 'activeSessions decremented to 0' }
      );
    });
  });

  describe('F8, F9, F10, F11: RFC 6455 strictness in ws-framing.js', () => {
    it('WsFrameReader enforces expectMasked: true and expectMasked: false with closeCode 1002', () => {
      const unmaskedFrame = WsFraming.encodeFrame({
        opcode: WsFraming.OPCODES.TEXT,
        payload: 'hi',
        fin: true,
        masked: false
      });
      const serverReader = new WsFraming.WsFrameReader({ expectMasked: true });
      assert.throws(() => serverReader.push(unmaskedFrame), err => err.closeCode === 1002);

      const maskedFrame = WsFraming.encodeFrame({
        opcode: WsFraming.OPCODES.TEXT,
        payload: 'hi',
        fin: true,
        masked: true
      });
      const clientReader = new WsFraming.WsFrameReader({ expectMasked: false });
      assert.throws(() => clientReader.push(maskedFrame), err => err.closeCode === 1002);
    });

    it('WsFrameReader rejects non-minimal length encoding (126 with len=100, 127 with len=1000) with 1002', () => {
      // 16-bit extended length for 100 bytes (< 126)
      const buf126 = Buffer.alloc(4 + 100);
      buf126[0] = 0x81;
      buf126[1] = 126;
      buf126.writeUInt16BE(100, 2);
      const r1 = new WsFraming.WsFrameReader();
      assert.throws(() => r1.push(buf126), err => err.closeCode === 1002);

      // 64-bit extended length for 1000 bytes (<= 65535)
      const buf127 = Buffer.alloc(10 + 1000);
      buf127[0] = 0x81;
      buf127[1] = 127;
      buf127.writeBigUInt64BE(1000n, 2);
      const r2 = new WsFraming.WsFrameReader();
      assert.throws(() => r2.push(buf127), err => err.closeCode === 1002);
    });

    it('WsFrameReader rejects reserved control opcode 0x0b with closeCode 1002', () => {
      const frame = Buffer.from([0x8b, 0x00]); // FIN=1, opcode=0x0b, len=0
      const reader = new WsFraming.WsFrameReader();
      assert.throws(() => reader.push(frame), err => err.closeCode === 1002);
    });

    it('WsFrameReader rejects invalid UTF-8 bytes in TEXT frame with closeCode 1007', () => {
      const frame = WsFraming.encodeFrame({
        opcode: WsFraming.OPCODES.TEXT,
        payload: Buffer.from([0xff, 0xfe]),
        fin: true,
        masked: false
      });
      const reader = new WsFraming.WsFrameReader();
      assert.throws(() => reader.push(frame), err => err.closeCode === 1007);
    });

    it('WsFrameReader rejects 1-byte CLOSE payload and forbidden close codes 1005/1006 with closeCode 1002', () => {
      const oneByteClose = WsFraming.encodeFrame({
        opcode: WsFraming.OPCODES.CLOSE,
        payload: Buffer.from([0x03]),
        fin: true,
        masked: false
      });
      assert.throws(() => new WsFraming.WsFrameReader().push(oneByteClose), err => err.closeCode === 1002);

      for (const badCode of [1005, 1006]) {
        const payload = Buffer.alloc(2);
        payload.writeUInt16BE(badCode, 0);
        const frame = WsFraming.encodeFrame({
          opcode: WsFraming.OPCODES.CLOSE,
          payload,
          fin: true,
          masked: false
        });
        assert.throws(() => new WsFraming.WsFrameReader().push(frame), err => err.closeCode === 1002);
      }
    });

    it('createWsServer rejects invalid (non-16-byte) Sec-WebSocket-Key with HTTP 403', async t => {
      const port = await getFreePort();
      const srv = await WsFraming.createWsServer({ port, verifyUpgrade: () => true });
      t.after(() => srv.close());

      const status = await new Promise((resolve, reject) => {
        const sock = net.connect(port, '127.0.0.1');
        sock.setTimeout(2000);
        sock.on('error', reject);
        sock.on('timeout', () => {
          sock.destroy();
          reject(new Error('timeout'));
        });
        let raw = '';
        sock.on('data', chunk => {
          raw += chunk.toString('utf8');
          if (raw.includes('\r\n\r\n')) {
            const m = raw.match(/^HTTP\/\d\.\d\s+(\d{3})/);
            sock.destroy();
            resolve(m ? Number(m[1]) : 0);
          }
        });
        sock.write(
          [
            'GET /peer HTTP/1.1',
            `Host: 127.0.0.1:${port}`,
            'Upgrade: websocket',
            'Connection: Upgrade',
            'Sec-WebSocket-Key: not-16-bytes',
            'Sec-WebSocket-Version: 13',
            '',
            ''
          ].join('\r\n')
        );
      });

      assert.equal(status, 403);
    });
  });

  describe('F12: WsConnection._writeFrame backpressure', () => {
    it('returns true when socket.write() returns false due to backpressure on a writable socket', () => {
      const socket = new EventEmitter();
      socket.writable = true;
      socket.destroyed = false;
      socket.writableLength = 1024;
      socket.setNoDelay = () => {};
      socket.write = () => false;

      const ws = new WsFraming.WsConnection(socket, { isServer: true });
      assert.equal(ws.sendText('backpressure-test'), true);
      ws.terminate();
    });
  });

  describe('F13 & F14: ensureAuthenticated transport loss, startup race, and failover jitter', () => {
    it('ensureAuthenticated returns rejected Promise (EXTENSION_OFFLINE) when sendRaw returns false, not null', async t => {
      const bridge = new BridgeNode({ token: 't', coldStartWaitMs: 500 });
      const session = bridge.localSession;
      t.after(() => session.onShutdown());

      session.sendRaw = () => false;
      const origReset = session._resetAuth.bind(session);
      session._resetAuth = err => {
        if (session._handshakePromise) session._handshakePromise.catch(() => {});
        return origReset(err);
      };
      const promise = session.ensureAuthenticated();
      assert.ok(promise instanceof Promise, 'ensureAuthenticated() must return a Promise, not null');
      await assert.rejects(promise, err => err.code === 'EXTENSION_OFFLINE');
    });

    it('BridgeNode default failover jitter is 100..400 ms', () => {
      const bridge = new BridgeNode({ token: 't' });
      assert.equal(bridge.failoverJitterMinMs, 100);
      assert.equal(bridge.failoverJitterMaxMs, 400);
    });

    it('bridge.call during in-progress start() against plain HTTP server rejects quickly (< 2s) with PORT_OCCUPIED_OTHER_APP', async t => {
      const httpSrv = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('other-app');
      });
      await new Promise(resolve => httpSrv.listen(0, '127.0.0.1', resolve));
      const { port } = httpSrv.address();

      const bridge = new BridgeNode({ token: 't', port, coldStartWaitMs: 2100 });
      t.after(async () => {
        await bridge.stop();
        await new Promise(resolve => httpSrv.close(() => resolve()));
      });

      const startPromise = bridge.start();
      const t0 = Date.now();
      await assert.rejects(
        bridge.call('ping', {}),
        err => err.code === 'PORT_OCCUPIED_OTHER_APP'
      );
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 2000, `Expected rejection in < 2000ms, took ${elapsed}ms`);
      await startPromise;
    });
  });

  describe('F15: McpBridgeClient.connect abort on disconnect', () => {
    it('resolves pending connect() promise to false promptly when disconnect() runs while CONNECTING', async t => {
      const { createWs } = createMockWebSocketFactory({ autoOpen: false, emitCloseOnClose: false });
      const client = new McpBridgeClient({
        token: 't',
        createWebSocket: createWs,
        pingIntervalMs: 0
      });
      t.after(() => client.disconnect());

      const connectPromise = client.connect();
      await client.disconnect();

      const result = await withTimeout(connectPromise, 500, 'connect() abort on disconnect()');
      assert.equal(result, false);
    });
  });

  describe('F16: Idempotency concurrency and parameter mismatch', () => {
    it('deduplicates concurrent calls with same requestId+params and rejects mismatched params with IDEMPOTENCY_CONFLICT', async t => {
      const token = 'idem-token';
      const { createWs, sent, instances } = createMockWebSocketFactory();
      let handlerCount = 0;
      let releaseHandler;
      const handlerGate = new Promise(r => {
        releaseHandler = r;
      });

      const client = new McpBridgeClient({
        token,
        createWebSocket: createWs,
        pingIntervalMs: 0,
        handlers: {
          add_text_source: async params => {
            handlerCount++;
            await handlerGate;
            return { sourceId: `src-${handlerCount}`, title: params.title };
          }
        }
      });
      t.after(() => client.disconnect());

      await client.connect();
      const ws = instances[0];
      const { sessionId, sessionKey } = await authenticateMockClient(client, ws, sent, token, 'sess-idem');

      const paramsA = { notebookId: 'n1', title: 'T', text: 'Same body', requestId: 'req-1' };
      const mac1 = await McpProtocol.makeRpcMac(sessionKey, sessionId, 1, 'c1', 'add_text_source', paramsA);
      const mac2 = await McpProtocol.makeRpcMac(sessionKey, sessionId, 2, 'c2', 'add_text_source', paramsA);

      const baseIdx = sent.length;
      ws._receive({ type: 'rpc_request', sessionId, id: 'c1', seq: 1, method: 'add_text_source', params: paramsA, mac: mac1 });
      ws._receive({ type: 'rpc_request', sessionId, id: 'c2', seq: 2, method: 'add_text_source', params: paramsA, mac: mac2 });

      await new Promise(r => setTimeout(r, 40));
      releaseHandler();

      const r1 = await waitForCondition(
        () => sent.slice(baseIdx).find(m => m.type === 'rpc_response' && m.id === 'c1'),
        { label: 'concurrent idempotent response 1' }
      );
      const r2 = await waitForCondition(
        () => sent.slice(baseIdx).find(m => m.type === 'rpc_response' && m.id === 'c2'),
        { label: 'concurrent idempotent response 2' }
      );

      assert.equal(handlerCount, 1);
      assert.equal(r1.ok, true);
      assert.equal(r2.ok, true);
      assert.deepEqual(r1.result, r2.result);

      // Same requestId with DIFFERENT params -> IDEMPOTENCY_CONFLICT
      const paramsB = { notebookId: 'n1', title: 'T', text: 'Different body', requestId: 'req-1' };
      const mac3 = await McpProtocol.makeRpcMac(sessionKey, sessionId, 3, 'c3', 'add_text_source', paramsB);
      const conflictIdx = sent.length;
      ws._receive({ type: 'rpc_request', sessionId, id: 'c3', seq: 3, method: 'add_text_source', params: paramsB, mac: mac3 });

      const r3 = await waitForCondition(
        () => sent.slice(conflictIdx).find(m => m.type === 'rpc_response' && m.id === 'c3'),
        { label: 'idempotency conflict response' }
      );
      assert.equal(r3.ok, false);
      assert.equal(r3.error?.code, 'IDEMPOTENCY_CONFLICT');
    });
  });

  describe('F17, F18, F19: McpStdioServer UTF-8 split, JSON-RPC validation, notification rejection', () => {
    it('preserves multi-byte UTF-8 Cyrillic character split across Buffer chunks', async t => {
      const input = new PassThrough();
      const output = new PassThrough();
      let capturedArgs = null;
      const server = new McpStdioServer({
        input,
        output,
        bridge: {
          call: async (name, args) => {
            capturedArgs = { name, args };
            return { ok: true };
          }
        }
      });
      t.after(async () => {
        await server.stop();
        input.end();
        output.end();
      });
      server.start();

      const fullLine = Buffer.from(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: { name: 'ask_notebook', arguments: { notebookId: 'n1', question: 'А' } }
        })}\n`,
        'utf8'
      );
      // Split exactly between the 2 bytes of Cyrillic 'А' (0xd0, 0x90)
      const splitIdx = fullLine.indexOf(Buffer.from([0xd0, 0x90])) + 1;
      assert.ok(splitIdx > 1);

      const responsePromise = new Promise(resolve => {
        let buf = '';
        output.on('data', chunk => {
          buf += chunk.toString('utf8');
          if (buf.includes('\n')) resolve(JSON.parse(buf.trim()));
        });
      });

      input.write(fullLine.subarray(0, splitIdx));
      input.write(fullLine.subarray(splitIdx));

      await withTimeout(responsePromise, 1000, 'stdio utf8 response');
      assert.equal(capturedArgs?.args?.question, 'А');
    });

    it('does NOT invoke bridge.call for tools/call notification (missing id)', async t => {
      const input = new PassThrough();
      const output = new PassThrough();
      let called = false;
      const server = new McpStdioServer({
        input,
        output,
        bridge: {
          call: async () => {
            called = true;
            return {};
          }
        }
      });
      t.after(async () => {
        await server.stop();
        input.end();
        output.end();
      });
      server.start();

      input.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          method: 'tools/call',
          params: { name: 'ping', arguments: {} }
        })}\n`
      );

      await new Promise(r => setTimeout(r, 40));
      assert.equal(called, false);
    });

    it('returns -32600 Invalid Request when jsonrpc !== "2.0"', async t => {
      const input = new PassThrough();
      const output = new PassThrough();
      const server = new McpStdioServer({
        input,
        output,
        bridge: { call: async () => ({}) }
      });
      t.after(async () => {
        await server.stop();
        input.end();
        output.end();
      });
      server.start();

      const responsePromise = new Promise(resolve => {
        let buf = '';
        output.on('data', chunk => {
          buf += chunk.toString('utf8');
          if (buf.includes('\n')) resolve(JSON.parse(buf.trim()));
        });
      });

      input.write(`${JSON.stringify({ id: 7, method: 'ping' })}\n`);
      const res = await withTimeout(responsePromise, 1000, 'stdio -32600 response');
      assert.equal(res.error?.code, -32600);
    });
  });

  describe('F21 & F22: 2_000_000 text limit, maxChars cap, ask_notebook empty sourceIds', () => {
    it('MAX_TEXT_SOURCE_BYTES is 2000000 in both ServerProtocol and McpProtocol', () => {
      assert.equal(ServerProtocol.MAX_TEXT_SOURCE_BYTES, 2000000);
      assert.equal(McpProtocol.MAX_TEXT_SOURCE_BYTES, 2000000);
    });

    it('rejects 2_000_001-byte add_text_source with PAYLOAD_TOO_LARGE, get_source maxChars 5_000_000, and ask_notebook empty sourceIds', () => {
      const tooLarge = ServerProtocol.validateToolParams('add_text_source', {
        notebookId: 'n1',
        title: 't',
        text: 'a'.repeat(2000001)
      });
      assert.equal(tooLarge?.code, 'PAYLOAD_TOO_LARGE');

      const badMaxChars = ServerProtocol.validateToolParams('get_source', {
        notebookId: 'n1',
        sourceId: 's1',
        maxChars: 5000000
      });
      assert.equal(badMaxChars?.code, 'INVALID_PARAMS');

      const emptySourceIds = ServerProtocol.validateToolParams('ask_notebook', {
        notebookId: 'n1',
        question: 'hi',
        sourceIds: []
      });
      assert.equal(emptySourceIds?.code, 'INVALID_PARAMS');
    });
  });

  describe('F24, S8, F47, S1, F3, F2, S5, S6: Static & background handler checks', () => {
    it('F24: mcp-server/package.json does not expose broken build:mcpb script when scripts/ is excluded from files', () => {
      const pkg = readJson('mcp-server/package.json');
      const hasBrokenScript = Boolean(
        pkg.scripts?.['build:mcpb'] && Array.isArray(pkg.files) && !pkg.files.includes('scripts')
      );
      assert.equal(hasBrokenScript, false);
    });

    it('S8: mcp-server/scripts/build-mcpb.mjs sets platforms to ["darwin", "win32"]', () => {
      const src = readText('mcp-server/scripts/build-mcpb.mjs');
      assert.match(src, /platforms:\s*\[\s*['"]darwin['"]\s*,\s*['"]win32['"]\s*\]/);
    });

    it('F47: privacy-policy.html distinguishes Google auth tokens from local MCP bridge secret and mentions storage.session', () => {
      const html = readText('privacy-policy.html');
      assert.equal(
        html.includes('The Extension does not collect, read or store your passwords, cookies or tokens.'),
        false
      );
      assert.match(html, /storage\.session/i);
    });

    it('S1: background.js removes dead runtime commands get-source-content and ask-notebook', () => {
      const bg = readText('background.js');
      assert.equal(bg.includes("case 'get-source-content'"), false);
      assert.equal(bg.includes("case 'ask-notebook'"), false);
    });

    it('F3: background.js delete_sources checks mcpAllowDelete right before each batch RPC without losing deletedCount', async () => {
      let rpcCallCount = 0;
      let allowDeleteReads = 0;
      const sandbox = loadBackgroundInVm({
        storageLocal: {
          _onGet: async () => {
            allowDeleteReads++;
            // Flip allowDelete to false after the first batch RPC has executed
            return { mcpAllowDelete: rpcCallCount === 0 };
          }
        },
        rpcImpl: async method => {
          if (method === 'tGMBJ') rpcCallCount++;
          return '';
        }
      });

      const ids = Array.from({ length: 25 }, (_, i) => `src-${i}`);
      const res = await sandbox.mcpHandlers.delete_sources({ notebookId: 'nb-1', sourceIds: ids });

      assert.ok(allowDeleteReads >= 2, 'Expected mcpAllowDelete to be checked before each batch');
      assert.equal(rpcCallCount, 1);
      assert.equal(res.deletedCount, 20);
    });

    it('F2: background.js add_tab_pdf verifies tab URL before and after Page.printToPDF', async () => {
      let currentTabUrl = 'https://example.com/article';
      let uploadCalled = false;

      const sandbox = loadBackgroundInVm({
        storageLocal: { mcpAllowTabPdf: true },
        tabsGetImpl: async tabId => ({ id: tabId, url: currentTabUrl, title: 'Navigated' }),
        printToPdfImpl: async () => {
          // Simulate tab navigating to a disallowed URL during printToPDF
          currentTabUrl = 'https://accounts.google.com/signin';
          return { data: 'JVBERi0xLjQK' };
        },
        addPdfSourceImpl: async () => {
          uploadCalled = true;
          return { sourceId: 'pdf-1' };
        }
      });

      await assert.rejects(
        sandbox.mcpHandlers.add_tab_pdf({ notebookId: 'nb-1' }),
        err => Boolean(err)
      );
      assert.equal(uploadCalled, false, 'Must not upload PDF after tab navigated to disallowed URL');
    });

    it('S5: McpBridgeClient does not broadcast unused status_update or expose unused onStatusChange', async t => {
      const { createWs, sent, instances } = createMockWebSocketFactory();
      const client = new McpBridgeClient({
        token: 's5-token',
        createWebSocket: createWs,
        pingIntervalMs: 0
      });
      t.after(() => client.disconnect());

      assert.equal('onStatusChange' in client, false);

      await client.connect();
      assert.equal(instances[0].readyState, 1);
      const beforeCount = sent.length;
      client.setAllowDelete(true);
      assert.equal(
        sent.slice(beforeCount).some(m => m.type === 'status_update'),
        false
      );
    });

    it('S6: mcp-server/lib/protocol.js does not export unused generateBridgeToken', () => {
      assert.equal('generateBridgeToken' in ServerProtocol, false);
    });
  });
});
