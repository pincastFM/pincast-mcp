// The stdio entry point (stdio.js), spawned as a child process over stdin and stdout with
// newline-delimited JSON-RPC. No outside network: listing calls nothing, and API tests point
// PINCAST_API at @pincast/api/mock on 127.0.0.1.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { startMock } from '@pincast/api/mock'
import { startServer } from '../server.js'
import { NAME, VERSION } from '../src/version.js'
import { ALL_SECRETS, KEYS, connect, textOf } from './helpers.js'

const STDIO_FILE = fileURLToPath(new URL('../stdio.js', import.meta.url))
const PROTOCOL_VERSION = '2025-06-18'
const SET = {
  name: 'Lantern Walk',
  meta: { city: 'Lisbon' },
  cards: [
    { key: 'lantern:ferry-steps', type: 'lantern', title: 'Ferry Steps', subtitle: 'By the river', lat: 38.7071, lng: -9.1355 },
  ],
}

const noSecret = (text) => {
  for (const s of ALL_SECRETS) assert.ok(!text.includes(s), 'a key or its secret part appears')
}

function childEnv(overrides = {}) {
  const env = { ...process.env }
  delete env.PINCAST_KEY
  delete env.PINCAST_API
  delete env.PINCAST_MCP_CLIENT_ID
  delete env.PINCAST_MCP_CLIENT_SECRET
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete env[k]
    else env[k] = v
  }
  return env
}

// Spawn node stdio.js, run initialize + notifications/initialized + tools/list plus any extra
// JSON-RPC requests, then close stdin and wait for exit. Records raw stdout and stderr untouched.
async function runStdio({ env = {}, calls = [], timeoutMs = 5000 } = {}) {
  const child = spawn(process.execPath, [STDIO_FILE], {
    env: childEnv(env),
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  let rawStdout = ''
  let rawStderr = ''
  let pending = ''
  const byId = new Map()
  const waiters = new Map()
  let exited = false
  let exitInfo = null

  const exitPromise = new Promise((resolve) => {
    child.once('exit', (code, signal) => {
      exited = true
      exitInfo = { code, signal }
      for (const [, reject] of waiters) reject(new Error(`stdio.js exited early (code=${code}, signal=${signal}): ${rawStderr}`))
      waiters.clear()
      resolve(exitInfo)
    })
  })

  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    rawStdout += chunk
    pending += chunk
    let nl
    while ((nl = pending.indexOf('\n')) !== -1) {
      const line = pending.slice(0, nl)
      pending = pending.slice(nl + 1)
      let msg
      try { msg = JSON.parse(line) } catch { continue }
      if (msg && typeof msg === 'object' && msg.id !== undefined) {
        byId.set(msg.id, msg)
        const w = waiters.get(msg.id)
        if (w) {
          waiters.delete(msg.id)
          w[0](msg)
        }
      }
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => { rawStderr += chunk })

  const waitForId = (id) => {
    if (byId.has(id)) return Promise.resolve(byId.get(id))
    if (exited) return Promise.reject(new Error(`stdio.js already exited (code=${exitInfo.code}): ${rawStderr}`))
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(id)
        child.kill('SIGKILL')
        reject(new Error(`timed out waiting for JSON-RPC response id=${id}; stdout=${JSON.stringify(rawStdout)} stderr=${JSON.stringify(rawStderr)}`))
      }, timeoutMs)
      waiters.set(id, [
        (msg) => { clearTimeout(timer); resolve(msg) },
        (err) => { clearTimeout(timer); reject(err) },
      ])
    })
  }

  const send = (msg) => { child.stdin.write(`${JSON.stringify(msg)}\n`) }

  try {
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'pincast-mcp-stdio-test', version: '0.0.0' } },
    })
    const init = await waitForId(1)

    send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
    const list = await waitForId(2)

    const callResponses = []
    let nextId = 3
    for (const call of calls) {
      const id = nextId++
      send({ jsonrpc: '2.0', id, method: 'tools/call', params: call })
      callResponses.push(await waitForId(id))
    }

    child.stdin.end()
    const exit = await Promise.race([
      exitPromise,
      new Promise((_, reject) => setTimeout(() => {
        child.kill('SIGKILL')
        reject(new Error('stdio.js did not exit after stdin closed'))
      }, timeoutMs)),
    ])
    return { init, list, callResponses, rawStdout, rawStderr, exit }
  } catch (err) {
    if (!exited) child.kill('SIGKILL')
    throw err
  }
}

function assertOnlyJsonRpcLines(rawStdout, expectedIds) {
  assert.ok(rawStdout.length > 0, 'stdout was empty')
  assert.ok(rawStdout.endsWith('\n'), 'stdout did not end with a newline')
  const lines = rawStdout.slice(0, -1).split('\n')
  const seenIds = []
  for (const line of lines) {
    let msg
    assert.doesNotThrow(() => { msg = JSON.parse(line) }, `non-JSON line on stdout: ${JSON.stringify(line)}`)
    assert.equal(msg.jsonrpc, '2.0', `stdout line is not JSON-RPC 2.0: ${JSON.stringify(line)}`)
    assert.ok(msg.id !== undefined, `stdout JSON-RPC message missing id: ${JSON.stringify(line)}`)
    assert.ok('result' in msg || 'error' in msg, `stdout JSON-RPC message missing result or error: ${JSON.stringify(line)}`)
    seenIds.push(msg.id)
  }
  assert.deepEqual(seenIds, expectedIds)
}

describe('stdio handshake, tool list and stdout purity', () => {
  test('tools/list matches the HTTP server when not signed in, and server info matches src/version.js', async () => {
    const http = await startServer({ port: 0, baseUrl: 'http://127.0.0.1:9/v1', signIn: false })
    let httpTools
    try {
      const client = await connect(http.url)
      try {
        httpTools = (await client.listTools()).tools
      } finally {
        await client.close()
      }
    } finally {
      await http.close()
    }

    const { init, list, rawStdout, rawStderr, exit } = await runStdio()
    assert.equal(exit.code, 0)
    assert.equal(rawStderr, '')
    assertOnlyJsonRpcLines(rawStdout, [1, 2])

    assert.equal(init.result.serverInfo.name, NAME)
    assert.equal(init.result.serverInfo.version, VERSION)
    assert.match(init.result.instructions, /PINCAST_KEY/)
    assert.doesNotMatch(init.result.instructions, /X-Pincast-Key/)
    assert.doesNotMatch(init.result.instructions, /list_my_apps/)

    const stdioTools = list.result.tools
    assert.deepEqual(
      stdioTools.map((t) => t.name).sort(),
      httpTools.map((t) => t.name).sort(),
    )
    for (const t of stdioTools) {
      assert.doesNotMatch(t.description, /X-Pincast-Key/, `${t.name} description mentions X-Pincast-Key`)
      assert.doesNotMatch(JSON.stringify(t.inputSchema), /X-Pincast-Key/, `${t.name} schema mentions X-Pincast-Key`)
      if (t.inputSchema.properties?.key) {
        assert.match(t.description, /PINCAST_KEY/, `${t.name} description should name PINCAST_KEY`)
        assert.match(t.inputSchema.properties.key.description, /PINCAST_KEY/, `${t.name}.key should name PINCAST_KEY`)
      }
    }
  })

  test('stdout carries only valid JSON-RPC lines across startup, listing and tool calls', async () => {
    const { callResponses, rawStdout, rawStderr, exit } = await runStdio({
      env: { PINCAST_KEY: KEYS.test, PINCAST_API: 'http://127.0.0.1:9/v1' },
      calls: [
        { name: 'search_docs', arguments: { query: 'claim link', limit: 2 } },
        { name: 'get_error', arguments: { code: 'test_person_required' } },
        { name: 'start_test_app', arguments: {} },
        { name: 'get_claim_link', arguments: {} },
      ],
    })
    assert.equal(exit.code, 0)
    assert.equal(rawStderr, '')
    assertOnlyJsonRpcLines(rawStdout, [1, 2, 3, 4, 5, 6])
    noSecret(rawStdout)

    const [docs, err, start, claim] = callResponses.map((r) => r.result)
    assert.ok(!docs.isError)
    assert.ok(!err.isError)
    assert.ok(!start.isError)
    assert.match(textOf(start), /PINCAST_KEY environment variable/)
    assert.doesNotMatch(textOf(start), /X-Pincast-Key/)
    assert.deepEqual(start.structuredContent.passKey, { argument: 'key', env: 'PINCAST_KEY' })
    assert.ok(!claim.isError)
    assert.equal(claim.structuredContent.app, 'test-k3f7x2m4qa')
  })

  test('sign-in stays off over stdio even when sign-in env vars are set', async () => {
    const { init, list, rawStdout, rawStderr, exit } = await runStdio({
      env: { PINCAST_MCP_CLIENT_ID: 'mcp-test-client', PINCAST_MCP_CLIENT_SECRET: 'mcp-test-secret' },
    })
    assert.equal(exit.code, 0)
    assert.equal(rawStderr, '')
    assertOnlyJsonRpcLines(rawStdout, [1, 2])
    assert.ok(!list.result.tools.some((t) => t.name === 'list_my_apps'))
    assert.doesNotMatch(init.result.instructions, /list_my_apps/)
  })

  test('an invalid PINCAST_API fails on stderr and writes nothing to stdout', async () => {
    const child = spawn(process.execPath, [STDIO_FILE], {
      env: childEnv({ PINCAST_API: 'http://api.example.com/v1' }),
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let rawStdout = ''
    let rawStderr = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (c) => { rawStdout += c })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (c) => { rawStderr += c })
    const exit = await new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })))
    assert.notEqual(exit.code, 0)
    assert.equal(rawStdout, '')
    assert.match(rawStderr, /PINCAST_API has to use https/)
  })
})

describe('stdio key rules and API calls against the local mock', () => {
  let mock
  before(async () => { mock = await startMock({ key: KEYS.test }) })
  after(async () => { await mock.close() })

  test('write tools refuse a live-shaped PINCAST_KEY with live_key_refused and PINCAST_KEY wording, with no fetch made', async () => {
    mock.reset()
    const { callResponses, rawStdout, rawStderr, exit } = await runStdio({
      env: { PINCAST_KEY: KEYS.live, PINCAST_API: mock.url },
      calls: [
        { name: 'put_set', arguments: { set: 'old-town-lanterns', ...SET } },
        { name: 'record_collect', arguments: { set: 'old-town-lanterns', card: 'lantern:ferry-steps', actor: 'test_walker' } },
        { name: 'put_set', arguments: { set: 'old-town-lanterns', ...SET, key: KEYS.test } },
      ],
    })
    assert.equal(exit.code, 0)
    assert.equal(rawStderr, '')
    assertOnlyJsonRpcLines(rawStdout, [1, 2, 3, 4, 5])
    assert.equal(mock.requests.length, 0)

    for (const msg of callResponses) {
      const r = msg.result
      assert.ok(r.isError)
      assert.equal(r.structuredContent.error.code, 'live_key_refused')
      assert.match(textOf(r), /in the PINCAST_KEY environment variable/)
      assert.doesNotMatch(textOf(r), /X-Pincast-Key/)
      noSecret(JSON.stringify(r))
    }
  })

  test('missing and malformed PINCAST_KEY are refused with PINCAST_KEY wording and no fetch', async () => {
    mock.reset()
    const missing = await runStdio({
      env: { PINCAST_API: mock.url },
      calls: [{ name: 'put_set', arguments: { set: 'old-town-lanterns', ...SET } }],
    })
    assert.equal(missing.exit.code, 0)
    assertOnlyJsonRpcLines(missing.rawStdout, [1, 2, 3])
    const missResult = missing.callResponses[0].result
    assert.ok(missResult.isError)
    assert.equal(missResult.structuredContent.error.code, 'key_missing')
    assert.match(textOf(missResult), /PINCAST_KEY/)
    assert.doesNotMatch(textOf(missResult), /X-Pincast-Key/)

    const malformed = await runStdio({
      env: { PINCAST_KEY: KEYS.malformed, PINCAST_API: mock.url },
      calls: [{ name: 'put_set', arguments: { set: 'old-town-lanterns', ...SET } }],
    })
    assert.equal(malformed.exit.code, 0)
    assertOnlyJsonRpcLines(malformed.rawStdout, [1, 2, 3])
    const badResult = malformed.callResponses[0].result
    assert.ok(badResult.isError)
    assert.equal(badResult.structuredContent.error.code, 'key_invalid')
    assert.match(textOf(badResult), /in the PINCAST_KEY environment variable/)
    assert.doesNotMatch(textOf(badResult), /X-Pincast-Key/)
    noSecret(JSON.stringify(badResult))

    assert.equal(mock.requests.length, 0)
  })

  test('a test key in PINCAST_KEY works for reads and writes, and a key argument wins over PINCAST_KEY', async () => {
    mock.reset()
    const { callResponses, rawStdout, rawStderr, exit } = await runStdio({
      env: { PINCAST_KEY: KEYS.test, PINCAST_API: mock.url },
      calls: [
        { name: 'put_set', arguments: { set: 'old-town-lanterns', ...SET } },
        { name: 'record_collect', arguments: { set: 'old-town-lanterns', card: 'lantern:ferry-steps', actor: 'test_walker' } },
        { name: 'get_set', arguments: { set: 'central-park-trees' } },
        { name: 'get_collects', arguments: { set: 'central-park-trees', actor: 'test_demo' } },
        { name: 'get_set', arguments: { set: 'central-park-trees', key: KEYS.test2 } },
      ],
    })
    assert.equal(exit.code, 0)
    assert.equal(rawStderr, '')
    assertOnlyJsonRpcLines(rawStdout, [1, 2, 3, 4, 5, 6, 7])
    noSecret(rawStdout)

    for (let i = 0; i < 4; i++) assert.ok(!callResponses[i].result.isError, textOf(callResponses[i].result))
    // The mock accepts only KEYS.test, so a 403 key_invalid proves KEYS.test2 from the argument won.
    assert.ok(callResponses[4].result.isError)
    assert.equal(callResponses[4].result.structuredContent.error.code, 'key_invalid')
    assert.deepEqual(mock.requests.map((q) => q.operationId), ['putSet', 'postCollect', 'getSet', 'getCollects', 'getSet'])
    assert.deepEqual(mock.requests.map((q) => q.headers['x-pincast-key']), [KEYS.test, KEYS.test, KEYS.test, KEYS.test, KEYS.test2])
  })
})
