# add-to-notebooklm-mcp

[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-andyshaman-add-to-notebooklm-a8caef6c/badge.svg)](https://www.tensorblock.co/mcp/servers/github-andyshaman-add-to-notebooklm-a8caef6c)

Zero-dependency local MCP (Model Context Protocol) bridge server for the **Add to NotebookLM · Gemini Notebook** Chrome extension.

Connect **any MCP-compatible desktop AI agent** (**Claude Desktop**, **Claude Code**, **Codex**, **Antigravity**, **Cursor**, **VS Code**, **Windsurf**, **Cline**, **Cherry Studio**, **Qwen / DeepSeek** desktop clients, and any other standard MCP stdio client) directly to your own Google NotebookLM (Gemini Notebook) notebooks over loopback (`127.0.0.1`) — with no third-party servers and no cloud credentials.

## Requirements

- **Node.js ≥ 18** — Windows without Node.js? Install once in PowerShell: `winget install OpenJS.NodeJS.LTS`
- **Chrome ≥ 120** with [Add to NotebookLM · Gemini Notebook](https://chromewebstore.google.com/detail/add-to-notebooklm/pdkgjccfmjghjelcogecndopngnjhope) v1.4.0+
- Local MCP Bridge enabled in the extension's **AI Agents / MCP** tab (off by default)

## Quick Setup

### 1. Enable the bridge in Chrome

1. Open the extension page → **AI Agents / MCP** tab.
2. Turn on **Enable Local MCP Bridge**.
3. Copy your **Bridge Token** (384-bit random secret).

### 2. Connect your desktop AI client

- **Claude Desktop (`.mcpb` bundle):** Download `add-to-notebooklm.mcpb` from [GitHub Releases](https://github.com/AndyShaman/add_to_NotebookLM/releases/latest/download/add-to-notebooklm.mcpb), double-click to install, and paste the copied token into **Bridge Token**.
- **Cursor / VS Code:** Click the 1-click install link directly in the extension's **AI Agents / MCP** tab.
- **Claude Code:**

```bash
claude mcp add add-to-notebooklm -e NLM_BRIDGE_TOKEN="$NLM_BRIDGE_TOKEN" -- npx -y add-to-notebooklm-mcp
```

- **Gemini CLI:** Add the `mcpServers` block below to `~/.gemini/settings.json`.
- **Codex CLI:** Add the server with `codex mcp add add-to-notebooklm --env NLM_BRIDGE_TOKEN="$NLM_BRIDGE_TOKEN" -- npx -y add-to-notebooklm-mcp` (or in `~/.codex/config.toml`).
  > Note: Export `NLM_BRIDGE_TOKEN` in your session (or add it directly in your MCP config file) instead of pasting the raw token inline so it is not saved in shell history.
- **Any MCP client (Antigravity, Windsurf, Cline, Cherry Studio, Qwen/DeepSeek clients, etc.) — macOS / Linux:**

```json
{
  "mcpServers": {
    "add-to-notebooklm": {
      "command": "npx",
      "args": ["-y", "add-to-notebooklm-mcp"],
      "env": {
        "NLM_BRIDGE_TOKEN": "<PASTE_TOKEN_FROM_EXTENSION>",
        "NLM_EXTENSION_ID": "pdkgjccfmjghjelcogecndopngnjhope"
      }
    }
  }
}
```

- **Manual JSON config (Windows):**

```json
{
  "mcpServers": {
    "add-to-notebooklm": {
      "command": "cmd",
      "args": ["/c", "npx", "-y", "add-to-notebooklm-mcp"],
      "env": {
        "NLM_BRIDGE_TOKEN": "<PASTE_TOKEN_FROM_EXTENSION>",
        "NLM_EXTENSION_ID": "pdkgjccfmjghjelcogecndopngnjhope"
      }
    }
  }
}
```

## Environment Variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `NLM_BRIDGE_TOKEN` | Yes | — | 384-bit secret token from the extension's **AI Agents / MCP** tab |
| `NLM_EXTENSION_ID` | No | `pdkgjccfmjghjelcogecndopngnjhope` | Chrome extension ID (override only for unpacked dev builds) |
| `NLM_BRIDGE_PORT` | No | `18423` | Local loopback WebSocket port on `127.0.0.1` |

## Available Tools

| Tool | Description |
|------|-------------|
| `ping` | Check bridge connection, protocol version, Google Notebook session status, and opt-in delete / active-tab PDF permissions |
| `list_notebooks` | List notebooks in the selected Google account |
| `create_notebook` | Create a new notebook |
| `get_sources` | List sources in a notebook |
| `get_source` | Read extracted text of a source (`maxChars` default: `100000`) |
| `add_url_source` | Add 1–50 `http(s)` web or YouTube URLs to a notebook |
| `add_text_source` | Add plain text / Markdown content as a source (up to 2 MB UTF-8) |
| `add_tab_pdf` | Capture the currently active `http(s)` tab in Chrome as PDF and upload it (does not accept `tabId`) — **disabled by default**, requires enabling "Allow agent to capture active tab as PDF" in extension settings |
| `ask_notebook` | Ask a question in a notebook chat and receive a grounded answer with citations |
| `delete_sources` | Delete sources from a notebook — **disabled by default**, requires explicit toggle in extension settings |

## Security Model

- **Loopback-only (`127.0.0.1`):** Never binds to external interfaces.
- **Strict `Origin` validation:** `/extension` accepts only `Origin: chrome-extension://<NLM_EXTENSION_ID>`. `/peer` rejects any request carrying an `Origin` header.
- **Hub-or-Join multi-agent sharing:** Multiple desktop clients share port `18423` seamlessly via a stateless local relay with automatic failover if the hub process exits.
- **End-to-end mutual `HMAC-SHA384` authentication:** The raw 384-bit secret is never transmitted over any WebSocket frame or HTTP header. Every RPC frame is signed with a derived per-session key and protected by monotonic sequence numbers against replay attacks. Note that `HMAC-SHA384` provides authentication and message integrity (anti-tamper / anti-replay) over loopback `127.0.0.1`, but does not encrypt WebSocket payloads against another local OS user sharing loopback on a multi-user machine.
- **Instant token rotation:** Rotating the token in the extension immediately revokes old sessions without restarting running hubs.

## Building `.mcpb` locally

```bash
node scripts/build-mcpb.mjs
```

Produces `../dist/add-to-notebooklm.mcpb`.

## License

MIT
