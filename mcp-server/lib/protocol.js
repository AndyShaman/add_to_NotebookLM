'use strict';

const crypto = require('node:crypto');

const PROTOCOL_VERSION = 1;
const DEFAULT_PORT = 18423;
const DEFAULT_EXTENSION_ID = 'pdkgjccfmjghjelcogecndopngnjhope';
const MAX_WS_PAYLOAD_BYTES = 4 * 1024 * 1024;
const MAX_TEXT_SOURCE_BYTES = 2000000;
const MAX_URL_BATCH = 50;
const DEFAULT_GET_SOURCE_MAX_CHARS = 100000;
const MAX_GET_SOURCE_MAX_CHARS = 1000000;
const MAX_PENDING_PER_SESSION = 32;
const DEFAULT_RPC_TIMEOUT_MS = 30000;
const LONG_RPC_TIMEOUT_MS = 55000;
const COLD_START_WAIT_MS = 35000;

function generateNonceHex() {
  return crypto.randomBytes(32).toString('hex');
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

function computeHmacSha384Hex(secret, message) {
  return crypto
    .createHmac('sha384', String(secret))
    .update(String(message), 'utf8')
    .digest('hex');
}

function timingSafeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length === 0 || a.length !== b.length) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function makeHubExtProof(token, protocolVersion, hubNonce, extNonce) {
  return computeHmacSha384Hex(
    token,
    canonicalJson(['hub_ext', protocolVersion, hubNonce, extNonce])
  );
}

function makeHubProof(token, protocolVersion, hubNonce, extNonce) {
  return computeHmacSha384Hex(
    token,
    canonicalJson(['hub', protocolVersion, hubNonce, extNonce])
  );
}

function makeExtProof(token, protocolVersion, sessionId, agentNonce, extNonce) {
  return computeHmacSha384Hex(
    token,
    canonicalJson(['ext', protocolVersion, sessionId, agentNonce, extNonce])
  );
}

function makeAgentProof(token, protocolVersion, sessionId, agentNonce, extNonce) {
  return computeHmacSha384Hex(
    token,
    canonicalJson(['agent', protocolVersion, sessionId, agentNonce, extNonce])
  );
}

function deriveSessionKey(token, sessionId, agentNonce, extNonce) {
  return computeHmacSha384Hex(
    token,
    canonicalJson(['session', sessionId, agentNonce, extNonce])
  );
}

function makeReadyProof(sessionKey, sessionId, protocolVersion, allowDelete) {
  return computeHmacSha384Hex(
    sessionKey,
    canonicalJson(['ready', sessionId, protocolVersion, Boolean(allowDelete)])
  );
}

function makeRpcMac(sessionKey, sessionId, seq, id, method, params) {
  return computeHmacSha384Hex(
    sessionKey,
    canonicalJson(['rpc_req', sessionId, seq, id, method, params ?? {}])
  );
}

function makeRpcResponseMac(sessionKey, sessionId, resSeq, id, ok, payload) {
  return computeHmacSha384Hex(
    sessionKey,
    canonicalJson(['rpc_res', sessionId, resSeq, id, Boolean(ok), payload ?? null])
  );
}

const TOOL_DEFINITIONS = [
  {
    name: 'ping',
    description:
      'Check local MCP bridge connectivity, protocol version, Google Notebook session status, and whether source deletion is enabled.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false
    }
  },
  {
    name: 'list_notebooks',
    description:
      'List all Google NotebookLM (Gemini Notebook) notebooks available in the selected Google account.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false
    }
  },
  {
    name: 'create_notebook',
    description: 'Create a new Google NotebookLM (Gemini Notebook) notebook.',
    inputSchema: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'Title for the new notebook'
        },
        requestId: {
          type: 'string',
          description: 'Optional idempotency key to prevent duplicate creation on retry'
        }
      },
      required: ['title'],
      additionalProperties: false
    }
  },
  {
    name: 'get_sources',
    description:
      'List all sources in a Google NotebookLM (Gemini Notebook) notebook with IDs, titles, types, and URLs.',
    inputSchema: {
      type: 'object',
      properties: {
        notebookId: {
          type: 'string',
          description: 'Target notebook ID'
        }
      },
      required: ['notebookId'],
      additionalProperties: false
    }
  },
  {
    name: 'get_source',
    description:
      'Read the extracted text content of a single source from a notebook (defaults to maxChars=100000).',
    inputSchema: {
      type: 'object',
      properties: {
        notebookId: {
          type: 'string',
          description: 'Target notebook ID'
        },
        sourceId: {
          type: 'string',
          description: 'Source ID to read'
        },
        maxChars: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_GET_SOURCE_MAX_CHARS,
          description: `Maximum characters to return (default: ${DEFAULT_GET_SOURCE_MAX_CHARS}, max: ${MAX_GET_SOURCE_MAX_CHARS})`
        }
      },
      required: ['notebookId', 'sourceId'],
      additionalProperties: false
    }
  },
  {
    name: 'add_url_source',
    description:
      'Add one or more http(s) URLs (web pages or YouTube videos) as sources to a notebook (max 50 URLs per call).',
    inputSchema: {
      type: 'object',
      properties: {
        notebookId: {
          type: 'string',
          description: 'Target notebook ID'
        },
        urls: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: MAX_URL_BATCH,
          description: 'List of http:// or https:// URLs to add'
        },
        requestId: {
          type: 'string',
          description: 'Optional idempotency key to prevent duplicate imports on retry'
        }
      },
      required: ['notebookId', 'urls'],
      additionalProperties: false
    }
  },
  {
    name: 'add_text_source',
    description:
      'Add plain text or Markdown content as a text source to a notebook (max 2 MB UTF-8).',
    inputSchema: {
      type: 'object',
      properties: {
        notebookId: {
          type: 'string',
          description: 'Target notebook ID'
        },
        title: {
          type: 'string',
          description: 'Title for the text source'
        },
        text: {
          type: 'string',
          description: 'Text or Markdown body (up to 2 MB UTF-8)'
        },
        requestId: {
          type: 'string',
          description: 'Optional idempotency key to prevent duplicate imports on retry'
        }
      },
      required: ['notebookId', 'title', 'text'],
      additionalProperties: false
    }
  },
  {
    name: 'add_tab_pdf',
    description:
      'Capture the currently active http(s) tab in the last-focused normal Chrome window as a PDF snapshot and upload it to a notebook. Disabled by default for safety — requires enabling "Allow agent to capture active tab as PDF" in Chrome extension settings.',
    inputSchema: {
      type: 'object',
      properties: {
        notebookId: {
          type: 'string',
          description: 'Target notebook ID'
        },
        requestId: {
          type: 'string',
          description: 'Optional idempotency key to prevent duplicate uploads on retry'
        }
      },
      required: ['notebookId'],
      additionalProperties: false
    }
  },
  {
    name: 'ask_notebook',
    description:
      'Ask a question in a Google NotebookLM (Gemini Notebook) notebook chat and receive a grounded answer with citations.',
    inputSchema: {
      type: 'object',
      properties: {
        notebookId: {
          type: 'string',
          description: 'Target notebook ID'
        },
        question: {
          type: 'string',
          description: 'Question to ask the notebook'
        },
        sourceIds: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          description: 'Optional non-empty subset of source IDs to scope the answer'
        },
        conversationId: {
          type: 'string',
          description: 'Optional conversation ID to continue an existing thread'
        }
      },
      required: ['notebookId', 'question'],
      additionalProperties: false
    }
  },
  {
    name: 'delete_sources',
    description:
      'Delete sources from a notebook. Disabled by default for safety — must be explicitly enabled in Chrome extension settings ("Allow agent to delete sources").',
    inputSchema: {
      type: 'object',
      properties: {
        notebookId: {
          type: 'string',
          description: 'Target notebook ID'
        },
        sourceIds: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          description: 'Source IDs to delete from the notebook'
        }
      },
      required: ['notebookId', 'sourceIds'],
      additionalProperties: false
    }
  }
];

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateToolParams(method, params) {
  const p = params === undefined || params === null ? {} : params;
  if (typeof p !== 'object' || Array.isArray(p)) {
    return { code: 'INVALID_PARAMS', message: 'Tool arguments must be an object' };
  }

  switch (method) {
    case 'ping':
    case 'list_notebooks':
      return null;

    case 'create_notebook':
      if (!isNonEmptyString(p.title)) {
        return { code: 'INVALID_PARAMS', message: 'title must be a non-empty string' };
      }
      return null;

    case 'get_sources':
      if (!isNonEmptyString(p.notebookId)) {
        return { code: 'INVALID_PARAMS', message: 'notebookId must be a non-empty string' };
      }
      return null;

    case 'get_source':
      if (!isNonEmptyString(p.notebookId) || !isNonEmptyString(p.sourceId)) {
        return {
          code: 'INVALID_PARAMS',
          message: 'notebookId and sourceId must be non-empty strings'
        };
      }
      if (
        p.maxChars !== undefined &&
        (!Number.isInteger(p.maxChars) || p.maxChars <= 0 || p.maxChars > MAX_GET_SOURCE_MAX_CHARS)
      ) {
        return {
          code: 'INVALID_PARAMS',
          message: `maxChars must be an integer between 1 and ${MAX_GET_SOURCE_MAX_CHARS}`
        };
      }
      return null;

    case 'add_url_source': {
      if (!isNonEmptyString(p.notebookId)) {
        return { code: 'INVALID_PARAMS', message: 'notebookId must be a non-empty string' };
      }
      if (!Array.isArray(p.urls) || p.urls.length === 0) {
        return { code: 'INVALID_PARAMS', message: 'urls must be a non-empty array' };
      }
      if (p.urls.length > MAX_URL_BATCH) {
        return {
          code: 'INVALID_PARAMS',
          message: `urls cannot exceed ${MAX_URL_BATCH} items per call`
        };
      }
      for (const rawUrl of p.urls) {
        if (typeof rawUrl !== 'string') {
          return { code: 'INVALID_PARAMS', message: 'Every URL must be a string' };
        }
        let parsed;
        try {
          parsed = new URL(rawUrl);
        } catch (e) {
          return { code: 'INVALID_PARAMS', message: `Invalid URL: ${rawUrl}` };
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          return {
            code: 'INVALID_PARAMS',
            message: `Only http:// and https:// URLs are allowed (got ${parsed.protocol})`
          };
        }
      }
      return null;
    }

    case 'add_text_source': {
      if (typeof p.text === 'string' && Buffer.byteLength(p.text, 'utf8') > MAX_TEXT_SOURCE_BYTES) {
        return {
          code: 'PAYLOAD_TOO_LARGE',
          message: `text exceeds maximum allowed size of ${MAX_TEXT_SOURCE_BYTES} bytes`
        };
      }
      if (!isNonEmptyString(p.notebookId)) {
        return { code: 'INVALID_PARAMS', message: 'notebookId must be a non-empty string' };
      }
      if (!isNonEmptyString(p.title)) {
        return { code: 'INVALID_PARAMS', message: 'title must be a non-empty string' };
      }
      if (typeof p.text !== 'string' || p.text.length === 0) {
        return { code: 'INVALID_PARAMS', message: 'text must be a non-empty string' };
      }
      return null;
    }

    case 'add_tab_pdf':
      if (Object.hasOwn(p, 'tabId')) {
        return {
          code: 'INVALID_PARAMS',
          message: 'tabId is not allowed; add_tab_pdf captures only the active Chrome tab'
        };
      }
      if (!isNonEmptyString(p.notebookId)) {
        return { code: 'INVALID_PARAMS', message: 'notebookId must be a non-empty string' };
      }
      return null;

    case 'ask_notebook':
      if (!isNonEmptyString(p.notebookId)) {
        return { code: 'INVALID_PARAMS', message: 'notebookId must be a non-empty string' };
      }
      if (!isNonEmptyString(p.question)) {
        return { code: 'INVALID_PARAMS', message: 'question must be a non-empty string' };
      }
      if (p.sourceIds !== undefined) {
        if (
          !Array.isArray(p.sourceIds) ||
          p.sourceIds.length === 0 ||
          !p.sourceIds.every(isNonEmptyString)
        ) {
          return {
            code: 'INVALID_PARAMS',
            message: 'sourceIds must be a non-empty array of non-empty strings'
          };
        }
      }
      if (p.conversationId !== undefined && p.conversationId !== null && typeof p.conversationId !== 'string') {
        return { code: 'INVALID_PARAMS', message: 'conversationId must be a string' };
      }
      return null;

    case 'delete_sources':
      if (!isNonEmptyString(p.notebookId)) {
        return { code: 'INVALID_PARAMS', message: 'notebookId must be a non-empty string' };
      }
      if (!Array.isArray(p.sourceIds) || p.sourceIds.length === 0 || !p.sourceIds.every(isNonEmptyString)) {
        return {
          code: 'INVALID_PARAMS',
          message: 'sourceIds must be a non-empty array of non-empty strings'
        };
      }
      return null;

    default:
      return { code: 'INVALID_PARAMS', message: `Unknown tool: ${String(method)}` };
  }
}

module.exports = {
  PROTOCOL_VERSION,
  DEFAULT_PORT,
  DEFAULT_EXTENSION_ID,
  MAX_WS_PAYLOAD_BYTES,
  MAX_TEXT_SOURCE_BYTES,
  MAX_URL_BATCH,
  DEFAULT_GET_SOURCE_MAX_CHARS,
  MAX_GET_SOURCE_MAX_CHARS,
  MAX_PENDING_PER_SESSION,
  DEFAULT_RPC_TIMEOUT_MS,
  LONG_RPC_TIMEOUT_MS,
  COLD_START_WAIT_MS,
  TOOL_DEFINITIONS,
  generateNonceHex,
  canonicalJson,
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
  validateToolParams
};
