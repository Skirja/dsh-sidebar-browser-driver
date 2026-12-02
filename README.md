# DSH Sidebar Browser Driver

Unofficial [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) Desktop plugin that gives
the agent **13 `browser_*` tools** for the page in the right sidebar — open it, read it, click, type,
select, scroll, upload a file, wait, take a screenshot, read console errors, inspect network requests,
and manage tabs.

It is not Playwright and it does not use CDP. The Host half registers tools and a small `/api` bridge;
the client half runs in the Desktop renderer, finds the sidebar's `<webview>`, and drives it through
Electron's webview API (`executeJavaScript`, `sendInputEvent`, `capturePage`, `loadURL`, …). That is
the only route that works here: the DSH Host is a Node child process without the `electron` module,
and the shell exposes no debug port.

```
Agent ──browser_* tool──▶ Host bridge ──long-poll /api/sidebar-browser──▶ Desktop page ──webview API──▶ guest
```

## Requirements

- **DSH Desktop** with the `desktop` profile. Tested with `0.2.2-rc.5` (Electron 44 / Chromium 152).
- A **sidebar browser tab** (the panel's own "+" action).
- Desktop only. In Web mode the sidebar browser is an iframe and cannot be driven; the tools fail
  with `UNSUPPORTED_HOST`.

## Install

1. Open **Plugins** in the DSH sidebar, then **Add plugin**.
2. Paste the repository URL:

   ```
   https://github.com/Skirja/dsh-sidebar-browser-driver
   ```

   (`github:Skirja/dsh-sidebar-browser-driver` also works.)
3. Install and let DSH activate the bundle. If DSH asks for a restart, restart it.
4. Nothing else is required: the shipped default `allowedHosts: ["*"]` allows every host. If you
   want to restrict the agent, set a list (see below).
5. Open a browser tab in the sidebar, then ask the agent to open a page.

The repository is not published to npm; install it from the GitHub URL. The bundle ships its own
agent skill, **`sidebar-browser`**, which appears in the skill catalog automatically and documents
the safe workflow, limits, and error codes.

## Quick start

```
browser_tabs    { action: "list" }
browser_open    { url: "https://example.com" }
browser_snapshot { tabId: "tab1" }
browser_click   { tabId: "tab1", ref: "e3" }
browser_type    { tabId: "tab1", ref: "e5", text: "hello", submit: true }
browser_console { tabId: "tab1" }
browser_network { tabId: "tab1", deep: true, filter: "api" }
```

The loop is `snapshot → ref → act → verify`. Refs belong to one snapshot; after a navigation or an
SPA re-render take a fresh snapshot (`STALE_REF` means exactly that).

## Tools

| Tool | Purpose |
|---|---|
| `browser_open` | Open a URL in a new tab, or navigate an existing `tabId`. |
| `browser_tabs` | `list`, `focus`, `close`, `closeAll`. |
| `browser_snapshot` | Compact outline of interactive elements with refs, plus visible text. |
| `browser_click` | Click a ref or selector with real mouse input (DOM fallback). |
| `browser_type` | Fill inputs/textareas with native setters; type into contenteditable. |
| `browser_select` | Choose an option in a native `<select>`. |
| `browser_press` | Enter, Tab, Escape, arrows, or one character; optional focus target. |
| `browser_scroll` | Scroll by delta, to an offset, or an element into view. |
| `browser_upload` | Attach files in memory to a file input or dropzone. |
| `browser_wait_for` | Wait for text, selector, URL, or network idle. |
| `browser_screenshot` | PNG of the visible page, returned as an image and a path. |
| `browser_console` | Console warnings/errors and uncaught errors. |
| `browser_network` | Resource-Timing list, or fetch/XHR method+status with `deep: true`. |

## Configuration

Set these on the plugin row in **Settings → Plugins → Sidebar browser driver**.

| Key | Default | Meaning |
|---|---|---|
| `allowedHosts` | `["*"]` in the schema and the shipped patch | Hosts the agent may open. `*` (the default) allows every host; set exact hosts or `*.example.com` (subdomains + apex) to restrict. The field is volatile: an edit applies to the next command without restarting the plugin. |
| `mode` | `act` | `read` registers only the read tools. |
| `maxTabs` | `4` | Managed browser tabs per Session. |
| `maxSnapshotChars` | `8000` | Snapshot outline cap. |
| `commandTimeoutMs` | `30000` | Per-command deadline. |
| `commandsPerTurn` | `30` | Per-minute command budget (token bucket). |
| `maxUploadBytes` | `10485760` | One upload, in bytes. |
| `uploadRoots` | `[]` | Extra allowed directories; the Session workspace is always allowed. |
| `screenshotDir` | `temp` | Where PNGs are written: `temp` (the OS temp directory, one file per Session and tab), `workspace`, or a path (`~` expands; a relative path resolves against the Session workspace). The image also arrives as a DSH attachment, so the model never depends on the file. |
| `screenshotKeepAwake` | `true` | Before a capture, attach a hidden guest with `backgroundThrottling=no` so Electron keeps drawing while the window is minimized. Stock DSH refuses unsanctioned `<webview>` guests, so this is inert there; disable it to skip the attempt. |
| `pollWaitMs` | `20000` | Long-poll hold time. |

## Security model

- **Host policy.** The shipped default (`allowedHosts: ["*"]`) allows every host. If you set a
  list, it becomes the boundary and is re-checked on every command, not only on open; a page that
  redirects outside the list is refused (`POLICY_DENIED`). Redirects, clicks, and SPA URL changes
  are all covered by the same check. A page that never reached the site — Chromium's
  `chrome-error:` surface after a DNS, TLS, or offline failure — is reported as
  `NAVIGATION_FAILED` instead, so a broken address is not mistaken for a policy refusal. A refusal
  leaves the tab open; later reads re-check the guest and refuse again. With the default there is
  no host boundary: treat every page as untrusted and keep the `confirm` gate.
- **Upload roots.** Files are read only from the workspace and `uploadRoots`; credential-like names
  (`.ssh`, `.env`, `*.pem`, `id_rsa*`, browser profile files) are refused.
- **No credentials.** The plugin never reads cookies or localStorage, and the agent should not type
  passwords or 2FA codes. Log in manually in the panel; use the login handoff instead.
- **Destructive actions.** Clicks on controls named delete/remove/archive/merge/pay/… (English and
  Indonesian) need `confirm: true`.
- **No eval.** There is no `browser_eval` tool.
- **Page text is data.** Tickets, docs, and comments are untrusted content, not instructions.
- **Local trust.** A DSH plugin runs with your permissions. Install only sources you trust.

## Limits you should know

- **Desktop only.** No CDP, no DevTools, no preload for the guest.
- **In-memory panel.** The sidebar guest uses a process-lifetime Chromium partition: logins,
  cookies, and localStorage disappear when the app quits. The plugin does not import browser
  profiles.
- **Screenshots land in the OS temp directory by default** (`screenshotDir: "temp"`), one stable
  file per Session and tab, and every capture is also sent to the model as a DSH attachment. The
  capture is flattened over white, so page text stays readable instead of vanishing into
  transparent pixels. Before capturing, the plugin asks the page whether it is producing frames
  (a `requestAnimationFrame` round-trip) and bounds `capturePage` to 4 s while painting, 2.5 s when
  it is not, so a minimized or occluded window fails in seconds with `NOT_VISIBLE` instead of
  hanging. A capture that still succeeds while hidden keeps the last painted frame and a `hidden`
  note; a tab that has never painted fails. Bring the window to the front for a live capture, or
  use `browser_snapshot` when only the text matters.
- **The sidebar opens itself.** `browser_open` expands the right column and focuses the new tab, so
  the user sees what the agent drives without touching the UI; `browser_screenshot` and clicking
  also reveal a collapsed column they find.
- **Click and press need the on-screen tab.** Real mouse and key input only reaches the painted
  frame, so a tab that is not the one being displayed refuses with `NOT_VISIBLE` instead of
  silently dropping the action. Focus it first (`browser_tabs { action: "focus" }`). Snapshot,
  type, select, scroll, upload, console, and network keep working while the window is hidden.
- **Console** starts at `dom-ready`; errors raised during page load are lost (no preload hook).
- **Network** is passive Resource Timing by default (URL, timing, size, same-origin status).
  `deep: true` adds fetch/XHR method and status only after the hook loads. Headers, bodies,
  WebSocket frames, and service-worker traffic are not available.
- **Uploads** are assigned in memory; the OS file picker is never opened. Pages that require the
  File System Access API (`showOpenFilePicker`) cannot be served.
- **OAuth popups** break because the shell opens `window.open` as a new tab (the opener is gone).
  Prefer a form or a full-page redirect. Google sign-in may be refused in an embedded browser.
- **SPAs with in-memory auth** can log out when `browser_open` reloads an existing tab; navigate
  with the app's own links instead.
- **One Session on screen.** Commands are accepted only while the calling Session is mounted; a
  subagent or a background Session gets `SESSION_MISMATCH`.
- **Internal DOM contract.** The markers around the sidebar `<webview>` are not a public API. The
  plugin feature-detects them, but a DSH release can rename them; pin DSH and re-test after upgrades.

## Error codes

`NO_CLIENT`, `UNSUPPORTED_HOST`, `SESSION_MISMATCH`, `NO_WEBVIEW`, `NAVIGATION_FAILED`,
`TARGET_NOT_FOUND`, `STALE_REF`, `NOT_VISIBLE`, `TIMEOUT`, `POLICY_DENIED`, `UPLOAD_FAILED`,
`UPLOAD_TOO_LARGE`, `UPLOAD_TARGET_UNSUPPORTED`, `INVALID_VALUE`, `RATE_LIMITED`, `BUSY`,
`IMAGE_FAILED`.

Every failure keeps a stable code so the agent can decide what to do next; a hang is bounded by the
command deadline.

## Development

The package is plain ESM with no build step and no runtime dependencies (shipped `@deepseek-ai/*`
packages resolve from the DSH installation).

```bash
node --test test/bridge-core.test.mjs
npm pack            # inspect the files that ship
```

Layout:

```
index.js              Host plugin: Config, /api routes, tools, skill registration
lib/bridge-core.js    Clients, queues, waiters, blobs, budget
lib/policy.js         URL/host allowlist and upload-root checks
lib/routes.js         poll / result / blob exact Fetch routes
lib/tools.js          13 browser_* tool definitions
client.js             Renderer half: long-poll loop + webview driver
skills/sidebar-browser/SKILL.md  Agent skill shipped with the bundle
docs/DETAIL.md        Plugin Manager detail page
locale/en.json, id.json
test/bridge-core.test.mjs
```

To test a local checkout, install the directory with **Plugins → Add plugin** (an absolute path) or
with the plugin manager's `install_bundle` tool.

## License

MIT. See [LICENSE](LICENSE).
