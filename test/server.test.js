// The server end to end: an SDK client over Streamable HTTP, the local server, and the typed
// package's mock standing in for the API. No network beyond 127.0.0.1.
import assert from 'node:assert/strict'
import { createServer, request } from 'node:http'
import { readFileSync } from 'node:fs'
import { after, before, describe, test } from 'node:test'
import { createHandler, apiBase } from '../src/handler.js'
import { VERSION } from '../src/version.js'
import { ALL_SECRETS, KEYS, connect, startStack, textOf } from './helpers.js'

const TOOLS = ['get_claim_link', 'get_collects', 'get_error', 'get_set', 'list_apps', 'put_set', 'record_collect', 'search_docs', 'start_test_app']
const WRITES = ['put_set', 'record_collect']
const noSecret = (text) => {
  for (const s of ALL_SECRETS) assert.ok(!text.includes(s), 'a key or its secret part appears')
}

describe('with a test key in the header', () => {
  let stack
  let client
  before(async () => {
    stack = await startStack()
    client = await connect(stack.server.url, { 'X-Pincast-Key': KEYS.test })
  })
  after(async () => { await client.close(); await stack.close() })

  test('initialize names the server, its version and instructions', () => {
    const v = client.getServerVersion()
    assert.equal(v.name, 'Pincast')
    assert.equal(v.version, VERSION)
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    assert.equal(VERSION, pkg.version)
    const how = client.getInstructions()
    for (const name of TOOLS) assert.match(how, new RegExp(name))
    assert.match(how, /refuses live keys/)
  })

  test('lists exactly the nine tools, each with a described schema; only the two writes are not read-only', async () => {
    const { tools } = await client.listTools()
    assert.deepEqual(tools.map((t) => t.name).sort(), TOOLS)
    for (const t of tools) {
      assert.equal(t.inputSchema.type, 'object', t.name)
      assert.ok(t.description.length > 80, t.name)
      assert.equal(t.annotations.readOnlyHint, !WRITES.includes(t.name), t.name)
      assert.equal(t.annotations.destructiveHint, false, t.name)
      assert.ok(t.title, t.name)
      assert.equal(t.annotations.title, t.title, t.name)
      for (const [name, prop] of Object.entries(t.inputSchema.properties || {})) assert.ok(prop.description, `${t.name}.${name}`)
    }
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]))
    assert.deepEqual(byName.search_docs.inputSchema.required, ['query'])
    assert.deepEqual(byName.get_error.inputSchema.required, ['code'])
    assert.deepEqual(Object.keys(byName.list_apps.inputSchema.properties), [])
    assert.deepEqual(byName.get_set.inputSchema.required, ['set'])
    assert.deepEqual(byName.get_collects.inputSchema.required.sort(), ['actor', 'set'])
    assert.equal(byName.get_set.inputSchema.properties.set.pattern, '^[a-z0-9][a-z0-9_-]{0,63}$')
    assert.ok(byName.get_set.inputSchema.properties.key)
    assert.ok(!byName.search_docs.inputSchema.properties.key)
  })

  test('search_docs answers sections with titles, addresses and excerpts', async () => {
    const r = await client.callTool({ name: 'search_docs', arguments: { query: 'claim link', limit: 3 } })
    assert.ok(!r.isError)
    const results = r.structuredContent.results
    assert.equal(results.length, 3)
    for (const x of results) {
      assert.match(x.url, /^https:\/\/docs\.pincast\.fm\//)
      assert.ok(x.title && x.excerpt.length > 20 && x.excerpt.length < 400)
    }
    assert.match(results[0].title, /^Quickstart > /)
    assert.match(textOf(r), /Add \.md to a page address/)
    assert.match(r.structuredContent.docs.fetchedAt, /^\d{4}-\d\d-\d\dT/)
    const none = await client.callTool({ name: 'search_docs', arguments: { query: 'zzqx vvkw' } })
    assert.ok(!none.isError)
    assert.match(textOf(none), /No section of the Pincast docs matches/)
  })

  test('get_error answers meaning, status, fix and where the docs say more', async () => {
    const r = await client.callTool({ name: 'get_error', arguments: { code: 'test_person_required' } })
    assert.ok(!r.isError)
    const s = r.structuredContent
    assert.equal(s.code, 'test_person_required')
    assert.equal(s.status, 403)
    assert.match(s.meaning, /doesn't start test_/)
    assert.match(s.fix, /test_demo/)
    assert.equal(s.page, 'https://docs.pincast.fm/api-reference/errors#codes')
    assert.match(textOf(r), /^test_person_required \(403\)\nMeans: /)
    const fromMessage = await client.callTool({ name: 'get_error', arguments: { code: 'getSet (GET /sets/{set}): 404 set_not_registered: Your app has no set with this id.' } })
    assert.equal(fromMessage.structuredContent.code, 'set_not_registered')
    assert.equal(fromMessage.structuredContent.status, 404)
  })

  test('get_error with an unknown code lists the known codes and repeats nothing it was sent', async () => {
    const r = await client.callTool({ name: 'get_error', arguments: { code: 'Unheard-Of-Thing' } })
    assert.ok(!r.isError)
    assert.equal(r.structuredContent.found, false)
    assert.equal(r.structuredContent.known.length, 32)
    assert.match(textOf(r), /key_missing, key_invalid/)
    assert.ok(!textOf(r).includes('Unheard-Of-Thing'))
  })

  test('list_apps answers the public list, and sends no key', async () => {
    stack.mock.reset()
    const r = await client.callTool({ name: 'list_apps', arguments: {} })
    assert.ok(!r.isError)
    assert.deepEqual(r.structuredContent.apps.map((a) => a.id), ['skywatch', 'demo', 'nightowl'])
    assert.match(textOf(r), /^3 apps listed\./)
    assert.equal(stack.mock.requests.length, 1)
    assert.equal(stack.mock.requests[0].operationId, 'getApps')
    assert.equal(stack.mock.requests[0].headers['x-pincast-key'], undefined)
  })

  test('get_set reads the set with the header key', async () => {
    stack.mock.reset()
    const r = await client.callTool({ name: 'get_set', arguments: { set: 'central-park-trees' } })
    assert.ok(!r.isError, textOf(r))
    assert.equal(r.structuredContent.set, 'central-park-trees')
    assert.equal(r.structuredContent.name, 'Central Park Trees')
    assert.deepEqual(r.structuredContent.active, { species: 1, tree: 1 })
    assert.equal(stack.mock.requests[0].operationId, 'getSet')
    assert.equal(stack.mock.requests[0].headers['x-pincast-key'], KEYS.test)
  })

  test('get_collects reads a test person\'s cards, one id or several', async () => {
    stack.mock.reset()
    const r = await client.callTool({ name: 'get_collects', arguments: { set: 'central-park-trees', actor: 'test_demo' } })
    assert.ok(!r.isError, textOf(r))
    assert.deepEqual(r.structuredContent.held, { species: 1, tree: 1 })
    assert.deepEqual(r.structuredContent.cards.map((c) => c.key), ['species:ginkgo', 'tree:2614648'])
    assert.deepEqual(stack.mock.requests[0].query.getAll('actor'), ['test_demo'])
    const two = await client.callTool({ name: 'get_collects', arguments: { set: 'central-park-trees', actor: ['test_demo', 'test_demo-phone'] } })
    assert.ok(!two.isError)
    assert.deepEqual(stack.mock.requests[1].query.getAll('actor'), ['test_demo', 'test_demo-phone'])
  })

  test('get_collects refuses a person who is not a test person, before any call', async () => {
    stack.mock.reset()
    const r = await client.callTool({ name: 'get_collects', arguments: { set: 'central-park-trees', actor: 'guest-7f3c9a2e5b41' } })
    assert.ok(r.isError)
    assert.equal(r.structuredContent.error.code, 'test_person_required')
    assert.ok(!textOf(r).includes('guest-7f3c9a2e5b41'))
    assert.equal(stack.mock.requests.length, 0)
  })

  test('a refusal from the API reaches the agent as code, message and fix only', async () => {
    stack.mock.reset()
    stack.mock.answerNext({ status: 404, code: 'set_not_registered', fix: 'Register the set first.' })
    const r = await client.callTool({ name: 'get_set', arguments: { set: 'no-such-set' } })
    assert.ok(r.isError)
    assert.deepEqual(Object.keys(r.structuredContent.error).sort(), ['code', 'fix', 'message'])
    assert.equal(r.structuredContent.error.code, 'set_not_registered')
    assert.equal(r.structuredContent.error.fix, 'Register the set first.')
    assert.match(r.structuredContent.error.message, /404 set_not_registered/)
    assert.match(textOf(r), /^Refused: set_not_registered\n/)
    noSecret(JSON.stringify(r))
  })

  test('an invalid set id is refused by the schema', async () => {
    const r = await client.callTool({ name: 'get_set', arguments: { set: 'Not A Set' } })
    assert.ok(r.isError)
    assert.match(textOf(r), /Send a set id of up to 64 characters/)
  })

  test('a key argument wins over the header when both are test keys', async () => {
    stack.mock.reset()
    const r = await client.callTool({ name: 'get_set', arguments: { set: 'central-park-trees', key: KEYS.test2 } })
    // The mock takes only KEYS.test, so a 403 shows the argument's key was the one sent.
    assert.ok(r.isError)
    assert.equal(r.structuredContent.error.code, 'key_invalid')
    assert.equal(stack.mock.requests[0].headers['x-pincast-key'], KEYS.test2)
  })

  test('the log has one line per request and no key', () => {
    assert.ok(stack.lines.length > 5)
    for (const line of stack.lines) assert.match(line, /^(POST|GET|DELETE) \/mcp \d{3} \d+ms$/)
    noSecret(stack.lines.join('\n'))
  })
})

describe('keys that are not test keys', () => {
  let stack
  before(async () => { stack = await startStack() })
  after(async () => { await stack.close() })

  const cases = [
    ['live-shaped', KEYS.live, 'live_key_refused', /takes test keys only/],
    ['malformed', KEYS.malformed, 'key_invalid', /doesn't read as a Pincast key/],
  ]
  for (const tool of ['get_set', 'get_collects']) {
    const args = tool === 'get_set' ? { set: 'central-park-trees' } : { set: 'central-park-trees', actor: 'test_demo' }
    for (const [label, key, code, said] of cases) {
      test(`${tool} refuses a ${label} key in the header`, async () => {
        stack.mock.reset()
        const client = await connect(stack.server.url, { 'X-Pincast-Key': key })
        const r = await client.callTool({ name: tool, arguments: args })
        await client.close()
        assert.ok(r.isError)
        assert.equal(r.structuredContent.error.code, code)
        assert.match(textOf(r), said)
        assert.match(textOf(r), /in the X-Pincast-Key header/)
        noSecret(JSON.stringify(r))
        assert.equal(stack.mock.requests.length, 0)
      })
      test(`${tool} refuses a ${label} key as the argument`, async () => {
        stack.mock.reset()
        const client = await connect(stack.server.url)
        const r = await client.callTool({ name: tool, arguments: { ...args, key } })
        await client.close()
        assert.ok(r.isError)
        assert.equal(r.structuredContent.error.code, code)
        assert.match(textOf(r), said)
        assert.match(textOf(r), /as the key argument/)
        noSecret(JSON.stringify(r))
        assert.equal(stack.mock.requests.length, 0)
      })
    }
    test(`${tool} refuses a missing key, and says how to get a test key`, async () => {
      stack.mock.reset()
      const client = await connect(stack.server.url)
      const r = await client.callTool({ name: tool, arguments: args })
      await client.close()
      assert.ok(r.isError)
      assert.equal(r.structuredContent.error.code, 'key_missing')
      assert.match(textOf(r), new RegExp(`${tool} needs a test key`))
      assert.match(textOf(r), /start_test_app/)
      assert.equal(stack.mock.requests.length, 0)
    })
    test(`${tool} refuses a live key in the header even with a test key as the argument`, async () => {
      stack.mock.reset()
      const client = await connect(stack.server.url, { 'X-Pincast-Key': KEYS.live })
      const r = await client.callTool({ name: tool, arguments: { ...args, key: KEYS.test } })
      await client.close()
      assert.ok(r.isError)
      assert.equal(r.structuredContent.error.code, 'live_key_refused')
      noSecret(JSON.stringify(r))
      assert.equal(stack.mock.requests.length, 0)
    })
  }

  test('a key in the query string stays out of the log', async () => {
    const r = await fetch(`${stack.server.url}?key=${KEYS.live}`, { method: 'GET' })
    assert.equal(r.status, 405)
    await r.text()
    assert.match(stack.lines.at(-1), /^GET \/mcp 405 \d+ms$/)
  })

  test('the log of all that has no key', () => { noSecret(stack.lines.join('\n')) })
})

describe('the server holds no key of its own', () => {
  test('PINCAST_KEY in its environment is never sent', async () => {
    const before = process.env.PINCAST_KEY
    process.env.PINCAST_KEY = KEYS.test
    const stack = await startStack()
    try {
      const client = await connect(stack.server.url)
      const apps = await client.callTool({ name: 'list_apps', arguments: {} })
      const set = await client.callTool({ name: 'get_set', arguments: { set: 'central-park-trees' } })
      await client.close()
      assert.ok(!apps.isError)
      assert.equal(set.structuredContent.error.code, 'key_missing')
      assert.equal(stack.mock.requests.length, 1)
      assert.equal(stack.mock.requests[0].headers['x-pincast-key'], undefined)
    } finally {
      if (before === undefined) delete process.env.PINCAST_KEY
      else process.env.PINCAST_KEY = before
      await stack.close()
    }
  })
})

describe('stateless HTTP', () => {
  let stack
  before(async () => { stack = await startStack() })
  after(async () => { await stack.close() })
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
  const post = (body, extra = {}) => fetch(stack.server.url, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body) })

  test('GET and DELETE answer 405 with Allow: POST', async () => {
    for (const method of ['GET', 'DELETE']) {
      const r = await fetch(stack.server.url, { method, headers: { accept: 'text/event-stream' } })
      assert.equal(r.status, 405, method)
      assert.equal(r.headers.get('allow'), 'POST')
      const body = await r.json()
      assert.equal(body.jsonrpc, '2.0')
      assert.match(body.error.message, /keeps no sessions/)
    }
  })

  test('initialize hands out no session id, and later requests need none', async () => {
    const init = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '0' } } })
    assert.equal(init.status, 200)
    assert.equal(init.headers.get('mcp-session-id'), null)
    assert.equal((await init.json()).result.serverInfo.name, 'Pincast')
    const list = await post({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    assert.equal(list.status, 200)
    assert.equal(list.headers.get('mcp-session-id'), null)
    assert.equal((await list.json()).result.tools.length, 9)
    const call = await post({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_error', arguments: { code: 'key_missing' } } })
    assert.equal((await call.json()).result.structuredContent.status, 401)
    const stale = await post({ jsonrpc: '2.0', id: 4, method: 'tools/list' }, { 'mcp-session-id': 'made-up-session' })
    assert.equal(stale.status, 200)
  })

  test('another path answers 404, and a foreign Host header 403', async () => {
    const r = await fetch(stack.server.url.replace('/mcp', '/other'), { method: 'POST', headers, body: '{}' })
    assert.equal(r.status, 404)
    const status = await new Promise((done, fail) => {
      const u = new URL(stack.server.url)
      const req = request({ host: u.hostname, port: u.port, path: '/mcp', method: 'POST', headers: { ...headers, host: 'rebind.example' } }, (res) => { res.resume(); done(res.statusCode) })
      req.on('error', fail)
      req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))
    })
    assert.equal(status, 403)
  })

  test('a body already parsed (as on Vercel) works too', async () => {
    const handler = createHandler({ baseUrl: stack.mock.url })
    const srv = createServer(async (req, res) => {
      const chunks = []
      for await (const c of req) chunks.push(c)
      req.body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      handler(req, res)
    })
    await new Promise((done) => srv.listen(0, '127.0.0.1', done))
    try {
      const r = await fetch(`http://127.0.0.1:${srv.address().port}/mcp`, { method: 'POST', headers: { ...headers, 'X-Pincast-Key': KEYS.test }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_set', arguments: { set: 'central-park-trees' } } }) })
      assert.equal(r.status, 200)
      assert.equal((await r.json()).result.structuredContent.name, 'Central Park Trees')
    } finally {
      await new Promise((done) => { srv.closeAllConnections?.(); srv.close(() => done()) })
    }
  })
})

describe('the API address', () => {
  test('PINCAST_API must use https, or http on this machine', () => {
    assert.equal(apiBase(undefined), process.env.PINCAST_API ? apiBase(process.env.PINCAST_API) : 'https://api.pincast.fm/v1')
    assert.equal(apiBase('https://api.pincast.fm/v1/'), 'https://api.pincast.fm/v1')
    assert.equal(apiBase('http://127.0.0.1:4010/v1'), 'http://127.0.0.1:4010/v1')
    assert.throws(() => apiBase('http://api.example.com/v1'), /https/)
    assert.throws(() => apiBase('not an address'), /not an address/)
  })

  test('no answer from the API reaches the agent as no_answer', async () => {
    const stack = await startStack({ baseUrl: 'http://127.0.0.1:9/v1' })
    try {
      const client = await connect(stack.server.url)
      const r = await client.callTool({ name: 'list_apps', arguments: {} })
      await client.close()
      assert.ok(r.isError)
      assert.equal(r.structuredContent.error.code, 'no_answer')
      assert.match(r.structuredContent.error.fix, /did not answer/)
    } finally { await stack.close() }
  })
})

