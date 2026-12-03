# MCP Browser Container

**A self-hosted Chromium browser for AI agents, with a temporary human takeover link.**  
Playwright + Docker + Xvfb + x11vnc + noVNC, exposed through a compact MCP interface.

Unlike a screenshot-only browser, this server lets an agent hand an actual browser window to a human, then resume automation in that same graphical session. No VNC desktop client is required.

## Features

- Headless Chromium for normal automation; an isolated graphical browser on demand.
- Six MCP tools, batched navigation and interaction, DOM accessibility snapshots, JavaScript evaluation, multiple tabs.
- JPEG screenshots and temporary file download links (30 minutes).
- Upload/download via session-local files; no shared host filesystem browsing.
- Saved cookies, local storage and IndexedDB through private profile keys and a persistent Docker volume.
- Human takeover through a random, single-viewer noVNC URL valid for 15 minutes. Automated actions are blocked while manual control is active. Revoke early to resume.
- Optional upstream SOCKS/HTTP proxy; optional Ubuntu package mirror for the build.
- Loopback-only MCP port by default, mandatory bearer authentication, non-root container, dropped Linux capabilities and no Docker socket mount.

## Quick start (Linux server)

Prerequisites: Docker Engine with Docker Compose v2, Git and OpenSSL. Allow at least 2 GB of host RAM for a small deployment (more for heavy sites). The browser container defaults to 1 GiB RAM and 384 MiB shared memory.

```sh
git clone https://github.com/persamplex/mcp-browser-container.git
cd mcp-browser-container
cp .env.example .env
chmod 600 .env
sed -i "s/^MCP_AUTH_TOKEN=.*/MCP_AUTH_TOKEN=$(openssl rand -hex 32)/" .env
docker compose up -d --build
docker compose ps
docker compose logs -f browser
```

The service listens on the host's **127.0.0.1:8933**. The MCP endpoint is `http://127.0.0.1:8933/mcp`. No public port or domain is needed for local use. For a remote server, an SSH tunnel can forward the loopback port:

```sh
ssh -N -L 8933:127.0.0.1:8933 user@your-server
```

Use the token from your own .env privately in the MCP client's bearer Authorization header. An example configuration (exact keys vary by client):

```json
{
  "mcpServers": {
    "browser-pool": {
      "url": "http://127.0.0.1:8933/mcp",
      "headers": {"Authorization": "Bearer YOUR_GENERATED_TOKEN"}
    }
  }
}
```

MCP transport: stateless JSON-RPC over HTTP POST, protocol version 2025-03-26. Clients must support HTTP MCP and custom headers. This implementation does not provide an SSE stream or OAuth discovery.

### Smoke test

Run inside the project directory on the server:

```sh
TOKEN=$(sed -n 's/^MCP_AUTH_TOKEN=//p' .env)
curl -fsS http://127.0.0.1:8933/mcp \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

Expected: six tools. An unauthenticated POST should return 401. Never paste your actual token into a public issue.

### Public HTTPS links (optional)

For human takeover and file links that work from outside the server, point a DNS A/AAAA record at the server, open TCP 80/443, and edit .env:

```dotenv
PUBLIC_DOMAIN=browser.example.com
PUBLIC_ORIGIN=https://browser.example.com
```

Use your real domain, then:

```sh
docker compose --profile https up -d --build
```

Caddy obtains a certificate automatically when DNS and inbound connectivity permit. It forwards only /browser-control/ and /browser-files/ paths. The MCP API stays private. If another reverse proxy already owns 80/443, omit the Caddy profile and configure that proxy to forward only these paths to the loopback port, including WebSocket upgrades and a read timeout of at least 910 seconds. Do not log capability URLs. Do not forward the entire backend publicly. Set PUBLIC_ORIGIN to the exact external origin, without a path. Remote HTTPS is strongly recommended; local HTTP is for loopback testing only.

### MCP Gateway / MCPJungle

Register the service using its reachable address from the gateway's network, not the gateway container's own localhost. For example, on a host-based gateway:

```sh
mcpjungle register --name browser-pool \
  --url http://127.0.0.1:8933/mcp \
  --bearer-token "$TOKEN" \
  --description "Browser automation with temporary human control"
```

For a containerized gateway, connect it to the Compose network and use http://browser:8933/mcp, or configure a private authenticated route. Protect the gateway itself. Re-register after upgrading tool schemas (MCPJungle supports --force). Clients may need to refresh their tool list.

## Tool reference

| Tool | Arguments | Purpose |
|---|---|---|
| session_open | profile? | New isolated session, optionally restore saved login state. Returns token. |
| session_close | token | Close browser context, revoke live control, release memory. |
| page_batch | token, actions[] | Execute 1–8 operations in order; returns results and partial errors. |
| vnc_open | token | Create private 15-minute control URL, or return the existing active URL. |
| vnc_status | token | Check active status and expiresAt; does not renew link. |
| vnc_close | token | Revoke URL, disconnect viewer, resume automation. |

Session and profile tokens are private credentials. Only the intended user should receive a temporary control or file URL.

### page_batch operations

| Operation | Fields / behavior |
|---|---|
| goto | url; navigate to HTTP(S) public-domain URL |
| inspect | accessibility snapshot and current URL |
| read | selector?; visible text (body by default) |
| click | selector OR role + name OR x + y |
| fill | selector or role + name, value |
| press | selector or role + name, key |
| scroll | x?, y?; wheel deltas |
| wait | selector? or ms? |
| evaluate | script; JavaScript in the current page, bounded output/time |
| new_tab | url?; open a tab |
| list_tabs | list index, URL, active and crash state |
| update_tab | index; select tab for automation |
| close_tab | index?; close selected tab |
| screenshot | filename?, fullPage?; JPEG and 30-minute link |
| download | selector or role + name, filename?; capture browser download |
| upload | filename, selector?; attach session file |
| file_list | list session files |
| file_put | filename, data (base64) |
| file_get | filename, offset?, length?; chunked base64 |
| file_delete | filename |
| file_link | filename; temporary download link |
| link_revoke | url; revoke session-owned file link |
| profile_save | store cookies/local storage/IndexedDB, return private profile key |
| profile_delete | remove saved profile associated with session |

Limits: 3 tabs, 8 MiB per file, 32 MiB total session files, 16 MiB per saved profile, 15-minute idle session lifetime, 14-second batch budget checked between operations. Default concurrent sessions: one; configurable up to four, subject to RAM. Browser startup and human handoff may take longer than a batch.

### Example workflow

MCP calls use tools/call with params.name and params.arguments. First open a session, then use its returned token:

```json
{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"session_open","arguments":{}}}
```

```json
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"page_batch","arguments":{"token":"SESSION_TOKEN","actions":[{"op":"goto","url":"https://example.com"},{"op":"inspect"},{"op":"screenshot"}]}}}
```

To hand over the browser:

```json
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"vnc_open","arguments":{"token":"SESSION_TOKEN"}}}
```

Open the returned URL in a browser. Use mouse and keyboard to perform authorized manual tasks, such as signing in or reviewing a form. When finished, call vnc_close. Use page_batch again, optionally save a profile with profile_save, then session_close. The first handoff copies supported storage and reloads tabs; unsaved form data, sessionStorage and in-memory state may be lost. Some sites may require a new login. Manual input is not a mechanism to automate or circumvent website verification.

## Architecture

```mermaid
flowchart LR
  A[Agent / MCP client] -->|Authenticated HTTP| B[Node MCP server]
  B --> C[Playwright / Chromium]
  B --> D[Dedicated Xvfb display]
  D --> E[x11vnc]
  E --> F[Websockify]
  U[Human browser] -->|HTTPS / WebSocket| P[Reverse proxy]
  P --> B
  B --> F
  B --> V[(Private profile volume)]
```

## Settings

| Environment | Default / purpose |
|---|---|
| MCP_AUTH_TOKEN | Required, at least 32 characters; generate securely |
| PUBLIC_ORIGIN | http://127.0.0.1:8933 |
| PUBLIC_DOMAIN | Caddy hostname when HTTPS profile is enabled |
| BROWSER_PROXY | Optional reachable HTTP/SOCKS proxy URL; empty means direct egress |
| MAX_SESSIONS | 1, range 1–4 |
| UBUNTU_MIRROR | Optional build argument for an Ubuntu 24.04 mirror |
| PROFILE_DIR | /profiles inside container |

## Security and operational limitations

This is a **trusted single-operator service**, not a hardened public multi-tenant browser platform. Do not give the MCP bearer token to untrusted users. The URL validation is a hostname heuristic, not a complete SSRF defense; enforce network-level egress rules or an allowlisting proxy to block private, loopback, link-local, metadata and internal DNS destinations. The default Compose bridge has direct egress. For stronger isolation, deploy in a dedicated VM/network with controlled proxy-only access. Chromium is run using the upstream Playwright container defaults; container isolation is not a substitute for a browser sandbox. Never mount host secrets, Docker socket or sensitive folders.

Treat saved profiles as passwords. Protect the volume and backups. Temporary URLs are bearer capabilities, not identity-based login; anyone who has the link can use it until expiry or revocation. Keep them out of access logs, analytics and chat history shared with others. Avoid exposing sensitive pages during takeover. Manual control is single-viewer, and the timer is not extended by use. Screenshots/files remain in process memory until revoked or expired; profile data is stored on disk. Restart loses unsaved sessions and links, not saved profiles.

## Maintenance and troubleshooting

```sh
docker compose logs --tail=100 browser
docker compose ps
docker stats
git pull
docker compose up -d --build
```

Use the same Compose project name to keep the volume. Do not run docker compose down -v unless you intend to delete saved profiles. If VNC fails, inspect Xvfb/x11vnc/websockify startup logs; the server checks the RFB handshake before publishing a link. If the page loads but the display does not connect, verify the external origin, reverse proxy WebSocket upgrades and HTTPS certificate. If Chromium crashes under heavy pages, increase memory and reduce concurrent sessions/tabs. For slow package downloads, set UBUNTU_MIRROR to a reachable, trusted Ubuntu mirror that serves noble, noble-updates, noble-security and noble-backports.

## Release status

Derived from the working 1.4.0 deployment. The original implementation was tested for actual RFB frame transfer over HTTPS, handoff, explicit revocation (HTTP 404), automation locking and resumption. This portable edition replaces deployment-specific addresses with environment configuration, adds API authentication and a loopback-first Compose setup. A fresh installation should be validated in your environment; it is not independently security audited.

## فارسی

این پروژه یک مرورگر Chromium قابل نصب روی سرور برای ابزارهای MCP است. علاوه بر باز کردن سایت، کلیک، تایپ، دانلود فایل و اسکرین‌شات، امکان واگذاری کنترل زنده مرورگر به کاربر را دارد. لینک کنترل ۱۵ دقیقه معتبر است و تا زمان بستن آن، اجرای دستورات خودکار متوقف می‌شود.

برای نصب، مراحل Quick start را اجرا کنید. فایل .env را خصوصی نگه دارید. برای لینک عمومی، بخش Public HTTPS links را دنبال کنید. برای استفاده از پروکسی، BROWSER_PROXY را با آدرس پروکسی قابل دسترس از کانتینر تنظیم کنید. پروفایل‌های ورود در ولوم Docker باقی می‌مانند؛ کلید پروفایل و توکن MCP را منتشر نکنید. این نسخه برای استفاده شخصی یا کاربران مورد اعتماد طراحی شده است، نه سرویس عمومی چندکاربره.
