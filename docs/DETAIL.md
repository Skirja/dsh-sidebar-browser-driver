# Sidebar browser driver

Agent tools for the DSH Desktop sidebar browser (`ui-sidebar-browser`). The plugin has two halves:

- **Host** registers the `browser_*` tools and two exact `/api` routes.
- **Client** runs in the Desktop renderer, finds the panel's `<webview>` and drives it with the
  Electron webview API.

It is Desktop-only. In Web mode the browser panel does not exist and the tools fail with
`UNSUPPORTED_HOST`.

## Setup

1. Open a browser tab in the sidebar (the panel's own "+" action works).
2. By default every host is allowed (`allowedHosts: ["*"]`). To restrict the agent, set
   `allowedHosts` to the sites it may use; a host outside the list is refused with `POLICY_DENIED`.
3. Ask the agent to use `browser_open`.

## Tools

Read-only: `browser_snapshot`, `browser_screenshot`, `browser_console`, `browser_network`,
`browser_tabs` (`list`), `browser_wait_for`.
Mutating: `browser_open`, `browser_click`, `browser_type`, `browser_select`, `browser_press`,
`browser_scroll`, `browser_upload`, `browser_tabs` (`focus`/`close`/`closeAll`).

## Limits you should know

- **No persistence.** The panel's partition is in-memory, so cookies and logins disappear when the
  app quits. There is no import from Chrome/Edge.
- **Screenshots** are flattened over white, so text stays readable. The capture is bounded: a
  `requestAnimationFrame` probe decides whether the page is painting, then `capturePage` gets 4 s
  (painting) or 2.5 s (not painting), so a minimized or occluded window fails in seconds with
  `NOT_VISIBLE` instead of hanging. A hidden window that still answers keeps the last painted frame,
  flagged as stale; a never-painted tab fails with `NOT_VISIBLE`. Bring the window forward for a
  live frame, or use `browser_snapshot` when only text and refs matter.
- **A failed navigation is not a policy refusal.** Chromium's `chrome-error:` surface (DNS, TLS,
  offline) reports `NAVIGATION_FAILED` with the net error and a hint, and the tab is left open.
- **Click and press** need the on-screen tab: other tabs refuse with `NOT_VISIBLE` rather than
  silently dropping input. Snapshot, type, select, scroll, upload, console, and network keep
  working while the window is hidden.
- **Console** starts capturing at `dom-ready`; errors raised during page load are lost.
- **Network** uses Resource Timing by default (URL, timing, size, status for same-origin).
  `deep: true` adds `fetch`/XHR method and status for requests started after the hook is installed.
  Headers, WebSocket frames, and service-worker traffic are not available.
- **Upload** assigns files in memory to an `<input type=file>` or a dropzone. The OS file picker is
  never opened, so File System Access API pages cannot be used.
- **OAuth popups** break because the shell opens `window.open` as a new tab; prefer password or
  full-page redirect login.
- **One session on screen.** Commands are accepted only while the calling session is mounted; a
  subagent or a background session gets `SESSION_MISMATCH`.
- The DOM contract around the webview is internal to DSH and can change between releases.

## Configuration

| Key | Default | Meaning |
|---|---|---|
| `allowedHosts` | `*` | hostnames the agent may open; `*` (default) allows every host, `*.example.com` matches subdomains. Volatile: an edit applies to the next command without a plugin restart |
| `mode` | `act` | `read` registers only read tools |
| `maxSnapshotChars` | `8000` | snapshot outline cap |
| `maxTabs` | `4` | managed browser tabs per session |
| `commandTimeoutMs` | `30000` | per-command deadline |
| `maxUploadBytes` | `10485760` | one upload, in bytes |
| `uploadRoots` | `[]` | extra allowed directories; the session workspace is always allowed |
| `screenshotDir` | `temp` | `temp` (OS temp directory), `workspace`, or a path; one file per session and tab, also returned as an attachment |
| `screenshotKeepAwake` | `true` | Before capturing, attach a hidden 2×2 guest with `backgroundThrottling=no` so Electron keeps drawing while the window is minimized. Stock DSH refuses unsanctioned `<webview>` guests, so this only helps where the runtime allows one; turning it off costs nothing on stock DSH |

Data leaves your machine: snapshots send page text to the model provider. Never point this plugin
at a page whose content you would not share with the provider.
