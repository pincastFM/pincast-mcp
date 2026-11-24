// A stand-in for id.pincast.fm and for NYID's developer API, both on 127.0.0.1, for the sign-in tests.
// The keys are made for each run; every id and secret here is made up. Tokens carry the issuer
// https://id.pincast.fm/oidc as their iss, as Logto's do, while the keys and the token endpoint are
// served locally, so nothing leaves this machine.
import { createServer } from 'node:http'
import { generateKeyPairSync, randomUUID, sign, verify } from 'node:crypto'

export const ISSUER_CLAIM = 'https://id.pincast.fm/oidc'
export const MCP_RESOURCE = 'https://mcp.pincast.fm/mcp'
export const DEV_RESOURCE = 'https://api.pincast.fm/v1/developer'
export const MCP_CLIENT = Object.freeze({ id: 'mcpmachine0001', secret: 'made-up-machine-secret-for-tests-0001' })
export const CLAUDE_CODE = 'https://claude.ai/oauth/claude-code-client-metadata'
export const ANA = 'person-ana'
export const BEN = 'person-ben'

const app = (id, name, extra = {}) => ({
  id, name, homeUrl: null, state: 'claimed', createdAt: '2026-11-20T15:00:00.000Z', claimedAt: '2026-11-20T15:05:00.000Z', expiresAt: null, live: null, ...extra,
})
export const APPS = Object.freeze({
  [ANA]: [
    app('test-anaapps002', 'Ana Live Walk', { state: 'live', live: { id: 'analivewalk', listed: true, reviewState: 'approved', reviewRequestedAt: '2026-11-21T10:00:00.000Z', reviewedAt: '2026-11-21T12:00:00.000Z', reviewNote: null } }),
    app('test-anaapps001', 'Ana Trees'),
  ],
  [BEN]: [app('test-benapps001', 'Ben Lanterns')],
})

const b64 = (v) => Buffer.from(JSON.stringify(v)).toString('base64url')
const HASH = { ES256: 'sha256', ES384: 'sha384', ES512: 'sha512' }

export function keyPair(kid = 'run-key-1', curve = 'P-384', alg = 'ES384') {
  const pair = generateKeyPairSync('ec', { namedCurve: curve })
  return { ...pair, kid, alg, jwk: { ...pair.publicKey.export({ format: 'jwk' }), kid, use: 'sig', alg } }
}

export function signJwt(claims, { pair, alg = pair.alg, typ = 'at+jwt', kid = pair.kid } = {}) {
  const head = { alg, kid }
  if (typ != null) head.typ = typ
  const h = b64(head)
  const p = b64(claims)
  const sig = sign(HASH[alg] || 'sha384', Buffer.from(`${h}.${p}`), { key: pair.privateKey, dsaEncoding: 'ieee-p1363' })
  return `${h}.${p}.${sig.toString('base64url')}`
}

const readForm = async (req) => {
  const chunks = []
  for await (const c of req) chunks.push(c)
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'))
}
const json = (res, status, body, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body)) }
const listen = (server) => new Promise((done) => server.listen(0, '127.0.0.1', () => done(server.address().port)))
const closer = (server) => () => new Promise((done) => { server.closeAllConnections?.(); server.close(() => done()) })

// id.pincast.fm: GET /oidc/jwks and POST /oidc/token (client credentials for the MCP server's own
// machine app only). state records what was asked; jwksDown makes the keys unreachable.
export async function startIssuer({ pair = keyPair(), client = MCP_CLIENT, tokenSeconds = 3600 } = {}) {
  const state = { jwksCalls: 0, tokenCalls: [], issued: [], jwksDown: false, keys: [pair.jwk] }
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://local').pathname
    if (req.method === 'GET' && path === '/oidc/jwks') {
      state.jwksCalls++
      if (state.jwksDown) return json(res, 503, { error: 'down' })
      return json(res, 200, { keys: state.keys })
    }
    if (req.method === 'POST' && path === '/oidc/token') {
      const form = await readForm(req)
      const call = { authorization: req.headers.authorization ?? null, form: Object.fromEntries(form) }
      state.tokenCalls.push(call)
      const basic = `Basic ${Buffer.from(`${client.id}:${client.secret}`).toString('base64')}`
      if (req.headers.authorization !== basic) return json(res, 401, { error: 'invalid_client' })
      if (form.get('grant_type') !== 'client_credentials') return json(res, 400, { error: 'unsupported_grant_type' })
      if (form.get('resource') !== DEV_RESOURCE) return json(res, 400, { error: 'invalid_target' })
      const iat = Math.floor(Date.now() / 1000)
      const scope = (form.get('scope') || '').split(' ').filter((s) => s === 'apps:read').join(' ')
      const token = signJwt({ iss: ISSUER_CLAIM, sub: client.id, client_id: client.id, aud: DEV_RESOURCE, scope, iat, exp: iat + tokenSeconds, jti: randomUUID() }, { pair })
      state.issued.push(token)
      return json(res, 200, { access_token: token, expires_in: tokenSeconds, token_type: 'Bearer', scope })
    }
    return json(res, 404, { error: 'not found' })
  })
  const port = await listen(server)
  const base = `http://127.0.0.1:${port}/oidc`
  return {
    pair, state,
    jwksUri: `${base}/jwks`,
    tokenEndpoint: `${base}/token`,
    // A person's access token for this MCP server, as Logto would make it for Claude Code
    personToken({ sub = ANA, aud = MCP_RESOURCE, iss = ISSUER_CLAIM, scope = 'apps:read', clientId = CLAUDE_CODE, exp, iat, typ = 'at+jwt', signer = pair, extra = {} } = {}) {
      const now = Math.floor(Date.now() / 1000)
      const claims = { iss, sub, aud, client_id: clientId, scope, iat: iat ?? now - 5, exp: exp ?? now + 3600, jti: randomUUID(), ...extra }
      if (scope == null) delete claims.scope
      return signJwt(claims, { pair: signer, typ })
    },
    close: closer(server),
  }
}

// NYID's GET /v1/developer/apps, stood in for: it takes only the MCP server's machine token for the
// developer API and the person in Pincast-On-Behalf-Of, as the real route does (tested in NYID), and
// answers that person's apps in the real route's shape. requests records every header it was sent.
export async function startDeveloperApi({ issuer, client = MCP_CLIENT, apps = APPS } = {}) {
  const state = { requests: [], refuseNext: 0 }
  const refuse = (res, status, code, message) => json(res, status, { statusCode: status, message, data: { code, fix: 'made-up fix' } })
  const server = createServer((req, res) => {
    state.requests.push({ method: req.method, url: req.url, headers: { ...req.headers } })
    if (req.method !== 'GET' || new URL(req.url, 'http://local').pathname !== '/v1/developer/apps') return refuse(res, 404, 'not_found', 'Not found')
    if (state.refuseNext > 0) { state.refuseNext--; return refuse(res, 401, 'session_expired', 'Session expired') }
    const m = /^Bearer (\S+)$/.exec(req.headers.authorization || '')
    if (!m) return refuse(res, 401, 'session_missing', 'Sign-in required')
    const [h, p, s] = m[1].split('.')
    let claims
    try {
      const good = verify('sha384', Buffer.from(`${h}.${p}`), { key: issuer.pair.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url'))
      claims = good ? JSON.parse(Buffer.from(p, 'base64url').toString('utf8')) : null
    } catch { claims = null }
    if (!claims || claims.iss !== ISSUER_CLAIM || claims.aud !== DEV_RESOURCE || claims.exp * 1000 < Date.now()) return refuse(res, 401, 'session_invalid', 'Session invalid')
    if (claims.client_id !== client.id || claims.sub !== client.id) return refuse(res, 401, 'session_invalid', 'Session invalid')
    if (!String(claims.scope).split(' ').includes('apps:read')) return refuse(res, 403, 'scope_missing', 'Permission missing')
    const person = req.headers['pincast-on-behalf-of']
    if (!person) return refuse(res, 400, 'person_missing', 'Person missing')
    return json(res, 200, { apps: apps[person] || [] }, { 'cache-control': 'no-store' })
  })
  const port = await listen(server)
  return { url: `http://127.0.0.1:${port}/v1`, state, close: closer(server) }
}
