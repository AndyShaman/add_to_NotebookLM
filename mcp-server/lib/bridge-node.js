'use strict';

const crypto = require('node:crypto');
const ServerProtocol = require('./protocol.js');
const WsFraming = require('./ws-framing.js');

const MAX_SESSIONS_PER_PEER = 16;
const DEFAULT_EXTENSION_AUTH_TIMEOUT_MS = 5000;
const DEFAULT_MAX_PENDING_EXTENSION_SOCKETS = 4;

function makeError(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

class AgentSession {
  constructor({ token, coldStartWaitMs, sendRaw }) {
    this.token = token || '';
    this.coldStartWaitMs = coldStartWaitMs;
    this.sendRaw = sendRaw;

    this.extensionOnline = false;
    this.authState = 'idle'; // 'idle' | 'handshaking' | 'ready'
    this.sessionId = null;
    this.agentNonce = null;
    this.sessionKey = null;
    this.seq = 0;
    this.lastResSeq = 0;

    this._handshakePromise = null;
    this._handshakeResolve = null;
    this._handshakeReject = null;
    this._handshakeTimer = null;

    this._onlineWaiters = new Set();
    this._pendingRpcs = new Map();
    this._inFlightCount = 0;
  }

  ownsSessionId(sessionId) {
    return Boolean(sessionId && this.sessionId && sessionId === this.sessionId);
  }

  _resetAuth(reasonError = null, { notifyClose = false } = {}) {
    if (this._handshakeTimer) {
      clearTimeout(this._handshakeTimer);
      this._handshakeTimer = null;
    }
    const rejectHs = this._handshakeReject;
    this._handshakePromise = null;
    this._handshakeResolve = null;
    this._handshakeReject = null;

    const prevSessionId = this.sessionId;
    this.authState = 'idle';
    this.sessionId = null;
    this.sessionKey = null;
    this.agentNonce = null;
    this.seq = 0;
    this.lastResSeq = 0;

    if (notifyClose && prevSessionId) {
      try {
        this.sendRaw({ type: 'session_closed', sessionId: prevSessionId });
      } catch (e) {
        // Ignore transport errors while notifying session cleanup
      }
    }

    if (rejectHs && reasonError) {
      rejectHs(reasonError);
    }

    if (reasonError) {
      for (const [id, entry] of this._pendingRpcs.entries()) {
        clearTimeout(entry.timer);
        this._pendingRpcs.delete(id);
        entry.reject(reasonError);
      }
    }
  }

  onExtensionOnline() {
    // Any fresh extension connection invalidates previous session keys (handles token rotation cleanly)
    this._resetAuth(makeError('EXTENSION_RECONNECTED', 'Chrome extension reconnected'));
    this.extensionOnline = true;
    for (const waiter of Array.from(this._onlineWaiters)) {
      clearTimeout(waiter.timer);
      this._onlineWaiters.delete(waiter);
      waiter.resolve();
    }
  }

  onExtensionOffline(code = 'EXTENSION_DISCONNECTED', message = 'Chrome extension disconnected') {
    this.extensionOnline = false;
    this._resetAuth(makeError(code, message));
  }

  onShutdown() {
    this.extensionOnline = false;
    const stopErr = makeError('BRIDGE_STOPPED', 'MCP bridge stopped');
    for (const waiter of Array.from(this._onlineWaiters)) {
      clearTimeout(waiter.timer);
      this._onlineWaiters.delete(waiter);
      waiter.reject(stopErr);
    }
    this._resetAuth(stopErr);
  }

  waitForExtensionOnline(timeoutMs) {
    if (this.extensionOnline) {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          this._onlineWaiters.delete(waiter);
          reject(
            makeError(
              'WAITING_FOR_CHROME',
              'Chrome extension is not connected. Open Chrome and enable the Local MCP Bridge in extension settings.'
            )
          );
        }, timeoutMs)
      };
      if (typeof waiter.timer.unref === 'function') waiter.timer.unref();
      this._onlineWaiters.add(waiter);
    });
  }

  ensureAuthenticated() {
    if (this.authState === 'ready' && this.sessionKey) {
      return Promise.resolve();
    }
    if (this.authState === 'handshaking' && this._handshakePromise) {
      return this._handshakePromise;
    }

    this.authState = 'handshaking';
    this.sessionId = crypto.randomUUID();
    this.agentNonce = ServerProtocol.generateNonceHex();
    this.sessionKey = null;
    this.seq = 0;
    this.lastResSeq = 0;

    const promise = new Promise((resolve, reject) => {
      this._handshakeResolve = resolve;
      this._handshakeReject = reject;
      this._handshakeTimer = setTimeout(() => {
        this._resetAuth(makeError('HANDSHAKE_TIMEOUT', 'Timed out waiting for E2E handshake'), {
          notifyClose: true
        });
      }, 10000);
      if (typeof this._handshakeTimer.unref === 'function') this._handshakeTimer.unref();
    });
    this._handshakePromise = promise;

    const sent = this.sendRaw({
      type: 'e2e_hello',
      sessionId: this.sessionId,
      protocolVersion: ServerProtocol.PROTOCOL_VERSION,
      agentNonce: this.agentNonce
    });

    if (!sent) {
      this._resetAuth(makeError('EXTENSION_OFFLINE', 'Chrome extension is not connected'));
    }

    return promise;
  }

  handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'extension_online') {
      this.onExtensionOnline();
      return;
    }

    if (msg.type === 'extension_offline') {
      this.onExtensionOffline();
      return;
    }

    if (msg.type === 'e2e_challenge') {
      if (this.authState !== 'handshaking' || msg.sessionId !== this.sessionId) return;

      if (msg.protocolVersion !== ServerProtocol.PROTOCOL_VERSION) {
        this._resetAuth(
          makeError(
            'PROTOCOL_MISMATCH',
            `Unsupported extension protocol version: ${msg.protocolVersion}`
          ),
          { notifyClose: true }
        );
        return;
      }

      if (typeof msg.extNonce !== 'string' || !msg.extNonce || typeof msg.extProof !== 'string') {
        this._resetAuth(makeError('AUTH_FAILED', 'Malformed e2e_challenge from extension'), {
          notifyClose: true
        });
        return;
      }

      const expectedExtProof = ServerProtocol.makeExtProof(
        this.token,
        ServerProtocol.PROTOCOL_VERSION,
        this.sessionId,
        this.agentNonce,
        msg.extNonce
      );

      if (!ServerProtocol.timingSafeEqualHex(msg.extProof, expectedExtProof)) {
        // Reject rogue/mismatched extension immediately — NEVER send agentProof or rpc_request
        this._resetAuth(
          makeError('AUTH_FAILED', 'Extension proof verification failed (token mismatch)'),
          { notifyClose: true }
        );
        return;
      }

      const agentProof = ServerProtocol.makeAgentProof(
        this.token,
        ServerProtocol.PROTOCOL_VERSION,
        this.sessionId,
        this.agentNonce,
        msg.extNonce
      );
      this.sessionKey = ServerProtocol.deriveSessionKey(
        this.token,
        this.sessionId,
        this.agentNonce,
        msg.extNonce
      );

      const sent = this.sendRaw({
        type: 'e2e_verify',
        sessionId: this.sessionId,
        agentProof
      });
      if (!sent) {
        this._resetAuth(makeError('EXTENSION_DISCONNECTED', 'Failed to send e2e_verify'));
      }
      return;
    }

    if (msg.type === 'e2e_ready') {
      if (this.authState !== 'handshaking' || msg.sessionId !== this.sessionId) return;
      if (
        !this.sessionKey ||
        typeof msg.readyProof !== 'string' ||
        msg.protocolVersion !== ServerProtocol.PROTOCOL_VERSION
      ) {
        this._resetAuth(makeError('AUTH_FAILED', 'Missing or malformed e2e_ready proof'), {
          notifyClose: true
        });
        return;
      }
      const expectedReadyProof = ServerProtocol.makeReadyProof(
        this.sessionKey,
        this.sessionId,
        ServerProtocol.PROTOCOL_VERSION,
        Boolean(msg.allowDelete)
      );
      if (!ServerProtocol.timingSafeEqualHex(msg.readyProof, expectedReadyProof)) {
        this._resetAuth(makeError('AUTH_FAILED', 'Invalid e2e_ready proof from extension'), {
          notifyClose: true
        });
        return;
      }
      if (this._handshakeTimer) {
        clearTimeout(this._handshakeTimer);
        this._handshakeTimer = null;
      }
      this.authState = 'ready';
      const resolveHs = this._handshakeResolve;
      this._handshakeResolve = null;
      this._handshakeReject = null;
      this._handshakePromise = null;
      if (resolveHs) resolveHs();
      return;
    }

    if (msg.type === 'e2e_error') {
      if (msg.sessionId && msg.sessionId !== this.sessionId) return;
      const err = makeError(msg.code || 'AUTH_FAILED', msg.message || msg.code || 'Auth failed');
      if (msg.code === 'EXTENSION_OFFLINE') {
        this.extensionOnline = false;
      }
      this._resetAuth(err);
      return;
    }

    if (msg.type === 'rpc_response') {
      if (msg.sessionId !== this.sessionId) return;
      const pending = this._pendingRpcs.get(msg.id);
      if (!pending) return;

      if (
        this.authState !== 'ready' ||
        !this.sessionKey ||
        !Number.isSafeInteger(msg.resSeq) ||
        msg.resSeq <= 0 ||
        typeof msg.mac !== 'string'
      ) {
        clearTimeout(pending.timer);
        this._pendingRpcs.delete(msg.id);
        const err = makeError('AUTH_FAILED', 'Missing or malformed rpc_response authentication');
        this._resetAuth(err);
        pending.reject(err);
        return;
      }

      const ok = Boolean(msg.ok);
      const payload = ok ? (msg.result ?? null) : (msg.error ?? null);
      const expectedMac = ServerProtocol.makeRpcResponseMac(
        this.sessionKey,
        this.sessionId,
        msg.resSeq,
        msg.id,
        ok,
        payload
      );

      if (!ServerProtocol.timingSafeEqualHex(msg.mac, expectedMac)) {
        clearTimeout(pending.timer);
        this._pendingRpcs.delete(msg.id);
        const err = makeError('AUTH_FAILED', 'Invalid rpc_response MAC');
        this._resetAuth(err);
        pending.reject(err);
        return;
      }

      if (msg.resSeq <= this.lastResSeq) {
        clearTimeout(pending.timer);
        this._pendingRpcs.delete(msg.id);
        pending.reject(
          makeError('REPLAY_REJECTED', 'Replayed or out-of-order rpc_response sequence')
        );
        return;
      }

      this.lastResSeq = msg.resSeq;
      clearTimeout(pending.timer);
      this._pendingRpcs.delete(msg.id);
      if (ok) {
        pending.resolve(msg.result);
      } else {
        const errCode = msg.error?.code || 'RPC_ERROR';
        const errMsg = msg.error?.message || errCode;
        if (errCode === 'AUTH_FAILED') {
          this.authState = 'idle';
          this.sessionKey = null;
          this.lastResSeq = 0;
        }
        pending.reject(makeError(errCode, errMsg));
      }
    }
  }

  async call(method, params = {}) {
    if (!this.token) {
      throw makeError('TOKEN_MISSING', 'NLM_BRIDGE_TOKEN environment variable is required');
    }

    const validationError = ServerProtocol.validateToolParams(method, params);
    if (validationError) {
      throw makeError(validationError.code, validationError.message);
    }

    if (this._inFlightCount >= ServerProtocol.MAX_PENDING_PER_SESSION) {
      throw makeError(
        'TOO_MANY_PENDING',
        `Too many concurrent requests (limit ${ServerProtocol.MAX_PENDING_PER_SESSION})`
      );
    }

    this._inFlightCount += 1;
    try {
      const callStart = Date.now();
      await this.waitForExtensionOnline(this.coldStartWaitMs);

      await this.ensureAuthenticated();
      const totalElapsed = Date.now() - callStart;

      if (this.authState !== 'ready' || !this.sessionKey) {
        throw makeError('AUTH_FAILED', 'Session authentication was reset');
      }

      const seq = ++this.seq;
      const id = crypto.randomUUID();
      const safeParams = params ?? {};
      const mac = ServerProtocol.makeRpcMac(
        this.sessionKey,
        this.sessionId,
        seq,
        id,
        method,
        safeParams
      );

      const frame = {
        type: 'rpc_request',
        sessionId: this.sessionId,
        id,
        seq,
        method,
        params: safeParams,
        mac
      };

      const frameBytes = Buffer.byteLength(JSON.stringify(frame), 'utf8');
      if (frameBytes > ServerProtocol.MAX_WS_PAYLOAD_BYTES) {
        throw makeError(
          'PAYLOAD_TOO_LARGE',
          `Serialized RPC frame (${frameBytes} bytes) exceeds maximum WebSocket payload (${ServerProtocol.MAX_WS_PAYLOAD_BYTES} bytes)`
        );
      }

      const baseTimeoutMs =
        method === 'ask_notebook' || method === 'add_tab_pdf'
          ? ServerProtocol.LONG_RPC_TIMEOUT_MS
          : ServerProtocol.DEFAULT_RPC_TIMEOUT_MS;
      const timeoutMs = Math.max(10000, baseTimeoutMs - totalElapsed);

      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this._pendingRpcs.delete(id);
          reject(makeError('RPC_TIMEOUT', `Tool "${method}" timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();

        this._pendingRpcs.set(id, { resolve, reject, timer });

        const sent = this.sendRaw(frame);

        if (!sent) {
          clearTimeout(timer);
          this._pendingRpcs.delete(id);
          reject(makeError('EXTENSION_DISCONNECTED', 'Bridge transport is not connected'));
        }
      });
    } finally {
      this._inFlightCount = Math.max(0, this._inFlightCount - 1);
    }
  }
}

class BridgeNode {
  constructor({
    token = '',
    extensionId = ServerProtocol.DEFAULT_EXTENSION_ID,
    host = '127.0.0.1',
    port = ServerProtocol.DEFAULT_PORT,
    coldStartWaitMs = ServerProtocol.COLD_START_WAIT_MS,
    failoverJitterMinMs = 100,
    failoverJitterMaxMs = 400,
    extensionAuthTimeoutMs = DEFAULT_EXTENSION_AUTH_TIMEOUT_MS,
    maxPendingExtensionSockets = DEFAULT_MAX_PENDING_EXTENSION_SOCKETS
  } = {}) {
    this.token = token || '';
    this.extensionId = extensionId || ServerProtocol.DEFAULT_EXTENSION_ID;
    this.host = host;
    this.port = Number(port) || ServerProtocol.DEFAULT_PORT;
    this.coldStartWaitMs = coldStartWaitMs;
    this.failoverJitterMinMs = failoverJitterMinMs;
    this.failoverJitterMaxMs = failoverJitterMaxMs;
    this.extensionAuthTimeoutMs = Math.max(50, Number(extensionAuthTimeoutMs) || DEFAULT_EXTENSION_AUTH_TIMEOUT_MS);
    this.maxPendingExtensionSockets = Math.max(
      1,
      Math.floor(Number(maxPendingExtensionSockets) || DEFAULT_MAX_PENDING_EXTENSION_SOCKETS)
    );

    this.role = 'idle'; // 'idle' | 'hub' | 'peer' | 'port_occupied'
    this.portOccupiedError = null;
    this.stopping = false;
    this._startPromise = null;
    this._startError = null;

    this.hubServer = null;
    this.activeExtensionWs = null;
    this.pendingExtensionSockets = new Map();
    this.peers = new Set();
    this.sessionToPeer = new Map();
    this.peerSessions = new Map();

    this.peerWs = null;
    this._failoverTimer = null;

    this.localSession = new AgentSession({
      token: this.token,
      coldStartWaitMs: this.coldStartWaitMs,
      sendRaw: msg => this._sendFromLocalSession(msg)
    });
  }

  start() {
    this.stopping = false;
    this.portOccupiedError = null;
    this._startError = null;
    const p = this._tryStartHubOrJoin().catch(err => {
      this._startError = err;
      throw err;
    });
    this._startPromise = p;
    return p;
  }

  async _tryStartHubOrJoin(attempt = 0) {
    if (this.stopping) return;

    try {
      const hub = await WsFraming.createWsServer({
        host: this.host,
        port: this.port,
        maxPayloadBytes: ServerProtocol.MAX_WS_PAYLOAD_BYTES,
        verifyUpgrade: req => this._verifyUpgrade(req),
        extraUpgradeHeaders: { 'x-nlm-bridge-hub': '1' },
        onConnection: (ws, req) => this._onHubConnection(ws, req)
      });

      if (this.stopping) {
        await hub.close();
        return;
      }

      this.hubServer = hub;
      this.role = 'hub';
      this.portOccupiedError = null;
      return;
    } catch (err) {
      if (err.code !== 'EADDRINUSE') {
        throw err;
      }
    }

    // Port already bound: attempt to join an existing HUB as PEER
    try {
      const peerWs = await WsFraming.connectWsClient({
        host: this.host,
        port: this.port,
        path: '/peer',
        headers: { 'x-nlm-bridge-proto': String(ServerProtocol.PROTOCOL_VERSION) },
        expectedHeader: ['x-nlm-bridge-hub', '1'],
        maxPayloadBytes: ServerProtocol.MAX_WS_PAYLOAD_BYTES,
        timeoutMs: 3000
      });

      if (this.stopping) {
        peerWs.terminate();
        return;
      }

      peerWs.on('message', raw => {
        let msg;
        try {
          msg = JSON.parse(String(raw));
        } catch (e) {
          return;
        }
        this.localSession.handleMessage(msg);
      });

      peerWs.on('close', () => {
        if (this.peerWs !== peerWs) return;
        this.peerWs = null;
        if (this.stopping) return;
        this.role = 'idle';
        this.localSession.onExtensionOffline('HUB_DISCONNECTED', 'Local MCP hub disconnected');
        this._scheduleFailover();
      });

      peerWs.on('error', () => {
        // Close listener handles failover
      });

      if (peerWs.closed) {
        this.role = 'idle';
        this.localSession.onExtensionOffline('HUB_DISCONNECTED', 'Local MCP hub disconnected');
        this._scheduleFailover();
        return;
      }

      this.peerWs = peerWs;
      this.role = 'peer';
      this.portOccupiedError = null;
    } catch (err) {
      if (err.code === 'PORT_OCCUPIED_OTHER_APP') {
        this.role = 'port_occupied';
        this.portOccupiedError = err;
        return;
      }
      if (err.code === 'ECONNREFUSED' && attempt < 5 && !this.stopping) {
        // HUB exited between EADDRINUSE and connect — retry immediately
        await new Promise(r => setTimeout(r, 25));
        return this._tryStartHubOrJoin(attempt + 1);
      }
      throw err;
    }
  }

  _scheduleFailover() {
    if (this.stopping || this._failoverTimer) return;
    const span = Math.max(0, this.failoverJitterMaxMs - this.failoverJitterMinMs);
    const delay = this.failoverJitterMinMs + Math.floor(Math.random() * (span + 1));
    this._failoverTimer = setTimeout(() => {
      this._failoverTimer = null;
      if (!this.stopping) {
        this._tryStartHubOrJoin().catch(() => {
          if (!this.stopping) {
            this._scheduleFailover();
          }
        });
      }
    }, delay);
    if (typeof this._failoverTimer.unref === 'function') this._failoverTimer.unref();
  }

  _verifyUpgrade(req) {
    const urlPath = String(req.url || '/').split('?')[0];
    if (urlPath === '/extension') {
      return req.headers.origin === `chrome-extension://${this.extensionId}`;
    }
    if (urlPath === '/peer') {
      return (
        req.headers.origin === undefined &&
        req.headers['x-nlm-bridge-proto'] === String(ServerProtocol.PROTOCOL_VERSION)
      );
    }
    return false;
  }

  _onHubConnection(ws, req) {
    const urlPath = String(req.url || '/').split('?')[0];
    if (urlPath === '/extension') {
      this._onExtensionSocket(ws);
    } else if (urlPath === '/peer') {
      this._onPeerSocket(ws);
    } else {
      ws.close(1008, 'Invalid path');
    }
  }

  _clearPeerRoutes() {
    this.sessionToPeer.clear();
    for (const set of this.peerSessions.values()) {
      set.clear();
    }
  }

  _rejectPendingExtensionSocket(ws, errorCode, errorMessage, closeReason) {
    const pending = this.pendingExtensionSockets.get(ws);
    if (pending) {
      clearTimeout(pending.timer);
      this.pendingExtensionSockets.delete(ws);
    }
    if (errorCode) {
      try {
        ws.sendJson({
          type: 'hub_auth_error',
          code: errorCode,
          message: errorMessage || errorCode
        });
      } catch (e) {
        // Ignore send errors on closing socket
      }
    }
    try {
      ws.close(1008, closeReason || errorMessage || 'Authentication failed');
    } catch (e) {
      // Ignore close errors
    }
  }

  _promoteExtensionSocket(ws, hubProof) {
    const prev = this.activeExtensionWs;
    // Assign activeExtensionWs BEFORE closing superseded socket (W4 fix)
    this.activeExtensionWs = ws;
    if (prev && prev !== ws) {
      this._clearPeerRoutes();
      prev.close(4001, 'Superseded by newer extension connection');
    }

    ws.sendJson({
      type: 'hub_ready',
      protocolVersion: ServerProtocol.PROTOCOL_VERSION,
      hubProof
    });

    // Notify local session and every connected peer that extension is online (resets old E2E keys)
    this.localSession.onExtensionOnline();
    for (const peerWs of this.peers) {
      peerWs.sendJson({ type: 'extension_online' });
    }
  }

  _onExtensionSocket(ws) {
    if (this.stopping) {
      ws.terminate();
      return;
    }

    // Bound concurrent unauthenticated pending sockets to prevent descriptor exhaustion
    while (this.pendingExtensionSockets.size >= this.maxPendingExtensionSockets) {
      const oldestWs = this.pendingExtensionSockets.keys().next().value;
      if (!oldestWs) break;
      this._rejectPendingExtensionSocket(
        oldestWs,
        'TOO_MANY_PENDING',
        'Evicted due to too many pending extension connections',
        'Too many pending extension connections'
      );
    }

    const hubNonce = ServerProtocol.generateNonceHex();
    const timer = setTimeout(() => {
      if (!this.pendingExtensionSockets.has(ws)) return;
      this._rejectPendingExtensionSocket(
        ws,
        'AUTH_TIMEOUT',
        'Extension authentication timed out',
        'Authentication timeout'
      );
    }, this.extensionAuthTimeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    this.pendingExtensionSockets.set(ws, { hubNonce, timer });

    ws.sendJson({
      type: 'hub_hello',
      protocolVersion: ServerProtocol.PROTOCOL_VERSION,
      hubNonce
    });

    ws.on('message', raw => {
      const pending = this.pendingExtensionSockets.get(ws);
      if (pending) {
        let msg;
        try {
          msg = JSON.parse(String(raw));
        } catch (e) {
          this._rejectPendingExtensionSocket(
            ws,
            'AUTH_FAILED',
            'Malformed JSON during extension authentication',
            'Authentication failed'
          );
          return;
        }
        if (!msg || typeof msg !== 'object') {
          this._rejectPendingExtensionSocket(
            ws,
            'AUTH_FAILED',
            'Invalid message during extension authentication',
            'Authentication failed'
          );
          return;
        }
        if (msg.type === 'ping') {
          return;
        }
        if (msg.type !== 'ext_auth') {
          this._rejectPendingExtensionSocket(
            ws,
            'AUTH_FAILED',
            'Extension must authenticate before sending bridge messages',
            'Authentication required'
          );
          return;
        }
        if (msg.protocolVersion !== ServerProtocol.PROTOCOL_VERSION) {
          this._rejectPendingExtensionSocket(
            ws,
            'PROTOCOL_MISMATCH',
            `Unsupported extension protocol version: ${msg.protocolVersion}`,
            'Protocol mismatch'
          );
          return;
        }
        if (
          !this.token ||
          typeof msg.extNonce !== 'string' ||
          !msg.extNonce ||
          typeof msg.extProof !== 'string' ||
          !msg.extProof
        ) {
          this._rejectPendingExtensionSocket(
            ws,
            'AUTH_FAILED',
            'Missing or malformed extension authentication proof',
            'Authentication failed'
          );
          return;
        }
        const expectedProof = ServerProtocol.makeHubExtProof(
          this.token,
          ServerProtocol.PROTOCOL_VERSION,
          pending.hubNonce,
          msg.extNonce
        );
        if (!ServerProtocol.timingSafeEqualHex(msg.extProof, expectedProof)) {
          this._rejectPendingExtensionSocket(
            ws,
            'AUTH_FAILED',
            'Extension authentication failed (token mismatch)',
            'Authentication failed'
          );
          return;
        }

        clearTimeout(pending.timer);
        this.pendingExtensionSockets.delete(ws);

        const hubProof = ServerProtocol.makeHubProof(
          this.token,
          ServerProtocol.PROTOCOL_VERSION,
          pending.hubNonce,
          msg.extNonce
        );
        this._promoteExtensionSocket(ws, hubProof);
        return;
      }

      if (ws !== this.activeExtensionWs) return;
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch (e) {
        return;
      }
      this._routeFromExtension(ws, msg);
    });

    ws.on('close', () => {
      const pending = this.pendingExtensionSockets.get(ws);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingExtensionSockets.delete(ws);
        return;
      }
      if (ws !== this.activeExtensionWs) return;
      this.activeExtensionWs = null;
      this._clearPeerRoutes();
      this.localSession.onExtensionOffline();
      for (const peerWs of this.peers) {
        peerWs.sendJson({ type: 'extension_offline' });
      }
    });

    ws.on('error', () => {
      // Handled by close listener
    });
  }

  _onPeerSocket(peerWs) {
    this.peers.add(peerWs);
    const ownedSessions = new Set();
    this.peerSessions.set(peerWs, ownedSessions);

    if (this.activeExtensionWs) {
      peerWs.sendJson({ type: 'extension_online' });
    }

    peerWs.on('message', raw => {
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch (e) {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'ping') {
        peerWs.sendJson({ type: 'pong', ts: msg.ts });
        return;
      }
      if (typeof msg.sessionId !== 'string' || !msg.sessionId) {
        peerWs.sendJson({
          type: 'e2e_error',
          sessionId: msg.sessionId,
          code: 'AUTH_FAILED',
          message: 'Missing or invalid sessionId'
        });
        return;
      }

      if (this.localSession.ownsSessionId(msg.sessionId)) {
        peerWs.sendJson({
          type: 'e2e_error',
          sessionId: msg.sessionId,
          code: 'AUTH_FAILED',
          message: 'Session ID is owned by HUB'
        });
        return;
      }

      const existingOwner = this.sessionToPeer.get(msg.sessionId);
      if (existingOwner && existingOwner !== peerWs) {
        peerWs.sendJson({
          type: 'e2e_error',
          sessionId: msg.sessionId,
          code: 'AUTH_FAILED',
          message: 'Session ID is owned by another peer'
        });
        return;
      }

      if (msg.type === 'session_closed') {
        if (existingOwner === peerWs) {
          ownedSessions.delete(msg.sessionId);
          this.sessionToPeer.delete(msg.sessionId);
          if (this.activeExtensionWs) {
            this.activeExtensionWs.sendJson({ type: 'session_closed', sessionId: msg.sessionId });
          }
        }
        return;
      }

      if (!existingOwner) {
        if (ownedSessions.size >= MAX_SESSIONS_PER_PEER) {
          peerWs.sendJson({
            type: 'e2e_error',
            sessionId: msg.sessionId,
            code: 'TOO_MANY_SESSIONS',
            message: `Peer exceeded maximum sessions (${MAX_SESSIONS_PER_PEER})`
          });
          return;
        }
        this.sessionToPeer.set(msg.sessionId, peerWs);
        ownedSessions.add(msg.sessionId);
      }

      if (this.activeExtensionWs) {
        const sent = this.activeExtensionWs.sendJson(msg);
        if (!sent) {
          peerWs.sendJson({
            type: 'e2e_error',
            sessionId: msg.sessionId,
            code: 'TRANSPORT_OVERLOADED',
            message: 'Extension transport write buffer overloaded'
          });
        }
      } else {
        peerWs.sendJson({
          type: 'e2e_error',
          sessionId: msg.sessionId,
          code: 'EXTENSION_OFFLINE',
          message: 'Chrome extension is not connected'
        });
      }
    });

    peerWs.on('close', () => {
      this.peers.delete(peerWs);
      this.peerSessions.delete(peerWs);
      for (const sid of ownedSessions) {
        if (this.sessionToPeer.get(sid) === peerWs) {
          this.sessionToPeer.delete(sid);
          if (this.activeExtensionWs) {
            this.activeExtensionWs.sendJson({ type: 'session_closed', sessionId: sid });
          }
        }
      }
      ownedSessions.clear();
    });

    peerWs.on('error', () => {
      // Handled by close listener
    });
  }

  _routeFromExtension(ws, msg) {
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'ping') {
      ws.sendJson({ type: 'pong', ts: msg.ts });
      return;
    }

    if (msg.sessionId) {
      if (this.localSession.ownsSessionId(msg.sessionId)) {
        this.localSession.handleMessage(msg);
        return;
      }
      const peerWs = this.sessionToPeer.get(msg.sessionId);
      if (peerWs) {
        const sent = peerWs.sendJson(msg);
        if (msg.type === 'e2e_error' || msg.type === 'session_closed') {
          this.sessionToPeer.delete(msg.sessionId);
          const peerOwned = this.peerSessions.get(peerWs);
          if (peerOwned) {
            peerOwned.delete(msg.sessionId);
          }
        }
        if (!sent) {
          peerWs.close(1008, 'Write buffer overloaded');
        }
      }
    }
  }

  _sendFromLocalSession(msg) {
    if (this.role === 'hub') {
      if (!this.activeExtensionWs) return false;
      return this.activeExtensionWs.sendJson(msg);
    }
    if (this.role === 'peer') {
      if (!this.peerWs) return false;
      return this.peerWs.sendJson(msg);
    }
    return false;
  }

  async call(method, params = {}) {
    if (this.stopping) {
      throw makeError('BRIDGE_STOPPED', 'MCP bridge node has been stopped');
    }
    if (this._startPromise) {
      await this._startPromise;
    }
    if (this.stopping) {
      throw makeError('BRIDGE_STOPPED', 'MCP bridge node has been stopped');
    }
    if (this.role === 'port_occupied') {
      throw (
        this.portOccupiedError ||
        makeError('PORT_OCCUPIED_OTHER_APP', `Port ${this.port} is occupied by another application`)
      );
    }
    if (this._startError) {
      throw this._startError;
    }
    return this.localSession.call(method, params);
  }

  async stop() {
    this.stopping = true;
    this._startPromise = null;
    if (this._failoverTimer) {
      clearTimeout(this._failoverTimer);
      this._failoverTimer = null;
    }

    this.localSession.onShutdown();

    if (this.peerWs) {
      const ws = this.peerWs;
      this.peerWs = null;
      ws.terminate();
    }

    for (const [pendingWs, pending] of Array.from(this.pendingExtensionSockets.entries())) {
      clearTimeout(pending.timer);
      this.pendingExtensionSockets.delete(pendingWs);
      pendingWs.terminate();
    }

    if (this.activeExtensionWs) {
      const extWs = this.activeExtensionWs;
      this.activeExtensionWs = null;
      extWs.terminate();
    }

    for (const peerWs of Array.from(this.peers)) {
      peerWs.terminate();
    }
    this.peers.clear();
    this.sessionToPeer.clear();
    this.peerSessions.clear();

    if (this.hubServer) {
      const srv = this.hubServer;
      this.hubServer = null;
      await srv.close();
    }

    this.role = 'idle';
  }
}

module.exports = BridgeNode;
