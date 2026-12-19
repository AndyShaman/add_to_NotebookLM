const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');

const WsFraming = require('../mcp-server/lib/ws-framing.js');
const BridgeNode = require('../mcp-server/lib/bridge-node.js');
const McpBridgeClient = require('../lib/mcp-bridge-client.js');
const McpProtocol = require('../lib/mcp-protocol.js');

const TEST_EXT_ID = 'testextid123';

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

function sendRawHttp(port, requestText) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1');
    let chunks = '';
    sock.setTimeout(2000);
    sock.on('timeout', () => {
      sock.destroy();
      reject(new Error('Raw HTTP request timed out'));
    });
    sock.on('error', reject);
    sock.on('data', buf => {
      chunks += buf.toString('utf8');
      const headerEnd = chunks.indexOf('\r\n\r\n');
      if (headerEnd !== -1) {
        const head = chunks.slice(0, headerEnd);
        const statusLine = head.split('\r\n')[0] || '';
        const match = statusLine.match(/^HTTP\/\d\.\d\s+(\d{3})/);
        sock.destroy();
        resolve({
          status: match ? Number(match[1]) : 0,
          head
        });
      }
    });
    sock.on('end', () => {
      const statusLine = chunks.split('\r\n')[0] || '';
      const match = statusLine.match(/^HTTP\/\d\.\d\d*\s+(\d{3})/);
      resolve({
        status: match ? Number(match[1]) : 0,
        head: chunks
      });
    });
    sock.write(requestText);
  });
}

function buildUpgradeRequest(path, extraHeaders = {}) {
  const key = crypto.randomBytes(16).toString('base64');
  const headers = {
    Host: '127.0.0.1',
    Upgrade: 'websocket',
    Connection: 'Upgrade',
    'Sec-WebSocket-Key': key,
    'Sec-WebSocket-Version': '13',
    ...extraHeaders
  };
  const lines = [`GET ${path} HTTP/1.1`];
  for (const [name, value] of Object.entries(headers)) {
    lines.push(`${name}: ${value}`);
  }
  lines.push('', '');
  return lines.join('\r\n');
}

function createSpyWebSocketFactory(origin, log = { sent: [], received: [], sockets: [] }) {
  return url => {
    const ws = new WebSocket(url, {
      headers: { Origin: origin }
    });
    log.sockets.push(ws);

    const origSend = ws.send.bind(ws);
    ws.send = data => {
      log.sent.push(String(data));
      return origSend(data);
    };

    ws.addEventListener('message', event => {
      log.received.push(String(event.data));
    });

    return ws;
  };
}

function waitForCondition(fn, { timeoutMs = 4000, intervalMs = 25, label = 'condition' } = {}) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      try {
        const value = fn();
        if (value) {
          resolve(value);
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
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

describe('v1.4 MCP WebSocket framing, security, E2E auth, and Hub-or-Join', () => {
  describe('RFC 6455 ws-framing.js', () => {
    it('encodes and decodes small, medium, and large masked/unmasked text frames', () => {
      const payloads = ['hello', 'm'.repeat(1000), 'L'.repeat(70000)];

      for (const text of payloads) {
        for (const masked of [false, true]) {
          const frame = WsFraming.encodeFrame({
            opcode: WsFraming.OPCODES.TEXT,
            payload: text,
            fin: true,
            masked
          });
          const reader = new WsFraming.WsFrameReader({ maxPayloadBytes: 4 * 1024 * 1024 });
          const messages = reader.push(frame);

          assert.equal(messages.length, 1);
          assert.equal(messages[0].opcode, WsFraming.OPCODES.TEXT);
          assert.equal(Buffer.from(messages[0].payload).toString('utf8'), text);
        }
      }
    });

    it('reassembles fragmented multi-frame messages across arbitrary 3-byte TCP chunks', () => {
      const f1 = WsFraming.encodeFrame({
        opcode: WsFraming.OPCODES.TEXT,
        payload: 'hello ',
        fin: false,
        masked: true
      });
      const f2 = WsFraming.encodeFrame({
        opcode: WsFraming.OPCODES.CONTINUATION,
        payload: 'world!',
        fin: true,
        masked: true
      });
      const combined = Buffer.concat([f1, f2]);
      const reader = new WsFraming.WsFrameReader({ maxPayloadBytes: 4 * 1024 * 1024 });
      const collected = [];

      for (let i = 0; i < combined.length; i += 3) {
        const chunk = combined.subarray(i, i + 3);
        collected.push(...reader.push(chunk));
      }

      assert.equal(collected.length, 1);
      assert.equal(Buffer.from(collected[0].payload).toString('utf8'), 'hello world!');
    });

    it('rejects frames exceeding maxPayloadBytes with Close code 1009', () => {
      const reader = new WsFraming.WsFrameReader({ maxPayloadBytes: 1024 });
      const oversized = WsFraming.encodeFrame({
        opcode: WsFraming.OPCODES.TEXT,
        payload: 'x'.repeat(2048),
        fin: true,
        masked: false
      });

      assert.throws(
        () => reader.push(oversized),
        err => (err.closeCode ?? err.code) === 1009
      );
    });
  });

  describe('HUB HTTP and WebSocket Origin security', () => {
    it('rejects plain HTTP (426/403) and unauthorized /extension and /peer upgrades (403)', async () => {
      const port = await getFreePort();
      const hub = new BridgeNode({
        token: McpProtocol.generateBridgeToken(),
        extensionId: TEST_EXT_ID,
        host: '127.0.0.1',
        port
      });

      await hub.start();
      try {
        const plainNoOrigin = await sendRawHttp(port, 'GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
        assert.equal(plainNoOrigin.status, 426);

        const plainEvilOrigin = await sendRawHttp(
          port,
          'GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: https://evil.example\r\n\r\n'
        );
        assert.equal(plainEvilOrigin.status, 403);

        const extEvilOrigin = await sendRawHttp(
          port,
          buildUpgradeRequest('/extension', { Origin: 'https://evil.example' })
        );
        assert.equal(extEvilOrigin.status, 403);

        const extWrongId = await sendRawHttp(
          port,
          buildUpgradeRequest('/extension', { Origin: 'chrome-extension://wrongid' })
        );
        assert.equal(extWrongId.status, 403);

        const peerWithOrigin = await sendRawHttp(
          port,
          buildUpgradeRequest('/peer', {
            Origin: 'https://evil.example',
            'x-nlm-bridge-proto': '1'
          })
        );
        assert.equal(peerWithOrigin.status, 403);

        const peerMissingProto = await sendRawHttp(port, buildUpgradeRequest('/peer', {}));
        assert.equal(peerMissingProto.status, 403);
      } finally {
        await hub.stop();
      }
    });
  });

  describe('E2E Mutual HMAC-SHA384 Auth & Rogue Protection', () => {
    it('rejects rogue WS server sending invalid agentProof and never leaks raw token', async () => {
      const token = McpProtocol.generateBridgeToken();
      const log = { sent: [], received: [], sockets: [] };
      const rogueEvents = [];

      const rogueServer = http.createServer((req, res) => {
        res.writeHead(426);
        res.end();
      });

      const activeSockets = new Set();
      rogueServer.on('upgrade', (req, socket) => {
        activeSockets.add(socket);
        socket.on('close', () => activeSockets.delete(socket));

        const key = req.headers['sec-websocket-key'];
        const accept = crypto
          .createHash('sha1')
          .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
          .digest('base64');

        socket.write(
          [
            'HTTP/1.1 101 Switching Protocols',
            'Upgrade: websocket',
            'Connection: Upgrade',
            `Sec-WebSocket-Accept: ${accept}`,
            '',
            ''
          ].join('\r\n')
        );

        const sendJson = obj => {
          socket.write(
            WsFraming.encodeFrame({
              opcode: WsFraming.OPCODES.TEXT,
              payload: JSON.stringify(obj),
              fin: true,
              masked: false
            })
          );
        };

        const reader = new WsFraming.WsFrameReader({ maxPayloadBytes: 1024 * 1024 });
        socket.on('data', chunk => {
          for (const frame of reader.push(chunk)) {
            if (frame.opcode === WsFraming.OPCODES.TEXT) {
              const msg = JSON.parse(Buffer.from(frame.payload).toString('utf8'));
              rogueEvents.push(msg);
              if (msg.type === 'e2e_challenge') {
                sendJson({
                  type: 'e2e_verify',
                  sessionId: msg.sessionId,
                  agentProof: 'f'.repeat(96)
                });
              }
            }
          }
        });

        sendJson({ type: 'hub_hello', protocolVersion: 1 });
        sendJson({
          type: 'e2e_hello',
          sessionId: 'rogue-sess-1',
          protocolVersion: 1,
          agentNonce: 'rogue-nonce-1'
        });
      });

      await new Promise(resolve => rogueServer.listen(0, '127.0.0.1', resolve));
      const { port } = rogueServer.address();

      const client = new McpBridgeClient({
        url: `ws://127.0.0.1:${port}/extension`,
        token,
        allowDelete: false,
        createWebSocket: createSpyWebSocketFactory(`chrome-extension://${TEST_EXT_ID}`, log)
      });

      try {
        await client.connect();
        await waitForCondition(() =>
          rogueEvents.some(e => e.type === 'e2e_error' && e.code === 'AUTH_FAILED')
        );

        assert.equal(
          rogueEvents.some(e => e.type === 'e2e_ready'),
          false,
          'Rogue server must never receive e2e_ready'
        );
        for (const frameText of [...log.sent, ...log.received]) {
          assert.equal(frameText.includes(token), false, 'Raw token must never appear in any frame');
        }
      } finally {
        await client.disconnect();
        for (const s of activeSockets) s.destroy();
        await new Promise(resolve => rogueServer.close(resolve));
      }
    });

    it('rejects agent with wrong token with AUTH_FAILED and never invokes list_notebooks', async () => {
      const realToken = McpProtocol.generateBridgeToken();
      const wrongToken = McpProtocol.generateBridgeToken();
      const port = await getFreePort();
      let listCalls = 0;

      const hub = new BridgeNode({
        token: realToken,
        extensionId: TEST_EXT_ID,
        host: '127.0.0.1',
        port
      });

      const wrongPeer = new BridgeNode({
        token: wrongToken,
        extensionId: TEST_EXT_ID,
        host: '127.0.0.1',
        port
      });

      const client = new McpBridgeClient({
        url: `ws://127.0.0.1:${port}/extension`,
        token: realToken,
        createWebSocket: createSpyWebSocketFactory(`chrome-extension://${TEST_EXT_ID}`),
        handlers: {
          list_notebooks: async () => {
            listCalls += 1;
            return [];
          }
        }
      });

      await hub.start();
      await wrongPeer.start();
      try {
        await client.connect();
        await waitForCondition(() => client.connected && hub.activeExtensionWs, {
          label: 'client authenticated to hub'
        });
        await assert.rejects(
          () => wrongPeer.call('list_notebooks', {}),
          err => err.code === 'AUTH_FAILED' || /AUTH_FAILED/.test(err.message)
        );
        assert.equal(listCalls, 0);
      } finally {
        await client.disconnect();
        await wrongPeer.stop();
        await hub.stop();
      }
    });

    it('rejects rogue extension sending wrong extProof and never sends agentProof or rpc_request', async () => {
      const token = McpProtocol.generateBridgeToken();
      const port = await getFreePort();
      const hub = new BridgeNode({
        token,
        extensionId: TEST_EXT_ID,
        host: '127.0.0.1',
        port
      });

      await hub.start();
      const extSentFrames = [];
      let rogueWs;
      try {
        rogueWs = new WebSocket(`ws://127.0.0.1:${port}/extension`, {
          headers: { Origin: `chrome-extension://${TEST_EXT_ID}` }
        });

        const closedPromise = new Promise(resolve => {
          rogueWs.addEventListener('close', ev => resolve({ code: ev.code, reason: ev.reason }), {
            once: true
          });
        });

        rogueWs.addEventListener('message', event => {
          const msg = JSON.parse(String(event.data));
          extSentFrames.push(msg);
          if (msg.type === 'hub_hello') {
            rogueWs.send(
              JSON.stringify({
                type: 'ext_auth',
                protocolVersion: 1,
                extNonce: 'fake-ext-nonce',
                extProof: 'a'.repeat(96)
              })
            );
          }
        });

        const closeEv = await closedPromise;
        assert.equal(closeEv.code, 1008, `Expected close code 1008 for invalid extProof, got ${closeEv.code}`);
        assert.equal(hub.activeExtensionWs, null, 'Rogue extension must never be promoted');
        assert.equal(
          extSentFrames.some(m => m.type === 'hub_auth_error' && m.code === 'AUTH_FAILED'),
          true,
          'Rogue extension should receive hub_auth_error AUTH_FAILED before close'
        );
        assert.equal(
          extSentFrames.some(m => m.type === 'e2e_hello' || m.type === 'e2e_verify' || m.type === 'rpc_request'),
          false,
          'BridgeNode must never send e2e_hello, agentProof, or rpc_request to unauthenticated extension'
        );
      } finally {
        if (rogueWs && rogueWs.readyState <= 1) rogueWs.close();
        await hub.stop();
      }
    });

    it('rejects unauthenticated /extension upgrade without evicting active McpBridgeClient, while authenticated client supersedes cleanly', async () => {
      const token = McpProtocol.generateBridgeToken();
      const port = await getFreePort();
      const hub = new BridgeNode({
        token,
        extensionId: TEST_EXT_ID,
        host: '127.0.0.1',
        port,
        extensionAuthTimeoutMs: 200
      });

      let client1Calls = 0;
      let client2Calls = 0;

      const client1 = new McpBridgeClient({
        url: `ws://127.0.0.1:${port}/extension`,
        token,
        pingIntervalMs: 0,
        createWebSocket: createSpyWebSocketFactory(`chrome-extension://${TEST_EXT_ID}`),
        handlers: {
          list_notebooks: async () => {
            client1Calls += 1;
            return [{ id: 'nb-c1', title: 'Client 1' }];
          }
        }
      });

      const client2 = new McpBridgeClient({
        url: `ws://127.0.0.1:${port}/extension`,
        token,
        pingIntervalMs: 0,
        createWebSocket: createSpyWebSocketFactory(`chrome-extension://${TEST_EXT_ID}`),
        handlers: {
          list_notebooks: async () => {
            client2Calls += 1;
            return [{ id: 'nb-c2', title: 'Client 2' }];
          }
        }
      });

      await hub.start();
      let silentUnauthWs = null;
      let badProofUnauthWs = null;
      try {
        await client1.connect();
        await waitForCondition(() => client1.connected && hub.activeExtensionWs, {
          label: 'client1 authenticated to hub'
        });
        assert.deepEqual(await hub.call('list_notebooks', {}), [{ id: 'nb-c1', title: 'Client 1' }]);
        const originalSessionId = hub.localSession.sessionId;
        assert.ok(originalSessionId, 'Expected established E2E sessionId');

        // 1) Silent unauthenticated /extension upgrade with valid Origin times out with 1008
        silentUnauthWs = await WsFraming.connectWsClient({
          host: '127.0.0.1',
          port,
          path: '/extension',
          headers: { Origin: `chrome-extension://${TEST_EXT_ID}` },
          maxPayloadBytes: 4 * 1024 * 1024,
          timeoutMs: 3000
        });
        const silentClosed = new Promise(resolve => {
          silentUnauthWs.on('close', code => resolve(code));
        });
        const silentCloseCode = await silentClosed;
        assert.equal(silentCloseCode, 1008, `Expected 1008 timeout close, got ${silentCloseCode}`);

        // 2) Unauthenticated /extension upgrade with wrong HMAC proof is rejected with 1008
        badProofUnauthWs = await WsFraming.connectWsClient({
          host: '127.0.0.1',
          port,
          path: '/extension',
          headers: { Origin: `chrome-extension://${TEST_EXT_ID}` },
          maxPayloadBytes: 4 * 1024 * 1024,
          timeoutMs: 3000
        });
        const badProofClosed = new Promise(resolve => {
          badProofUnauthWs.on('close', code => resolve(code));
        });
        badProofUnauthWs.on('message', raw => {
          const msg = JSON.parse(String(raw));
          if (msg.type === 'hub_hello') {
            badProofUnauthWs.sendJson({
              type: 'ext_auth',
              protocolVersion: 1,
              extNonce: 'spoofed-nonce',
              extProof: '0'.repeat(96)
            });
          }
        });
        const badProofCloseCode = await badProofClosed;
        assert.equal(badProofCloseCode, 1008, `Expected 1008 bad-proof close, got ${badProofCloseCode}`);

        // Verify client1 was NOT closed with 4001, NOT superseded, and session was NOT reset
        assert.equal(client1.connected, true);
        assert.equal(client1.state, 'connected');
        assert.equal(hub.localSession.sessionId, originalSessionId);
        assert.deepEqual(await hub.call('list_notebooks', {}), [{ id: 'nb-c1', title: 'Client 1' }]);
        assert.equal(client1Calls, 2);

        // 3) Legitimate second McpBridgeClient with valid token supersedes client1 cleanly with 4001
        await client2.connect();
        await waitForCondition(() => client2.connected && client1.state === 'superseded', {
          label: 'client2 supersedes client1'
        });
        assert.equal(client1.connected, false);
        assert.equal(client1.shouldReconnect, false);
        assert.deepEqual(await hub.call('list_notebooks', {}), [{ id: 'nb-c2', title: 'Client 2' }]);
        assert.equal(client2Calls, 1);
      } finally {
        if (silentUnauthWs && !silentUnauthWs.closed) silentUnauthWs.terminate();
        if (badProofUnauthWs && !badProofUnauthWs.closed) badProofUnauthWs.terminate();
        await client2.disconnect();
        await client1.disconnect();
        await hub.stop();
      }
    });

    it('caps concurrent pending /extension sockets by evicting oldest without disturbing active extension', async () => {
      const token = McpProtocol.generateBridgeToken();
      const port = await getFreePort();
      const hub = new BridgeNode({
        token,
        extensionId: TEST_EXT_ID,
        host: '127.0.0.1',
        port,
        extensionAuthTimeoutMs: 5000,
        maxPendingExtensionSockets: 2
      });

      const client = new McpBridgeClient({
        url: `ws://127.0.0.1:${port}/extension`,
        token,
        pingIntervalMs: 0,
        createWebSocket: createSpyWebSocketFactory(`chrome-extension://${TEST_EXT_ID}`),
        handlers: {
          list_notebooks: async () => [{ id: 'nb-cap', title: 'Cap Test' }]
        }
      });

      await hub.start();
      const pendingSockets = [];
      try {
        await client.connect();
        await waitForCondition(() => client.connected && hub.activeExtensionWs, {
          label: 'client connected'
        });

        const ws1 = await WsFraming.connectWsClient({
          host: '127.0.0.1',
          port,
          path: '/extension',
          headers: { Origin: `chrome-extension://${TEST_EXT_ID}` },
          maxPayloadBytes: 4 * 1024 * 1024,
          timeoutMs: 3000
        });
        pendingSockets.push(ws1);
        const ws1Closed = new Promise(resolve => ws1.on('close', code => resolve(code)));

        const ws2 = await WsFraming.connectWsClient({
          host: '127.0.0.1',
          port,
          path: '/extension',
          headers: { Origin: `chrome-extension://${TEST_EXT_ID}` },
          maxPayloadBytes: 4 * 1024 * 1024,
          timeoutMs: 3000
        });
        pendingSockets.push(ws2);

        const ws3 = await WsFraming.connectWsClient({
          host: '127.0.0.1',
          port,
          path: '/extension',
          headers: { Origin: `chrome-extension://${TEST_EXT_ID}` },
          maxPayloadBytes: 4 * 1024 * 1024,
          timeoutMs: 3000
        });
        pendingSockets.push(ws3);

        const evictedCode = await ws1Closed;
        assert.equal(evictedCode, 1008, `Expected oldest pending socket evicted with 1008, got ${evictedCode}`);
        assert.ok(hub.pendingExtensionSockets.size <= 2, 'Pending sockets must not exceed cap');
        assert.equal(client.connected, true);
        assert.deepEqual(await hub.call('list_notebooks', {}), [{ id: 'nb-cap', title: 'Cap Test' }]);
      } finally {
        for (const s of pendingSockets) {
          if (!s.closed) s.terminate();
        }
        await client.disconnect();
        await hub.stop();
      }
    });
  });

  describe('Hub-or-Join Concurrency, Replay, Token Rotation & Failover', () => {
    it('supports concurrent HUB + PEER calls, hides raw token, and blocks replayed rpc_request', async () => {
      const token = McpProtocol.generateBridgeToken();
      const port = await getFreePort();
      const log = { sent: [], received: [], sockets: [] };
      const notebooks = [
        { id: 'nb-1', title: 'Research' },
        { id: 'nb-2', title: 'Architecture' }
      ];
      let listCalls = 0;

      const nodeA = new BridgeNode({ token, extensionId: TEST_EXT_ID, host: '127.0.0.1', port });
      const nodeB = new BridgeNode({ token, extensionId: TEST_EXT_ID, host: '127.0.0.1', port });

      const client = new McpBridgeClient({
        url: `ws://127.0.0.1:${port}/extension`,
        token,
        createWebSocket: createSpyWebSocketFactory(`chrome-extension://${TEST_EXT_ID}`, log),
        handlers: {
          list_notebooks: async () => {
            listCalls += 1;
            return notebooks;
          }
        }
      });

      await nodeA.start();
      await nodeB.start();
      try {
        assert.equal(nodeA.role, 'hub');
        assert.equal(nodeB.role, 'peer');

        await client.connect();

        const [resA, resB] = await Promise.all([
          nodeA.call('list_notebooks', {}),
          nodeB.call('list_notebooks', {})
        ]);

        assert.deepEqual(resA, notebooks);
        assert.deepEqual(resB, notebooks);
        assert.equal(listCalls, 2);

        for (const frameText of [...log.sent, ...log.received]) {
          assert.equal(frameText.includes(token), false, 'Raw token must never appear on the wire');
        }

        // Replay attack: re-deliver an already-processed rpc_request frame with same seq
        const capturedRpcRaw = log.received.find(raw => JSON.parse(raw).type === 'rpc_request');
        assert.ok(capturedRpcRaw, 'Expected a captured rpc_request frame');

        const sentCountBeforeReplay = log.sent.length;
        const activeWs = log.sockets[log.sockets.length - 1];
        activeWs.dispatchEvent(new MessageEvent('message', { data: capturedRpcRaw }));

        const replayReplyRaw = await waitForCondition(() =>
          log.sent.slice(sentCountBeforeReplay).find(raw => {
            const msg = JSON.parse(raw);
            return msg.type === 'rpc_response' || msg.type === 'e2e_error';
          })
        );
        const replayReply = JSON.parse(replayReplyRaw);
        const replyCode = replayReply.error?.code || replayReply.code;
        assert.ok(
          replyCode === 'REPLAY_REJECTED' || replyCode === 'AUTH_FAILED',
          `Expected REPLAY_REJECTED or AUTH_FAILED, got ${replyCode}`
        );
        assert.equal(listCalls, 2, 'Replayed rpc_request must not execute handler again');
      } finally {
        await client.disconnect();
        await nodeB.stop();
        await nodeA.stop();
      }
    });

    it('rotates token safely: old HUB rejects mismatched token with auth error & backoff, new HUB succeeds after failover', async () => {
      const tokenT1 = McpProtocol.generateBridgeToken();
      const tokenT2 = McpProtocol.generateBridgeToken();
      const port = await getFreePort();

      const nodeA = new BridgeNode({
        token: tokenT1,
        extensionId: TEST_EXT_ID,
        host: '127.0.0.1',
        port
      });

      const client = new McpBridgeClient({
        url: `ws://127.0.0.1:${port}/extension`,
        token: tokenT1,
        reconnectDelayMs: 40,
        maxReconnectDelayMs: 400,
        createWebSocket: createSpyWebSocketFactory(`chrome-extension://${TEST_EXT_ID}`),
        handlers: {
          list_notebooks: async () => [{ id: 'nb-rot', title: 'Rotated' }]
        }
      });

      await nodeA.start();
      await client.connect();
      const nodeC = new BridgeNode({
        token: tokenT2,
        extensionId: TEST_EXT_ID,
        host: '127.0.0.1',
        port
      });

      try {
        assert.deepEqual(await nodeA.call('list_notebooks', {}), [{ id: 'nb-rot', title: 'Rotated' }]);

        await client.rotateToken(tokenT2);
        await nodeC.start();
        assert.equal(nodeC.role, 'peer');

        // Old HUB (tokenT1) must reject rotated client (tokenT2) with clear auth error and backoff
        await waitForCondition(
          () =>
            client.connected === false &&
            typeof client.lastError === 'string' &&
            /token mismatch|authentication failed/i.test(client.lastError) &&
            client._reconnectAttempts >= 1,
          { timeoutMs: 3000, label: 'client receives auth error and backs off against old HUB' }
        );
        assert.equal(nodeA.activeExtensionWs, null);

        // Once old HUB stops and nodeC (tokenT2) promotes to HUB, client authenticates and serves RPCs
        await nodeA.stop();
        await waitForCondition(() => nodeC.role === 'hub', {
          timeoutMs: 4000,
          label: 'nodeC promotion to hub'
        });

        const resC = await nodeC.call('list_notebooks', {});
        assert.deepEqual(resC, [{ id: 'nb-rot', title: 'Rotated' }]);
        assert.equal(client.connected, true);
        assert.equal(client.lastError, null);
      } finally {
        await client.disconnect();
        await nodeC.stop();
        await nodeA.stop().catch(() => {});
      }
    });

    it('promotes PEER to HUB on HUB stop and resumes serving after extension reconnect', async () => {
      const token = McpProtocol.generateBridgeToken();
      const port = await getFreePort();

      const nodeA = new BridgeNode({ token, extensionId: TEST_EXT_ID, host: '127.0.0.1', port });
      const nodeB = new BridgeNode({ token, extensionId: TEST_EXT_ID, host: '127.0.0.1', port });

      const client = new McpBridgeClient({
        url: `ws://127.0.0.1:${port}/extension`,
        token,
        reconnectDelayMs: 50,
        createWebSocket: createSpyWebSocketFactory(`chrome-extension://${TEST_EXT_ID}`),
        handlers: {
          list_notebooks: async () => [{ id: 'nb-failover', title: 'Survived' }]
        }
      });

      await nodeA.start();
      await nodeB.start();
      await client.connect();
      try {
        assert.equal(nodeA.role, 'hub');
        assert.equal(nodeB.role, 'peer');
        assert.deepEqual(await nodeA.call('list_notebooks', {}), [
          { id: 'nb-failover', title: 'Survived' }
        ]);

        await nodeA.stop();
        await waitForCondition(() => nodeB.role === 'hub', {
          timeoutMs: 4000,
          label: 'nodeB promotion to hub'
        });

        const resB = await nodeB.call('list_notebooks', {});
        assert.deepEqual(resB, [{ id: 'nb-failover', title: 'Survived' }]);
      } finally {
        await client.disconnect();
        await nodeB.stop();
        await nodeA.stop().catch(() => {});
      }
    });
  });

  describe('Port Occupant & delete_sources Safety', () => {
    it('surfaces PORT_OCCUPIED_OTHER_APP when a non-bridge HTTP app occupies the port (W8)', async () => {
      const dummyServer = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('OK');
      });
      await new Promise(resolve => dummyServer.listen(0, '127.0.0.1', resolve));
      const { port } = dummyServer.address();

      const node = new BridgeNode({
        token: McpProtocol.generateBridgeToken(),
        extensionId: TEST_EXT_ID,
        host: '127.0.0.1',
        port
      });

      try {
        await node.start();
        await assert.rejects(
          () => node.call('list_notebooks', {}),
          err => err.code === 'PORT_OCCUPIED_OTHER_APP'
        );
      } finally {
        await node.stop().catch(() => {});
        await new Promise(resolve => dummyServer.close(resolve));
      }
    });

    it('blocks delete_sources when allowDelete is false (default) and aborts between batches of 20', async () => {
      const token = McpProtocol.generateBridgeToken();
      const port = await getFreePort();
      let allowDelete = false;
      const batchCalls = [];

      const hub = new BridgeNode({ token, extensionId: TEST_EXT_ID, host: '127.0.0.1', port });
      const client = new McpBridgeClient({
        url: `ws://127.0.0.1:${port}/extension`,
        token,
        allowDelete: false,
        isDeleteAllowed: () => allowDelete,
        createWebSocket: createSpyWebSocketFactory(`chrome-extension://${TEST_EXT_ID}`),
        handlers: {
          delete_sources: async ({ sourceIds }) => {
            batchCalls.push(sourceIds.length);
            if (batchCalls.length === 1) {
              // Revoke deletion mid-operation after batch 1
              allowDelete = false;
              client.setAllowDelete(false);
            }
            return { deletedCount: sourceIds.length };
          }
        }
      });

      await hub.start();
      await client.connect();
      try {
        await assert.rejects(
          () => hub.call('delete_sources', { notebookId: 'nb-1', sourceIds: ['s1', 's2'] }),
          err => err.code === 'DELETE_DISABLED' || /DELETE_DISABLED/.test(err.message)
        );
        assert.equal(batchCalls.length, 0);

        allowDelete = true;
        client.setAllowDelete(true);
        const ids45 = Array.from({ length: 45 }, (_, i) => `src-${i + 1}`);
        const result = await hub.call('delete_sources', {
          notebookId: 'nb-1',
          sourceIds: ids45
        });

        assert.deepEqual(batchCalls, [20]);
        assert.deepEqual(result, {
          deletedCount: 20,
          remainingCount: 25,
          abortedBecauseDeleteDisabled: true
        });
      } finally {
        await client.disconnect();
        await hub.stop();
      }
    });
  });
});
