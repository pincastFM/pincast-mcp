// Sign-in for the tools that need it (S4-M4). This server is an OAuth resource server for its own
// address, https://mcp.pincast.fm/mcp, and id.pincast.fm (Logto) is its authorization server.
//
// Sign-in is on only when the server holds its own machine credential for id.pincast.fm
// (PINCAST_MCP_CLIENT_ID and PINCAST_MCP_CLIENT_SECRET). Off, the server answers exactly as before:
// nine tools, no metadata document, and an Authorization header is never read.
//
// On:
// 1. GET /.well-known/oauth-protected-resource (and .../mcp) answers the protected resource metadata
//    (RFC 9728): this server's address, id.pincast.fm as its one authorization server, apps:read and
//    offline_access. offline_access is what makes id.pincast.fm issue a refresh token, so an MCP client
//    renews the hour-long access token on its own instead of asking the person to sign in each hour.
// 2. A request with no Authorization header works for every tool that takes no sign-in. A tools/call
//    of a signed-in tool without one answers 401 with WWW-Authenticate naming the metadata document
//    and the permission plus offline_access, which is what starts an MCP client's sign-in. MCP clients
//    take the challenge's scope before the metadata's, so both carry offline_access.
// 3. Any Bearer token sent is checked in full, whatever the request: signature by a key id.pincast.fm
//    lists, alg ES256/384/512 or RS256/384/512, typ at+jwt (RFC 9068), iss exactly the issuer, aud
//    holding this server's address exactly, exp not passed and iat and nbf not ahead (60 s leeway),
//    sub, client_id. A failed check answers 401 invalid_token. A token without the permission a tool
//    needs answers 403 insufficient_scope.
// 4. The token is never sent anywhere. To read a person's own apps, the server asks id.pincast.fm for
//    a token of its own (client credentials, for https://api.pincast.fm/v1/developer) and names the
//    person in the Pincast-On-Behalf-Of header. NYID takes that header from this one client only.
//    MCP authorization spec, Token Handling: "MCP servers MUST NOT accept or transit any other tokens";
//    Security Considerations: the token at an upstream API "is a separate token, issued by the
//    upstream authorization server".
//
// The checker imports node:crypto only. Nothing here logs a token, a key or a secret.
import { createPublicKey, verify } from 'node:crypto'

export const ISSUER = 'https://id.pincast.fm/oidc'
export const RESOURCE = 'https://mcp.pincast.fm/mcp'
export const DEVELOPER_RESOURCE = 'https://api.pincast.fm/v1/developer'
export const APPS_READ = 'apps:read'
// An OIDC scope, never in an access token: it only asks id.pincast.fm for a refresh token (H885).
export const OFFLINE_ACCESS = 'offline_access'
export const SCOPES_SUPPORTED = [APPS_READ, OFFLINE_ACCESS]
export const ON_BEHALF_HEADER = 'Pincast-On-Behalf-Of'
export const METADATA_PATHS = ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']

const TOKEN_MAX = 8192
const LEEWAY_S = 60
const JWKS_KEEP_MS = 10 * 60_000
const JWKS_REFETCH_MS = 60_000
const JWKS_FAIL_WAIT_MS = 30_000
const JWKS_TIMEOUT_MS = 3000
const UPSTREAM_TIMEOUT_MS = 5000
export const RETRY_S = 30

const LOCAL_HOSTS = ['127.0.0.1', 'localhost', '[::1]']
const B64URL_RE = /^[A-Za-z0-9_-]+$/
const ALGS = {
  ES256: { hash: 'sha256', kty: 'EC', crv: 'P-256', sigLen: 64 },
  ES384: { hash: 'sha384', kty: 'EC', crv: 'P-384', sigLen: 96 },
  ES512: { hash: 'sha512', kty: 'EC', crv: 'P-521', sigLen: 132 },
  RS256: { hash: 'sha256', kty: 'RSA' },
  RS384: { hash: 'sha384', kty: 'RSA' },
  RS512: { hash: 'sha512', kty: 'RSA' },
}
const RSA_MIN_BITS = 2048

// An address the server may call: https, or http on this machine (a local test issuer).
function address(value, name) {
  let u
  try { u = new URL(String(value)) } catch { throw new Error(`${name} is not an address`) }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOCAL_HOSTS.includes(u.hostname))) {
    throw new Error(`${name} has to use https, or http on this machine`)
  }
  return String(value).replace(/\/+$/, '')
}

// The sign-in settings, or null when sign-in is off. options win over the environment. The issuer is
// the iss every token must carry; jwksUri and tokenEndpoint default to Logto's addresses under it.
export function signInSettings(options = {}, env = globalThis.process?.env || {}) {
  const clientId = options.clientId ?? env.PINCAST_MCP_CLIENT_ID ?? ''
  const clientSecret = options.clientSecret ?? env.PINCAST_MCP_CLIENT_SECRET ?? ''
  if (!clientId || !clientSecret) return null
  const issuer = address(options.issuer ?? env.PINCAST_ISSUER ?? ISSUER, 'PINCAST_ISSUER')
  const resource = String(options.resource ?? env.PINCAST_MCP_RESOURCE ?? RESOURCE)
  address(resource, 'PINCAST_MCP_RESOURCE')
  return {
    issuer,
    resource,
    jwksUri: address(options.jwksUri ?? `${issuer}/jwks`, 'jwksUri'),
    tokenEndpoint: address(options.tokenEndpoint ?? `${issuer}/token`, 'tokenEndpoint'),
    developerResource: String(options.developerResource ?? DEVELOPER_RESOURCE),
    clientId: String(clientId),
    clientSecret: String(clientSecret),
  }
}

// Where the metadata document is: RFC 9728's well-known path with the resource's path inserted.
export function metadataUrl(resource) {
  const u = new URL(resource)
  const path = u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, '')
  return `${u.origin}/.well-known/oauth-protected-resource${path}`
}

// The protected resource metadata document (RFC 9728 section 2)
export function metadataDocument(settings) {
  return {
    resource: settings.resource,
    authorization_servers: [settings.issuer],
    scopes_supported: SCOPES_SUPPORTED,
    bearer_methods_supported: ['header'],
    resource_name: 'Pincast',
    resource_documentation: 'https://docs.pincast.fm',
  }
}

// A refusal of a token: the HTTP status, the RFC 6750 error, a description (never the token), and
// for 503 the seconds to wait.
export class AuthError extends Error {
  constructor(status, error, description, { scope = null, retryAfter = null } = {}) {
    super(description)
    Object.assign(this, { status, error, scope, retryAfter })
  }
}

const invalid = (why) => new AuthError(401, 'invalid_token', `The access token is not valid: ${why}.`)
const unavailable = () => new AuthError(503, 'temporarily_unavailable',
  `This server cannot reach id.pincast.fm to check the token. Send the request again in ${RETRY_S} seconds.`, { retryAfter: RETRY_S })

// One WWW-Authenticate value. Descriptions hold no quote or backslash.
export function challenge(settings, { error = null, description = null, scope = null } = {}) {
  const parts = []
  if (error) parts.push(`error="${error}"`)
  if (description) parts.push(`error_description="${description.replace(/["\\]/g, '')}"`)
  if (scope) parts.push(`scope="${scope}"`)
  parts.push(`resource_metadata="${metadataUrl(settings.resource)}"`)
  return `Bearer ${parts.join(', ')}`
}

const part = (s) => {
  try {
    const v = JSON.parse(Buffer.from(s, 'base64url').toString('utf8'))
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null
  } catch {
    return null
  }
}

async function fetchJson(fetchImpl, url, init = {}) {
  const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(init.timeoutMs ?? JWKS_TIMEOUT_MS), redirect: 'error' })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

// The checker for tokens sent to this server. Keeps the issuer's keys 10 minutes; an unknown kid
// fetches them again at most once a minute; a failed fetch keeps the last good copy and waits 30 s.
export function createVerifier(settings, { fetch: fetchImpl = globalThis.fetch, now = () => Date.now() } = {}) {
  const jwks = { keys: null, fetchedAt: 0, triedAt: -Infinity, failed: false, inFlight: null }

  function readJwks(doc) {
    if (!doc || !Array.isArray(doc.keys)) throw new Error('JWKS has no keys')
    const keys = new Map()
    for (const jwk of doc.keys) {
      if (!jwk || typeof jwk.kid !== 'string' || keys.has(jwk.kid)) continue
      if (jwk.use != null && jwk.use !== 'sig') continue
      try {
        const { kty, crv, n, e, x, y } = jwk
        const key = createPublicKey({ key: kty === 'EC' ? { kty, crv, x, y } : { kty, n, e }, format: 'jwk' })
        keys.set(jwk.kid, { key, kty: jwk.kty, crv: jwk.crv, alg: jwk.alg })
      } catch {
        // a key Node cannot read signs nothing this server accepts
      }
    }
    return keys
  }

  function refresh() {
    if (!jwks.inFlight) {
      jwks.inFlight = (async () => {
        jwks.triedAt = now()
        try {
          const keys = readJwks(await fetchJson(fetchImpl, settings.jwksUri, { headers: { accept: 'application/json' } }))
          Object.assign(jwks, { keys, fetchedAt: now(), failed: false })
        } catch {
          jwks.failed = true
        } finally {
          jwks.inFlight = null
        }
      })()
    }
    return jwks.inFlight
  }

  async function keyFor(kid) {
    const t = now()
    const stale = !jwks.keys || t - jwks.fetchedAt >= JWKS_KEEP_MS
    let fetched = false
    if (stale && (!jwks.failed || t - jwks.triedAt >= JWKS_FAIL_WAIT_MS)) {
      await refresh()
      fetched = true
    }
    if (!jwks.keys) throw unavailable()
    if (jwks.keys.has(kid)) return jwks.keys.get(kid)
    const left = jwks.triedAt + JWKS_REFETCH_MS - now()
    if (left > 0) {
      if (jwks.failed) throw unavailable()
      if (fetched) return null
      // It may be a key made since the last fetch: the next fetch is allowed in `left` ms.
      const s = Math.ceil(left / 1000)
      throw new AuthError(503, 'temporarily_unavailable', `The token names a key this server has not seen; it checks id.pincast.fm's keys again in ${s} seconds. Send the request again then.`, { retryAfter: s })
    }
    await refresh()
    if (jwks.failed) throw unavailable()
    return jwks.keys.get(kid) || null
  }

  // Answers { person, clientId, scopes: Set }, or throws AuthError.
  async function check(token) {
    if (typeof token !== 'string' || !token.length || token.length > TOKEN_MAX) throw invalid(`a JWT of ${TOKEN_MAX} characters at most`)
    const parts = token.split('.')
    if (parts.length !== 3 || !parts.every((p) => B64URL_RE.test(p))) throw invalid('a JWT is three base64url parts')
    const header = part(parts[0])
    const claims = part(parts[1])
    if (!header || !claims) throw invalid('its header and claims must be JSON objects')
    const alg = Object.hasOwn(ALGS, header.alg) ? ALGS[header.alg] : null
    if (!alg) throw invalid('signed with ES256, ES384, ES512, RS256, RS384 or RS512')
    if (header.crit != null) throw invalid('no crit header')
    if (typeof header.typ !== 'string' || header.typ.toLowerCase().replace(/^application\//, '') !== 'at+jwt') {
      throw invalid('an access token (typ at+jwt), not an ID token')
    }
    if (typeof header.kid !== 'string' || !header.kid) throw invalid('its header names the key in kid')

    const found = await keyFor(header.kid)
    if (!found) throw invalid('signed by a key id.pincast.fm does not list')
    if (found.kty !== alg.kty || (alg.crv && found.crv !== alg.crv) || (found.alg != null && found.alg !== header.alg)) {
      throw invalid('its alg must match its key')
    }
    if (alg.kty === 'RSA' && found.key.asymmetricKeyDetails?.modulusLength < RSA_MIN_BITS) throw invalid('an RSA key of 2048 bits or more')
    const sig = Buffer.from(parts[2], 'base64url')
    let good = false
    if (!alg.sigLen || sig.length === alg.sigLen) {
      try {
        good = verify(alg.hash, Buffer.from(`${parts[0]}.${parts[1]}`),
          alg.kty === 'EC' ? { key: found.key, dsaEncoding: 'ieee-p1363' } : found.key, sig)
      } catch {
        good = false
      }
    }
    if (!good) throw invalid('its signature does not match')

    if (claims.iss !== settings.issuer) throw invalid(`issued by ${settings.issuer}`)
    const aud = typeof claims.aud === 'string' ? [claims.aud] : claims.aud
    if (!Array.isArray(aud) || !aud.includes(settings.resource)) throw invalid(`made for ${settings.resource}`)
    const nowS = now() / 1000
    if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp)) throw invalid('it carries exp')
    if (claims.exp + LEEWAY_S <= nowS) throw new AuthError(401, 'invalid_token', 'The access token expired. Sign in again, or refresh it.')
    if (typeof claims.iat !== 'number' || !Number.isFinite(claims.iat) || claims.iat > nowS + LEEWAY_S) throw invalid('its iat is a time no later than now')
    if (claims.nbf != null && (typeof claims.nbf !== 'number' || claims.nbf > nowS + LEEWAY_S)) throw invalid('its nbf is a time no later than now')
    if (typeof claims.sub !== 'string' || !claims.sub.length || claims.sub.length > 255 || /[\s\x00-\x1f\x7f]/.test(claims.sub)) {
      throw invalid('its sub is the person\'s id')
    }
    if (typeof claims.client_id !== 'string' || !claims.client_id) throw invalid('it names its client in client_id')
    if (claims.scope != null && typeof claims.scope !== 'string') throw invalid('its scope is a string')
    const scopes = new Set(String(claims.scope ?? '').split(' ').filter(Boolean))
    return { person: claims.sub, clientId: claims.client_id, scopes }
  }

  return { check }
}

// This server's own token for NYID's developer API: client credentials at id.pincast.fm, the
// developer API as the resource, apps:read. Kept until a minute before it ends; drop() forgets it.
export function createUpstream(settings, { fetch: fetchImpl = globalThis.fetch, now = () => Date.now() } = {}) {
  let held = null
  let inFlight = null
  const basic = Buffer.from(`${encodeURIComponent(settings.clientId)}:${encodeURIComponent(settings.clientSecret)}`).toString('base64')

  async function fetchToken() {
    const body = new URLSearchParams({ grant_type: 'client_credentials', resource: settings.developerResource, scope: APPS_READ })
    const res = await fetchImpl(settings.tokenEndpoint, {
      method: 'POST',
      headers: { authorization: `Basic ${basic}`, 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: body.toString(),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      redirect: 'error',
    })
    let data = null
    try { data = await res.json() } catch { data = null }
    if (!res.ok || typeof data?.access_token !== 'string' || !data.access_token) {
      const e = new Error('no token')
      e.status = res.status
      e.oauthError = typeof data?.error === 'string' ? data.error : null
      throw e
    }
    const seconds = Number.isFinite(data.expires_in) ? data.expires_in : 300
    return { value: data.access_token, until: now() + Math.max(0, seconds - 60) * 1000 }
  }

  return {
    async token() {
      if (held && now() < held.until) return held.value
      if (!inFlight) inFlight = fetchToken().finally(() => { inFlight = null })
      held = await inFlight
      return held.value
    },
    drop() { held = null },
  }
}
