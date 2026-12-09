#!/usr/bin/env node
'use strict';

const ServerProtocol = require('../lib/protocol.js');
const BridgeNode = require('../lib/bridge-node.js');
const McpStdioServer = require('../lib/mcp-stdio.js');

const VERSION = require('../package.json').version;

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--version') || args.includes('-v')) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write(
      [
        `add-to-notebooklm-mcp v${VERSION}`,
        '',
        'Zero-dependency local MCP stdio bridge for the Add to NotebookLM (Gemini Notebook) Chrome extension.',
        '',
        'Environment variables:',
        '  NLM_BRIDGE_TOKEN   Secret 384-bit bridge token copied from extension settings (required)',
        `  NLM_EXTENSION_ID   Chrome extension ID (default: ${ServerProtocol.DEFAULT_EXTENSION_ID})`,
        `  NLM_BRIDGE_PORT    Loopback WebSocket port on 127.0.0.1 (default: ${ServerProtocol.DEFAULT_PORT})`
      ].join('\n') + '\n'
    );
    return;
  }

  const token = process.env.NLM_BRIDGE_TOKEN || '';
  const extensionId = process.env.NLM_EXTENSION_ID || ServerProtocol.DEFAULT_EXTENSION_ID;
  const parsedPort = Number(process.env.NLM_BRIDGE_PORT);
  const port =
    Number.isInteger(parsedPort) && parsedPort >= 1024 && parsedPort <= 65535
      ? parsedPort
      : ServerProtocol.DEFAULT_PORT;

  const bridge = new BridgeNode({
    token,
    extensionId,
    host: '127.0.0.1',
    port
  });

  const stdio = new McpStdioServer({
    input: process.stdin,
    output: process.stdout,
    bridge,
    serverInfo: { name: 'add-to-notebooklm-mcp', version: VERSION }
  });

  let shuttingDown = false;
  async function shutdown({ drainFirst = false } = {}) {
    if (shuttingDown) return;
    shuttingDown = true;
    if (drainFirst) {
      try {
        await stdio.drain(60000);
      } catch (e) {
        // ignore
      }
    }
    try {
      await stdio.stop();
    } catch (e) {
      // ignore
    }
    try {
      await bridge.stop();
    } catch (e) {
      // ignore
    }
    if (process.stdout.writableNeedDrain && !process.stdout.destroyed && !process.stdout.writableEnded) {
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 1000);
        if (typeof timer.unref === 'function') timer.unref();
        process.stdout.once('drain', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    process.exit(0);
  }

  // Start stdio server BEFORE registering stdin end/close shutdown listeners so
  // McpStdioServer._onEnd flushes any trailing line without newline before drain() runs
  stdio.start();

  process.on('SIGINT', () => shutdown({ drainFirst: false }));
  process.on('SIGTERM', () => shutdown({ drainFirst: false }));
  process.stdin.on('end', () => shutdown({ drainFirst: true }));
  process.stdin.on('close', () => shutdown({ drainFirst: true }));

  bridge
    .start()
    .then(() => {
      process.stderr.write(
        `[add-to-notebooklm-mcp] Started in ${bridge.role} mode on 127.0.0.1:${port}\n`
      );
    })
    .catch(err => {
      process.stderr.write(
        `[add-to-notebooklm-mcp] Bridge startup error: ${err?.message || err}\n`
      );
    });
}

main();
