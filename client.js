/**
 * Client half of the sidebar browser driver.
 * Runs in the Desktop renderer (`dsh-app://app`), finds the sidebar browser's `<webview>`,
 * long-polls the Host, and drives the guest through the Electron webview API.
 */
window.__ModuleLoader__.load({
  id: 'dsh-sidebar-browser-driver',
  factory() {
    'use strict'

    const GUEST_SELECTOR = 'webview[data-sidebar-browser-frame="webview"]'
    const POLL_ROUTE = '/api/sidebar-browser/poll'
    const RESULT_ROUTE = '/api/sidebar-browser/result'
    const BLOB_ROUTE = '/api/sidebar-browser/blob'
    const CHUNK_BYTES = 384 * 1024
    /** How long a command waits for its session to come back on screen before it gives up. */
    const SESSION_WAIT_MS = 12_000
    const DESTRUCTIVE = /\b(delete|remove|archive|revoke|merge|transfer|pay|purchase|deactivate|disable|close account|hapus|arsip|cabut|gabung|bayar|beli|nonaktif|matikan|tutup akun|kirim|bagikan|setujui|terbitkan|publikasi|reset)\b/i

    /* ------------------------------------------------------------------ */
    /* Guest-side functions. Each is serialized into executeJavaScript.    */
    /* ------------------------------------------------------------------ */

    function snapshotFn(options) {
      if (location.protocol === 'chrome-error:' || location.href.startsWith('about:neterror') || location.href.startsWith('chrome://network-error')) {
        return { error: 'LOAD_FAILED', url: location.href, title: document.title }
      }
      const scope = options.selector ? document.querySelector(options.selector) : document
      if (!scope) return { error: 'TARGET_NOT_FOUND' }
      const maxText = options.maxText || 4000
      const selector = 'a,button,input,select,textarea,summary,[role],[contenteditable=""],[contenteditable="true"],[onclick],[tabindex]'
      const refs = new Map()
      const lines = []
      let count = 0
      const token = 'st' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
      for (const el of scope.querySelectorAll(selector)) {
        if (count >= 800) break
        if (el.closest('script,style,noscript,template')) continue
        const style = getComputedStyle(el)
        if (style.display === 'none' || style.visibility === 'hidden') continue
        const rect = el.getBoundingClientRect()
        if (rect.width <= 0 || rect.height <= 0) continue
        const ref = 'e' + (++count)
        refs.set(ref, el)
        const label = (el.getAttribute('aria-label') || el.getAttribute('title') || el.innerText || el.value || '')
          .trim().replace(/\s+/g, ' ').slice(0, 80)
        const bits = [ref, el.tagName.toLowerCase()]
        const role = el.getAttribute('role')
        if (role) bits.push('role=' + role)
        if (el.type) bits.push('type=' + el.type)
        if (el.disabled === true) bits.push('disabled')
        if (el.checked === true) bits.push('checked')
        if (label) bits.push(JSON.stringify(label))
        lines.push(bits.join(' '))
      }
      const bodyText = (document.body ? document.body.innerText : '').replace(/\n{3,}/g, '\n\n').trim()
      window.__dshRefs = refs
      window.__dshStateToken = token
      return {
        url: location.href,
        title: document.title,
        stateToken: token,
        total: count,
        outline: lines.join('\n') + (bodyText ? '\n--- text ---\n' + bodyText.slice(0, maxText) : ''),
      }
    }

    function clickTargetFn(args) {
      if (args.token && window.__dshStateToken !== args.token) return { error: 'STALE_REF' }
      let el = null
      if (args.ref && window.__dshRefs instanceof Map) el = window.__dshRefs.get(args.ref)
      if (!el && args.selector) el = document.querySelector(args.selector)
      if (!el || !el.isConnected) return { error: 'TARGET_NOT_FOUND' }
      let x
      let y
      // Geometry is only needed for real mouse input. A collapsed panel gives every element a zero
      // box, so the DOM fallback resolves the target without measuring it.
      if (args.allowHidden !== true) {
        try { el.scrollIntoView({ block: 'center', inline: 'center' }) } catch { /* ignore */ }
        const rect = el.getBoundingClientRect()
        if (rect.width <= 0 || rect.height <= 0) return { error: 'NOT_VISIBLE' }
        x = Math.round(rect.left + rect.width / 2)
        y = Math.round(rect.top + rect.height / 2)
      }
      const label = el.closest('label')
      const fileInput = (el.tagName === 'INPUT' && el.type === 'file')
        || (label !== null && label.control !== null && label.control.type === 'file')
      const name = (el.getAttribute('aria-label') || el.innerText || el.value || '').trim().replace(/\s+/g, ' ').slice(0, 120)
      return {
        ok: true,
        x,
        y,
        tag: el.tagName.toLowerCase(),
        name,
        fileInput,
      }
    }

    function typeTargetFn(args) {
      if (args.token && window.__dshStateToken !== args.token) return { error: 'STALE_REF' }
      let el = null
      if (args.ref && window.__dshRefs instanceof Map) el = window.__dshRefs.get(args.ref)
      if (!el && args.selector) el = document.querySelector(args.selector)
      if (!el || !el.isConnected) return { error: 'TARGET_NOT_FOUND' }
      el.focus()
      const tag = el.tagName.toLowerCase()
      if (tag === 'input' || tag === 'textarea') {
        const proto = tag === 'input' ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype
        const setter = Object.getOwnPropertyDescriptor(proto, 'value').set
        const next = args.append ? String(el.value ?? '') + args.text : args.text
        setter.call(el, next)
        el.dispatchEvent(new Event('input', { bubbles: true }))
        el.dispatchEvent(new Event('change', { bubbles: true }))
        const actual = String(el.value ?? '')
        if (next !== '' && actual === '') return { error: 'VALUE_REJECTED' }
        return { mode: 'value', valueLength: actual.length, tag }
      }
      if (el.isContentEditable === true) return { mode: 'text', valueLength: args.text.length, tag }
      return { error: 'NOT_EDITABLE' }
    }

    function selectTargetFn(args) {
      if (args.token && window.__dshStateToken !== args.token) return { error: 'STALE_REF' }
      let el = null
      if (args.ref && window.__dshRefs instanceof Map) el = window.__dshRefs.get(args.ref)
      if (!el && args.selector) el = document.querySelector(args.selector)
      if (!el || !el.isConnected) return { error: 'TARGET_NOT_FOUND' }
      if (el.tagName !== 'SELECT') return { error: 'NOT_A_SELECT' }
      const options = Array.from(el.options)
      const found = typeof args.value === 'string' && args.value !== ''
        ? options.find(option => option.value === args.value)
        : options.find(option => (option.textContent || '').trim() === String(args.label ?? '').trim())
      if (!found) {
        return {
          error: 'OPTION_NOT_FOUND',
          options: options.slice(0, 25).map(option => ({ value: option.value, label: (option.textContent || '').trim() })),
        }
      }
      const before = el.value
      el.value = found.value
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
      return { value: el.value, changed: el.value !== before }
    }

    function focusTargetFn(args) {
      if (args.ref || args.selector) {
        let el = null
        if (args.ref && window.__dshRefs instanceof Map) el = window.__dshRefs.get(args.ref)
        if (!el && args.selector) el = document.querySelector(args.selector)
        if (!el || !el.isConnected) return { error: 'TARGET_NOT_FOUND' }
        el.focus()
      }
      const active = document.activeElement
      return {
        focused: active && active !== document.body
          ? active.tagName.toLowerCase() + (active.id ? '#' + active.id : '')
          : undefined,
      }
    }

    function scrollFn(args) {
      if (args.ref || args.selector) {
        let el = null
        if (args.ref && window.__dshRefs instanceof Map) el = window.__dshRefs.get(args.ref)
        if (!el && args.selector) el = document.querySelector(args.selector)
        if (!el || !el.isConnected) return { error: 'TARGET_NOT_FOUND' }
        el.scrollIntoView({ block: 'center', inline: 'nearest' })
      } else if (typeof args.to === 'number') {
        window.scrollTo(0, args.to)
      } else {
        window.scrollBy(0, typeof args.deltaY === 'number' ? args.deltaY : 0)
      }
      return {
        scrollY: window.scrollY,
        scrollHeight: document.documentElement.scrollHeight,
        viewportHeight: window.innerHeight,
      }
    }

    function waitFn(args) {
      const until = args.until || {}
      if (typeof until.text === 'string' && until.text !== '') {
        if ((document.body ? document.body.innerText : '').includes(until.text)) return true
      }
      if (typeof until.selector === 'string' && until.selector !== '') {
        if (document.querySelector(until.selector) !== null) return true
      }
      if (typeof until.url === 'string' && until.url !== '') {
        if (location.href === until.url || location.href.startsWith(until.url)) return true
      }
      if (until.networkIdle === true) {
        const network = window.__dshNetwork
        if (network && network.pending === 0 && Date.now() - (network.lastActivity || 0) > 400) return true
      }
      return false
    }

    function consoleHookFn(options) {
      if (window.__dshConsole) return { already: true, installedAt: window.__dshConsole.installedAt }
      const max = options.max || 500
      const state = { entries: [], dropped: 0, installedAt: Date.now(), max }
      const push = (level, value, extra) => {
        state.entries.push({ level, text: String(value).slice(0, 2000), at: Date.now(), ...extra })
        if (state.entries.length > max) {
          state.entries.splice(0, state.entries.length - max)
          state.dropped += 1
        }
      }
      const format = (value) => {
        try {
          if (typeof value === 'string') return value
          if (value instanceof Error) return value.stack || value.message
          return JSON.stringify(value)
        } catch {
          return String(value)
        }
      }
      for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
        const original = console[level]
        if (typeof original !== 'function') continue
        try {
          console[level] = function (...args) {
            try { push(level, args.map(format).join(' ')) } catch { /* ignore */ }
            return original.apply(this, args)
          }
        } catch { /* non-writable console method */ }
      }
      window.addEventListener('error', (event) => {
        push('error', event.message || 'error', { url: event.filename, line: event.lineno })
      }, true)
      window.addEventListener('unhandledrejection', (event) => {
        push('error', 'unhandledrejection: ' + format(event.reason))
      })
      window.__dshConsole = state
      return { installed: true, installedAt: state.installedAt }
    }

    function consoleDumpFn(options) {
      const state = window.__dshConsole
      if (!state) return { entries: [], dropped: 0, installedAt: 0 }
      const entries = state.entries.slice()
      if (options.clear === true) state.entries = []
      const level = options.level || 'warn'
      const filtered = level === 'all'
        ? entries
        : entries.filter(entry => level === 'warn' ? (entry.level === 'warn' || entry.level === 'error') : entry.level === level)
      return { entries: filtered.slice(-(options.limit || 100)), dropped: state.dropped, installedAt: state.installedAt }
    }

    function networkHookFn(options) {
      if (window.__dshNetwork) return { already: true }
      const max = options.max || 300
      const state = { entries: [], pending: 0, dropped: 0, lastActivity: Date.now(), max }
      const push = (entry) => {
        state.lastActivity = Date.now()
        state.entries.push(entry)
        if (state.entries.length > max) {
          state.entries.splice(0, state.entries.length - max)
          state.dropped += 1
        }
      }
      const originalFetch = window.fetch
      if (typeof originalFetch === 'function') {
        window.fetch = function (input, init) {
          const url = typeof input === 'string' ? input : (input && input.url) || String(input)
          const method = (init && init.method) || (input && input.method) || 'GET'
          const started = performance.now()
          state.pending += 1
          return originalFetch.apply(this, arguments).then((response) => {
            state.pending = Math.max(0, state.pending - 1)
            push({ method, url, status: response.status, durationMs: performance.now() - started, type: 'fetch', at: Date.now() })
            return response
          }, (error) => {
            state.pending = Math.max(0, state.pending - 1)
            push({ method, url, durationMs: performance.now() - started, type: 'fetch', at: Date.now(), error: String((error && error.message) || error) })
            throw error
          })
        }
      }
      const proto = window.XMLHttpRequest && window.XMLHttpRequest.prototype
      if (proto && typeof proto.open === 'function') {
        const originalOpen = proto.open
        const originalSend = proto.send
        proto.open = function (method, url) {
          this.__dshNet = { method, url: String(url), started: 0 }
          return originalOpen.apply(this, arguments)
        }
        proto.send = function () {
          const info = this.__dshNet || { method: 'GET', url: '', started: 0 }
          info.started = performance.now()
          state.pending += 1
          this.addEventListener('loadend', () => {
            state.pending = Math.max(0, state.pending - 1)
            push({ method: info.method, url: info.url, status: this.status, durationMs: performance.now() - info.started, type: 'xhr', at: Date.now() })
          }, { once: true })
          return originalSend.apply(this, arguments)
        }
      }
      window.__dshNetwork = state
      return { installed: true }
    }

    function networkDumpFn(options) {
      const state = window.__dshNetwork
      if (!state) return { entries: [], dropped: 0, pending: 0 }
      const entries = state.entries.slice()
      if (options.clear === true) state.entries = []
      return { entries: entries.slice(-(options.limit || 100)), dropped: state.dropped, pending: state.pending }
    }

    function performanceFn() {
      const entries = performance.getEntriesByType('resource').map(entry => ({
        url: entry.name,
        type: entry.initiatorType,
        at: Math.round(entry.startTime),
        durationMs: Math.round(entry.duration),
        transferBytes: entry.transferSize,
        status: entry.responseStatus || 0,
      }))
      return { entries }
    }

    function blobSeedFn(args) {
      window.__dshBlobs = window.__dshBlobs || {}
      window.__dshBlobs[args.id] = ''
      return true
    }

    function blobChunkFn(args) {
      window.__dshBlobs = window.__dshBlobs || {}
      window.__dshBlobs[args.id] = (window.__dshBlobs[args.id] || '') + args.chunk
      return true
    }

    function attachFilesFn(args) {
      const dataTransfer = new DataTransfer()
      for (const file of args.files) {
        const base64 = (window.__dshBlobs || {})[file.id] || ''
        const binary = atob(base64)
        const bytes = new Uint8Array(binary.length)
        for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index)
        dataTransfer.items.add(new File([bytes], file.name, { type: file.mime || 'application/octet-stream' }))
      }
      let el = args.selector ? document.querySelector(args.selector) : null
      if (args.via !== 'drop') {
        if (!(el instanceof HTMLInputElement && el.type === 'file')) {
          const nested = (el && el.querySelector ? el.querySelector('input[type=file]') : null) || document.querySelector('input[type=file]')
          if (nested) el = nested
        }
        if (args.via !== 'input' && !(el instanceof HTMLInputElement && el.type === 'file')) el = null
        if (el instanceof HTMLInputElement && el.type === 'file') {
          el.files = dataTransfer.files
          el.dispatchEvent(new Event('input', { bubbles: true }))
          el.dispatchEvent(new Event('change', { bubbles: true }))
          for (const file of args.files) delete (window.__dshBlobs || {})[file.id]
          return { attached: true, via: 'input', accept: el.accept || '' }
        }
      }
      if (args.via === 'input') return { error: 'NO_FILE_INPUT' }
      const zone = el || document.body
      for (const type of ['dragenter', 'dragover', 'drop']) {
        zone.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }))
      }
      for (const file of args.files) delete (window.__dshBlobs || {})[file.id]
      return { attached: true, via: 'drop', accept: '' }
    }

    /* ------------------------------------------------------------------ */
    /* Client runtime                                                      */
    /* ------------------------------------------------------------------ */

    const state = {
      clientId: globalThis.crypto.randomUUID(),
      epoch: 1,
      disposed: false,
      controller: new AbortController(),
      capabilities: {
        desktop: typeof window.dshDesktop === 'object' && window.dshDesktop !== null,
        protocolVersion: window.dshDesktop?.protocolVersion ?? null,
        webviewApi: false,
      },
      recent: new Map(),
      tokens: new Map(),
      deepTabs: new Set(),
      allowedHosts: undefined,
      /** Last main-frame load failure per tab, cleared when a new navigation starts. */
      failures: new Map(),
      /** Hidden guest that keeps the window composing while minimized (see ensureKeepAwake). */
      keepAwake: null,
      screenshotKeepAwake: true,
    }

    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

    function fail(code, message) {
      const error = new Error(message)
      error.code = code
      return error
    }

    function withTimeout(value, timeoutMs, code, message) {
      let timer
      const guarded = Promise.resolve(value)
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(fail(code, message)), timeoutMs)
      })
      return Promise.race([guarded.finally(() => clearTimeout(timer)), timeout])
    }

    function fetchSignal(timeoutMs) {
      if (typeof AbortSignal.timeout === 'function') {
        return AbortSignal.any([state.controller.signal, AbortSignal.timeout(timeoutMs)])
      }
      return state.controller.signal
    }

    function escapeAttribute(value) {
      return typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(String(value))
        : String(value).replace(/["\\]/g, '\\$&')
    }

    function mountedSession(ctx) {
      try {
        const value = ctx.sidebarRight.mounted.getSnapshot()
        return typeof value === 'string' && value !== '' ? value : undefined
      } catch {
        return undefined
      }
    }

    /** One session id as a short label for a failure message. */
    function shortSession(id) {
      if (typeof id !== 'string' || id === '') return 'unknown'
      return id.length > 16 ? `${id.slice(0, 16)}…` : id
    }

    function openTabs(ctx) {
      try {
        const value = ctx.sidebarRight.openTabs?.getSnapshot?.()
        return Array.isArray(value) ? value : []
      } catch {
        return []
      }
    }

    function activeTabId(ctx) {
      try {
        const record = ctx.sidebarRight.active?.()
        return record?.tabId ?? record?.id
      } catch {
        return undefined
      }
    }

    function guestOf(tabId, sessionId) {
      const session = sessionId ?? mountedSession(state.ctx)
      const scope = session !== undefined
        ? document.querySelector(`[data-sidebar-right-session="${escapeAttribute(session)}"]`)
        : document
      if (scope === null) return null
      if (typeof tabId === 'string' && tabId !== '') {
        const byTab = scope.querySelector(`[data-sidebar-right-tab="${escapeAttribute(tabId)}"] ${GUEST_SELECTOR}`)
        if (byTab !== null) return byTab
        return null
      }
      return scope.querySelector(GUEST_SELECTOR)
    }

    function waitForGuest(tabId, timeoutMs) {
      return new Promise((resolve) => {
        const found = guestOf(tabId)
        if (found !== null) {
          resolve(found)
          return
        }
        const observer = new MutationObserver(() => {
          const el = guestOf(tabId)
          if (el !== null) {
            cleanup()
            resolve(el)
          }
        })
        const cleanup = () => {
          observer.disconnect()
          clearTimeout(timer)
        }
        const timer = setTimeout(() => {
          cleanup()
          resolve(null)
        }, timeoutMs)
        observer.observe(document.documentElement, { childList: true, subtree: true })
      })
    }

    function urlOf(el) {
      try {
        return el.getURL()
      } catch {
        return ''
      }
    }

    function titleOf(el) {
      try {
        return el.getTitle() ?? ''
      } catch {
        return ''
      }
    }

    /** Same allowlist semantics as the Host: exact host, `*.sub` pattern, or `*`. */
    function hostAllowed(hostname, allowedHosts) {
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

    /** Chromium's own error surfaces are a load failure, not a page outside the allowlist. */
    function isBrowserErrorUrl(url) {
      return typeof url === 'string' && (url.startsWith('chrome-error:')
        || url.startsWith('about:neterror')
        || url.startsWith('chrome://network-error'))
    }

    /** Human hint for one Chromium net error code. */
    const LOAD_FAILURE_HINTS = {
      '-105': 'the host name did not resolve in DNS',
      '-137': 'the host name did not resolve in DNS',
      '-106': 'the machine is offline',
      '-102': 'the connection was refused',
      '-109': 'the address is unreachable',
      '-7': 'the request timed out',
      '-118': 'the connection timed out',
      '-21': 'the network connection changed',
      '-107': 'the TLS handshake failed',
      '-202': 'the certificate is not trusted',
      '-200': 'the certificate is invalid',
      '-501': 'the certificate authority is not trusted',
      '-20': 'the request was blocked',
    }

    /** Explain one recorded main-frame failure. */
    function describeFailure(failure) {
      const target = typeof failure?.url === 'string' && failure.url !== '' ? failure.url : 'the address'
      const detail = typeof failure?.errorDescription === 'string' && failure.errorDescription !== ''
        ? ` (${failure.errorDescription})`
        : ''
      const hint = LOAD_FAILURE_HINTS[String(failure?.errorCode)] ?? ''
      return `the page did not load: ${target}${detail}${hint === '' ? '' : ` — ${hint}`}`
    }

    /** Refuse before reading a tab whose last main-frame navigation failed. */
    function assertLoaded(tabId) {
      const failure = state.failures.get(tabId)
      if (failure === undefined) return
      throw fail('NAVIGATION_FAILED', `${describeFailure(failure)}; fix the address or the connection and retry — the tab was left open`)
    }

    /** Refuse any read or mutation while the guest sits outside allowedHosts. */
    function assertGuestPolicy(el, tabId) {
      const current = urlOf(el)
      if (current === '') return
      if (isBrowserErrorUrl(current)) {
        const failure = tabId === undefined ? undefined : state.failures.get(tabId)
        throw fail('NAVIGATION_FAILED', `${describeFailure(failure ?? { url: current })}; fix the address or the connection and retry — the tab was left open`)
      }
      if (current.startsWith('about:')) return
      if (!Array.isArray(state.allowedHosts)) return
      let hostname
      try {
        hostname = new URL(current).hostname
      } catch {
        throw fail('NAVIGATION_FAILED', `the tab is on an unparsable URL: ${current}`)
      }
      if (!hostAllowed(hostname, state.allowedHosts)) {
        throw fail('POLICY_DENIED', `the tab is on ${hostname}, outside allowedHosts`)
      }
    }

    async function waitForReady(el, timeoutMs = 15_000) {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        try {
          if (typeof el.isLoading === 'function') {
            el.isLoading()
            return true
          }
          return true
        } catch {
          await sleep(50)
        }
      }
      throw fail('NO_WEBVIEW', 'the browser frame did not become ready; open the tab in the sidebar and try again')
    }

    async function resolveGuest(ctx, tabId) {
      let id = tabId
      if (typeof id !== 'string' || id === '') id = activeTabId(ctx)
      if (typeof id !== 'string' || id === '') throw fail('NO_WEBVIEW', 'no browser tab is active in the sidebar')
      let el = guestOf(id)
      if (el === null || !el.isConnected) {
        try { ctx.sidebarRight.focus(id) } catch { /* tab may not exist */ }
        el = await waitForGuest(id, 5000)
      }
      if (el === null || !el.isConnected) {
        throw fail('NO_WEBVIEW', `tab ${id} has no browser frame; open the tab in the sidebar first`)
      }
      watchGuest(el, id)
      await waitForReady(el)
      await waitForLoad(el)
      assertLoaded(id)
      assertGuestPolicy(el, id)
      return { el, tabId: id }
    }

    function isVisible(el) {
      if (!el.isConnected) return false
      if (el.closest('[hidden]') !== null) return false
      if (el.closest('[aria-hidden="true"]') !== null) return false
      const panel = el.closest('[data-sidebar-right-panel]')
      if (panel !== null && !panel.hasAttribute('data-sidebar-right-open')) return false
      return true
    }

    /** Whether the frame is on screen and has a layout box worth painting. */
    function isPainted(el) {
      if (!isVisible(el)) return false
      try {
        const rect = el.getBoundingClientRect()
        return rect.width >= 2 && rect.height >= 2
      } catch {
        return false
      }
    }

    /**
     * Expand the right sidebar and focus the tab so its frame is laid out and painted.
     * Real mouse/key input and `capturePage()` only reach a painted frame; a collapsed rail or a
     * background tab silently drops both. Opening a page already reveals the panel in most DSH
     * releases, so every step here is best-effort and the caller falls back when it stays hidden.
     * @param {object} ctx - client context (`ctx.sidebarRight`).
     * @param {Element} el - the panel `<webview>`.
     * @param {string} tabId - browser tab id.
     * @returns {Promise<boolean>} whether the frame is painted after the attempt.
     */
    async function ensurePainted(ctx, el, tabId) {
      if (isPainted(el)) return true
      try {
        if (typeof ctx.sidebarRight.isExpanded === 'function' && ctx.sidebarRight.isExpanded() === false) {
          ctx.sidebarRight.toggleExpanded()
        }
      } catch { /* isExpanded/toggleExpanded are optional across releases */ }
      try {
        if (typeof ctx.sidebarRight.focus === 'function') ctx.sidebarRight.focus(tabId)
      } catch { /* focusing is best-effort */ }
      try { el.focus() } catch { /* ignore */ }
      const deadline = Date.now() + 3_000
      while (Date.now() < deadline) {
        if (isPainted(el)) return true
        await sleep(100)
      }
      return isPainted(el)
    }

    /** Click through the DOM, which works even when the frame is not painted. */
    async function domClick(el, args) {
      return await evalGuest(el, (input) => {
        let node = null
        if (input.ref && window.__dshRefs instanceof Map) node = window.__dshRefs.get(input.ref)
        if (!node && input.selector) node = document.querySelector(input.selector)
        if (node === null) return false
        node.click()
        return true
      }, { ref: args.ref, selector: args.selector })
    }

    async function waitForUrl(el, timeoutMs = 10_000) {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        const current = urlOf(el)
        if (current !== '' && !current.startsWith('about:')) return current
        await sleep(100)
      }
      return urlOf(el)
    }

    async function waitForLoad(el, timeoutMs = 20_000) {
      let loading = true
      try {
        loading = typeof el.isLoading === 'function' ? el.isLoading() : false
      } catch {
        loading = true
      }
      if (loading === false) return
      await new Promise((resolve) => {
        let settled = false
        const finish = () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          el.removeEventListener('did-stop-loading', finish)
          el.removeEventListener('did-fail-load', finish)
          el.removeEventListener('dom-ready', finish)
          resolve()
        }
        const timer = setTimeout(finish, timeoutMs)
        el.addEventListener('did-stop-loading', finish)
        el.addEventListener('did-fail-load', finish)
        el.addEventListener('dom-ready', finish)
      })
    }

    async function evalGuest(el, fn, arg) {
      const script = `(${fn.toString()})(${JSON.stringify(arg ?? null)})`
      const value = await withTimeout(el.executeJavaScript(script, true), 10_000, 'TIMEOUT', 'the page did not answer the script in time')
      state.capabilities.webviewApi = true
      return value
    }

    function watchGuest(el, tabId) {
      if (el.__dshWatched === true) return
      el.__dshWatched = true
      // A failed main-frame navigation is recorded rather than swallowed: without it the only
      // symptom is Chromium's error page, which used to be misreported as a policy violation.
      el.addEventListener('did-fail-load', (event) => {
        if (event.isMainFrame !== true || event.errorCode === -3) return
        state.failures.set(tabId, {
          errorCode: event.errorCode,
          errorDescription: event.errorDescription,
          url: typeof event.validatedURL === 'string' && event.validatedURL !== '' ? event.validatedURL : urlOf(el),
          at: Date.now(),
        })
      })
      el.addEventListener('did-start-navigation', (event) => {
        if (event.isMainFrame === true) state.failures.delete(tabId)
      })
      el.addEventListener('did-navigate', () => { state.failures.delete(tabId) })
      const install = () => { void installHooks(el, tabId) }
      el.addEventListener('dom-ready', install)
      try {
        if (typeof el.isLoading !== 'function' || el.isLoading() === false) install()
      } catch { /* dom-ready installs the hooks */ }
    }

    async function installHooks(el, tabId) {
      try {
        await evalGuest(el, consoleHookFn, { max: 500 })
      } catch { /* hook install is best-effort */ }
      if (state.deepTabs.has(tabId)) {
        try {
          await evalGuest(el, networkHookFn, { max: 300 })
        } catch { /* hook install is best-effort */ }
      }
    }

    function base64Of(bytes) {
      let binary = ''
      for (let offset = 0; offset < bytes.length; offset += 0x8000) {
        binary += String.fromCharCode.apply(null, bytes.subarray(offset, offset + 0x8000))
      }
      return btoa(binary)
    }

    /**
     * Turn a captured NativeImage into a PNG data URL.
     * A sandboxed renderer has no Node binary globals, so `toPNG()` throws there. The data URL is
     * a plain string and works in every context; the byte route stays as a fallback for runtimes
     * that do expose one.
     * @param {Electron.NativeImage} image - result of `capturePage()`.
     * @returns {string} `data:image/png;base64,…`, or '' when the runtime cannot encode it.
     */
    function encodeCapture(image) {
      try {
        const dataUrl = image.toDataURL()
        if (typeof dataUrl === 'string' && dataUrl.indexOf(',') > 0) return dataUrl
      } catch { /* fall through to the byte route */ }
      try {
        const png = image.toPNG()
        if (png !== undefined && png !== null && png.byteLength > 0) return `data:image/png;base64,${base64Of(new Uint8Array(png))}`
      } catch { /* no Node binary support in this renderer */ }
      return ''
    }

    /** Decode a data URL into an <img> the client page can draw. */
    function decodeCapture(source) {
      return new Promise((resolve, reject) => {
        const image = new Image()
        image.onload = () => resolve(image)
        image.onerror = () => reject(new Error('the capture could not be decoded'))
        image.src = source
      })
    }

    /**
     * Composite the capture over white and measure how much of it is not background.
     * Chromium returns transparent pixels instead of the page canvas when the frame was not
     * painted (hidden or occluded window), which makes dark text invisible in the PNG. Drawing
     * the capture on a white canvas restores the readable page; the ratio lets the caller tell a
     * real frame from a blank one.
     * @param {string} source - PNG data URL from `encodeCapture`.
     * @returns {Promise<{imageBase64: string, width: number, height: number, blankRatio?: number}>}
     */
    async function flattenCapture(source) {
      const bitmap = await decodeCapture(source)
      const width = bitmap.naturalWidth || bitmap.width
      const height = bitmap.naturalHeight || bitmap.height
      if (width < 1 || height < 1) throw new Error('the capture has no pixels')
      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = height
      const context = canvas.getContext('2d')
      const comma = source.indexOf(',')
      const raw = comma > 0 ? source.slice(comma + 1) : ''
      if (context === null) return { imageBase64: raw, width, height }
      context.fillStyle = '#ffffff'
      context.fillRect(0, 0, width, height)
      context.drawImage(bitmap, 0, 0)
      let blankRatio
      try {
        const pixels = context.getImageData(0, 0, width, height).data
        let sampled = 0
        let varied = 0
        for (let index = 0; index + 3 < pixels.length; index += 4 * 97) {
          sampled += 1
          if (Math.abs(pixels[index] - 255) + Math.abs(pixels[index + 1] - 255) + Math.abs(pixels[index + 2] - 255) > 24) varied += 1
        }
        blankRatio = sampled === 0 ? 0 : varied / sampled
      } catch { /* sampling is best-effort */ }
      const flattened = canvas.toDataURL('image/png')
      const flattenedComma = flattened.indexOf(',')
      return {
        imageBase64: flattenedComma > 0 ? flattened.slice(flattenedComma + 1) : raw,
        width,
        height,
        ...(blankRatio === undefined ? {} : { blankRatio }),
      }
    }

    async function reloadAndWait(el, timeoutMs = 15_000) {
      const loaded = new Promise((resolve) => {
        el.addEventListener('dom-ready', () => resolve(true), { once: true })
        setTimeout(() => resolve(false), timeoutMs)
      })
      el.reload()
      return await loaded
    }

    async function pressKey(el, key, modifiers) {
      const named = {
        Enter: { keyCode: 'Return', text: '\r' },
        Tab: { keyCode: 'Tab', text: '\t' },
        Escape: { keyCode: 'Escape' },
        Backspace: { keyCode: 'Backspace' },
        Delete: { keyCode: 'Delete' },
        ArrowUp: { keyCode: 'Up' },
        ArrowDown: { keyCode: 'Down' },
        ArrowLeft: { keyCode: 'Left' },
        ArrowRight: { keyCode: 'Right' },
        Home: { keyCode: 'Home' },
        End: { keyCode: 'End' },
        PageUp: { keyCode: 'Prior' },
        PageDown: { keyCode: 'Next' },
        Space: { keyCode: 'Space', text: ' ' },
      }
      const mapped = named[key] ?? { keyCode: key.length === 1 ? key.toUpperCase() : key, text: key.length === 1 ? key : undefined }
      const held = Array.isArray(modifiers) ? modifiers.filter(value => ['control', 'shift', 'alt', 'meta'].includes(value)) : []
      await el.sendInputEvent({ type: 'keyDown', keyCode: mapped.keyCode, modifiers: held })
      if (mapped.text !== undefined && !held.includes('control') && !held.includes('meta')) {
        await el.sendInputEvent({ type: 'char', keyCode: mapped.text, modifiers: held })
      }
      await el.sendInputEvent({ type: 'keyUp', keyCode: mapped.keyCode, modifiers: held })
      return mapped.keyCode
    }

    /* ------------------------------------------------------------------ */
    /* Command handlers                                                    */
    /* ------------------------------------------------------------------ */

    async function openCommand(ctx, args) {
      const url = args.url
      const sessionId = mountedSession(ctx)
      if (typeof args.tabId === 'string' && args.tabId !== '') {
        const { el, tabId } = await resolveGuest(ctx, args.tabId)
        await waitForLoad(el)
        const current = urlOf(el)
        let restored = false
        if (current !== url) {
          await withTimeout(el.loadURL(url), 15_000, 'NAVIGATION_FAILED', 'navigation did not start in time')
          await waitForLoad(el)
          restored = current === '' || current.startsWith('about:')
        }
        const finalUrl = await waitForUrl(el, 8000)
        assertLoaded(tabId)
        if (finalUrl === '' || finalUrl.startsWith('about:')) throw fail('NAVIGATION_FAILED', 'the tab did not reach a real URL')
        assertGuestPolicy(el, tabId)
        const revealed = await ensurePainted(ctx, el, tabId)
        return { tabId, url: finalUrl, title: titleOf(el), restored, revealed }
      }
      const browserTabs = openTabs(ctx).filter(tab => tab.kind === 'browser' && (sessionId === undefined || tab.sessionId === sessionId))
      const maxTabs = Number(args.maxTabs) > 0 ? Number(args.maxTabs) : 4
      if (browserTabs.length >= maxTabs) {
        throw fail('BUSY', `at most ${maxTabs} browser tabs are managed; close one with browser_tabs first`)
      }
      const before = new Set(browserTabs.map(tab => tab.tabId))
      try {
        ctx.sidebarRight.openTab('browser', { params: { url } })
      } catch (error) {
        throw fail('SESSION_MISMATCH', `the sidebar cannot open a tab: ${error?.message ?? error}`)
      }
      let tabId
      for (let attempt = 0; attempt < 60; attempt++) {
        const fresh = openTabs(ctx).find(tab => tab.kind === 'browser'
          && (sessionId === undefined || tab.sessionId === sessionId)
          && !before.has(tab.tabId))
        if (fresh !== undefined) {
          tabId = fresh.tabId
          break
        }
        await sleep(50)
      }
      if (tabId === undefined) throw fail('NAVIGATION_FAILED', 'the browser tab did not appear in the sidebar')
      try { ctx.sidebarRight.focus(tabId) } catch { /* ignore */ }
      const el = await waitForGuest(tabId, 8000)
      if (el === null) throw fail('NO_WEBVIEW', 'the new browser tab has no frame yet')
      watchGuest(el, tabId)
      await waitForReady(el)
      await waitForLoad(el)
      let current = await waitForUrl(el, 8000)
      if (current === '' || current.startsWith('about:')) {
        await withTimeout(el.loadURL(url), 15_000, 'NAVIGATION_FAILED', 'navigation did not start in time')
        await waitForLoad(el)
        current = await waitForUrl(el, 8000)
      }
      if (current === '' || current.startsWith('about:')) throw fail('NAVIGATION_FAILED', 'the tab did not reach a real URL')
      assertLoaded(tabId)
      assertGuestPolicy(el, tabId)
      const revealed = await ensurePainted(ctx, el, tabId)
      return { tabId, url: current, title: titleOf(el), restored: false, revealed }
    }

    async function tabsCommand(ctx, args) {
      const sessionId = mountedSession(ctx)
      const browserTabs = openTabs(ctx).filter(tab => tab.kind === 'browser' && (sessionId === undefined || tab.sessionId === sessionId))
      if (args.action === 'list') {
        const active = activeTabId(ctx)
        return {
          tabs: browserTabs.map((tab) => {
            const el = guestOf(tab.tabId, tab.sessionId)
            const rawUrl = el !== null ? urlOf(el) : ''
            let outOfPolicy = false
            if (Array.isArray(state.allowedHosts) && rawUrl !== '' && !rawUrl.startsWith('about:')) {
              try {
                outOfPolicy = !hostAllowed(new URL(rawUrl).hostname, state.allowedHosts)
              } catch {
                outOfPolicy = true
              }
            }
            return {
              tabId: tab.tabId,
              sessionId: tab.sessionId,
              url: outOfPolicy ? '' : rawUrl,
              title: outOfPolicy ? '' : (el !== null ? titleOf(el) : ''),
              active: tab.tabId === active,
              visible: el !== null && isVisible(el),
              managed: true,
              outOfPolicy,
            }
          }),
        }
      }
      if (args.action === 'focus') {
        ctx.sidebarRight.focus(args.tabId)
        return { focused: args.tabId, tabs: [] }
      }
      if (args.action === 'close') {
        ctx.sidebarRight.close(args.tabId)
        return { closed: 1 }
      }
      let closed = 0
      for (const tab of browserTabs) {
        try {
          ctx.sidebarRight.close(tab.tabId)
          closed += 1
        } catch { /* already gone */ }
      }
      return { closed }
    }

    async function snapshotCommand(ctx, args) {
      const { el, tabId } = await resolveGuest(ctx, args.tabId)
      await waitForLoad(el)
      const value = await evalGuest(el, snapshotFn, {
        selector: args.selector,
        maxText: Math.min(Number(args.maxChars) || 4000, 4000),
      })
      if (value?.error === 'LOAD_FAILED') {
        const failure = state.failures.get(tabId)
        throw fail('NAVIGATION_FAILED', `${describeFailure(failure ?? { url: value.url })}; fix the address or the connection and retry — the tab was left open`)
      }
      if (value?.error === 'TARGET_NOT_FOUND') throw fail('TARGET_NOT_FOUND', `no element matches "${args.selector}"`)
      state.tokens.set(tabId, value.stateToken)
      return { tabId, ...value }
    }

    async function clickCommand(ctx, args) {
      const { el, tabId } = await resolveGuest(ctx, args.tabId)
      await waitForLoad(el)
      // Reveal the panel before measuring: a collapsed column gives every element a zero box, and
      // the DOM fallback exists exactly for that case.
      const painted = await ensurePainted(ctx, el, tabId)
      const beforeUrl = urlOf(el)
      const target = await evalGuest(el, clickTargetFn, {
        ref: args.ref,
        selector: args.selector,
        token: state.tokens.get(tabId),
        allowHidden: painted !== true,
      })
      if (target?.error === 'STALE_REF') throw fail('STALE_REF', 'the page changed since the snapshot; call browser_snapshot again')
      if (target?.error !== undefined) throw fail(target.error, `cannot click: ${target.error}`)
      if (target.fileInput === true) throw fail('POLICY_DENIED', 'file inputs cannot be clicked; use browser_upload')
      if (DESTRUCTIVE.test(target.name || '') && args.confirm !== true) {
        throw fail('POLICY_DENIED', `"${target.name}" looks destructive; call browser_click again with confirm:true when that is intended`)
      }
      const button = args.button === 'right' ? 'right' : args.button === 'middle' ? 'middle' : 'left'
      const modifiers = Array.isArray(args.modifiers) ? args.modifiers : []
      let method = 'input'
      // Real input only reaches a painted frame; when it stays collapsed, a DOM click is used
      // instead of silently dropping the mouse event.
      if (painted) {
        try {
          await withTimeout(el.sendInputEvent({ type: 'mouseMove', x: target.x, y: target.y, modifiers }), 5_000, 'TIMEOUT', 'mouse input did not settle')
          await withTimeout(el.sendInputEvent({ type: 'mouseDown', x: target.x, y: target.y, button, clickCount: Number(args.clickCount) || 1, modifiers }), 5_000, 'TIMEOUT', 'mouse input did not settle')
          await withTimeout(el.sendInputEvent({ type: 'mouseUp', x: target.x, y: target.y, button, clickCount: Number(args.clickCount) || 1, modifiers }), 5_000, 'TIMEOUT', 'mouse input did not settle')
        } catch {
          method = 'dom'
          const clicked = await domClick(el, args)
          if (clicked !== true) throw fail('TARGET_NOT_FOUND', 'the element could not be clicked through the DOM either; take a fresh snapshot')
        }
      } else {
        method = 'dom'
        const clicked = await domClick(el, args)
        if (clicked !== true) throw fail('NOT_VISIBLE', 'the tab is not on screen and the element could not be clicked through the DOM; focus the tab and retry')
      }
      await sleep(350)
      await waitForLoad(el, 15_000)
      const url = urlOf(el)
      return { tabId, clicked: true, method, url, title: titleOf(el), urlChanged: url !== beforeUrl }
    }

    async function typeCommand(ctx, args) {
      const { el, tabId } = await resolveGuest(ctx, args.tabId)
      await waitForLoad(el)
      const target = await evalGuest(el, typeTargetFn, {
        ref: args.ref,
        selector: args.selector,
        text: args.text,
        append: args.append === true,
        token: state.tokens.get(tabId),
      })
      if (target?.error === 'STALE_REF') throw fail('STALE_REF', 'the page changed since the snapshot; call browser_snapshot again')
      if (target?.error === 'VALUE_REJECTED') throw fail('INVALID_VALUE', 'the field rejected the value (its type or format sanitized it to empty)')
      if (target?.error !== undefined) throw fail(target.error, `cannot type: ${target.error}`)
      let mode = target.mode
      if (mode === 'text') {
        let inserted = false
        try {
          await withTimeout(el.insertText(args.text), 5_000, 'TIMEOUT', 'text insertion did not settle')
          inserted = true
        } catch {
          inserted = false
        }
        if (!inserted) {
          await evalGuest(el, (input) => {
            document.execCommand('insertText', false, input.text)
            return true
          }, { text: args.text })
        }
      }
      if (args.submit === true) await pressKey(el, 'Enter', [])
      return { tabId, mode, valueLength: args.text.length, submitted: args.submit === true }
    }

    async function selectCommand(ctx, args) {
      const { el, tabId } = await resolveGuest(ctx, args.tabId)
      await waitForLoad(el)
      const value = await evalGuest(el, selectTargetFn, {
        ref: args.ref,
        selector: args.selector,
        value: args.value,
        label: args.label,
        token: state.tokens.get(tabId),
      })
      if (value?.error === 'STALE_REF') throw fail('STALE_REF', 'the page changed since the snapshot; call browser_snapshot again')
      if (value?.error === 'OPTION_NOT_FOUND') {
        const options = (value.options ?? []).map(option => `${option.value}=${option.label}`).join(', ')
        throw fail('TARGET_NOT_FOUND', `option not found; available: ${options}`)
      }
      if (value?.error !== undefined) throw fail(value.error, `cannot select: ${value.error}`)
      return { tabId, ...value }
    }

    async function pressCommand(ctx, args) {
      const { el, tabId } = await resolveGuest(ctx, args.tabId)
      await waitForLoad(el)
      // Key events go to the painted frame only; reveal the panel, then fail loudly if it stayed hidden.
      if (!(await ensurePainted(ctx, el, tabId))) {
        throw fail('NOT_VISIBLE', 'the tab is not on screen and key input needs a painted frame; expand the sidebar and retry')
      }
      let focused
      if (args.ref !== undefined || args.selector !== undefined) {
        const target = await evalGuest(el, focusTargetFn, {
          ref: args.ref,
          selector: args.selector,
          token: state.tokens.get(tabId),
        })
        if (target?.error !== undefined) throw fail(target.error, `cannot focus: ${target.error}`)
        focused = target.focused
      } else {
        const target = await evalGuest(el, focusTargetFn, {})
        focused = target.focused
      }
      const pressed = await pressKey(el, String(args.key), args.modifiers)
      return { tabId, pressed, focused }
    }

    async function scrollCommand(ctx, args) {
      const { el, tabId } = await resolveGuest(ctx, args.tabId)
      await waitForLoad(el)
      const value = await evalGuest(el, scrollFn, {
        ref: args.ref,
        selector: args.selector,
        deltaY: args.deltaY,
        to: args.to,
      })
      if (value?.error !== undefined) throw fail(value.error, `cannot scroll: ${value.error}`)
      return { tabId, ...value }
    }

    async function waitCommand(ctx, args) {
      const { el, tabId } = await resolveGuest(ctx, args.tabId)
      await waitForLoad(el)
      if (args.until?.networkIdle === true) {
        state.deepTabs.add(tabId)
        try {
          await evalGuest(el, networkHookFn, { max: 300 })
        } catch { /* the wait falls through to its timeout */ }
      }
      const started = Date.now()
      const deadline = started + Math.max(500, Number(args.timeoutMs) || 15_000)
      while (Date.now() < deadline) {
        if (await evalGuest(el, waitFn, { until: args.until })) {
          return { tabId, satisfied: true, waitedMs: Date.now() - started }
        }
        await sleep(150)
      }
      throw fail('TIMEOUT', `condition not met within ${Math.round(deadline - started)} ms`)
    }

    async function uploadCommand(ctx, args) {
      const { el, tabId } = await resolveGuest(ctx, args.tabId)
      await waitForLoad(el)
      for (const file of args.files) {
        await evalGuest(el, blobSeedFn, { id: file.blobId })
        const response = await fetch(`${BLOB_ROUTE}?token=${encodeURIComponent(file.blobId)}`, {
          signal: fetchSignal(30_000),
        })
        if (!response.ok) throw fail('UPLOAD_FAILED', `upload bytes unavailable (${response.status})`)
        const bytes = new Uint8Array(await response.arrayBuffer())
        for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) {
          await evalGuest(el, blobChunkFn, {
            id: file.blobId,
            chunk: base64Of(bytes.subarray(offset, offset + CHUNK_BYTES)),
          })
        }
      }
      const value = await evalGuest(el, attachFilesFn, {
        files: args.files.map(file => ({ id: file.blobId, name: file.name, mime: file.mime })),
        selector: args.selector,
        via: args.via || 'auto',
      })
      if (value?.error === 'NO_FILE_INPUT') throw fail('UPLOAD_TARGET_UNSUPPORTED', 'no file input was found; retry with via:"drop"')
      if (value?.attached !== true) throw fail('UPLOAD_FAILED', 'the page did not accept the files')
      return {
        tabId,
        attached: true,
        via: value.via,
        targetAccept: value.accept,
        files: args.files.map(file => ({ name: file.name, size: file.size, type: file.mime })),
      }
    }

    /**
     * Whether the guest is producing frames right now.
     * `document.visibilityState` is only the renderer's belief: a window that is covered, on another
     * virtual desktop, or minimized with throttling disabled can still report "visible" while the
     * compositor draws nothing. A requestAnimationFrame round-trip is the truthful signal, because
     * Chromium stops scheduling animation frames for a page it does not paint.
     * @param {Element} el - the panel `<webview>`.
     * @returns {Promise<boolean>}
     */
    async function guestPainting(el) {
      const probe = `new Promise((resolve) => {
        if (document.visibilityState === 'hidden') { resolve(false); return }
        let settled = false
        const finish = (value) => { if (!settled) { settled = true; resolve(value) } }
        try { requestAnimationFrame(() => finish(true)) } catch { finish(false) }
        setTimeout(() => finish(false), 600)
      })`
      try {
        return (await withTimeout(el.executeJavaScript(probe, true), 1_500, 'NOT_VISIBLE', 'the paint probe did not answer')) === true
      } catch {
        return false
      }
    }

    /**
     * Keep the window composing while it is minimized, occluded, or on another virtual desktop.
     *
     * Chromium stops producing frames for a window nobody can see, and `capturePage()` reads the
     * compositor surface, so a hidden window has nothing to copy and the promise never settles.
     * Electron draws and swaps frames for the whole window as soon as one of its guests disables
     * background throttling, so a hidden 2x2 guest is enough to keep the sidebar's surface alive.
     * It deliberately carries no `data-sidebar-browser-frame` marker: it is not a browser tab and
     * must never be picked up as one.
     * @returns {Element | undefined} the keep-awake guest, when the runtime allows one.
     */
    function ensureKeepAwake() {
      if (state.keepAwake !== null && state.keepAwake.isConnected === true) return state.keepAwake
      try {
        const el = document.createElement('webview')
        el.setAttribute('webpreferences', 'backgroundThrottling=no')
        el.setAttribute('src', 'about:blank')
        el.setAttribute('aria-hidden', 'true')
        el.setAttribute('tabindex', '-1')
        el.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;opacity:0;pointer-events:none;z-index:-1'
        document.body.append(el)
        state.keepAwake = el
        return el
      } catch {
        return undefined
      }
    }

    /** Whether the keep-awake guest is attached, for the diagnostics report. */
    function keepAwakeActive() {
      return state.keepAwake !== null && state.keepAwake.isConnected === true
    }

    /** The guest process id of an attached webview, or null when it never attached. */
    function guestIdOf(el) {
      if (el === null || el === undefined) return null
      try {
        return typeof el.getWebContentsId === 'function' ? el.getWebContentsId() : null
      } catch {
        return null
      }
    }

    async function screenshotCommand(ctx, args) {
      const { el, tabId } = await resolveGuest(ctx, args.tabId)
      await waitForLoad(el)
      // A window that is not on screen paints nothing, and Chromium would never answer
      // capturePage(); one un-throttled guest makes Electron keep the whole window drawing.
      if (state.screenshotKeepAwake !== false) ensureKeepAwake()
      // Reveal a collapsed sidebar so the capture has a real frame; a hidden window still yields
      // the last painted frame, which is returned with a staleness note.
      const painted = await ensurePainted(ctx, el, tabId)
      const hidden = document.visibilityState !== 'visible' || !painted
      let rect = { width: 0, height: 0 }
      try { rect = el.getBoundingClientRect() } catch { /* ignore */ }
      if (rect.width < 2 || rect.height < 2) {
        throw fail('NOT_VISIBLE', `the browser frame is ${Math.round(rect.width)}x${Math.round(rect.height)} px; expand the sidebar first`)
      }
      try { el.focus() } catch { /* ignore */ }
      if (!hidden) await sleep(150)
      // Chromium resolves `capturePage` from a compositor surface it may simply never produce for a
      // page it is not painting, and Electron does not time that out. Bound it hard (and shorter
      // when the page is known not to paint) instead of hanging for 8-12 s.
      const painting = await guestPainting(el)
      const budgetMs = painting ? 4_000 : 2_500
      const image = await withTimeout(
        el.capturePage(),
        budgetMs,
        'NOT_VISIBLE',
        `capturePage did not answer in ${Math.round(budgetMs / 1000)} s (frame ${Math.round(rect.width)}x${Math.round(rect.height)}${painting ? '' : '; the page is not painting, so the window is hidden, minimized, or covered'}). Bring the DSH window to the front and keep it visible, or use browser_snapshot for text and refs`,
      )
      const source = encodeCapture(image)
      if (source === '') throw fail('IMAGE_FAILED', 'the renderer could not encode the capture; the frame may still be blank')
      let flattened
      try {
        flattened = await flattenCapture(source)
      } catch {
        const comma = source.indexOf(',')
        flattened = { imageBase64: comma > 0 ? source.slice(comma + 1) : source, width: 0, height: 0 }
      }
      const size = image.getSize()
      const width = (size && size.width) || flattened.width
      const height = (size && size.height) || flattened.height
      // A capture that is essentially one uniform colour carries no page content. While the window
      // is hidden that means Chromium handed back the background; a visible window can legitimately
      // show a blank page, so it is returned with a `blank` flag instead of failing.
      const blank = flattened.blankRatio !== undefined && flattened.blankRatio < 0.001
      if (blank && hidden) {
        throw fail('NOT_VISIBLE', 'the capture is blank while the DSH window is hidden or minimized; bring it to the front and retry (snapshot, click, type and scroll still work while hidden)')
      }
      return {
        tabId,
        url: urlOf(el),
        width,
        height,
        hidden,
        ...(flattened.blankRatio === undefined ? {} : { blankRatio: flattened.blankRatio }),
        ...(blank ? { blank: true } : {}),
        imageBase64: flattened.imageBase64,
      }
    }

    async function consoleCommand(ctx, args) {
      const { el, tabId } = await resolveGuest(ctx, args.tabId)
      await waitForLoad(el)
      if (args.captureAfterReload === true) {
        await reloadAndWait(el, 15_000)
        await sleep(1200)
      }
      const value = await evalGuest(el, consoleDumpFn, {
        level: args.level || 'warn',
        limit: Number(args.limit) || 100,
        clear: args.clear === true,
      })
      return { tabId, ...value }
    }

    async function networkCommand(ctx, args) {
      const { el, tabId } = await resolveGuest(ctx, args.tabId)
      await waitForLoad(el)
      if (args.deep === true) {
        state.deepTabs.add(tabId)
        try {
          await evalGuest(el, networkHookFn, { max: 300 })
        } catch { /* hook install is best-effort */ }
      }
      if (args.captureAfterReload === true) {
        await reloadAndWait(el, 15_000)
        await sleep(1500)
      }
      if (args.deep === true) {
        const value = await evalGuest(el, networkDumpFn, { limit: 1000, clear: args.clear === true })
        const filter = typeof args.filter === 'string' && args.filter !== '' ? args.filter : undefined
        const entries = Array.isArray(value.entries) ? value.entries : []
        const filtered = filter === undefined ? entries : entries.filter(entry => entry.url.includes(filter))
        return { tabId, source: 'hooks', ...value, entries: filtered.slice(-(Number(args.limit) || 100)) }
      }
      const value = await evalGuest(el, performanceFn, null)
      const filter = typeof args.filter === 'string' && args.filter !== '' ? args.filter : undefined
      let entries = Array.isArray(value.entries) ? value.entries : []
      if (filter !== undefined) entries = entries.filter(entry => entry.url.includes(filter))
      return {
        tabId,
        source: 'performance',
        entries: entries.slice(-(Number(args.limit) || 100)),
        dropped: 0,
        note: 'Resource Timing: headers and bodies are unavailable, and cross-origin status may be 0.',
      }
    }

    /**
     * Report client state without touching a session's tabs.
     * Read-only and metadata only: no page text, no navigation, no mutation. It exists so a caller
     * can tell why a browser command is refused (wrong session, no guest, window not painting).
     */
    async function diagnosticsCommand(ctx, args) {
      const mounted = mountedSession(ctx)
      const active = activeTabId(ctx)
      const tabs = openTabs(ctx).filter(tab => tab.kind === 'browser')
      const el = typeof active === 'string' ? guestOf(active) : null
      const painting = el === null ? undefined : await guestPainting(el)
      if (args?.probeKeepAwake === true) ensureKeepAwake()
      let capture
      if (args?.probeCapture === true) {
        const keepAwake = state.keepAwake ?? ensureKeepAwake()
        if (keepAwake === undefined || keepAwake === null) {
          capture = { ok: false, code: 'NO_GUEST', message: 'the runtime refused to create the keep-awake guest' }
        } else {
          const started = Date.now()
          try {
            const image = await withTimeout(keepAwake.capturePage(), 3_000, 'NOT_VISIBLE', 'the keep-awake guest did not answer capturePage in 3 s')
            const size = image.getSize()
            capture = { ok: true, ms: Date.now() - started, width: size.width, height: size.height }
          } catch (error) {
            capture = { ok: false, ms: Date.now() - started, code: String(error?.code ?? 'CLIENT_ERROR'), message: String(error?.message ?? error) }
          }
        }
      }
      return {
        clientId: state.clientId,
        epoch: state.epoch,
        sessionId: mounted ?? null,
        visibility: document.visibilityState,
        keepAwake: keepAwakeActive(),
        keepAwakeRequested: state.screenshotKeepAwake !== false,
        keepAwakeGuestId: guestIdOf(state.keepAwake),
        ...(capture === undefined ? {} : { capture }),
        activeTabId: active ?? null,
        guestMounted: el !== null,
        painting: painting ?? null,
        tabs: tabs.map(tab => ({ tabId: tab.tabId, sessionId: tab.sessionId })),
        allowedHosts: Array.isArray(state.allowedHosts) ? state.allowedHosts.length : 0,
        webviewApi: state.capabilities.webviewApi === true,
      }
    }

    async function dispatch(ctx, command) {
      if (command.policy !== null && typeof command.policy === 'object') {
        if (Array.isArray(command.policy.allowedHosts)) state.allowedHosts = command.policy.allowedHosts
        if (typeof command.policy.screenshotKeepAwake === 'boolean') state.screenshotKeepAwake = command.policy.screenshotKeepAwake
      }
      // Diagnostics answer for the client as a whole, not for one session's tabs: they report
      // metadata only and must stay readable while the session is off screen.
      if (command.tool !== 'diagnostics') {
        if (typeof command.sessionId === 'string' && command.sessionId !== '') {
          // A short switch to another session or workspace is the normal case, not a mistake: the
          // sidebar unmounts, then remounts and recreates the guest the moment this session comes
          // back. Wait for it instead of failing a turn the user is about to fix by returning.
          if (mountedSession(ctx) !== command.sessionId) {
            const deadline = Date.now() + SESSION_WAIT_MS
            while (Date.now() < deadline && mountedSession(ctx) !== command.sessionId) await sleep(250)
          }
          const mounted = mountedSession(ctx)
          if (mounted === undefined) {
            throw fail('SESSION_MISMATCH', `no session is on screen in DSH Desktop, so the sidebar has no surface for ${shortSession(command.sessionId)}; select that session in the desktop window and retry`)
          }
          if (command.sessionId !== mounted) {
            throw fail('SESSION_MISMATCH', `this session (${shortSession(command.sessionId)}) is not the one on screen (${shortSession(mounted)}) after waiting ${Math.round(SESSION_WAIT_MS / 1000)} s, and a sidebar tab only exists for the session on screen; switch the DSH Desktop window to this session and retry`)
          }
        }
      }
      switch (command.tool) {
        case 'diagnostics': return await diagnosticsCommand(ctx, command.args ?? {})
        case 'open': return await openCommand(ctx, command.args)
        case 'tabs': return await tabsCommand(ctx, command.args)
        case 'snapshot': return await snapshotCommand(ctx, command.args)
        case 'click': return await clickCommand(ctx, command.args)
        case 'type': return await typeCommand(ctx, command.args)
        case 'select': return await selectCommand(ctx, command.args)
        case 'press': return await pressCommand(ctx, command.args)
        case 'scroll': return await scrollCommand(ctx, command.args)
        case 'wait': return await waitCommand(ctx, command.args)
        case 'upload': return await uploadCommand(ctx, command.args)
        case 'screenshot': return await screenshotCommand(ctx, command.args)
        case 'console': return await consoleCommand(ctx, command.args)
        case 'network': return await networkCommand(ctx, command.args)
        default: throw fail('UNKNOWN_COMMAND', `unknown browser command: ${command.tool}`)
      }
    }

    function remember(commandId, result) {
      state.recent.set(commandId, result)
      if (state.recent.size > 64) {
        const first = state.recent.keys().next().value
        if (first !== undefined) state.recent.delete(first)
      }
    }

    async function handle(ctx, command) {
      const cached = state.recent.get(command.commandId)
      if (cached !== undefined) return cached
      let result
      try {
        const value = await dispatch(ctx, command)
        result = { ok: true, value }
      } catch (error) {
        result = {
          ok: false,
          error: {
            code: typeof error?.code === 'string' ? error.code : 'CLIENT_ERROR',
            message: String(error?.message ?? error),
          },
        }
      }
      remember(command.commandId, result)
      return result
    }

    async function postResult(commandId, result) {
      const body = JSON.stringify({
        clientId: state.clientId,
        epoch: state.epoch,
        commandId,
        ok: result.ok,
        value: result.value,
        error: result.error,
      })
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const response = await fetch(RESULT_ROUTE, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body,
            signal: fetchSignal(15_000),
          })
          if (response.ok) return
        } catch { /* retry */ }
        await sleep(300 * (attempt + 1))
      }
    }

    async function loop(ctx) {
      let backoff = 250
      while (state.disposed === false) {
        try {
          const response = await fetch(POLL_ROUTE, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              clientId: state.clientId,
              epoch: state.epoch,
              sessionId: mountedSession(ctx),
              capabilities: state.capabilities,
              waitMs: 20_000,
            }),
            signal: fetchSignal(35_000),
          })
          if (!response.ok) throw new Error(`poll HTTP ${response.status}`)
          const message = await response.json()
          backoff = 250
          if (message.kind === 'stale') {
            state.epoch += 1
            continue
          }
          if (message.kind === 'command') {
            let result
            try {
              result = await withTimeout(handle(ctx, message.command), 25_000, 'TIMEOUT', 'the command exceeded its deadline')
            } catch (error) {
              result = {
                ok: false,
                error: {
                  code: typeof error?.code === 'string' ? error.code : 'TIMEOUT',
                  message: String(error?.message ?? error),
                },
              }
            }
            await postResult(message.command.commandId, result)
          }
        } catch (error) {
          if (state.disposed) return
          await sleep(backoff)
          backoff = Math.min(5000, backoff * 2)
        }
      }
    }

    return {
      inject: ['sidebarRight'],
      apply(ctx) {
        state.ctx = ctx
        ctx.effect(() => {
          state.disposed = false
          state.controller = new AbortController()
          void loop(ctx)
          return () => {
            state.disposed = true
            state.controller.abort()
          }
        })
      },
    }
  },
})
