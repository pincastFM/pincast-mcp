// Shared by the tests: made-up keys (none of them is real), the local server against the typed
// package's mock, and an SDK client.
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { startMock } from '@pincast/api/mock'
import { startServer } from '../server.js'

export const KEYS = Object.freeze({
  test: 'pck_test-k3f7x2m4qa_rk_mockSecretForTestsOnly0001',
  test2: 'pck_test-abcdefghij_sk_mockSecretForTestsOnly0002',
  live: 'pck_myapp_sk_abcdefghijklmnopqrstuvwx',
  malformed: 'pck_test-k3f7x2m4qa_bad!secret*mock9Z',
})
// The part after the app id, which is what makes a key a key.
export const SECRETS = Object.freeze({
  test: 'rk_mockSecretForTestsOnly0001',
  test2: 'sk_mockSecretForTestsOnly0002',
  live: 'sk_abcdefghijklmnopqrstuvwx',
  malformed: 'bad!secret*mock9Z',
})
export const ALL_SECRETS = [...Object.values(KEYS), ...Object.values(SECRETS)]

export async function startStack({ mockKey = KEYS.test, baseUrl } = {}) {
  const mock = await startMock({ key: mockKey })
  const lines = []
  const server = await startServer({ port: 0, baseUrl: baseUrl || mock.url, log: (line) => lines.push(line) })
  return {
    mock, server, lines,
    async close() { await server.close(); await mock.close() },
  }
}

export async function connect(url, headers = {}) {
  const client = new Client({ name: 'pincast-mcp-test', version: '0.0.0' })
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }))
  return client
}

export const textOf = (result) => result.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n')
