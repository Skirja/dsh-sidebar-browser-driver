/** Host-side command queue, waiter map, blob store, and rate budget. Pure enough to unit-test. */
import { randomUUID } from 'node:crypto'
import { fail } from './policy.js'

/** Maximum commands queued for one browser client. */
const MAX_QUEUE = 32
/** How long an idle client is kept before it is swept. */
const CLIENT_IDLE_MS = 120_000

/**
 * One connected browser window. A page reload produces a new epoch (and usually a new client id).
 * @typedef {object} Client
 * @property {string} clientId
 * @property {number} epoch
 * @property {string | undefined} sessionId
 * @property {object | undefined} capabilities
 * @property {number} lastSeen
 * @property {object[]} queue
 * @property {Set<() => void>} waiters
 */

export class BridgeCore {
  /**
   * @param {object} options - resolved plugin config.
   * @param {number} options.pollWaitMs
   * @param {number} options.commandTimeoutMs
   * @param {number} options.commandsPerTurn
   * @param {readonly string[] | (() => readonly string[])} [options.allowedHosts] - a live reader when
   *   the config field is volatile, so an edited allowlist reaches the next command.
   */
  constructor(options) {
    this.options = options
    this.allowedHosts = typeof options.allowedHosts === 'function'
      ? options.allowedHosts
      : () => options.allowedHosts ?? []
    /** @type {Map<string, Client>} */
    this.clients = new Map()
    /** @type {Map<string, object>} */
    this.waiters = new Map()
    /** @type {Map<string, object>} */
    this.blobs = new Map()
    /** @type {Map<string, {tokens: number, at: number}>} */
    this.budgets = new Map()
    this.seq = 0
  }

  /**
   * Register or refresh one browser client.
   * @param {object} payload - `{clientId, epoch, sessionId, capabilities}`.
   * @returns {{accepted: true, epoch: number, pollWaitMs: number} | {accepted: false, currentEpoch: number}}
   */
  hello(payload = {}) {
    const clientId = typeof payload.clientId === 'string' ? payload.clientId : ''
    if (clientId === '') throw fail('NO_CLIENT', 'a browser client must send clientId')
    const epoch = Number.isFinite(Number(payload.epoch)) ? Number(payload.epoch) : 0
    const existing = this.clients.get(clientId)
    if (existing !== undefined && existing.epoch > epoch) {
      return { accepted: false, currentEpoch: existing.epoch }
    }
    const client = existing ?? {
      clientId,
      epoch,
      sessionId: undefined,
      capabilities: undefined,
      lastSeen: 0,
      queue: [],
      waiters: new Set(),
    }
    client.epoch = epoch
    if (typeof payload.sessionId === 'string' && payload.sessionId !== '') client.sessionId = payload.sessionId
    if (payload.capabilities !== null && typeof payload.capabilities === 'object') client.capabilities = payload.capabilities
    client.lastSeen = Date.now()
    this.clients.set(clientId, client)
    this.sweep()
    return { accepted: true, epoch: client.epoch, pollWaitMs: this.options.pollWaitMs }
  }

  /**
   * Pick the client for a command: the freshest one showing the calling session, else the
   * freshest client overall (which answers SESSION_MISMATCH itself). Dead page generations
   * are skipped by the freshness bound instead of swallowing a command.
   * @param {string | undefined} sessionId
   * @returns {Client | undefined}
   */
  pick(sessionId) {
    const now = Date.now()
    let newestMatch
    let newest
    for (const client of this.clients.values()) {
      if (now - client.lastSeen > 45_000) continue
      if (newest === undefined || client.lastSeen > newest.lastSeen) newest = client
      if (sessionId !== undefined && client.sessionId === sessionId && (newestMatch === undefined || client.lastSeen > newestMatch.lastSeen)) {
        newestMatch = client
      }
    }
    return newestMatch ?? newest
  }

  /**
   * Long-poll for one command.
   * @param {object} payload - client hello fields plus `waitMs`.
   * @param {AbortSignal | undefined} signal
   * @returns {Promise<object>}
   */
  async poll(payload = {}, signal) {
    const hello = this.hello(payload)
    if (!hello.accepted) return { kind: 'stale', currentEpoch: hello.currentEpoch }
    const client = this.clients.get(payload.clientId)
    if (client === undefined) return { kind: 'idle' }
    const requested = Number(payload.waitMs)
    const waitMs = Number.isFinite(requested) && requested > 0
      ? Math.min(requested, this.options.pollWaitMs)
      : this.options.pollWaitMs
    const deliver = () => {
      const command = client.queue[0]
      if (command === undefined) return undefined
      client.lastSeen = Date.now()
      return { kind: 'command', command }
    }
    const immediate = deliver()
    if (immediate !== undefined) return immediate
    return await new Promise((resolve) => {
      let settled = false
      const finish = (message) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        client.waiters.delete(wake)
        if (signal !== undefined) signal.removeEventListener('abort', onAbort)
        resolve(message)
      }
      const wake = () => {
        const message = deliver()
        if (message !== undefined) finish(message)
      }
      const onAbort = () => finish({ kind: 'idle', aborted: true })
      const timer = setTimeout(() => finish({ kind: 'idle' }), waitMs)
      client.waiters.add(wake)
      if (signal !== undefined) {
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
      }
    })
  }

  /**
   * Enqueue one command and wait for its result.
   * @param {{tool: string, args: object, sessionId?: string}} request
   * @param {AbortSignal | undefined} signal
   * @returns {Promise<*>}
   */
  enqueue(request, signal) {
    const client = this.pick(request.sessionId)
    if (client === undefined) {
      throw fail('NO_CLIENT', 'no sidebar browser client is connected; open DSH Desktop with a sidebar browser tab')
    }
    this.charge(request.sessionId)
    if (client.queue.length >= MAX_QUEUE) throw fail('BUSY', 'the browser command queue is full; wait for the current action to finish')
    const commandId = `c${++this.seq}-${Date.now().toString(36)}`
    const command = {
      commandId,
      tool: request.tool,
      args: request.args,
      sessionId: request.sessionId ?? client.sessionId,
      deadlineMs: this.options.commandTimeoutMs,
      // The client re-checks the current host before every read or mutation. Reading the list per
      // command is what makes a volatile allowlist edit visible to an already running plugin.
      policy: {
        allowedHosts: this.allowedHosts(),
        screenshotKeepAwake: this.options.screenshotKeepAwake !== false,
      },
    }
    client.queue.push(command)
    client.lastSeen = Date.now()
    const promise = new Promise((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        clientId: client.clientId,
        epoch: client.epoch,
        commandId,
        timer: undefined,
        signal: undefined,
        onAbort: undefined,
      }
      // The waiter must exist before an already-aborted signal is handled: onAbort
      // deletes by commandId, and without the entry it would return early, leaving
      // the command queued and the caller waiting for the timeout.
      this.waiters.set(commandId, waiter)
      waiter.timer = setTimeout(() => {
        this.waiters.delete(commandId)
        this.settle(waiter)
        this.removeQueued(client, commandId)
        reject(fail('TIMEOUT', `${request.tool} timed out after ${this.options.commandTimeoutMs} ms`))
      }, this.options.commandTimeoutMs)
      if (signal !== undefined) {
        waiter.signal = signal
        waiter.onAbort = () => {
          if (!this.waiters.has(commandId)) return
          this.waiters.delete(commandId)
          this.settle(waiter)
          this.removeQueued(client, commandId)
          reject(fail('ABORTED', `${request.tool} was cancelled`))
        }
        if (signal.aborted) {
          waiter.onAbort()
        } else {
          signal.addEventListener('abort', waiter.onAbort, { once: true })
        }
      }
    })
    this.wake(client)
    return promise
  }

  /**
   * Accept one result. Delete the waiter before resolving so a duplicate POST is a no-op.
   * @param {object} payload - `{clientId, epoch, commandId, ok, value?, error?}`.
   * @returns {{accepted: boolean, reason?: string}}
   */
  result(payload = {}) {
    const commandId = typeof payload.commandId === 'string' ? payload.commandId : ''
    const waiter = this.waiters.get(commandId)
    if (waiter === undefined) return { accepted: false, reason: 'unknown-or-duplicate' }
    const client = this.clients.get(waiter.clientId)
    const epoch = Number(payload.epoch)
    if (client !== undefined && Number.isFinite(epoch) && epoch !== client.epoch) {
      this.waiters.delete(commandId)
      this.settle(waiter)
      this.removeQueued(client, commandId)
      waiter.reject(fail('STALE_CLIENT', 'the result came from an outdated browser page'))
      return { accepted: false, reason: 'stale' }
    }
    this.waiters.delete(commandId)
    this.settle(waiter)
    if (client !== undefined) this.removeQueued(client, commandId)
    if (payload.ok !== true) {
      const code = typeof payload.error === 'object' && payload.error !== null && typeof payload.error.code === 'string'
        ? payload.error.code
        : 'CLIENT_ERROR'
      const message = typeof payload.error === 'object' && payload.error !== null && typeof payload.error.message === 'string'
        ? payload.error.message
        : 'the browser client reported a failure'
      waiter.reject(fail(code, message))
      return { accepted: true }
    }
    waiter.resolve(payload.value)
    return { accepted: true }
  }

  /**
   * Store one upload for a single client fetch.
   * @param {{name: string, mime: string, bytes: Uint8Array}} input
   * @returns {string} one-time token.
   */
  putBlob(input) {
    const token = randomUUID()
    this.blobs.set(token, { ...input, at: Date.now() })
    return token
  }

  /**
   * Consume one upload token.
   * @param {string} token
   * @returns {{name: string, mime: string, bytes: Uint8Array} | undefined}
   */
  takeBlob(token) {
    const blob = this.blobs.get(token)
    if (blob === undefined) return undefined
    this.blobs.delete(token)
    return blob
  }

  /** Drop stale clients, old blobs, and old budgets. */
  sweep() {
    const now = Date.now()
    for (const [clientId, client] of this.clients) {
      if (client.queue.length === 0 && client.waiters.size === 0 && now - client.lastSeen > CLIENT_IDLE_MS) {
        this.clients.delete(clientId)
      }
    }
    for (const [token, blob] of this.blobs) {
      if (now - blob.at > 300_000) this.blobs.delete(token)
    }
    for (const [key, budget] of this.budgets) {
      if (now - budget.at > 600_000) this.budgets.delete(key)
    }
  }

  /** Wake every pending poll of one client. */
  wake(client) {
    for (const wake of [...client.waiters]) wake()
  }

  /** Clear one waiter's timer and abort listener. */
  settle(waiter) {
    clearTimeout(waiter.timer)
    if (waiter.signal !== undefined && waiter.onAbort !== undefined) {
      waiter.signal.removeEventListener('abort', waiter.onAbort)
    }
  }

  /** Remove one command from a client queue. */
  removeQueued(client, commandId) {
    const index = client.queue.findIndex(command => command.commandId === commandId)
    if (index >= 0) client.queue.splice(index, 1)
  }

  /** Token bucket per session so one turn cannot drive hundreds of actions. */
  charge(sessionId) {
    const key = sessionId ?? 'anonymous'
    const now = Date.now()
    const capacity = Math.max(1, this.options.commandsPerTurn)
    let budget = this.budgets.get(key)
    if (budget === undefined) {
      budget = { tokens: capacity, at: now }
      this.budgets.set(key, budget)
    }
    const refill = ((now - budget.at) / 60_000) * capacity
    budget.tokens = Math.min(capacity, budget.tokens + refill)
    budget.at = now
    if (budget.tokens < 1) {
      throw fail('RATE_LIMITED', `the browser command budget is exhausted; wait about ${Math.ceil((1 - budget.tokens) * 60 / capacity)} s`)
    }
    budget.tokens -= 1
  }

  /** Diagnostic snapshot for logs. */
  stats() {
    const clients = []
    for (const client of this.clients.values()) {
      clients.push({
        clientId: client.clientId,
        epoch: client.epoch,
        sessionId: client.sessionId,
        capabilities: client.capabilities,
        lastSeen: client.lastSeen,
        queue: client.queue.length,
      })
    }
    return { clients, waiters: this.waiters.size, blobs: this.blobs.size }
  }
}
