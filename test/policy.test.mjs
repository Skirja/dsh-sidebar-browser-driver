/**
 * A failed load must never be reported as a policy violation.
 *
 * Chromium renders `chrome-error://chromewebdata/` for a navigation that never reached the site.
 * Classifying that as POLICY_DENIED sends the caller hunting `allowedHosts` for what is really a
 * DNS, TLS, or offline problem, and the old handler also closed the tab, which turned one failure
 * into a cascade of "no browser tab is active in the sidebar".
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { assertHttpUrl, assertResultUrl, describeLoadFailure, hostAllowed, isBrowserErrorUrl } from '../lib/policy.js'

const HOSTS = ['example.com', '*.allowed.test']

test('Chromium error surfaces are load failures, not policy violations', () => {
  for (const url of ['chrome-error://chromewebdata/', 'about:neterror?e=dnsNotFound', 'chrome://network-error/-105']) {
    assert.equal(isBrowserErrorUrl(url), true, `${url} must be recognised as a browser error surface`)
    assert.throws(
      () => assertResultUrl(url, HOSTS),
      error => error.code === 'NAVIGATION_FAILED',
      `${url} must fail with NAVIGATION_FAILED`,
    )
  }
})

test('a real cross-host navigation is still a policy refusal', () => {
  assert.throws(
    () => assertResultUrl('https://evil.test/steal', HOSTS),
    error => error.code === 'POLICY_DENIED',
  )
})

test('an allowed page and a blank about: URL stay acceptable', () => {
  assert.equal(assertResultUrl('https://example.com/inbox', HOSTS), 'https://example.com/inbox')
  assert.equal(assertResultUrl('about:blank', HOSTS), undefined)
  assert.equal(assertResultUrl('', HOSTS), undefined)
  assert.equal(assertResultUrl(undefined, HOSTS), undefined)
})

test('load failure text names the code and a useful hint', () => {
  const text = describeLoadFailure({ errorCode: -105, errorDescription: 'ERR_NAME_NOT_RESOLVED', url: 'https://nope.test/' })
  assert.match(text, /https:\/\/nope\.test\//)
  assert.match(text, /ERR_NAME_NOT_RESOLVED/)
  assert.match(text, /did not resolve in DNS/)
})

test('a URL outside the allowlist is still refused before navigation', () => {
  assert.throws(() => assertHttpUrl('https://nope.test/', HOSTS), error => error.code === 'POLICY_DENIED')
  assert.equal(assertHttpUrl('https://example.com/a', HOSTS), 'https://example.com/a')
  assert.equal(hostAllowed('docs.allowed.test', HOSTS), true)
})

test('the wildcard entry admits every host, which is the shipped default', () => {
  assert.equal(hostAllowed('anything.test', ['*']), true)
  assert.equal(hostAllowed('deep.sub.internal', ['*']), true)
  assert.equal(assertHttpUrl('https://anything.test/a', ['*']), 'https://anything.test/a')
  assert.equal(assertResultUrl('https://anything.test/a', ['*']), 'https://anything.test/a')
  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  assert.match(patch, /allowedHosts:\s*\n\s+- "\*"/, 'the shipped patch must allow every host by default')
  const index = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  assert.match(index, /allowedHosts: z\.array\(String\)\.default\(\['\*'\]\)/, 'the schema default must be the wildcard')
})

test('the tool layer no longer closes a tab after a refusal', () => {
  const tools = readFileSync(new URL('../lib/tools.js', import.meta.url), 'utf8')
  assert.doesNotMatch(tools, /closeBestEffort/, 'a refusal must leave the tab open')
  assert.match(tools, /function guardUrl\(config, value\)/, 'guardUrl is a pure re-check now')
})

test('the client reports a failed navigation instead of a policy refusal', () => {
  const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const start = client.indexOf('function assertGuestPolicy')
  const end = client.indexOf('async function waitForReady', start)
  const body = client.slice(start, end)
  assert.match(body, /isBrowserErrorUrl\s*\(/, 'assertGuestPolicy must recognise Chromium error pages')
  assert.match(body, /NAVIGATION_FAILED/, 'a browser error page is a load failure')
  const failAt = body.indexOf("fail('POLICY_DENIED'")
  const browserAt = body.indexOf('isBrowserErrorUrl(current)')
  assert.ok(browserAt !== -1 && (failAt === -1 || browserAt < failAt), 'the load check must run before the policy check')
})

test('the client records main-frame load failures', () => {
  const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.match(client, /addEventListener\('did-fail-load'/, 'watchGuest must record did-fail-load')
  assert.match(client, /state\.failures\.set\(/, 'the failure must be stored per tab')
  assert.match(client, /did-start-navigation[\s\S]{0,200}state\.failures\.delete/, 'a new navigation must clear the failure')
})

test('the screenshot path probes painting and bounds capturePage', () => {
  const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.match(client, /async function guestPainting\(/, 'a paint probe must exist')
  const start = client.indexOf('async function screenshotCommand')
  const end = client.indexOf('async function consoleCommand', start)
  const body = client.slice(start, end)
  assert.doesNotMatch(body, /8_000|12_000/, 'the old 8 s / 12 s waits must be gone')
  assert.match(body, /guestPainting\s*\(el\)/, 'screenshotCommand must ask whether the page is painting')
  assert.match(body, /budgetMs/, 'the capture deadline must be derived from the probe')
  assert.match(body, /browser_snapshot/, 'the failure must point at the text-only fallback')
})

test('the screenshot path raises a keep-awake guest that is not a browser tab', () => {
  const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const start = client.indexOf('function ensureKeepAwake')
  const end = client.indexOf('async function screenshotCommand', start)
  const body = client.slice(start, end)
  assert.match(body, /webpreferences[^\n]*backgroundThrottling=no/, 'the guest must disable background throttling')
  assert.doesNotMatch(body, /data-sidebar-browser-frame/, 'the keep-awake guest must never look like a browser tab')
  const shotStart = client.indexOf('async function screenshotCommand')
  const shot = client.slice(shotStart, client.indexOf('async function consoleCommand', shotStart))
  assert.match(shot, /ensureKeepAwake\(\)/, 'screenshotCommand must raise the keep-awake guest')
})

test('diagnostics answer without a session on screen', () => {
  const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const start = client.indexOf('async function dispatch')
  const end = client.indexOf('async function handle', start)
  const body = client.slice(start, end)
  assert.match(body, /command\.tool !== 'diagnostics'/, 'the session gate must skip diagnostics')
  assert.match(body, /case 'diagnostics'/, 'dispatch must route diagnostics')
})

test('a command waits briefly for its session to come back', () => {
  const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.match(client, /const SESSION_WAIT_MS = 12_000/, 'the wait must be a fixed, bounded budget')
  const start = client.indexOf('async function dispatch')
  const end = client.indexOf('async function handle', start)
  const body = client.slice(start, end)
  assert.match(body, /SESSION_WAIT_MS/, 'dispatch must wait for the session instead of failing at once')
  assert.match(body, /await sleep\(250\)/, 'the wait must be cooperative, not a busy loop')
  assert.match(body, /after waiting/, 'the refusal must admit that it waited')
  const waitAt = body.indexOf('SESSION_WAIT_MS')
  const throwAt = body.indexOf("fail('SESSION_MISMATCH'")
  assert.ok(throwAt !== -1 && waitAt < throwAt, 'the wait must happen before the refusal')
})
