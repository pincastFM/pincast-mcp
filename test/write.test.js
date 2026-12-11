// The four tools M2 adds, end to end with the SDK client against the typed package's mock:
// start_test_app and get_claim_link call nothing, put_set and record_collect write to a test app
// only. Every keyed tool refuses a live-shaped, a malformed and a missing key, from the header and
// from the argument, before any call, and no answer holds a key or its secret part.
import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { createMcpServer, testAppAnswer } from '../src/tools.js'
import { ALL_SECRETS, KEYS, connect, startStack, textOf } from './helpers.js'

const noSecret = (text) => {
  for (const s of ALL_SECRETS) assert.ok(!text.includes(s), 'a key or its secret part appears')
}
const SET = {
  name: 'Lantern Walk',
  meta: { city: 'Lisbon' },
  cards: [
    { key: 'lantern:ferry-steps', type: 'lantern', title: 'Ferry Steps', subtitle: 'By the river', lat: 38.7071, lng: -9.1355 },
  ],
}

describe('the four M2 tools with a test key', () => {
  let stack
  let client
  before(async () => {
    stack = await startStack()
    client = await connect(stack.server.url, { 'X-Pincast-Key': KEYS.test })
  })
  after(async () => { await client.close(); await stack.close() })

  test('their schemas and annotations: put_set idempotent, record_collect not destructive, neither read-only', async () => {
    const { tools } = await client.listTools()
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]))
    const put = byName.put_set
    assert.deepEqual(put.annotations, { title: put.title, readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true })
    assert.deepEqual(put.inputSchema.required.sort(), ['name', 'set'])
    assert.equal(put.inputSchema.properties.cards.items.additionalProperties, false)
    assert.deepEqual(put.inputSchema.properties.cards.items.required.sort(), ['key', 'title', 'type'])
    const rec = byName.record_collect
    assert.deepEqual(rec.annotations, { title: rec.title, readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true })
    assert.deepEqual(rec.inputSchema.required.sort(), ['actor', 'card', 'set'])
    assert.equal(rec.inputSchema.properties.card.anyOf.length, 2)
    for (const name of ['start_test_app', 'get_claim_link']) {
      assert.equal(byName[name].annotations.readOnlyHint, true, name)
      assert.equal(byName[name].annotations.openWorldHint, false, name)
    }
    assert.ok(!byName.start_test_app.inputSchema.properties.key)
    for (const name of ['put_set', 'record_collect', 'get_claim_link']) assert.ok(byName[name].inputSchema.properties.key, name)
  })

  test('start_test_app answers the one command, what it prints and how to pass the key, and calls nothing', async () => {
    stack.mock.reset()
    const r = await client.callTool({ name: 'start_test_app', arguments: {} })
    assert.ok(!r.isError)
    const t = textOf(r)
    assert.match(t, /\n {2}npx @pincast\/cli init --json\n/)
    assert.equal(r.structuredContent.command, 'npx @pincast/cli init --json')
    assert.match(t, /never prints the key/)
    assert.match(t, /pincast-app\/\.env as PINCAST_KEY/)
    assert.doesNotMatch(t, /Read it from|as the key argument/)
    assert.match(t, /\n {2}npx @pincast\/cli collect <set> <card>\n/)
    assert.match(t, /the key never enters this conversation/)
    assert.match(t, /guides\/pincast-command/)
    assert.match(t, /claimUrl/)
    assert.match(t, /PINCAST_CLAIM_URL/)
    assert.match(t, /key tools use it: put_set, record_collect/)
    assert.match(t, /X-Pincast-Key header/)
    assert.equal(r.structuredContent.curl, `curl -X POST ${stack.mock.url}/test-apps`)
    assert.deepEqual(r.structuredContent.keyIn, { file: 'pincast-app/.env', name: 'PINCAST_KEY' })
    assert.deepEqual(r.structuredContent.passKey, { argument: 'key', header: 'X-Pincast-Key' })
    assert.equal(r.structuredContent.then.keyFrom, 'pincast-app/.env')
    assert.equal(r.structuredContent.then.commands.length, 4)
    // The mock isn't the public API, so the answer says to make the app at this server's address.
    assert.match(t, new RegExp(`add --api ${stack.mock.url.replace(/[.]/g, '\\.')}`))
    assert.equal(stack.mock.requests.length, 0)
    noSecret(JSON.stringify(r))
  })

  test('start_test_app with a folder names it in the command and the paths, and refuses an unsafe name', async () => {
    const r = await client.callTool({ name: 'start_test_app', arguments: { folder: 'my-app' } })
    assert.equal(r.structuredContent.command, 'npx @pincast/cli init my-app --json')
    assert.equal(r.structuredContent.env, 'my-app/.env')
    const bad = await client.callTool({ name: 'start_test_app', arguments: { folder: '../x; rm -rf ~' } })
    assert.ok(bad.isError)
    assert.match(textOf(bad), /Send a folder name/)
    assert.equal(stack.mock.requests.filter((q) => q.operationId === 'postTestApp').length, 0)
  })

  test('start_test_app on the public API names no other address', () => {
    const r = testAppAnswer('https://api.pincast.fm/v1')
    assert.ok(!textOf(r).includes('--api'))
    assert.equal(r.structuredContent.curl, 'curl -X POST https://api.pincast.fm/v1/test-apps')
  })

  test('put_set sends the set and its cards as given, with an Idempotency-Key, and says what changed', async () => {
    stack.mock.reset()
    const r = await client.callTool({ name: 'put_set', arguments: { set: 'old-town-lanterns', ...SET } })
    assert.ok(!r.isError, textOf(r))
    assert.equal(stack.mock.requests.length, 1)
    const q = stack.mock.requests[0]
    assert.equal(q.operationId, 'putSet')
    assert.equal(q.path, '/sets/old-town-lanterns')
    assert.deepEqual(q.body, SET)
    assert.equal(q.headers['x-pincast-key'], KEYS.test)
    assert.match(q.headers['idempotency-key'], /^[0-9a-f-]{36}$/)
    // The mock answers with the API file's example.
    assert.equal(r.structuredContent.setCreated, true)
    assert.match(textOf(r), /^Set central-park-trees is registered: Central Park Trees\. 1 card sent: 2 new, 0 updated, 0 unchanged\. Active cards: species 1, tree 1\./)
  })

  test('put_set with only a name sends no cards, and a bad card is refused by the schema before any call', async () => {
    stack.mock.reset()
    const r = await client.callTool({ name: 'put_set', arguments: { set: 'old-town-lanterns', name: 'Renamed' } })
    assert.ok(!r.isError, textOf(r))
    assert.deepEqual(stack.mock.requests[0].body, { name: 'Renamed' })
    stack.mock.reset()
    const bad = await client.callTool({ name: 'put_set', arguments: { set: 'old-town-lanterns', name: 'X', cards: [{ key: 'a', type: 'Not A Type', title: 'A' }] } })
    assert.ok(bad.isError)
    assert.match(textOf(bad), /one lowercase word/)
    const extra = await client.callTool({ name: 'put_set', arguments: { set: 'old-town-lanterns', name: 'X', cards: [{ key: 'a', type: 'a', title: 'A', colour: 'red' }] } })
    assert.ok(extra.isError)
    assert.equal(stack.mock.requests.length, 0)
  })

  test('put_set passes an API refusal on as code, message and fix', async () => {
    stack.mock.reset()
    stack.mock.answerNext({ status: 409, code: 'test_limit_reached', fix: 'Claim the app for more room.' })
    const r = await client.callTool({ name: 'put_set', arguments: { set: 'old-town-lanterns', ...SET } })
    assert.ok(r.isError)
    assert.deepEqual(Object.keys(r.structuredContent.error).sort(), ['code', 'fix', 'message'])
    assert.equal(r.structuredContent.error.code, 'test_limit_reached')
    assert.match(textOf(r), /^Refused: test_limit_reached\n/)
    noSecret(JSON.stringify(r))
  })

  test('record_collect records a collect for a test person, as a guest, with an Idempotency-Key', async () => {
    stack.mock.reset()
    const r = await client.callTool({ name: 'record_collect', arguments: { set: 'old-town-lanterns', card: 'lantern:ferry-steps', actor: 'test_walker' } })
    assert.ok(!r.isError, textOf(r))
    const q = stack.mock.requests[0]
    assert.equal(q.operationId, 'postCollect')
    assert.equal(q.path, '/sets/old-town-lanterns/collects')
    assert.deepEqual(q.body, { card: 'lantern:ferry-steps', actor: { id: 'test_walker', source: 'anonymous' } })
    assert.equal(q.headers['x-pincast-key'], KEYS.test)
    assert.match(q.headers['idempotency-key'], /^[0-9a-f-]{36}$/)
    assert.equal(r.structuredContent.collected, true)
    assert.match(textOf(r), /^Collected tree:2614648 in old-town-lanterns for test_walker: the first time, with its parent species:ginkgo\./)
  })

  test('record_collect sends the time, the place and a whole card when given', async () => {
    stack.mock.reset()
    const card = SET.cards[0]
    const r = await client.callTool({ name: 'record_collect', arguments: { set: 'old-town-lanterns', card, actor: 'test_walker', at: '2026-11-24T15:04:05Z', lat: 38.7071, lng: -9.1355, accuracy: 8 } })
    assert.ok(!r.isError, textOf(r))
    assert.deepEqual(stack.mock.requests[0].body, { card, actor: { id: 'test_walker', source: 'anonymous' }, at: '2026-11-24T15:04:05Z', lat: 38.7071, lng: -9.1355, accuracy: 8 })
  })

  test('record_collect refuses any person who is not a test person, before any call, without repeating the id', async () => {
    for (const actor of ['guest-7f3c9a2e5b41', 'abc123logtoid', 'test_Bad!', 'TEST_upper', 'test_has space']) {
      stack.mock.reset()
      const r = await client.callTool({ name: 'record_collect', arguments: { set: 'old-town-lanterns', card: 'lantern:ferry-steps', actor } })
      assert.ok(r.isError, actor)
      assert.equal(r.structuredContent.error.code, 'test_person_required')
      assert.match(textOf(r), /records collects for test people only/)
      assert.match(textOf(r), /Nothing was sent to Pincast/)
      assert.ok(!textOf(r).includes(actor), actor)
      assert.equal(stack.mock.requests.length, 0)
    }
  })

  test('get_claim_link names the app, says where the link was printed and what claiming does, and calls nothing', async () => {
    stack.mock.reset()
    const r = await client.callTool({ name: 'get_claim_link', arguments: {} })
    assert.ok(!r.isError)
    const t = textOf(r)
    assert.match(t, /^Your test app test-k3f7x2m4qa has one claim link/)
    assert.match(t, /neither Pincast nor this server can fetch the link again/)
    assert.match(t, /claimUrl/)
    assert.match(t, /PINCAST_CLAIM_URL/)
    assert.match(t, /claim\.url/)
    assert.match(t, /20 sets, 2,000 cards and 20,000 collects/)
    assert.equal(r.structuredContent.fetchable, false)
    assert.equal(r.structuredContent.app, 'test-k3f7x2m4qa')
    assert.equal(stack.mock.requests.length, 0)
    noSecret(JSON.stringify(r))
  })

  test('the log of all that has no key', () => {
    for (const line of stack.lines) assert.match(line, /^(POST|GET|DELETE) \/mcp \d{3} \d+ms$/)
    noSecret(stack.lines.join('\n'))
  })
})

describe('the three keyed M2 tools and keys that are not test keys', () => {
  let stack
  before(async () => { stack = await startStack() })
  after(async () => { await stack.close() })

  const ARGS = {
    put_set: { set: 'old-town-lanterns', ...SET },
    record_collect: { set: 'old-town-lanterns', card: 'lantern:ferry-steps', actor: 'test_walker' },
    get_claim_link: {},
  }
  const cases = [
    ['live-shaped', KEYS.live, 'live_key_refused', /takes test keys only/],
    ['malformed', KEYS.malformed, 'key_invalid', /doesn't read as a Pincast key/],
  ]
  for (const [tool, args] of Object.entries(ARGS)) {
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
    test(`${tool} refuses a missing key, and points at start_test_app`, async () => {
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

  test('a test key as the argument works for each, with no header', async () => {
    const client = await connect(stack.server.url)
    stack.mock.reset()
    for (const [tool, args] of Object.entries(ARGS)) {
      const r = await client.callTool({ name: tool, arguments: { ...args, key: KEYS.test } })
      assert.ok(!r.isError, `${tool}: ${textOf(r)}`)
    }
    await client.close()
    assert.deepEqual(stack.mock.requests.map((q) => q.operationId), ['putSet', 'postCollect'])
    assert.ok(stack.mock.requests.every((q) => q.headers['x-pincast-key'] === KEYS.test))
  })

  test('start_test_app takes no key and sends none, whatever the header holds', async () => {
    stack.mock.reset()
    const client = await connect(stack.server.url, { 'X-Pincast-Key': KEYS.live })
    const r = await client.callTool({ name: 'start_test_app', arguments: {} })
    await client.close()
    assert.ok(!r.isError)
    noSecret(JSON.stringify(r))
    assert.equal(stack.mock.requests.length, 0)
  })

  test('the log of all that has no key', () => { noSecret(stack.lines.join('\n')) })
})

describe('the server holds no key of its own, for the writes too', () => {
  test('PINCAST_KEY in its environment is never sent by put_set or record_collect', async () => {
    const before = process.env.PINCAST_KEY
    process.env.PINCAST_KEY = KEYS.test
    const stack = await startStack()
    try {
      const client = await connect(stack.server.url)
      const put = await client.callTool({ name: 'put_set', arguments: { set: 'old-town-lanterns', ...SET } })
      const rec = await client.callTool({ name: 'record_collect', arguments: { set: 'old-town-lanterns', card: 'lantern:ferry-steps', actor: 'test_walker' } })
      await client.close()
      assert.equal(put.structuredContent.error.code, 'key_missing')
      assert.equal(rec.structuredContent.error.code, 'key_missing')
      assert.equal(stack.mock.requests.length, 0)
    } finally {
      if (before === undefined) delete process.env.PINCAST_KEY
      else process.env.PINCAST_KEY = before
      await stack.close()
    }
  })

  test('createMcpServer makes a server with nine tools', () => {
    const server = createMcpServer({ baseUrl: 'http://127.0.0.1:9/v1' })
    assert.equal(Object.keys(server._registeredTools).length, 9)
  })
})
