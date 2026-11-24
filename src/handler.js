// The HTTP handler: a Node (req, res) function that the Vercel function exports and server.js
// serves on a port. Stateless Streamable HTTP: every POST gets a fresh MCP server and transport,
// no session id is made or asked for, and GET and DELETE answer 405 (there is no stream to open
// and no session to end). Answers are JSON, not an event stream.
//
// What it logs, through options.log only: the method, the path without its query string, the
// status and the time taken. Never a header, a body, a tool argument or an error's text.
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { DEFAULT_BASE_URL, KEY_HEADER } from '@pincast/api'
import { createMcpServer } from './tools.js'

const LOCAL_HOSTS = ['127.0.0.1', 'localhost', '[::1]']
const MAX_BODY = 256 * 1024

// CORS, so an MCP client running in a web page can call the server. Any origin: the server sets
// no cookie and holds no key, so a page can only send a test key it already has. OPTIONS answers
// the browser's preflight with 204.
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'POST, OPTIONS',
  'access-control-allow-headers': 'Content-Type, Accept, Authorization, Mcp-Protocol-Version, Mcp-Method, Mcp-Name, Mcp-Session-Id, Last-Event-ID, X-Pincast-Key',
  'access-control-expose-headers': 'Mcp-Protocol-Version, Mcp-Session-Id, WWW-Authenticate',
  'access-control-max-age': '86400',
}

// The API's base address: PINCAST_API, or the address the typed package uses. It has to use
// https, or http on this machine (for a local copy of the API, such as @pincast/api/mock).
export function apiBase(value = globalThis.process?.env?.PINCAST_API) {
  const raw = String(value || DEFAULT_BASE_URL).replace(/\/+$/, '')
  let u
  try { u = new URL(raw) } catch { throw new Error('PINCAST_API is not an address') }
  const local = LOCAL_HOSTS.includes(u.hostname)
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) throw new Error('PINCAST_API has to use https, or http on this machine')
  return raw
}

function rpcError(res, status, code, message, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers })
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null }))
}

const hostname = (host) => {
  if (typeof host !== 'string' || !host) return null
  if (host.startsWith('[')) return host.slice(0, host.indexOf(']') + 1)
  return host.split(':')[0].toLowerCase()
}

// options: baseUrl (default apiBase()), fetch (for the typed client), log (a function given one
// line per request), allowedHosts (Host header names to accept; server.js sets the local ones).
export function createHandler(options = {}) {
  const baseUrl = apiBase(options.baseUrl)
  const log = typeof options.log === 'function' ? options.log : null
  const allowedHosts = options.allowedHosts || null
  const headerName = KEY_HEADER.toLowerCase()

  return async function handler(req, res) {
    const started = Date.now()
    const path = String(req.url || '/').split('?')[0]
    if (log) res.on('finish', () => log(`${req.method} ${path} ${res.statusCode} ${Date.now() - started}ms`))

    if (allowedHosts && !allowedHosts.includes(hostname(req.headers.host))) {
      return rpcError(res, 403, -32000, 'This server answers only at its own address.')
    }
    for (const [name, value] of Object.entries(CORS)) res.setHeader(name, value)
    if (req.method === 'OPTIONS') { res.writeHead(204, { allow: 'POST, OPTIONS' }); return res.end() }
    if (req.method !== 'POST') {
      return rpcError(res, 405, -32000, 'Method not allowed. Send MCP requests as POST. This server keeps no sessions, so there is no stream to open with GET and nothing to end with DELETE.', { allow: 'POST' })
    }

    // On Vercel the body arrives parsed as req.body; on plain Node the transport reads it.
    let parsed
    try { parsed = req.body } catch { return rpcError(res, 400, -32700, 'Parse error: the body is not JSON.') }

    const header = req.headers[headerName]
    const server = createMcpServer({ baseUrl, headerKey: typeof header === 'string' ? header : null, fetch: options.fetch })
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true, maxRequestBodySize: MAX_BODY })
    res.on('close', () => { transport.close().catch(() => {}); server.close().catch(() => {}) })
    try {
      await server.connect(transport)
      await transport.handleRequest(req, res, parsed)
    } catch {
      if (!res.headersSent) rpcError(res, 500, -32603, 'Internal error.')
      else res.end()
    }
  }
}
