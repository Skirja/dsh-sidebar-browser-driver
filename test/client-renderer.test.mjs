/**
 * Guard rails for the renderer half.
 *
 * The client runs in the DSH page (`dsh-app://app`) with `sandbox: true` and
 * `contextIsolation: true`, so it has no Node.js globals. Electron's
 * `NativeImage.toPNG()`/`toBitmap()` allocate a Node binary object and throw
 * "Buffer is not available for the current Context" there; the screenshot path
 * must therefore encode through `toDataURL()` (a plain string) first.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

test('client.js never references Node-only globals', () => {
  assert.doesNotMatch(source, /\bBuffer\b/, 'client.js must not use Buffer; the renderer has no Node globals')
  assert.doesNotMatch(source, /\brequire\s*\(/, 'client.js must not require modules')
  assert.doesNotMatch(source, /\bprocess\s*\./, 'client.js must not read process')
  assert.doesNotMatch(source, /\b__dirname\b/, 'client.js must not use __dirname')
})

test('capture encoding prefers the string route over the byte route', () => {
  const start = source.indexOf('function encodeCapture')
  const end = source.indexOf('async function reloadAndWait')
  assert.notEqual(start, -1, 'encodeCapture must exist')
  assert.notEqual(end, -1, 'reloadAndWait must follow encodeCapture')
  const body = source.slice(start, end === -1 ? undefined : end)
  const dataUrlAt = body.indexOf('toDataURL')
  const pngAt = body.indexOf('toPNG')
  assert.notEqual(dataUrlAt, -1, 'encodeCapture must try toDataURL')
  assert.ok(pngAt === -1 || dataUrlAt < pngAt, 'toDataURL must be attempted before toPNG')
})

test('the screenshot handler no longer calls the byte-returning API first', () => {
  const start = source.indexOf('async function screenshotCommand')
  const end = source.indexOf('async function consoleCommand')
  assert.notEqual(start, -1, 'screenshotCommand must exist')
  const body = source.slice(start, end === -1 ? undefined : end)
  assert.doesNotMatch(body, /image\.toPNG\s*\(/, 'screenshotCommand must delegate encoding to encodeCapture')
  assert.match(body, /encodeCapture\s*\(image\)/, 'screenshotCommand must use encodeCapture')
})
