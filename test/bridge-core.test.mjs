import test from 'node:test'
import assert from 'node:assert/strict'
import { BridgeCore } from '../lib/bridge-core.js'
import { hostAllowed, insideRoots, isSensitivePath } from '../lib/policy.js'

function makeCore(overrides = {}) {
  return new BridgeCore({ pollWaitMs: 200, commandTimeoutMs: 200, commandsPerTurn: 100, allowedHosts: [], ...overrides })
}

test('hello, enqueue, poll, and result complete one command', async () => {
  const core = makeCore()
  core.hello({ clientId: 'w1', epoch: 1, sessionId: 's1' })
  const pending = core.poll({ clientId: 'w1', epoch: 1, sessionId: 's1', waitMs: 200 })
  const command = core.enqueue({ tool: 'open', args: { url: 'https://example.com' }, sessionId: 's1' })
  const message = await pending
  assert.equal(message.kind, 'command')
  assert.equal(message.command.tool, 'open')
  assert.equal(message.command.sessionId, 's1')
  assert.equal(message.command.args.url, 'https://example.com')
  const accepted = core.result({ clientId: 'w1', epoch: 1, commandId: message.command.commandId, ok: true, value: { tabId: 'tab1' } })
  assert.deepEqual(accepted, { accepted: true })
  assert.deepEqual(await command, { tabId: 'tab1' })
})

test('a duplicate result is accepted:false and does not resolve twice', async () => {
  const core = makeCore()
  core.hello({ clientId: 'w1', epoch: 1, sessionId: 's1' })
  const pending = core.poll({ clientId: 'w1', epoch: 1, sessionId: 's1' })
  const command = core.enqueue({ tool: 'click', args: {}, sessionId: 's1' })
  const message = await pending
  const id = message.command.commandId
  assert.deepEqual(core.result({ clientId: 'w1', epoch: 1, commandId: id, ok: true, value: { clicked: true } }), { accepted: true })
  assert.deepEqual(core.result({ clientId: 'w1', epoch: 1, commandId: id, ok: true, value: { clicked: true } }), { accepted: false, reason: 'unknown-or-duplicate' })
  assert.deepEqual(await command, { clicked: true })
})

test('enqueue without a client fails immediately with NO_CLIENT', () => {
  const core = makeCore()
  assert.throws(
    () => core.enqueue({ tool: 'open', args: {}, sessionId: 's1' }),
    error => error.code === 'NO_CLIENT',
  )
})

test('an unanswered command times out with TIMEOUT', async () => {
  const core = makeCore({ commandTimeoutMs: 80 })
  core.hello({ clientId: 'w1', epoch: 1, sessionId: 's1' })
  const command = core.enqueue({ tool: 'open', args: {}, sessionId: 's1' })
  await assert.rejects(command, error => error.code === 'TIMEOUT')
})

test('a result from an old epoch is refused', async () => {
  const core = makeCore()
  core.hello({ clientId: 'w1', epoch: 1, sessionId: 's1' })
  const pending = core.poll({ clientId: 'w1', epoch: 1, sessionId: 's1' })
  const command = core.enqueue({ tool: 'open', args: {}, sessionId: 's1' })
  command.catch(() => {})
  const message = await pending
  core.hello({ clientId: 'w1', epoch: 2, sessionId: 's1' })
  const accepted = core.result({ clientId: 'w1', epoch: 1, commandId: message.command.commandId, ok: true, value: {} })
  assert.equal(accepted.accepted, false)
  assert.equal(accepted.reason, 'stale')
  await assert.rejects(command, error => error.code === 'STALE_CLIENT')
})

test('an older hello does not supersede a newer epoch', () => {
  const core = makeCore()
  core.hello({ clientId: 'w1', epoch: 2, sessionId: 's1' })
  assert.deepEqual(core.hello({ clientId: 'w1', epoch: 1, sessionId: 's1' }), { accepted: false, currentEpoch: 2 })
})

test('an upload token is single use', () => {
  const core = makeCore()
  const token = core.putBlob({ name: 'a.txt', mime: 'text/plain', bytes: new Uint8Array([1, 2, 3]) })
  assert.equal(core.takeBlob(token)?.name, 'a.txt')
  assert.equal(core.takeBlob(token), undefined)
})

test('the per-session budget refuses a burst', () => {
  const core = makeCore({ commandsPerTurn: 1 })
  core.hello({ clientId: 'w1', epoch: 1, sessionId: 's1' })
  core.enqueue({ tool: 'open', args: {}, sessionId: 's1' }).catch(() => {})
  assert.throws(
    () => core.enqueue({ tool: 'open', args: {}, sessionId: 's1' }),
    error => error.code === 'RATE_LIMITED',
  )
})

test('host allowlist matches exact hosts and subdomain patterns', () => {
  assert.equal(hostAllowed('example.com', ['example.com']), true)
  assert.equal(hostAllowed('docs.google.com', ['*.google.com']), true)
  assert.equal(hostAllowed('google.com', ['*.google.com']), true)
  assert.equal(hostAllowed('evilgoogle.com', ['*.google.com']), false)
  assert.equal(hostAllowed('example.com', []), false)
  assert.equal(hostAllowed('anything.test', ['*']), true)
})

test('credential-like upload paths are refused', () => {
  assert.equal(isSensitivePath('C:/Users/me/.ssh/id_rsa'), true)
  assert.equal(isSensitivePath('C:/work/.env.local'), true)
  assert.equal(isSensitivePath('C:/work/report.pdf'), false)
})

test('each command carries the allowlist policy', async () => {
  const core = makeCore({ allowedHosts: ['example.com'] })
  core.hello({ clientId: 'w1', epoch: 1, sessionId: 's1' })
  const pending = core.poll({ clientId: 'w1', epoch: 1, sessionId: 's1' })
  const command = core.enqueue({ tool: 'snapshot', args: {}, sessionId: 's1' })
  command.catch(() => {})
  const message = await pending
  assert.deepEqual(message.command.policy, { allowedHosts: ['example.com'], screenshotKeepAwake: true })
  core.result({ clientId: 'w1', epoch: 1, commandId: message.command.commandId, ok: true, value: {} })
  assert.deepEqual(await command, {})
})

test('an already-aborted signal rejects and leaves no queued command', async () => {
  const core = makeCore()
  core.hello({ clientId: 'w1', epoch: 1, sessionId: 's1' })
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    core.enqueue({ tool: 'click', args: {}, sessionId: 's1' }, controller.signal),
    error => error.code === 'ABORTED',
  )
  assert.equal(core.stats().clients.length, 1)
  assert.equal(core.stats().clients[0].queue, 0)
})

test('upload roots are case-sensitive outside Windows', () => {
  assert.equal(insideRoots('/home/me/work/a.txt', ['/home/me/work'], false), true)
  assert.equal(insideRoots('/home/me/WORK/a.txt', ['/home/me/work'], false), false)
  assert.equal(insideRoots('C:/Users/Me/Work/a.txt', ['C:/Users/me/work'], true), true)
})

test('a live allowlist reader applies an edit to the next command', async () => {
  let hosts = ['example.com']
  const core = makeCore({ allowedHosts: () => hosts })
  core.hello({ clientId: 'w1', epoch: 1, sessionId: 's1' })

  const firstPoll = core.poll({ clientId: 'w1', epoch: 1, sessionId: 's1' })
  const firstCommand = core.enqueue({ tool: 'snapshot', args: {}, sessionId: 's1' })
  firstCommand.catch(() => {})
  const first = await firstPoll
  assert.deepEqual(first.command.policy, { allowedHosts: ['example.com'], screenshotKeepAwake: true })
  core.result({ clientId: 'w1', epoch: 1, commandId: first.command.commandId, ok: true, value: {} })
  await firstCommand

  hosts = ['example.com', 'added.test']
  const secondPoll = core.poll({ clientId: 'w1', epoch: 1, sessionId: 's1' })
  const secondCommand = core.enqueue({ tool: 'snapshot', args: {}, sessionId: 's1' })
  secondCommand.catch(() => {})
  const second = await secondPoll
  assert.deepEqual(second.command.policy, { allowedHosts: ['example.com', 'added.test'], screenshotKeepAwake: true })
  core.result({ clientId: 'w1', epoch: 1, commandId: second.command.commandId, ok: true, value: {} })
  await secondCommand
})
