// The HTTP handler: a Node (req, res) function that the Vercel function exports and server.js
// serves on a port. Stateless Streamable HTTP: every POST gets a fresh MCP server and transport,
// no session id is made or asked for, and GET and DELETE answer 405 (there is no stream to open
// and no session to end). Answers are JSON, not an event stream.
//
// Sign-in (src/auth.js) is on only when the server holds its machine credential for id.pincast.fm.
// Then a tools/call of a signed-in tool needs a Bearer token with that tool's permission, any token
// sent is checked in full, and createMetadataHandler answers the protected resource metadata. Off,
// nothing below reads an Authorization header.
//
// What it logs, through options.log only: the method, the path without its query string, the
// status and the time taken. Never a header, a body, a token, a tool argument or an error's text.
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { DEFAULT_BASE_URL, KEY_HEADER } from '@pincast/api'
import { AuthError, OFFLINE_ACCESS, challenge, createUpstream, createVerifier, metadataDocument, signInSettings } from './auth.js'
import { SIGNED_IN_TOOLS, createMcpServer } from './tools.js'

const LOCAL_HOSTS = ['127.0.0.1', 'localhost', '[::1]']
const MAX_BODY = 256 * 1024

// CORS, so an MCP client running in a web page can call the server. Any origin: the server sets
// no cookie and holds no key, so a page can only send a test key or a token it already has.
// OPTIONS answers the browser's preflight with 204.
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

// options.signIn: false turns sign-in off whatever the environment says; an object gives settings
// (see signInSettings); left out, the environment decides.
const settingsOf = (options) => (options.signIn === false ? null : signInSettings(options.signIn || {}, options.env))

// What the SDK's transport checks before it reads a body, repeated here because with sign-in on this
// handler reads the body first (to see which tool is called). A request failing these is left to the
// transport, which refuses it (406 or 415) before any tool runs.
const acceptsBoth = (req) => {
  const a = req.headers.accept
  return typeof a === 'string' && a.includes('application/json') && a.includes('text/event-stream')
}
const isJson = (req) => String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase() === 'application/json'

async function readBody(req) {
  if (Number(req.headers['content-length']) > MAX_BODY) return { tooLarge: true }
  const chunks = []
  let n = 0
  for await (const chunk of req) {
    n += chunk.length
    if (n > MAX_BODY) return { tooLarge: true }
    chunks.push(chunk)
  }
  return { tooLarge: false, text: Buffer.concat(chunks).toString('utf8') }
}

// The permissions a request's tools/call messages need, one entry each
function permissionsFor(body) {
  const messages = Array.isArray(body) ? body : [body]
  const needed = new Set()
  for (const m of messages) {
    const name = m && typeof m === 'object' && m.method === 'tools/call' ? m.params?.name : null
    if (typeof name === 'string' && Object.hasOwn(SIGNED_IN_TOOLS, name)) needed.add(SIGNED_IN_TOOLS[name])
  }
  return [...needed]
}

function refuseAuth(res, settings, e) {
  if (e.status === 503) return rpcError(res, 503, -32000, e.message, { 'retry-after': String(e.retryAfter) })
  const header = challenge(settings, { error: e.error, description: e.message, scope: e.scope })
  return rpcError(res, e.status, -32000, e.message, { 'www-authenticate': header })
}

// options: baseUrl (default apiBase()), fetch (for every outside call), log (a function given one
// line per request), allowedHosts (Host header names to accept; server.js sets the local ones),
// signIn (above), developerApi (where /developer/apps is; default baseUrl), now (for the tests).
export function createHandler(options = {}) {
  const baseUrl = apiBase(options.baseUrl)
  const log = typeof options.log === 'function' ? options.log : null
  const allowedHosts = options.allowedHosts || null
  const headerName = KEY_HEADER.toLowerCase()
  const settings = settingsOf(options)
  const tools = { fetch: options.fetch, now: options.now }
  const verifier = settings ? createVerifier(settings, tools) : null
  const upstream = settings
    ? { ...createUpstream(settings, tools), api: apiBase(options.developerApi ?? baseUrl) }
    : null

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

    // On Vercel the body arrives parsed as req.body; on plain Node the transport reads it, or with
    // sign-in on this handler does.
    let parsed
    try { parsed = req.body } catch { return rpcError(res, 400, -32700, 'Parse error: the body is not JSON.') }

    let signedIn = null
    if (settings && (parsed !== undefined || (acceptsBoth(req) && isJson(req)))) {
      if (parsed === undefined) {
        const read = await readBody(req)
        if (read.tooLarge) return rpcError(res, 413, -32000, `Payload Too Large: Request body must not exceed ${MAX_BODY} bytes`)
        try { parsed = JSON.parse(read.text) } catch { return rpcError(res, 400, -32700, 'Parse error: Invalid JSON') }
      }
      const needed = permissionsFor(parsed)
      const auth = req.headers.authorization
      if (auth != null) {
        const m = /^bearer +(\S+) *$/i.exec(String(auth))
        try {
          if (!m) throw new AuthError(401, 'invalid_token', 'Send the access token as Authorization: Bearer and the token.')
          signedIn = await verifier.check(m[1])
        } catch (e) {
          if (!(e instanceof AuthError)) return rpcError(res, 500, -32603, 'Internal error.')
          return refuseAuth(res, settings, e)
        }
      }
      if (needed.length) {
        const scope = needed.join(' ')
        // The sign-in the challenge starts also asks for offline_access, so it brings a refresh token.
        const ask = [...needed, OFFLINE_ACCESS].join(' ')
        if (!signedIn) {
          return refuseAuth(res, settings, new AuthError(401, null, 'This tool needs you signed in with your Pincast account. Your MCP client signs you in at id.pincast.fm when it reads this answer, then sends the call again.', { scope: ask }))
        }
        if (!needed.every((s) => signedIn.scopes.has(s))) {
          return refuseAuth(res, settings, new AuthError(403, 'insufficient_scope', `This tool needs the ${scope} permission, and your sign-in did not grant it. Sign in again and allow it.`, { scope: ask }))
        }
      }
    }

    const header = req.headers[headerName]
    const server = createMcpServer({ baseUrl, headerKey: typeof header === 'string' ? header : null, fetch: options.fetch, signedIn, upstream })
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

// The protected resource metadata document (RFC 9728), at /.well-known/oauth-protected-resource and
// /.well-known/oauth-protected-resource/mcp. With sign-in off it answers 404, as before.
export function createMetadataHandler(options = {}) {
  const settings = settingsOf(options)
  const allowedHosts = options.allowedHosts || null
  const log = typeof options.log === 'function' ? options.log : null
  const body = settings ? JSON.stringify(metadataDocument(settings), null, 2) : null
  return function metadata(req, res) {
    const started = Date.now()
    const path = String(req.url || '/').split('?')[0]
    if (log) res.on('finish', () => log(`${req.method} ${path} ${res.statusCode} ${Date.now() - started}ms`))
    if (allowedHosts && !allowedHosts.includes(hostname(req.headers.host))) {
      res.writeHead(403, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ error: 'This server answers only at its own address.' }))
    }
    res.setHeader('access-control-allow-origin', '*')
    res.setHeader('access-control-allow-methods', 'GET, OPTIONS')
    if (req.method === 'OPTIONS') { res.writeHead(204, { allow: 'GET, HEAD, OPTIONS' }); return res.end() }
    if (!body) {
      res.writeHead(404, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ error: 'Not found. This server has no sign-in switched on.' }))
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'content-type': 'application/json', allow: 'GET, HEAD, OPTIONS' })
      return res.end(JSON.stringify({ error: 'Method not allowed. Read this document with GET.' }))
    }
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'public, max-age=3600' })
    return res.end(req.method === 'HEAD' ? undefined : body)
  }
}
