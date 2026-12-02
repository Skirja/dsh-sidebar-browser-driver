/** URL, host, and path policy shared by the tools. Pure; no I/O. */

/** Stable failure shape understood by the tool boundary in `tools.js`. */
export class BrowserFailure extends Error {
  /**
   * @param {string} message - user-facing explanation.
   * @param {string} code - stable failure code.
   */
  constructor(message, code) {
    super(message)
    this.name = 'BrowserFailure'
    this.code = code
  }
}

/**
 * Build one coded browser failure.
 * @param {string} code - stable code the model sees in the result.
 * @param {string} message - user-facing explanation.
 * @returns {BrowserFailure}
 */
export function fail(code, message) {
  return new BrowserFailure(message, code)
}

/** Longest URL the driver accepts, matching the panel's own address limit. */
export const MAX_URL_LENGTH = 16384

/**
 * Whether one hostname is covered by the allowlist.
 * An entry may be an exact host, a `*.` subdomain pattern (which also matches the apex),
 * or `*` for every host. Matching is case-insensitive and ignores ports.
 * The plugin ships `*` as the default, so an untouched install admits every host.
 * @param {string} hostname - target hostname.
 * @param {readonly string[]} allowedHosts - configured entries.
 * @returns {boolean}
 */
export function hostAllowed(hostname, allowedHosts) {
  const host = String(hostname).toLowerCase()
  for (const raw of allowedHosts ?? []) {
    const entry = String(raw).trim().toLowerCase()
    if (entry === '') continue
    if (entry === '*') return true
    if (entry.startsWith('*.')) {
      const base = entry.slice(2)
      if (host === base || host.endsWith(`.${base}`)) return true
      continue
    }
    if (host === entry) return true
  }
  return false
}

/**
 * Validate a model-supplied URL and return its canonical href.
 * @param {string} raw - URL argument.
 * @param {readonly string[]} allowedHosts - configured allowlist.
 * @returns {string}
 */
export function assertHttpUrl(raw, allowedHosts) {
  if (typeof raw !== 'string' || raw.trim() === '') throw fail('INVALID_ARGS', 'url must be a non-empty string')
  let parsed
  try {
    parsed = new URL(raw.trim())
  } catch {
    throw fail('POLICY_DENIED', `"${raw}" is not a valid absolute URL`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw fail('POLICY_DENIED', `only http and https URLs are allowed, got "${parsed.protocol}"`)
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw fail('POLICY_DENIED', 'URLs with embedded credentials are refused')
  }
  if (parsed.href.length > MAX_URL_LENGTH) {
    throw fail('POLICY_DENIED', `URL is longer than ${MAX_URL_LENGTH} characters`)
  }
  if (!hostAllowed(parsed.hostname, allowedHosts)) {
    throw fail('POLICY_DENIED', `host "${parsed.hostname}" is not in allowedHosts; add it to the plugin config to continue`)
  }
  return parsed.href
}

/**
 * Whether a URL is one of Chromium's own error surfaces rather than a page.
 * A failed navigation renders `chrome-error://chromewebdata/`; the guest also reports
 * `about:neterror` for some failure classes. This is a load failure, never a policy matter.
 * @param {unknown} url - reported URL.
 * @returns {boolean}
 */
export function isBrowserErrorUrl(url) {
  if (typeof url !== 'string') return false
  return url.startsWith('chrome-error:')
    || url.startsWith('about:neterror')
    || url.startsWith('chrome://network-error')
}

/** Human hint for one Chromium net error code; empty when the code is unfamiliar. */
const LOAD_FAILURE_HINTS = new Map([
  [-105, 'the host name did not resolve in DNS'],
  [-137, 'the host name did not resolve in DNS'],
  [-106, 'the machine is offline'],
  [-102, 'the connection was refused'],
  [-109, 'the address is unreachable'],
  [-7, 'the request timed out'],
  [-118, 'the connection timed out'],
  [-21, 'the network connection changed'],
  [-107, 'the TLS handshake failed'],
  [-202, 'the certificate is not trusted'],
  [-200, 'the certificate is invalid'],
  [-501, 'the certificate authority is not trusted'],
  [-20, 'the request was blocked'],
])

/**
 * Explain one failed main-frame navigation without blaming the allowlist.
 * @param {{errorCode?: number, errorDescription?: string, url?: string} | undefined} failure
 * @returns {string}
 */
export function describeLoadFailure(failure) {
  const target = typeof failure?.url === 'string' && failure.url !== '' ? failure.url : 'the address'
  const description = typeof failure?.errorDescription === 'string' && failure.errorDescription !== ''
    ? ` (${failure.errorDescription})`
    : ''
  const hint = LOAD_FAILURE_HINTS.get(Number(failure?.errorCode))
  return `the page did not load: ${target}${description}${hint === undefined ? '' : ` — ${hint}`}`
}

/**
 * Re-check a URL reported after navigation or an action.
 * A Chromium error surface means the load failed, not that the page left policy: reporting it as
 * `POLICY_DENIED` sends the caller hunting `allowedHosts` for a DNS or TLS problem.
 * @param {unknown} url - reported URL.
 * @param {readonly string[]} allowedHosts - configured allowlist.
 * @returns {string | undefined} the URL when acceptable.
 */
export function assertResultUrl(url, allowedHosts) {
  if (typeof url !== 'string' || url === '') return undefined
  if (isBrowserErrorUrl(url)) {
    throw fail('NAVIGATION_FAILED', `${describeLoadFailure({ url })}; the tab was left open — fix the address or the connection and retry`)
  }
  if (url.startsWith('about:')) return undefined
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    throw fail('NAVIGATION_FAILED', `the page reported an unparsable URL: ${url}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw fail('POLICY_DENIED', `the page moved to a non-web URL (${parsed.protocol}); the tab was left alone`)
  }
  if (!hostAllowed(parsed.hostname, allowedHosts)) {
    throw fail('POLICY_DENIED', `the page moved to "${parsed.hostname}", outside allowedHosts`)
  }
  return parsed.href
}

/** File-name and path fragments that must never be uploaded by the agent. */
const SENSITIVE_PATTERNS = [
  /(^|[\\/])\.ssh([\\/]|$)/i,
  /(^|[\\/])\.aws([\\/]|$)/i,
  /(^|[\\/])\.azure([\\/]|$)/i,
  /(^|[\\/])\.gnupg([\\/]|$)/i,
  /(^|[\\/])\.git-credentials$/i,
  /(^|[\\/])\.npmrc$/i,
  /(^|[\\/])\.env(\..*)?$/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /\.kdbx$/i,
  /^id_rsa/i,
  /^id_ed25519/i,
  /(^|[\\/])Cookies$/i,
  /(^|[\\/])Login Data$/i,
]

/**
 * Refuse a file that looks like a credential store.
 * @param {string} filePath - absolute path.
 * @returns {boolean}
 */
export function isSensitivePath(filePath) {
  return SENSITIVE_PATTERNS.some(pattern => pattern.test(filePath))
}

/**
 * Whether a resolved path stays inside one of the allowed roots.
 * Windows paths are case-insensitive and may use either separator; POSIX paths are
 * case-sensitive and treat a backslash as a literal filename character, so translating it
 * there would let a sibling file such as `/data/root\..` pass as if it were `/data/root/..`.
 * @param {string} resolved - real path of the candidate file.
 * @param {readonly string[]} roots - real paths of allowed roots.
 * @param {boolean} [caseInsensitive] - override the platform default; tests pass false.
 * @returns {boolean}
 */
export function insideRoots(resolved, roots, caseInsensitive = process.platform === 'win32') {
  const normalize = (value) => {
    let text = String(value)
    if (caseInsensitive) text = text.replaceAll('\\', '/')
    text = text.replace(/\/+$/, '')
    return caseInsensitive ? text.toLowerCase() : text
  }
  const target = normalize(resolved)
  for (const root of roots) {
    const base = normalize(root)
    if (target === base || target.startsWith(`${base}/`)) return true
  }
  return false
}
