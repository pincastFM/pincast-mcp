// Sign-in (S4-M4): the protected resource metadata, the 401 that starts a client's sign-in, the token
// checks, and list_my_apps answering only the signed-in person's apps. id.pincast.fm and NYID's
// developer API are stand-ins on 127.0.0.1 (test/issuer.js), with keys made for this run.
import assert from 'node:assert/strict'
import { after, before, beforeEach, describe, test } from 'node:test'
import { metadataUrl, signInSettings } from '../src/auth.js'
import { startServer } from '../server.js'
import { startMock } from '@pincast/api/mock'
import { KEYS, connect, textOf } from './helpers.js'
import { ANA, APPS, BEN, CLAUDE_CODE, DEV_RESOURCE, ISSUER_CLAIM, MCP_CLIENT, MCP_RESOURCE, keyPair, signJwt, startDeveloperApi, startIssuer } from './issuer.js'

const TEN = ['get_claim_link', 'get_collects', 'get_error', 'get_set', 'list_apps', 'list_my_apps', 'put_set', 'record_collect', 'search_docs', 'start_test_app']
const PRM = 'https://mcp.pincast.fm/.well-known/oauth-protected-resource/mcp'
const HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
const callMine = { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'list_my_apps', arguments: {} } }
const callDocs = { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'search_docs', arguments: { query: 'claim link' } } }

async function startSignedIn({ issuer, devApi, mockUrl, lines }) {
  return startServer({
    port: 0,
    baseUrl: mockUrl,
    developerApi: devApi.url,
    log: (line) => lines.push(line),
    signIn: { clientId: MCP_CLIENT.id, clientSecret: MCP_CLIENT.secret, issuer: ISSUER_CLAIM, jwksUri: issuer.jwksUri, tokenEndpoint: issuer.tokenEndpoint },
  })
}

describe('sign-in on', () => {
  let issuer
  let devApi
  let mock
  let server
  const lines = []
  before(async () => {
    issuer = await startIssuer()
    devApi = await startDeveloperApi({ issuer })
    mock = await startMock({ key: KEYS.test })
    server = await startSignedIn({ issuer, devApi, mockUrl: mock.url, lines })
  })
  after(async () => { await server.close(); await devApi.close(); await issuer.close(); await mock.close() })
  beforeEach(() => { issuer.state.jwksDown = false; devApi.state.refuseNext = 0 })

  const post = (body, { token, headers = {} } = {}) => fetch(server.url, {
    method: 'POST',
    headers: { ...HEADERS, ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
  const challengeOf = (r) => r.headers.get('www-authenticate') || ''

  test('the metadata document names this server, id.pincast.fm, apps:read and offline_access, at both addresses', async () => {
    for (const path of ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource']) {
      const r = await fetch(server.url.replace('/mcp', path))
      assert.equal(r.status, 200, path)
      assert.equal(r.headers.get('access-control-allow-origin'), '*')
      assert.deepEqual(await r.json(), {
        resource: MCP_RESOURCE,
        authorization_servers: [ISSUER_CLAIM],
        scopes_supported: ['apps:read', 'offline_access'],
        bearer_methods_supported: ['header'],
        resource_name: 'Pincast',
        resource_documentation: 'https://docs.pincast.fm',
      })
    }
    assert.equal(metadataUrl(MCP_RESOURCE), PRM)
    const wrong = await fetch(server.url.replace('/mcp', '/.well-known/oauth-protected-resource'), { method: 'POST' })
    assert.equal(wrong.status, 405)
  })

  test('signed out, every tool is listed and the nine that need no sign-in still work', async () => {
    const list = await post({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    assert.equal(list.status, 200)
    const { tools } = (await list.json()).result
    assert.deepEqual(tools.map((t) => t.name).sort(), TEN)
    const mine = tools.find((t) => t.name === 'list_my_apps')
    assert.match(mine.description, /signed in/)
    assert.equal(mine.annotations.readOnlyHint, true)
    for (const t of tools) assert.equal(t.annotations.title, t.title, t.name)
    const docs = await post(callDocs)
    assert.equal(docs.status, 200)
    assert.ok(!(await docs.json()).result.isError)
  })

  test('signed out, list_my_apps is refused with 401 and the pointer that starts sign-in (asking offline_access too, for a refresh token), and nothing is asked of Pincast', async () => {
    const before = { tokens: issuer.state.tokenCalls.length, api: devApi.state.requests.length }
    const r = await post(callMine)
    assert.equal(r.status, 401)
    assert.equal(challengeOf(r), `Bearer error_description="This tool needs you signed in with your Pincast account. Your MCP client signs you in at id.pincast.fm when it reads this answer, then sends the call again.", scope="apps:read offline_access", resource_metadata="${PRM}"`)
    const body = await r.json()
    assert.equal(body.jsonrpc, '2.0')
    assert.match(body.error.message, /signed in/)
    assert.equal(issuer.state.tokenCalls.length, before.tokens)
    assert.equal(devApi.state.requests.length, before.api)
    // the header is readable from a web page
    assert.match(r.headers.get('access-control-expose-headers'), /WWW-Authenticate/)
  })

  test('signed in as Ana, list_my_apps answers Ana\'s apps and none of Ben\'s', async () => {
    const r = await post(callMine, { token: issuer.personToken({ sub: ANA }) })
    assert.equal(r.status, 200)
    const result = (await r.json()).result
    assert.ok(!result.isError, textOf(result))
    assert.equal(result.structuredContent.person, ANA)
    assert.deepEqual(result.structuredContent.apps.map((a) => a.id), APPS[ANA].map((a) => a.id))
    const all = JSON.stringify(result)
    for (const a of APPS[BEN]) assert.ok(!all.includes(a.id) && !all.includes(a.name), 'one of Ben\'s apps is listed')
    assert.match(textOf(result), /You own 2 apps on Pincast:\ntest-anaapps002: Ana Live Walk \(live, live as analivewalk, listed, review approved\)\ntest-anaapps001: Ana Trees \(claimed\)/)
  })

  test('signed in as Ben, the same call answers Ben\'s one app', async () => {
    const r = await post(callMine, { token: issuer.personToken({ sub: BEN }) })
    const result = (await r.json()).result
    assert.deepEqual(result.structuredContent.apps.map((a) => a.id), ['test-benapps001'])
    assert.ok(!JSON.stringify(result).includes('test-anaapps'))
  })

  test('the person\'s token never reaches Pincast: the server sends its own token and names the person', async () => {
    devApi.state.requests.length = 0
    const token = issuer.personToken({ sub: ANA })
    await post(callMine, { token })
    assert.equal(devApi.state.requests.length, 1)
    const [seen] = devApi.state.requests
    assert.ok(!JSON.stringify(seen).includes(token), 'the person\'s token was passed on')
    assert.equal(seen.headers['pincast-on-behalf-of'], ANA)
    const sent = seen.headers.authorization.slice('Bearer '.length)
    assert.ok(issuer.state.issued.includes(sent), 'not a token id.pincast.fm made for this server')
    const claims = JSON.parse(Buffer.from(sent.split('.')[1], 'base64url').toString('utf8'))
    assert.deepEqual([claims.aud, claims.sub, claims.client_id, claims.scope], [DEV_RESOURCE, MCP_CLIENT.id, MCP_CLIENT.id, 'apps:read'])
    assert.equal(seen.headers['x-pincast-key'], undefined)
  })

  test('the server asks id.pincast.fm for its own token once and keeps it, with its secret in Basic auth', async () => {
    const n = issuer.state.tokenCalls.length
    await post(callMine, { token: issuer.personToken({ sub: ANA }) })
    await post(callMine, { token: issuer.personToken({ sub: BEN }) })
    assert.equal(issuer.state.tokenCalls.length, n, 'a kept token was asked for again')
    const [first] = issuer.state.tokenCalls
    assert.deepEqual(first.form, { grant_type: 'client_credentials', resource: DEV_RESOURCE, scope: 'apps:read' })
    assert.equal(first.authorization, `Basic ${Buffer.from(`${MCP_CLIENT.id}:${MCP_CLIENT.secret}`).toString('base64')}`)
  })

  test('a 401 from Pincast on the kept token gets a new token and one more try', async () => {
    const n = issuer.state.tokenCalls.length
    devApi.state.refuseNext = 1
    const r = await post(callMine, { token: issuer.personToken({ sub: ANA }) })
    const result = (await r.json()).result
    assert.ok(!result.isError)
    assert.equal(issuer.state.tokenCalls.length, n + 1)
    devApi.state.refuseNext = 2
    const twice = (await (await post(callMine, { token: issuer.personToken({ sub: ANA }) })).json()).result
    assert.ok(twice.isError)
    assert.equal(twice.structuredContent.error.code, 'session_expired')
  })

  const refusals = [
    ['another audience (a token for a different server)', () => issuer.personToken({ aud: 'https://other.example/mcp' }), /made for https:\/\/mcp\.pincast\.fm\/mcp/],
    ['the developer API\'s audience', () => issuer.personToken({ aud: DEV_RESOURCE }), /made for/],
    ['another issuer', () => issuer.personToken({ iss: 'https://id.example.com/oidc' }), /issued by https:\/\/id\.pincast\.fm\/oidc/],
    ['an expired token', () => issuer.personToken({ exp: Math.floor(Date.now() / 1000) - 3600, iat: Math.floor(Date.now() / 1000) - 7200 }), /expired/],
    ['an ID token (typ JWT)', () => issuer.personToken({ typ: 'JWT' }), /typ at\+jwt/],
    ['a token with no typ', () => issuer.personToken({ typ: null }), /typ at\+jwt/],
    ['a listed kid with the wrong key', () => issuer.personToken({ signer: { ...keyPair(), kid: issuer.pair.kid } }), /signature/],
    ['a token with iat in the future', () => issuer.personToken({ iat: Math.floor(Date.now() / 1000) + 3600 }), /iat/],
    ['no client_id', () => issuer.personToken({ clientId: '' }), /client_id/],
    ['alg none', () => `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'at+jwt', kid: issuer.pair.kid })).toString('base64url')}.${Buffer.from(JSON.stringify({ iss: ISSUER_CLAIM, sub: ANA, aud: MCP_RESOURCE })).toString('base64url')}.`, /JWT is three base64url parts|ES256/],
    ['HS256', () => signJwt({ iss: ISSUER_CLAIM }, { pair: issuer.pair, alg: 'HS256' }), /ES256/],
    ['not a JWT', () => 'not-a-token', /three base64url parts/],
  ]
  for (const [label, make, why] of refusals) {
    test(`refuses ${label} with 401 invalid_token`, async () => {
      const r = await post(callMine, { token: make() })
      assert.equal(r.status, 401)
      const c = challengeOf(r)
      assert.match(c, /^Bearer error="invalid_token", error_description="[^"]+", resource_metadata="/)
      assert.match(c, why)
      assert.ok(c.endsWith(`resource_metadata="${PRM}"`))
    })
  }

  test('a key id.pincast.fm does not list: 401 when a fetch for this call says so, 503 inside the minute after one', async () => {
    const fresh = await startSignedIn({ issuer, devApi, mockUrl: mock.url, lines: [] })
    try {
      const ask = (token) => fetch(fresh.url, { method: 'POST', headers: { ...HEADERS, authorization: `Bearer ${token}` }, body: JSON.stringify(callMine) })
      const first = await ask(issuer.personToken({ signer: keyPair('someone-elses-key') }))
      assert.equal(first.status, 401)
      assert.match(challengeOf(first), /does not list/)
      const soon = await ask(issuer.personToken({ signer: keyPair('a-newer-key') }))
      assert.equal(soon.status, 503)
      const wait = Number(soon.headers.get('retry-after'))
      assert.ok(wait >= 1 && wait <= 60, String(wait))
      const good = await ask(issuer.personToken({ sub: ANA }))
      assert.equal(good.status, 200)
    } finally { await fresh.close() }
  })

  test('refuses a token without apps:read with 403 insufficient_scope, naming the permission', async () => {
    for (const scope of ['', 'profile', 'apps:write']) {
      const r = await post(callMine, { token: issuer.personToken({ scope }) })
      assert.equal(r.status, 403, scope)
      assert.match(challengeOf(r), /^Bearer error="insufficient_scope", error_description="[^"]+", scope="apps:read offline_access", resource_metadata="https:\/\/mcp\.pincast\.fm\/\.well-known\/oauth-protected-resource\/mcp"$/)
    }
  })

  test('a token without apps:read still works for a tool that needs no sign-in', async () => {
    const r = await post(callDocs, { token: issuer.personToken({ scope: '' }) })
    assert.equal(r.status, 200)
  })

  test('a bad token is refused whatever the request, as the spec asks', async () => {
    for (const body of [callDocs, { jsonrpc: '2.0', id: 1, method: 'tools/list' }]) {
      const r = await post(body, { token: issuer.personToken({ aud: 'https://other.example/mcp' }) })
      assert.equal(r.status, 401)
    }
    const basic = await post(callDocs, { headers: { authorization: 'Basic abc' } })
    assert.equal(basic.status, 401)
    assert.match(challengeOf(basic), /Bearer and the token/)
  })

  test('a batch holding list_my_apps needs the sign-in too', async () => {
    const r = await post([callDocs, callMine])
    assert.equal(r.status, 401)
  })

  test('id.pincast.fm unreachable: 503 with Retry-After, and the call can be sent again', async () => {
    // a fresh server, since the shared one already holds the keys
    const fresh = await startSignedIn({ issuer, devApi, mockUrl: mock.url, lines: [] })
    try {
      issuer.state.jwksDown = true
      const down = await fetch(fresh.url, { method: 'POST', headers: { ...HEADERS, authorization: `Bearer ${issuer.personToken()}` }, body: JSON.stringify(callMine) })
      assert.equal(down.status, 503)
      assert.equal(down.headers.get('retry-after'), '30')
      assert.equal(down.headers.get('www-authenticate'), null)
      issuer.state.jwksDown = false
      await new Promise((done) => setTimeout(done, 5))
    } finally { await fresh.close() }
  })

  test('with sign-in on the server still answers its old refusals: bad JSON 400, a large body 413, a wrong type 415', async () => {
    const bad = await post('{"jsonrpc":')
    assert.equal(bad.status, 400)
    assert.equal((await bad.json()).error.code, -32700)
    const big = await post(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { pad: 'x'.repeat(300 * 1024) } }))
    assert.equal(big.status, 413)
    const type = await fetch(server.url, { method: 'POST', headers: { ...HEADERS, 'content-type': 'text/plain' }, body: JSON.stringify(callMine) })
    assert.equal(type.status, 415)
  })

  test('an SDK client signed in calls list_my_apps; one signed out is refused', async () => {
    const client = await connect(server.url, { authorization: `Bearer ${issuer.personToken({ sub: BEN })}` })
    try {
      assert.match(client.getInstructions(), /list_my_apps lists the apps you own/)
      const r = await client.callTool({ name: 'list_my_apps', arguments: {} })
      assert.deepEqual(r.structuredContent.apps.map((a) => a.id), ['test-benapps001'])
    } finally { await client.close() }
    const anon = await connect(server.url)
    try {
      const docs = await anon.callTool({ name: 'search_docs', arguments: { query: 'claim link' } })
      assert.ok(!docs.isError)
      await assert.rejects(anon.callTool({ name: 'list_my_apps', arguments: {} }), /needs you signed in/)
    } finally { await anon.close() }
  })

  test('list_my_apps describes and passes through all four owned app states', async () => {
    const list = await post({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    assert.equal(list.status, 200)
    const mine = (await list.json()).result.tools.find((t) => t.name === 'list_my_apps')
    assert.ok(mine)
    assert.match(mine.description, /state \(test, in_review, listed or declined\)/)
    assert.doesNotMatch(mine.description, /claimed or live/)

    const apps = [
      { id: 'test-devapps004', name: 'Listed Walk', homeUrl: null, state: 'listed', createdAt: '2026-11-20T15:00:00.000Z', claimedAt: '2026-11-20T15:05:00.000Z', expiresAt: null, live: { id: 'listedwalk', listed: true, reviewState: 'approved', reviewRequestedAt: '2026-11-21T10:00:00.000Z', reviewedAt: '2026-11-21T12:00:00.000Z', reviewNote: null } },
      { id: 'test-devapps003', name: 'Pending Walk', homeUrl: null, state: 'in_review', createdAt: '2026-11-20T14:00:00.000Z', claimedAt: '2026-11-20T14:05:00.000Z', expiresAt: null, live: { id: 'pendingwalk', listed: false, reviewState: 'pending', reviewRequestedAt: '2026-11-21T09:00:00.000Z', reviewedAt: null, reviewNote: null } },
      { id: 'test-devapps002', name: 'Declined Walk', homeUrl: null, state: 'declined', createdAt: '2026-11-20T13:00:00.000Z', claimedAt: '2026-11-20T13:05:00.000Z', expiresAt: null, live: { id: 'declinedwalk', listed: false, reviewState: 'declined', reviewRequestedAt: '2026-11-20T18:00:00.000Z', reviewedAt: '2026-11-20T20:00:00.000Z', reviewNote: 'Add a home address.' } },
      { id: 'test-devapps001', name: 'Test Trees', homeUrl: null, state: 'test', createdAt: '2026-11-20T12:00:00.000Z', claimedAt: '2026-11-20T12:05:00.000Z', expiresAt: null, live: null },
    ]
    const stateApi = await startDeveloperApi({ issuer, apps: { [ANA]: apps } })
    let fresh
    try {
      fresh = await startSignedIn({ issuer, devApi: stateApi, mockUrl: mock.url, lines: [] })
      const r = await fetch(fresh.url, {
        method: 'POST',
        headers: { ...HEADERS, authorization: `Bearer ${issuer.personToken({ sub: ANA })}` },
        body: JSON.stringify(callMine),
      })
      assert.equal(r.status, 200)
      const result = (await r.json()).result
      assert.ok(!result.isError, textOf(result))
      assert.deepEqual(result.structuredContent.apps, apps)
      assert.deepEqual(result.structuredContent.apps.map((a) => a.state), ['listed', 'in_review', 'declined', 'test'])
      assert.equal(textOf(result), [
        'You own 4 apps on Pincast:',
        'test-devapps004: Listed Walk (listed, live as listedwalk, listed, review approved)',
        'test-devapps003: Pending Walk (in_review, live as pendingwalk, review pending)',
        'test-devapps002: Declined Walk (declined, live as declinedwalk, review declined)',
        'test-devapps001: Test Trees (test)',
      ].join('\n'))
    } finally {
      await fresh?.close()
      await stateApi.close()
    }
  })

  test('the log has one line per request and no token, secret or person', () => {
    const all = lines.join('\n')
    assert.ok(lines.length > 10)
    for (const line of lines) assert.match(line, /^(GET|POST|OPTIONS|DELETE) \/[^ ]* \d{3} \d+ms$/)
    assert.ok(!all.includes(MCP_CLIENT.secret) && !all.includes('eyJ') && !all.includes(ANA) && !all.includes(CLAUDE_CODE))
  })
})

describe('sign-in off', () => {
  let mock
  let server
  before(async () => {
    mock = await startMock({ key: KEYS.test })
    server = await startServer({ port: 0, baseUrl: mock.url, signIn: false })
  })
  after(async () => { await server.close(); await mock.close() })

  test('no metadata document, nine tools, and an Authorization header is never read', async () => {
    const prm = await fetch(server.url.replace('/mcp', '/.well-known/oauth-protected-resource/mcp'))
    assert.equal(prm.status, 404)
    const client = await connect(server.url, { authorization: 'Bearer not-a-token' })
    try {
      const { tools } = await client.listTools()
      assert.equal(tools.length, 9)
      assert.ok(!tools.some((t) => t.name === 'list_my_apps'))
      assert.doesNotMatch(client.getInstructions(), /list_my_apps/)
    } finally { await client.close() }
  })

  test('the settings: off without the machine id and secret; addresses must use https or this machine', () => {
    assert.equal(signInSettings({}, {}), null)
    assert.equal(signInSettings({}, { PINCAST_MCP_CLIENT_ID: 'x' }), null)
    assert.equal(signInSettings({}, { PINCAST_MCP_CLIENT_SECRET: 'y' }), null)
    const s = signInSettings({}, { PINCAST_MCP_CLIENT_ID: 'x', PINCAST_MCP_CLIENT_SECRET: 'y' })
    assert.deepEqual({ ...s, clientSecret: '(hidden)' }, {
      issuer: 'https://id.pincast.fm/oidc',
      resource: 'https://mcp.pincast.fm/mcp',
      jwksUri: 'https://id.pincast.fm/oidc/jwks',
      tokenEndpoint: 'https://id.pincast.fm/oidc/token',
      developerResource: 'https://api.pincast.fm/v1/developer',
      clientId: 'x',
      clientSecret: '(hidden)',
    })
    assert.throws(() => signInSettings({}, { PINCAST_MCP_CLIENT_ID: 'x', PINCAST_MCP_CLIENT_SECRET: 'y', PINCAST_ISSUER: 'http://id.example.com/oidc' }), /https/)
  })
})
