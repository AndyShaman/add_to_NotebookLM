'use strict';

const crypto = require('node:crypto');
const ServerProtocol = require('./protocol.js');
const WsFraming = require('./ws-framing.js');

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

    this._handshakePromise = null;
    this._handshakeResolve = null;
    this._handshakeReject = null;
    this._handshakeTimer = null;

    this._onlineWaiters = new Set();
    this._pendingRpcs = new Map();
  }

  ownsSessionId(sessionId) {
    return Boolean(sessionId && this.sessionId && sessionId === this.sessionId);
  }

  _resetAuth(reasonError = null) {
    if (this._handshakeTimer) {
      clearTimeout(this._handshakeTimer);
      this._handshakeTimer = null;
    }
    const rejectHs = this._handshakeReject;
    this._handshakePromise = null;
    this._handshakeResolve = null;
    this._handshakeReject = null;

    this.authState = 'idle';
    this.sessionKey = null;
    this.agentNonce = null;
    this.seq = 0;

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

    this._handshakePromise = new Promise((resolve, reject) => {
      this._handshakeResolve = resolve;
      this._handshakeReject = reject;
      this._handshakeTimer = setTimeout(() => {
        this._resetAuth(makeError('HANDSHAKE_TIMEOUT', 'Timed out waiting for E2E handshake'));
      }, 10000);
      if (typeof this._handshakeTimer.unref === 'function') this._handshakeTimer.unref();
    });

    const sent = this.sendRaw({
      type: 'e2e_hello',
      sessionId: this.sessionId,
      protocolVersion: ServerProtocol.PROTOCOL_VERSION,
      agentNonce: this.agentNonce
    });

    if (!sent) {
      this._resetAuth(makeError('EXTENSION_OFFLINE', 'Chrome extension is not connected'));
    }

    return this._handshakePromise;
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

    if (msg.type === 'status_update') {
      return;
    }

    if (msg.type === 'e2e_challenge') {
      if (this.authState !== 'handshaking' || msg.sessionId !== this.sessionId) return;

      if (msg.protocolVersion !== ServerProtocol.PROTOCOL_VERSION) {
        this._resetAuth(
          makeError(
            'PROTOCOL_MISMATCH',
            `Unsupported extension protocol version: ${msg.protocolVersion}`
          )
        );
        return;
      }

      if (typeof msg.extNonce !== 'string' || !msg.extNonce || typeof msg.extProof !== 'string') {
        this._resetAuth(makeError('AUTH_FAILED', 'Malformed e2e_challenge from extension'));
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
          makeError('AUTH_FAILED', 'Extension proof verification failed (token mismatch)')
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
      if (msg.sessionId && msg.sessionId !== this.sessionId) return;
      const pending = this._pendingRpcs.get(msg.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this._pendingRpcs.delete(msg.id);
      if (msg.ok) {
        pending.resolve(msg.result);
      } else {
        const errCode = msg.error?.code || 'RPC_ERROR';
        const errMsg = msg.error?.message || errCode;
        if (errCode === 'AUTH_FAILED') {
          this.authState = 'idle';
          this.sessionKey = null;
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

    if (this._pendingRpcs.size >= ServerProtocol.MAX_PENDING_PER_SESSION) {
      throw makeError(
        'TOO_MANY_PENDING',
        `Too many concurrent requests (limit ${ServerProtocol.MAX_PENDING_PER_SESSION})`
      );
    }

    await this.waitForExtensionOnline(this.coldStartWaitMs);
    await this.ensureAuthenticated();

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

    const timeoutMs =
      method === 'ask_notebook' || method === 'add_tab_pdf'
        ? ServerProtocol.LONG_RPC_TIMEOUT_MS
        : ServerProtocol.DEFAULT_RPC_TIMEOUT_MS;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pendingRpcs.delete(id);
        reject(makeError('RPC_TIMEOUT', `Tool "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      this._pendingRpcs.set(id, { resolve, reject, timer });

      const sent = this.sendRaw({
        type: 'rpc_request',
        sessionId: this.sessionId,
        id,
        seq,
        method,
        params: safeParams,
        mac
      });

      if (!sent) {
        clearTimeout(timer);
        this._pendingRpcs.delete(id);
        reject(makeError('EXTENSION_DISCONNECTED', 'Bridge transport is not connected'));
      }
    });
  }
}

class BridgeNode {
  constructor({
    token = '',
    extensionId = ServerProtocol.DEFAULT_EXTENSION_ID,
    host = '127.0.0.1',
    port = ServerProtocol.DEFAULT_PORT,
    coldStartWaitMs = ServerProtocol.COLD_START_WAIT_MS,
    failoverJitterMinMs = 80,
    failoverJitterMaxMs = 250
  } = {}) {
    this.token = token || '';
    this.extensionId = extensionId || ServerProtocol.DEFAULT_EXTENSION_ID;
    this.host = host;
    this.port = Number(port) || ServerProtocol.DEFAULT_PORT;
    this.coldStartWaitMs = coldStartWaitMs;
    this.failoverJitterMinMs = failoverJitterMinMs;
    this.failoverJitterMaxMs = failoverJitterMaxMs;

    this.role = 'idle'; // 'idle' | 'hub' | 'peer' | 'port_occupied'
    this.portOccupiedError = null;
    this.stopping = false;

    this.hubServer = null;
    this.activeExtensionWs = null;
    this.peers = new Set();
    this.sessionToPeer = new Map();

    this.peerWs = null;
    this._failoverTimer = null;

    this.localSession = new AgentSession({
      token: this.token,
      coldStartWaitMs: this.coldStartWaitMs,
      sendRaw: msg => this._sendFromLocalSession(msg)
    });
  }

  async start() {
    this.stopping = false;
    this.portOccupiedError = null;
    await this._tryStartHubOrJoin();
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

      this.peerWs = peerWs;
      this.role = 'peer';
      this.portOccupiedError = null;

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

  _onExtensionSocket(ws) {
    const prev = this.activeExtensionWs;
    // Assign activeExtensionWs BEFORE closing superseded socket (W4 fix)
    this.activeExtensionWs = ws;
    if (prev && prev !== ws) {
      prev.close(1000, 'Superseded by newer extension connection');
    }

    ws.sendJson({ type: 'hub_hello', protocolVersion: ServerProtocol.PROTOCOL_VERSION });

    // Notify local session and every connected peer that extension is online (resets old E2E keys)
    this.localSession.onExtensionOnline();
    for (const peerWs of this.peers) {
      peerWs.sendJson({ type: 'extension_online' });
    }

    ws.on('message', raw => {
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
      if (ws !== this.activeExtensionWs) return;
      this.activeExtensionWs = null;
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
      if (msg.sessionId) {
        this.sessionToPeer.set(msg.sessionId, peerWs);
      }
      if (this.activeExtensionWs) {
        this.activeExtensionWs.sendJson(msg);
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
      for (const [sid, owner] of this.sessionToPeer.entries()) {
        if (owner === peerWs) {
          this.sessionToPeer.delete(sid);
        }
      }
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

    if (msg.type === 'status_update') {
      this.localSession.handleMessage(msg);
      for (const peerWs of this.peers) {
        peerWs.sendJson(msg);
      }
      return;
    }

    if (msg.sessionId) {
      if (this.localSession.ownsSessionId(msg.sessionId)) {
        this.localSession.handleMessage(msg);
        return;
      }
      const peerWs = this.sessionToPeer.get(msg.sessionId);
      if (peerWs) {
        peerWs.sendJson(msg);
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
    if (this.role === 'port_occupied') {
      throw (
        this.portOccupiedError ||
        makeError('PORT_OCCUPIED_OTHER_APP', `Port ${this.port} is occupied by another application`)
      );
    }
    return this.localSession.call(method, params);
  }

  async stop() {
    this.stopping = true;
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

    if (this.hubServer) {
      const srv = this.hubServer;
      this.hubServer = null;
      await srv.close();
    }

    this.role = 'idle';
  }
}

module.exports = BridgeNode;
