// server.json, the MCP Registry listing: its name, its version against package.json and the
// server's own VERSION, and its one remote address. No network; the schema check is a release step.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { NAME, VERSION } from '../src/version.js'

const read = (f) => JSON.parse(readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'))
const listing = read('server.json')
const pkg = read('package.json')

test('server.json names the server under the pincast.fm namespace', () => {
  assert.equal(listing.$schema, 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json')
  assert.equal(listing.name, 'fm.pincast/mcp')
  assert.ok(listing.title.startsWith(`${NAME}: `))
  assert.ok(listing.description.length >= 1 && listing.description.length <= 100)
})

test('server.json carries the same version as package.json and initialize', () => {
  assert.equal(listing.version, pkg.version)
  assert.equal(listing.version, VERSION)
})

test('server.json lists one Streamable HTTP address and no package', () => {
  assert.deepEqual(listing.remotes, [{ type: 'streamable-http', url: 'https://mcp.pincast.fm/mcp' }])
  assert.equal(listing.packages, undefined)
})

test('server.json links the docs and the docs icon', () => {
  assert.equal(listing.websiteUrl, 'https://docs.pincast.fm')
  assert.deepEqual(listing.icons, [{ src: 'https://docs.pincast.fm/favicon.svg', mimeType: 'image/svg+xml', sizes: ['any'] }])
})
