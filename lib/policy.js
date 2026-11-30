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
 * Re-check a URL reported after navigation or an action.
 * @param {unknown} url - reported URL.
 * @param {readonly string[]} allowedHosts - configured allowlist.
 * @returns {string | undefined} the URL when acceptable.
 */
export function assertResultUrl(url, allowedHosts) {
  if (typeof url !== 'string' || url === '' || url.startsWith('about:')) return undefined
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
