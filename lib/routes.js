/** Exact Fetch routes that carry commands and uploads between Host and the sidebar page. */

/** JSON response helper. */
function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/** Stable error projection for a route refusal. */
function routeError(error) {
  const code = typeof error?.code === 'string' ? error.code : 'HOST_ERROR'
  const message = typeof error?.message === 'string' ? error.message : 'host route failed'
  return json({ error: { code, message } }, 400)
}

/**
 * Register the long-poll, result, and blob routes.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context with `connection`.
 * @param {import('./bridge-core.js').BridgeCore} core - bridge state.
 * @returns {() => void} disposer.
 */
export function registerRoutes(ctx, core) {
  const disposers = [
    ctx.connection.fetch.register({
      path: '/api/sidebar-browser/poll',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        let payload
        try {
          payload = await request.json()
        } catch {
          return json({ error: { code: 'INVALID_JSON', message: 'poll body must be JSON' } }, 400)
        }
        try {
          const message = await core.poll(payload, request.signal)
          return json(message)
        } catch (error) {
          return routeError(error)
        }
      },
    }),
    ctx.connection.fetch.register({
      path: '/api/sidebar-browser/result',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        let payload
        try {
          payload = await request.json()
        } catch {
          return json({ accepted: false, reason: 'invalid-json' }, 400)
        }
        try {
          return json(core.result(payload))
        } catch (error) {
          return routeError(error)
        }
      },
    }),
    ctx.connection.fetch.register({
      path: '/api/sidebar-browser/blob',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: (request) => {
        const token = new URL(request.url).searchParams.get('token') ?? ''
        const blob = core.takeBlob(token)
        if (blob === undefined) return new Response('upload token not found', { status: 404 })
        return new Response(blob.bytes, {
          status: 200,
          headers: {
            'content-type': blob.mime || 'application/octet-stream',
            'content-length': String(blob.bytes.byteLength),
            'cache-control': 'no-store',
          },
        })
      },
    }),
  ]
  return () => {
    for (const dispose of disposers) void dispose()
  }
}
