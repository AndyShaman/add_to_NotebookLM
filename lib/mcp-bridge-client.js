// Chrome Extension E2E Mutual HMAC-SHA384 WebSocket Client for Local MCP Bridge
// Dual-environment UMD-style export (MV3 Service Worker, Browser, Node.js)

(function (root) {
  'use strict';

  const Protocol =
    (typeof root !== 'undefined' && root.McpProtocol) ||
    (typeof require === 'function' ? require('./mcp-protocol.js') : null);

  const MUTATING_METHODS = new Set([
    'create_notebook',
    'add_url_source',
    'add_text_source',
    'add_tab_pdf'
  ]);
  const DELETE_BATCH_SIZE = 20;
  const HANDSHAKE_TTL_MS = 60000;

  class McpBridgeClient {
    constructor({
      url,
      port = Protocol ? Protocol.DEFAULT_PORT : 18423,
      token = '',
      allowDelete = false,
      isDeleteAllowed = null,
      createWebSocket = null,
      handlers = {},
      reconnectDelayMs = 1500,
      maxReconnectDelayMs = 15000,
      pingIntervalMs = 20000,
      idempotencyStore = null,
      idempotencyTtlMs = 5 * 60 * 1000,
      onStatusChange = null
    } = {}) {
      this.port = Number(port) || (Protocol ? Protocol.DEFAULT_PORT : 18423);
      this.url = url || `ws://127.0.0.1:${this.port}/extension`;
      this.token = String(token || '');
      this.allowDelete = Boolean(allowDelete);
      this.isDeleteAllowed = typeof isDeleteAllowed === 'function' ? isDeleteAllowed : null;
      this.createWebSocket =
        typeof createWebSocket === 'function' ? createWebSocket : targetUrl => new WebSocket(targetUrl);
      this.handlers = handlers || {};
      this.reconnectDelayMs = reconnectDelayMs;
      this.maxReconnectDelayMs = maxReconnectDelayMs;
      this.pingIntervalMs = pingIntervalMs;
      this.idempotencyStore = idempotencyStore;
      this.idempotencyTtlMs = idempotencyTtlMs;
      this.onStatusChange = typeof onStatusChange === 'function' ? onStatusChange : null;

      this.state = 'disconnected';
      this.connected = false;
      this.lastError = null;
      this.shouldReconnect = false;

      this._ws = null;
      this._connectPromise = null;
      this._reconnectTimer = null;
      this._reconnectAttempts = 0;
      this._pingTimer = null;
      this._pendingHandshakes = new Map();
      this._sessions = new Map();
      this._idempotencyCache = new Map();
    }

    getStatus() {
      return {
        state: this.state,
        connected: this.connected,
        activeSessions: this._sessions.size,
        allowDelete: Boolean(this.allowDelete),
        lastError: this.lastError
      };
    }

    _notifyStatus() {
      if (this.onStatusChange) {
        try {
          this.onStatusChange(this.getStatus());
        } catch (e) {
          // Ignore listener errors
        }
      }
    }

    _clearTimers() {
      if (this._reconnectTimer) {
        clearTimeout(this._reconnectTimer);
        this._reconnectTimer = null;
      }
      this._stopPing();
    }

    _startPing() {
      this._stopPing();
      if (!this.pingIntervalMs || this.pingIntervalMs <= 0) return;
      this._pingTimer = setInterval(() => {
        if (this._ws && this._ws.readyState === 1) {
          this._sendJson(this._ws, { type: 'ping', ts: Date.now() });
        }
      }, this.pingIntervalMs);
      if (this._pingTimer && typeof this._pingTimer.unref === 'function') {
        this._pingTimer.unref();
      }
    }

    _stopPing() {
      if (this._pingTimer) {
        clearInterval(this._pingTimer);
        this._pingTimer = null;
      }
    }

    _sendJson(ws, obj) {
      if (!ws || ws.readyState !== 1) return false;
      try {
        ws.send(JSON.stringify(obj));
        return true;
      } catch (e) {
        return false;
      }
    }

    _scheduleReconnect() {
      if (!this.shouldReconnect || this._reconnectTimer) return;
      const delay = Math.min(
        Math.round(this.reconnectDelayMs * Math.pow(1.5, this._reconnectAttempts)),
        this.maxReconnectDelayMs
      );
      this._reconnectAttempts += 1;
      this._reconnectTimer = setTimeout(() => {
        this._reconnectTimer = null;
        if (this.shouldReconnect) {
          this.connect().catch(() => {});
        }
      }, delay);
      if (this._reconnectTimer && typeof this._reconnectTimer.unref === 'function') {
        this._reconnectTimer.unref();
      }
    }

    connect() {
      this.shouldReconnect = true;
      if (this._ws && this._ws.readyState === 1) {
        return Promise.resolve(true);
      }
      if (this._connectPromise) {
        return this._connectPromise;
      }

      if (this._reconnectTimer) {
        clearTimeout(this._reconnectTimer);
        this._reconnectTimer = null;
      }

      this.state = 'connecting';
      this._notifyStatus();

      this._connectPromise = new Promise(resolve => {
        let settled = false;
        const finish = ok => {
          if (settled) return;
          settled = true;
          this._connectPromise = null;
          resolve(ok);
        };

        let ws;
        try {
          ws = this.createWebSocket(this.url);
        } catch (err) {
          this.lastError = err?.message || 'WebSocket creation failed';
          this.connected = false;
          this.state = this.shouldReconnect ? 'waiting' : 'disconnected';
          this._notifyStatus();
          this._scheduleReconnect();
          finish(false);
          return;
        }

        this._ws = ws;

        ws.addEventListener('open', () => {
          if (ws !== this._ws) return;
          this.connected = true;
          this.state = 'connected';
          this.lastError = null;
          this._reconnectAttempts = 0;
          this._startPing();
          this._notifyStatus();
          finish(true);
        });

        ws.addEventListener('message', event => {
          if (ws !== this._ws) return;
          this._handleRawMessage(ws, event.data);
        });

        ws.addEventListener('error', () => {
          if (ws !== this._ws) return;
          this.lastError = 'Local MCP server not reachable';
        });

        ws.addEventListener('close', () => {
          if (ws !== this._ws) return;
          this._ws = null;
          this.connected = false;
          this._stopPing();
          this._pendingHandshakes.clear();
          this._sessions.clear();
          this.state = this.shouldReconnect ? 'waiting' : 'disconnected';
          this._notifyStatus();
          if (this.shouldReconnect) {
            this._scheduleReconnect();
          }
          finish(false);
        });
      });

      return this._connectPromise;
    }

    async _closeSocket(ws, reason = 'Client disconnect') {
      if (!ws || ws.readyState > 1) return;
      await new Promise(resolve => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(finish, 300);
        if (typeof timer.unref === 'function') timer.unref();
        ws.addEventListener('close', finish, { once: true });
        try {
          ws.close(1000, reason);
        } catch (e) {
          finish();
        }
      });
    }

    async disconnect() {
      this.shouldReconnect = false;
      this._clearTimers();
      this._pendingHandshakes.clear();
      this._sessions.clear();

      const ws = this._ws;
      this._ws = null;
      this._connectPromise = null;
      this.connected = false;
      this.state = 'disconnected';
      this._notifyStatus();

      await this._closeSocket(ws, 'Client disconnect');
    }

    async rotateToken(newToken) {
      this.token = String(newToken || '');
      this._pendingHandshakes.clear();
      this._sessions.clear();

      const wasActive = this.shouldReconnect || Boolean(this._ws);
      this._clearTimers();

      const prevWs = this._ws;
      this._ws = null;
      this._connectPromise = null;
      this.connected = false;
      this.state = wasActive ? 'waiting' : 'disconnected';
      this._notifyStatus();

      await this._closeSocket(prevWs, 'Token rotated');

      if (wasActive) {
        this._reconnectAttempts = 0;
        await this.connect();
      }
    }

    setAllowDelete(enabled) {
      this.allowDelete = Boolean(enabled);
      if (this._ws && this._ws.readyState === 1) {
        this._sendJson(this._ws, {
          type: 'status_update',
          allowDelete: this.allowDelete
        });
      }
      this._notifyStatus();
    }

    async setPort(port) {
      const nextPort = Number(port) || (Protocol ? Protocol.DEFAULT_PORT : 18423);
      if (nextPort === this.port && this.url === `ws://127.0.0.1:${nextPort}/extension`) {
        return;
      }
      this.port = nextPort;
      this.url = `ws://127.0.0.1:${nextPort}/extension`;
      if (this.shouldReconnect) {
        const prevWs = this._ws;
        this._ws = null;
        this._connectPromise = null;
        this._clearTimers();
        this._pendingHandshakes.clear();
        this._sessions.clear();
        this.connected = false;
        await this._closeSocket(prevWs, 'Port changed');
        this._reconnectAttempts = 0;
        await this.connect();
      }
    }

    async _checkDeleteAllowed() {
      if (this.isDeleteAllowed) {
        return Boolean(await this.isDeleteAllowed());
      }
      return Boolean(this.allowDelete);
    }

    _prunePendingHandshakes() {
      const now = Date.now();
      for (const [sid, hs] of this._pendingHandshakes.entries()) {
        if (now - hs.createdAt > HANDSHAKE_TTL_MS) {
          this._pendingHandshakes.delete(sid);
        }
      }
    }

    async _getIdempotentResult(key) {
      const now = Date.now();
      const mem = this._idempotencyCache.get(key);
      if (mem) {
        if (mem.expiresAt > now) return { hit: true, result: mem.result };
        this._idempotencyCache.delete(key);
      }
      if (this.idempotencyStore && typeof this.idempotencyStore.get === 'function') {
        try {
          const stored = await this.idempotencyStore.get(key);
          if (stored && stored.expiresAt > now) {
            this._idempotencyCache.set(key, stored);
            return { hit: true, result: stored.result };
          }
        } catch (e) {
          // Ignore storage fallback error
        }
      }
      return { hit: false, result: null };
    }

    async _setIdempotentResult(key, result) {
      const entry = { result, expiresAt: Date.now() + this.idempotencyTtlMs };
      this._idempotencyCache.set(key, entry);
      if (this._idempotencyCache.size > 200) {
        const now = Date.now();
        for (const [k, v] of this._idempotencyCache.entries()) {
          if (v.expiresAt <= now) this._idempotencyCache.delete(k);
        }
      }
      if (this.idempotencyStore && typeof this.idempotencyStore.set === 'function') {
        try {
          await this.idempotencyStore.set(key, entry);
        } catch (e) {
          // Ignore storage fallback error
        }
      }
    }

    _handleRawMessage(ws, rawData) {
      let msg;
      try {
        msg = JSON.parse(String(rawData));
      } catch (e) {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      this._handleMessage(ws, msg).catch(err => {
        if (msg.type === 'rpc_request' && msg.id) {
          this._sendJson(ws, {
            type: 'rpc_response',
            sessionId: msg.sessionId,
            id: msg.id,
            ok: false,
            error: { code: err?.code || 'INTERNAL_ERROR', message: err?.message || String(err) }
          });
        }
      });
    }

    async _handleMessage(ws, msg) {
      switch (msg.type) {
        case 'hub_hello':
          this.connected = true;
          this.state = 'connected';
          this.lastError = null;
          this._notifyStatus();
          return;

        case 'pong':
          return;

        case 'ping':
          this._sendJson(ws, { type: 'pong', ts: msg.ts });
          return;

        case 'e2e_hello': {
          const { sessionId, protocolVersion, agentNonce } = msg;
          if (typeof sessionId !== 'string' || !sessionId || typeof agentNonce !== 'string' || !agentNonce) {
            this._sendJson(ws, {
              type: 'e2e_error',
              sessionId,
              code: 'AUTH_FAILED',
              message: 'Invalid e2e_hello payload'
            });
            return;
          }

          if (protocolVersion !== Protocol.PROTOCOL_VERSION) {
            this._sendJson(ws, {
              type: 'e2e_error',
              sessionId,
              code: 'PROTOCOL_MISMATCH',
              message: `Unsupported protocol version: ${protocolVersion}`
            });
            return;
          }

          if (!this.token) {
            this._sendJson(ws, {
              type: 'e2e_error',
              sessionId,
              code: 'AUTH_FAILED',
              message: 'Extension bridge token is not configured'
            });
            return;
          }

          this._prunePendingHandshakes();
          const extNonce = Protocol.generateNonceHex();
          const extProof = await Protocol.makeExtProof(
            this.token,
            Protocol.PROTOCOL_VERSION,
            sessionId,
            agentNonce,
            extNonce
          );

          this._pendingHandshakes.set(sessionId, {
            agentNonce,
            extNonce,
            createdAt: Date.now()
          });

          this._sendJson(ws, {
            type: 'e2e_challenge',
            sessionId,
            protocolVersion: Protocol.PROTOCOL_VERSION,
            extNonce,
            extProof
          });
          return;
        }

        case 'e2e_verify': {
          const { sessionId, agentProof } = msg;
          const pending = this._pendingHandshakes.get(sessionId);
          this._pendingHandshakes.delete(sessionId);

          if (!pending || !this.token) {
            this._sendJson(ws, {
              type: 'e2e_error',
              sessionId,
              code: 'AUTH_FAILED',
              message: 'No active handshake for session'
            });
            return;
          }

          const expectedAgentProof = await Protocol.makeAgentProof(
            this.token,
            Protocol.PROTOCOL_VERSION,
            sessionId,
            pending.agentNonce,
            pending.extNonce
          );

          if (!Protocol.timingSafeEqualHex(agentProof, expectedAgentProof)) {
            this._sendJson(ws, {
              type: 'e2e_error',
              sessionId,
              code: 'AUTH_FAILED',
              message: 'Invalid agent proof'
            });
            return;
          }

          const sessionKey = await Protocol.deriveSessionKey(
            this.token,
            sessionId,
            pending.agentNonce,
            pending.extNonce
          );

          this._sessions.set(sessionId, {
            sessionKey,
            lastSeq: 0,
            createdAt: Date.now(),
            verifyChain: Promise.resolve()
          });

          const allowDelete = await this._checkDeleteAllowed();
          this._notifyStatus();

          this._sendJson(ws, {
            type: 'e2e_ready',
            sessionId,
            protocolVersion: Protocol.PROTOCOL_VERSION,
            allowDelete
          });
          return;
        }

        case 'rpc_request': {
          const { sessionId, id, seq, method, params, mac } = msg;
          const session = this._sessions.get(sessionId);
          if (!session) {
            this._sendJson(ws, {
              type: 'rpc_response',
              sessionId,
              id,
              ok: false,
              error: { code: 'AUTH_FAILED', message: 'Session not authenticated' }
            });
            return;
          }

          // Serialize seq + MAC verification per session so rapid pipelined frames validate in order
          const verifyTask = session.verifyChain.then(async () => {
            if (!Number.isInteger(seq) || seq <= session.lastSeq) {
              this._sendJson(ws, {
                type: 'rpc_response',
                sessionId,
                id,
                ok: false,
                error: {
                  code: 'REPLAY_REJECTED',
                  message: 'Replay or out-of-order sequence number rejected'
                }
              });
              return false;
            }

            const expectedMac = await Protocol.makeRpcMac(
              session.sessionKey,
              sessionId,
              seq,
              id,
              method,
              params ?? {}
            );

            if (!Protocol.timingSafeEqualHex(mac, expectedMac)) {
              this._sendJson(ws, {
                type: 'rpc_response',
                sessionId,
                id,
                ok: false,
                error: { code: 'AUTH_FAILED', message: 'Invalid RPC frame MAC' }
              });
              return false;
            }

            session.lastSeq = seq;
            return true;
          });

          session.verifyChain = verifyTask.catch(() => false);
          const verified = await verifyTask;
          if (!verified) return;

          await this._executeRpc(ws, sessionId, id, method, params || {});
          return;
        }

        default:
          return;
      }
    }

    async _executeRpc(ws, sessionId, id, method, params) {
      const sendOk = result => {
        this._sendJson(ws, { type: 'rpc_response', sessionId, id, ok: true, result });
      };
      const sendErr = (code, message) => {
        this._sendJson(ws, {
          type: 'rpc_response',
          sessionId,
          id,
          ok: false,
          error: { code, message }
        });
      };

      const handler = this.handlers[method];
      if (typeof handler !== 'function') {
        sendErr('METHOD_NOT_FOUND', `Unsupported MCP tool: ${method}`);
        return;
      }

      // Special security boundary for delete_sources: live check BEFORE every batch of 20
      if (method === 'delete_sources') {
        const initiallyAllowed = await this._checkDeleteAllowed();
        if (!initiallyAllowed) {
          sendErr('DELETE_DISABLED', 'Source deletion is disabled in extension settings');
          return;
        }

        const sourceIds = Array.isArray(params.sourceIds) ? params.sourceIds : [];
        if (sourceIds.length === 0) {
          sendOk({ deletedCount: 0, remainingCount: 0 });
          return;
        }

        let deletedCount = 0;
        let failedCount = 0;
        try {
          for (let i = 0; i < sourceIds.length; i += DELETE_BATCH_SIZE) {
            const allowedNow = await this._checkDeleteAllowed();
            if (!allowedNow) {
              sendOk({
                deletedCount,
                remainingCount: Math.max(0, sourceIds.length - deletedCount),
                abortedBecauseDeleteDisabled: true
              });
              return;
            }

            const batch = sourceIds.slice(i, i + DELETE_BATCH_SIZE);
            const batchResult = await handler({ ...params, sourceIds: batch });
            if (batchResult && typeof batchResult.deletedCount === 'number') {
              deletedCount += batchResult.deletedCount;
            } else {
              deletedCount += batch.length;
            }
            if (batchResult && typeof batchResult.failedCount === 'number') {
              failedCount += batchResult.failedCount;
            }
          }

          const finalResult = {
            deletedCount,
            remainingCount: Math.max(0, sourceIds.length - deletedCount)
          };
          if (failedCount > 0) {
            finalResult.failedCount = failedCount;
          }
          sendOk(finalResult);
        } catch (err) {
          sendErr(err?.code || 'HANDLER_ERROR', err?.message || String(err));
        }
        return;
      }

      // Idempotency cache for mutating calls carrying requestId
      const requestId =
        MUTATING_METHODS.has(method) && typeof params.requestId === 'string' && params.requestId
          ? `mcp_idem_${method}_${params.requestId}`
          : null;

      if (requestId) {
        const cached = await this._getIdempotentResult(requestId);
        if (cached.hit) {
          sendOk(cached.result);
          return;
        }
      }

      try {
        const result = await handler(params);
        if (requestId) {
          await this._setIdempotentResult(requestId, result);
        }
        sendOk(result);
      } catch (err) {
        sendErr(err?.code || 'HANDLER_ERROR', err?.message || String(err));
      }
    }
  }

  if (typeof root !== 'undefined') root.McpBridgeClient = McpBridgeClient;
  if (typeof module !== 'undefined' && module.exports) module.exports = McpBridgeClient;
})(typeof globalThis !== 'undefined' ? globalThis : self);
