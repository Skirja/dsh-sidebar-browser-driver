/** Screenshot path policy shared by the Host tools. Pure; no I/O, no platform guessing. */
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

/** Directory created under the OS temp directory when `screenshotDir` is `temp` (the default). */
export const TEMP_SUBDIR = 'dsh-sidebar-browser'

/** Expand a leading `~` so a POSIX-style path also works on Windows. */
function expandHome(value) {
  if (value === '~') return homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(homedir(), value.slice(2))
  return value
}

/**
 * Resolve the directory screenshots are written to.
 *
 * `screenshotDir` accepts `temp` (default, OS temp directory), `workspace` (the Session
 * workspace had `.dsh/browser-shots`), a relative path resolved against the workspace, or an
 * absolute path. Every branch uses `node:path`, so the same value works on every platform.
 * @param {string | undefined} option - resolved `screenshotDir` config value.
 * @param {string} workspace - Session workspace directory.
 * @returns {string} absolute directory path.
 */
export function screenshotRoot(option, workspace) {
  const value = typeof option === 'string' ? option.trim() : ''
  if (value === '' || value === 'temp') return join(tmpdir(), TEMP_SUBDIR)
  if (value === 'workspace') return join(workspace, '.dsh', 'browser-shots')
  const expanded = expandHome(value)
  return isAbsolute(expanded) ? expanded : resolve(workspace, expanded)
}

/** Keep one filename-safe segment from an arbitrary id. */
function sanitize(value, fallback) {
  const text = String(value ?? '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32)
  return text === '' ? fallback : text
}

/**
 * Build the stable per-Session, per-tab screenshot path.
 *
 * The name is identical on every capture, so a Session that screenshots the same tab a hundred
 * times keeps exactly one file instead of growing the directory.
 * @param {string} root - directory returned by {@link screenshotRoot}.
 * @param {string | undefined} sessionId - calling Session id.
 * @param {string | undefined} tabId - browser tab id.
 * @returns {string} absolute file path.
 */
export function screenshotPath(root, sessionId, tabId) {
  return join(root, `browser-${sanitize(sessionId, 'session')}-${sanitize(tabId, 'tab')}.png`)
}
