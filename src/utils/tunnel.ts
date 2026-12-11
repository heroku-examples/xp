import * as http from 'http'

/** The path dyno-proxy serves the tunnel broker under. */
export const TUNNEL_PATH = '/.dyno-proxy/tunnel'

/** Route target for experiments served by the tunnel; dyno-proxy expands the variable. */
export const TUNNEL_TARGET_URL = 'http://localhost:$DYNO_PROXY_TUNNEL_PORT'

// Concurrent long-polls against the broker.
const POLLERS = 4
const MAX_BODY_BYTES = 10 * 1024 * 1024
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection', 'te', 'trailer'])

interface TunnelRequest {
  id: string
  method: string
  uri: string
  headers: Record<string, string[]>
  body: string // base64
}

interface TunnelResponse {
  status: number
  headers: Record<string, string[]>
  body: string // base64
}

export interface TunnelOptions {
  baseUrl: string // e.g. https://my-app-staging.herokuapp.com
  secret: string
  tunnel: string // names this machine's tunnel (the experiment's routeID)
  port: number // local app port
  signal: AbortSignal
  onConnected: () => void
  onRequest: (method: string, uri: string, status: number, ms: number) => void
  onWaiting: (reason: string) => void
}

/** Sends one request to the local app and returns its response. */
export function forwardToLocal(port: number, req: TunnelRequest): Promise<TunnelResponse> {
  return new Promise(resolve => {
    const headers: http.OutgoingHttpHeaders = {}
    for (const [name, values] of Object.entries(req.headers ?? {})) {
      const lower = name.toLowerCase()
      if (HOP_BY_HOP.has(lower) || lower === 'content-length' || lower === 'host') continue
      headers[lower] = values
    }

    const body = Buffer.from(req.body ?? '', 'base64')
    headers.host = `localhost:${port}`
    headers['content-length'] = body.length

    const fail = (message: string): void => resolve({
      status: 502,
      headers: {'content-type': ['text/plain']},
      body: Buffer.from(`xp:local could not reach localhost:${port}: ${message}\n`).toString('base64'),
    })

    const local = http.request({host: '127.0.0.1', port, method: req.method, path: req.uri, headers}, res => {
      const chunks: Buffer[] = []
      let size = 0
      res.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size <= MAX_BODY_BYTES) chunks.push(chunk)
      })
      res.on('end', () => {
        if (size > MAX_BODY_BYTES) return fail('response body too large')
        const out: Record<string, string[]> = {}
        for (const [name, values] of Object.entries(res.headersDistinct)) {
          if (!HOP_BY_HOP.has(name) && values) out[name] = values
        }

        resolve({status: res.statusCode ?? 502, headers: out, body: Buffer.concat(chunks).toString('base64')})
      })
      res.on('error', error => fail(error.message))
    })
    local.setTimeout(25_000, () => local.destroy(new Error('timed out')))
    local.on('error', error => fail(error.message))
    local.end(body)
  })
}

const sleep = (ms: number, signal: AbortSignal): Promise<void> => new Promise(resolve => {
  const timer = setTimeout(resolve, ms)
  signal.addEventListener('abort', () => {
    clearTimeout(timer)
    resolve()
  }, {once: true})
})

/**
 * Long-polls the staging app's tunnel broker and serves each request from the
 * local app, until the signal aborts. Failures to reach the broker (the app is
 * restarting, the proxy doesn't have the tunnel yet) are retried.
 */
export async function runTunnel(options: TunnelOptions): Promise<void> {
  const {baseUrl, secret, tunnel, port, signal} = options
  const auth = {authorization: `Bearer ${secret}`}
  let connected = false
  let lastWaiting = ''

  const waiting = (reason: string): void => {
    connected = false
    if (reason !== lastWaiting) options.onWaiting(reason)
    lastWaiting = reason
  }

  const serve = async (req: TunnelRequest): Promise<void> => {
    const started = Date.now()
    const response = await forwardToLocal(port, req)
    options.onRequest(req.method, req.uri, response.status, Date.now() - started)
    try {
      await fetch(`${baseUrl}${TUNNEL_PATH}/respond/${encodeURIComponent(req.id)}`, {
        method: 'POST',
        headers: {...auth, 'content-type': 'application/json'},
        body: JSON.stringify(response),
        signal,
      })
    } catch {
      // The broker gave up on this request already.
    }
  }

  // Several polls stay open so a burst of requests doesn't wait for a re-poll.
  const poller = async (): Promise<void> => {
    while (!signal.aborted) {
      try {
        const res = await fetch(`${baseUrl}${TUNNEL_PATH}/poll?tunnel=${encodeURIComponent(tunnel)}`, {headers: auth, signal})
        if (res.status === 401) {
          throw new Error('The tunnel secret was rejected by the app')
        }

        if (res.status === 204 || res.status === 200) {
          if (!connected) {
            connected = true
            lastWaiting = ''
            options.onConnected()
          }

          if (res.status === 200) {
            void serve(await res.json() as TunnelRequest)
          }

          continue
        }

        waiting(`the app answered ${res.status}; it may still be restarting`)
      } catch (error: any) {
        if (signal.aborted) return
        if (error.message?.includes('secret was rejected')) {
          waiting('the app rejected the tunnel secret; it may not have restarted yet')
        } else {
          waiting(`cannot reach the app (${error.cause?.code ?? error.message})`)
        }
      }

      await sleep(2000, signal)
    }
  }

  await Promise.all(Array.from({length: POLLERS}, poller))
}
