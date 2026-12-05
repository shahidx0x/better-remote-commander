// Plugin admin and marketplace, end to end (no internet: the relay must run with
// BRC_MCP_REGISTRY_FIXTURE=scripts/fixtures/mcp-registry.json, as e2e-all.mjs does).
// node scripts/e2e-plugins.mjs http://localhost:3000 admin pass [path/to/relay.sqlite]
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';

const [base, user, pass, dbFile] = process.argv.slice(2);
const step = (n, ok, extra = '') => console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${extra ? '  ' + String(extra).slice(0, 160) : ''}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fixture = path.resolve('packages/agent/test/fixtures/echo-mcp.mjs');
const cmdLine = `"${process.execPath}" "${fixture}"`;
const SECRET = 'e2e-secret-' + Math.random().toString(36).slice(2, 10);

const post = (p, body, cookie, extraHeaders = {}) => fetch(`${base}${p}`, { method: 'POST', redirect: 'manual', headers: { ...(cookie ? { cookie } : {}), 'content-type': 'application/x-www-form-urlencoded', ...extraHeaders }, body: new URLSearchParams(body) });
const page = async (p, cookie) => (await fetch(`${base}${p}`, { headers: { cookie } })).text();
async function waitFor(fn, ms = 20_000) { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await sleep(300); } return null; }
const pluginBlock = (html, id) => { const i = html.indexOf(`data-plugin="${id}"`); return i < 0 ? '' : html.slice(i, html.indexOf('class="plugin"', i + 10) >>> 0 || undefined); };

// --- login, csrf, device
let r = await post('/auth/login', { username: user, password: pass, returnTo: '/admin' });
const cookie = (r.headers.get('set-cookie') ?? '').split(';')[0];
let html = await page('/admin', cookie);
// The marketplace page always carries a form (custom install), so the token is always there.
const csrf = (await page('/admin/marketplace', cookie)).match(/name="csrf" value="([^"]+)"/)?.[1];
const deviceId = html.match(/name="device_id" value="([^"]+)"/)?.[1];
step('admin page has Plugins section + csrf token', !!csrf && !!deviceId && /id="plugins"/.test(html), `device=${deviceId}`);
const supported = await waitFor(async () => (await page('/admin', cookie)).includes(`href="/admin/marketplace?device=${encodeURIComponent(deviceId)}"`));
step('agent reports plugins (protocol `plugins` frame)', !!supported);

// --- marketplace (fixture registry)
html = await page('/admin/marketplace?q=echo', cookie);
step('marketplace search lists registry entries', /data-name="io.example\/echo-npm"/.test(html) && /data-name="io.example\/echo-remote"/.test(html));
step('registry text is escaped', html.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;') && !html.includes('<script>alert') && !html.includes('href="javascript:'));
step('Docker entry shown as not supported', /data-name="io.example\/echo-docker"[\s\S]*?not supported \(Docker\)/.test(html));
step('unpinned npm version not installable', /data-name="io.example\/echo-latest"[\s\S]*?no exact package version/.test(html));
html = await page('/admin/marketplace/install?name=io.example%2Fecho-remote', cookie);
step('install form collects URL variable + secret header', /name="in_var_tenant"/.test(html) && /name="in_header_Authorization" type="password"/.test(html));

// --- security: csrf, login required
r = await post('/admin/plugins/action', { device_id: deviceId, plugin_id: 'x', action: 'disable' }, cookie);
step('POST without csrf token -> 403', r.status === 403, `status ${r.status}`);
r = await post('/admin/plugins/install', { csrf, source: 'custom', custom_type: 'command', custom_spec: cmdLine, device_id: deviceId });
step('POST without session -> login redirect', r.status === 302 && /\/auth\/login/.test(r.headers.get('location') ?? ''), `status ${r.status}`);

// --- custom command install via plugin_admin
r = await post('/admin/plugins/install', { csrf, source: 'custom', custom_type: 'command', custom_spec: cmdLine, plugin_id: 'echo-e2e', name: 'Echo e2e', xenv_name_1: 'ECHO_SECRET', xenv_value_1: SECRET, device_id: deviceId }, cookie);
const installHtml = await r.text();
step('custom command install', r.status === 200 && /installed/.test(installHtml) && !/Not installed/.test(installHtml), installHtml.match(/<li>.*?<\/li>/)?.[0]);
html = await waitFor(async () => { const h = await page('/admin', cookie); return /installed/.test(pluginBlock(h, 'echo-e2e')) ? h : null; });
step('plugin visible in /admin as installed', !!html);
step('env key shown, value never rendered', !!html && /set_ECHO_SECRET/.test(html) && !html.includes(SECRET));

// --- MCP: api key, tools
html = await (await post('/auth/apikeys', { name: 'e2e-plugins', csrf: (await page('/auth/apikeys', cookie)).match(/name="csrf" value="([^"]+)"/)?.[1] ?? '' }, cookie)).text();
const apiKey = html.match(/value="(brc_ak_[^"]+)"/)?.[1];
const H = { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
let rpcId = 0;
async function rpc(method, params) {
  const res = await fetch(`${base}/mcp`, { method: 'POST', headers: H, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }) });
  const t = await res.text();
  const m = t.match(/^data: (.+)$/m);
  return m ? JSON.parse(m[1]) : JSON.parse(t);
}

const tools = (await rpc('tools/list', {})).result?.tools?.map((t) => t.name) ?? [];
const removedTools = ['list_plugin_tools', 'call_plugin_tool', 'search_mcp_registry', 'request_plugin_install'];
step('installed plugins add no MCP tools', tools.length === 10 && removedTools.every((name) => !tools.includes(name)));
for (const name of removedTools) {
  const result = await rpc('tools/call', { name, arguments: { deviceId } });
  step(`MCP rejects ${name}`, result.result?.isError === true, result.result?.content?.[0]?.text);
}

// --- disable and re-enable in the dashboard
r = await post('/admin/plugins/action', { csrf, device_id: deviceId, plugin_id: 'echo-e2e', action: 'disable' }, cookie);
const disabled = await waitFor(async () => /value="enable"/.test(pluginBlock(await page('/admin', cookie), 'echo-e2e')));
step('disable via admin', r.status === 302 && !!disabled);
r = await post('/admin/plugins/action', { csrf, device_id: deviceId, plugin_id: 'echo-e2e', action: 'enable' }, cookie);
const enabled = await waitFor(async () => /value="disable"/.test(pluginBlock(await page('/admin', cookie), 'echo-e2e')));
step('re-enable via admin', r.status === 302 && !!enabled);

// --- set env (values only to the agent)
r = await post('/admin/plugins/env', { csrf, device_id: deviceId, plugin_id: 'echo-e2e', set_ECHO_SECRET: '', xenv_name_1: 'ECHO_OTHER', xenv_value_1: SECRET + '-2' }, cookie);
html = await waitFor(async () => { const h = await page('/admin', cookie); return /set_ECHO_OTHER/.test(pluginBlock(h, 'echo-e2e')) ? h : null; });
step('set env vars', r.status === 302 && !!html && /set_ECHO_SECRET/.test(html) && !html.includes(SECRET));

// --- audit
html = await page('/admin', cookie);
step('audit has plugin install entry', /plugin\.install\(echo-e2e\)/.test(html));
// --- remove
await post('/admin/plugins/action', { csrf, device_id: deviceId, plugin_id: 'echo-e2e', action: 'remove' }, cookie);
html = await waitFor(async () => { const h = await page('/admin', cookie); return !/data-plugin="echo-e2e"/.test(h) ? h : null; });
step('remove plugin', !!html);

// --- relay never stored secrets
if (dbFile) {
  const files = [dbFile, `${dbFile}-wal`].filter((f) => existsSync(f));
  const leaked = files.some((f) => readFileSync(f).includes(Buffer.from(SECRET)));
  step('relay database holds no plugin secrets', files.length > 0 && !leaked, files.map((f) => path.basename(f)).join(','));
}
