/**
 * Guard rails for the renderer half.
 *
 * The client runs in the DSH page (`dsh-app://app`) with `sandbox: true` and
 * `contextIsolation: true`, so it has no Node.js globals. Electron's
 * `NativeImage.toPNG()`/`toBitmap()` allocate a Node binary object and throw
 * "Buffer is not available for the current Context" there; the screenshot path
 * must therefore encode through `toDataURL()` (a plain string).
 *
 * Chromium also returns transparent pixels instead of the page canvas when the
 * frame was not painted, so the capture is flattened over white before it is
 * returned; otherwise every dark glyph is invisible in the PNG.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

/** Slice one `function`/`async function` body out of the source by its name and the next marker. */
function body(startMarker, endMarker) {
  const start = source.indexOf(startMarker)
  assert.notEqual(start, -1, `missing: ${startMarker}`)
  const end = source.indexOf(endMarker, start + startMarker.length)
  return source.slice(start, end === -1 ? undefined : end)
}

test('client.js never references Node-only globals', () => {
  assert.doesNotMatch(source, /\bBuffer\b/, 'client.js must not use Buffer; the renderer has no Node globals')
  assert.doesNotMatch(source, /\brequire\s*\(/, 'client.js must not require modules')
  assert.doesNotMatch(source, /\bprocess\s*\./, 'client.js must not read process')
  assert.doesNotMatch(source, /\b__dirname\b/, 'client.js must not use __dirname')
})

test('capture encoding prefers the string route over the byte route', () => {
  const encode = body('function encodeCapture', 'function decodeCapture')
  const dataUrlAt = encode.indexOf('toDataURL')
  const pngAt = encode.indexOf('toPNG')
  assert.notEqual(dataUrlAt, -1, 'encodeCapture must try toDataURL')
  assert.ok(pngAt === -1 || dataUrlAt < pngAt, 'toDataURL must be attempted before toPNG')
})

test('captures are flattened over white so dark text stays readable', () => {
  const flatten = body('async function flattenCapture', 'async function reloadAndWait')
  assert.match(flatten, /fillStyle\s*=\s*'#ffffff'/, 'flattenCapture must fill the canvas white first')
  assert.match(flatten, /drawImage\s*\(/, 'flattenCapture must draw the capture onto the canvas')
  assert.match(flatten, /toDataURL\s*\(\s*'image\/png'\s*\)/, 'flattenCapture must re-encode the canvas')
  assert.match(flatten, /getImageData/, 'flattenCapture must sample pixels for the blank ratio')
})

test('the screenshot handler no longer calls the byte-returning API first', () => {
  const screenshot = body('async function screenshotCommand', 'async function consoleCommand')
  assert.doesNotMatch(screenshot, /image\.toPNG\s*\(/, 'screenshotCommand must delegate encoding to encodeCapture')
  assert.match(screenshot, /encodeCapture\s*\(image\)/, 'screenshotCommand must use encodeCapture')
  assert.match(screenshot, /flattenCapture\s*\(/, 'screenshotCommand must flatten the capture')
})

test('screenshot tries the capture even while the window reports hidden', () => {
  const screenshot = body('async function screenshotCommand', 'async function consoleCommand')
  assert.doesNotMatch(
    screenshot,
    /visibilityState\s*!==\s*'visible'[\s\S]{0,120}throw/,
    'screenshotCommand must not refuse before capturePage when the window is hidden',
  )
  assert.match(screenshot, /capturePage\s*\(/, 'screenshotCommand must still call capturePage')
})

test('click and press refuse a tab that is not painted instead of silently doing nothing', () => {
  for (const [start, end] of [['async function clickCommand', 'async function typeCommand'], ['async function pressCommand', 'async function scrollCommand']]) {
    const command = body(start, end)
    assert.match(command, /if \(!isVisible\(el\)\) \{\s*throw fail\('NOT_VISIBLE'/, `${start} must fail NOT_VISIBLE when the frame is not painted`)
  }
})
