/**
 * Platform-neutral screenshot paths and the POSIX/Windows path comparison.
 * These run on any OS: no branch may assume the reviewer's platform.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { basename, dirname, join, resolve } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { TEMP_SUBDIR, screenshotPath, screenshotRoot } from '../lib/paths.js'
import { insideRoots } from '../lib/policy.js'

test('screenshotDir defaults to the OS temp directory', () => {
  assert.equal(screenshotRoot('temp', '/work'), join(tmpdir(), TEMP_SUBDIR))
  assert.equal(screenshotRoot('', '/work'), join(tmpdir(), TEMP_SUBDIR))
  assert.equal(screenshotRoot(undefined, '/work'), join(tmpdir(), TEMP_SUBDIR))
})

test('screenshotDir "workspace" stays inside the Session workspace', () => {
  assert.equal(screenshotRoot('workspace', join('/work')), join('/work', '.dsh', 'browser-shots'))
})

test('absolute and relative screenshotDir values resolve predictably', () => {
  const absolute = join(tmpdir(), 'shots')
  assert.equal(screenshotRoot(absolute, '/work'), absolute)
  assert.equal(screenshotRoot('shots', '/work'), resolve('/work', 'shots'))
})

test('a leading ~ expands to the home directory on every platform', () => {
  assert.equal(screenshotRoot('~/shots', '/work'), join(homedir(), 'shots'))
  assert.equal(screenshotRoot('~', '/work'), homedir())
})

test('screenshot file names are stable, bounded, and never escape the root', () => {
  const root = join(tmpdir(), 'shots')
  assert.equal(screenshotPath(root, 'session-abc', 'tab4'), screenshotPath(root, 'session-abc', 'tab4'))
  const hostile = screenshotPath(root, '../../etc', '../../../tab')
  assert.equal(dirname(hostile), root)
  assert.doesNotMatch(basename(hostile), /[\\/]/)
  assert.ok(basename(hostile).length <= 'browser--.png'.length + 32 + 32)
})

test('POSIX: a backslash is a filename character, not a separator', () => {
  assert.equal(insideRoots('/data/root\\..', ['/data/root'], false), false)
  assert.equal(insideRoots('/data/root/file.txt', ['/data/root'], false), true)
  assert.equal(insideRoots('/data/rooted/file.txt', ['/data/root'], false), false)
})

test('POSIX comparisons stay case-sensitive', () => {
  assert.equal(insideRoots('/data/root/x', ['/data/ROOT'], false), false)
})

test('Windows comparisons normalise separators and case', () => {
  assert.equal(insideRoots('C:\\Data\\Root\\file.txt', ['c:/data/root'], true), true)
  assert.equal(insideRoots('C:\\Data\\Rooty\\file.txt', ['c:/data/root'], true), false)
})
