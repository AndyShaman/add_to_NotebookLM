#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const mcpServerDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(mcpServerDir, '..');
const require = createRequire(import.meta.url);

const pkg = JSON.parse(fs.readFileSync(path.join(mcpServerDir, 'package.json'), 'utf8'));
const ServerProtocol = require(path.join(mcpServerDir, 'lib', 'protocol.js'));

function parseOutPath(argv) {
  const outFlagIndex = argv.indexOf('--out');
  if (outFlagIndex !== -1 && argv[outFlagIndex + 1]) {
    return path.resolve(process.cwd(), argv[outFlagIndex + 1]);
  }
  return path.join(repoRoot, 'dist', 'add-to-notebooklm.mcpb');
}

// IEEE 802.3 CRC-32 lookup table
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function encodeDosDateTime(date = new Date()) {
  const year = Math.max(1980, Math.min(2107, date.getUTCFullYear()));
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  const hours = date.getUTCHours();
  const minutes = date.getUTCMinutes();
  const seconds = Math.floor(date.getUTCSeconds() / 2);
  const dosTime = (hours << 11) | (minutes << 5) | seconds;
  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  return { dosTime, dosDate };
}

// Pure-Node cross-platform ZIP archive writer (PKZIP 2.0, Deflate, UTF-8 names)
function buildZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  const { dosTime, dosDate } = encodeDosDateTime(new Date('2026-12-09T00:00:00Z'));

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name.replace(/\\/g, '/'), 'utf8');
    const rawBuf = Buffer.isBuffer(entry.data)
      ? entry.data
      : Buffer.from(String(entry.data), 'utf8');
    const compressedBuf = zlib.deflateRawSync(rawBuf, { level: 9 });
    const checksum = crc32(rawBuf);
    const mode = entry.mode ?? 0o100644;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // Local file header signature
    localHeader.writeUInt16LE(20, 4); // Version needed to extract (2.0)
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(8, 8); // Compression method: DEFLATE
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressedBuf.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // Extra field length

    localParts.push(localHeader, nameBuf, compressedBuf);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // Central directory header signature
    centralHeader.writeUInt16LE(0x0314, 4); // Version made by: Unix, 2.0
    centralHeader.writeUInt16LE(20, 6); // Version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 filename flag
    centralHeader.writeUInt16LE(8, 10); // Compression method: DEFLATE
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressedBuf.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // Extra length
    centralHeader.writeUInt16LE(0, 32); // Comment length
    centralHeader.writeUInt16LE(0, 34); // Disk number start
    centralHeader.writeUInt16LE(0, 36); // Internal file attributes
    centralHeader.writeUInt32LE((mode << 16) >>> 0, 38); // External file attributes
    centralHeader.writeUInt32LE(offset, 42); // Relative offset of local header

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressedBuf.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // EOCD signature
  eocd.writeUInt16LE(0, 4); // Disk number
  eocd.writeUInt16LE(0, 6); // Disk with central directory
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // Comment length

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

function buildSelfContainedServerCjs() {
  const libModules = [
    ['./protocol.js', path.join(mcpServerDir, 'lib', 'protocol.js')],
    ['./ws-framing.js', path.join(mcpServerDir, 'lib', 'ws-framing.js')],
    ['./bridge-node.js', path.join(mcpServerDir, 'lib', 'bridge-node.js')],
    ['./mcp-stdio.js', path.join(mcpServerDir, 'lib', 'mcp-stdio.js')]
  ];

  const moduleEntries = [
    `  '../package.json': function (module) {\n    module.exports = { version: ${JSON.stringify(pkg.version)} };\n  }`,
    ...libModules.map(([id, filePath]) => {
      const source = fs.readFileSync(filePath, 'utf8').replace(/^#!.*\n/, '');
      return `  ${JSON.stringify(id)}: function (module, exports, require) {\n${source}\n  }`;
    })
  ];

  const binSource = fs
    .readFileSync(path.join(mcpServerDir, 'bin', 'add-to-notebooklm-mcp.js'), 'utf8')
    .replace(/^#!.*\n/, '')
    .replace(/require\(['"]\.\.\/lib\/([^'"]+)['"]\)/g, "__require('./$1')")
    .replace(/require\(['"]\.\.\/package\.json['"]\)/g, "__require('../package.json')");

  return [
    '#!/usr/bin/env node',
    '// Self-contained MCPB bundle entrypoint for add-to-notebooklm-mcp',
    `// Version: ${pkg.version} (zero external dependencies)`,
    "'use strict';",
    '',
    'const __modules = {',
    moduleEntries.join(',\n'),
    '};',
    '',
    'const __cache = Object.create(null);',
    'function __require(id) {',
    "  const normalized = id.startsWith('./') && !id.endsWith('.js') ? `${id}.js` : id;",
    '  if (Object.prototype.hasOwnProperty.call(__modules, normalized)) {',
    '    if (!__cache[normalized]) {',
    '      const mod = { exports: {} };',
    '      __cache[normalized] = mod;',
    '      __modules[normalized](mod, mod.exports, __require);',
    '    }',
    '    return __cache[normalized].exports;',
    '  }',
    '  return require(id);',
    '}',
    '',
    '(function (require) {',
    binSource,
    '})(__require);',
    ''
  ].join('\n');
}

function buildMcpbManifest() {
  return {
    manifest_version: '0.3',
    name: 'add-to-notebooklm',
    display_name: 'Add to NotebookLM (Gemini Notebook)',
    version: pkg.version,
    description:
      'Connect any desktop MCP AI agent (Claude Desktop, Claude Code, Codex, Antigravity, Cursor, VS Code, Windsurf, Cherry Studio, Qwen/DeepSeek clients, etc.) to your Google NotebookLM (Gemini Notebook) notebooks via the local Chrome extension bridge.',
    author: {
      name: 'AndyShaman',
      url: 'https://github.com/AndyShaman/add_to_NotebookLM'
    },
    license: 'MIT',
    repository: {
      type: 'git',
      url: 'https://github.com/AndyShaman/add_to_NotebookLM.git'
    },
    server: {
      type: 'node',
      entry_point: 'server/index.cjs',
      mcp_config: {
        command: 'node',
        args: ['${__dirname}/server/index.cjs'],
        env: {
          NLM_BRIDGE_TOKEN: '${user_config.bridge_token}',
          NLM_EXTENSION_ID: '${user_config.extension_id}',
          NLM_BRIDGE_PORT: '${user_config.port}'
        }
      }
    },
    tools: ServerProtocol.TOOL_DEFINITIONS.map(tool => ({
      name: tool.name,
      description: tool.description
    })),
    user_config: {
      bridge_token: {
        type: 'string',
        title: 'Bridge Token',
        description: "Copy the secret token from the extension's AI Agents / MCP tab",
        sensitive: true,
        required: true
      },
      extension_id: {
        type: 'string',
        title: 'Extension ID',
        description: 'Chrome extension ID (default matches the Chrome Web Store release)',
        default: ServerProtocol.DEFAULT_EXTENSION_ID,
        required: false
      },
      port: {
        type: 'string',
        title: 'Local Port',
        description: 'Local loopback WebSocket port on 127.0.0.1',
        default: String(ServerProtocol.DEFAULT_PORT),
        required: false
      }
    },
    compatibility: {
      platforms: ['darwin', 'win32'],
      runtimes: {
        node: '>=18.0.0'
      }
    }
  };
}

function main() {
  const outPath = parseOutPath(process.argv.slice(2));
  fs.mkdirSync(path.dirname(outPath), { recursive: true });

  const manifestJson = `${JSON.stringify(buildMcpbManifest(), null, 2)}\n`;
  const serverIndexCjs = buildSelfContainedServerCjs();

  const zipBuf = buildZipBuffer([
    { name: 'manifest.json', data: manifestJson, mode: 0o100644 },
    { name: 'server/index.cjs', data: serverIndexCjs, mode: 0o100755 }
  ]);

  fs.writeFileSync(outPath, zipBuf);
  process.stdout.write(`Built ${outPath} (${zipBuf.length} bytes)\n`);
}

main();
