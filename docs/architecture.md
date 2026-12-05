# Better Remote Commander (BRC) architecture

## Components
1. **Agent** (`packages/agent`, npm `brc-agent`) — runs on the machine to control. Tool core vendored from
   Desktop Commander (MIT): files, terminal, processes, search, edit. Our transport: outbound WebSocket, device pairing,
   credential persistence in `$BRC_HOME` (default `~/.brc`).
2. **Relay** (`packages/relay`, npm `brc-relay`) — self-hosted server (Express + MCP SDK). Doors:
   - `/mcp` — MCP Streamable HTTP, bearer-protected (Claude connector, ChatGPT remote MCP)
   - `/.well-known/*`, `/authorize`, `/token`, `/register`, `/revoke` — OAuth 2.0/2.1-compatible flow (S256 PKCE, dynamic client registration)
   - `/device/start|poll|verify|approve` — device pairing; `/auth/*`, `/` — browser pages
   - `/ws` — agent socket (device token)
3. **Shared** (`packages/shared`) — wire protocol + types used by both.
4. **Store** — `node:sqlite` (`BRC_DB`). Postgres is a possible later addition, not required.

## Flow
Client -> relay (`/mcp`) -> OAuth bearer -> device router -> agent (WS) -> tool -> result back. Audit row per call.

## Parallel coding

The host assigns independent tasks. Use `worktrees` with `action: "create"` to put each editing worker on a separate branch and checkout on the target device. Supply `path`, `destination`, `branch`, and optionally `base` (default `HEAD`). Use an unused absolute destination outside existing worktrees within the agent's allowed directories. The coordinator reviews Git diffs and reruns checks after integrating changes. Worktree creation requires Git 2.36 or newer and skips checkout hooks, configured smudge/process filters, and network fetches.

## Deployment modes (same image, config only)
| Profile | Relay runs | Public URL | Agent link |
|---------|-----------|------------|------------|
| `local` | your PC, Docker | http://localhost:PORT (dev only) | ws://localhost |
| `tunnel` + `cloudflare` / `ngrok` | your PC, Docker | Cloudflare Tunnel hostname / static ngrok domain | ws://localhost or wss://public |
| `cloud` | VPS, Docker + Caddy | your domain, auto TLS | wss://public |
Agents anywhere connect outbound only; several agents per relay; `deviceId` selects the target.

## Key config
- `PUBLIC_URL` — drives OAuth issuer, redirect validation, pairing URLs. Must be the exact public origin.
- `TRUST_PROXY=true` behind Caddy/ngrok/Cloudflare. `PORT`, `HOST`, `BRC_DB`, `LOG_LEVEL`
- `BRC_ADMIN_USER` / `BRC_ADMIN_PASSWORD` (single-user v1), `BRC_SESSION_SECRET`
- Agent: `BRC_RELAY`, `BRC_NAME`, `BRC_HOME`, `BRC_DEBUG`; `--logout`, `--no-browser`

## Agent <-> relay protocol (WebSocket, JSON frames)
- Agent connects `wss://PUBLIC_URL/ws` with `Authorization: Bearer <device token>`
- `hello` {deviceId, name, os, version, tools[]}  agent -> relay on connect
- `call`  {id, tool, args}                        relay -> agent
- `result`{id, ok, content | error}               agent -> relay
- `ping`/`pong` every 20 s; relay marks device offline after 2 missed
- Multiple devices per user; client picks via `deviceId` arg (as upstream)
- Plugin additions (still protocol v1; old agents never send `plugins`, so the relay treats them as "no plugin support"
  and never sends them `plugin_admin`; old relays ignore unknown agent frames):
  - `plugins` {plugins: PluginStatusSummary[]}             agent -> relay, after `welcome` and (debounced 250 ms) on every plugin state change.
    Summaries are secret-free (env *names* only). Relay keeps the latest list per device in memory and the last-known copy in sqlite (`device_plugins`).
  - `plugin_admin` {id, action, pluginId?, plugin?, env?, unsetEnv?}  relay -> agent; action = install | enable | disable | remove | set_env | refresh.
    `install` carries a full PluginDefinition (npm/pypi exact versions, command, https remote) plus initial env; `set_env` merges `env` and drops `unsetEnv`;
    `refresh` re-sends `plugins` (with pluginId: also re-reads that plugin's tool list). Only sent for authenticated, CSRF-checked /admin actions.
  - `plugin_admin_result` {id, ok, error?, plugin?}        agent -> relay. The agent re-validates every definition (shared `validatePluginDefinition`);
    `BRC_PLUGIN_REMOTE_ADMIN=0` on the device refuses all remote changes.

## Security
- Agent never listens on a port; all connections outbound
- Device tokens revocable from relay dashboard; refresh via OAuth
- Blocked-commands list + allowedDirectories enforced on the agent side
- Audit log of every call (tool, args hash, device, timestamp) in store


## Phase 1 status (done)
- shared: wire protocol v1 (hello/welcome/call/result/ping/pong/error), DEFAULTS
- agent: dispatcher (24 tools, ported from upstream switch), WsClient with backoff reconnect + pong watchdog, CLI (--relay --token --name --device-id --debug)
- relay: Fastify + @fastify/websocket, DeviceHub (call/result matching, heartbeat, stale-socket replacement), /health, /ws, /debug/devices, /debug/tools, /debug/call
- agent uses ~/.brc (BRC_HOME) - never touches Desktop Commander's ~/.claude-server-commander
- upstream telemetry hard-off unless BRC_UPSTREAM_TELEMETRY=1
- smoke test: read_file 8 ms, start_process 579 ms via relay; agent survives relay restart

### Run locally
    $env:PORT=3210; $env:BRC_DEVICE_TOKEN='dev-device-token'; $env:BRC_ADMIN_TOKEN='dev-admin-token'
    node packages/relay/dist/cli.js
    node packages/agent/dist/cli.js --relay http://localhost:3210 --token dev-device-token --name MyPC --device-id mypc
    curl -H "Authorization: Bearer dev-admin-token" -X POST http://localhost:3210/debug/call -H "content-type: application/json" -d '{"tool":"list_sessions","args":{}}'


## Phase 2 status (done)
- relay moved to Express (MCP SDK `mcpAuthRouter` is Express-native); `ws` handles the /ws upgrade
- store: node:sqlite (`BRC_DB`, default data/relay.sqlite) - users, oauth_clients, auth_codes, tokens (hashed), devices (hashed token, paused), device_codes, audit
- OAuth 2.0: PKCE S256, dynamic client registration, consent page, refresh rotation, revocation, `.well-known/oauth-authorization-server` + `oauth-protected-resource/mcp`
- browser pages: /auth/login, /auth/consent, /device/verify, /device/approve, / (device list). Signed-cookie sessions (`BRC_SESSION_SECRET`)
- device pairing: POST /device/start -> code; owner approves in browser; POST /device/poll -> device token. Agent stores it in `$BRC_HOME/device.json` (0600), re-pairs automatically on 401
- /mcp: stateless Streamable HTTP, bearer-protected. Current tools are `list_devices` and the nine coding tools documented in the [README](../README.md#tools-available-to-the-ai). The relay filters device advertisements and rejects all other MCP calls. Tools accept `deviceId`; one online device is selected automatically.
- single-user v1: admin user from `BRC_ADMIN_USER` (default admin) / `BRC_ADMIN_PASSWORD` (required)
- e2e: `node scripts/e2e-oauth.mjs <url> <user> <pass>` - 14/14 checks pass (discovery, DCR, PKCE, login, consent, token, initialize, tools/list, list_devices, start_process on device, 401 on bad token, refresh rotation)

### Run locally (Phase 2)
    $env:PORT=3210; $env:PUBLIC_URL='http://localhost:3210'; $env:BRC_ADMIN_PASSWORD='...'; $env:BRC_SESSION_SECRET='...'
    node packages/relay/dist/cli.js
    node packages/agent/dist/cli.js --relay http://localhost:3210 --name MyPC     # prints pairing code, opens browser
    # Claude: Settings -> Connectors -> add  <PUBLIC_URL>/mcp  -> sign in -> Allow

## Phase 3 status (done)
- images: packages/relay/Dockerfile (node:24-alpine, 263 MB, non-root, HEALTHCHECK) and packages/agent/Dockerfile (node:24-bookworm-slim + bash/git/curl, for Linux servers)
- docker-compose.yml profiles: `local` (relay on 127.0.0.1:PORT), `tunnel` + `cloudflare` (cloudflared sidecar, TUNNEL_TOKEN) or `tunnel` + `ngrok` (static NGROK_DOMAIN), `cloud` (relay + Caddy auto-TLS on DOMAIN)
- deploy/Caddyfile, .env.example, .dockerignore, scripts/tunnel-ngrok.{sh,ps1} for a quick random-URL dev tunnel
- verified: local profile 14/14 e2e; device tokens persist in `relay-data` volume across `compose down/up`; Windows host agent + Linux container agent on one relay; multi-device routing (`scripts/e2e-multidevice.mjs`)
- compose gotcha: profile-specific `${VAR:?}` breaks every profile (compose interpolates all services) -> use `${VAR:-}` defaults

### Deploy cheat sheet
    cp .env.example .env   # set PUBLIC_URL, BRC_ADMIN_PASSWORD, BRC_SESSION_SECRET
    docker compose --profile local up -d                            # http://localhost:3000
    docker compose --profile tunnel --profile cloudflare up -d      # + CLOUDFLARE_TUNNEL_TOKEN, PUBLIC_URL=https://rdp.yourdomain
    docker compose --profile tunnel --profile ngrok up -d           # + NGROK_AUTHTOKEN, NGROK_DOMAIN, PUBLIC_URL=https://<domain>
    docker compose --profile cloud up -d                            # VPS: DOMAIN=..., PUBLIC_URL=https://DOMAIN
    docker run -d -v brc-agent:/home/rdp/.brc -e BRC_RELAY=https://... -e BRC_NAME=srv brc/agent

## Phase 4 status (done)
- ChatGPT remote MCP and Claude use the same `/mcp` endpoint and OAuth Dynamic Client Registration flow.
- OAuth metadata is published at both protected-resource discovery paths and advertises S256 PKCE, authorization-code + refresh-token grants, and DCR.
- Authorization responses include RFC 9207 `iss`; access and refresh-token exchanges preserve and validate the requested MCP `resource`.
- `/auth/clients` is an inspection/revocation page for automatically registered clients; there is no manual callback URL or redirect override.
- `mcp/invoke.ts` handles device resolution, pause checks, and audit for MCP tool calls.
- e2e: `node scripts/e2e-oauth.mjs <url> <user> <pass>` validates discovery, DCR, PKCE, consent, token refresh, and MCP calls.

## Phase 5 status (done) - v1.0
- /admin dashboard: devices (rename / pause / resume / delete = revoke token + disconnect), call stats, last 100 audit rows
- pause enforced on MCP tool calls; delete closes the live socket with 4401
- OAuth clients are created through DCR and can be reviewed/revoked from `/auth/clients`
- login rate limit: 5 failures per IP+username -> 5 min lock (429)
- agent `--install-service` / `--uninstall-service`: Windows Task Scheduler (ONLOGON, hidden via .cmd + wscript, log ~/.brc/agent.log), Linux systemd --user unit, macOS LaunchAgent. Pair first, then install
- agent `--allow-dir <path>` (repeatable) persists allowedDirectories; upstream default is the home directory, blocked-commands list unchanged
- e2e: `scripts/e2e-admin.mjs` 8/8; previous suites unchanged

### Not done (deliberately)
- Postgres store: SQLite is sufficient for a single relay instance; add only for multi-instance
- multi-tenant users: v1 is single admin user
- dropping md-to-pdf/puppeteer from the agent (write_pdf downloads Chrome on first use)

## Phase 6 status (hardening)
- `pnpm test` = `test:unit` (node:test: password hashing, store tokens/devices/pairing/audit, login limiter, device hub protocol/id mismatch, timeouts, ambiguity) + `test:e2e` (`scripts/e2e-all.mjs` boots relay + agent on a scratch port/db, auto-pairs, then runs OAuth/MCP and admin checks)
- `.github/workflows/ci.yml`: build + unit + e2e on ubuntu and windows, npm tarball artifacts, Docker image build + smoke
- security headers (nosniff, frame DENY, no-referrer, no-store, HSTS on https), body limits on public endpoints (64 kb forms, 4 kb pairing JSON)
- SECURITY.md: model, defaults, threat notes
- rate-limit caveat: e2e-admin locks `admin` for 5 min; the runner uses a fresh relay so it is only an issue when running that script by hand twice

## Plugins: relay admin + marketplace
- `/admin` shows pending AI plugin requests and a Plugins section per device (status, error, userAction, enable/disable/remove/refresh tools,
  env form with password inputs; values go to the agent only and are never stored, logged or audited on the relay).
- `/admin/marketplace` searches the official MCP Registry server side (`plugins/registry.ts`: 8 s timeout, 5 min cache;
  `BRC_MCP_REGISTRY_URL`, `BRC_MCP_REGISTRY_FIXTURE=<file>` for offline/tests). Mapping: npm stdio -> npm, pypi stdio -> pypi,
  streamable-http https remote -> remote (URL variables + headers collected in the form), oci -> "not supported (Docker)", non-exact versions not installable.
  A Custom form takes `pkg@1.2.3`, `pkg==1.2.3`, a command line or an https URL.
- MCP tools on the relay: `search_mcp_registry` (read-only) and `request_plugin_install` (writes a *pending* row in `plugin_requests`).
  Nothing is installed until the owner opens the request in /admin, fills in env vars/headers and submits the install form (= approval).
  Audit rows: `plugin.request(...)`, `plugin.approve(...)`, `plugin.install(...)`, `plugin.reject|enable|disable|remove|refresh|set_env(...)`.
- New POST routes use a session-bound HMAC CSRF token (`Sessions.csrfToken/verifyCsrf`) in addition to the SameSite=Lax session cookie.
- Tests: `packages/relay/test/plugins.test.mjs`, `packages/agent/test/plugin-admin.test.mjs`, `scripts/e2e-plugins.mjs` (run by e2e-all).
