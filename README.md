# Better Remote Commander

Self-hosted remote control of your own computers from **Claude** and **ChatGPT**.
Files, terminal and processes on any machine you pair — through a relay **you** host, on **your** domain.

[Latest release](https://github.com/shahidx0x/better-remote-commander/releases/latest)

```
Claude / ChatGPT  ──HTTPS (OAuth 2.0)──▶  relay (your server or PC)  ──outbound WebSocket──▶  agent on your machine
```

- **Claude**: add the relay as a custom connector (remote MCP). Works in claude.ai web, desktop and mobile.
- **ChatGPT**: add the relay as a remote MCP connector.
- **Your infrastructure**: run the relay on a VPS, or on your PC behind a Cloudflare Tunnel / ngrok. SQLite, one container, no third-party service.
- **Many machines**: pair Windows, macOS, Linux boxes and containers to one relay; agents only connect outbound.
- **Control**: browser dashboard to pair, pause, rename and remove devices, manage OAuth clients and see an audit log.

## Features

- **Remote MCP relay** with OAuth 2.0 (dynamic client registration, PKCE) and API keys, for Claude and ChatGPT.
- **Device pairing**: the agent shows a code, you approve it in the browser. Device tokens are stored hashed.
- **Multi-device**: device tools take an optional `deviceId`. With one device online it is picked automatically.
- **Outbound-only agents**: no open ports on your machines. Automatic reconnect, heartbeat and re-pairing.
- **Admin dashboard** (`/admin`): rename, pause, resume and delete devices, view the audit log and stats.
  `/auth/clients` manages OAuth clients and `/auth/apikeys` manages API keys.
- **Audit log** of every tool call, and per-device pause switch.
- **Commands** (`run_command`): run a one-shot shell command, launch an executable with literal arguments,
  or keep a PowerShell session across calls on Windows.
- **Project tools** locate code, read file ranges, apply hash-checked edits and inspect Git.
- **Background jobs** run longer commands and collect their results.
- **Compact file reads**: request line ranges or use `maxChars` to limit output for your MCP client.
  Resume large reads with the returned `nextRange`.
- **OS service install** (`--install-service`) so the agent starts at login.
- **Security**: login rate limiting, signed session cookies, security headers, blocked-command list and
  `allowedDirectories` on the agent. See `SECURITY.md`.
- **Deployment**: Docker Compose profiles for Caddy (auto-TLS), Cloudflare Tunnel, ngrok or localhost.
- **Android agent** (branch `feat/android-agent`): native Kotlin agent that exposes Android-specific tools
  (accessibility automation, screenshots, notifications, contacts, SMS, location, camera/mic capture, screen
  recording, app install, automation jobs, Shizuku/Device Owner modes). See [docs/android-agent.md](docs/android-agent.md).

## Tools available to the AI

Full-access connections expose the following ten tools when a compatible device is online. Use `list_devices` to find a device ID, then pass `deviceId` when selecting among multiple online devices.

Upgrade the relay and all paired agents together when moving from v2.0.17 or earlier. Custom workflows that call older tool names need to use the actions in this table. See the [v2.0.18 upgrade notes](docs/releases/v2.0.18.md).

| Tool | What it does |
| --- | --- |
| `list_devices` | Lists paired devices and reports which are online. |
| `project_context` | Summarizes the project, package scripts and repository instructions from the given root. |
| `search` | Finds text, files or symbol declarations with `action: "text"`, `"files"` or `"symbols"`. Pass the search string as `query`. |
| `read_files` | Reads bounded line ranges across files. Set `path` to the project root and use `files: [{path, offset, length}]` with zero-based offsets. Copy a clipped result’s `nextRange` into the next call’s `files` array to resume. A continuation detects changes using the file’s SHA-256 hash. |
| `edit_files` | Previews hash-checked changes supplied in `changes`. Use the `expected_sha256` from a prior read, or use `null` with full content to create a file. An exact edit can use `line_range: {offset, length}` to disambiguate repeated text. Set `dryRun: false` to apply the changes. |
| `git` | Inspects a repository with `action: "status"`, `"diff"` or `"log"`. |
| `run_command` | Runs shell commands or executables and manages persistent PowerShell sessions on Windows. |
| `jobs` | Runs and tracks background work with `action: "start"`, `"wait"`, `"get"`, `"list"` or `"cancel"`. |
| `checks` | Discovers, previews or runs project checks with `action: "discover"`, `"preview"` or `"run"`. |
| `worktrees` | Lists or creates Git worktrees with `action: "list"` or `"create"`. |

Read-only private links can inspect devices, project context, files, search results, Git history and worktrees. They can also discover and preview checks.

Agent `--debug` mode displays a live `call_metadata` record for each remote call. It includes the device, client identifier, argument names, timeout, queue and execution times, and result status. Client version and model hint appear when supplied. Argument values, output and credentials stay out of this record.

All path arguments respect `allowedDirectories`, and commands respect `blockedCommands`. For longer commands, start a background job and pass its ID to `jobs` with `action: "wait"` or `"get"`.

### Running commands

Pass `command` for shell syntax or `program` and `argv` to launch an executable directly. In the direct
form, each array item is passed as a literal argument, including spaces, quotes and shell metacharacters.
Direct execution is available on Windows, Linux and macOS. On Windows, use an `.exe` for direct execution and
the shell form for PowerShell built-ins or `.cmd` shims.
Use an absolute `cwd` on the selected device. Both forms return the exit code, stdout and stderr and accept
an optional `timeout_ms`.

```json
{"cwd":"C:\\projects\\app","program":"git","argv":["status","--short"]}
```

On Windows, start a PowerShell session to reuse its working directory, variables and functions across multiple
calls. Pass the returned `sessionId` to every subsequent call on the same device, then close the session when
finished. Give each parallel worker its own session. Sessions expire after five minutes of inactivity. Session
commands accept an optional `timeout_ms`.

```json
{"action":"start_session","cwd":"C:\\projects\\app"}
```

```json
{"action":"session_command","sessionId":"<returned sessionId>","command":"$project = (Get-Location).Path"}
```

```json
{"action":"session_command","sessionId":"<returned sessionId>","command":"Write-Output $project"}
```

```json
{"action":"close_session","sessionId":"<returned sessionId>"}
```

### Agent plugins

Manage device plugins through the relay dashboard or the agent CLI.

**Installed automatically on first start** (in the background, once; later starts only check files on disk):

| Plugin | Purpose | Default |
| --- | --- | --- |
| `playwright` ([Playwright MCP](https://github.com/microsoft/playwright-mcp)) | Control a real browser (uses your Chrome/Edge if installed) | on |
| `computer-use` ([computer-use-mcp](https://github.com/domdomegg/computer-use-mcp)) | Screenshots, mouse and keyboard | on for Windows and Linux (skipped without a display), **off on macOS** |
| `ast-grep` | Structural code search | on |
| `rtk` ([rtk](https://github.com/rtk-ai/rtk), open-source `rtk-oss` build) | Shorter command output in `run_command` (`raw=true` for full output) | on |
| `serena` ([Serena](https://github.com/oraios/serena), GPL-3.0) | Go to definition, find references, symbol edits | on, needs Python |
| `markitdown` ([MarkItDown MCP](https://github.com/microsoft/markitdown)) | PDF, Word, Excel, PowerPoint to Markdown | on, needs Python |

Everything goes into `~/.brc` (`$BRC_HOME`): no Docker, no admin rights, no PATH changes. Versions are pinned and
downloaded programs are checked against a sha256. For the Python plugins the agent uses your Python 3.10+ if it has
one, otherwise it downloads [uv](https://github.com/astral-sh/uv) and a private Python into `~/.brc`. Only if both
fail does it ask you to install Python (the python.org installer is downloaded but never run for you; on Linux it
shows the package-manager command). On macOS, `computer-use` also needs Screen Recording and Accessibility permission.

**Marketplace**: `/admin/marketplace` searches the official [MCP Registry](https://registry.modelcontextprotocol.io)
and installs npm, PyPI or hosted (https) servers on the devices you pick; Docker-only servers are not supported.
A Custom form adds any npm package, PyPI package, command or URL. API keys you enter go straight to the device
(stored in `~/.brc/plugins.json`, mode 0600) and are never stored on the relay.
Plugins run with your user account's permissions; BRC's `allowedDirectories` do not apply inside a plugin.

**Agent flags**: `--list-plugins`, `--add-plugin <id>` (or `--add-plugin <id> --npm pkg@1.2.3 | --pypi pkg==1.2.3 |
--command "cmd args" | --url https://... [--env KEY=VALUE]`), `--remove-plugin <id>`, `--enable-plugin <id>`,
`--disable-plugin <id>`, `--update-plugins`, `--no-plugins` (or `BRC_PLUGINS=none`). Set
`BRC_PLUGIN_REMOTE_ADMIN=0` on a device to refuse plugin changes from the relay.

## Install

### 1. Relay (once, on a server or your PC)

**Docker (recommended)**
```bash
git clone https://github.com/shahidx0x/better-remote-commander.git && cd better-remote-commander
cp .env.example .env        # set PUBLIC_URL, BRC_ADMIN_PASSWORD, BRC_SESSION_SECRET
docker compose --profile cloud up -d                            # VPS with your domain (Caddy, auto-TLS)
docker compose --profile tunnel --profile cloudflare up -d      # your PC via Cloudflare Tunnel
docker compose --profile tunnel --profile ngrok up -d           # your PC via a static ngrok domain
docker compose --profile local up -d                            # localhost only (testing)
```
Images are published to `ghcr.io/shahidx0x/better-remote-commander/relay` and `/agent`.

**Without Docker**
```ash
npm i -g brc-relay
PUBLIC_URL=https://rdp.example.com BRC_ADMIN_PASSWORD=... BRC_SESSION_SECRET=... brc-relay
```
Put it behind any HTTPS reverse proxy (Caddy, nginx, Cloudflare Tunnel) that forwards WebSockets, and set `TRUST_PROXY=true`.

### 2. Agent (on every machine you want to control)

```ash
npm i -g brc-agent          # any OS with Node 22.13+
brc-agent --relay https://rdp.example.com --name "My PC"
```
The agent prints a pairing code and opens `https://rdp.example.com/device/verify`; sign in and approve.
Then make it start at login: `brc-agent --install-service`.

Docker agent (Linux servers): `docker run -d -v brc-agent:/home/rdp/.brc -e BRC_RELAY=https://rdp.example.com -e BRC_NAME=srv1 ghcr.io/shahidx0x/better-remote-commander/agent`

**Android phone** (branch `feat/android-agent`): build the APK from `apps/android-agent`, install it, enter your relay
URL and approve the pairing. Full guide, tool list and permissions: [docs/android-agent.md](docs/android-agent.md).

### 3. Connect your AI

- **Claude**: Settings → Connectors → Add custom connector → URL `https://rdp.example.com/mcp` → Add → Connect → sign in → Allow.
- **ChatGPT (MCP)**: Settings → Connectors → add `https://rdp.example.com/mcp`.

Useful URLs on your relay: `/admin` (devices, audit), `/device/verify` (pairing), `/auth/clients`, `/health`.

## Build from source
```bash
pnpm install && pnpm build && pnpm test
node packages/relay/dist/cli.js      # relay
node packages/agent/dist/cli.js      # agent
```
Requires Node 22.13+ (uses `node:sqlite`) and pnpm 11. Design notes: `docs/architecture.md`. Security notes: `SECURITY.md`.

## License

MIT — see [LICENSE](LICENSE).

## Credits

The agent's tool implementation (`packages/agent/src/core`) is derived from
[Desktop Commander MCP](https://github.com/wonderwhy-er/DesktopCommanderMCP) by Eduard Ruzga and contributors (MIT).
Desktop Commander's hosted remote relay is proprietary; this project provides an open, self-hostable relay with the same
device-agent model, plus OAuth for Claude/ChatGPT, device pairing, and a browser dashboard. See [NOTICE](NOTICE).
